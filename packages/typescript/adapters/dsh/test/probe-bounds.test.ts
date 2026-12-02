/**
 * What the DeepSeek Harness adapter may cost the broker while it only asks questions.
 *
 * The managed-launch preflight reads `dsh --version` on every readiness poll and
 * every unready supervision tick. It ran synchronously, so a slow dsh start froze
 * every request the broker was serving. The contract fingerprint had no deadline,
 * so a port that accepted and never answered held the roster leg that asked for
 * good. These scenarios use a fake executable and a fake fetch only: no dsh, no
 * host, no port.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DSH_CURRENT_VERSION } from '../src/compatibility.ts';
import type { DshFetch } from '../src/envelope.ts';
import { DSH_VERSION_FAILURE_TTL_MS, DSH_VERSION_SUCCESS_TTL_MS } from '../src/executable-version.ts';
import { DshAdapter } from '../src/implementation.ts';

const root = mkdtempSync(join(tmpdir(), 'cosyncing-dsh-probe-'));
/** Never dialled: every request below goes to an injected fake. */
const FAKE_BASE_URL = 'http://127.0.0.1:38911';
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A `dsh` that logs each start, optionally sleeps, and fails while `<dir>/fail` exists. */
function fakeDsh(name: string, sleepSeconds = 0): { path: string; starts: () => number; failing: (on: boolean) => void } {
  const ledger = join(root, `${name}.starts`);
  const failFlag = join(root, `${name}.fail`);
  const path = join(root, name);
  writeFileSync(path, [
    '#!/bin/sh',
    `echo start >> '${ledger}'`,
    `if [ -f '${failFlag}' ]; then exit 1; fi`,
    ...(sleepSeconds > 0 ? [`sleep ${sleepSeconds}`] : []),
    `echo '${DSH_CURRENT_VERSION}'`,
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return {
    path,
    starts: () => (existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean).length : 0),
    failing: (on) => {
      if (on) appendFileSync(failFlag, '');
      else rmSync(failFlag, { force: true });
    },
  };
}

function launchAdapter(executable: string, now: () => number = Date.now): DshAdapter {
  return new DshAdapter({
    baseUrl: FAKE_BASE_URL,
    homeDir: root,
    env: {},
    resolveExecutable: (command) => (command === 'dsh' ? executable : undefined),
    now,
  });
}

/** `work`'s answer, and the longest gap a 10 ms interval timer saw while it ran: the event loop's stall. */
async function withTimerGap<T>(work: () => Promise<T>): Promise<{ value: T; gap: number }> {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const at = performance.now();
    longest = Math.max(longest, at - last);
    last = at;
  }, 10);
  try {
    const value = await work();
    return { value, gap: Math.max(longest, performance.now() - last) };
  } finally {
    clearInterval(timer);
  }
}

describe.skipIf(process.platform === 'win32')('the managed-launch version read', () => {
  test('a dsh that takes two seconds to print its version does not stall the event loop', async () => {
    const slow = fakeDsh('dsh-slow', 2);
    const startedAt = performance.now();
    const { value: descriptor, gap } = await withTimerGap(() => launchAdapter(slow.path).describeManagedHost());
    // The child really took its two seconds, and the loop kept turning throughout.
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_900);
    expect(gap).toBeLessThan(400);
    expect(slow.starts()).toBe(1);
    expect(descriptor?.launch?.command).toBe(slow.path);
  }, 20_000);

  test('concurrent describes share one child, and an unchanged executable is read again only after an hour', async () => {
    const fake = fakeDsh('dsh-cached');
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    const adapter = launchAdapter(fake.path, () => clock);
    const [first, second] = await Promise.all([adapter.describeManagedHost(), adapter.describeManagedHost()]);
    expect(fake.starts()).toBe(1);
    expect(first?.launch).not.toBeNull();
    expect(second?.launch).not.toBeNull();
    clock += DSH_VERSION_SUCCESS_TTL_MS - 1;
    expect((await adapter.describeManagedHost())?.launch).not.toBeNull();
    expect(fake.starts()).toBe(1);
    clock += 1;
    await adapter.describeManagedHost();
    expect(fake.starts()).toBe(2);
  });

  test('a rewritten executable is read again at once', async () => {
    const fake = fakeDsh('dsh-replaced');
    const adapter = launchAdapter(fake.path, () => Date.parse('2026-12-02T00:00:00.000Z'));
    await adapter.describeManagedHost();
    expect(fake.starts()).toBe(1);
    // An in-place update: same path, new mtime (and ctime).
    const later = new Date('2026-12-02T01:00:00.000Z');
    utimesSync(fake.path, later, later);
    await adapter.describeManagedHost();
    expect(fake.starts()).toBe(2);
  });

  test('a failed read refuses the launch and is not retried inside its window', async () => {
    const fake = fakeDsh('dsh-failing');
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    const adapter = launchAdapter(fake.path, () => clock);
    fake.failing(true);
    expect((await adapter.describeManagedHost())?.launch).toBeNull();
    fake.failing(false);
    clock += DSH_VERSION_FAILURE_TTL_MS - 1;
    expect((await adapter.describeManagedHost())?.launch).toBeNull();
    expect(fake.starts()).toBe(1);
    clock += 1;
    expect((await adapter.describeManagedHost())?.launch).not.toBeNull();
    expect(fake.starts()).toBe(2);
  });
});

describe('the contract fingerprint', () => {
  test('a port that never answers costs one bounded probe, remembered for the roster and for no other caller', async () => {
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    let gets = 0;
    let answering: 'never' | 'refused' = 'never';
    const fetchImpl = ((_url: string, init: { method?: string }) => {
      if ((init.method ?? 'POST') !== 'GET') return Promise.resolve({ status: 404, text: async () => 'no route' });
      gets += 1;
      // The hung case ignores any abort signal: the deadline must hold without it.
      return answering === 'never' ? new Promise(() => {}) : Promise.reject(new Error('connection refused'));
    }) as unknown as DshFetch;
    const adapter = new DshAdapter({
      baseUrl: FAKE_BASE_URL,
      homeDir: root,
      env: {},
      resolveExecutable: () => undefined,
      fetchImpl,
      now: () => clock,
    });
    // The roster's availability read: the registry always hands it the leg's signal. A timeout
    // fails the read, so the registry keeps the last rows; a refusal answers false.
    const sweep = (): Promise<boolean | 'failed'> =>
      adapter.isAvailable({ signal: new AbortController().signal }).catch(() => 'failed' as const);

    const startedAt = performance.now();
    const { value: available, gap } = await withTimerGap(sweep);
    const elapsed = performance.now() - startedAt;
    expect(available).toBe('failed');
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(8_000);
    expect(gap).toBeLessThan(400);
    expect(gets).toBe(1);

    // Later sweeps inside the window fail at once, without asking the port.
    const repeatedAt = performance.now();
    expect(await sweep()).toBe('failed');
    expect(performance.now() - repeatedAt).toBeLessThan(500);
    clock += 29_999;
    expect(await sweep()).toBe('failed');
    expect(gets).toBe(1);

    // Once the window has passed the port is asked again; a refused connection is cheap, answers
    // false, and is not remembered.
    clock += 1;
    answering = 'refused';
    expect(await sweep()).toBe(false);
    expect(await sweep()).toBe(false);
    expect(gets).toBe(3);

    // A lookup outside the sweep asks the port even while a timeout stands.
    answering = 'never';
    expect(await sweep()).toBe('failed');
    expect(gets).toBe(4);
    answering = 'refused';
    expect(await adapter.isAvailable()).toBe(false);
    expect(gets).toBe(5);

    // So does a managed start or supervision check, which reads a timeout as not ready.
    answering = 'never';
    expect(await sweep()).toBe('failed');
    expect(gets).toBe(6);
    answering = 'refused';
    expect(await adapter.isManagedHostReady()).toBe(false);
    expect(gets).toBe(7);
  }, 40_000);

  test('a timeout fails the roster read with a reason, and create availability reads it as unavailable', async () => {
    let gets = 0;
    const fetchImpl = ((_url: string, init: { method?: string }) => {
      if ((init.method ?? 'POST') !== 'GET') return Promise.resolve({ status: 404, text: async () => 'no route' });
      gets += 1;
      return new Promise(() => {});
    }) as unknown as DshFetch;
    const adapter = new DshAdapter({
      baseUrl: FAKE_BASE_URL,
      homeDir: root,
      env: {},
      resolveExecutable: () => undefined,
      fetchImpl,
    });
    const failure = await adapter.isAvailable({ signal: new AbortController().signal }).then(
      (value) => `answered ${value}`,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(failure).toContain('did not answer its contract check');
    expect(gets).toBe(1);
    // Create availability asks the port afresh and answers false rather than throwing.
    expect(await adapter.canCreateSession()).toBe(false);
    expect(gets).toBe(2);
  }, 20_000);
});
