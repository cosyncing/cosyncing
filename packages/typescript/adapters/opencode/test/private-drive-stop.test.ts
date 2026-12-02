/**
 * A Stop sent while a private Drive turn is still launching stops that turn. A private turn is
 * announced as running before its `opencode run` child starts, while the installed version is
 * read; a Stop in that window used to answer that nothing was running, and the turn then ran
 * anyway. A fake serve and a fake CLI stand in for OpenCode: no installed OpenCode is run and no
 * real store is read.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@cosyncing/adapter-api';
import { OpenCodeAdapter } from '../src/index.ts';

const posix = process.platform !== 'win32';
const root = mkdtempSync(join(tmpdir(), 'cosyncing-opencode-drive-stop-'));
const bin = join(root, 'bin');
const versionLedger = join(root, 'version-reads');
const savedEnv = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OPENCODE_URL: process.env.OPENCODE_URL };

/** The fake CLI. A version read is logged and may be slowed; a `run` lasts until it is killed.
 *  Each body has its own length, so rewriting the script gives the binary a new identity and its
 *  version is read again. */
function writeCli(versionDelay: string | undefined): void {
  writeFileSync(join(bin, 'opencode'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then',
    `  echo read >> '${versionLedger}'`,
    ...(versionDelay ? [`  sleep ${versionDelay}`] : []),
    "  echo '1.18.16'",
    '  exit 0',
    'fi',
    'exec sleep 30',
    '',
  ].join('\n'), { mode: 0o755 });
}

const versionReads = (): number =>
  existsSync(versionLedger) ? readFileSync(versionLedger, 'utf8').split('\n').filter(Boolean).length : 0;

async function until(what: string, condition: () => boolean, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeAll(() => {
  mkdirSync(bin, { recursive: true });
  writeCli(undefined);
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

test.skipIf(!posix)('a Stop sent while a private Drive turn is launching stops it once its child starts', async () => {
  // One stored session, in a directory that exists: the turn's child starts there.
  const id = 'ses_drive_stop';
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const data = join(root, 'data');
  mkdirSync(join(data, 'storage', 'session', 'project'), { recursive: true });
  const now = Date.now();
  writeFileSync(join(data, 'storage', 'session', 'project', `${id}.json`), JSON.stringify({
    id, slug: 'drive-stop', directory: workspace, title: 'Drive stop', time: { created: now, updated: now },
  }));
  // An OpenCode 1 serve that lists nothing: the session is the store's.
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/info') return new Response('not found', { status: 404 });
      if (url.pathname === '/global/event') return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
      if (url.pathname === '/session/status') return Response.json({});
      return Response.json([]);
    },
  });
  const adapter = new OpenCodeAdapter({ baseUrl: `http://127.0.0.1:${server.port}`, storageDir: data });
  const connection = await adapter.attach(id, 'resume');
  const messages: AgentMessage[] = [];
  const unsubscribe = connection.subscribe((message) => { messages.push(message); });
  try {
    expect(await connection.runCommand?.('stop')).toEqual({ notice: 'No private Drive turn is running.' });

    // A new binary whose version takes a second to read holds the turn in its launch window.
    writeCli('1');
    const readsBefore = versionReads();
    const sending = connection.sendPrompt({ text: 'stop me before I start' });
    const settled = sending.then(() => 'sent', (error: unknown) => String(error));
    await until('the launch to read the new version', () => versionReads() > readsBefore);
    expect(await connection.runCommand?.('stop')).toEqual({ notice: 'Stopped the private Drive turn.' });

    // The child, which would run for 30 s, is stopped as soon as it starts.
    const stoppedAt = performance.now();
    expect(await settled).toBe('sent');
    expect(performance.now() - stoppedAt).toBeLessThan(10_000);
    const fields = (message: AgentMessage): { type?: string; status?: string; semantic?: { kind?: string } } =>
      message as unknown as { type?: string; status?: string; semantic?: { kind?: string } };
    expect(messages.some((message) => fields(message).type === 'run-summary' && fields(message).status === 'cancelled')).toBe(true);
    expect(messages.some((message) => fields(message).type === 'notice' && fields(message).semantic?.kind === 'interruption')).toBe(true);
    expect(messages.some((message) => fields(message).type === 'error')).toBe(false);
  } finally {
    unsubscribe();
    await connection.close();
    server.stop(true);
  }
}, 30_000);
