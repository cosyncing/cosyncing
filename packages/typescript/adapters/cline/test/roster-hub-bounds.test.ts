/**
 * What a roster sweep may cost the managed Cline Hub, and how long.
 *
 * Three things held a sweep that only lists rows. The Hub `/health` probe
 * dropped its own three-second deadline whenever the sweep passed a signal, so
 * a Hub that accepted and never answered held the leg until the registry
 * abandoned it. After a Hub restart every stored row whose boundary named the
 * earlier Hub opened a Hub socket and sent four commands to learn what the
 * epoch already said, each row proving ownership again when no writer was
 * available. And those reads ignored the sweep's signal. Everything here runs
 * against a scratch profile, a fake `/health` and a fake socket factory: no
 * Cline, no Hub, no port.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HistorySourceIdentity } from '@cosyncing/adapter-api';
import {
  CLINE_HUB_CORE_MINIMUM_VERSION,
  CLINE_HUB_PROBE_TIMEOUT_MS,
  CLINE_HUB_PROTOCOL_VERSION,
  clineHubEpoch,
  clineHubHistoryIdentity,
  readClineHubDiscovery,
  type ClineHubSocketFactory,
  type ClineHubSocketLike,
} from '../src/hub.ts';
import { CLINE_STALLED_HUB_RETRY_MS, ClineAdapter } from '../src/implementation.ts';
import type { ClineNativeMessage } from '../src/store.ts';

const root = mkdtempSync(join(tmpdir(), 'cosyncing-cline-roster-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fixture port. Nothing listens on it and nothing dials it: `/health` and the socket are injected. */
const HUB_PORT = 38912;
const SESSION_IDS = ['1788000000001_rostr', '1788000000002_rostr'] as const;
const MESSAGES: ClineNativeMessage[] = [
  { id: 'msg-user-1', role: 'user', ts: '2026-12-01T10:00:00.000Z', content: [{ type: 'text', text: 'fixture prompt' }] },
  { id: 'msg-assistant-1', role: 'assistant', ts: '2026-12-01T10:00:01.000Z', content: [{ type: 'text', text: 'fixture answer' }] },
];

/** A managed profile holding two finished sessions and the record of a Hub that is serving it. */
function managedProfile(name: string) {
  const home = join(root, name);
  const profile = join(home, 'managed-cline');
  const cwd = join(home, 'workspace');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  mkdirSync(join(profile, 'locks', 'hub'), { recursive: true, mode: 0o700 });
  for (const id of SESSION_IDS) {
    const sessionDir = join(profile, 'sessions', id);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(sessionDir, `${id}.json`), `${JSON.stringify({
      session_id: id,
      cwd,
      provider: 'openai-compatible',
      model: 'fixture-model',
      started_at: '2026-12-01T10:00:00.000Z',
      ended_at: '2026-12-01T10:00:02.000Z',
      status: 'completed',
      metadata: { title: `Roster fixture ${id}` },
    })}\n`);
    writeFileSync(join(sessionDir, `${id}.messages.json`), `${JSON.stringify({
      version: 1,
      agent: 'lead',
      sessionId: id,
      origin: { source: 'cli', mode: 'user', sessionId: id, version: '3.0.60' },
      updated_at: '2026-12-01T10:00:01.000Z',
      messages: MESSAGES,
    })}\n`);
  }
  const record = {
    hubId: 'fixture-roster-hub',
    protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
    capabilities: ['session.create', 'session.run', 'session.abort', 'run.enqueue', 'run.list', 'stream.replay'],
    coreVersion: CLINE_HUB_CORE_MINIMUM_VERSION,
    authToken: 'fixture-roster-token',
    host: '127.0.0.1',
    port: HUB_PORT,
    url: `ws://127.0.0.1:${HUB_PORT}/hub`,
    pid: process.pid,
    startedAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
  };
  writeFileSync(join(profile, 'locks', 'hub', 'cosyncing.json'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    COSYNCING_CLINE_PROFILE_DIR: profile,
    COSYNCING_CLINE_HUB_PORT: String(HUB_PORT),
    // The owner's own Cline store, kept empty: only the managed profile has sessions.
    CLINE_DIR: join(home, 'owner-cline'),
  };
  return { home, profile, env, record };
}

type HealthMode = 'answering' | 'hanging' | 'silent';

/**
 * `/health` as the managed Hub answers it. `hanging` never answers and ends only
 * when the probe aborts; `silent` stands for that wait on an injected clock.
 */
function fakeHealth(record: ReturnType<typeof managedProfile>['record'], clock?: { now: number }) {
  const state = { mode: 'answering' as HealthMode, probes: 0 };
  const fetcher = (async (_url: string, init?: { signal?: AbortSignal }) => {
    state.probes += 1;
    if (state.mode === 'hanging') {
      return new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
      });
    }
    if (state.mode === 'silent') {
      if (clock) clock.now += CLINE_HUB_PROBE_TIMEOUT_MS;
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    return new Response(JSON.stringify({
      ok: true,
      draining: false,
      protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
      coreVersion: record.coreVersion,
      host: record.host,
      port: record.port,
      url: record.url,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { state, fetcher };
}

/** Counts every Hub socket the adapter opens; `open` decides whether it fails at once or never opens. */
function fakeSockets(open: 'fail' | 'never', onOpen?: () => void) {
  const state = { opened: 0 };
  const socketFactory: ClineHubSocketFactory = () => {
    state.opened += 1;
    onOpen?.();
    if (open === 'fail') throw new Error('fixture Hub socket refused');
    const silent: ClineHubSocketLike = { addEventListener: () => {}, send: () => {}, close: () => {} };
    return silent;
  };
  return { state, socketFactory };
}

function adapterOver(
  fixture: ReturnType<typeof managedProfile>,
  options: {
    fetcher: typeof globalThis.fetch;
    socketFactory: ClineHubSocketFactory;
    boundary: (id: string) => HistorySourceIdentity | undefined;
    ownership?: () => boolean;
    now?: () => number;
  },
) {
  const counts = { ownership: 0, revoked: [] as string[] };
  const adapter = new ClineAdapter({
    // Never resolves: no Cline is run, so no writer is available and each stale row needs its own proof.
    command: join(fixture.home, 'no-cline-here'),
    env: fixture.env,
    homeDir: fixture.home,
    fetcher: options.fetcher,
    hubSocketFactory: options.socketFactory,
    isManagedHostOwned: async () => {
      counts.ownership += 1;
      return options.ownership?.() ?? true;
    },
    resolveStoredDriveState: ({ id }) => {
      const historyBoundary = options.boundary(id);
      return historyBoundary ? { historyBoundary } : undefined;
    },
    revokeStoredDriveEligibility: ({ id }) => { counts.revoked.push(id); },
    renameTimeoutMs: 1_000,
    ...(options.now ? { now: options.now } : {}),
  });
  return { adapter, counts };
}

describe('a roster sweep over the managed Cline profile', () => {
  test('retires boundaries an earlier Hub recorded with one ownership proof and no Hub socket', async () => {
    const fixture = managedProfile('earlier-hub');
    const health = fakeHealth(fixture.record);
    const sockets = fakeSockets('fail');
    const { adapter, counts } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: sockets.socketFactory,
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, 'earlier-roster-hub:2026-11-30T09:00:00.000Z', MESSAGES),
    });

    const rows = await adapter.discoverSessions({ signal: new AbortController().signal });
    expect(rows.map((row) => row.id).sort()).toEqual([...SESSION_IDS]);
    expect(health.state.probes).toBe(1);
    expect(counts.ownership).toBe(1);
    expect(sockets.state.opened).toBe(0);
    expect(counts.revoked.sort()).toEqual([...SESSION_IDS]);
  });

  test('still reads the Hub for a boundary this Hub recorded, and keeps it when that read fails', async () => {
    const fixture = managedProfile('same-hub');
    const health = fakeHealth(fixture.record);
    const sockets = fakeSockets('fail');
    const discovery = (await readClineHubDiscovery({ env: fixture.env, homeDir: fixture.home }))!;
    const { adapter, counts } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: sockets.socketFactory,
      // Recorded under this Hub, one message earlier: the Hub may have appended the reply since.
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, clineHubEpoch(discovery), MESSAGES.slice(0, 1)),
    });

    await adapter.discoverSessions({ signal: new AbortController().signal });
    expect(health.state.probes).toBe(1);
    expect(counts.ownership).toBe(1);
    expect(sockets.state.opened).toBe(SESSION_IDS.length);
    expect(counts.revoked).toEqual([]);
  });

  test('does not read the Hub at all while its ownership is not proven', async () => {
    const fixture = managedProfile('unowned');
    const health = fakeHealth(fixture.record);
    const sockets = fakeSockets('fail');
    const { adapter, counts } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: sockets.socketFactory,
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, 'earlier-roster-hub:2026-11-30T09:00:00.000Z', MESSAGES),
      ownership: () => false,
    });

    await adapter.discoverSessions({ signal: new AbortController().signal });
    expect(counts.ownership).toBe(1);
    expect(sockets.state.opened).toBe(0);
    expect(counts.revoked).toEqual([]);
  });

  test('stops waiting on the Hub when the sweep is abandoned', async () => {
    const fixture = managedProfile('abandoned');
    const health = fakeHealth(fixture.record);
    const leg = new AbortController();
    const abandoned = { at: 0 };
    // The sweep is abandoned once it is waiting on a Hub socket that never opens, which on its
    // own would hold each row for the socket's five-second open timeout.
    const sockets = fakeSockets('never', () => {
      setTimeout(() => {
        if (leg.signal.aborted) return;
        abandoned.at = performance.now();
        leg.abort();
      }, 50);
    });
    const discovery = (await readClineHubDiscovery({ env: fixture.env, homeDir: fixture.home }))!;
    const { adapter } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: sockets.socketFactory,
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, clineHubEpoch(discovery), MESSAGES.slice(0, 1)),
    });

    await adapter.discoverSessions({ signal: leg.signal }).catch(() => []);
    expect(sockets.state.opened).toBeGreaterThan(0);
    expect(abandoned.at).toBeGreaterThan(0);
    expect(performance.now() - abandoned.at).toBeLessThan(1_500);
  }, 20_000);
});

describe('a managed Hub that never answers its health probe', () => {
  test('holds a sweep for the probe deadline, and the next sweep answers at once', async () => {
    const fixture = managedProfile('hanging');
    const health = fakeHealth(fixture.record);
    health.state.mode = 'hanging';
    const { adapter } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: fakeSockets('fail').socketFactory,
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, 'earlier-roster-hub:2026-11-30T09:00:00.000Z', MESSAGES),
    });

    const startedAt = performance.now();
    const rows = await adapter.discoverSessions({ signal: new AbortController().signal });
    const elapsed = performance.now() - startedAt;
    expect(rows.length).toBe(SESSION_IDS.length);
    expect(elapsed).toBeGreaterThanOrEqual(CLINE_HUB_PROBE_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(CLINE_HUB_PROBE_TIMEOUT_MS + 3_000);
    expect(health.state.probes).toBe(1);

    const repeatedAt = performance.now();
    await adapter.discoverSessions({ signal: new AbortController().signal });
    expect(performance.now() - repeatedAt).toBeLessThan(1_000);
    expect(health.state.probes).toBe(1);
  }, 20_000);

  test('is asked again once the window passes, or at once when the Hub writes a new record', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fixture = managedProfile('silent');
    const health = fakeHealth(fixture.record, clock);
    health.state.mode = 'silent';
    const { adapter } = adapterOver(fixture, {
      fetcher: health.fetcher,
      socketFactory: fakeSockets('fail').socketFactory,
      boundary: (id) => clineHubHistoryIdentity(fixture.profile, id, 'earlier-roster-hub:2026-11-30T09:00:00.000Z', MESSAGES),
      now: () => clock.now,
    });
    const sweep = () => adapter.discoverSessions({ signal: new AbortController().signal });

    await sweep();
    expect(health.state.probes).toBe(1);
    clock.now += CLINE_STALLED_HUB_RETRY_MS - 1;
    await sweep();
    expect(health.state.probes).toBe(1);
    clock.now += 1;
    await sweep();
    expect(health.state.probes).toBe(2);

    // A restarted Hub rewrites its record, and is asked at once.
    writeFileSync(join(fixture.profile, 'locks', 'hub', 'cosyncing.json'), `${JSON.stringify({
      ...fixture.record,
      startedAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })}\n`, { mode: 0o600 });
    await sweep();
    expect(health.state.probes).toBe(3);
  });
});
