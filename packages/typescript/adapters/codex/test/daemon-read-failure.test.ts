/**
 * A daemon that did not answer is not dialled again by every roster sweep.
 *
 * The roster reuses a daemon answer for five seconds, shorter than its own cadence, and kept no
 * failure at all, so each sweep dialled a dead or silent control socket again: twice, for the loaded
 * set and for activity. A failure now stands for a short window, against the socket file it failed
 * on; an answer ends it. Everything runs against a scratch CODEX_HOME with the loaded-thread reads
 * injected, so no daemon, socket or Codex CLI on this host is touched.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'cosyncing-codex-read-failure-'));
const previous = {
  home: process.env.CODEX_HOME,
  sync: process.env.COSYNCING_CODEX_SYNC_SERVER,
  sock: process.env.COSYNCING_CODEX_APP_SERVER_SOCK,
  bin: process.env.COSYNCING_CODEX_BIN,
};
mkdirSync(join(home, 'sessions'), { recursive: true });
mkdirSync(join(home, 'bin'));
// Resolved, never run: it exits non-zero if anything does.
const fakeCodexBin = join(home, 'bin', 'codex');
writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.CODEX_HOME = home;
process.env.COSYNCING_CODEX_SYNC_SERVER = '1';
// Pointed at a path nothing binds: the adapter never starts or adopts a daemon for an explicit socket.
process.env.COSYNCING_CODEX_APP_SERVER_SOCK = join(home, 'absent.sock');
process.env.COSYNCING_CODEX_BIN = fakeCodexBin;
const { CODEX_DAEMON_READ_FAILURE_RETRY_MS, CodexAdapter } = await import('../src/index.ts');

afterAll(() => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  restore('CODEX_HOME', previous.home);
  restore('COSYNCING_CODEX_SYNC_SERVER', previous.sync);
  restore('COSYNCING_CODEX_APP_SERVER_SOCK', previous.sock);
  restore('COSYNCING_CODEX_BIN', previous.bin);
  rmSync(home, { recursive: true, force: true });
});

const noTerminals = async () => ({
  attributed: new Set<string>(),
  unattributed: [],
  privateThreadIds: new Set<string>(),
  privateUnattributed: [],
  unknownUnattributed: [],
  unknownThreadIds: new Set<string>(),
  candidates: [],
  socketDiagAvailable: true,
  processScanAvailable: true,
});

describe.skipIf(process.platform === 'win32')('a failed daemon read on the roster path', () => {
  test('is not retried by later sweeps inside its window, and an answer is reused as before', async () => {
    let answering = false;
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    const reads = { loaded: 0, activity: 0 };
    const adapter = new CodexAdapter({
      queryLoadedThreadIds: async () => {
        reads.loaded += 1;
        if (!answering) throw new Error('daemon transport failed');
        return new Set<string>();
      },
      queryLoadedThreadActivities: async () => {
        reads.activity += 1;
        if (!answering) throw new Error('daemon transport failed');
        return [];
      },
      scanCodexTuiPresence: noTerminals,
      daemonReadClock: () => clock,
    });

    await adapter.discoverSessions();
    expect(reads).toEqual({ loaded: 1, activity: 1 });
    await adapter.discoverSessions();
    clock += CODEX_DAEMON_READ_FAILURE_RETRY_MS - 1;
    await adapter.discoverSessions();
    expect(reads).toEqual({ loaded: 1, activity: 1 });

    clock += 1;
    answering = true;
    await adapter.discoverSessions();
    expect(reads).toEqual({ loaded: 2, activity: 2 });
    // A success is kept for the existing short window, exactly as before.
    await adapter.discoverSessions();
    expect(reads).toEqual({ loaded: 2, activity: 2 });
  });

  test('ends as soon as the socket file changes', async () => {
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    let reads = 0;
    const adapter = new CodexAdapter({
      queryLoadedThreadIds: async () => {
        reads += 1;
        throw new Error('daemon transport failed');
      },
      // Any answer from the daemon ends the memory, so both reads fail here.
      queryLoadedThreadActivities: async () => { throw new Error('daemon transport failed'); },
      scanCodexTuiPresence: noTerminals,
      daemonReadClock: () => clock,
    });
    await adapter.discoverSessions();
    expect(reads).toBe(1);
    clock += 1_000;
    await adapter.discoverSessions();
    expect(reads).toBe(1);
    // Something now sits at the control-socket path: the failure spoke for the absent one only.
    writeFileSync(join(home, 'absent.sock'), '');
    try {
      await adapter.discoverSessions();
      expect(reads).toBe(2);
    } finally {
      rmSync(join(home, 'absent.sock'), { force: true });
    }
  });
});
