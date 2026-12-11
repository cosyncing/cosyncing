/**
 * The OpenCode 1 roster leg stops when the roster stops waiting, and asks the live server only about
 * directories with recent sessions. A fake serve and a fake CLI stand in for OpenCode, and the private
 * store is generated (a legacy JSON tree or a database): no installed OpenCode is run and no real
 * store is read.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionInfo } from '@cosyncing/adapter-api';
import { BindingResolver } from '../src/binding.ts';
import { OpenCodeAdapter } from '../src/index.ts';

const posix = process.platform !== 'win32';
const root = mkdtempSync(join(tmpdir(), 'cosyncing-opencode-roster-leg-'));
const savedEnv = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OPENCODE_URL: process.env.OPENCODE_URL };

/** Legacy store: `sessions` top-level sessions, each in its own directory with `messages` messages. */
function legacyStore(name: string, sessions: number, messages: number): string {
  const data = join(root, name);
  const old = Date.UTC(2026, 0, 1);
  for (let s = 0; s < sessions; s++) {
    const id = `ses_${name}_${String(s).padStart(4, '0')}`;
    const directory = join(root, 'work', `${name}-${s}`);
    mkdirSync(join(data, 'storage', 'session', 'project'), { recursive: true });
    writeFileSync(join(data, 'storage', 'session', 'project', `${id}.json`), JSON.stringify({
      id, slug: id, directory, title: `Session ${s}`, time: { created: old, updated: old + s },
    }));
    const messageDir = join(data, 'storage', 'message', id);
    mkdirSync(messageDir, { recursive: true });
    for (let m = 0; m < messages; m++) {
      const created = old + m;
      writeFileSync(join(messageDir, `msg_${String(m).padStart(5, '0')}.json`), JSON.stringify({
        id: `msg_${String(m).padStart(5, '0')}`, sessionID: id, role: m % 2 ? 'assistant' : 'user',
        time: { created, completed: created }, finish: 'stop',
      }));
    }
  }
  return data;
}

type Route = (request: Request, url: URL) => Response | Promise<Response>;
/** `info` answers the service check (`/api/info`); without it the address is an OpenCode 1 serve. */
function fakeServe(route: Route, info?: Route): { baseUrl: string; seen: string[]; stop(): void } {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/api/info') return info ? info(request, url) : new Response('not found', { status: 404 });
      if (url.pathname === '/global/event') return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
      return route(request, url);
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

async function until(what: string, condition: () => boolean, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeAll(() => {
  // The adapter reads the installed generation from PATH: give it a fake OpenCode 1 CLI.
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'opencode'), "#!/bin/sh\necho '1.18.16'\n", { mode: 0o755 });
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.XDG_STATE_HOME = join(root, 'state');
  delete process.env.OPENCODE_URL;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!posix)('an aborted leg cancels its directory listings and starts nothing after them', async () => {
  const data = legacyStore('listing', 3, 1);
  const hanging: string[] = [];
  const serve = fakeServe((request, url) => {
    if (url.pathname === '/project') return Response.json([]);
    if (url.pathname === '/session' && !url.searchParams.has('directory')) return Response.json([]);
    if (url.pathname === '/session') {
      // Listings that never answer, like a serve still booting a project.
      hanging.push(url.searchParams.get('directory') ?? '');
      return new Promise<Response>((resolve) => {
        request.signal.addEventListener('abort', () => resolve(new Response('aborted', { status: 499 })), { once: true });
      });
    }
    return Response.json([]);
  });
  try {
    const adapter = new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data });
    const controller = new AbortController();
    const leg = adapter.discoverSessions({ signal: controller.signal });
    const settled = leg.then(() => 'resolved', () => 'rejected');
    await until('the directory listings to be in flight', () => hanging.length === 3);
    const abortedAt = performance.now();
    controller.abort();
    expect(await settled).toBe('rejected');
    expect(performance.now() - abortedAt).toBeLessThan(500);
    const seenAtAbort = serve.seen.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Nothing after the listings ran: no status reconcile, no question or permission reads. (The
    // status subscription the leg opened before its listings is the adapter's, not the leg's.)
    expect(serve.seen.slice(seenAtAbort).filter((path) => path !== '/global/event')).toEqual([]);
    expect(serve.seen.some((path) => /^\/(session\/status|question|permission)/u.test(path))).toBe(false);
  } finally {
    serve.stop();
  }
});

test.skipIf(!posix)('a private-store leg hands over finished rows in slices and stops at the next slice when aborted', async () => {
  const data = legacyStore('private', 80, 200);
  // A serve that is down for the listing: every row comes from the private store, read row by row.
  const serve = fakeServe(() => new Response('unavailable', { status: 503 }));
  try {
    const adapter = new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data });

    // Uninterrupted: the 10 ms timer keeps firing while the rows are read, and every row reported
    // early is one the finished leg returns, unchanged.
    const reported: SessionInfo[] = [];
    let last = performance.now();
    let gapMs = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      gapMs = Math.max(gapMs, now - last - 10);
      last = now;
    }, 10);
    const rows = await (async () => {
      try {
        const found = await adapter.discoverSessions({ onPartialRows: (batch) => { reported.push(...batch); } });
        // One more turn, so a leg that held the loop to its very end still shows as a gap.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return found;
      } finally {
        clearInterval(tick);
      }
    })();
    expect(rows).toHaveLength(80);
    // A leg that held the loop would show a gap of well over a second here.
    expect(gapMs).toBeLessThan(500);
    expect(reported.length).toBeGreaterThan(0);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of reported) expect(byId.get(row.id)).toEqual(row);

    // Aborted as soon as the first slice is handed over: the leg stops there.
    const controller = new AbortController();
    const early: SessionInfo[] = [];
    let abortedAt = 0;
    const outcome = await adapter.discoverSessions({
      signal: controller.signal,
      onPartialRows: (batch) => {
        early.push(...batch);
        if (!controller.signal.aborted) {
          abortedAt = performance.now();
          controller.abort();
        }
      },
    }).then(() => 'resolved', (error: unknown) => (error as { name?: string })?.name ?? 'rejected');
    expect(outcome).toBe('AbortError');
    expect(performance.now() - abortedAt).toBeLessThan(500);
    expect(early.length).toBeGreaterThan(0);
    expect(early.length).toBeLessThan(80);
    for (const row of early) expect(byId.get(row.id)).toEqual(row);
  } finally {
    serve.stop();
  }
});

type StoredSession = { id: string; slug: string; directory: string; title: string; parentID?: string; time: { created: number; updated: number } };

/** A store with the given sessions, as OpenCode's database or as legacy JSON files. A legacy file is
 *  dated by its modification time, so each one is set to its session's update time. */
function storeWith(name: string, layout: 'sqlite' | 'json', sessions: readonly StoredSession[]): string {
  const data = join(root, name);
  mkdirSync(join(data, 'storage', 'session', 'project'), { recursive: true });
  if (layout === 'sqlite') {
    const db = new Database(join(data, 'opencode.db'));
    try {
      db.exec(`create table session (id text primary key, parent_id text, slug text, directory text, title text, model text, revert text, time_created integer, time_updated integer, time_archived integer);
        create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
        create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);`);
      const insert = db.query('insert into session (id, parent_id, slug, directory, title, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?)');
      for (const s of sessions) insert.run(s.id, s.parentID ?? null, s.slug, s.directory, s.title, s.time.created, s.time.updated);
    } finally {
      db.close();
    }
    return data;
  }
  for (const s of sessions) {
    const file = join(data, 'storage', 'session', 'project', `${s.id}.json`);
    writeFileSync(file, JSON.stringify(s));
    const updated = new Date(s.time.updated);
    utimesSync(file, updated, updated);
  }
  return data;
}

for (const layout of ['sqlite', 'json'] as const) {
  test.skipIf(!posix)(`the live server is asked only about directories with a session in the last 7 days (${layout} store)`, async () => {
    const now = Date.now();
    const hourAgo = now - 60 * 60 * 1000;
    const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
    const session = (key: string, title: string, at: number): StoredSession => ({
      id: `ses_scope_${layout}_${key}`,
      slug: `scope-${key}`,
      directory: join(root, 'work', `scope-${layout}-${key}`),
      title,
      time: { created: at, updated: at },
    });
    const recent = session('recent', 'Recent session', hourAgo);
    const stale = session('stale', 'Stale session', monthAgo);
    // The store has never seen this directory, so it cannot say the directory is idle.
    const serverOnly = session('server-only', 'Server-only session', hourAgo);
    const data = storeWith(`scope-${layout}`, layout, [recent, stale]);
    let lists = true;
    const serve = fakeServe((_request, url) => {
      const directory = url.searchParams.get('directory');
      if (url.pathname === '/project') {
        return Response.json([{ worktree: stale.directory }, { worktree: recent.directory }, { worktree: serverOnly.directory }]);
      }
      if (url.pathname === '/session') {
        if (!lists) return Response.json([]);
        return Response.json([recent, stale, serverOnly]
          .filter((s) => s.directory === directory)
          .map((s) => ({ ...s, title: `${s.title} (live)` })));
      }
      if (url.pathname === '/session/status') return Response.json({});
      if (url.pathname === '/question' || url.pathname === '/permission') return Response.json([]);
      return new Response('not found', { status: 404 });
    });
    // Which routes were asked about a directory. The status subscription may reconcile once more
    // when it connects, so each route is counted once.
    const askedAbout = (directory: string): string[] => [...new Set(serve.seen
      .map((path) => new URL(path, serve.baseUrl))
      .filter((url) => url.searchParams.get('directory') === directory)
      .map((url) => url.pathname))]
      .sort();
    try {
      const rows = await new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data }).discoverSessions();
      const byId = new Map(rows.map((row) => [row.id, row]));

      // No listing, status, question or permission request names the stale directory.
      expect(askedAbout(stale.directory)).toEqual([]);
      expect(askedAbout(recent.directory)).toEqual(['/permission', '/question', '/session', '/session/status']);
      expect(askedAbout(serverOnly.directory)).toEqual(['/permission', '/question', '/session', '/session/status']);

      expect(byId.get(recent.id)).toMatchObject({ attachMode: 'live', title: 'Recent session (live)', cwd: recent.directory });
      expect(byId.get(serverOnly.id)).toMatchObject({ attachMode: 'live', title: 'Server-only session (live)' });
      // The stale session is still listed, from the store, exactly as when the server does not list it.
      expect(byId.get(stale.id)).toMatchObject({ attachMode: 'observe', title: 'Stale session', cwd: stale.directory, status: 'idle' });
      lists = false;
      const unlisted = await new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data }).discoverSessions();
      expect(byId.get(stale.id)).toEqual(unlisted.find((row) => row.id === stale.id));
    } finally {
      serve.stop();
    }
  });
}

for (const layout of ['sqlite', 'json'] as const) {
  test.skipIf(!posix)(`subagent sessions are listed under their parent, Observe-only, recent and at most 32 per parent (${layout} store)`, async () => {
    const now = Date.now();
    const directory = join(root, 'work', `subagents-${layout}`);
    const stored = (key: string, title: string, at: number, parentID?: string): StoredSession => ({
      id: `ses_sub_${layout}_${key}`, slug: `sub-${key}`, directory, title, ...(parentID ? { parentID } : {}), time: { created: at - 1_000, updated: at },
    });
    const parent = stored('parent', 'Parent', now - 60_000);
    // A subagent the serve lists, as OpenCode 1.19.6 listed one while it waited on a permission: same
    // directory as its parent, `parentID` naming it, titled by the `task` tool.
    const live = {
      ...stored('live', 'Synthetic child task (@general subagent)', now - 1_000, parent.id),
      projectID: 'global', agent: 'general', version: '1.19.6',
      model: { id: 'fixture', providerID: 'fixture', variant: 'default' },
      permission: [{ permission: 'task', pattern: '*', action: 'deny' }],
    };
    // 33 more the store holds: with the live one that is 34, so the two oldest are left out.
    const many = Array.from({ length: 33 }, (_, index) => stored(`many-${String(index).padStart(2, '0')}`, `Task ${index}`, now - 120_000 - index * 1_000, parent.id));
    const nested = stored('nested', 'Nested task', now - 2_000, live.id);
    const old = stored('old', 'Old task', now - 8 * 24 * 60 * 60 * 1000, parent.id);
    const orphan = stored('orphan', 'Orphaned task', now - 2_000, `ses_sub_${layout}_gone`);
    const data = storeWith(`subagents-${layout}`, layout, [parent, ...many, nested, old, orphan]);
    let lists = true;
    const serve = fakeServe((_request, url) => {
      if (url.pathname === '/project') return Response.json([{ worktree: directory }]);
      if (url.pathname === '/session') return Response.json(lists && url.searchParams.get('directory') === directory ? [live, parent] : []);
      if (url.pathname === '/session/status') return Response.json({});
      // The live subagent's pending permission, in the shape `GET /permission` answered on 1.19.6.
      if (url.pathname === '/permission' && lists) {
        return Response.json([{ id: 'per_fixture_subagent', sessionID: live.id, permission: 'bash', patterns: ['printf child-shell-ran'], metadata: { command: 'printf child-shell-ran' }, always: ['printf *'] }]);
      }
      if (url.pathname === '/question' || url.pathname === '/permission') return Response.json([]);
      return new Response('not found', { status: 404 });
    });
    try {
      const rows = await new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data }).discoverSessions();
      const byId = new Map(rows.map((row) => [row.id, row]));
      const position = (id: string) => rows.findIndex((row) => row.id === id);

      // The parent stays the live, drivable row, and waits on input while its subagent does.
      expect(byId.get(parent.id)).toMatchObject({ attachMode: 'live', status: 'needs-input', nativeId: parent.id });
      expect(byId.get(parent.id)?.origin).toBeUndefined();
      // Its subagent carries the lineage the client nests on, and no control: no Drive and no terminal sync.
      const child = byId.get(live.id)!;
      expect(child).toMatchObject({ origin: 'subagent', nativeId: live.id, parentThreadId: parent.id, attachMode: 'observe', status: 'needs-input' });
      expect(child.control).toEqual({
        drive: { supported: false, state: 'observing', reason: 'This session is controlled by its parent agent.' },
        terminalSync: { supported: false, syncAvailable: false, active: false, reason: 'This session is controlled by its parent agent.' },
      });
      expect(child.terminalSyncHint).toBeUndefined();
      // The store's subagents are listed too, Observe-only, the 32 most recent per parent.
      const children = rows.filter((row) => row.parentThreadId === parent.id);
      expect(children).toHaveLength(32);
      expect(children.every((row) => row.attachMode === 'observe' && row.control?.drive?.supported === false)).toBe(true);
      expect(byId.has(many[31]!.id)).toBe(false);
      expect(byId.has(many[32]!.id)).toBe(false);
      expect(byId.get(many[30]!.id)).toMatchObject({ origin: 'subagent', parentThreadId: parent.id });
      // A subagent's own subagent nests under it; one older than 7 days, or whose parent is gone, is left out.
      expect(byId.get(nested.id)).toMatchObject({ origin: 'subagent', parentThreadId: live.id });
      expect(byId.has(old.id)).toBe(false);
      expect(byId.has(orphan.id)).toBe(false);
      // Parents come first, so a leg cut short never hands over a subagent without its parent.
      for (const row of rows) if (row.parentThreadId) expect(position(row.parentThreadId)).toBeLessThan(position(row.id));

      // Once the serve no longer lists them, the store's rows remain; the serve-only subagent is gone.
      lists = false;
      const offline = await new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data }).discoverSessions();
      expect(offline.find((row) => row.id === live.id)).toBeUndefined();
      expect(offline.find((row) => row.id === parent.id)).toMatchObject({ attachMode: 'observe', status: 'idle' });
      expect(offline.filter((row) => row.parentThreadId === parent.id)).toHaveLength(32);
      expect(offline.find((row) => row.id === nested.id)).toBeUndefined();
    } finally {
      serve.stop();
    }
  });
}

/** A service check that answers only when released. */
function heldServiceCheck(answer: () => Response): { route: Route; requests(): number; release(): void } {
  let requests = 0;
  const waiting: Array<() => void> = [];
  return {
    route: (request) => {
      requests++;
      return new Promise<Response>((resolve) => {
        // A request the client gave up on is closed here too, so the fake leaves nothing hanging.
        request.signal.addEventListener('abort', () => resolve(new Response('aborted', { status: 499 })), { once: true });
        waiting.push(() => resolve(answer()));
      });
    },
    requests: () => requests,
    release: () => { for (const answerNow of waiting.splice(0)) answerNow(); },
  };
}

/**
 * The signal each service check (`/api/info`) is sent with, seen on the client, so a test can tell a
 * cancelled request from one left running without depending on when the server notices.
 */
function watchServiceCheckSignals(): { signals: AbortSignal[]; restore(): void } {
  const original = globalThis.fetch;
  const signals: AbortSignal[] = [];
  const watching = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/info') && init?.signal) signals.push(init.signal);
    return original(input, init);
  };
  globalThis.fetch = watching as unknown as typeof fetch;
  return { signals, restore: () => { globalThis.fetch = original; } };
}

const outcome = (promise: Promise<unknown>): Promise<string> =>
  promise.then(() => 'resolved', (error: unknown) => (error as { name?: string })?.name ?? 'rejected');

test.skipIf(!posix)('an aborted leg stops waiting for the service check at an explicit address, and cancels it', async () => {
  const data = legacyStore('service-check', 1, 1);
  const check = heldServiceCheck(() => new Response('not found', { status: 404 }));
  const serve = fakeServe(() => Response.json([]), check.route);
  const watch = watchServiceCheckSignals();
  try {
    // An address given explicitly is asked which OpenCode generation answers there.
    const adapter = new OpenCodeAdapter({ baseUrl: serve.baseUrl, storageDir: data });
    const controller = new AbortController();
    const settled = outcome(adapter.discoverSessions({ signal: controller.signal }));
    await until('the service check to be in flight', () => check.requests() === 1);
    const abortedAt = performance.now();
    controller.abort();
    expect(await settled).toBe('AbortError');
    // Waiting out the check's own 1.5 s limit would take far longer.
    expect(performance.now() - abortedAt).toBeLessThan(500);
    // Nothing else waited for the check, so its request was cancelled by the abort, not by its limit.
    expect(watch.signals).toHaveLength(1);
    expect(watch.signals[0]?.aborted).toBe(true);
    expect((watch.signals[0]?.reason as { name?: string } | undefined)?.name).toBe('AbortError');
    expect(serve.seen).toEqual(['/api/info']);
  } finally {
    watch.restore();
    serve.stop();
  }
});

test.skipIf(!posix)('a service check goes on for a caller still waiting, and a check every caller left is not remembered', async () => {
  const check = heldServiceCheck(() => Response.json({ version: '2.3.2', pid: 4321 }));
  const serve = fakeServe(() => new Response('not found', { status: 404 }), check.route);
  const watch = watchServiceCheckSignals();
  try {
    // Two callers share one check. The one that stops waiting does not stop it for the other.
    const shared = new BindingResolver(serve.baseUrl, true);
    const leaving = new AbortController();
    const left = outcome(shared.resolve(false, leaving.signal));
    const staying = shared.resolve();
    await until('the shared check to be in flight', () => check.requests() === 1);
    leaving.abort();
    expect(await left).toBe('AbortError');
    expect(watch.signals[0]?.aborted).toBe(false);
    check.release();
    expect(await staying).toMatchObject({ generation: 2, source: 'explicit', version: '2.3.2', pid: 4321 });
    expect(check.requests()).toBe(1);

    // A check its only caller leaves is cancelled. Its fallback answer is not served afterwards: the
    // next caller asks the service again and gets the real answer.
    const alone = new BindingResolver(serve.baseUrl, true);
    const abandoning = new AbortController();
    const abandoned = outcome(alone.resolve(false, abandoning.signal));
    await until('the second check to be in flight', () => check.requests() === 2);
    abandoning.abort();
    expect(await abandoned).toBe('AbortError');
    expect(watch.signals[1]?.aborted).toBe(true);
    const next = alone.resolve();
    await until('a new check to be in flight', () => check.requests() === 3);
    check.release();
    expect(await next).toMatchObject({ generation: 2, source: 'explicit', version: '2.3.2' });
    expect(watch.signals).toHaveLength(3);
  } finally {
    watch.restore();
    serve.stop();
  }
});
