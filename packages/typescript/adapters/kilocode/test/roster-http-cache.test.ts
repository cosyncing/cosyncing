/**
 * Roster discovery's requests to the Kilo serve are bounded and remembered: a ready health answer
 * briefly, a request that ran into its own timeout for a window, a caller's abort never. The serve
 * is a fake `fetch` and the version probe a fake CLI; nothing reaches a real Kilo.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KiloAdapter } from '../src/implementation.ts';
import { probeKilo } from '../src/version.ts';
import { buildKiloFixtureTree, type KiloFixtureTree } from './fixtures/database.ts';

const trees: KiloFixtureTree[] = [];
const roots: string[] = [];
afterAll(() => {
  for (const tree of trees.splice(0)) tree.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FakeServe {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  calls: string[];
  /** Requests (path and query) that never answer until their signal aborts. */
  hang: Set<string>;
  inFlight(): number;
}

function fakeServe(): FakeServe {
  const calls: string[] = [];
  const hang = new Set<string>();
  let pending = 0;
  return {
    calls,
    hang,
    inFlight: () => pending,
    fetch: async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const key = `${url.pathname}${url.search}`;
      calls.push(key);
      if (hang.has(key) || hang.has(url.pathname)) {
        pending += 1;
        return await new Promise<Response>((_resolve, reject) => {
          const fail = () => { pending -= 1; reject(init?.signal?.reason ?? new Error('aborted')); };
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      if (url.pathname === '/global/health') return Response.json({ healthy: true, version: '7.8.32' });
      if (url.pathname === '/session/status') return Response.json({});
      if (url.pathname === '/session') return Response.json([]);
      return new Response('not found', { status: 404 });
    },
  };
}

function adapterOn(serve: FakeServe): { adapter: KiloAdapter; workspaceListing: string } {
  const tree = buildKiloFixtureTree();
  trees.push(tree);
  const adapter = new KiloAdapter({
    command: join(tree.root, 'no-kilo-here'),
    env: { PATH: '', KILO_DATA_DIR: tree.dataRoot },
    homeDir: tree.root,
    baseUrl: 'http://127.0.0.1:41999',
    serverPassword: 'fixture-password',
    fetch: serve.fetch as typeof globalThis.fetch,
    isManagedHostOwned: () => false,
  });
  return { adapter, workspaceListing: `/session?directory=${encodeURIComponent(join(tree.dataRoot, 'workspace'))}` };
}

const count = (serve: FakeServe, key: string) => serve.calls.filter((call) => call === key).length;
const timed = async <T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> => {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
};

test('a ready health answer serves back-to-back sweeps, and a fresh check replaces a timed-out one', async () => {
  const ready = fakeServe();
  const { adapter } = adapterOn(ready);
  await adapter.discoverSessions();
  await adapter.discoverSessions({ updatedAfter: 0 });
  expect(count(ready, '/global/health')).toBe(1);

  const hung = fakeServe();
  hung.hang.add('/global/health');
  const { adapter: waiting } = adapterOn(hung);
  const first = await timed(() => waiting.discoverSessions());
  // The health check ran into its own timeout, so the sweep listed the store's rows alone.
  expect(first.ms).toBeGreaterThanOrEqual(1_400);
  expect(first.value.length).toBeGreaterThan(0);
  const second = await timed(() => waiting.discoverSessions());
  expect(count(hung, '/global/health')).toBe(1);
  expect(second.ms).toBeLessThan(1_000);
  expect(second.value).toEqual(first.value);

  // A fresh check (here the managed-host readiness check) is never answered from memory, and
  // what it learns is what the next sweep uses.
  hung.hang.delete('/global/health');
  expect(await waiting.isManagedHostReady()).toBe(true);
  expect(count(hung, '/global/health')).toBe(2);
  await waiting.discoverSessions();
  expect(count(hung, '/global/health')).toBe(2);
  expect(hung.calls.some((call) => call.startsWith('/session?'))).toBe(true);
});

test('a listing that timed out is not sent again within its window; one the caller abandoned is', async () => {
  const hung = fakeServe();
  const { adapter, workspaceListing } = adapterOn(hung);
  hung.hang.add(workspaceListing);
  const first = await timed(() => adapter.discoverSessions());
  expect(first.ms).toBeGreaterThanOrEqual(2_900);
  expect(count(hung, workspaceListing)).toBe(1);
  const second = await timed(() => adapter.discoverSessions());
  expect(second.ms).toBeLessThan(1_000);
  expect(count(hung, workspaceListing)).toBe(1);
  // Answered as the timeout was: the same rows.
  expect(second.value).toEqual(first.value);

  const abandoned = fakeServe();
  const { adapter: other, workspaceListing: otherListing } = adapterOn(abandoned);
  abandoned.hang.add(otherListing);
  const controller = new AbortController();
  const leg = other.discoverSessions({ signal: controller.signal });
  const deadline = Date.now() + 2_000;
  while (abandoned.inFlight() === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(abandoned.inFlight()).toBeGreaterThan(0);
  controller.abort(new Error('the roster stopped waiting'));
  await leg.catch(() => undefined);
  abandoned.hang.delete(otherListing);
  await other.discoverSessions();
  expect(count(abandoned, otherListing)).toBe(2);
});

test.skipIf(process.platform === 'win32')('concurrent version probes of one binary share one launch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-kilo-probe-'));
  roots.push(root);
  const ledger = join(root, 'launches');
  writeFileSync(ledger, '');
  const executable = join(root, 'kilo');
  writeFileSync(executable, `#!/bin/sh\necho x >> '${ledger}'\nsleep 0.3\necho 7.8.32\n`, { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin' };
  const probes = await Promise.all([probeKilo(executable, env), probeKilo(executable, env), probeKilo(executable, env)]);
  for (const probe of probes) expect(probe.standing).toBe('measured');
  expect(readFileSync(ledger, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
  expect((await probeKilo(executable, env)).standing).toBe('measured');
  expect(readFileSync(ledger, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
});
