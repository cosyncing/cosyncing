/**
 * The installed-generation probe runs `opencode --version` off the event loop, once per binary
 * identity, and remembers the answer. Every case uses its own fake CLI (a shell script that records
 * each launch in a ledger), so no installed OpenCode is ever run and no case sees another's cache.
 */
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachedOpencodeGeneration,
  opencodeGeneration,
  opencodeGenerationForLaunch,
  OPENCODE_VERSION_FAILURE_RETRY_MS,
} from '../src/generation.ts';

const posix = process.platform !== 'win32';
const roots: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FakeCli {
  executable: string;
  env: NodeJS.ProcessEnv;
  launches(): number[];
  /** Replace the script: a new size and mtime, so a new binary identity. */
  replace(body: { version?: string; exit?: number; sleep?: string }): void;
}

function fakeCli(body: { version?: string; exit?: number; sleep?: string }): FakeCli {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-opencode-probe-'));
  roots.push(root);
  const executable = join(root, 'opencode');
  const ledger = join(root, 'launches');
  writeFileSync(ledger, '');
  const write = (next: { version?: string; exit?: number; sleep?: string }) => {
    writeFileSync(executable, [
      '#!/bin/sh',
      `echo "$$" >> '${ledger}'`,
      // exec, so the probe's own pid is the sleeping process its timeout has to kill.
      ...(next.sleep ? [`[ "${next.sleep}" = forever ] && exec sleep 30`, `sleep ${next.sleep}`] : []),
      `echo '${next.version ?? '1.18.16'}'`,
      `exit ${next.exit ?? 0}`,
      '',
    ].join('\n'), { mode: 0o755 });
  };
  write(body);
  return {
    executable,
    env: { PATH: '/usr/bin:/bin' },
    launches: () => readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(Number),
    replace: (next) => {
      write(next);
      appendFileSync(executable, `# ${Date.now()}\n`);
    },
  };
}

/** Largest gap between ticks of a 10 ms interval while `work` runs. */
async function eventLoopGap<T>(work: () => Promise<T>): Promise<{ value: T; gapMs: number; elapsedMs: number }> {
  let last = performance.now();
  let gapMs = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last - 10);
    last = now;
  }, 10);
  const started = performance.now();
  try {
    const value = await work();
    // One more turn, so a probe that held the loop to its very end still shows as a gap.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { value, gapMs, elapsedMs: performance.now() - started };
  } finally {
    clearInterval(tick);
  }
}

test.skipIf(!posix)('a slow version probe leaves the event loop running', async () => {
  const cli = fakeCli({ sleep: '2' });
  const { value, gapMs, elapsedMs } = await eventLoopGap(() => opencodeGeneration(cli.env, process.platform, cli.executable));
  expect(value).toMatchObject({ kind: 'v1', version: '1.18.16' });
  // It really waited on the sleeping binary, and the 10 ms timer kept firing meanwhile; a
  // synchronous spawn would show one gap of about two seconds.
  expect(elapsedMs).toBeGreaterThanOrEqual(1_900);
  expect(gapMs).toBeLessThan(500);
});

test.skipIf(!posix)('concurrent readers share one probe and the answer is remembered', async () => {
  const cli = fakeCli({ sleep: '0.3', version: 'opencode v2.1.4' });
  expect(cachedOpencodeGeneration(cli.env, process.platform, cli.executable)).toBeUndefined();
  const answers = await Promise.all([
    opencodeGeneration(cli.env, process.platform, cli.executable),
    opencodeGeneration(cli.env, process.platform, cli.executable),
    opencodeGenerationForLaunch(cli.env, process.platform, cli.executable),
  ]);
  for (const answer of answers) expect(answer).toMatchObject({ kind: 'v2', version: '2.1.4' });
  expect(cli.launches()).toHaveLength(1);
  expect(cachedOpencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v2' });
  expect(await opencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v2' });
  expect(cli.launches()).toHaveLength(1);
});

test.skipIf(!posix)('a failed probe is not repeated by readers until its retry time', async () => {
  const cli = fakeCli({ exit: 1 });
  const start = Date.now();
  setSystemTime(start);
  expect((await opencodeGeneration(cli.env, process.platform, cli.executable)).kind).toBe('unparsable');
  expect((await opencodeGeneration(cli.env, process.platform, cli.executable)).kind).toBe('unparsable');
  expect(cachedOpencodeGeneration(cli.env, process.platform, cli.executable)?.kind).toBe('unparsable');
  expect(cli.launches()).toHaveLength(1);
  setSystemTime(start + OPENCODE_VERSION_FAILURE_RETRY_MS - 1);
  await opencodeGeneration(cli.env, process.platform, cli.executable);
  expect(cli.launches()).toHaveLength(1);
  // A launch boundary still retries once, whatever a reader remembered.
  await opencodeGenerationForLaunch(cli.env, process.platform, cli.executable);
  expect(cli.launches()).toHaveLength(2);
  setSystemTime(start + 2 * OPENCODE_VERSION_FAILURE_RETRY_MS + 1);
  await opencodeGeneration(cli.env, process.platform, cli.executable);
  expect(cli.launches()).toHaveLength(3);
});

test.skipIf(!posix)('a hung probe is killed at its timeout and remembered as a failure', async () => {
  const cli = fakeCli({ sleep: 'forever' });
  const { value, gapMs, elapsedMs } = await eventLoopGap(() => opencodeGeneration(cli.env, process.platform, cli.executable));
  expect(value.kind).toBe('unparsable');
  expect(elapsedMs).toBeLessThan(6_000);
  expect(gapMs).toBeLessThan(500);
  const [pid] = cli.launches();
  expect(pid).toBeDefined();
  expect(() => process.kill(pid!, 0)).toThrow();
  await opencodeGeneration(cli.env, process.platform, cli.executable);
  expect(cli.launches()).toHaveLength(1);
});

test.skipIf(!posix)('a replaced binary is probed again, and a reader that cannot wait keeps the last answer meanwhile', async () => {
  const cli = fakeCli({ version: '1.18.16' });
  expect(await opencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v1', version: '1.18.16' });
  cli.replace({ version: '2.2.0', sleep: '0.3' });
  // Same path, new size and mtime: the cached answer no longer stands, the probe starts in the
  // background, and the reader is given the last answer for this path until it finishes.
  expect(cachedOpencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v1' });
  expect(await opencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v2', version: '2.2.0' });
  expect(cli.launches()).toHaveLength(2);
  expect(cachedOpencodeGeneration(cli.env, process.platform, cli.executable)).toMatchObject({ kind: 'v2' });
});

test('an absent binary needs no probe', async () => {
  const env = { PATH: mkdtempSync(join(tmpdir(), 'cosyncing-opencode-absent-')) };
  roots.push(env.PATH);
  expect(await opencodeGeneration(env, process.platform, 'opencode')).toEqual({ kind: 'absent' });
  expect(cachedOpencodeGeneration(env, process.platform, 'opencode')).toEqual({ kind: 'absent' });
});
