/**
 * What a roster sweep costs the Kimi server it reads.
 *
 * A sweep asks `isAvailable` and then `discoverSessions` with the same signal.
 * Both ran the identity gate, so every sweep asked `/api/v1/meta` twice, and a
 * server that accepted and never answered held every sweep for the full request
 * deadline. Discovery now reuses its own leg's verification while the registry
 * still names the same server, and a read that waited out its deadline is not
 * repeated by the roster inside a short window. Everything runs against the
 * captured 0.35.0 record and envelopes through an injected fetch: no Kimi
 * process and no socket.
 */
import { describe, expect, test } from 'bun:test';
import { KIMI_STALLED_HOST_RETRY_MS, KimiAdapter } from '../src/implementation.ts';
import {
  KIMI_HTTP_TIMEOUT_MS,
  decodeKimiInstanceRecord,
  type KimiDiscoveredInstance,
  type KimiFetch,
  type KimiInstanceScan,
} from '../src/server.ts';

const FIXTURE = await Bun.file(new URL('./fixtures/kimi-0.35.0.json', import.meta.url)).json();
const RECORD = decodeKimiInstanceRecord(FIXTURE.instanceRecord)!;
/** The captured record as the scan yields it. The address is never dialled: every request goes to the fake below. */
const CAPTURED: KimiDiscoveredInstance = {
  baseUrl: `http://${RECORD.host}:${RECORD.port}`,
  port: RECORD.port,
  pid: RECORD.pid,
  serverId: RECORD.serverId,
  ...(RECORD.hostVersion ? { hostVersion: RECORD.hostVersion } : {}),
  ...(RECORD.startedAt !== undefined ? { startedAt: RECORD.startedAt } : {}),
};

type Mode = 'answering' | 'silent' | 'refused' | 'hanging';

/**
 * A Kimi server as the client sees it. `silent` stands for a request that waited
 * out its deadline, advancing the injected clock by that deadline instead of
 * sleeping it; `hanging` really never answers and ends only when the client
 * aborts.
 */
function fakeKimi(clock: { now: number }) {
  const state = {
    mode: 'answering' as Mode,
    requests: [] as string[],
    instance: CAPTURED,
    token: 'fixture-token',
    duringRequest: undefined as (() => void) | undefined,
  };
  const fetchImpl: KimiFetch = async (url, init) => {
    const path = new URL(url).pathname;
    state.requests.push(path);
    state.duringRequest?.();
    if (state.mode === 'refused') throw new TypeError('connection refused');
    if (state.mode === 'silent') {
      clock.now += KIMI_HTTP_TIMEOUT_MS;
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    if (state.mode === 'hanging') {
      return new Promise<never>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
      });
    }
    const body = path === '/api/v1/meta' ? FIXTURE.rest.meta
      : path === '/api/v1/healthz' ? FIXTURE.rest.healthz
      : path === '/api/v2/sessions' ? FIXTURE.rest.v2Sessions
      : FIXTURE.rest.messagesUnknownSession;
    return { status: 200, text: async () => JSON.stringify(body) };
  };
  const scan = (): KimiInstanceScan => ({ live: [state.instance], stale: 0, invalid: 0, truncated: false });
  return { state, fetchImpl, scan };
}

function adapterOver(fake: ReturnType<typeof fakeKimi>, now?: () => number): KimiAdapter {
  return new KimiAdapter({
    env: {},
    homeDir: '/fixture/home',
    instanceScan: fake.scan,
    readToken: () => fake.state.token,
    fetchImpl: fake.fetchImpl,
    ...(now ? { now } : {}),
  });
}

function count(requests: string[], path: string): number {
  return requests.filter((request) => request === path).length;
}

describe('a roster leg', () => {
  test('verifies the server once for availability and discovery together', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fake = fakeKimi(clock);
    const adapter = adapterOver(fake, () => clock.now);
    const leg = new AbortController().signal;

    expect(await adapter.isAvailable({ signal: leg })).toBe(true);
    const rows = await adapter.discoverSessions({ signal: leg });
    expect(rows.map((row) => row.id)).toEqual([FIXTURE.rest.v2Sessions.data.items[0].id]);
    expect(fake.state.requests).toEqual(['/api/v1/meta', '/api/v1/healthz', '/api/v2/sessions']);

    // Outside that leg, discovery runs the gate itself, exactly as before.
    await adapter.discoverSessions();
    expect(count(fake.state.requests, '/api/v1/meta')).toBe(2);
    // And the held verification served its own leg only once.
    await adapter.discoverSessions({ signal: leg });
    expect(count(fake.state.requests, '/api/v1/meta')).toBe(3);
  });

  test('verifies again when the token changed between the two reads', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fake = fakeKimi(clock);
    const adapter = adapterOver(fake, () => clock.now);
    const leg = new AbortController().signal;
    expect(await adapter.isAvailable({ signal: leg })).toBe(true);
    fake.state.token = 'rotated-fixture-token';
    await adapter.discoverSessions({ signal: leg });
    expect(count(fake.state.requests, '/api/v1/meta')).toBe(2);
  });
});

describe('a server that never answers', () => {
  test('is waited on once, then not asked by the roster until its window passes', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fake = fakeKimi(clock);
    const adapter = adapterOver(fake, () => clock.now);
    const sweep = () => adapter.isAvailable({ signal: new AbortController().signal });

    fake.state.mode = 'silent';
    expect(await sweep()).toBe(false);
    expect(fake.state.requests).toEqual(['/api/v1/meta']);

    // A lookup outside the sweep (no signal) still asks, and finds it still silent.
    expect(await adapter.isAvailable()).toBe(false);
    expect(fake.state.requests.length).toBe(2);

    clock.now += KIMI_STALLED_HOST_RETRY_MS - 1;
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(2);

    // Managed-host readiness always asks, and an answer ends the memory.
    fake.state.mode = 'answering';
    expect(await adapter.isManagedHostReady({ signal: new AbortController().signal })).toBe(true);
    expect(fake.state.requests.length).toBe(4);
    expect(await sweep()).toBe(true);
    expect(fake.state.requests.length).toBe(6);

    // Silent again: remembered again, and asked again once the window has passed.
    fake.state.mode = 'silent';
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(7);
    clock.now += KIMI_STALLED_HOST_RETRY_MS - 1;
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(7);
    clock.now += 1;
    fake.state.mode = 'answering';
    expect(await sweep()).toBe(true);
    expect(fake.state.requests.length).toBe(9);
  });

  test('is asked at once when the registry names another process or the token changes', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fake = fakeKimi(clock);
    const adapter = adapterOver(fake, () => clock.now);
    const sweep = () => adapter.isAvailable({ signal: new AbortController().signal });

    fake.state.mode = 'silent';
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(1);
    fake.state.instance = { ...CAPTURED, pid: CAPTURED.pid + 1 };
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(2);
    fake.state.token = 'rotated-fixture-token';
    expect(await sweep()).toBe(false);
    expect(fake.state.requests.length).toBe(3);
  });

  test('a refused connection and a read its caller abandoned are not remembered', async () => {
    const clock = { now: Date.parse('2026-12-02T00:00:00.000Z') };
    const fake = fakeKimi(clock);
    const adapter = adapterOver(fake, () => clock.now);

    fake.state.mode = 'refused';
    expect(await adapter.isAvailable({ signal: new AbortController().signal })).toBe(false);
    expect(await adapter.isAvailable({ signal: new AbortController().signal })).toBe(false);
    expect(fake.state.requests.length).toBe(2);

    fake.state.mode = 'silent';
    const abandoned = new AbortController();
    fake.state.duringRequest = () => abandoned.abort();
    expect(await adapter.isAvailable({ signal: abandoned.signal })).toBe(false);
    fake.state.duringRequest = undefined;
    expect(fake.state.requests.length).toBe(3);
    expect(await adapter.isAvailable({ signal: new AbortController().signal })).toBe(false);
    expect(fake.state.requests.length).toBe(4);
  });

  test('costs one request deadline in real time, and the next sweep answers at once', async () => {
    const fake = fakeKimi({ now: 0 });
    const adapter = adapterOver(fake);
    fake.state.mode = 'hanging';

    const startedAt = performance.now();
    expect(await adapter.isAvailable({ signal: new AbortController().signal })).toBe(false);
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(KIMI_HTTP_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(KIMI_HTTP_TIMEOUT_MS + 3_000);
    expect(fake.state.requests).toEqual(['/api/v1/meta']);

    const repeatedAt = performance.now();
    expect(await adapter.isAvailable({ signal: new AbortController().signal })).toBe(false);
    expect(performance.now() - repeatedAt).toBeLessThan(500);
    expect(fake.state.requests.length).toBe(1);
  }, 20_000);
});
