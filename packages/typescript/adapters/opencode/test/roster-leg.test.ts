/**
 * The OpenCode 1 roster leg stops when the roster stops waiting. A fake serve and a fake CLI
 * stand in for OpenCode, and the private store is a generated legacy JSON tree: no installed
 * OpenCode is run and no real store is read.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionInfo } from '@cosyncing/adapter-api';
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
function fakeServe(route: Route): { baseUrl: string; seen: string[]; stop(): void } {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/api/info') return new Response('not found', { status: 404 });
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
    expect(gapMs).toBeLessThan(150);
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
    expect(performance.now() - abortedAt).toBeLessThan(150);
    expect(early.length).toBeGreaterThan(0);
    expect(early.length).toBeLessThan(80);
    for (const row of early) expect(byId.get(row.id)).toEqual(row);
  } finally {
    serve.stop();
  }
});
