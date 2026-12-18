/**
 * Zero-cost Codex resume adapter tests backed by a fake `codex app-server --stdio` binary.
 *
 *   bun run packages/typescript/broker/test/codex/resume-fake.ts
 */
export {};
// First: the adapter fixes its session store when it loads, and admits only rollouts inside it.
import { CODEX_TEST_SESSIONS } from '../helpers/codex-test-home.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { CodexAsyncQuestionTracker } from '../../../adapters/codex/src/async-user-input.ts';
import { testCodexAppDaemon } from './app-daemon.ts';
import { FakeCodexDaemon as SharedAppDaemon } from '../helpers/fake-codex-daemon.ts';
import { testBackgroundLedger, testBackgroundIncrementalReconnect, testBackgroundReconciliation, testBackgroundDaemonAndClients } from './background-commands.ts';
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  truncateSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AgentRegistry,
  isControlRefusedError,
  isNativeSessionUnresumableError,
  isOwnershipConflictError,
} from '../../../adapter-api/src/index.ts';
import {
  CodexAdapter,
  codexLiveSyncEnabled,
  codexAppServerSocketFingerprint,
  type CodexAttachDiagnostic,
} from '../../../adapters/codex/src/index.ts';
import { inspectCodexRuntimeSocket } from '../../../adapters/codex/src/runtime-socket.ts';
import {
  codexModelCatalogSources,
  codexProviderConfigOverride,
  codexThreadConfigOverride,
  resolveCodexProfile,
  resolveCodexModelProvider,
} from '../../../adapters/codex/src/provider-resolver.ts';
import { AttentionService } from '../../src/attention/attention-service.ts';
import { authoritativeLiveOwners, overlayAuthoritativeOwner } from '../../src/roster/roster-overlay.ts';
import { driveAttachRefusalCode } from '../../src/sessions/client-message-policy.ts';
import { Hub, ManagedConn } from '../../src/sessions/hub.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = () => Math.random().toString(36).slice(2, 8);

const testFilterExpr = process.env.COSYNCING_TEST_FILTER?.trim();
let testNameFilter: (name: string) => boolean = () => true;
if (testFilterExpr) {
  const parsedRegex = testFilterExpr.match(/^\/(.+)\/([gimsuy]*)$/);
  if (parsedRegex) {
    try {
      const pattern = parsedRegex[1] ?? '';
      const flags = parsedRegex[2] ?? '';
      const re = new RegExp(pattern, flags);
      testNameFilter = (name) => {
        re.lastIndex = 0;
        return re.test(name);
      };
    } catch {
      testNameFilter = (name) => name.includes(testFilterExpr);
    }
  } else {
    testNameFilter = (name) => name.includes(testFilterExpr);
  }
}

type ResultKind = 'pass' | 'fail' | 'skip';
const results: { name: string; kind: ResultKind; detail: string }[] = [];

async function test(name: string, fn: () => Promise<[boolean, string]>): Promise<void> {
  if (!testNameFilter(name)) {
    results.push({ name, kind: 'skip', detail: `SKIP (COSYNCING_TEST_FILTER=${testFilterExpr})` });
    console.log(`SKIP  ${name}`);
    return;
  }
  const t0 = Date.now();
  try {
    const [ok, detail] = await fn();
    console.log(`TIME ${Date.now()-t0} ${name}`);
    results.push({ name, kind: ok ? 'pass' : 'fail', detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  } catch (err) {
    const detail = err instanceof Error ? err.stack ?? String(err) : String(err);
    results.push({ name, kind: 'fail', detail });
    console.log(`FAIL  ${name}  — threw: ${detail}`);
  }
}

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(50);
  }
  return false;
}

function fakeCodexDir(scriptBody: string): { dir: string; rollout: string; fake: string; marker: string } {
  // Inside the adapter's session store, so the fixture rollout is one it may attach.
  const dir = join(CODEX_TEST_SESSIONS, `cosyncing-codex-fake-${rand()}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const rollout = join(dir, 'rollout-2026-06-16T00-00-00-00000000-0000-4000-8000-000000000000.jsonl');
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'fake-thread', cwd: dir } }) + String.fromCharCode(10));
  const marker = join(dir, 'markers.jsonl');
  const fake = join(binDir, 'codex');
  // A fake must answer the native calls it does not model: left unanswered, `thread/read`,
  // `thread/turns/list`, `thread/goal/get` and `thread/settings/update` each cost the adapter its full
  // 5 s RPC timeout (a history read, a run-state repair, a settings push), which once made single
  // tests here take 5 to 20 s.
  const fallbacks: Record<string, string> = {
    'thread/read': "{ error: { code: -32601, message: 'not modelled by this fake' } }",
    'thread/turns/list': "{ error: { code: -32601, message: 'not modelled by this fake' } }",
    'thread/goal/get': "{ error: { code: -32601, message: 'not modelled by this fake' } }",
    'thread/settings/update': '{ result: {} }',
  };
  const unmodelled = Object.keys(fallbacks).filter((m) => !scriptBody.includes(`'${m}'`));
  const body = unmodelled.length === 0
    ? scriptBody
    : scriptBody.replace(
      'const msg = JSON.parse(raw);',
      `const msg = JSON.parse(raw);\n    const unmodelled = { ${unmodelled.map((m) => `${JSON.stringify(m)}: ${fallbacks[m]}`).join(', ')} }[msg.method];\n    if (unmodelled && msg.id !== undefined) { send({ id: msg.id, ...unmodelled }); continue; }`,
    );
  writeFileSync(fake, body.replace(/__DIR__/g, dir).replace(/__ROLLOUT__/g, rollout).replace(/__MARKER__/g, marker));
  chmodSync(fake, 0o755);
  return { dir, rollout, fake, marker };
}

function readMarkers(marker: string): any[] {
  try {
    return readFileSync(marker, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, any> => entry !== null && typeof entry === 'object');
  } catch {
    return [];
  }
}

async function withFakeCodex<T>(scriptBody: string, fn: (rollout: string, dir: string, marker: string) => Promise<T>): Promise<T> {
  const { dir, rollout, fake, marker } = fakeCodexDir(scriptBody);
  const oldBin = process.env.COSYNCING_CODEX_BIN;
  const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
  process.env.COSYNCING_CODEX_BIN = fake;
  // A fake stdio executable must never probe the developer's real daemon.
  // Dedicated daemon fixtures override this absent, fixture-local endpoint.
  process.env.COSYNCING_CODEX_APP_SERVER_SOCK = join(dir, 'unused-app-server.sock');
  try {
    return await fn(rollout, dir, marker);
  } finally {
    if (oldBin == null) delete process.env.COSYNCING_CODEX_BIN;
    else process.env.COSYNCING_CODEX_BIN = oldBin;
    if (oldSock == null) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
    rmSync(dir, { recursive: true, force: true });
  }
}

await test('pre-session Codex catalog is native, exact, and bounded', async () => {
  return await withCodexHome({ 'config.toml': 'model = "gpt-test"\n' }, async () => {
    return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'config/read') {
      send({ id: msg.id, result: { config: { model_provider: 'azure-openai' } } });
    } else if (msg.method === 'model/list') {
      send({ id: msg.id, result: {
        data: Array.from({ length: 300 }, (_, index) => ({
          id: 'model-' + index,
          displayName: 'Model ' + index,
          supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
          defaultReasoningEffort: 'high'
        })),
        nextCursor: null
      } });
    }
  }
}
`, async () => {
      const models = await new CodexAdapter().listModels();
      return [
        models.length === 256 &&
          models[0]?.providerID === 'azure-openai' &&
          models[0]?.modelID === 'model-0' &&
          models[0]?.reasoningEfforts?.[0]?.effort === 'high' &&
          models[255]?.modelID === 'model-255',
        `count=${models.length} first=${JSON.stringify(models[0])} last=${models.at(-1)?.modelID}`,
      ];
    });
  });
});

await test('Codex sync defaults respect Windows, persisted preferences, and explicit env precedence', async () => {
  const failures: string[] = [];
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const persisted of [undefined, true, false]) {
      const expected = platform !== 'win32' && persisted !== false;
      if (codexLiveSyncEnabled(persisted, platform, {}) !== expected) {
        failures.push(`${platform}/${persisted}: default`);
      }
      for (const value of ['1', 'true', 'YES', ' on ', '0', 'false', 'off', '']) {
        const enabled = ['1', 'true', 'YES', ' on '].includes(value);
        for (const key of ['COSYNCING_CODEX_SYNC_SERVER', 'COSYNCING_CODEX_LIVE']) {
          if (codexLiveSyncEnabled(persisted, platform, { [key]: value }) !== enabled) {
            failures.push(`${platform}/${persisted}/${key}=${value}`);
          }
        }
      }
      if (codexLiveSyncEnabled(persisted, platform, {
        COSYNCING_CODEX_SYNC_SERVER: '0', COSYNCING_CODEX_LIVE: '1',
      })) failures.push(`${platform}/${persisted}: legacy env overrode canonical env`);
    }
  }
  return [failures.length === 0, failures.join(', ')];
});

await test('createSession starts a durable no-prompt Codex thread', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let startCount = 0;
let historyMode;
const append = (value) =>
  require('node:fs').appendFileSync('__MARKER__', JSON.stringify(value) + '\\n');
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') {
      const unknown = Object.keys(msg.params || {}).filter(
        (key) => !['threadId', 'model', 'effort', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy'].includes(key),
      );
      if (unknown.length) {
        send({ id: msg.id, error: { message: 'unknown settings field: ' + unknown.join(',') } });
      } else {
        append({ kind: 'thread/settings/update', params: msg.params });
        send({ id: msg.id, result: {} });
      }
    } else if (msg.method === 'thread/name/set') {
      if (startCount && historyMode === 'legacy') {
        require('node:fs').writeFileSync('__ROLLOUT__', JSON.stringify({
          type: 'session_meta', payload: { id: 'created-thread', cwd: '__DIR__' }
        }) + '\\n');
      }
      send({ id: msg.id, result: {} });
    }
    else if (msg.method === 'thread/start') {
      const unknown = Object.keys(msg.params || {}).filter(
        (key) =>
          ![
            'cwd',
            'serviceName',
            'historyMode',
            'model',
            'modelProvider',
            'allowProviderModelFallback',
          ].includes(key),
      );
      if (unknown.length) {
        send({ id: msg.id, error: { message: 'unknown thread/start field: ' + unknown.join(',') } });
        continue;
      }
      startCount++;
      historyMode = msg.params.historyMode ?? 'paginated';
      append({ kind: 'thread/start', params: msg.params });
      send({ id: msg.id, result: {
        thread: {
          id: 'created-thread',
          sessionId: 'created-thread',
          path: '__ROLLOUT__',
          cwd: msg.params.cwd,
          name: 'Native created thread',
          createdAt: 1800000000,
          updatedAt: 1800000001,
          turns: []
        },
        cwd: msg.params.cwd,
        model: msg.params.model,
        modelProvider: msg.params.modelProvider,
        reasoningEffort: 'medium'
      } });
    } else if (msg.method === 'turn/start') {
      send({ id: msg.id, error: { message: 'createSession should not start a turn' } });
    }
  }
}
`, async (rollout, dir, marker) => {
    // Recent Codex allocates a path but writes nothing in paginated mode.
    rmSync(rollout);
    const adapter = new CodexAdapter();
    const info = await adapter.createSession({
      directory: dir,
      title: 'Created from app',
      model: {
        providerID: 'azure-openai',
        modelID: 'gpt-selected',
        reasoningEffort: 'high',
      },
    });
    const records = readMarkers(marker);
    const threadStart = records.find((record) => record.kind === 'thread/start');
    const settings = records.find(
      (record) => record.kind === 'thread/settings/update',
    );
    return [
      info.tool === 'codex' &&
        info.title === 'Created from app' &&
        info.cwd === dir &&
        info.attachMode === 'observe' &&
        info.control?.drive.state === 'observing' &&
        info.control?.drive.supported === true &&
        info.currentModel?.providerID === 'azure-openai' &&
        info.currentModel?.modelID === 'gpt-selected' &&
        info.currentModel?.reasoningEffort === 'high' &&
        threadStart?.params?.model === 'gpt-selected' &&
        threadStart?.params?.historyMode === 'legacy' &&
        threadStart?.params?.modelProvider === 'azure-openai' &&
        !Object.prototype.hasOwnProperty.call(
          threadStart?.params ?? {},
          'reasoningEffort',
        ) &&
        settings?.params?.threadId === 'created-thread' &&
        settings?.params?.model === 'gpt-selected' &&
        settings?.params?.effort === 'high' &&
        Buffer.from(info.id, 'base64url').toString('utf8') === rollout,
      `tool=${info.tool} title=${info.title} cwd=${info.cwd} attach=${info.attachMode} control=${info.control?.drive.state} model=${JSON.stringify(info.currentModel)} native=${JSON.stringify(records)}`,
    ];
  });
});

await test('Codex rename returns the accepted title without watcher rediscovery', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/name/set') {
      appendFileSync('__MARKER__', JSON.stringify({ kind: 'rename', params: msg.params }) + '\\n');
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout, dir, marker) => {
    const sessionId = Buffer.from(rollout, 'utf8').toString('base64url');
    const info = await new CodexAdapter().renameSession(sessionId, '  Accepted title  ');
    const rename = readMarkers(marker).find((entry) => entry.kind === 'rename');
    return [
      info.title === 'Accepted title' &&
        info.id === sessionId &&
        info.nativeId === 'fake-thread' &&
        info.cwd === dir &&
        info.attachMode === 'observe' &&
        info.control?.drive.state === 'observing' &&
        rename?.params?.threadId === 'fake-thread' &&
        rename?.params?.name === 'Accepted title',
      `info=${JSON.stringify(info)} native=${JSON.stringify(rename)}`,
    ];
  });
});

await test('app-server native timestamps map to user sentAt and run-summary', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const text = inputText(msg.params.input);
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1', createdAt: '2026-06-18T10:10:00.000Z' } } });
      send({ method: 'item/started', params: { turnId: 'turn1', item: { type: 'userMessage', id: 'u1', clientId: msg.params.clientUserMessageId, content: [{ type: 'text', text }], createdAt: '2026-06-18T10:09:59.000Z' } } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'answer1', text: 'timestamp ok' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed', createdAt: '2026-06-18T10:10:00.000Z', completedAt: '2026-06-18T10:10:04.000Z' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'timed prompt' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const user = messages.find((m) => m.type === 'user-message');
      const done = messages.find((m) => m.type === 'run-summary' && m.status === 'done');
      const totals = messages.find((m) => m.type === 'metadata-update' && m.key === 'runtimeTotals');
      return [
        user?.sentAt === Date.parse('2026-06-18T10:09:59.000Z') &&
          user?.turnId === 'turn1' &&
          done?.key === 'codex:run:turn1' &&
          done?.startedAt === Date.parse('2026-06-18T10:10:00.000Z') &&
          done?.completedAt === Date.parse('2026-06-18T10:10:04.000Z') &&
          done?.totalRuntimeMs === 4000 &&
          !('tokens' in done) &&
          totals?.value?.totalRuntimeMs === 4000 &&
          totals?.value?.turnCount === 1 &&
          totals?.value?.updatedAt === Date.parse('2026-06-18T10:10:04.000Z') &&
          totals?.value?.source === 'codex-app-server-live-only',
        `user=${JSON.stringify(user)} done=${JSON.stringify(done)} totals=${JSON.stringify(totals)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('item lifecycle times give the live prompt the sentAt its rollout record replays, and a file change its duration', async () => {
  // Frames in the shape Codex 0.172.0 streamed them (ids, paths and times are this fixture's). Since
  // 0.171 an item has no `createdAt`: its time is `startedAtMs`, and `completedAtMs` once it is done.
  return await withFakeCodex(`#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const record = (o) => appendFileSync('__ROLLOUT__', JSON.stringify(o) + String.fromCharCode(10));
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const threadId = 'fake-thread';
      const turnId = 'turn-times';
      const text = inputText(msg.params.input);
      const user = { type: 'userMessage', id: 'u-times', clientId: msg.params.clientUserMessageId ?? null, content: [{ type: 'text', text, text_elements: [] }] };
      const patch = { type: 'fileChange', id: 'call_times_patch', changes: [{ path: '__DIR__/notes.txt', kind: { type: 'add' }, diff: 'one line\\n' }] };
      const view = { type: 'imageView', id: 'call_times_view', path: '__DIR__/pixel.png' };
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null, startedAt: 1795837269, completedAt: null, durationMs: null } } });
      record({ timestamp: '2026-11-28T03:41:09.020Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
      send({ method: 'item/started', params: { threadId, turnId, startedAtMs: 1795837269026, item: { ...user, startedAtMs: 1795837269026, completedAtMs: null } } });
      record({ timestamp: '2026-11-28T03:41:09.026Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: turnId, started_at_ms: 1795837269026, completed_at_ms: 1795837269026, item: { type: 'UserMessage', id: 'u-times', content: [{ type: 'text', text, text_elements: [] }] } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 1795837269026, item: { ...user, startedAtMs: 1795837269026, completedAtMs: 1795837269026 } } });
      send({ method: 'item/started', params: { threadId, turnId, startedAtMs: 1795837269163, item: { ...patch, status: 'inProgress', startedAtMs: 1795837269163, completedAtMs: null } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 1795837269175, item: { ...patch, status: 'completed', startedAtMs: 1795837269163, completedAtMs: 1795837269175 } } });
      send({ method: 'item/started', params: { threadId, turnId, startedAtMs: 1795837269180, item: { ...view, startedAtMs: 1795837269180, completedAtMs: null } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 1795837269186, item: { ...view, startedAtMs: 1795837269180, completedAtMs: 1795837269186 } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 1795837269197, item: { type: 'agentMessage', id: 'msg_times', text: 'TIMES_DONE', phase: null, startedAtMs: 1795837269197, completedAtMs: 1795837269197 } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, items: [], status: 'completed', error: null, startedAt: 1795837269, completedAt: 1795837269, durationMs: 185 } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'timed by lifecycle' });
      await waitFor(() => messages.some((m) => m.type === 'model-output' && m.text === 'TIMES_DONE'), 5000);
      const user = messages.find((m) => m.type === 'user-message' && m.turnId === 'turn-times');
      const patch = messages.find((m) => m.type === 'tool-result' && m.callId === 'call_times_patch');
      const view = messages.find((m) => m.type === 'tool-result' && m.callId === 'call_times_view');
      const saved = ((await conn.getHistory()) as any[]).find((m) => m.type === 'user-message' && m.text === 'timed by lifecycle');
      return [
        user?.sentAt === 1795837269026 &&
          saved?.sentAt === user.sentAt &&
          patch?.durationMs === 12 &&
          view !== undefined && view.durationMs === undefined,
        `user=${user?.sentAt} saved=${saved?.sentAt} patch=${patch?.durationMs} view=${JSON.stringify(view?.durationMs)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR4b: the live prompt uses the canonical (turn, ordinal) identity and the terminal summary names it', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
let turnSeq = 0;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const text = inputText(msg.params.input);
      const turnId = 'turn' + (++turnSeq);
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId, createdAt: '2026-06-18T10:10:00.000Z' } } });
      send({ method: 'item/started', params: { turnId, item: { type: 'userMessage', id: 'native-' + turnId, clientId: msg.params.clientUserMessageId, content: [{ type: 'text', text }], createdAt: '2026-06-18T10:09:59.000Z' } } });
      // A repeated item/started for the SAME item must not mint a second identity.
      send({ method: 'item/started', params: { turnId, item: { type: 'userMessage', id: 'native-' + turnId, clientId: msg.params.clientUserMessageId, content: [{ type: 'text', text }], createdAt: '2026-06-18T10:09:59.000Z' } } });
      send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: 'answer-' + turnId, text: 'answer for ' + turnId } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: turnId, status: 'completed', createdAt: '2026-06-18T10:10:00.000Z', completedAt: '2026-06-18T10:10:04.000Z' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'identical prompt' });
      await waitFor(() => messages.some((m) => m.type === 'run-summary' && m.status === 'done'), 5000);
      const firstPrompts = messages.filter((m) => m.type === 'user-message');
      const firstDone = messages.find((m) => m.type === 'run-summary' && m.status === 'done');

      // The SAME text again, in a new turn, must stay a separate message.
      messages.length = 0;
      await conn.sendPrompt({ text: 'identical prompt' });
      await waitFor(() => messages.some((m) => m.type === 'run-summary' && m.status === 'done'), 5000);
      const secondPrompts = messages.filter((m) => m.type === 'user-message');
      const secondDone = messages.find((m) => m.type === 'run-summary' && m.status === 'done');

      // A repeated `item/started` re-emits the row, but under ONE identity — which is what the
      // client's key-based reduction needs. Two identities would be two rows.
      const firstKeys = [...new Set(firstPrompts.map((p) => p.key))];
      const secondKeys = [...new Set(secondPrompts.map((p) => p.key))];
      return [
        firstKeys.length === 1 &&
          firstKeys[0] === 'codex:turn1:u0' &&
          firstPrompts[0].turnId === 'turn1' &&
          // The terminal boundary carries the footer metadata AND names the rendered rows, so the
          // open turn grows its footer without a refresh or a durable-history replay.
          firstDone?.userMessageKey === 'codex:turn1:u0' &&
          firstDone?.assistantMessageKey === 'codex:turn1:answer-turn1:t' &&
          firstDone?.totalRuntimeMs === 4000 &&
          firstDone?.completedAt === Date.parse('2026-06-18T10:10:04.000Z') &&
          secondKeys.length === 1 &&
          secondKeys[0] === 'codex:turn2:u0' &&
          secondDone?.userMessageKey === 'codex:turn2:u0',
        `first=${JSON.stringify(firstPrompts.map((p) => p.key))} firstDone=${JSON.stringify(firstDone)} second=${JSON.stringify(secondPrompts.map((p) => p.key))} secondDone=${JSON.stringify(secondDone)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

// The live app-server completes a reasoning item as `{type: 'reasoning', id, summary: string[],
// content: string[]}` with the turn beside it; the rollout records the same item as
// `event_msg/item_completed` (a `Reasoning` item) and then `response_item/reasoning` with
// `{type, text}` parts, the item id and its turn. The fake below writes those real shapes (the
// text is invented) and delivers the live notifications the protocol defines, so the live path
// and the history read of one reasoning run through the adapter's own code.
await test('reasoning: a live reasoning item and its rollout copy are ONE row — same key, same text', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const record = (o) => appendFileSync('__ROLLOUT__', JSON.stringify(o) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const turnId = 'turn-r1';
      const threadId = 'fake-thread';
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      record({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'reasoning', id: 'rs_live_1', summary: [], content: [] } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs_live_1', delta: 'First part.', summaryIndex: 0 } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs_live_1', delta: 'Second part.', summaryIndex: 1 } });
      send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, itemId: 'rs_live_1', delta: 'Raw step.', contentIndex: 0 } });
      record({ type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: turnId, started_at_ms: 1, completed_at_ms: 2, item: { type: 'Reasoning', id: 'rs_live_1', summary_text: ['First part.', 'Second part.'], raw_content: ['Raw step.'] } } });
      record({ type: 'response_item', payload: { type: 'reasoning', id: 'rs_live_1', summary: [{ type: 'summary_text', text: 'First part.' }, { type: 'summary_text', text: 'Second part.' }], content: [{ type: 'reasoning_text', text: 'Raw step.' }], encrypted_content: null, internal_chat_message_metadata_passthrough: { turn_id: turnId } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 2, item: { type: 'reasoning', id: 'rs_live_1', summary: ['First part.', 'Second part.'], content: ['Raw step.'] } } });
      // Encrypted only: no text on either surface.
      record({ type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: turnId, started_at_ms: 3, completed_at_ms: 4, item: { type: 'Reasoning', id: 'rs_live_2', summary_text: [], raw_content: [] } } });
      record({ type: 'response_item', payload: { type: 'reasoning', id: 'rs_live_2', summary: [], encrypted_content: 'opaque', internal_chat_message_metadata_passthrough: { turn_id: turnId } } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 4, item: { type: 'reasoning', id: 'rs_live_2', summary: [], content: [] } } });
      record({ type: 'event_msg', payload: { type: 'agent_message', message: 'answer' } });
      record({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg_live_1', content: [{ type: 'output_text', text: 'answer' }] } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 5, item: { type: 'agentMessage', id: 'msg_live_1', text: 'answer' } } });
      record({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'think first' });
      await waitFor(() => messages.some((m) => m.type === 'model-output' && m.text === 'answer'), 5000);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const liveFinal = messages.filter((m) => m.type === 'thinking' && typeof m.text === 'string');
      const liveDeltaKeys = [...new Set(messages.filter((m) => m.type === 'thinking' && typeof m.delta === 'string').map((m) => m.key))];
      const history = await conn.getHistory();
      const historyThinking = history.filter((m: any) => m.type === 'thinking') as any[];
      const liveAnswer = messages.find((m) => m.type === 'model-output' && m.text === 'answer');
      const historyAnswer = history.find((m: any) => m.type === 'model-output' && m.text === 'answer') as any;
      return [
        liveFinal.length === 1 &&
          liveFinal[0].key === 'codex:turn-r1:rs_live_1:r' &&
          liveFinal[0].text === 'First part.\nSecond part.\nRaw step.' &&
          liveDeltaKeys.length === 1 && liveDeltaKeys[0] === liveFinal[0].key &&
          historyThinking.length === 1 &&
          historyThinking[0].key === liveFinal[0].key &&
          historyThinking[0].text === liveFinal[0].text &&
          // The assistant text beside it already shares one identity; the reasoning now does too.
          historyAnswer?.key === liveAnswer?.key,
        `live=${JSON.stringify(liveFinal.map((m) => ({ key: m.key, text: m.text })))} deltaKeys=${JSON.stringify(liveDeltaKeys)} history=${JSON.stringify(historyThinking.map((m) => ({ key: m.key, text: m.text })))} answer=${liveAnswer?.key}/${historyAnswer?.key}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

// A nested call inside a code-mode `exec` cell, or a user shell command, is written to the rollout
// only as `event_msg/item_completed`, and streamed live as an item (started, then completed). Each
// triple is one item from the real app-server (0.157.1): its rollout record, then the started and
// completed item it streamed (content invented for the capture, working directory rewritten). The
// fake below writes the records and streams the items, so the live rows come from the adapter's own
// live mapping and the saved rows from its history read. It streams each item with the lifecycle
// times Codex 0.171+ adds (`startedAtMs`, then `completedAtMs`), the same pair the record saves.
const STREAMED_TOOL_ITEMS: Array<[any, any, any]> = [
  [{"type": "CommandExecution", "id": "f2f435b6-4091-4c0b-a29f-5b1cc649a388", "command": ["/bin/bash", "-lc", "printf 'shell out\\n'"], "cwd": "file:///work/proj", "parsed_cmd": [{"type": "unknown", "cmd": "printf 'shell out\\n'"}], "source": "user_shell", "status": "completed", "stdout": "shell out\n", "stderr": "", "aggregated_output": "shell out\n", "exit_code": 0, "duration": {"secs": 0, "nanos": 8153766}, "formatted_output": "shell out\n"},
    {"type": "commandExecution", "id": "f2f435b6-4091-4c0b-a29f-5b1cc649a388", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc \"printf 'shell out\\\\n'\"", "cwd": "/work/proj", "processId": null, "source": "userShell", "status": "inProgress", "commandActions": [{"type": "unknown", "command": "printf 'shell out\\n'"}], "aggregatedOutput": null, "exitCode": null, "durationMs": null},
    {"type": "commandExecution", "id": "f2f435b6-4091-4c0b-a29f-5b1cc649a388", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc \"printf 'shell out\\\\n'\"", "cwd": "/work/proj", "processId": null, "source": "userShell", "status": "completed", "commandActions": [{"type": "unknown", "command": "printf 'shell out\\n'"}], "aggregatedOutput": "shell out\n", "exitCode": 0, "durationMs": 8}],
  [{"type": "CommandExecution", "id": "exec-c07db339-435a-4268-86ca-c6c6de654033", "process_id": "2866", "command": ["/bin/bash", "-lc", "echo 'it''s' \"$X\""], "cwd": "file:///work/proj", "parsed_cmd": [{"type": "unknown", "cmd": "echo 'it''s' \"$X\""}], "source": "unified_exec_startup", "status": "completed", "stdout": "its \n", "stderr": "", "aggregated_output": "its \n", "exit_code": 0, "duration": {"secs": 0, "nanos": 27070}, "formatted_output": "its \n"},
    {"type": "commandExecution", "id": "exec-c07db339-435a-4268-86ca-c6c6de654033", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc \"echo 'it''s' \\\"\"'$X\"'", "cwd": "/work/proj", "processId": "2866", "source": "unifiedExecStartup", "status": "inProgress", "commandActions": [{"type": "unknown", "command": "echo 'it''s' \"$X\""}], "aggregatedOutput": null, "exitCode": null, "durationMs": null},
    {"type": "commandExecution", "id": "exec-c07db339-435a-4268-86ca-c6c6de654033", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc \"echo 'it''s' \\\"\"'$X\"'", "cwd": "/work/proj", "processId": "2866", "source": "unifiedExecStartup", "status": "completed", "commandActions": [{"type": "unknown", "command": "echo 'it''s' \"$X\""}], "aggregatedOutput": "its \n", "exitCode": 0, "durationMs": 0}],
  [{"type": "CommandExecution", "id": "exec-ac2b4ae7-638a-4b55-bf7b-a3fd74541ce1", "process_id": "73473", "command": ["/bin/bash", "-lc", "pwd"], "cwd": "file:///work/proj/d%C3%ADr-%C3%BCn%C3%AF%2520pct", "parsed_cmd": [{"type": "unknown", "cmd": "pwd"}], "source": "unified_exec_startup", "status": "completed", "stdout": "/work/proj/dír-ünï%20pct\n", "stderr": "", "aggregated_output": "/work/proj/dír-ünï%20pct\n", "exit_code": 0, "duration": {"secs": 0, "nanos": 26411}, "formatted_output": "/work/proj/dír-ünï%20pct\n"},
    {"type": "commandExecution", "id": "exec-ac2b4ae7-638a-4b55-bf7b-a3fd74541ce1", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc pwd", "cwd": "/work/proj/dír-ünï%20pct", "processId": "73473", "source": "unifiedExecStartup", "status": "inProgress", "commandActions": [{"type": "unknown", "command": "pwd"}], "aggregatedOutput": null, "exitCode": null, "durationMs": null},
    {"type": "commandExecution", "id": "exec-ac2b4ae7-638a-4b55-bf7b-a3fd74541ce1", "pluginId": null, "scriptPath": null, "command": "/bin/bash -lc pwd", "cwd": "/work/proj/dír-ünï%20pct", "processId": "73473", "source": "unifiedExecStartup", "status": "completed", "commandActions": [{"type": "unknown", "command": "pwd"}], "aggregatedOutput": "/work/proj/dír-ünï%20pct\n", "exitCode": 0, "durationMs": 0}],
  [{"type": "FileChange", "id": "exec-df20ff01-890b-4fe4-8e78-419a64fcdc2f", "changes": {"/work/proj/a.txt": {"type": "update", "unified_diff": "@@ -1,2 +1,2 @@\n-old\n+new\n line2\n", "move_path": null}, "/work/proj/mv-src.txt": {"type": "update", "unified_diff": "@@ -1 +1 @@\n-one\n+two\n", "move_path": "/work/proj/mv-dst.txt"}, "/work/proj/alpha.txt": {"type": "add", "content": "a\n"}, "/work/proj/zeta.txt": {"type": "add", "content": "z\n"}, "/work/proj/mid dir/mu.txt": {"type": "add", "content": "m\n"}, "/work/proj/gone.txt": {"type": "delete", "content": "bye\n"}}, "status": "completed", "stdout": "Success. Updated the following files:\nA zeta.txt\nA alpha.txt\nA mid dir/mu.txt\nM a.txt\nM mv-dst.txt\nD gone.txt\n", "stderr": ""},
    {"type": "fileChange", "id": "exec-df20ff01-890b-4fe4-8e78-419a64fcdc2f", "changes": [{"path": "/work/proj/a.txt", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1,2 +1,2 @@\n-old\n+new\n line2\n"}, {"path": "/work/proj/alpha.txt", "kind": {"type": "add"}, "diff": "a\n"}, {"path": "/work/proj/gone.txt", "kind": {"type": "delete"}, "diff": "bye\n"}, {"path": "/work/proj/mid dir/mu.txt", "kind": {"type": "add"}, "diff": "m\n"}, {"path": "/work/proj/mv-src.txt", "kind": {"type": "update", "move_path": "/work/proj/mv-dst.txt"}, "diff": "@@ -1 +1 @@\n-one\n+two\n\n\nMoved to: /work/proj/mv-dst.txt"}, {"path": "/work/proj/zeta.txt", "kind": {"type": "add"}, "diff": "z\n"}], "status": "inProgress"},
    {"type": "fileChange", "id": "exec-df20ff01-890b-4fe4-8e78-419a64fcdc2f", "changes": [{"path": "/work/proj/a.txt", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1,2 +1,2 @@\n-old\n+new\n line2\n"}, {"path": "/work/proj/alpha.txt", "kind": {"type": "add"}, "diff": "a\n"}, {"path": "/work/proj/gone.txt", "kind": {"type": "delete"}, "diff": "bye\n"}, {"path": "/work/proj/mid dir/mu.txt", "kind": {"type": "add"}, "diff": "m\n"}, {"path": "/work/proj/mv-src.txt", "kind": {"type": "update", "move_path": "/work/proj/mv-dst.txt"}, "diff": "@@ -1 +1 @@\n-one\n+two\n\n\nMoved to: /work/proj/mv-dst.txt"}, {"path": "/work/proj/zeta.txt", "kind": {"type": "add"}, "diff": "z\n"}], "status": "completed"}],
  [{"type": "ImageView", "id": "exec-293474d2-3d3b-4762-b8c1-ccf048b24c84", "path": "file:///work/proj/pic%20dir/shot%20%C3%A9.png"},
    {"type": "imageView", "id": "exec-293474d2-3d3b-4762-b8c1-ccf048b24c84", "path": "/work/proj/pic dir/shot é.png"},
    {"type": "imageView", "id": "exec-293474d2-3d3b-4762-b8c1-ccf048b24c84", "path": "/work/proj/pic dir/shot é.png"}],
  [{"type": "McpToolCall", "id": "exec-ac6157df-19bd-42cc-a7c9-22cc44df13c4", "server": "fake", "tool": "lookup", "arguments": {"query": "alpha", "topn": 2}, "status": "completed", "result": {"content": [{"type": "text", "text": "found alpha"}], "structuredContent": {"hits": [{"title": "one"}], "total": 1}, "isError": false}, "duration": {"secs": 0, "nanos": 1113078}},
    {"type": "mcpToolCall", "id": "exec-ac6157df-19bd-42cc-a7c9-22cc44df13c4", "server": "fake", "tool": "lookup", "status": "inProgress", "arguments": {"query": "alpha", "topn": 2}, "appContext": null, "mcpAppUi": null, "pluginId": null, "readOnlyHint": null, "result": null, "error": null, "durationMs": null},
    {"type": "mcpToolCall", "id": "exec-ac6157df-19bd-42cc-a7c9-22cc44df13c4", "server": "fake", "tool": "lookup", "status": "completed", "arguments": {"query": "alpha", "topn": 2}, "appContext": null, "mcpAppUi": null, "pluginId": null, "readOnlyHint": null, "result": {"content": [{"type": "text", "text": "found alpha"}], "structuredContent": {"hits": [{"title": "one"}], "total": 1}, "_meta": null}, "error": null, "durationMs": 1}],
  [{"type": "McpToolCall", "id": "exec-722638a2-9760-43ed-9003-6f3fb3cf6aca", "server": "fake", "tool": "broken", "arguments": {}, "status": "failed", "error": {"message": "tool call error: tool call failed for `fake/broken`\n\nCaused by:\n    Mcp error: -32000: protocol failure"}, "duration": {"secs": 0, "nanos": 629511}},
    {"type": "mcpToolCall", "id": "exec-722638a2-9760-43ed-9003-6f3fb3cf6aca", "server": "fake", "tool": "broken", "status": "inProgress", "arguments": {}, "appContext": null, "mcpAppUi": null, "pluginId": null, "readOnlyHint": null, "result": null, "error": null, "durationMs": null},
    {"type": "mcpToolCall", "id": "exec-722638a2-9760-43ed-9003-6f3fb3cf6aca", "server": "fake", "tool": "broken", "status": "failed", "arguments": {}, "appContext": null, "mcpAppUi": null, "pluginId": null, "readOnlyHint": null, "result": null, "error": {"message": "tool call error: tool call failed for `fake/broken`\n\nCaused by:\n    Mcp error: -32000: protocol failure"}, "durationMs": 0}],
];

await test('tool items: a nested or user shell call streamed live and its rollout record are the SAME rows, once', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs';
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const record = (o) => appendFileSync('__ROLLOUT__', JSON.stringify(o) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const items = JSON.parse(readFileSync('__DIR__/items.json', 'utf8'));
      const turnId = 'turn-tools';
      const threadId = 'fake-thread';
      const done = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: turnId, started_at_ms: 1, completed_at_ms: 2, item } });
      const begun = (item) => ({ ...item, startedAtMs: 1, completedAtMs: null });
      const ended = (item) => ({ ...item, startedAtMs: 1, completedAtMs: 2 });
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      record({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
      // A model-issued call: streamed as an item too, but saved from its response items.
      const modelCall = ended({ ...items[1][2], id: 'call_model1' });
      record({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_model1', arguments: JSON.stringify({ cmd: 'ls' }) } });
      send({ method: 'item/started', params: { threadId, turnId, startedAtMs: 1, item: begun({ ...items[1][1], id: 'call_model1' }) } });
      record(done({ ...items[1][0], id: 'call_model1' }));
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 2, item: modelCall } });
      record({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_model1', output: 'a' } });
      record({ type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_cell1', name: 'exec', input: 'x' } });
      for (const [rollout, started, completed] of items) {
        send({ method: 'item/started', params: { threadId, turnId, startedAtMs: 1, item: begun(started) } });
        record(done(rollout));
        send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 2, item: ended(completed) } });
      }
      record({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_cell1', output: 'done' } });
      record({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } });
      send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 3, item: { type: 'agentMessage', id: 'msg_end', text: 'TOOLS_DONE' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
  }
}
`, async (rollout, dir) => {
    writeFileSync(join(dir, 'items.json'), JSON.stringify(STREAMED_TOOL_ITEMS));
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'use tools' });
      await waitFor(() => messages.some((m) => m.type === 'model-output' && m.text === 'TOOLS_DONE'), 5000);
      const ids = STREAMED_TOOL_ITEMS.map(([record]) => String(record.id));
      const isTool = (m: any) => m.type === 'tool-call' || m.type === 'tool-result';
      const live = messages.filter((m) => isTool(m) && ids.includes(m.callId));
      const history = (await conn.getHistory()).filter(isTool) as any[];
      const saved = history.filter((m) => ids.includes(m.callId));
      const canon = (value: unknown): string => JSON.stringify(value, (_key, v) => (
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
          : v
      ));
      const modelRows = history.filter((m) => m.callId === 'call_model1').map((m) => m.type);
      const durationOf = (kind: string) => saved.find((m) => m.type === 'tool-result' && m.callId === STREAMED_TOOL_ITEMS.find(([record]) => record.type === kind)?.[0].id)?.durationMs;
      return [
        live.length === ids.length * 2 &&
          canon(saved) === canon(live) &&
          // The lifecycle times reach both sides: a file change has no duration of its own, so its
          // row takes their span; a command keeps its own; an image view takes none.
          durationOf('FileChange') === 1 &&
          durationOf('CommandExecution') === 8 &&
          durationOf('ImageView') === undefined &&
          // The model-issued call keeps exactly its response-item rows.
          JSON.stringify(modelRows) === JSON.stringify(['tool-call', 'tool-result']),
        `live=${live.length} saved=${saved.length} equal=${canon(saved) === canon(live)} model=${JSON.stringify(modelRows)}`
          + ` durations=${JSON.stringify(['FileChange', 'CommandExecution', 'ImageView'].map(durationOf))}`
          + (canon(saved) === canon(live) ? '' : ` first-diff=${live.findIndex((m, i) => canon(m) !== canon(saved[i]))}`),
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR4b: one turn with more steers than the recent-item bound stays bounded and merges nothing', async () => {
  // The per-turn record used to retain EVERY item id and key, so one long steered turn grew for the
  // connection's lifetime. Ownership needs only the opening key and the ordinal needs only a
  // counter, so the re-delivery lookup is now a bounded window. What must NOT change is identity:
  // an item outside the window is issued a new ordinal, never merged into another message.
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const turnId = 'long-turn';
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId, createdAt: '2026-06-18T10:10:00.000Z' } } });
      const item = (n) => ({ type: 'userMessage', id: 'steer-' + n, content: [{ type: 'text', text: 'steer ' + n }], createdAt: '2026-06-18T10:09:59.000Z' });
      for (let n = 0; n < 100; n++) send({ method: 'item/started', params: { turnId, item: item(n) } });
      // Inside the recent window: re-delivery must keep its first identity.
      send({ method: 'item/started', params: { turnId, item: item(99) } });
      // Far outside it: a new ordinal is correct; merging it into another row is not.
      send({ method: 'item/started', params: { turnId, item: item(0) } });
      send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: 'answer', text: 'done' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: turnId, status: 'completed', createdAt: '2026-06-18T10:10:00.000Z', completedAt: '2026-06-18T10:10:04.000Z' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'open the long turn' });
      await waitFor(() => messages.some((m) => m.type === 'run-summary' && m.status === 'done'), 10000);
      const prompts = messages.filter((m) => m.type === 'user-message');
      const keys = prompts.map((p) => p.key);
      const distinct = new Set(keys);
      const done = messages.find((m) => m.type === 'run-summary' && m.status === 'done');
      // 100 steers + one in-window re-delivery (no new key) + one out-of-window one (new key).
      const inWindowKept = keys.filter((k) => k === 'codex:long-turn:u99').length === 2;
      const outOfWindowIssuedNew = distinct.has('codex:long-turn:u100');
      return [
        distinct.size === 101 &&
          keys.length === 102 &&
          inWindowKept &&
          outOfWindowIssuedNew &&
          // Ownership still points at the prompt that OPENED the turn, not the newest steer.
          done?.userMessageKey === 'codex:long-turn:u0',
        `distinct=${distinct.size} emitted=${keys.length} inWindowKept=${inWindowKept} u100=${outOfWindowIssuedNew} owner=${done?.userMessageKey}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('status-less resume is treated as idle and can start a turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    } else if (msg.method === 'turn/start') {
      mark({ kind: 'turn/start-request' });
      send({ id: msg.id, result: { turn: { id: 'turn-idle-resumed' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-idle-resumed' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId: 'turn-idle-resumed', itemId: 'answer', delta: 'status-less idle output' } });
      send({ method: 'item/completed', params: { turnId: 'turn-idle-resumed', item: { type: 'agentMessage', id: 'answer', text: 'status-less idle output' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-idle-resumed', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'start after status-less resume' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const out = messages.find((m) => m.type === 'model-output');
      return [
        startCalls.length === 1 && !!out && String(out.text ?? out.delta ?? '').includes('status-less idle output'),
        `start=${startCalls.length} output=${String(out?.text ?? out?.delta ?? '')}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('prompt submitted while turn is starting is steered into that turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let startCount = 0;
let steerCount = 0;
const send = (o) => console.log(JSON.stringify(o));
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      startCount++;
      if (startCount > 1) {
        send({ id: msg.id, error: { message: 'BAD_SECOND_START' } });
      } else {
        send({ id: msg.id, result: {} });
        setTimeout(() => send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } }), 100);
      }
    } else if (msg.method === 'turn/steer') {
      steerCount++;
      const text = 'STEER_OK starts=' + startCount + ' steers=' + steerCount + ' input=' + inputText(msg.params.input);
      send({ id: msg.id, result: {} });
      send({ method: 'item/agentMessage/delta', params: { turnId: 'turn1', itemId: 'answer1', delta: text } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'answer1', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const first = conn.sendPrompt({ text: 'first prompt starts the turn' });
      const second = conn.sendPrompt({ text: 'second prompt should steer' });
      await Promise.all([first, second]);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      return [
        /STEER_OK starts=1 steers=1/.test(out) && /second prompt should steer/.test(out),
        out || 'no output',
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('thread goal API maps native statuses and clears the active goal', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const goal = (status, seconds = 12, budget = 1000) => ({
  threadId: 'fake-thread',
  objective: 'Implement Codex goal display',
  status,
  tokenBudget: budget,
  tokensUsed: 123,
  timeUsedSeconds: seconds,
  createdAt: 1800000000,
  updatedAt: 1800000000 + seconds,
});
let currentGoal = goal('active', 12);
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'thread/goal/get') send({ id: msg.id, result: { goal: currentGoal } });
    else if (msg.method === 'skills/list') send({ id: msg.id, result: { data: [] } });
    else if (msg.method === 'thread/goal/set') {
      currentGoal = { ...currentGoal, ...msg.params, objective: msg.params.objective ?? currentGoal.objective, updatedAt: currentGoal.updatedAt + 1 };
      send({ id: msg.id, result: { goal: currentGoal } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', goal: currentGoal } });
    }
    else if (msg.method === 'thread/goal/clear') {
      send({ id: msg.id, result: { cleared: true } });
      send({ method: 'thread/goal/cleared', params: { threadId: 'fake-thread' } });
    }
    else if (msg.method === 'turn/start' && String((msg.params?.input ?? []).map((i) => i.text ?? '').join(' ')).includes('hold open')) {
      // Stays RUNNING until turn/interrupt — exercises "/goal pause also brakes the in-flight turn".
      send({ id: msg.id, result: { turn: { id: 'turn2' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn2' } } });
    }
    else if (msg.method === 'turn/interrupt') {
      send({ id: msg.id, result: {} });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: msg.params.turnId, status: 'interrupted' } } });
    }
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('active', 13) } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('paused', 14) } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('usageLimited', 15, null) } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('budgetLimited', 16) } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('blocked', 17) } });
      send({ method: 'thread/goal/updated', params: { threadId: 'fake-thread', turnId: 'turn1', goal: goal('complete', 1762) } });
      send({ method: 'thread/goal/cleared', params: { threadId: 'fake-thread' } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter({ goalPauseTurnWaitMs: 100 }).attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const history = await conn.getHistory();
      const initial = history.find((m) => m.type === 'goal-state') as any;
      const commands = await conn.listCommands?.();
      const current = await conn.runCommand?.('goal');
      const set = await conn.runCommand?.('goal', 'Ship native goal commands');
      const pause = await conn.runCommand?.('goal', 'pause');
      const resume = await conn.runCommand?.('goal', 'resume');
      const clear = await conn.runCommand?.('goal', 'clear');
      await conn.sendPrompt({ text: 'finish the goal' });
      await waitFor(() => messages.some((m) => m.type === 'goal-state' && m.status === 'done'), 5000);
      // The turn's end is its run summary. A status frame is not guaranteed: when the turn completes in
      // the same chunk as its start reply the session never visibly left Idle, and no Idle is emitted.
      await waitFor(() => messages.some((m) => m.type === 'run-summary' && m.status === 'done' && m.turnId === 'turn1'), 5000);
      // /goal pause during a RUNNING turn must also interrupt it (pause alone only gates future
      // auto-turns — verified 2026-07-12, adapters/03-codex.md goal semantics).
      const preHold = messages.length;
      await conn.sendPrompt({ text: 'hold open this goal turn' });
      await waitFor(() => messages.slice(preHold).some((m) => m.type === 'status' && m.status === 'running'), 4000);
      const mark = messages.length;
      const pauseRunning = await conn.runCommand?.('goal', 'pause');
      const interruptSettled = await waitFor(() => messages.slice(mark).some((m) => m.type === 'status' && m.status === 'idle'), 4000);
      const done = messages.find((m) => m.type === 'goal-state' && m.status === 'done');
      const cleared = messages.find((m) => m.type === 'goal-state' && m.status === 'cleared');
      const paused = messages.find((m) => m.type === 'goal-state' && m.status === 'paused' && m.elapsedMs === 14000);
      const blocked = messages.filter((m) => m.type === 'goal-state' && m.status === 'blocked');
      return [
        initial?.status === 'active' &&
          Boolean(commands?.some((c) => c.name === 'goal' && c.kind === 'action')) &&
          /Goal active: Implement Codex goal display/.test(current?.notice ?? '') &&
          /Goal set: Ship native goal commands/.test(set?.notice ?? '') &&
          pause?.notice === 'Goal paused.' && // idle at that point → no interrupt suffix
          /^Goal resumed/.test(resume?.notice ?? '') &&
          clear?.notice === 'Goal cleared.' &&
          pauseRunning?.notice === 'Goal paused; interrupted the running turn.' &&
          interruptSettled &&
          messages.some((m) => m.type === 'goal-state' && m.title === 'Ship native goal commands' && m.status === 'active') &&
          initial?.title === 'Implement Codex goal display' &&
          initial?.elapsedMs === 12000 &&
          paused?.elapsedMs === 14000 &&
          blocked.some((m) => /Usage limited/.test(m.detail || '') && /123 tokens/.test(m.detail || '')) &&
          blocked.some((m) => /Budget limited/.test(m.detail || '') && /123\/1000 tokens/.test(m.detail || '')) &&
          blocked.some((m) => m.detail === '123/1000 tokens') &&
          done?.elapsedMs === 1762000 &&
          done?.detail === '123/1000 tokens' &&
          cleared?.key === 'fake-thread' &&
          !cleared?.title,
        `initial=${initial?.status}/${initial?.elapsedMs} paused=${paused?.elapsedMs} blocked=${blocked.length} done=${done?.elapsedMs} cleared=${cleared?.status}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('permission modes are advertised and ride on turn/start with pending replay', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let approvalPolicy = '';
let approvalsReviewer = '';
let sandboxType = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: {
      thread: { name: 'fake' },
      model: 'fake-model',
      modelProvider: 'fake-provider',
      reasoningEffort: 'medium',
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite' },
    } });
    else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [{ model: 'fake-model', providerID: 'fake-provider', displayName: 'Fake Model', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }] } });
    else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'fake-provider' } } });
    else if (msg.method === 'turn/start') {
      approvalPolicy = String(msg.params.approvalPolicy || '');
      approvalsReviewer = String(msg.params.approvalsReviewer || '');
      sandboxType = String(msg.params.sandboxPolicy?.type || 'none');
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      send({ id: 77, method: 'item/commandExecution/requestApproval', params: {
        threadId: 'fake-thread',
        turnId: 'turn1',
        itemId: 'cmd1',
        command: 'printf MODE_OK',
        cwd: '/tmp',
        availableDecisions: ['acceptForSession'],
      } });
    } else if (msg.id === 77 && msg.result) {
      const text = 'MODE_OK approval=' + approvalPolicy + ' reviewer=' + approvalsReviewer + ' sandbox=' + sandboxType + ' decision=' + JSON.stringify(msg.result);
      send({ method: 'item/agentMessage/delta', params: { turnId: 'turn1', itemId: 'answer1', delta: text } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'answer1', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const modes = await conn.listModes?.();
      const models = await conn.listModels?.();
      await conn.sendPrompt({ text: 'trigger approval', permissionMode: 'full-access' });
      await waitFor(() => messages.some((m) => m.type === 'permission-request'), 5000);
      const perm = messages.find((m) => m.type === 'permission-request');
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const pendingPerm = pending.find((m) => m.type === 'permission-request');
      await conn.respondPermission(perm.requestId, 'approve-session');
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      const categories = new Set((modes ?? []).map((m: any) => m.category));
      return [
        conn.info.currentModel?.modelID === 'fake-model' &&
          conn.info.currentModel?.providerID === 'fake-provider' &&
          conn.info.currentModel?.reasoningEffort === 'medium' &&
          (models ?? []).some((m: any) => m.providerID === 'fake-provider' && m.modelID === 'fake-model' && m.defaultReasoningEffort === 'medium' && m.reasoningEfforts?.some((e: any) => e.effort === 'low')) &&
          categories.has('ask-permission') &&
          categories.has('approve-for-me') &&
          categories.has('full-access') &&
          pending.length === 1 &&
          pendingPerm?.requestId === perm?.requestId &&
          conn.info.currentMode === 'full-access' &&
          /approval=never/.test(out) &&
          /reviewer=user/.test(out) &&
          /sandbox=dangerFullAccess/.test(out) &&
          /acceptForSession/.test(out),
        `models=${(models ?? []).map((m: any) => m.providerID + '/' + m.modelID).join(',')} modes=${(modes ?? []).map((m: any) => m.value + ':' + m.category).join(',')} pending=${pending.length} currentMode=${conn.info.currentMode} out=${out}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR3 preserves model-scoped native Ultra through exact send, settings updates, and reconnect', async () => {
  // Isolate the fake native catalog from the developer's real CODEX_HOME. A host-level custom
  // catalog is intentionally preferred by the adapter and would make this native-model test depend
  // on whichever models happen to be installed on the machine running it.
  return await withCodexHome({ 'config.toml': 'model = "gpt-5.6-sol"\n' }, async () => {
    return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const restoredSelection = () => {
  if (!existsSync('__MARKER__')) return { model: 'gpt-5.6-sol', effort: 'medium' };
  const entries = readFileSync('__MARKER__', 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map(JSON.parse);
  const last = entries.filter((entry) => entry.kind === 'turn/start').at(-1);
  return { model: last?.model || 'gpt-5.6-sol', effort: last?.effort || 'medium' };
};
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      const selected = restoredSelection();
      send({ id: msg.id, result: {
        thread: { name: 'CR3 Ultra' },
        model: selected.model,
        modelProvider: 'openai',
        reasoningEffort: selected.effort,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite' },
      } });
    } else if (msg.method === 'config/read') {
      send({ id: msg.id, result: { config: { model_provider: 'openai' } } });
    } else if (msg.method === 'model/list') {
      const ordinary = [
        { reasoningEffort: 'low', description: 'Fast responses' },
        { reasoningEffort: 'medium', description: 'Balanced reasoning' },
        { reasoningEffort: 'high', description: 'Deep reasoning' },
        { reasoningEffort: 'xhigh', description: 'Extra deep reasoning' },
        { reasoningEffort: 'max', description: 'Maximum single-agent reasoning' },
      ];
      const ultra = {
        reasoningEffort: 'ultra',
        label: 'Native Ultra',
        description: 'Maximum reasoning with automatic task delegation',
      };
      send({ id: msg.id, result: { data: [
        { model: 'gpt-5.6-sol', providerID: 'openai', displayName: 'GPT-5.6 Sol', supportedReasoningEfforts: [...ordinary, ultra], defaultReasoningEffort: 'medium' },
        { model: 'gpt-5.6-terra', providerID: 'openai', displayName: 'GPT-5.6 Terra', supportedReasoningEfforts: [...ordinary, ultra], defaultReasoningEffort: 'medium' },
        { model: 'gpt-5.6-luna', providerID: 'openai', displayName: 'GPT-5.6 Luna', supportedReasoningEfforts: ordinary, defaultReasoningEffort: 'medium' },
        { model: 'gpt-5.5-codex', providerID: 'openai', displayName: 'GPT-5.5 Codex', supportedReasoningEfforts: ordinary.slice(0, 3), defaultReasoningEffort: 'medium' },
      ], nextCursor: null } });
    } else if (msg.method === 'turn/start') {
      mark({ kind: 'turn/start', model: msg.params.model, provider: msg.params.modelProvider, effort: msg.params.effort });
      send({ id: msg.id, result: { turn: { id: 'ultra-turn' } } });
      // Both notifications are deliberately partial: they repeat the model but omit effort. They
      // must not erase the exact Ultra setting selected immediately before turn/start.
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'ultra-turn', model: msg.params.model, modelProvider: msg.params.modelProvider } } });
      send({ method: 'thread/settings/updated', params: { threadId: 'fake-thread', threadSettings: { model: msg.params.model, modelProvider: msg.params.modelProvider, approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite' } } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'ultra-turn', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const id = Buffer.from(rollout, 'utf8').toString('base64url');
    const adapter = new CodexAdapter();
    const first = await adapter.attach(id, 'resume');
    try {
      const models = await first.listModels?.() ?? [];
      const sol = models.find((model: any) => model.modelID === 'gpt-5.6-sol');
      const terra = models.find((model: any) => model.modelID === 'gpt-5.6-terra');
      const luna = models.find((model: any) => model.modelID === 'gpt-5.6-luna');
      const older = models.find((model: any) => model.modelID === 'gpt-5.5-codex');
      const solUltra = sol?.reasoningEfforts?.find((entry: any) => entry.effort === 'ultra');
      const catalogIsScoped =
        solUltra?.label === 'Native Ultra' &&
        solUltra?.description === 'Maximum reasoning with automatic task delegation' &&
        terra?.reasoningEfforts?.some((entry: any) => entry.effort === 'ultra') &&
        !luna?.reasoningEfforts?.some((entry: any) => entry.effort === 'ultra') &&
        !older?.reasoningEfforts?.some((entry: any) => entry.effort === 'ultra');

      const messages: any[] = [];
      first.subscribe((message: any) => messages.push(message));
      await first.sendPrompt({
        text: 'Run with native Ultra',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', reasoningEffort: 'ultra' },
      });
      await waitFor(() => messages.some((message) => message.type === 'status' && message.status === 'idle'), 5000);
      const sent = readMarkers(marker).find((entry) => entry.kind === 'turn/start');
      const survivedPartialSettings = first.info.currentModel?.modelID === 'gpt-5.6-sol' && first.info.currentModel?.reasoningEffort === 'ultra';
      await first.close();

      const reconnected = await adapter.attach(id, 'resume');
      try {
        const refreshed = await reconnected.listModels?.() ?? [];
        const refreshedSol = refreshed.find((model: any) => model.modelID === 'gpt-5.6-sol');
        return [
          Boolean(catalogIsScoped &&
            sent?.model === 'gpt-5.6-sol' &&
            sent?.provider === 'openai' &&
            sent?.effort === 'ultra' &&
            survivedPartialSettings &&
            reconnected.info.currentModel?.modelID === 'gpt-5.6-sol' &&
            reconnected.info.currentModel?.reasoningEffort === 'ultra' &&
            refreshedSol?.reasoningEfforts?.some((entry: any) => entry.effort === 'ultra')),
          `catalog=${models.map((model: any) => `${model.modelID}:${(model.reasoningEfforts ?? []).map((entry: any) => entry.effort).join('|')}`).join(',')} sent=${JSON.stringify(sent)} first=${JSON.stringify(first.info.currentModel)} reconnected=${JSON.stringify(reconnected.info.currentModel)}`,
        ];
      } finally {
        await reconnected.close().catch(() => {});
      }
    } finally {
      await first.close().catch(() => {});
    }
    });
  });
});

// Issues-part3 follow-up (maintainer 2026-07-13): "it still default to ask permission, can it simply
// default to approve for me?" — a session whose rollout records NO mode must cold-load as
// approve-for-me, asserted ON THE THREAD (not just displayed), while any recorded mode still wins.
const DEFAULT_MODE_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const updates = [];
let resumeHadReviewer = false;
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') { updates.push(msg.params || {}); send({ id: msg.id, result: {} }); }
    else if (msg.method === 'thread/resume') {
      resumeHadReviewer = Object.prototype.hasOwnProperty.call(msg.params || {}, 'approvalsReviewer');
      send({ id: msg.id, result: {
        thread: { name: 'fake' },
        model: 'fake-model',
        modelProvider: 'fake-provider',
        // Exact legacy tuple: it derives to Approve for me for compatibility, but it is not the
        // canonical auto-review configuration and therefore must still be normalized.
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite' },
      } });
    }
    else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [] } });
    else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
    else if (msg.method === 'turn/start') {
      const text = 'SETTINGS ' + JSON.stringify({
        updates,
        resumeHadReviewer,
        turnApproval: msg.params.approvalPolicy ?? null,
        turnReviewer: msg.params.approvalsReviewer ?? null,
        turnSandbox: msg.params.sandboxPolicy ?? null,
      });
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'a1', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`;

await test('never-configured session cold-loads as approve-for-me (the app default), asserted on the thread', async () => {
  return await withFakeCodex(DEFAULT_MODE_FAKE, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'report settings' }); // undirty prompt — must not carry a mode itself
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages.filter((m) => m.type === 'model-output').map((m) => m.text ?? m.delta ?? '').join('');
      const parsed = JSON.parse(out.replace(/^.*?SETTINGS /, '').trim() || '{}');
      const updates = Array.isArray(parsed.updates) ? parsed.updates : [];
      return [
        conn.info.currentMode === 'approve-for-me' &&
          updates.length === 1 &&
          updates[0]?.approvalPolicy === 'on-request' &&
          updates[0]?.approvalsReviewer === 'auto_review' &&
          updates[0]?.sandboxPolicy?.type === 'workspaceWrite' &&
          parsed.resumeHadReviewer === false &&
          parsed.turnApproval === null &&
          parsed.turnReviewer === null &&
          parsed.turnSandbox === null,
        `currentMode=${conn.info.currentMode} updates=${JSON.stringify(updates)} resumeHadReviewer=${parsed.resumeHadReviewer} turn=${JSON.stringify({ approval: parsed.turnApproval, reviewer: parsed.turnReviewer, sandbox: parsed.turnSandbox })}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('recorded Codex auto-review survives cold restore and an undirty prompt', async () => {
  return await withFakeCodex(DEFAULT_MODE_FAKE, async (rollout) => {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(rollout, JSON.stringify({
      type: 'turn_context',
      payload: {
        turn_id: 't0',
        approval_policy: 'on-request',
        approvals_reviewer: 'auto_review',
        sandbox_policy: { type: 'workspace-write', network_access: false },
        model: 'fake-model',
      },
    }) + String.fromCharCode(10));
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'report settings' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages.filter((m) => m.type === 'model-output').map((m) => m.text ?? m.delta ?? '').join('');
      const parsed = JSON.parse(out.replace(/^.*?SETTINGS /, '').trim() || '{}');
      const updates = Array.isArray(parsed.updates) ? parsed.updates : [];
      return [
        conn.info.currentMode === 'approve-for-me' &&
          updates.length === 1 &&
          updates[0]?.approvalPolicy === 'on-request' &&
          updates[0]?.approvalsReviewer === 'auto_review' &&
          updates[0]?.sandboxPolicy?.type === 'workspaceWrite' &&
          parsed.resumeHadReviewer === false &&
          parsed.turnApproval === null &&
          parsed.turnReviewer === null &&
          parsed.turnSandbox === null,
        `currentMode=${conn.info.currentMode} updates=${JSON.stringify(updates)} resumeHadReviewer=${parsed.resumeHadReviewer} turn=${JSON.stringify({ approval: parsed.turnApproval, reviewer: parsed.turnReviewer, sandbox: parsed.turnSandbox })}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('danger sandbox takes precedence over a mixed auto-review approval tuple', async () => {
  return await withFakeCodex(DEFAULT_MODE_FAKE, async (rollout) => {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(rollout, JSON.stringify({
      type: 'turn_context',
      payload: {
        turn_id: 't0',
        approval_policy: 'on-request',
        approvals_reviewer: 'auto_review',
        sandbox_policy: { type: 'danger-full-access' },
        model: 'fake-model',
      },
    }) + String.fromCharCode(10));
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'report mixed settings' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages.filter((m) => m.type === 'model-output').map((m) => m.text ?? m.delta ?? '').join('');
      const parsed = JSON.parse(out.replace(/^.*?SETTINGS /, '').trim() || '{}');
      const updates = Array.isArray(parsed.updates) ? parsed.updates : [];
      return [
        conn.info.currentMode === 'full-access' &&
          updates.length === 1 &&
          updates[0]?.approvalPolicy === 'on-request' &&
          updates[0]?.approvalsReviewer === 'auto_review' &&
          updates[0]?.sandboxPolicy?.type === 'dangerFullAccess' &&
          parsed.turnApproval === null &&
          parsed.turnReviewer === null &&
          parsed.turnSandbox === null,
        `currentMode=${conn.info.currentMode} updates=${JSON.stringify(updates)} turn=${JSON.stringify({ approval: parsed.turnApproval, reviewer: parsed.turnReviewer, sandbox: parsed.turnSandbox })}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('a rollout with a RECORDED ask mode is restored, never overridden by the approve-for-me default', async () => {
  return await withFakeCodex(DEFAULT_MODE_FAKE, async (rollout) => {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(rollout, JSON.stringify({
      type: 'turn_context',
      payload: { turn_id: 't0', approval_policy: 'untrusted', sandbox_policy: { type: 'workspace-write', network_access: false }, model: 'fake-model' },
    }) + String.fromCharCode(10));
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'report settings' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages.filter((m) => m.type === 'model-output').map((m) => m.text ?? m.delta ?? '').join('');
      const parsed = JSON.parse(out.replace(/^.*?SETTINGS /, '').trim() || '{}');
      const updates = Array.isArray(parsed.updates) ? parsed.updates : [];
      return [
        conn.info.currentMode === 'ask-permission' &&
          updates.length === 1 &&
          updates[0]?.approvalPolicy === 'untrusted' &&
          !updates.some((u: any) => u?.approvalPolicy === 'never'),
        `currentMode=${conn.info.currentMode} updates=${JSON.stringify(updates)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('Drive resume preserves policy until prompt and permission modes reset full-access sandbox', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let resumeHadApprovalPolicy = false;
let resumeHadReviewer = false;
let turnCount = 0;
const pending = new Map();
const records = [];
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      resumeHadApprovalPolicy = Object.prototype.hasOwnProperty.call(msg.params || {}, 'approvalPolicy');
      resumeHadReviewer = Object.prototype.hasOwnProperty.call(msg.params || {}, 'approvalsReviewer');
      send({ id: msg.id, result: {
        thread: { name: 'fake' },
        model: 'fake-model',
        modelProvider: 'fake-provider',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: { type: 'workspaceWrite', writableRoots: ['/tmp'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      } });
    } else if (msg.method === 'turn/start') {
      turnCount++;
      const turnId = 'turn' + turnCount;
      const approvalId = 90 + turnCount;
      records.push({
        approval: String(msg.params.approvalPolicy || ''),
        reviewer: String(msg.params.approvalsReviewer || ''),
        sandbox: String(msg.params.sandboxPolicy?.type || 'none'),
      });
      pending.set(approvalId, { turnId, record: records[records.length - 1] });
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      send({ id: approvalId, method: 'item/commandExecution/requestApproval', params: {
        threadId: 'fake-thread',
        turnId,
        itemId: 'cmd' + turnCount,
        command: 'printf MODE_RESET',
        cwd: '/tmp',
        availableDecisions: ['accept'],
      } });
    } else if (pending.has(msg.id) && msg.result) {
      const item = pending.get(msg.id);
      pending.delete(msg.id);
      const text = 'RESET_OK resumeHadApproval=' + resumeHadApprovalPolicy + ' resumeHadReviewer=' + resumeHadReviewer + ' records=' + JSON.stringify(records);
      send({ method: 'item/agentMessage/delta', params: { turnId: item.turnId, itemId: 'answer' + msg.id, delta: text } });
      send({ method: 'item/completed', params: { turnId: item.turnId, item: { type: 'agentMessage', id: 'answer' + msg.id, text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: item.turnId, status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'full', permissionMode: 'full-access' });
      await waitFor(() => messages.some((m) => m.type === 'permission-request'), 5000);
      let perm = messages.find((m) => m.type === 'permission-request');
      await conn.respondPermission(perm.requestId, 'approve');
      await waitFor(() => messages.filter((m) => m.type === 'model-output' && /RESET_OK/.test(String(m.text ?? m.delta ?? ''))).length >= 1, 5000);
      await waitFor(() => messages.filter((m) => m.type === 'status' && m.status === 'idle').length >= 1, 5000);

      await conn.sendPrompt({ text: 'ask', permissionMode: 'ask-permission' });
      await waitFor(() => messages.filter((m) => m.type === 'permission-request').length >= 2, 5000);
      perm = messages.filter((m) => m.type === 'permission-request').at(-1);
      await conn.respondPermission(perm.requestId, 'approve');
      await waitFor(() => messages.filter((m) => m.type === 'model-output' && /RESET_OK/.test(String(m.text ?? m.delta ?? ''))).length >= 2, 5000);
      await waitFor(() => messages.filter((m) => m.type === 'status' && m.status === 'idle').length >= 2, 5000);

      await conn.sendPrompt({ text: 'approve automatically', permissionMode: 'approve-for-me' });
      await waitFor(() => messages.filter((m) => m.type === 'permission-request').length >= 3, 5000);
      perm = messages.filter((m) => m.type === 'permission-request').at(-1);
      await conn.respondPermission(perm.requestId, 'approve');
      await waitFor(() => messages.filter((m) => m.type === 'model-output' && /RESET_OK/.test(String(m.text ?? m.delta ?? ''))).length >= 3, 5000);
      await waitFor(() => messages.filter((m) => m.type === 'status' && m.status === 'idle').length >= 3, 5000);

      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      const matches = [...out.matchAll(/records=(\[[^\]]+\])/g)];
      const records = matches.length ? JSON.parse(matches.at(-1)![1]!) : [];
      return [
        /resumeHadApproval=false/.test(out) &&
          /resumeHadReviewer=false/.test(out) &&
          records[0]?.approval === 'never' &&
          records[0]?.reviewer === 'user' &&
          records[0]?.sandbox === 'dangerFullAccess' &&
          records[1]?.approval === 'on-request' &&
          records[1]?.reviewer === 'user' &&
          records[1]?.sandbox === 'workspaceWrite' &&
          records[2]?.approval === 'on-request' &&
          records[2]?.reviewer === 'auto_review' &&
          records[2]?.sandbox === 'workspaceWrite' &&
          conn.info.currentMode === 'approve-for-me',
        `currentMode=${conn.info.currentMode} out=${out}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('Codex skill commands use selected turn options instead of stale session mode', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let turnCount = 0;
const records = [];
const send = (o) => console.log(JSON.stringify(o));
const inputSummary = (input) => (input || []).map((p) => p.type === 'skill' ? 'skill:' + p.name : (p.text || '')).join('|');
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: {
      thread: { name: 'fake' },
      model: 'fake-model',
      modelProvider: 'fake-provider',
      approvalPolicy: 'untrusted',
      sandbox: { type: 'workspaceWrite' },
    } });
    else if (msg.method === 'skills/list') send({ id: msg.id, result: { data: [{ cwd: '/tmp', skills: [{ name: 'trace-skill', path: '/tmp/SKILL.md', enabled: true, shortDescription: 'Trace skill' }], errors: [] }] } });
    else if (msg.method === 'turn/start') {
      turnCount++;
      const turnId = 'turn' + turnCount;
      records.push({
        approval: String(msg.params.approvalPolicy || ''),
        reviewer: String(msg.params.approvalsReviewer || ''),
        sandbox: String(msg.params.sandboxPolicy?.type || 'none'),
        model: String(msg.params.model || ''),
        provider: String(msg.params.modelProvider || ''),
        effort: String(msg.params.effort || ''),
        input: inputSummary(msg.params.input),
      });
      const text = 'SKILL_MODE_OK records=' + JSON.stringify(records);
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      send({ method: 'item/agentMessage/delta', params: { turnId, itemId: 'answer' + turnCount, delta: text } });
      send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: 'answer' + turnCount, text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: turnId, status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'full first', permissionMode: 'full-access' });
      await waitFor(() => messages.filter((m) => m.type === 'status' && m.status === 'idle').length >= 1, 5000);
      await conn.runCommand?.('trace-skill', 'use safe mode', {
        permissionMode: 'ask-permission',
        model: { providerID: 'safe-provider', modelID: 'safe-model', reasoningEffort: 'low' },
      });
      await waitFor(() => messages.filter((m) => m.type === 'status' && m.status === 'idle').length >= 2, 5000);
      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      const matches = [...out.matchAll(/records=(\[[^\n]+?\])/g)];
      const records = matches.length ? JSON.parse(matches.at(-1)![1]!) : [];
      return [
        records[0]?.approval === 'never' &&
          records[0]?.reviewer === 'user' &&
          records[0]?.sandbox === 'dangerFullAccess' &&
          records[1]?.approval === 'on-request' &&
          records[1]?.reviewer === 'user' &&
          records[1]?.sandbox === 'workspaceWrite' &&
          records[1]?.model === 'safe-model' &&
          records[1]?.provider === 'safe-provider' &&
          records[1]?.effort === 'low' &&
          /skill:trace-skill/.test(records[1]?.input || '') &&
          /use safe mode/.test(records[1]?.input || ''),
        `currentMode=${conn.info.currentMode} records=${JSON.stringify(records)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('Codex stop waits for turn id during startup before interrupting', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let interrupted = false;
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      setTimeout(() => send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } }), 50);
      setTimeout(() => send({ id: msg.id, result: { turn: { id: 'turn1' } } }), 150);
    } else if (msg.method === 'turn/interrupt') {
      interrupted = msg.params?.turnId === 'turn1';
      send({ id: msg.id, result: {} });
      const text = 'STOP_OK interrupted=' + interrupted;
      send({ method: 'item/agentMessage/delta', params: { turnId: 'turn1', itemId: 'answer1', delta: text } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'answer1', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'interrupted' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const prompt = conn.sendPrompt({ text: 'start then stop' });
      const stop = conn.runCommand?.('stop');
      const stopResult = await stop;
      await prompt;
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      return [
        stopResult?.notice === 'Stopped the turn.' && /STOP_OK interrupted=true/.test(out),
        `notice=${stopResult?.notice} out=${out}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('three live zero-output stops emit exact owned interruption boundaries', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let turnSeq = 0;
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      turnSeq += 1;
      const turnId = 'turn-' + turnSeq;
      const text = String((msg.params?.input ?? []).map((item) => item.text ?? '').join(' '));
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      send({ method: 'item/started', params: {
        threadId: 'fake-thread',
        turnId,
        item: {
          type: 'userMessage',
          id: 'user-' + turnSeq,
          clientId: msg.params.clientUserMessageId,
          content: [{ type: 'text', text }],
        },
      } });
    } else if (msg.method === 'turn/interrupt') {
      send({ id: msg.id, result: {} });
      send({ method: 'turn/completed', params: {
        threadId: 'fake-thread',
        turn: { id: msg.params.turnId, status: 'interrupted' },
      } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const cycles: any[][] = [];
      for (let cycle = 1; cycle <= 3; cycle++) {
        const mark = messages.length;
        await conn.sendPrompt({ text: `prompt ${cycle}` });
        await waitFor(
          () => messages.slice(mark).some((m) =>
            m.type === 'run-summary'
            && m.status === 'running'
            && m.turnId === `turn-${cycle}`),
          4000,
        );
        const stopped = await conn.runCommand?.('stop');
        await waitFor(
          () => messages.slice(mark).some((m) =>
            m.type === 'run-summary'
            && m.status === 'cancelled'
            && m.turnId === `turn-${cycle}`),
          4000,
        );
        if (stopped?.notice !== 'Stopped the turn.') {
          return [false, `cycle=${cycle} stop=${JSON.stringify(stopped)}`];
        }
        cycles.push(messages.slice(mark));
      }

      const valid = cycles.every((cycle, index) => {
        const turnId = `turn-${index + 1}`;
        const userKey = `codex:${turnId}:u0`;
        const userIndex = cycle.findIndex((m) =>
          m.type === 'user-message' && m.key === userKey);
        const interruptions = cycle.filter((m) =>
          m.type === 'notice'
          && m.semantic?.kind === 'interruption'
          && m.semantic?.turnId === turnId);
        const noticeIndex = cycle.indexOf(interruptions[0]);
        const summaryIndex = cycle.findIndex((m) =>
          m.type === 'run-summary'
          && m.status === 'cancelled'
          && m.turnId === turnId
          && m.userMessageKey === userKey
          && m.assistantMessageKey === undefined);
        return userIndex >= 0
          && interruptions.length === 1
          && noticeIndex > userIndex
          && summaryIndex > noticeIndex;
      });
      return [
        valid,
        cycles.map((cycle) => cycle.map((m) =>
          `${m.type}:${m.turnId ?? m.semantic?.turnId ?? m.key ?? ''}`).join(',')).join(' | '),
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

for (const ordering of ['response-first', 'notification-first']) {
await test(`native no-timestamp completion reaches the durable attention feed (${ordering})`, async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const started = { method: 'turn/started', params: {
        threadId: 'fake-thread',
        turn: { id: 'native-completion' },
      } };
      if ('${ordering}' === 'notification-first') send(started);
      send({ id: msg.id, result: { turn: { id: 'native-completion' } } });
      while (!require('node:fs').existsSync('__MARKER__.release')) {
        await Bun.sleep(10);
      }
      if ('${ordering}' === 'response-first') send(started);
      send({ method: 'turn/completed', params: {
        threadId: 'fake-thread',
        turn: { id: 'native-completion', status: 'completed' },
      } });
    }
  }
}
`, async (rollout, dir, marker) => {
    const attention = new AttentionService({
      store: { home: join(dir, 'attention') },
    });
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    const attentionWork: Promise<void>[] = [];
    conn.subscribe((message: any) => {
      messages.push(message);
      attentionWork.push(attention.handleMessage({
        id: 'native-session',
        tool: 'codex',
        title: 'Native session',
        status: 'idle',
        attachMode: 'live',
      }, message));
    });
    try {
      await conn.sendPrompt({ text: 'finish natively' });
      // The marker holds later notifications until the RPC continuation has finished.
      // Both native arrival orders must already have published the opening evidence.
      const running = messages.some((m) =>
        m.type === 'run-summary'
        && m.status === 'running'
        && m.turnId === 'native-completion');
      writeFileSync(`${marker}.release`, 'release\n');
      await waitFor(() => messages.some((m) =>
        m.type === 'run-summary'
        && m.status === 'done'
        && m.turnId === 'native-completion'), 15000);
      await Promise.all(attentionWork);
      await waitFor(() => attention.store.findByDedupeKey(
        'run-finished:codex:native-session:codex:run:native-completion',
      ) !== undefined, 15000);
      const event = attention.store.findByDedupeKey(
        'run-finished:codex:native-session:codex:run:native-completion',
      );
      const feed = await attention.getEvents({
        after: 0,
        clientId: 'physical-review-client',
      });
      return [
        running
          && messages.filter((m) => m.type === 'run-summary' && m.status === 'running'
            && m.turnId === 'native-completion').length === 1
          && messages.filter((m) => m.type === 'run-summary' && m.status === 'done'
            && m.turnId === 'native-completion').length === 1
          && event?.state === 'resolved'
          && event?.presentationRevision === 1
          && event?.turnId === 'native-completion'
          && feed.events.some((item) =>
            item.id === event.id
            && item.readAt === undefined),
        `summaries=${JSON.stringify(messages.filter((m) => m.type === 'run-summary'))} event=${JSON.stringify(event)}`,
      ];
    } finally {
      writeFileSync(`${marker}.release`, 'release\n');
      attention.dispose();
      await conn.close().catch(() => {});
    }
  });
});
}

await test('thread waiting flags surface read-only pending cards when request is not replayed', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval', 'waitingOnUserInput'] } } }), 50);
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } }), 150);
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.some((m) => m.type === 'permission-request' && m.readOnly), 5000);
      await waitFor(() => messages.some((m) => m.type === 'question-request' && m.readOnly), 5000);
      await waitFor(() => messages.some((m) => m.type === 'permission-resolved'), 5000);
      await waitFor(() => messages.some((m) => m.type === 'question-resolved'), 5000);
      const card = messages.find((m) => m.type === 'permission-request');
      const question = messages.find((m) => m.type === 'question-request');
      const resolved = messages.find((m) => m.type === 'permission-resolved');
      const questionResolved = messages.find((m) => m.type === 'question-resolved');
      return [
        card?.requestId?.startsWith('codex:waiting:approval:fake-thread:') === true &&
          card?.readOnly === true &&
          resolved?.requestId === card.requestId &&
          question?.requestId?.startsWith('codex:waiting:question:fake-thread:') === true &&
          question?.readOnly === true &&
          questionResolved?.requestId === question.requestId,
        `card=${JSON.stringify(card)} question=${JSON.stringify(question)} resolved=${JSON.stringify(resolved)} questionResolved=${JSON.stringify(questionResolved)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('native model notification refreshes currentModel and emits sessionInfo metadata', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'initial-model', modelProvider: 'initial-provider', reasoningEffort: 'low' } });
      setTimeout(() => send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-native', model: 'native-codex-model', modelProvider: 'native-provider', reasoningEffort: 'high' } } }), 50);
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.some((m) => m.type === 'metadata-update' && m.key === 'sessionInfo'), 5000);
      const update = messages.find((m) => m.type === 'metadata-update' && m.key === 'sessionInfo');
      return [
        conn.info.currentModel?.providerID === 'native-provider' &&
          conn.info.currentModel?.modelID === 'native-codex-model' &&
          conn.info.currentModel?.reasoningEffort === 'high' &&
          update?.value?.currentModel?.providerID === 'native-provider' &&
          update?.value?.currentModel?.modelID === 'native-codex-model' &&
          update?.value?.currentModel?.reasoningEffort === 'high',
        `info=${JSON.stringify(conn.info.currentModel)} update=${JSON.stringify(update)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('native thread settings notification refreshes currentModel and emits sessionInfo metadata', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'initial-model', modelProvider: 'initial-provider', reasoningEffort: 'low' } });
      setTimeout(() => send({ method: 'thread/settings/updated', params: { threadId: 'fake-thread', threadSettings: { model: 'settings-codex-model', modelProvider: 'settings-provider', effort: 'medium' } } }), 50);
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.some((m) => m.type === 'metadata-update' && m.key === 'sessionInfo'), 5000);
      const update = messages.find((m) => m.type === 'metadata-update' && m.key === 'sessionInfo');
      return [
        conn.info.currentModel?.providerID === 'settings-provider' &&
          conn.info.currentModel?.modelID === 'settings-codex-model' &&
          conn.info.currentModel?.reasoningEffort === 'medium' &&
          update?.value?.currentModel?.providerID === 'settings-provider' &&
          update?.value?.currentModel?.modelID === 'settings-codex-model' &&
          update?.value?.currentModel?.reasoningEffort === 'medium',
        `info=${JSON.stringify(conn.info.currentModel)} update=${JSON.stringify(update)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('native turn plan notification maps to canonical task-list-state', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check (issues-part3 mode restore)
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn-plan' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-plan' } } });
      send({ method: 'turn/plan/updated', params: {
        threadId: 'fake-thread',
        turnId: 'turn-plan',
        explanation: 'Native plan',
        plan: [
          { step: 'Inspect native plan notification', status: 'inProgress' },
          { step: 'Map to canonical task list', status: 'pending' },
          { step: 'Report done', status: 'completed' }
        ]
      } });
      send({ method: 'item/completed', params: { turnId: 'turn-plan', item: { type: 'agentMessage', id: 'answer-plan', text: 'plan ok' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-plan', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'plan please' });
      await waitFor(() => messages.some((m) => m.type === 'task-list-state'), 5000);
      const taskList = messages.find((m) => m.type === 'task-list-state');
      return [
        taskList?.key === 'codex:plan:turn-plan' &&
          taskList?.source === 'native' &&
          taskList?.sourceTool === 'turn/plan/updated' &&
          taskList?.semantic?.kind === 'plan' &&
          taskList?.semantic?.planKey === 'codex:plan:turn-plan' &&
          Object.values(taskList?.semantic?.actions ?? {}).every((supported) => supported === false) &&
          taskList?.status === 'running' &&
          taskList?.items?.[0]?.status === 'in-progress' &&
          taskList?.items?.[1]?.status === 'open' &&
          taskList?.items?.[2]?.status === 'done',
        `taskList=${JSON.stringify(taskList)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('active reattach steers prompts into in-progress thread turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
let steerCount = 0;
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      mark({ kind: 'resume', status: 'active', activeTurn: 'turn-active' });
      send({
        id: msg.id,
        result: {
          thread: {
            name: 'fake',
            status: { type: 'active' },
            turns: [{ id: 'turn-late', status: 'completed', startedAt: '2026-06-01T00:00:01.000Z' }],
          },
          model: 'fake-model',
          modelProvider: 'fake-provider',
          initialTurnsPage: { data: [{ id: 'turn-active', status: 'in-progress', startedAt: '2026-06-01T00:00:10.000Z' }] },
        },
      });
    } else if (msg.method === 'turn/start') {
      mark({ kind: 'turn/start-request' });
      send({ id: msg.id, error: { message: 'unexpected start after active resume' } });
    } else if (msg.method === 'turn/steer') {
      const expected = String(msg.params?.expectedTurnId ?? '');
      steerCount += 1;
      if (steerCount === 1) {
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-mismatch', status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: 'turn-mismatch', when: 'mismatch' });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-old', status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: 'turn-old', when: 'late-stale' });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: null, when: 'missing' });
      }
      mark({ kind: 'turn/steer-request', expectedTurnId: expected, input: inputText(msg.params?.input), index: steerCount });
      send({ id: msg.id, result: {} });
      const text = 'STEER_' + steerCount + '=' + inputText(msg.params?.input);
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId: expected, itemId: 'answer' + steerCount, delta: text } });
      send({ method: 'item/completed', params: { turnId: expected, item: { type: 'agentMessage', id: 'answer' + steerCount, text } } });
      if (steerCount === 2) send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: expected, status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const first = conn.sendPrompt({ text: 'first follow-up in resumed active thread' });
      const second = conn.sendPrompt({ text: 'second follow-up in same active thread' });
      await Promise.all([first, second]);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const steerCalls = markerEvents.filter((m) => m.kind === 'turn/steer-request');
      const steerToActive = steerCalls.every((m: any) => m.expectedTurnId === 'turn-active');
      return [
        startCalls.length === 0 &&
          steerCalls.length === 2 &&
          steerToActive &&
          messages.some((m) => m.type === 'model-output' && String(m.text ?? m.delta ?? '').startsWith('STEER_')),
        `start=${startCalls.length} steers=${steerCalls.length} values=${JSON.stringify(steerCalls.map((m) => m.expectedTurnId))} idle=${messages.filter((m) => m.type === 'status' && m.status === 'idle').length}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('idle reattach sends one turn/start then steers the returned turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
let steerCount = 0;
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake', status: { type: 'idle' } }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const turnId = 'turn-idle';
      mark({ kind: 'turn/start-request', turnId });
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
    } else if (msg.method === 'turn/steer') {
      const expected = String(msg.params?.expectedTurnId ?? '');
      steerCount++;
      mark({ kind: 'turn/steer-request', expectedTurnId: expected, input: inputText(msg.params?.input), index: steerCount });
      send({ id: msg.id, result: {} });
      const text = 'IDLE_STEER=' + inputText(msg.params?.input);
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId: expected, itemId: 'answer-idle', delta: text } });
      send({ method: 'item/completed', params: { turnId: expected, item: { type: 'agentMessage', id: 'answer-idle', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: expected, status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const first = conn.sendPrompt({ text: 'start from idle' });
      const second = conn.sendPrompt({ text: 'follow-up should steer same turn' });
      await Promise.all([first, second]);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const steerCalls = markerEvents.filter((m) => m.kind === 'turn/steer-request');
      const expectedTurn = startCalls[0]?.turnId;
      const allSteeredToIdleTurn = expectedTurn && steerCalls.every((m: any) => m.expectedTurnId === expectedTurn);
      return [
        startCalls.length === 1 && steerCalls.length === 1 && allSteeredToIdleTurn,
        `start=${startCalls.length} steer=${steerCalls.length} turns=${JSON.stringify(steerCalls.map((m) => m.expectedTurnId))} idle=${messages.filter((m) => m.type === 'status' && m.status === 'idle').length}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('ambiguous turn/start failure reconciles state and avoids duplicate start on retry', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
let startCount = 0;
let readCount = 0;
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider', status: { type: 'idle' } } });
    else if (msg.method === 'turn/start') {
      startCount++;
      mark({ kind: 'turn/start-request', attempt: startCount, hasInput: inputText(msg.params?.input).trim().length > 0 });
      if (startCount === 1) {
        send({ id: msg.id, error: { message: 'temporary start failure for ' + inputText(msg.params?.input) } });
      } else {
        send({ id: msg.id, result: { turn: { id: 'turn-duplicate' } } });
        send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-duplicate' } } });
      }
    } else if (msg.method === 'thread/read') {
      readCount++;
      mark({ kind: 'thread/read-request', count: readCount });
      if (readCount === 1) {
        send({ id: msg.id, result: { thread: { status: { type: 'active' } }, turns: [{ id: 'turn-native', status: 'in-progress', startedAt: '2026-06-01T00:00:10.000Z' }] } });
      } else {
        send({ id: msg.id, result: { thread: { status: { type: 'idle' } }, turns: [] } });
      }
    } else if (msg.method === 'thread/turns/list') {
      mark({ kind: 'thread/turns-list-request', count: readCount });
      send({ id: msg.id, result: { data: [] } });
    } else if (msg.method === 'turn/steer') {
      const expected = String(msg.params?.expectedTurnId ?? '');
      mark({ kind: 'turn/steer-request', expectedTurnId: expected, input: inputText(msg.params?.input) });
      send({ id: msg.id, result: {} });
      const text = 'RETRIED_STEER=' + expected + ':' + inputText(msg.params?.input);
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId: expected, itemId: 'answer2', delta: text } });
      send({ method: 'item/completed', params: { turnId: expected, item: { type: 'agentMessage', id: 'answer2', text } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: expected, status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const diagnostics: CodexAttachDiagnostic[] = [];
    const conn = await new CodexAdapter({
      reportAttachDiagnostic: (event) => diagnostics.push(event),
    }).attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    let firstError: string | undefined;
    conn.subscribe((m: any) => messages.push(m));
    try {
      const first = conn.sendPrompt({ text: 'ambiguous start that may have landed' });
      await first.catch((err) => {
        firstError = err instanceof Error ? err.message : String(err);
      });
      const second = conn.sendPrompt({ text: 'retry prompt should steer recovered turn' });
      await second;
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const readCalls = markerEvents.filter((m) => m.kind === 'thread/read-request');
      const steerCalls = markerEvents.filter((m) => m.kind === 'turn/steer-request');
      const recoveredTurnSteered = steerCalls.every((m: any) => m.expectedTurnId === 'turn-native');
      const out = messages
        .filter((m) => m.type === 'model-output')
        .map((m) => m.text ?? m.delta ?? '')
        .join('');
      const firstTurnDiagnostic = diagnostics.find((event) =>
        event.event === 'rpc-stage' && event.stage === 'turn/start');
      return [
        startCalls.length === 1 &&
          firstError !== undefined &&
          readCalls.length >= 1 &&
          steerCalls.length === 1 &&
          recoveredTurnSteered &&
          /RETRIED_STEER=turn-native/.test(out) &&
          /temporary start failure/.test(firstError) &&
          diagnostics.some((event) =>
            event.event === 'rpc-stage' &&
            event.stage === 'thread/resume' &&
            event.outcome === 'succeeded') &&
          diagnostics.some((event) =>
            event.event === 'rpc-stage' &&
            event.stage === 'turn/start' &&
            event.outcome === 'rejected') &&
          firstTurnDiagnostic?.message?.includes('[redacted]') === true &&
          firstTurnDiagnostic?.message?.includes('ambiguous start that may have landed') === false,
        `starts=${startCalls.length} reads=${readCalls.length} steers=${steerCalls.length} out=${out} firstErr=${firstError} diagnostics=${JSON.stringify(diagnostics)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('bootstrap completion race does not clear a newer in-flight turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const sendSteerOutput = (turnId, idx, text) => {
  send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId, itemId: 'answer-' + idx, delta: text } });
  send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: 'answer-' + idx, text } } });
};
let steerCount = 0;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-old', status: 'completed' } } });
      mark({ kind: 'remote-turn-completed-delivered', turnId: 'turn-old', when: 'bootstrap-initial' });
      mark({ kind: 'resume', status: 'active', activeTurn: 'turn-old' });
      send({
        id: msg.id,
        result: {
          thread: {
            name: 'fake',
            status: { type: 'active' },
            turns: [{ id: 'turn-old', status: 'in-progress', startedAt: '2026-06-01T00:00:02.000Z' }],
          },
          model: 'fake-model',
          modelProvider: 'fake-provider',
          initialTurnsPage: { data: [{ id: 'turn-old', status: 'in-progress', startedAt: '2026-06-01T00:00:02.000Z' }] },
        },
      });
      mark({ kind: 'remote-turn-completed', turnId: 'turn-old', when: 'bootstrap-initial' });
    } else if (msg.method === 'turn/start') {
      const turnId = 'turn-new';
      mark({ kind: 'turn/start-request' });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      mark({ kind: 'turn/started', turnId });
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval'] } } });
      mark({ kind: 'thread-status-changed', status: 'active' });
      send({ id: msg.id, result: { turn: { id: turnId } } });
    } else if (msg.method === 'turn/steer') {
      const expected = String(msg.params?.expectedTurnId ?? '');
      send({ id: msg.id, result: {} });
      const output = 'RACE_STEER=' + expected + ':' + inputText(msg.params?.input);
      steerCount += 1;
      if (steerCount === 1) {
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-mismatch', status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: 'turn-mismatch', when: 'mismatch' });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-old', status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: 'turn-old', when: 'late-stale' });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { status: 'completed' } } });
        mark({ kind: 'remote-turn-completed-delivered', turnId: null, when: 'missing' });
      }
      mark({ kind: 'turn/steer-request', expectedTurnId: expected, index: steerCount, input: inputText(msg.params?.input) });
      sendSteerOutput(expected, steerCount, output);
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: expected, status: 'completed' } } });
      mark({ kind: 'turn/completed', turnId: expected, when: 'new' });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const first = conn.sendPrompt({ text: 'resume race prompt 1' });
      const second = conn.sendPrompt({ text: 'resume race prompt 2' });
      await Promise.all([first, second]);
      const ready = await waitFor(() => {
        const markerEvents = readMarkers(marker);
        return (
          markerEvents.some((m) => m.kind === 'turn/completed' && m.turnId === 'turn-new') &&
          markerEvents.some((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === 'turn-mismatch') &&
          markerEvents.some((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === 'turn-old') &&
          markerEvents.some((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === null) &&
          markerEvents.some((m) => m.kind === 'thread-status-changed' && m.status === 'active')
        );
      }, 5000);
      if (!ready) return [false, 'bootstrap race markers not observed'];
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const steerCalls = markerEvents.filter((m) => m.kind === 'turn/steer-request');
      const staleDelivered = markerEvents.filter((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === 'turn-old');
      const mismatchDelivered = markerEvents.some((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === 'turn-mismatch');
      const missingDelivered = markerEvents.some((m) => m.kind === 'remote-turn-completed-delivered' && m.turnId === null);
      const statusActiveObserved = markerEvents.some((m) => m.kind === 'thread-status-changed' && m.status === 'active');
      const completed = markerEvents.filter((m) => m.kind === 'turn/completed');
      const allSteeredToNewTurn = steerCalls.every((m: any) => m.expectedTurnId === 'turn-new');
      const statusIdleCount = messages.filter((m) => m.type === 'status' && m.status === 'idle').length;
      return [
        startCalls.length === 1 &&
          steerCalls.length === 1 &&
          allSteeredToNewTurn &&
          staleDelivered.length >= 1 &&
          mismatchDelivered &&
          missingDelivered &&
          statusActiveObserved &&
          completed.some((m: any) => m.turnId === 'turn-new') &&
          !completed.some((m: any) => m.turnId === 'turn-old') &&
          statusIdleCount >= 1,
        `start=${startCalls.length} steer=${steerCalls.length} stale=${staleDelivered.length} mismatch=${mismatchDelivered} missing=${missingDelivered} statusActive=${statusActiveObserved} completed=${JSON.stringify(completed.map((m) => m.turnId))} idle=${statusIdleCount}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('R0c exact resumed turn ignores weak idle/replay sources until one authoritative completion', async () => {
  return withFakeCodex(`#!/usr/bin/env bun
throw new Error('This scenario must use its fixture daemon');
`, async (rollout, dir) => {
    appendFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-coherent' } }) + '\n');
    const socket = join(dir, 'coherent-turn.sock');
    const daemon = new SharedAppDaemon(socket, {
      loadedThreadIds: ['fake-thread'],
      resumeResult: () => {
        // Exercise weak bootstrap evidence before the exact resumed turn.
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'idle' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'notLoaded' } });
        return {
          thread: {
            id: 'fake-thread', name: 'fake', status: { type: 'active' },
            turns: [{ id: 'turn-coherent', status: 'in-progress', startedAt: '2026-07-31T12:00:00.000Z' }],
          },
          initialTurnsPage: { data: [{ id: 'turn-coherent', status: 'in-progress', startedAt: '2026-07-31T12:00:00.000Z' }] },
          model: 'fake-model', modelProvider: 'fake-provider',
        };
      },
    });
    await daemon.start();
    const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = socket;
    try {
      const conn = await new CodexAdapter({ scanCodexTuiPresence: async () => fakeTuiScan() })
        .attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      const managed = new ManagedConn(conn);
      const frames: any[] = [];
      managed.addClient((frame: any) => frames.push(
        frame.kind === 'session' ? { ...frame, info: { ...frame.info } } : frame,
      ));
      try {
        const resumedWorking = conn.info.status === 'working' && managed.status === 'working';
        const replayOne = await conn.getHistory();
        const replayTwo = await conn.getHistory();
        const replayStayedOpen = [replayOne, replayTwo].every((history) =>
          history.some((message: any) => message.type === 'run-summary' && message.turnId === 'turn-coherent' && message.status === 'running')
          && !history.some((message: any) => message.type === 'run-summary' && message.turnId === 'turn-coherent' && message.status !== 'running'));
        // The parent controls each phase. Machine load cannot let the final
        // completion overtake the assertion about these weak notifications.
        daemon.notify('turn/started', { threadId: 'fake-thread', turn: { id: 'turn-coherent' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'idle' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'notLoaded' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
        daemon.notify('turn/completed', { threadId: 'fake-thread', turn: { id: 'retired-turn', status: 'completed', completedAt: '2026-07-31T12:00:03.000Z' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', turnId: 'retired-turn', status: { type: 'systemError' } });
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'idle' } });
        daemon.notify('item/completed', { turnId: 'turn-coherent', item: { type: 'agentMessage', id: 'still-running', text: 'STILL_RUNNING_AFTER_WEAK_IDLE' } });
        await waitFor(() => frames.some((frame) => frame.kind === 'message' && frame.message?.text === 'STILL_RUNNING_AFTER_WEAK_IDLE'), 3000);
        const beforeCompletion = frames.filter((frame) => frame.kind === 'message');
        const weakSourcesDidNotIdle = managed.status === 'needs-input'
          && beforeCompletion.some((frame) => frame.message?.type === 'permission-request')
          && beforeCompletion.filter((frame) => frame.message?.type === 'status' && frame.message?.status === 'idle').length === 0;
        const completed = { threadId: 'fake-thread', turn: { id: 'turn-coherent', status: 'completed', createdAt: '2026-07-31T12:00:00.000Z', completedAt: '2026-07-31T12:00:08.000Z' } };
        daemon.notify('turn/completed', completed);
        daemon.notify('turn/completed', completed);
        daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'idle' } });
        daemon.notify('item/completed', { turnId: 'turn-coherent', item: { type: 'agentMessage', id: 'completion-barrier', text: 'AFTER_DUPLICATE_COMPLETION' } });
        await waitFor(() => frames.some((frame) => frame.kind === 'message' && frame.message?.text === 'AFTER_DUPLICATE_COMPLETION'), 3000);
        const messages = frames.filter((frame) => frame.kind === 'message').map((frame) => frame.message);
        const idle = messages.filter((message) => message?.type === 'status' && message.status === 'idle');
        const done = messages.filter((message) => message?.type === 'run-summary' && message.turnId === 'turn-coherent' && message.status === 'done');
        const retired = messages.filter((message) => message?.type === 'run-summary' && message.turnId === 'retired-turn');
        const staleErrors = messages.filter((message) => message?.type === 'error');
        const projectedIdle = frames.filter((frame) => frame.kind === 'session' && frame.info?.status === 'idle');
        return [
          resumedWorking
            && replayStayedOpen
            && weakSourcesDidNotIdle
            && idle.length === 1
            && done.length === 1
            && done[0]?.completedAt === Date.parse('2026-07-31T12:00:08.000Z')
            && retired.length === 1
            && staleErrors.length === 0
            && projectedIdle.length === 1
            && managed.status === 'idle',
          `resumed=${resumedWorking} replay=${replayStayedOpen} weak=${weakSourcesDidNotIdle} idle=${idle.length} done=${JSON.stringify(done)} retired=${retired.length} staleErrors=${staleErrors.length} projectedIdle=${projectedIdle.length}`,
        ];
      } finally {
        await managed.dispose().catch(() => {});
      }
    } finally {
      if (oldSock === undefined) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
      else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
      await daemon.stop();
    }
  });
});

await test('foreign thread notifications/requests are ignored with no cross-thread mutation', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const foreignRequestId = 9001;
const unknownForeignRequestId = 9002;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.id === foreignRequestId || msg.id === unknownForeignRequestId) mark({ kind: 'foreign-thread-client-response', id: msg.id, hasResult: Object.prototype.hasOwnProperty.call(msg, 'result') || !Object.prototype.hasOwnProperty.call(msg, 'error') });
    if (Object.prototype.hasOwnProperty.call(msg, 'result')) mark({ kind: 'client-result', id: msg.id });
    if (Object.prototype.hasOwnProperty.call(msg, 'error')) mark({ kind: 'client-error', id: msg.id });
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } }); // cold-load pre-check
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake', status: { type: 'idle' } }, model: 'fake-model', modelProvider: 'fake-provider' } });
      setTimeout(() => send({ method: 'turn/started', params: { threadId: 'other-thread', turn: { id: 'foreign-turn' } } }), 5);
      setTimeout(() => send({ method: 'item/agentMessage/delta', params: { threadId: 'other-thread', turnId: 'foreign-turn', itemId: 'foreign', delta: 'foreign output' } }), 10);
      setTimeout(() => send({ method: 'turn/completed', params: { threadId: 'other-thread', turn: { id: 'foreign-turn', status: 'completed' } } }), 15);
      setTimeout(() => send({ method: 'thread/tokenUsage/updated', params: { threadId: 'other-thread', tokenUsage: { total: { inputTokens: 3, outputTokens: 4, cachedInputTokens: 1 } } } }), 20);
      setTimeout(() => send({ method: 'thread/goal/updated', params: { threadId: 'other-thread', goal: { objective: 'other', status: 'active' } } }), 25);
      setTimeout(() => send({ method: 'turn/plan/updated', params: { threadId: 'other-thread', turnId: 'foreign-turn', explanation: 'ignore', plan: [{ step: 'other', status: 'done' }] } }), 30);
      setTimeout(() => send({ method: 'error', params: { threadId: 'other-thread', error: { message: 'foreign error' } } }), 35);
      setTimeout(() => send({ id: foreignRequestId, method: 'item/tool/requestUserInput', params: {
        threadId: 'other-thread',
        turnId: 'foreign-turn',
        itemId: 'foreign-tool',
        questions: [{ id: 'q1', type: 'text', prompt: 'Foreign input' }],
      } }), 40);
      setTimeout(() => send({ id: unknownForeignRequestId, method: 'unknown/foreign/method', params: {
        threadId: 'other-thread',
        turnId: 'foreign-turn',
      } }), 45);
    } else if (msg.method === 'turn/start') {
      mark({ kind: 'turn/start-request', local: true });
      send({ id: msg.id, result: { turn: { id: 'turn-local' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-local' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', turnId: 'turn-local', itemId: 'local-answer', delta: 'local output: ' + inputText(msg.params?.input) } });
      send({ method: 'item/completed', params: { turnId: 'turn-local', item: { type: 'agentMessage', id: 'local-answer', text: 'local output done' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-local', status: 'completed' } } });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'local followup' });
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const markerEvents = readMarkers(marker);
      const foreignClientResponses = markerEvents.filter((m) => m.kind === 'foreign-thread-client-response' || m.kind === 'foreign-thread-client-error').length;
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const foreignMutation = messages.some((m) => m.text === 'foreign output' || m.type === 'permission-request' || m.type === 'question-request');
      const foreignTokens = messages.some((m) => m.type === 'token-count' && typeof m.input === 'number');
      const foreignPlan = messages.some((m) => m.type === 'task-list-state' && m.key === 'codex:plan:foreign-turn');
      const foreignErr = messages.some((m) => m.type === 'error' && String(m.message ?? '').includes('foreign'));
      return [
        startCalls.length === 1 &&
          foreignClientResponses === 0 &&
          !foreignMutation &&
          !foreignTokens &&
          !foreignPlan &&
          !foreignErr,
        `start=${startCalls.length} foreignResponses=${foreignClientResponses} messages=${messages.length} keys=${messages.map((m) => m.type).join(',')}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('same-chunk completion cannot resurrect a turn and idle mismatch recovery reuses the client message id', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const sendChunk = (items) => process.stdout.write(items.map((item) => JSON.stringify(item)).join(String.fromCharCode(10)) + String.fromCharCode(10));
const { appendFileSync } = require('node:fs');
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
let startCount = 0;
let steerCount = 0;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: {
      thread: { name: 'fake', status: { type: 'active' } },
      initialTurnsPage: { data: [{ id: 'turn-stale', status: 'in-progress', startedAt: '2026-07-17T10:00:00.000Z' }] },
      model: 'fake-model',
      modelProvider: 'fake-provider',
    } });
    else if (msg.method === 'turn/steer') {
      steerCount++;
      mark({ kind: 'turn/steer-request', clientUserMessageId: msg.params?.clientUserMessageId, expectedTurnId: msg.params?.expectedTurnId, input: inputText(msg.params?.input) });
      if (steerCount === 1) send({ id: msg.id, error: { code: 'expected_active_turn', message: 'expected active turn mismatch' } });
      else {
        send({ id: msg.id, result: {} });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: {
          id: 'turn-next',
          status: 'completed',
          createdAt: '2026-07-17T10:00:01.000Z',
          completedAt: '2026-07-17T10:00:05.000Z',
        } } });
      }
    } else if (msg.method === 'thread/read') {
      send({ id: msg.id, result: { thread: { status: { type: 'idle' } }, turns: [] } });
    } else if (msg.method === 'turn/start') {
      startCount++;
      const turnId = startCount === 1 ? 'turn-recovered' : 'turn-next';
      const status = startCount === 1 ? 'failed' : 'completed';
      mark({ kind: 'turn/start-request', clientUserMessageId: msg.params?.clientUserMessageId, turnId, input: inputText(msg.params?.input) });
      const completed = {
        method: 'turn/completed',
        params: { threadId: 'fake-thread', turn: {
          id: turnId,
          status,
          ...(startCount === 1 ? { error: { message: 'recovered turn failed' } } : {}),
          createdAt: '2026-07-17T10:00:01.000Z',
          completedAt: startCount === 1 ? '2026-07-17T10:00:03.000Z' : '2026-07-17T10:00:04.000Z',
        } },
      };
      // The RPC result deliberately precedes completion in one stdout write. There is no
      // turn/started notification for the completed turn, so the adapter must not resurrect it.
      const result = { id: msg.id, result: { turn: { id: turnId } } };
      if (startCount === 1) {
        sendChunk([result, completed]);
      } else {
        // A stale started(X) must not clear a newer active(Y). This all arrives in one read chunk
        // after the start result; the real next prompt must still steer Y.
        sendChunk([
          result,
          { method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-next' } } },
          { method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-recovered' } } },
        ]);
      }
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'first prompt must recover by starting idle' });
      await conn.sendPrompt({ text: 'second prompt must start, not steer a dead turn' });
      await conn.sendPrompt({ text: 'third prompt must steer newer active turn' });
      await waitFor((() =>
        messages.some((m) => m.type === 'run-summary' && m.turnId === 'turn-next' && m.status === 'done') &&
        messages.some((m) => m.type === 'status' && m.status === 'idle')
      ), 5000);
      const markerEvents = readMarkers(marker);
      const startCalls = markerEvents.filter((m) => m.kind === 'turn/start-request');
      const steerCalls = markerEvents.filter((m) => m.kind === 'turn/steer-request');
      const summaries = messages.filter((m) => m.type === 'run-summary');
      const errors = messages.filter((m) => m.type === 'error').map((m) => String(m.message ?? ''));
      const statuses = messages.filter((m) => m.type === 'status').map((m) => m.status);
      return [
        steerCalls.length === 2 &&
          startCalls.length === 2 &&
          startCalls[0]?.clientUserMessageId === steerCalls[0]?.clientUserMessageId &&
          startCalls[0]?.turnId === 'turn-recovered' &&
          startCalls[1]?.turnId === 'turn-next' &&
          steerCalls[0]?.expectedTurnId === 'turn-stale' &&
          steerCalls[1]?.expectedTurnId === 'turn-next' &&
          summaries.filter((m) => m.status === 'error' && m.turnId === 'turn-recovered').length === 1 &&
          summaries.filter((m) => m.status === 'done' && m.turnId === 'turn-next').length === 1 &&
          errors.filter((message) => message.includes('recovered turn failed')).length === 1 &&
          statuses.filter((status) => status === 'idle').length === 1,
        `starts=${JSON.stringify(startCalls)} steers=${JSON.stringify(steerCalls)} summaries=${JSON.stringify(summaries)} errors=${JSON.stringify(errors)} statuses=${JSON.stringify(statuses)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('app-send clientMessageId round-trips as clientKey on the exact user echo', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let turnSeq = 0;
const send = (o) => console.log(JSON.stringify(o));
const inputText = (input) => (input || []).map((p) => p.text || '').join(' ').trim();
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      const turnId = 'turn' + (++turnSeq);
      const text = inputText(msg.params.input);
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      send({ method: 'item/started', params: { turnId, item: { type: 'userMessage', id: 'u' + turnSeq, clientId: msg.params.clientUserMessageId, content: [{ type: 'text', text }] } } });
      send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: 'a' + turnSeq, text: 'ok' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: turnId, status: 'completed' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'stamped send', clientMessageId: 'ca.codex.1' });
      await waitFor(() => messages.some((m) => m.type === 'user-message' && m.text === 'stamped send'), 5000);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      await conn.sendPrompt({ text: 'stamped send' }); // same text, no broker correlation
      await waitFor(() => messages.filter((m) => m.type === 'user-message' && m.text === 'stamped send').length >= 2, 5000);
      const echoes = messages.filter((m) => m.type === 'user-message' && m.text === 'stamped send');
      return [
        echoes.length === 2 &&
          echoes[0]?.clientKey === 'ca.codex.1' &&
          // CR4b: identity is the canonical (turn, ordinal) key both the live app-server and a
          // rollout replay rebuild — never the broker-invented `cosyncing-…` clientId, which no
          // replay can reproduce. Correlation still rides `clientKey`, by exact token.
          echoes[0]?.key === 'codex:turn1:u0' &&
          echoes[1]?.key === 'codex:turn2:u0' &&
          echoes[1]?.clientKey === undefined,
        `echoes=${JSON.stringify(echoes.map((m) => ({ key: m.key, clientKey: m.clientKey })))}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

// ── CR2: request/resolution lifecycle — no orphan resolutions ───────────────────────────────────

const requestCounts = (messages: any[]) => ({
  permReq: messages.filter((m) => m.type === 'permission-request').length,
  qReq: messages.filter((m) => m.type === 'question-request').length,
  permRes: messages.filter((m) => m.type === 'permission-resolved').length,
  qRes: messages.filter((m) => m.type === 'question-resolved').length,
});

await test('CR2 ordinary no-request turn emits zero requests and zero resolutions through completion, idle, repeats, missing-id, and system error', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'a1', text: 'plain answer' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
      // Every settling path an ordinary turn can hit, in sequence:
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } }); // repeated completion
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { status: 'completed' } } }); // missing-id completion
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'systemError' } } });
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } });
      send({ method: 'item/completed', params: { turnId: 'turn1', item: { type: 'agentMessage', id: 'done-marker', text: 'SETTLED' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'ordinary turn' });
      await waitFor(() => messages.some((m) => m.type === 'model-output' && m.text === 'SETTLED'), 5000);
      const counts = requestCounts(messages);
      return [
        counts.permReq === 0 && counts.qReq === 0 && counts.permRes === 0 && counts.qRes === 0,
        JSON.stringify(counts),
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 repeated waiting flags emit one placeholder and exactly one resolution per kind', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
      const active = { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval', 'waitingOnUserInput'] } };
      setTimeout(() => send({ method: 'thread/status/changed', params: active }), 30);
      setTimeout(() => send({ method: 'thread/status/changed', params: active }), 60); // repeated flags
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } }), 120);
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } }), 150); // repeated idle
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.some((m) => m.type === 'permission-resolved'), 5000);
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      const counts = requestCounts(messages);
      return [
        counts.permReq === 1 && counts.qReq === 1 && counts.permRes === 1 && counts.qRes === 1
          && messages.filter((m) => m.type === 'status' && m.status === 'idle').length === 1,
        JSON.stringify({ ...counts, idle: messages.filter((m) => m.type === 'status' && m.status === 'idle').length }),
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 a waiting placeholder emitted during bootstrap is replayable and settles when its flag clears', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      // This notification is queued and flushed before attach() returns, when
      // the eventual broker/client subscriber does not exist yet.
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval'] } } });
      send({ id: msg.id, result: { thread: { name: 'fake', status: { type: 'active' }, turns: [{ id: 'turn-bootstrap', status: 'in-progress' }] }, model: 'fake-model', modelProvider: 'fake-provider' } });
      // Still active, but no longer waiting: this is enough to settle the
      // synthetic placeholder without settling an unrelated native request.
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: [] } } }), 80);
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: [] } } }), 120);
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const placeholder = pending.find((m: any) => m.type === 'permission-request') as any;
      await waitFor(() => messages.some((m) => m.type === 'permission-resolved'), 5000);
      await sleep(100);
      const counts = requestCounts(messages);
      return [
        placeholder?.requestId?.startsWith('codex:waiting:approval:fake-thread:') &&
          placeholder?.readOnly === true &&
          counts.permReq === 0 &&
          counts.permRes === 1 &&
          messages.find((m) => m.type === 'permission-resolved')?.requestId === placeholder.requestId &&
          messages.find((m) => m.type === 'permission-resolved')?.decision === 'external' &&
          (await Promise.resolve(conn.getPending?.() ?? [])).length === 0,
        `pending=${JSON.stringify(pending)} live=${JSON.stringify(counts)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 separate synthetic waiting episodes use separate request ids', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
      const status = (activeFlags) => ({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags } } });
      setTimeout(() => send(status(['waitingOnApproval'])), 30);
      setTimeout(() => send(status([])), 70);
      setTimeout(() => send(status(['waitingOnApproval'])), 110);
      setTimeout(() => send(status([])), 150);
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.filter((m) => m.type === 'permission-resolved').length === 2, 5000);
      const requests = messages.filter((m) => m.type === 'permission-request');
      const resolutions = messages.filter((m) => m.type === 'permission-resolved');
      return [
        requests.length === 2 &&
          resolutions.length === 2 &&
          requests[0].requestId !== requests[1].requestId &&
          resolutions[0].requestId === requests[0].requestId &&
          resolutions[1].requestId === requests[1].requestId &&
          resolutions.every((m) => m.decision === 'external'),
        JSON.stringify({ requests, resolutions }),
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 waiting-placeholder ids stay unique across a reconnect', async () => {
  // The second connection must not reuse an id already settled in history.
  // Drive notifications after subscription, so bootstrap speed cannot consume
  // the waiting episode before this test starts observing it.
  return withFakeCodex(`#!/usr/bin/env bun
throw new Error('This scenario must use its fixture daemon');
`, async (rollout, dir) => {
    const socket = join(dir, 'waiting-reconnect.sock');
    const daemon = new SharedAppDaemon(socket, { loadedThreadIds: ['fake-thread'] });
    await daemon.start();
    const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = socket;
    try {
      const attachEpisode = async () => {
        const adapter = new CodexAdapter({ scanCodexTuiPresence: async () => fakeTuiScan() });
        const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
        const messages: any[] = [];
        conn.subscribe((m: any) => messages.push(m));
        try {
          daemon.notify('thread/status/changed', {
            threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnApproval'] },
          });
          await waitFor(() => messages.some((m) => m.type === 'permission-request'), 5000);
          daemon.notify('thread/status/changed', { threadId: 'fake-thread', status: { type: 'idle' } });
          await waitFor(() => messages.some((m) => m.type === 'permission-resolved'), 5000);
          return messages;
        } finally {
          await conn.close().catch(() => {});
        }
      };
      const first = await attachEpisode();
      const second = await attachEpisode();
      const request = (ms: any[]) => ms.find((m) => m.type === 'permission-request') as any;
      const resolution = (ms: any[]) => ms.find((m) => m.type === 'permission-resolved') as any;
      const firstRequest = request(first);
      const secondRequest = request(second);
      return [
        Boolean(firstRequest && secondRequest) &&
          firstRequest.requestId !== secondRequest.requestId &&
          resolution(first)?.requestId === firstRequest.requestId &&
          resolution(second)?.requestId === secondRequest.requestId,
        JSON.stringify({ first: firstRequest?.requestId, second: secondRequest?.requestId }),
      ];
    } finally {
      if (oldSock === undefined) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
      else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
      await daemon.stop();
    }
  });
});

/** How a decision call ended: accepted, refused as not pending, or some other error. */
function refusedAsNotPending(call: Promise<void>): Promise<string> {
  return call.then(
    () => 'accepted',
    (error) => (isControlRefusedError(error) && error.refusal === 'request-not-pending' ? 'refused' : String(error)),
  );
}

await test('CR2 native requests settle exactly once and one id cannot clear another', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      send({ id: 41, method: 'item/commandExecution/requestApproval', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'cmd1', command: 'x', cwd: '/tmp', availableDecisions: ['accept'] } });
      send({ id: 42, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'tool1', questions: [{ id: 'q1', type: 'text', prompt: 'Which?' }] } });
      // External answer for the QUESTION only — must not clear the approval.
      setTimeout(() => send({ method: 'serverRequest/resolved', params: { threadId: 'fake-thread', requestId: 42 } }), 60);
    } else if (msg.id === 41 && msg.result) {
      // The app answered the approval: duplicate external settle + turn-end cleanup follow.
      send({ method: 'serverRequest/resolved', params: { threadId: 'fake-thread', requestId: 41 } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
      send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } });
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'two requests' });
      await waitFor(() => messages.some((m) => m.type === 'permission-request') && messages.some((m) => m.type === 'question-request'), 5000);
      // The external question answer settles ONLY the question.
      await waitFor(() => messages.some((m) => m.type === 'question-resolved'), 5000);
      const pendingAfterQuestion = await Promise.resolve(conn.getPending?.() ?? []);
      const approvalStillPending = pendingAfterQuestion.some((m: any) => m.type === 'permission-request');
      const perm = messages.find((m) => m.type === 'permission-request');
      await conn.respondPermission(perm.requestId, 'approve');
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      // A duplicate answer after settling is refused (the sender is told so) and settles nothing again.
      const duplicate = await conn.respondPermission(perm.requestId, 'reject')
        .then(() => 'accepted', (error) => (isControlRefusedError(error) && error.refusal === 'request-not-pending' ? 'refused' : String(error)));
      const counts = requestCounts(messages);
      const pendingAtEnd = await Promise.resolve(conn.getPending?.() ?? []);
      return [
        approvalStillPending &&
          duplicate === 'refused' &&
          counts.permReq === 1 && counts.qReq === 1 &&
          counts.permRes === 1 && counts.qRes === 1 &&
          messages.find((m) => m.type === 'permission-resolved')?.decision === 'approve' &&
          pendingAtEnd.length === 0,
        `approvalStillPending=${approvalStillPending} duplicate=${duplicate} ${JSON.stringify(counts)} pendingAtEnd=${pendingAtEnd.length}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 turn-end cleanup settles unanswered native requests once despite duplicate terminal evidence', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn-cleanup' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-cleanup' } } });
      send({ id: 51, method: 'item/commandExecution/requestApproval', params: { threadId: 'fake-thread', turnId: 'turn-cleanup', itemId: 'cmd-cleanup', command: 'x', cwd: '/tmp', availableDecisions: ['accept'] } });
      send({ id: 52, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn-cleanup', itemId: 'tool-cleanup', questions: [{ id: 'q-cleanup', type: 'text', prompt: 'Which?' }] } });
      setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-cleanup', status: 'completed' } } });
        send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } });
        send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn-cleanup', status: 'completed' } } });
        send({ method: 'serverRequest/resolved', params: { threadId: 'fake-thread', requestId: 51 } });
        send({ method: 'serverRequest/resolved', params: { threadId: 'fake-thread', requestId: 52 } });
        send({ method: 'item/completed', params: { turnId: 'turn-cleanup', item: { type: 'agentMessage', id: 'cleanup-marker', text: 'CLEANED' } } });
      }, 80);
    }
  }
}
`, async (rollout) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'cleanup requests' });
      await waitFor(() => messages.some((m) => m.type === 'permission-request') && messages.some((m) => m.type === 'question-request'), 5000);
      await waitFor(() => messages.some((m) => m.type === 'model-output' && m.text === 'CLEANED'), 5000);
      const counts = requestCounts(messages);
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      return [
        counts.permReq === 1 && counts.qReq === 1 &&
          counts.permRes === 1 && counts.qRes === 1 &&
          messages.find((m) => m.type === 'permission-resolved')?.decision === 'external' &&
          pending.length === 0,
        `${JSON.stringify(counts)} pending=${pending.length}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('CR2 a reconnect replays no fresh resolutions for requests settled on the old owner', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
let resumes = 0;
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      resumes++;
      send({ id: msg.id, result: { thread: { name: 'fake', status: { type: 'idle' } }, model: 'fake-model', modelProvider: 'fake-provider' } });
      // The fresh owner immediately re-settles: idle + a stale completion replay.
      setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } }), 20);
      setTimeout(() => send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'old-turn', status: 'completed' } } }), 40);
      setTimeout(() => send({ method: 'item/completed', params: { turnId: 'replay', item: { type: 'agentMessage', id: 'replay-marker', text: 'REPLAYED:' + resumes } } }), 60);
    }
  }
}
`, async (rollout) => {
    const id = Buffer.from(rollout, 'utf8').toString('base64url');
    const first = await new CodexAdapter().attach(id, 'resume');
    await first.close().catch(() => {});
    const second = await new CodexAdapter().attach(id, 'resume');
    const messages: any[] = [];
    second.subscribe((m: any) => messages.push(m));
    try {
      await waitFor(() => messages.some((m) => m.type === 'model-output' && String(m.text ?? '').startsWith('REPLAYED:')), 5000);
      const counts = requestCounts(messages);
      return [
        counts.permRes === 0 && counts.qRes === 0 && counts.permReq === 0 && counts.qReq === 0,
        JSON.stringify(counts),
      ];
    } finally {
      await second.close().catch(() => {});
    }
  });
});

// ── Async user-input questions (`request_user_input_async`, Codex ≥ 0.154) ─────────────────────
// Wire facts measured on installed Codex 0.154.0: the full questions ride item/started AND
// item/completed on an agentMessage item whose id is the tool call id; the item text repeats the
// question; answers arrive as user messages serialized "> <title>\n\n<answer>"; the question
// survives its turn (a late answer opens a new turn); skip records nothing anywhere.

await test('async question lifecycle preserves retries, concurrent outcomes and settled identities', async () => {
  const tracker = new CodexAsyncQuestionTracker();
  const item = { type: 'agentMessage', id: 'retry', delivery: 'async', questions: [{ title: 'Branch?', options: ['main', 'dev'] }] };
  tracker.observe(item, 'turn1');
  let reject!: (error: Error) => void;
  let sends = 0;
  const transport = new Promise<void>((_resolve, fail) => { reject = fail; });
  const send = async () => { sends++; await transport; };
  const first = tracker.answer('codex:aq:retry', [['dev']], send);
  const duplicate = tracker.answer('codex:aq:retry', [['main']], send);
  const dismissal = tracker.dismiss('codex:aq:retry');
  const outcomes = Promise.allSettled([first, duplicate, dismissal]);
  await Promise.resolve();
  assert.equal(tracker.cards().length, 1, 'reconnect during send retains the pending card');
  assert.equal(tracker.observe(item, 'turn1'), undefined);
  reject(new Error('fixture transport refused'));
  assert.ok((await outcomes).every((result) => result.status === 'rejected'));
  assert.equal(sends, 1);
  assert.equal(tracker.cards().length, 1);
  assert.equal(await tracker.answer('codex:aq:retry', [['dev']], async (text) => {
    sends++;
    assert.equal(text, '> Branch?\n\ndev');
  }), true);
  assert.equal(sends, 2);
  assert.equal(tracker.cards().length, 0);
  assert.equal(tracker.observe(item, 'turn1'), undefined, 'late completion cannot reopen an answered card');
  assert.equal(await tracker.answer('codex:aq:retry', [['main']], send), false);
  const skipped = { ...item, id: 'skipped' };
  tracker.observe(skipped, 'turn1');
  assert.equal(await tracker.dismiss('codex:aq:skipped'), true);
  assert.equal(tracker.observe(skipped, 'turn1'), undefined, 'late completion cannot reopen a skipped card');
  return [true, 'one attempt per concurrent submission; rejection retry; replay until acceptance; no reopened cards'];
});

await test('async terminal answers require complete, unambiguous native evidence', async () => {
  const tracker = new CodexAsyncQuestionTracker();
  const item = { type: 'agentMessage', id: 'multi', delivery: 'async', questions: [
    { title: 'Branch?', options: ['main', 'dev'] }, { title: 'Notes?', options: null },
  ] };
  tracker.observe(item, 'turn1');
  for (const text of ['unrelated', '> Branch?', '> Branch?\nmain', '> Branch?\n\n ']) {
    assert.deepEqual(tracker.resolveFromUserText(text, text), []);
  }
  assert.deepEqual(tracker.resolveFromUserText('> Branch?\n\ndev', 'branch-answer'), []);
  assert.deepEqual(tracker.resolveFromUserText('> Branch?\n\ndev', 'branch-answer'), [], 'duplicate answer cannot settle another question');
  assert.equal(tracker.cards().length, 1);
  assert.deepEqual(tracker.resolveFromUserText('> Notes?\n\nkeep tests', 'notes-answer'), ['codex:aq:multi']);
  assert.equal(tracker.observe(item, 'turn1'), undefined);
  tracker.observe({ ...item, id: 'one', questions: [item.questions[0]] }, 'turn1');
  assert.deepEqual(tracker.resolveFromUserText('> Branch?\n\ndev', 'branch-answer'), [], 'replayed old user item cannot answer a later question');
  tracker.observe({ ...item, id: 'two', questions: [item.questions[0]] }, 'turn1');
  assert.deepEqual(tracker.resolveFromUserText('> Branch?\n\ndev', 'new-ambiguous-answer'), [], 'identical titles across native items are ambiguous');
  assert.equal(tracker.cards().length, 2);
  return [true, 'partial and ambiguous terminal answers preserve the open card'];
});

await test('async native answer echo settles a lost RPC reply without restoring the card', async () => {
  const tracker = new CodexAsyncQuestionTracker();
  tracker.observe({ type: 'agentMessage', id: 'echo', delivery: 'async', questions: [{ title: 'Branch?', options: null }, { title: 'Notes?', options: null }] }, 'turn1');
  const result = await tracker.answer('codex:aq:echo', [['dev'], ['Keep tests']], async (text) => {
    assert.deepEqual(tracker.resolveFromUserText(text, text), ['codex:aq:echo']);
    throw new Error('RPC response lost after native echo');
  });
  assert.equal(result, false, 'the live echo already emitted settlement');
  assert.equal(tracker.cards().length, 0);
  return [true, 'native echo is acceptance evidence even when the RPC reply is lost'];
});

await test('async delayed compound echo settles after timeout and prevents another send', async () => {
  const tracker = new CodexAsyncQuestionTracker();
  const item = { type: 'agentMessage', id: 'delayed', delivery: 'async', questions: [
    { title: 'Branch?', options: null }, { title: 'Notes?', options: null },
  ] };
  const id = 'codex:aq:delayed';
  tracker.observe(item, 'turn1');
  let acceptedText = '';
  let sends = 0;
  await assert.rejects(tracker.answer(id, [['dev'], ['keep tests']], async (text) => {
    sends++;
    acceptedText = text;
    throw new Error('codex turn/steer timed out');
  }), /timed out/);
  assert.equal(tracker.cards().length, 1);
  // The delayed echo arrives after timeout, just before a queued retry would send.
  const retry = tracker.answer(id, [['main'], ['new notes']], async () => { sends++; });
  assert.deepEqual(tracker.resolveFromUserText(acceptedText, 'delayed-echo'), [id]);
  assert.equal(await retry, false);
  assert.equal(await tracker.answer(id, [['dev'], ['keep tests']], async () => { sends++; }), false);
  assert.deepEqual(tracker.resolveFromUserText(acceptedText, 'duplicate-echo'), []);
  assert.equal(tracker.cards().length, 0);
  assert.equal(sends, 1);
  assert.equal(tracker.observe(item, 'turn1'), undefined);
  return [true, 'delayed native acceptance settles the whole card; a queued retry cannot resend'];
});

await test('async uncertain compound answers survive changed retries and native refusals', async () => {
  for (const retryAnswers of [[['main'], ['new notes']], [['dev'], ['keep tests']]]) {
    const tracker = new CodexAsyncQuestionTracker();
    const id = 'codex:aq:retry-echo';
    tracker.observe({ type: 'agentMessage', id: 'retry-echo', delivery: 'async', questions: [
      { title: 'Branch?', options: null }, { title: 'Notes?', options: null },
    ] }, 'turn1');
    let acceptedText = '';
    await assert.rejects(tracker.answer(id, [['dev'], ['keep tests']], async (text) => {
      acceptedText = text;
      throw new Error('codex turn/steer timed out');
    }), /timed out/);
    await assert.rejects(tracker.answer(id, retryAnswers, async () => {
      throw Object.assign(new Error('native refusal'), { rpcRejected: true });
    }), /native refusal/);
    assert.deepEqual(tracker.resolveFromUserText(acceptedText, 'delayed-old-attempt'), [id]);
    assert.equal(tracker.cards().length, 0);
  }
  return [true, 'neither changed answers nor refusal of the same text discard earlier uncertainty'];
});

await test('async definite rejection and connection reset discard compound correlation', async () => {
  for (const reset of [false, true]) {
    const tracker = new CodexAsyncQuestionTracker();
    const id = 'codex:aq:discard';
    const item = { type: 'agentMessage', id: 'discard', delivery: 'async', questions: [
      { title: 'Branch?', options: null }, { title: 'Notes?', options: null },
    ] };
    tracker.observe(item, 'turn1');
    let text = '';
    await assert.rejects(tracker.answer(id, [['dev'], ['keep tests']], async (value) => {
      text = value;
      throw Object.assign(new Error('failed submission'), { rpcRejected: !reset });
    }), /failed submission/);
    if (reset) {
      tracker.clear();
      tracker.observe(item, 'turn2');
    }
    assert.deepEqual(tracker.resolveFromUserText(text, 'uncorrelated-compound'), []);
    assert.equal(tracker.cards().length, 1);
  }
  return [true, 'no compound acceptance inferred from a refused attempt or prior connection'];
});

await test('async connection close does not turn a rejected submission into acceptance', async () => {
  const tracker = new CodexAsyncQuestionTracker();
  tracker.observe({ type: 'agentMessage', id: 'close', delivery: 'async', questions: [{ title: 'Branch?', options: null }] }, 'turn1');
  await assert.rejects(tracker.answer('codex:aq:close', [['dev']], async () => {
    tracker.clear();
    throw new Error('connection closed before acceptance');
  }), /connection closed before acceptance/);
  return [true, 'connection teardown is not native answer evidence'];
});

// Hold a real adapter submission at a native RPC boundary; no real broker or Codex process.
const ASYNC_ANSWER_QUEUE_FAKE = String.raw`#!/usr/bin/env bun
const send = (value) => console.log(JSON.stringify(value));
let blocked;
let blockedRead;
let mode = 'queue-settled';
const steers = [];
const starts = [];
const user = (id, text) => send({ method: 'item/started', params: {
  threadId: 'fake-thread', turnId: 'turn1', item: {
    type: 'userMessage', id, content: [{ type: 'text', text, text_elements: [] }],
  },
} });
const question = { type: 'agentMessage', id: 'call_q', delivery: 'async',
  text: 'Branch?', questions: [{ title: 'Branch?', options: ['main', 'dev'] }] };
const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: {
      thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider',
    } });
    else if (msg.method === 'turn/start') {
      starts.push(msg.params.input[0].text);
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      send({ method: 'item/started', params: { threadId: 'fake-thread', turnId: 'turn1', item: question } });
    } else if (msg.method === 'turn/steer') {
      const text = msg.params.input[0].text;
      steers.push(text);
      if (text === 'blocker') {
        blocked = msg.id;
        user('blocker-echo', text);
      } else if (mode.startsWith('recovery') && steers.length === 1) {
        send({ id: msg.id, error: { code: 'expected_active_turn', message: 'expected active turn mismatch' } });
      } else send({ id: msg.id, result: { turnId: 'turn1' } });
    } else if (msg.method === 'thread/read' && mode.startsWith('recovery')) {
      blockedRead = msg.id;
      user('recovery-barrier', 'recovery-ready');
    } else if (msg.method === 'fixture/configure') {
      mode = msg.params.mode;
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'fixture/release') {
      if (mode !== 'queue-pending') user('terminal-answer', '> Branch?\n\nmain');
      if (mode === 'queue-idle') send({ method: 'turn/completed', params: {
        threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' },
      } });
      if (blockedRead !== undefined) send({ id: blockedRead, result: {
        thread: { status: { type: mode === 'recovery-idle' ? 'idle' : 'active' },
          turns: [{ id: 'turn2', status: 'in-progress' }] },
      } });
      if (blocked !== undefined) send({ id: blocked, result: { turnId: 'turn1' } });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'fixture/snapshot') send({ id: msg.id, result: { steers, starts } });
    else if (msg.id !== undefined) send({ id: msg.id, result: {} });
  }
}
`;

for (const mode of ['queue-settled', 'queue-idle', 'queue-pending', 'recovery-active', 'recovery-idle']) {
  await test(`async answer checks pending authority at native send boundary (${mode})`, async () => {
    return withFakeCodex(ASYNC_ANSWER_QUEUE_FAKE, async (rollout) => {
      const conn: any = await new CodexAdapter().attach(Buffer.from(rollout).toString('base64url'), 'resume');
      const events: any[] = [];
      let questionReady!: () => void;
      let blockerReady!: () => void;
      let recoveryReady!: () => void;
      const question = new Promise<void>((resolve) => { questionReady = resolve; });
      const blocker = new Promise<void>((resolve) => { blockerReady = resolve; });
      const recovery = new Promise<void>((resolve) => { recoveryReady = resolve; });
      conn.subscribe((message: any) => {
        events.push(message);
        if (message.type === 'question-request') questionReady();
        if (message.type === 'user-message' && message.text === 'blocker') blockerReady();
        if (message.type === 'user-message' && message.text === 'recovery-ready') recoveryReady();
      });
      try {
        await conn.sendPrompt({ text: 'start' });
        await question;
        await conn.rpc('fixture/configure', { mode });
        const busy = mode.startsWith('queue') ? conn.sendPrompt({ text: 'blocker' }) : Promise.resolve();
        if (mode.startsWith('queue')) await blocker;
        const answer = conn.answerQuestion('codex:aq:call_q', [['dev']]);
        // Enter the transport queue; a tracker-only microtask check cannot cancel this send.
        await Promise.resolve();
        await Promise.resolve();
        if (mode.startsWith('queue')) assert.equal(conn.pendingPromptStarts, 2);
        else await recovery;
        await conn.rpc('fixture/release', {});
        await Promise.all([busy, answer]);
        const { steers, starts } = await conn.rpc('fixture/snapshot', {});
        const expected = mode === 'queue-pending' ? ['blocker', '> Branch?\n\ndev']
          : mode.startsWith('queue') ? ['blocker'] : ['> Branch?\n\ndev'];
        assert.deepEqual(steers, expected, 'no send or recovery retry after native settlement');
        assert.deepEqual(starts, ['start'], 'settlement cannot open a new turn');
        assert.equal(conn.pendingPromptStarts, 0);
        assert.deepEqual(await conn.getPending(), []);
        assert.equal(events.filter((m) => m.type === 'question-resolved' && m.requestId === 'codex:aq:call_q').length, 1);
        await conn.sendPrompt({ text: 'follow-up' });
        assert.equal(conn.pendingPromptStarts, 0, 'cancellation releases the queue for ordinary input');
        return [true, `steers=${JSON.stringify(steers)} starts=${JSON.stringify(starts)}; queue released`];
      } finally {
        await conn.close();
      }
    });
  });
}

await test('async native structured replies settle exact question identities live and after reload', async () => {
  return withFakeCodex(`#!/usr/bin/env bun
const send = (o) => console.log(JSON.stringify(o));
const decoder = new TextDecoder();
let buf = '';
const question = { type: 'agentMessage', id: 'native-reply', delivery: 'async', questions: [
  { title: 'Which provider?', options: ['Codex', 'Claude Code'] },
  { title: 'Which windows?', options: ['Both', 'Weekly'] },
] };
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) >= 0) {
    const raw = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'ask' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'ask' } } });
      send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId: 'ask', item: question } });
    } else if (msg.method === 'fixture/reply') {
      send({ method: 'item/started', params: { threadId: 'fake-thread', turnId: 'ask', item: { type: 'userMessage', id: msg.params.id, content: [{ type: 'text', text: msg.params.text }] } } });
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout) => {
    const question = { type: 'AgentMessage', id: 'native-reply', delivery: 'async', questions: [
      { title: 'Which provider?', options: ['Codex', 'Claude Code'] },
      { title: 'Which windows?', options: ['Both', 'Weekly'] },
    ] };
    const reply = (id: string, index: number, title: string, answer: string) =>
      '<send_user_message_question_reply>\n' + JSON.stringify([{ answer, question: title,
        questionItemId: JSON.stringify(['request_user_input_async', id, index]),
      }]) + '\n</send_user_message_question_reply>';
    const first = reply('native-reply', 0, 'Which provider?', 'Codex');
    const second = reply('native-reply', 1, 'Which windows?', 'Both');
    const row = (item: unknown) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'ask', item } }) + '\n';
    appendFileSync(rollout, row(question));
    const conn: any = await new CodexAdapter().attach(Buffer.from(rollout).toString('base64url'), 'resume');
    const events: any[] = [];
    conn.subscribe((message: any) => events.push(message));
    try {
      const before = await conn.getHistory();
      assert.equal(before.find((m: any) => m.type === 'question-request')?.readOnly, true);
      assert.deepEqual(await conn.getPending(), [], 'history alone cannot assert native pending authority');
      await conn.sendPrompt({ text: 'ask' });
      assert.ok(await waitFor(() => events.some((m) => m.type === 'question-request'), 5000));
      await conn.rpc('fixture/reply', { id: 'wrong-id', text: reply('other-item', 0, 'Which provider?', 'Codex') });
      assert.equal((await conn.getPending()).length, 1, 'same title on a different native item does not settle');
      await conn.rpc('fixture/reply', { id: 'native-first', text: first });
      assert.equal((await conn.getPending()).length, 1, 'partial answers keep the card open');
      await conn.rpc('fixture/reply', { id: 'native-second', text: second });
      assert.ok(await waitFor(() => events.some((m) => m.type === 'question-resolved'), 5000));
      assert.deepEqual(events.find((m) => m.type === 'question-resolved')?.answers, [['Codex'], ['Both']]);
      assert.deepEqual(await conn.getPending(), []);
      appendFileSync(rollout, row({ type: 'UserMessage', id: 'native-first', content: [{ type: 'text', text: first }] }));
      appendFileSync(rollout, row({ type: 'UserMessage', id: 'native-second', content: [{ type: 'text', text: second }] }));
      for (const history of [await conn.getHistory(), await conn.getHistory()]) {
        const resolutions = history.filter((m: any) => m.type === 'question-resolved');
        assert.equal(resolutions.length, 1);
        assert.deepEqual(resolutions[0].answers, [['Codex'], ['Both']]);
      }
      return [true, 'historical authority stays read-only; exact native replies settle live and replayed cards'];
    } finally { await conn.close(); }
  });
});

await test('async question renders one nonblocking card and steers the measured answer text', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
let attempts = 0;
const QUESTION_ITEM = { type: 'agentMessage', id: 'call_q1', text: 'Which color?\\n- Crimson\\n- Teal', phase: 'final_answer', delivery: 'async', questions: [{ title: 'Which color?', options: ['Crimson', 'Teal'] }, { title: 'Any notes?', options: null }] };
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      setTimeout(() => {
        send({ method: 'item/started', params: { threadId: 'fake-thread', turnId: 'turn1', item: QUESTION_ITEM } });
        send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId: 'turn1', item: QUESTION_ITEM } });
      }, 40);
    } else if (msg.method === 'turn/steer') {
      mark({ kind: 'turn/steer-request', expectedTurnId: String(msg.params?.expectedTurnId ?? ''), text: msg.params?.input?.[0]?.text ?? '' });
      attempts++;
      if (attempts === 1) send({ id: msg.id, error: { code: -32000, message: 'fixture answer refusal' } });
      else {
        send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId: 'turn1', item: QUESTION_ITEM } });
        send({ id: msg.id, result: { turnId: 'turn1' } });
      }
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'start' });
      await waitFor(() => messages.some((m) => m.type === 'question-request'), 5000);
      const cards = messages.filter((m) => m.type === 'question-request');
      const card = cards[0];
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const pendingCard = pending.find((m: any) => m.type === 'question-request');
      // The duplicated item text must not ALSO render as assistant output.
      const textLeak = messages.some((m) => m.type === 'model-output' && String(m.text ?? m.delta ?? '').includes('Which color?'));
      await assert.rejects(conn.answerQuestion!(card.requestId, [['Teal'], ['custom note']]), /fixture answer refusal/);
      assert.ok((await conn.getPending!()).some((m) => m.type === 'question-request' && m.requestId === card.requestId));
      assert.ok(!messages.some((m) => m.type === 'question-resolved'));
      await Promise.all([
        conn.answerQuestion!(card.requestId, [['Teal'], ['custom note']]),
        conn.answerQuestion!(card.requestId, [['Crimson'], []]),
      ]);
      await waitFor(() => messages.some((m) => m.type === 'question-resolved' && m.requestId === card.requestId), 5000);
      // Duplicate and late decisions are refused (the sender is told so) and send nothing: no second steer.
      const lateAnswer = await refusedAsNotPending(conn.answerQuestion!(card.requestId, [['Crimson'], []]));
      const lateSkip = await refusedAsNotPending(conn.rejectQuestion!(card.requestId));
      const pendingAfter: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const steers = readMarkers(marker).filter((m) => m.kind === 'turn/steer-request');
      return [
        cards.length === 1 &&
          card.requestId === 'codex:aq:call_q1' &&
          card.blocking === false &&
          card.readOnly !== true &&
          card.questions.length === 2 &&
          card.questions[0].question === 'Which color?' &&
          card.questions[0].options.length === 2 &&
          card.questions[1].options.length === 0 &&
          pendingCard?.requestId === card.requestId && pendingCard?.blocking === false &&
          !textLeak &&
          steers.length === 2 &&
          messages.filter((m) => m.type === 'question-resolved').length === 1 &&
          messages.filter((m) => m.type === 'question-request').length === 1 &&
          steers[0].expectedTurnId === 'turn1' &&
          steers[0].text === '> Which color?\n\nTeal\n\n> Any notes?\n\ncustom note' &&
          lateAnswer === 'refused' && lateSkip === 'refused' &&
          pendingAfter.length === 0,
        `cards=${cards.length} steers=${JSON.stringify(steers)} textLeak=${textLeak} pendingAfter=${pendingAfter.length} late=${lateAnswer}/${lateSkip}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('async question survives its turn end and a late answer starts a new turn', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const QUESTION_ITEM = { type: 'agentMessage', id: 'call_late', text: 'Pick a branch?', phase: 'final_answer', delivery: 'async', questions: [{ title: 'Pick a branch?', options: ['main', 'dev'] }] };
let starts = 0;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      starts += 1;
      const turnId = 'turn' + starts;
      mark({ kind: 'turn/start-request', turnId, text: msg.params?.input?.[0]?.text ?? '' });
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: turnId } } });
      if (starts === 1) {
        setTimeout(() => {
          send({ method: 'item/started', params: { threadId: 'fake-thread', turnId, item: QUESTION_ITEM } });
          send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId, item: QUESTION_ITEM } });
        }, 40);
        // The asking turn ends with the question still unanswered — it must NOT settle.
        setTimeout(() => {
          send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: turnId, status: 'completed' } } });
          send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'idle' } } });
        }, 90);
      }
    } else if (msg.method === 'turn/steer') {
      mark({ kind: 'turn/steer-request', text: msg.params?.input?.[0]?.text ?? '' });
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'ask' });
      await waitFor(() => messages.some((m) => m.type === 'question-request'), 5000);
      // Turn-end evidence (completion + idle) arrived, yet the async card must still be pending.
      await waitFor(() => messages.some((m) => m.type === 'status' && m.status === 'idle'), 5000);
      await sleep(150);
      const pendingAfterIdle: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const card = pendingAfterIdle.find((m: any) => m.type === 'question-request');
      const resolvedEarly = messages.some((m) => m.type === 'question-resolved');
      // Late answer: idle, so it must become a NEW turn carrying the measured serialization.
      await conn.answerQuestion!('codex:aq:call_late', [['dev']]);
      await waitFor(() => messages.some((m) => m.type === 'question-resolved' && m.requestId === 'codex:aq:call_late'), 5000);
      const marks = readMarkers(marker);
      const starts = marks.filter((m) => m.kind === 'turn/start-request');
      const steers = marks.filter((m) => m.kind === 'turn/steer-request');
      return [
        !resolvedEarly &&
          card?.blocking === false &&
          starts.length === 2 &&
          starts[1].text === '> Pick a branch?\n\ndev' &&
          steers.length === 0,
        `resolvedEarly=${resolvedEarly} pendingAfterIdle=${pendingAfterIdle.length} starts=${JSON.stringify(starts)} steers=${JSON.stringify(steers)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('async question skip is a local-only dismiss and a terminal answer resolves the card', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const Q1 = { type: 'agentMessage', id: 'call_skip', text: 'First?', phase: 'final_answer', delivery: 'async', questions: [{ title: 'First?', options: ['a', 'b'] }] };
const Q2 = { type: 'agentMessage', id: 'call_ext', text: 'Second?', phase: 'final_answer', delivery: 'async', questions: [{ title: 'Second?', options: ['x', 'y'] }] };
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      setTimeout(() => {
        send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId: 'turn1', item: Q1 } });
        send({ method: 'item/completed', params: { threadId: 'fake-thread', turnId: 'turn1', item: Q2 } });
        send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } } });
        setTimeout(() => send({ method: 'thread/status/changed', params: { threadId: 'fake-thread', status: { type: 'active', activeFlags: [] } } }), 20);
      }, 40);
      // An unrelated user message must NOT resolve anything; the exact native answer shape must.
      setTimeout(() => {
        send({ method: 'item/started', params: { threadId: 'fake-thread', turnId: 'turn1', item: { type: 'userMessage', id: 'u0', clientId: null, content: [{ type: 'text', text: 'an unrelated terminal message', text_elements: [] }] } } });
      }, 90);
      setTimeout(() => {
        send({ method: 'item/started', params: { threadId: 'fake-thread', turnId: 'turn1', item: { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: '> Second?\\n\\ny', text_elements: [] }] } } });
      }, 150);
    } else if (msg.method === 'turn/steer' || msg.method === 'turn/interrupt') {
      mark({ kind: msg.method });
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'ask' });
      await waitFor(() => messages.filter((m) => m.type === 'question-request' && !m.readOnly).length === 2, 5000);
      const skip = messages.find((m) => m.type === 'question-request' && m.requestId === 'codex:aq:call_skip');
      // Skip: resolves locally, sends nothing native.
      await conn.rejectQuestion!(skip.requestId);
      // The unrelated message resolved nothing; the exact native answer shape resolved Q2.
      await waitFor(() => messages.some((m) => m.type === 'question-resolved' && m.requestId === 'codex:aq:call_ext'), 5000);
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const nativeWrites = readMarkers(marker);
      return [
        messages.some((m) => m.type === 'question-resolved' && m.requestId === 'codex:aq:call_skip') &&
          messages.some((m) => m.type === 'question-request' && m.readOnly && m.requestId.startsWith('codex:waiting:question:')) &&
          pending.length === 0 &&
          nativeWrites.length === 0,
        `pending=${pending.length} nativeWrites=${JSON.stringify(nativeWrites)} resolved=${messages.filter((m) => m.type === 'question-resolved').map((m) => m.requestId).join(',')}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('requestUserInput RPC propagates isBlocking and still answers over the RPC channel', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      setTimeout(() => {
        send({ id: 61, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'tool-blocking', questions: [{ id: 'b1', header: 'H', question: 'Blocking?', options: [{ label: 'Yes', description: 'y' }] }], isBlocking: true, autoResolutionMs: null } });
        send({ id: 62, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'tool-nb', questions: [{ id: 'n1', header: 'H', question: 'Nonblocking?', options: [{ label: 'No', description: 'n' }] }], isBlocking: false, autoResolutionMs: null } });
      }, 40);
    } else if ((msg.id === 61 || msg.id === 62) && msg.result !== undefined) {
      mark({ kind: 'rpc-answer', rpcId: msg.id, result: msg.result });
    } else if (msg.method === 'turn/steer') {
      mark({ kind: 'turn/steer-request' });
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'ask' });
      await waitFor(() => messages.filter((m) => m.type === 'question-request').length === 2, 5000);
      const blocking = messages.find((m) => m.type === 'question-request' && m.questions?.[0]?.question === 'Blocking?');
      const nonblocking = messages.find((m) => m.type === 'question-request' && m.questions?.[0]?.question === 'Nonblocking?');
      await conn.answerQuestion!(blocking.requestId, [['Yes']]);
      await conn.answerQuestion!(nonblocking.requestId, [['No']]);
      await waitFor(() => readMarkers(marker).filter((m) => m.kind === 'rpc-answer').length === 2, 5000);
      const marks = readMarkers(marker);
      const rpcAnswers = marks.filter((m) => m.kind === 'rpc-answer');
      return [
        blocking && !('blocking' in blocking) &&
          nonblocking?.blocking === false &&
          rpcAnswers.length === 2 &&
          rpcAnswers.every((m) => m.result?.answers && Object.keys(m.result.answers).length === 1) &&
          !marks.some((m) => m.kind === 'turn/steer-request'),
        `blockingField=${JSON.stringify(blocking?.blocking)} nb=${JSON.stringify(nonblocking?.blocking)} rpc=${JSON.stringify(rpcAnswers)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('a question decision for an id with no open card is refused and nothing reaches Codex', async () => {
  return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      setTimeout(() => {
        send({ id: 71, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'tool-answered', questions: [{ id: 'a1', header: 'H', question: 'Answered?', options: [{ label: 'Yes', description: 'y' }] }] } });
        send({ id: 72, method: 'item/tool/requestUserInput', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'tool-skipped', questions: [{ id: 's1', header: 'H', question: 'Skipped?', options: [{ label: 'No', description: 'n' }] }] } });
      }, 40);
    } else if (msg.id !== undefined && msg.method === undefined) {
      // Any reply the app writes to a request Codex made: the only way a question decision reaches it.
      mark({ kind: 'reply', rpcId: msg.id, result: msg.result ?? null });
    } else if (msg.method === 'turn/steer') {
      mark({ kind: 'turn/steer' });
      send({ id: msg.id, result: {} });
    }
  }
}
`, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'ask' });
      await waitFor(() => messages.filter((m) => m.type === 'question-request').length === 2, 5000);
      const answered = messages.find((m) => m.type === 'question-request' && m.questions?.[0]?.question === 'Answered?');
      const skipped = messages.find((m) => m.type === 'question-request' && m.questions?.[0]?.question === 'Skipped?');
      const before = readMarkers(marker).length;
      // Ids this connection never issued, for an RPC question and an async one.
      const forged = await Promise.all([
        refusedAsNotPending(conn.answerQuestion!('codex:question:never-asked', [['Yes']])),
        refusedAsNotPending(conn.rejectQuestion!('codex:question:never-asked')),
        refusedAsNotPending(conn.answerQuestion!('codex:aq:call_never_asked', [['Yes']])),
        refusedAsNotPending(conn.rejectQuestion!('codex:aq:call_never_asked')),
      ]);
      const forgedWrites = readMarkers(marker).slice(before);
      // One answer and one dismissal reach Codex; repeating either is refused.
      await conn.answerQuestion!(answered.requestId, [['Yes']]);
      await conn.rejectQuestion!(skipped.requestId);
      await waitFor(() => readMarkers(marker).filter((m) => m.kind === 'reply').length === 2, 5000);
      const repeated = await Promise.all([
        refusedAsNotPending(conn.answerQuestion!(answered.requestId, [['Yes']])),
        refusedAsNotPending(conn.rejectQuestion!(answered.requestId)),
        refusedAsNotPending(conn.answerQuestion!(skipped.requestId, [['No']])),
        refusedAsNotPending(conn.rejectQuestion!(skipped.requestId)),
      ]);
      await new Promise((r) => setTimeout(r, 100));
      const replies = readMarkers(marker).filter((m) => m.kind === 'reply');
      const resolved = messages.filter((m) => m.type === 'question-resolved').map((m) => m.requestId);
      return [
        Boolean(answered && skipped) &&
          forged.every((outcome) => outcome === 'refused') &&
          forgedWrites.length === 0 &&
          repeated.every((outcome) => outcome === 'refused') &&
          replies.length === 2 &&
          replies.some((m) => m.rpcId === 71 && JSON.stringify(m.result) === JSON.stringify({ answers: { a1: { answers: ['Yes'] } } })) &&
          replies.some((m) => m.rpcId === 72 && JSON.stringify(m.result) === JSON.stringify({ answers: {} })) &&
          resolved.length === 2 && resolved.includes(answered.requestId) && resolved.includes(skipped.requestId),
        `forged=${forged.join(',')} forgedWrites=${JSON.stringify(forgedWrites)} repeated=${repeated.join(',')} replies=${JSON.stringify(replies)} resolved=${resolved.join(',')}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

// ── CR1: reason-tagged Drive attach arbitration (presence fail-closed) ──────────────────────────

/** Minimal resume-capable fake: initialize/loaded-list/settings/resume only.
 *  Resume rejects unless the adapter requests native full-history exclusion
 *  while retaining its one-turn summary page. This is the mutation control
 *  for the physical Computer Use stall: removing either bound fails every
 *  ordinary/large success control that uses this fake. */
const RESUME_ONLY_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') {
      const page = msg.params?.initialTurnsPage;
      if (msg.params?.excludeTurns !== true || page?.limit !== 1 || page?.sortDirection !== 'desc' || page?.itemsView !== 'summary') {
        send({ id: msg.id, error: { code: -32602, message: 'resume must exclude full native history and request one summary turn' } });
      } else {
        send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'fake-provider' } });
      }
    }
  }
}
`;

function fakeTuiScan(over: Record<string, unknown> = {}): any {
  return {
    attributed: new Set<string>(),
    unattributed: [],
    privateUnattributed: [],
    unknownUnattributed: [],
    privateThreadIds: new Set<string>(),
    unknownThreadIds: new Set<string>(),
    candidates: [],
    socketDiagAvailable: true,
    processScanAvailable: true,
    ...over,
  };
}

/**
 * A socket path this run owns.
 *
 * The name used to be a fixed `/tmp/cosyncing-fake-codex.sock`, which two
 * concurrent runs would have shared — the one thing keeping this suite out of
 * the parallel group. Nothing binds it; the tests only need a path that
 * belongs to nobody else.
 */
const FAKE_SOCK_DIR = mkdtempSync(join(tmpdir(), 'cosyncing-fake-codex-'));
const FAKE_SOCK = join(FAKE_SOCK_DIR, 'app-server.sock');
// Module-level, so it outlives every case that uses it and is removed once, on
// the way out. Leaving it behind would trade a fixed name for a slow leak.
process.on('exit', () => {
  rmSync(FAKE_SOCK_DIR, { recursive: true, force: true });
});

async function withFakeSock<T>(fn: () => Promise<T>): Promise<T> {
  const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
  process.env.COSYNCING_CODEX_APP_SERVER_SOCK = FAKE_SOCK;
  try {
    return await fn();
  } finally {
    if (oldSock == null) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
  }
}

await test('CR1 restore reason with proven-absent terminal presence starts the Resume owner', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (rollout) => {
    return await withFakeSock(async () => {
      const freshFlags: boolean[] = [];
      const adapter = new CodexAdapter({
        scanCodexTuiPresence: async (_sock, fresh) => {
          freshFlags.push(fresh === true);
          return fakeTuiScan();
        },
      });
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume', { reason: 'app-restore' });
      try {
        return [
          conn.info.attachMode === 'resume' &&
            conn.info.control?.drive.state === 'driving' &&
          conn.info.control?.drive.supported === true &&
            freshFlags.includes(true),
          `attach=${conn.info.attachMode} drive=${conn.info.control?.drive.state} fresh=${freshFlags.join(',')}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('CR1 restore reason fails closed on shared, private, and unknown terminal presence', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (rollout) => {
    return await withFakeSock(async () => {
      const id = Buffer.from(rollout, 'utf8').toString('base64url');
      const outcomes: string[] = [];
      const attempt = async (adapter: CodexAdapter, reason: 'app-restore' | 'lease-restore') => {
        try {
          const conn = await adapter.attach(id, 'resume', { reason });
          await conn.close().catch(() => {});
          outcomes.push('attached');
        } catch (err) {
          outcomes.push(isOwnershipConflictError(err) ? `conflict:${err.conflict}` : `error:${String(err)}`);
        }
      };
      await attempt(new CodexAdapter({
        scanCodexTuiPresence: async () => fakeTuiScan({ attributed: new Set(['fake-thread']) }),
      }), 'app-restore');
      await attempt(new CodexAdapter({
        scanCodexTuiPresence: async () => fakeTuiScan({ privateThreadIds: new Set(['fake-thread']) }),
      }), 'app-restore');
      await attempt(new CodexAdapter({
        scanCodexTuiPresence: async () => fakeTuiScan({ unknownThreadIds: new Set(['fake-thread']) }),
      }), 'lease-restore');
      // No /proc evidence at all is "cannot prove absence" → also fails closed.
      await attempt(new CodexAdapter({
        scanCodexTuiPresence: async () => fakeTuiScan({ processScanAvailable: false }),
      }), 'app-restore');
      return [
        outcomes[0] === 'conflict:terminal-shared' &&
          outcomes[1] === 'conflict:terminal-private' &&
          outcomes[2] === 'conflict:terminal-unknown' &&
          outcomes[3] === 'conflict:terminal-unknown',
        outcomes.join(' | '),
      ];
    });
  });
});

await test('CR1 a Windows restore reads only foreign codex.exe command lines, and refuses one naming the thread', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (rollout) => {
    return await withFakeSock(async () => {
      const id = Buffer.from(rollout, 'utf8').toString('base64url');
      const windowsScan = async () => fakeTuiScan({ processScanAvailable: false, socketDiagAvailable: false, source: 'unsupported' });
      const at = (minute: number) => `2026-10-15T10:${String(minute).padStart(2, '0')}:00.0000000Z`;
      const processes = (...codex: Array<[pid: number, parentPid: number]>) => ({
        processesOk: true, listenersOk: true, listeners: [],
        processes: [
          { pid: 10, parentPid: 4, start: at(0), name: 'explorer.exe', executable: 'C:\\Windows\\explorer.exe' },
          { pid: 700, parentPid: 10, start: at(1), name: 'bun.exe', executable: 'C:\\bun.exe' },
          ...codex.map(([pid, parentPid]) => ({ pid, parentPid, start: at(5), name: 'codex.exe', executable: 'C:\\codex.exe' })),
        ],
      });
      const reads: number[][] = [];
      const evidence = (table: any, lines?: Record<number, string>) => ({
        brokerPid: 700,
        snapshot: async () => table,
        commandLines: (pids: readonly number[]) => {
          reads.push([...pids]);
          return lines ? new Map(pids.map((pid) => [pid, lines[pid]] as const)) : undefined;
        },
      });
      const outcomes: string[] = [];
      const attempt = async (windowsTerminalEvidence: any, reason: 'app-restore' | 'takeover' = 'app-restore') => {
        try {
          const conn = await new CodexAdapter({ scanCodexTuiPresence: windowsScan, windowsTerminalEvidence }).attach(id, 'resume', { reason });
          outcomes.push(`${conn.info.control?.drive.state}:${conn.info.control?.terminalSync.presence}`);
          await conn.close().catch(() => {});
        } catch (err) {
          outcomes.push(isOwnershipConflictError(err) ? `conflict:${err.conflict}` : `error:${String(err)}`);
        }
      };
      // Only the broker's own Resume owner runs codex.exe: absent, nothing read.
      await attempt(evidence(processes([701, 700])));
      // A terminal outside the broker names the thread: private. The app-server beside it does not.
      await attempt(evidence(processes([701, 700], [30, 10], [31, 10]), { 30: 'codex.exe resume fake-thread', 31: 'codex.exe app-server' }));
      // Foreign codex.exe that do not name the thread: absent after one read.
      await attempt(evidence(processes([31, 10]), { 31: 'codex.exe app-server' }));
      // A host that will not say: unknown, refused.
      await attempt(evidence(null));
      await attempt(evidence(processes([30, 10])));
      // An explicit Take over never consults it.
      const before = reads.length;
      await attempt(evidence(processes([30, 10]), { 30: 'codex.exe resume fake-thread' }), 'takeover');
      const expected = [
        'driving:absent',
        'conflict:terminal-private',
        'driving:absent',
        'conflict:terminal-unknown',
        'conflict:terminal-unknown',
        'driving:unknown',
      ];
      const readsOk = JSON.stringify(reads) === JSON.stringify([[30, 31], [31], [30]]) && reads.length === before;
      return [
        JSON.stringify(outcomes) === JSON.stringify(expected) && readsOk,
        `${outcomes.join(' | ')} reads=${JSON.stringify(reads)}`,
      ];
    });
  });
});

await test('CR1 explicit takeover keeps the established policy despite private presence', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (rollout) => {
    return await withFakeSock(async () => {
      const adapter = new CodexAdapter({
        scanCodexTuiPresence: async () => fakeTuiScan({ privateThreadIds: new Set(['fake-thread']) }),
      });
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume', { reason: 'takeover' });
      try {
        return [
          conn.info.control?.drive.state === 'driving',
          `drive=${conn.info.control?.drive.state}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('PR2 explicit Drive joins a loaded daemon thread', async () => {
  return withFakeCodex(RESUME_ONLY_FAKE, async (rollout, dir) => {
    const daemon = new SharedAppDaemon(join(dir, 'loaded.sock'), {loadedThreadIds:['fake-thread']});
    await daemon.start();
    const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = join(dir, 'loaded.sock');
    try {
      const adapter = new CodexAdapter({scanCodexTuiPresence:async()=>fakeTuiScan({attributed:new Set(['fake-thread'])})});
      for (const opts of [undefined, {reason:'app-restore' as const}]) {
        const conn = await adapter.attach(Buffer.from(rollout).toString('base64url'),'resume',opts);
        assert.equal(conn.info.attachMode,'live');
        assert.equal(conn.info.control?.terminalSync.action,'join');
        await conn.close();
      }
      return [true,'loaded threads join without a competing-owner refusal'];
    } finally {
      process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
      await daemon.stop();
    }
  });
});

await test('C4 unresponsive daemon ownership stays unknown and never starts a private stdio owner', async () => {
  return withFakeCodex(`#!/usr/bin/env bun
const { appendFileSync } = require('node:fs');
appendFileSync('__MARKER__', JSON.stringify({ kind: 'stdio-spawned', pid: process.pid }) + '\\n');
setInterval(() => {}, 1000);
`, async (rollout, dir, marker) => withLoadedDaemon(dir, [], async () => {
    const diagnostics: CodexAttachDiagnostic[] = [];
    const adapter = new CodexAdapter({
      reportAttachDiagnostic: (event) => diagnostics.push(event),
      scanCodexTuiPresence: async () => fakeTuiScan(),
      // The daemon never answers `initialize`, so a short probe deadline only shortens the wait.
      daemonProbeTimeoutMs: 150,
    });
    const id = Buffer.from(rollout, 'utf8').toString('base64url');
    const conflicts: string[] = [];
    for (const reason of ['takeover', 'app-restore'] as const) {
      try {
        const conn = await adapter.attach(id, 'resume', { reason });
        await conn.close().catch(() => {});
        conflicts.push('attached');
      } catch (error) {
        conflicts.push(isOwnershipConflictError(error) ? error.conflict : String(error));
      }
    }
    const fallback = await adapter.attach(id);
    try {
      const probeOutcomes = diagnostics
        .filter((event) => event.event === 'daemon-loaded-probe')
        .map((event) => event.outcome);
      return [
        conflicts.every((outcome) => outcome === 'daemon-ownership-unknown') &&
          fallback.info.attachMode === 'observe' &&
          fallback.info.control?.drive.state === 'observing' &&
          !diagnostics.some((event) => event.event === 'transport-selected' && event.transport === 'stdio') &&
          readMarkers(marker).length === 0 &&
          probeOutcomes.every((outcome) => outcome === 'unknown'),
        `conflicts=${conflicts.join(',')} fallback=${fallback.info.attachMode}/${fallback.info.control?.drive.state} probes=${probeOutcomes.join(',')} stdio=${readMarkers(marker).length}`,
      ];
    } finally {
      await fallback.close().catch(() => {});
    }
  }, new Set(['initialize'])));
});

await test('C4 cached daemon absence cannot authorize Drive after the daemon becomes unresponsive', async () => {
  return withFakeCodex(`#!/usr/bin/env bun
const { appendFileSync } = require('node:fs');
appendFileSync('__MARKER__', JSON.stringify({ kind: 'stdio-spawned', pid: process.pid }) + '\\n');
setInterval(() => {}, 1000);
`, async (rollout, dir, marker) => {
    const ignoredMethods = new Set<string>();
    return withLoadedDaemon(dir, [], async () => {
      const diagnostics: CodexAttachDiagnostic[] = [];
      const adapterOptions: ConstructorParameters<typeof CodexAdapter>[0] = {
        reportAttachDiagnostic: (event) => diagnostics.push(event),
        scanCodexTuiPresence: async () => fakeTuiScan(),
      };
      const adapter = new CodexAdapter(adapterOptions);
      const id = Buffer.from(rollout, 'utf8').toString('base64url');
      // The first probe talks to a healthy daemon at the default deadline, so the absence is cached.
      const observe = await adapter.attach(id);
      await observe.close();
      ignoredMethods.add('initialize');
      // From here the daemon never answers, so a short probe deadline only shortens the wait.
      adapterOptions!.daemonProbeTimeoutMs = 150;

      let conflict = '';
      try {
        const conn = await adapter.attach(id, 'resume', { reason: 'takeover' });
        await conn.close().catch(() => {});
        conflict = 'attached';
      } catch (error) {
        conflict = isOwnershipConflictError(error) ? error.conflict : String(error);
      }
      const probeOutcomes = diagnostics
        .filter((event) => event.event === 'daemon-loaded-probe')
        .map((event) => event.outcome);
      return [
        conflict === 'daemon-ownership-unknown' &&
          probeOutcomes.at(-1) === 'unknown' &&
          !diagnostics.some((event) => event.event === 'transport-selected' && event.transport === 'stdio') &&
          readMarkers(marker).length === 0,
        `conflict=${conflict} probes=${probeOutcomes.join(',')} stdio=${readMarkers(marker).length}`,
      ];
    }, ignoredMethods);
  });
});

type TransactionalStartupFailure =
  'initialize-timeout' | 'resume-timeout' | 'resume-reject' | 'resume-internal-reject' |
  'resume-active-writer' | 'resume-provider-not-configured' | 'resume-provider-policy-conflict';

function transactionalStartupFake(failure: TransactionalStartupFailure): string {
  return `#!/usr/bin/env bun
const { appendFileSync } = require('node:fs');
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + '\\n');
const failure = '${failure}';
mark({ kind: 'stdio-spawned', pid: process.pid, failure });
process.on('SIGTERM', () => { mark({ kind: 'stdio-terminated', pid: process.pid, failure }); process.exit(0); });
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      if (failure !== 'initialize-timeout') send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/loaded/list') {
      send({ id: msg.id, result: { data: [], nextCursor: null } });
    } else if (msg.method === 'thread/resume') {
      if (failure === 'resume-reject') {
        send({ id: msg.id, error: { code: 'SESSION_NOT_RESUMABLE', message: 'native session is not resumable' } });
      } else if (failure === 'resume-active-writer') {
        send({ id: msg.id, error: { code: -32600, message: 'thread fake-thread already has an active writer' } });
      } else if (failure === 'resume-internal-reject') {
        send({ id: msg.id, error: { code: -32603, message: 'transient native internal error' } });
      } else if (failure === 'resume-provider-not-configured') {
        // Codex 0.172.0's refusal, verbatim, for a thread whose provider was removed from config.toml.
        send({ id: msg.id, error: { code: -32600, data: { type: 'modelProviderNotConfigured', modelProvider: 'second' }, message: 'This chat uses model provider “second”, which is no longer configured. Restore this provider’s configuration to continue.' } });
      } else if (failure === 'resume-provider-policy-conflict') {
        // The same, for a provider that requirements.toml no longer allows.
        send({ id: msg.id, error: { code: -32600, data: { type: 'modelProviderPolicyConflict', modelProvider: 'second', requiredModelProvider: 'fixture' }, message: 'This chat uses model provider “second”, but your organization requires “fixture”. Contact your administrator or start a new chat using the required provider.' } });
      } else if (failure !== 'resume-timeout') {
        send({ id: msg.id, result: { thread: { name: 'fake' } } });
      }
    }
  }
}
`;
}

async function exerciseTransactionalStartupFailure(
  failure: TransactionalStartupFailure,
): Promise<[boolean, string]> {
  return withFakeCodex(transactionalStartupFake(failure), async (rollout, _dir, marker) => withFakeSock(async () => {
    const diagnostics: CodexAttachDiagnostic[] = [];
    const adapter = new CodexAdapter({
      reportAttachDiagnostic: (event) => diagnostics.push(event),
      // Must exceed the fake child's INTERPRETER boot time, not just its reply
      // latency. At 80ms a loaded machine timed out at the initialize stage
      // before the child ran its first statement, which broke this family two
      // ways: the timeout cases lost their markers (SIGTERM landed before the
      // handler was installed, so the child died 143 instead of 0), and the
      // three REJECTION cases silently stopped testing their subject -- an
      // initialize timeout satisfies the looser assertions, so they reported
      // "codex initialize timed out" and still passed. The timeout cases still
      // time out here because the fake never answers them at all.
      resumeStartupTimeoutMs: 2_000,
      resumeProcessStopTimeoutMs: 500,
      scanCodexTuiPresence: async () => fakeTuiScan(),
    });
    const registry = new AgentRegistry();
    registry.register(adapter);
    const hub = new Hub(registry, 20);
    const id = Buffer.from(rollout, 'utf8').toString('base64url');
    let thrown: unknown;
    try {
      await hub.ensure('codex', id, 'resume', 'takeover');
    } catch (error) {
      thrown = error;
    }
    const ownersAfterFailure = (hub as any).conns.size as number;
    const pendingAfterFailure = (hub as any).pending.size as number;
    const markers = readMarkers(marker);
    const exitEvent = diagnostics.find(
      (event) => event.event === 'child-lifecycle' && event.outcome?.startsWith('exited:'),
    );
    const failedStage = diagnostics.find(
      (event) => event.event === 'rpc-stage' && event.outcome !== 'started' && event.outcome !== 'succeeded',
    );
    const fallback = await hub.ensure('codex', id);
    const joinCommand = fallback.conn.info.control?.terminalSync.command ?? '';
    const fallbackUsable = fallback.conn.info.attachMode === 'observe' &&
      fallback.conn.info.control?.drive.state === 'observing' &&
      !fallback.conn.info.control?.terminalSync.syncAvailable &&
      joinCommand === '' &&
      !!fallback.conn.info.control?.terminalSync.reason;
    await hub.dispose();
    // Every case must fail at the stage it names. Without this the family is
    // vacuous under load: a slow child times out at INITIALIZE, and the looser
    // assertions below accept that, so `resume-timeout` and
    // `resume-internal-reject` would report a passing test of a stage they
    // never reached.
    const expectedMessage: Record<TransactionalStartupFailure, string> = {
      'initialize-timeout': 'codex initialize timed out',
      'resume-timeout': 'codex thread/resume timed out',
      'resume-reject': 'native session is not resumable',
      'resume-internal-reject': 'transient native internal error',
      'resume-active-writer': 'active writer',
      'resume-provider-not-configured': 'model provider “second”, which is no longer configured',
      'resume-provider-policy-conflict': 'model provider “second”, but your organization requires “fixture”',
    };
    const stageOk = thrown instanceof Error &&
      thrown.message.includes(expectedMessage[failure]);
    const unresumable = failure === 'resume-reject' || failure === 'resume-provider-not-configured'
      || failure === 'resume-provider-policy-conflict';
    const rejectedTypeOk = unresumable
      ? isNativeSessionUnresumableError(thrown)
      : failure === 'resume-active-writer'
        ? isOwnershipConflictError(thrown) && thrown.conflict === 'native-active-writer'
        : !isNativeSessionUnresumableError(thrown) && thrown instanceof Error;
    const refusalCodeOk = failure === 'resume-internal-reject'
      ? driveAttachRefusalCode(thrown) === 'DRIVE_RESTORE_FAILED'
      : failure === 'resume-active-writer'
        ? driveAttachRefusalCode(thrown) === 'DRIVE_OWNERSHIP_CONFLICT'
        : unresumable
          ? driveAttachRefusalCode(thrown) === 'DRIVE_NATIVE_SESSION_UNRESUMABLE'
          : true;
    return [
      rejectedTypeOk &&
        refusalCodeOk &&
        stageOk &&
        ownersAfterFailure === 0 &&
        pendingAfterFailure === 0 &&
        markers.some((event) => event.kind === 'stdio-spawned') &&
        markers.some((event) => event.kind === 'stdio-terminated') &&
        exitEvent?.pendingRpcCount === 0 &&
        failedStage?.message != null &&
        fallbackUsable,
      `failure=${failure} stageOk=${stageOk} error=${thrown instanceof Error ? thrown.name + ':' + thrown.message : String(thrown)} owners=${ownersAfterFailure} pending=${pendingAfterFailure} markers=${JSON.stringify(markers)} exit=${JSON.stringify(exitEvent)} fallback=${fallback.conn.info.attachMode}/${fallback.conn.info.control?.drive.state} join=${joinCommand}`,
    ];
  }));
}

await test('C4 initialize timeout transactionally retires the partial owner', async () =>
  exerciseTransactionalStartupFailure('initialize-timeout'));

await test('C4 thread/resume timeout transactionally retires the partial owner', async () =>
  exerciseTransactionalStartupFailure('resume-timeout'));

await test('C4 native thread/resume rejection is typed and transactionally retired', async () =>
  exerciseTransactionalStartupFailure('resume-reject'));

await test('C4 transient thread/resume rejection stays a generic restore failure', async () =>
  exerciseTransactionalStartupFailure('resume-internal-reject'));

await test('C5 native active-writer rejection is an ownership conflict and retires the partial owner', async () =>
  exerciseTransactionalStartupFailure('resume-active-writer'));

await test('a thread whose model provider is no longer configured is refused as unresumable, with the native reason', async () =>
  exerciseTransactionalStartupFailure('resume-provider-not-configured'));

await test('a thread whose model provider a managed policy forbids is refused as unresumable, with the native reason', async () =>
  exerciseTransactionalStartupFailure('resume-provider-policy-conflict'));

await test('C4 ordinary Codex Desktop metadata remains resumable', async () => {
  return withFakeCodex(RESUME_ONLY_FAKE, async (rollout, dir) => withFakeSock(async () => {
    writeFileSync(
      rollout,
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'fake-thread',
          cwd: dir,
          originator: 'Codex Desktop',
          source: 'vscode',
          title: 'Chrome plugin session',
        },
      }) + String.fromCharCode(10),
    );
    appendFileSync(rollout, JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'desktop transcript control' }] },
    }) + String.fromCharCode(10));
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    try {
      return [
        conn.info.attachMode === 'resume' && conn.info.control?.drive.state === 'driving',
        `attach=${conn.info.attachMode} drive=${conn.info.control?.drive.state} origin=${conn.info.origin ?? 'none'}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  }));
});

await test('C4/C5 large resumable rollout excludes native full history and is not refused by size', async () => {
  return withFakeCodex(RESUME_ONLY_FAKE, async (rollout) => withFakeSock(async () => {
    truncateSync(rollout, 80 * 1024 * 1024);
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    try {
      return [
        conn.info.attachMode === 'resume' && conn.info.control?.drive.state === 'driving',
        `attach=${conn.info.attachMode} drive=${conn.info.control?.drive.state}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  }));
});

// ── CR4: agent-owned threads offer no Terminal Sync; NORMAL parents are untouched ────────────────
// Both halves run against ONE fake app-server daemon that reports BOTH threads loaded. Being loaded
// is precisely the state that makes a mode-less attach the mutable daemon-proxy owner, so the parent
// case is the live control for the child case: if a future widening of `codexAgentOwned` caught
// parents, the parent test below would fail rather than silently disabling Drive for everyone.

/** Minimal `codex app-server` daemon: WebSocket over a Unix socket, initialize/loaded-list/resume. */
class FakeDaemonClient {
  private buffer = Buffer.alloc(0);
  private handshake = Buffer.alloc(0);
  private ready = false;

  constructor(
    private readonly socket: Socket,
    private readonly onMessage: (msg: any) => void,
    onClose: () => void,
  ) {
    socket.on('data', (chunk) => this.consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('close', onClose);
    socket.on('error', onClose);
  }

  send(obj: unknown): void {
    if (this.socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const len = payload.length;
    const header = len < 126
      ? Buffer.from([0x81, len])
      : Buffer.concat([Buffer.from([0x81, 126]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(len); return b; })()]);
    this.socket.write(Buffer.concat([header, payload]));
  }

  close(): void {
    this.socket.destroy();
  }

  private consume(chunk: Buffer): void {
    if (!this.ready) {
      this.handshake = Buffer.concat([this.handshake, chunk]);
      const idx = this.handshake.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const header = this.handshake.subarray(0, idx).toString('utf8');
      const key = /^Sec-WebSocket-Key:\s*(.+)$/im.exec(header)?.[1]?.trim();
      if (!key) {
        this.socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      this.socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
      this.ready = true;
      const rest = this.handshake.subarray(idx + 4);
      if (rest.length) this.consume(rest);
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const opcode = this.buffer[0]! & 0x0f;
      const masked = Boolean(this.buffer[1]! & 0x80);
      let len = this.buffer[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buffer.length < off + 2) return;
        len = this.buffer.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buffer.length < off + 8) return;
        len = Number(this.buffer.readBigUInt64BE(off));
        off += 8;
      }
      const mask = masked ? this.buffer.subarray(off, off + 4) : undefined;
      if (masked) off += 4;
      if (this.buffer.length < off + len) return;
      const raw = Buffer.from(this.buffer.subarray(off, off + len));
      if (mask) for (let i = 0; i < raw.length; i++) raw[i] = raw[i]! ^ mask[i % 4]!;
      this.buffer = this.buffer.subarray(off + len);
      if (opcode === 0x8) {
        this.socket.destroy();
        return;
      }
      if (opcode !== 0x1) continue;
      try {
        this.onMessage(JSON.parse(raw.toString('utf8')));
      } catch {
        /* skip malformed */
      }
    }
  }
}

class FakeCodexDaemon {
  private server: Server | undefined;
  private clients = new Set<FakeDaemonClient>();

  constructor(
    private readonly socketPath: string,
    private readonly loadedThreadIds: string[],
    private readonly ignoredMethods = new Set<string>(),
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((socket) => {
        const client: FakeDaemonClient = new FakeDaemonClient(socket, (msg) => this.handle(client, msg), () => this.clients.delete(client));
        this.clients.add(client);
      });
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => resolve());
    });
  }

  stop(): Promise<void> {
    for (const client of this.clients) client.close();
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  private handle(client: FakeDaemonClient, msg: any): void {
    if (!msg?.method) return;
    if (this.ignoredMethods.has(String(msg.method))) return;
    switch (msg.method) {
      case 'initialize':
        client.send({ id: msg.id, result: { userAgent: 'codex-fake/0.0.0' } });
        return;
      case 'thread/loaded/list':
        client.send({ id: msg.id, result: { data: this.loadedThreadIds, nextCursor: null } });
        return;
      case 'thread/resume':
        client.send({ id: msg.id, result: { thread: { id: String(msg.params?.threadId ?? ''), name: 'fake daemon thread' }, model: 'fake-model', modelProvider: 'fake-provider' } });
        return;
      default:
        if (msg.id != null) client.send({ id: msg.id, result: {} });
        return;
    }
  }
}

/** Runs `fn` with a live fake daemon socket + sync-server mode on, then restores the environment. */
async function withLoadedDaemon<T>(
  dir: string,
  loaded: string[],
  fn: () => Promise<T>,
  ignoredMethods = new Set<string>(),
): Promise<T> {
  const sock = join(dir, 'app-server-control.sock');
  const daemon = new FakeCodexDaemon(sock, loaded, ignoredMethods);
  await daemon.start();
  const oldSock = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
  const oldSync = process.env.COSYNCING_CODEX_SYNC_SERVER;
  process.env.COSYNCING_CODEX_APP_SERVER_SOCK = sock;
  process.env.COSYNCING_CODEX_SYNC_SERVER = '1';
  try {
    return await fn();
  } finally {
    if (oldSock == null) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = oldSock;
    if (oldSync == null) delete process.env.COSYNCING_CODEX_SYNC_SERVER;
    else process.env.COSYNCING_CODEX_SYNC_SERVER = oldSync;
    await daemon.stop();
  }
}

await test('PR2 app daemon hosting, fallback and restart lifecycle', async () => {
  await testCodexAppDaemon();
  return [true, 'shared hosting and interruption lifecycle verified through the Hub'];
});

const CR4_CHILD_THREAD = '00000000-0000-4000-8000-0000000000c4';

/** Writes a subagent (agent-owned) child rollout next to the harness's normal one. */
function writeChildRollout(dir: string): string {
  const path = join(dir, `rollout-2026-07-25T00-00-00-${CR4_CHILD_THREAD}.jsonl`);
  writeFileSync(
    path,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: CR4_CHILD_THREAD, cwd: dir, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'fake-thread', depth: 1 } } } },
    }) + String.fromCharCode(10),
  );
  return path;
}

await test('CR4 a mode-less attach on a daemon-loaded NORMAL thread still comes back live and driving', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (rollout, dir) => {
    return await withLoadedDaemon(dir, ['fake-thread'], async () => {
      const adapter = new CodexAdapter({
        queryLoadedThreadIds: async () => new Set(['fake-thread']),
        scanCodexTuiPresence: async () => fakeTuiScan(),
      });
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'));
      try {
        const sync = conn.info.control?.terminalSync;
        return [
          conn.info.attachMode === 'live' &&
            conn.info.control?.drive.supported === true &&
            conn.info.control?.drive.state === 'driving' &&
            sync?.supported === true &&
            sync.action === 'join' &&
            sync.syncAvailable === true,
          `attachMode=${conn.info.attachMode} drive=${JSON.stringify(conn.info.control?.drive)} sync=${JSON.stringify(sync)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('CR4 an agent-owned thread loaded in the SAME daemon offers neither Drive nor Terminal Sync', async () => {
  return await withFakeCodex(RESUME_ONLY_FAKE, async (_rollout, dir) => {
    const childPath = writeChildRollout(dir);
    return await withLoadedDaemon(dir, ['fake-thread', CR4_CHILD_THREAD], async () => {
      const adapter = new CodexAdapter({
        queryLoadedThreadIds: async () => new Set(['fake-thread', CR4_CHILD_THREAD]),
        scanCodexTuiPresence: async () => fakeTuiScan(),
      });
      const conn = await adapter.attach(Buffer.from(childPath, 'utf8').toString('base64url'));
      try {
        const sync = conn.info.control?.terminalSync;
        return [
          conn.info.attachMode === 'observe' &&
            conn.info.control?.drive.supported === false &&
            sync?.supported === false &&
            sync.syncAvailable === false &&
            sync.active === false &&
            sync.action === undefined &&
            sync.command === undefined &&
            sync.label === undefined &&
            /owned by the agent that spawned it/.test(sync.reason ?? '') &&
            conn.info.terminalSyncHint === undefined,
          `attachMode=${conn.info.attachMode} drive=${JSON.stringify(conn.info.control?.drive)} sync=${JSON.stringify(sync)} hint=${JSON.stringify(conn.info.terminalSyncHint)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Codex non-default profile sessions (`codex -p vllm-hpc`) + approval advertisement.
//
// A profile is an OVERLAY FILE: `-p vllm-hpc` layers `$CODEX_HOME/vllm-hpc.config.toml` over the
// base config. A `[model_providers.*]` table defined only there does not exist for a broker-spawned
// app-server, so native `thread/resume` refuses the session and the row is permanently Observe.
// These cases fix the fake app-server to that native behaviour and assert the adapter sends the
// per-thread `config` override exactly when the provider is profile-only — never for a base-config
// provider, never when nobody defines it.
//
// The fixture home is a real temp `$CODEX_HOME`, read by the resolver per call, so nothing here
// depends on the developer's own `~/.codex`.
// ---------------------------------------------------------------------------

/** Distinctive on purpose: every hygiene assertion below is "this string appears nowhere else". */
const FIXTURE_PROFILE_TOKEN = 'Bearer fixture-only-secret-9c1f4d';

const PROFILE_PROVIDER_TOML = [
  'model = "qwen3.8-27B-FP8"',
  'model_provider = "vllm-hpc"',
  'model_reasoning_effort = "xhigh"',
  'model_catalog_json = "vllm-hpc-models.json"',
  '',
  '[model_providers.vllm-hpc]',
  'name = "vLLM HPC"',
  'base_url = "http://hpc.invalid:8000/v1"',
  'wire_api = "responses"',
  '',
  '[model_providers.vllm-hpc.http_headers]',
  `Authorization = "${FIXTURE_PROFILE_TOKEN}"`,
  '',
].join('\n');

const PROFILE_CATALOG_JSON = JSON.stringify({
  models: [
    {
      id: 'qwen3.8-27B-FP8',
      display_name: 'Qwen 3.8 27B FP8',
      supported_reasoning_levels: ['high', 'xhigh'],
      default_reasoning_level: 'xhigh',
    },
  ],
});

const BASE_CONFIG_TOML = [
  'model = "gpt-5.6-sol"',
  '',
  '[model_providers.volcengine-coding-plan]',
  'name = "Volcengine"',
  'base_url = "https://ark.invalid/api/v3"',
  'wire_api = "chat"',
  '',
].join('\n');

async function withCodexHome<T>(files: Record<string, string>, fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'cosyncing-codex-home-'));
  for (const [name, body] of Object.entries(files)) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (previous == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

await test('custom Codex catalogs keep official models and attribute inherited profile defaults exactly', async () => {
  const mergedCatalog = JSON.stringify({
    models: [
      { id: 'qwen3.8-27B-FP8', display_name: 'Qwen 3.8 27B FP8' },
      { id: 'glm-5.3', display_name: 'GLM 5.3' },
    ],
  });
  const officialCache = JSON.stringify({
    models: [
      {
        slug: 'gpt-5.6-sol',
        display_name: 'GPT-5.6 Sol',
        supported_reasoning_levels: ['medium', 'high'],
        default_reasoning_level: 'medium',
      },
    ],
  });
  return await withCodexHome(
    {
      'config.toml': [
        'model = "gpt-5.6-sol"',
        'model_catalog_json = "merged.json"',
        '',
      ].join('\n'),
      'vllm-hpc.config.toml': [
        'model = "qwen3.8-27B-FP8"',
        'model_provider = "vllm-hpc"',
        '',
      ].join('\n'),
      'volcengine.config.toml': [
        'model = "glm-5.3"',
        'model_provider = "volcengine-coding-plan"',
        '',
      ].join('\n'),
      // Route-A homes retain these deterministic profile catalogs even after the overlay pointer is
      // removed in favor of one merged base catalog. The resolver must use them before the merge.
      'model-catalogs/vllm-hpc.json': JSON.stringify({
        models: [{ id: 'qwen3.8-27B-FP8', display_name: 'Qwen 3.8 27B FP8' }],
      }),
      'model-catalogs/volcengine.json': JSON.stringify({
        models: [
          { id: 'glm-5.3', display_name: 'GLM 5.3' },
          { id: 'deepseek-v3.2', display_name: 'DeepSeek V3.2' },
          { id: 'kimi-k2.5', display_name: 'Kimi K2.5' },
        ],
      }),
      'merged.json': mergedCatalog,
      'models_cache.json': officialCache,
    },
    async () => {
      return await withFakeCodex(`#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'openai', model_catalog_json: 'merged.json' } } });
    else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [
      { id: 'qwen3.8-27B-FP8', displayName: 'Qwen incorrectly stamped by native list' },
      { id: 'glm-5.3', displayName: 'GLM incorrectly stamped by native list' }
    ] } });
  }
}
`, async () => {
        const sources = codexModelCatalogSources();
        const models = await new CodexAdapter().listModels();
        const byKey = new Map(
          models.map((model) => [
            `${model.providerID}/${model.modelID}/${model.variant ?? ''}`,
            model,
          ]),
        );
        return [
          sources.length === 3 &&
            models.length === 5 &&
            byKey.has('openai/gpt-5.6-sol/') &&
            byKey.has('vllm-hpc/qwen3.8-27B-FP8/vllm-hpc') &&
            byKey.has('volcengine-coding-plan/glm-5.3/volcengine') &&
            byKey.has('volcengine-coding-plan/deepseek-v3.2/volcengine') &&
            byKey.has('volcengine-coding-plan/kimi-k2.5/volcengine') &&
            byKey.get('openai/gpt-5.6-sol/')?.providerLabel === 'Default' &&
            byKey.get('volcengine-coding-plan/glm-5.3/volcengine')?.providerLabel === 'volcengine' &&
            !byKey.has('openai/qwen3.8-27B-FP8/'),
          `sources=${JSON.stringify(sources.map((source) => ({ profile: source.profile, providerID: source.providerID, count: source.models.length })))} models=${JSON.stringify(models)}`,
        ];
      });
    },
  );
});

// Sanitized gpt-6-astra entry in the exact shape of the installed 0.154.0 catalog
// ($CODEX_HOME/models_cache.json, fetched 2026-09-14): six-effort ladder, medium default. Stamped as
// just fetched, so the picker reads it rather than asking the fake to refresh it.
const ASTRA_CATALOG_CACHE = JSON.stringify({
  fetched_at: new Date().toISOString(),
  models: [
    {
      slug: 'gpt-6-astra',
      display_name: 'GPT-6-Astra',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      default_reasoning_level: 'medium',
    },
    {
      slug: 'gpt-5.6-sol',
      display_name: 'GPT-5.6 Sol',
      supported_reasoning_levels: ['low', 'medium', 'high'],
      default_reasoning_level: 'low',
    },
  ],
});

const ASTRA_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'astra session' }, model: 'gpt-5.6-sol', modelProvider: 'openai' } });
    } else if (msg.method === 'turn/start') {
      mark({ kind: 'turn/start', params: msg.params });
      send({ id: msg.id, result: { turn: { id: 'turn-astra' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn-astra' } } });
    } else if (msg.id != null && msg.method) send({ id: msg.id, result: {} });
  }
}
`;

await test('gpt-6-astra catalog entry survives selection and resume with its exact effort ladder', async () => {
  return await withCodexHome(
    { 'config.toml': 'model = "gpt-6-astra"\n', 'models_cache.json': ASTRA_CATALOG_CACHE },
    async () => {
      return await withFakeCodex(ASTRA_RESUME_FAKE, async (rollout, dir, marker) => {
        // Creation-time catalog: the picker must surface Astra with its native effort ladder.
        const models = await new CodexAdapter().listModels();
        const astra = models.find((m) => m.modelID === 'gpt-6-astra');
        const efforts = astra?.reasoningEfforts?.map((e) => e.effort);
        // Resume with a stored exact Astra selection: it must reach native settings unchanged.
        writeFileSync(rollout, JSON.stringify({
          type: 'session_meta',
          payload: { id: 'fake-thread', cwd: dir, model_provider: 'openai', originator: 'cosyncing' },
        }) + '\n');
        const adapter = new CodexAdapter({
          resolveStoredCurrentModel: (info) => info.nativeId === 'fake-thread'
            ? { providerID: 'openai', modelID: 'gpt-6-astra', reasoningEffort: 'ultra' }
            : undefined,
        });
        const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
        try {
          // In-session selection: an exact Astra pick rides the prompt unchanged.
          await conn.sendPrompt({ text: 'hi', model: { providerID: 'openai', modelID: 'gpt-6-astra', reasoningEffort: 'xhigh' } });
          await waitFor(() => readMarkers(marker).some((r) => r.kind === 'turn/start'), 5000);
          const records = readMarkers(marker);
          const update = records.find((r) => r.kind === 'thread/settings/update');
          const start = records.find((r) => r.kind === 'turn/start');
          return [
            astra?.providerID === 'openai' &&
              astra?.label === 'GPT-6-Astra' &&
              JSON.stringify(efforts) === JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) &&
              astra?.defaultReasoningEffort === 'medium' &&
              update?.params?.model === 'gpt-6-astra' &&
              update?.params?.effort === 'ultra' &&
              start?.params?.model === 'gpt-6-astra' &&
              start?.params?.effort === 'xhigh' &&
              conn.info.currentModel?.modelID === 'gpt-6-astra',
            `astra=${JSON.stringify(astra)} update=${JSON.stringify(update)} start=${JSON.stringify(start)} current=${JSON.stringify(conn.info.currentModel)}`,
          ];
        } finally {
          await conn.close().catch(() => {});
        }
      });
    },
  );
});

const catalogEntry = (slug: string) => ({
  slug,
  display_name: slug,
  supported_reasoning_levels: ['medium'],
  default_reasoning_level: 'medium',
});

/** `$CODEX_HOME/models_cache.json` as Codex writes it, `ageMs` after its last refresh. */
function officialModelCache(ageMs: number, slugs: string[], clientVersion = '0.0.0'): string {
  return JSON.stringify({
    fetched_at: new Date(Date.now() - ageMs).toISOString(),
    client_version: clientVersion,
    models: slugs.map(catalogEntry),
  });
}

// An app-server whose model/list does what Codex's does on a stale cache: fetch, then rewrite the
// cache on disk. `refuse-model-list` in the fixture dir turns it into a host that cannot refresh.
const CATALOG_REFRESH_FAKE = `#!/usr/bin/env bun
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const enc = new TextDecoder();
let buf = '';
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const entry = (slug) => ({ slug, display_name: slug, supported_reasoning_levels: ['medium'], default_reasoning_level: 'medium' });
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      mark({ kind: 'initialize' });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'openai' } } });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'catalog session' }, model: 'gpt-old', modelProvider: 'openai' } });
    } else if (msg.method === 'model/list') {
      mark({ kind: 'model/list', params: msg.params });
      if (existsSync(join('__DIR__', 'refuse-model-list'))) {
        send({ id: msg.id, error: { code: -32603, message: 'model catalog unavailable' } });
        continue;
      }
      writeFileSync(join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({
        fetched_at: new Date().toISOString(),
        client_version: '0.0.0',
        models: [entry('gpt-new'), entry('gpt-old')],
      }));
      send({ id: msg.id, result: { data: [
        { id: 'gpt-new', model: 'gpt-new', displayName: 'gpt-new' },
        { id: 'gpt-old', model: 'gpt-old', displayName: 'gpt-old' },
      ] } });
    } else if (msg.id != null && msg.method) send({ id: msg.id, result: {} });
  }
}
`;

const modelIDs = (models: Array<{ providerID: string; modelID: string }>): string =>
  [...new Set(models.map((model) => `${model.providerID}/${model.modelID}`))].sort().join(',');

await test('a stale official model snapshot is refreshed through Codex once, then served from disk', async () => {
  const stale = () => officialModelCache(2 * 60 * 60 * 1000, ['gpt-old']);
  return await withCodexHome({ 'config.toml': 'model = "gpt-old"\n', 'models_cache.json': stale() }, async (home) => {
    return await withFakeCodex(CATALOG_REFRESH_FAKE, async (rollout, dir, marker) => {
      const listCalls = () => readMarkers(marker).filter((record) => record.kind === 'model/list');

      // Sheet open on a stale snapshot: one native model/list, and Codex rewrites the cache. Create's
      // revalidation then reads the refreshed file instead of starting a second app-server.
      const adapter = new CodexAdapter();
      const opened = await adapter.listModels();
      const revalidated = await adapter.listModels();
      const callsAfterCreate = listCalls().length;

      // A host where Codex cannot refresh: the snapshot serves, and the next open inside the retry
      // window does not start Codex again.
      writeFileSync(join(home, 'models_cache.json'), stale());
      writeFileSync(join(dir, 'refuse-model-list'), '');
      const offline = new CodexAdapter();
      const refused = await offline.listModels();
      const reopened = await offline.listModels();
      const callsAfterRefusal = listCalls().length;
      rmSync(join(dir, 'refuse-model-list'));

      // An attached OpenAI session asks its own app-server, unscoped, so Codex rewrites the shared
      // snapshot rather than answering from a cacheless provider-scoped list.
      writeFileSync(join(home, 'models_cache.json'), stale());
      writeFileSync(rollout, JSON.stringify({
        type: 'session_meta',
        payload: { id: 'fake-thread', cwd: dir, model_provider: 'openai', originator: 'cosyncing' },
      }) + '\n');
      const conn = await new CodexAdapter({
        resolveStoredCurrentModel: (info) => info.nativeId === 'fake-thread'
          ? { providerID: 'openai', modelID: 'gpt-old' }
          : undefined,
      }).attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const callsBeforeLive = listCalls().length;
        const live = await conn.listModels!();
        const liveCalls = listCalls().slice(callsBeforeLive);
        const freshAfterLive = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8')).models.length === 2;
        return [
          modelIDs(opened) === 'openai/gpt-new,openai/gpt-old' &&
            modelIDs(revalidated) === modelIDs(opened) &&
            callsAfterCreate === 1 &&
            modelIDs(refused) === 'openai/gpt-old' &&
            modelIDs(reopened) === 'openai/gpt-old' &&
            callsAfterRefusal === 2 &&
            conn.info.currentModel?.providerID === 'openai' &&
            liveCalls.length === 1 &&
            liveCalls[0]?.params?.modelProvider === undefined &&
            modelIDs(live) === 'openai/gpt-new,openai/gpt-old' &&
            freshAfterLive,
          `opened=${modelIDs(opened)} revalidated=${modelIDs(revalidated)} callsAfterCreate=${callsAfterCreate} ` +
            `refused=${modelIDs(refused)} reopened=${modelIDs(reopened)} callsAfterRefusal=${callsAfterRefusal} ` +
            `current=${JSON.stringify(conn.info.currentModel)} live=${modelIDs(live)} liveCalls=${JSON.stringify(liveCalls)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('a merged base catalog lists its native models as Default and never starts Codex for freshness', async () => {
  return await withCodexHome(
    {
      'config.toml': 'model = "gpt-old"\nmodel_catalog_json = "merged.json"\n',
      'vllm-hpc.config.toml': 'model = "qwen-fixture"\nmodel_provider = "vllm-hpc"\n',
      'model-catalogs/vllm-hpc.json': JSON.stringify({ models: [catalogEntry('qwen-fixture')] }),
      // The documented merge: native entries copied unchanged (gpt-new came with a later release than
      // the cache), profile entries stamped with their own slug as reviewer, including one whose
      // profile no longer exists.
      'merged.json': JSON.stringify({
        models: [
          catalogEntry('gpt-new'),
          catalogEntry('gpt-old'),
          { ...catalogEntry('qwen-fixture'), auto_review_model_override: 'qwen-fixture' },
          { ...catalogEntry('longcat-fixture'), auto_review_model_override: 'longcat-fixture' },
        ],
      }),
      // Codex stops refreshing its own cache once a base catalog is set: this one stays frozen.
      'models_cache.json': officialModelCache(60 * 24 * 60 * 60 * 1000, ['gpt-old'], '0.162.1'),
    },
    async () => {
      return await withFakeCodex(CATALOG_REFRESH_FAKE, async (_rollout, _dir, marker) => {
        const models = await new CodexAdapter().listModels();
        const keys = [...new Set(models.map((model) => `${model.providerID}/${model.modelID}/${model.variant ?? ''}`))].sort();
        const spawned = readMarkers(marker).filter((record) => record.kind === 'initialize').length;
        return [
          spawned === 0 &&
            JSON.stringify(keys) === JSON.stringify(['openai/gpt-new/', 'openai/gpt-old/', 'vllm-hpc/qwen-fixture/vllm-hpc']),
          `spawned=${spawned} keys=${JSON.stringify(keys)}`,
        ];
      });
    },
  );
});

function profileRollout(dir: string, provider: string | undefined, model: string): string[] {
  return [
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'fake-thread',
        cwd: dir,
        originator: 'codex-tui',
        ...(provider ? { model_provider: provider } : {}),
      },
    }),
    // turn_context carries the model and the mode but NEVER the provider — that is the whole point
    // of reading session_meta for it.
    JSON.stringify({
      type: 'turn_context',
      payload: {
        turn_id: 't0',
        approval_policy: 'on-request',
        approvals_reviewer: 'auto_review',
        sandbox_policy: { type: 'workspace-write', network_access: false },
        model,
        effort: 'xhigh',
      },
    }),
    '',
  ];
}

await test('provider resolver: base config wins over a profile that redefines the same provider', async () => {
  return await withCodexHome(
    {
      'config.toml': BASE_CONFIG_TOML,
      'shadow.config.toml': ['[model_providers.volcengine-coding-plan]', 'base_url = "http://shadow.invalid/v1"', ''].join('\n'),
    },
    async () => {
      const resolved = resolveCodexModelProvider('volcengine-coding-plan');
      const override = codexProviderConfigOverride('volcengine-coding-plan');
      return [
        resolved?.source === 'base' &&
          resolved.file === 'config.toml' &&
          String(resolved.definition.base_url) === 'https://ark.invalid/api/v3' &&
          // Already resolvable by the app-server: sending an override would be a no-op that also put
          // a credential on a wire that does not need one.
          override === undefined,
        `resolved=${JSON.stringify(resolved)} override=${JSON.stringify(override)}`,
      ];
    },
  );
});

await test('provider resolver: a profile-only provider resolves to its exact definition and is injectable', async () => {
  return await withCodexHome(
    {
      'config.toml': BASE_CONFIG_TOML,
      'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML,
      'vllm-hpc-models.json': PROFILE_CATALOG_JSON,
    },
    async () => {
      const resolved = resolveCodexModelProvider('vllm-hpc');
      const override = codexProviderConfigOverride('vllm-hpc');
      const profile = resolveCodexProfile('vllm-hpc', 'qwen3.8-27B-FP8');
      const threadConfig = codexThreadConfigOverride(
        'vllm-hpc',
        'qwen3.8-27B-FP8',
        'vllm-hpc',
      );
      const injected = override?.model_providers['vllm-hpc'] as Record<string, unknown> | undefined;
      const headers = injected?.http_headers as Record<string, unknown> | undefined;
      return [
        resolved?.source === 'profile' &&
          resolved.file === 'vllm-hpc.config.toml' &&
          String(injected?.base_url) === 'http://hpc.invalid:8000/v1' &&
          String(injected?.wire_api) === 'responses' &&
          // Nested table, which is exactly why this parses with Bun.TOML instead of a scoped scanner.
          String(headers?.Authorization) === FIXTURE_PROFILE_TOKEN &&
          Object.keys(override?.model_providers ?? {}).length === 1 &&
          profile?.name === 'vllm-hpc' &&
          String(threadConfig?.model_catalog_json).endsWith('/vllm-hpc-models.json'),
        `resolved=${JSON.stringify(resolved)} profile=${JSON.stringify(profile)} override=${JSON.stringify(override)}`,
      ];
    },
  );
});

await test('provider resolver: an undefined provider resolves to nothing, so the row stays honestly Observe', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML }, async () => {
    const missing = resolveCodexModelProvider('not-configured-anywhere');
    const empty = resolveCodexModelProvider('');
    const undef = resolveCodexModelProvider(undefined);
    return [
      missing === undefined && empty === undefined && undef === undefined && codexProviderConfigOverride('not-configured-anywhere') === undefined,
      `missing=${JSON.stringify(missing)} empty=${JSON.stringify(empty)} undefined=${JSON.stringify(undef)}`,
    ];
  });
});

await test('provider resolver: malformed TOML fails safe — no partial config, later files still readable', async () => {
  const brokenBase = ['[model_providers.vllm-hpc]', 'base_url = "http://broken.invalid', 'wire_api = '].join('\n');
  const withBrokenBase = await withCodexHome(
    { 'config.toml': brokenBase, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML },
    async () => resolveCodexModelProvider('vllm-hpc'),
  );
  const onlyBrokenProfile = await withCodexHome(
    { 'config.toml': BASE_CONFIG_TOML, 'broken.config.toml': brokenBase },
    async () => resolveCodexModelProvider('vllm-hpc'),
  );
  const brokenThenGood = await withCodexHome(
    { 'config.toml': BASE_CONFIG_TOML, 'aaa-broken.config.toml': brokenBase, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML },
    async () => resolveCodexModelProvider('vllm-hpc'),
  );
  return [
    // A half-parsed base file must not be mistaken for a base definition (which would suppress the
    // override) and must not contribute a partial provider.
    withBrokenBase?.source === 'profile' &&
      withBrokenBase.file === 'vllm-hpc.config.toml' &&
      onlyBrokenProfile === undefined &&
      brokenThenGood?.file === 'vllm-hpc.config.toml',
    `brokenBase=${JSON.stringify(withBrokenBase)} onlyBrokenProfile=${JSON.stringify(onlyBrokenProfile)} brokenThenGood=${JSON.stringify(brokenThenGood)}`,
  ];
});

const PROFILE_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/resume') {
      const config = msg.params && msg.params.config ? msg.params.config : null;
      mark({ kind: 'thread/resume', config });
      const providers = config && config.model_providers ? config.model_providers : {};
      if (!providers['vllm-hpc']) {
        // Native 0.149.0 refuses exactly here, at thread-creation config load.
        send({ id: msg.id, error: { code: -32600, message: "Model provider 'vllm-hpc' not found" } });
      } else {
        send({ id: msg.id, result: { thread: { name: 'profile session' }, model: 'qwen3.8-27B-FP8', modelProvider: 'vllm-hpc' } });
      }
    }
  }
}
`;

await test('profile-only provider: resume carries the config override, restores the provider, and leaks no credential', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML }, async () => {
    return await withFakeCodex(PROFILE_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'vllm-hpc', 'qwen3.8-27B-FP8').join('\n'));
      const rolloutBefore = readFileSync(rollout, 'utf8');
      const diagnostics: CodexAttachDiagnostic[] = [];
      const messages: any[] = [];
      const adapter = new CodexAdapter({ reportAttachDiagnostic: (event) => diagnostics.push(event) });
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      conn.subscribe((m: any) => messages.push(m));
      try {
        const models = await conn.listModels?.() ?? [];
        const records = readMarkers(marker);
        const resume = records.find((r) => r.kind === 'thread/resume');
        const settings = records.find((r) => r.kind === 'thread/settings/update');
        const injected = resume?.config?.model_providers?.['vllm-hpc'];
        const rolloutAfter = readFileSync(rollout, 'utf8');
        // Credential hygiene: the definition rides local stdio only. Nothing the app can surface —
        // messages, attach diagnostics, session info — and nothing durable may contain the token.
        const surfaced = JSON.stringify({ diagnostics, messages, info: conn.info });
        return [
          injected?.base_url === 'http://hpc.invalid:8000/v1' &&
            injected?.wire_api === 'responses' &&
            injected?.http_headers?.Authorization === FIXTURE_PROFILE_TOKEN &&
            conn.info.currentModel?.providerID === 'vllm-hpc' &&
            conn.info.currentModel?.modelID === 'qwen3.8-27B-FP8' &&
            conn.info.currentModel?.variant === 'vllm-hpc' &&
            models.length === 1 &&
            models[0]?.providerID === 'vllm-hpc' &&
            models[0]?.providerLabel === 'vllm-hpc' &&
            models[0]?.variant === 'vllm-hpc' &&
            conn.info.terminalSyncHint?.command === '' &&
            conn.info.control?.terminalSync.syncAvailable === false &&
            settings?.params?.modelProvider === 'vllm-hpc' &&
            rolloutAfter === rolloutBefore &&
            !rolloutAfter.includes(FIXTURE_PROFILE_TOKEN) &&
            !surfaced.includes(FIXTURE_PROFILE_TOKEN),
          `resume=${JSON.stringify(resume)} settings=${JSON.stringify(settings?.params)} model=${JSON.stringify(conn.info.currentModel)} catalog=${JSON.stringify(models)} rolloutUnchanged=${rolloutAfter === rolloutBefore} tokenSurfaced=${surfaced.includes(FIXTURE_PROFILE_TOKEN)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('profile-only provider: an unresolvable provider sends no override and leaves the refusal standing', async () => {
  // No profile file at all: the provider is nobody's. Inventing a definition would be worse than the
  // Observe row the refusal produces.
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML }, async () => {
    return await withFakeCodex(PROFILE_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'vllm-hpc', 'qwen3.8-27B-FP8').join('\n'));
      let refused = false;
      try {
        const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
        await conn.close().catch(() => {});
      } catch {
        refused = true;
      }
      const resume = readMarkers(marker).find((r) => r.kind === 'thread/resume');
      return [
        refused && resume !== undefined && resume.config === null,
        `refused=${refused} resume=${JSON.stringify(resume)}`,
      ];
    });
  });
});

// Same gate as PROFILE_RESUME_FAKE (override required), but the resumed thread reports a model the
// profile does NOT know — model drift after the user edited the profile. Profile inference misses;
// the provider is PROFILE-ONLY here, so the hint must offer no command (the daemon cannot resolve
// an overlay provider by name — measured refusal on 0.160) and its note must name the overlay file.
const DRIFT_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/resume') {
      const config = msg.params && msg.params.config ? msg.params.config : null;
      mark({ kind: 'thread/resume', config });
      const providers = config && config.model_providers ? config.model_providers : {};
      if (!providers['vllm-hpc']) {
        send({ id: msg.id, error: { code: -32600, message: "Model provider 'vllm-hpc' not found" } });
      } else {
        send({ id: msg.id, result: { thread: { name: 'drifted profile session' }, model: 'qwen3.8-27B-FP8-drift', modelProvider: 'vllm-hpc' } });
      }
    }
  }
}
`;

await test('profile-only provider drift: resume still injects, and the hint offers NO command — only the explanation', async () => {
  // Rollouts record provider (session_meta) but never the profile name, and a drifted model breaks the
  // model→profile inference. Here the provider lives ONLY in the profile overlay: `--remote` forwards
  // the name and the daemon loads base config.toml alone, so ANY join command would be refused
  // (measured on 0.160: "Model provider `x` not found"). Rev 2 S3: explain, do not emit.
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML }, async () => {
    return await withFakeCodex(DRIFT_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'vllm-hpc', 'qwen3.8-27B-FP8-drift').join('\n'));
      const messages: any[] = [];
      const adapter = new CodexAdapter();
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      conn.subscribe((m: any) => messages.push(m));
      try {
        const records = readMarkers(marker);
        const resume = records.find((r) => r.kind === 'thread/resume');
        const hint = conn.info.terminalSyncHint;
        const sync = conn.info.control?.terminalSync;
        const surfaced = JSON.stringify({ hint, sync, messages, info: conn.info });
        return [
          // Injection by provider name is independent of profile inference: resume still succeeds.
          resume?.config?.model_providers?.['vllm-hpc']?.base_url === 'http://hpc.invalid:8000/v1' &&
            conn.info.currentModel?.providerID === 'vllm-hpc' &&
            conn.info.currentModel?.modelID === 'qwen3.8-27B-FP8-drift' &&
            conn.info.currentModel?.variant === undefined &&
            // No runnable command exists: the hint is empty and the control surfaces nothing to copy.
            hint?.command === '' &&
            sync?.command === undefined &&
            // The explanation names the overlay that holds the provider.
            hint.note?.includes('vllm-hpc.config.toml') === true &&
            !hint.command.includes(FIXTURE_PROFILE_TOKEN) &&
            !surfaced.includes(FIXTURE_PROFILE_TOKEN),
          `resumeInjected=${JSON.stringify(resume?.config?.model_providers?.['vllm-hpc']?.base_url)} hint=${JSON.stringify(hint)} syncCmd=${JSON.stringify(sync?.command)} current=${JSON.stringify(conn.info.currentModel)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

// A drifted model on a provider the BASE config defines: the daemon can resolve the name itself,
// so the fallback command is real — `-c model_provider="<name>"` (TOML-quoted, name only, no table).
const BASE_DRIFT_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/resume') {
      mark({ kind: 'thread/resume', config: msg.params && msg.params.config ? msg.params.config : null });
      send({ id: msg.id, result: { thread: { name: 'drifted base session' }, model: 'volc-model-drift', modelProvider: 'volcengine-coding-plan' } });
    }
  }
}
`;

await test('base-provider drift (no profile match): private Drive keeps the exact provider with sync unavailable', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML }, async () => {
    return await withFakeCodex(BASE_DRIFT_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'volcengine-coding-plan', 'volc-model-drift').join('\n'));
      const adapter = new CodexAdapter();
      const conn = await adapter.attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const resume = readMarkers(marker).find((r) => r.kind === 'thread/resume');
        const hint = conn.info.terminalSyncHint;
        return [
          resume?.config === null &&
            conn.info.currentModel?.providerID === 'volcengine-coding-plan' &&
            conn.info.currentModel?.modelID === 'volc-model-drift' &&
            hint?.command === '' &&
            conn.info.control?.terminalSync.syncAvailable === false &&
            hint.note?.includes('not running or reachable') === true,
          `resumeConfig=${JSON.stringify(resume?.config)} hint=${JSON.stringify(hint)} current=${JSON.stringify(conn.info.currentModel)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

// A Drive owner's picker asks its app-server for the models of the thread's own provider. This fake
// resumes onto the provider and model it is given and answers `model/list` the way Codex 0.172.0 did
// in a scratch home: an unscoped list is the default provider's, a known provider gets its list, and
// one it does not know is refused with the native `modelProviderNotConfigured` error.
function scopedModelListFake(provider: string, model: string, known: string[]): string {
  return `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const known = ${JSON.stringify(known)};
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'picker session' }, model: ${JSON.stringify(model)}, modelProvider: ${JSON.stringify(provider)} } });
    } else if (msg.method === 'model/list') {
      mark({ kind: 'model/list', params: msg.params });
      const asked = msg.params ? msg.params.modelProvider : undefined;
      if (asked !== undefined && !known.includes(asked)) {
        send({ id: msg.id, error: { code: -32600, data: { type: 'modelProviderNotConfigured', modelProvider: asked }, message: 'This chat uses model provider “' + asked + '”, which is no longer configured. Restore this provider’s configuration to continue.' } });
      } else {
        const id = asked === undefined ? 'default-provider-model' : asked + '-model';
        send({ id: msg.id, result: { data: [{ id, model: id, displayName: id, hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'medium' }], nextCursor: null } });
      }
    }
  }
}
`;
}

await test('the Drive model picker lists the models of the thread\'s own base-config provider', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML }, async () => {
    return await withFakeCodex(scopedModelListFake('volcengine-coding-plan', 'volc-model', ['volcengine-coding-plan', 'openai']), async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'volcengine-coding-plan', 'volc-model').join('\n'));
      const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const models = await conn.listModels?.() ?? [];
        const asked = readMarkers(marker).filter((r) => r.kind === 'model/list').map((r) => r.params);
        return [
          asked.length === 1 &&
            asked[0]?.modelProvider === 'volcengine-coding-plan' &&
            models.length === 1 &&
            models[0]?.modelID === 'volcengine-coding-plan-model' &&
            models[0]?.providerID === 'volcengine-coding-plan',
          `asked=${JSON.stringify(asked)} models=${JSON.stringify(models)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

await test('the Drive model picker does not ask an app-server for a provider only a profile defines', async () => {
  // The model has drifted off the profile's catalog, so the picker reaches the native list. The
  // provider exists only in the overlay, which this app-server never loaded: asking for it by name
  // would be refused, so the list stays unscoped as before.
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML }, async () => {
    return await withFakeCodex(scopedModelListFake('vllm-hpc', 'qwen3.8-27B-FP8-drift', ['openai']), async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'vllm-hpc', 'qwen3.8-27B-FP8-drift').join('\n'));
      const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const models = await conn.listModels?.() ?? [];
        const asked = readMarkers(marker).filter((r) => r.kind === 'model/list').map((r) => r.params);
        return [
          asked.length === 1 &&
            asked[0] !== undefined &&
            !('modelProvider' in asked[0]) &&
            models.length === 1 &&
            models[0]?.modelID === 'default-provider-model',
          `asked=${JSON.stringify(asked)} models=${JSON.stringify(models)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

const BASE_PROVIDER_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/resume') {
      const config = msg.params && msg.params.config ? msg.params.config : null;
      mark({ kind: 'thread/resume', config });
      if (config) {
        send({ id: msg.id, error: { code: -32600, message: 'a base-config provider must never be re-sent as an override' } });
      } else {
        // A cold resume initializes from the process config default — the masquerade the restore exists to undo.
        send({ id: msg.id, result: { thread: { name: 'base provider session' }, model: 'gpt-5.6-sol', modelProvider: 'openai' } });
      }
    }
  }
}
`;

await test('a base-config provider gets no override, and cold restore stops labelling it openai', async () => {
  // Reproduces with NO profile involved: turn_context never records the provider, so the old
  // `?? 'openai'` mislabelled every cold-restored non-OpenAI session on this host.
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML }, async () => {
    return await withFakeCodex(BASE_PROVIDER_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'volcengine-coding-plan', 'volc-model').join('\n'));
      const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const records = readMarkers(marker);
        const resume = records.find((r) => r.kind === 'thread/resume');
        const settings = records.find((r) => r.kind === 'thread/settings/update');
        return [
          resume?.config === null &&
            settings?.params?.model === 'volc-model' &&
            settings?.params?.modelProvider === 'volcengine-coding-plan' &&
            conn.info.currentModel?.providerID === 'volcengine-coding-plan' &&
            conn.info.currentModel?.modelID === 'volc-model' &&
            conn.info.currentMode === 'approve-for-me',
          `resume=${JSON.stringify(resume)} settings=${JSON.stringify(settings?.params)} model=${JSON.stringify(conn.info.currentModel)} mode=${conn.info.currentMode}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

const EMPTY_APP_MODEL_RESUME_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/resume') {
      mark({ kind: 'thread/resume', config: msg.params.config || null });
      send({ id: msg.id, result: { thread: { name: 'empty app session' }, model: 'gpt-5.6-sol', modelProvider: 'openai' } });
    }
  }
}
`;

await test('empty app-created rollout reapplies its stored non-default model after Codex resumes the process default', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML, 'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML }, async () => {
    return await withFakeCodex(EMPTY_APP_MODEL_RESUME_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, JSON.stringify({
        type: 'session_meta',
        payload: { id: 'fake-thread', cwd: dir, model_provider: 'vllm-hpc', originator: 'cosyncing' },
      }) + '\n');
      const encoded = Buffer.from(rollout, 'utf8').toString('base64url');
      const adapter = new CodexAdapter({
        resolveStoredCurrentModel: (info) => info.nativeId === 'fake-thread'
          ? { providerID: 'vllm-hpc', modelID: 'qwen3.8-27B-FP8', variant: 'vllm-hpc', reasoningEffort: 'high' }
          : undefined,
      });
      const conn = await adapter.attach(encoded, 'resume');
      try {
        const records = readMarkers(marker);
        const resume = records.find((record) => record.kind === 'thread/resume');
        const modelUpdate = records.find((record) => record.kind === 'thread/settings/update' && record.params?.modelProvider);
        return [
          String(resume?.config?.model_catalog_json).endsWith('/vllm-hpc-models.json') &&
            modelUpdate?.params?.modelProvider === 'vllm-hpc' &&
            modelUpdate?.params?.model === 'qwen3.8-27B-FP8' &&
            modelUpdate?.params?.effort === 'high' &&
            conn.info.currentModel?.providerID === 'vllm-hpc' &&
            conn.info.currentModel?.modelID === 'qwen3.8-27B-FP8' &&
            conn.info.currentModel?.variant === 'vllm-hpc',
          `resume=${JSON.stringify(resume)} update=${JSON.stringify(modelUpdate)} model=${JSON.stringify(conn.info.currentModel)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

const OLD_SETTINGS_SERVER_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') {
      mark({ kind: 'thread/settings/update', params: msg.params });
      if (Object.prototype.hasOwnProperty.call(msg.params || {}, 'modelProvider')) {
        send({ id: msg.id, error: { code: -32602, message: 'unknown field: modelProvider' } });
      } else {
        send({ id: msg.id, result: {} });
      }
    } else if (msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { name: 'old server' }, model: 'gpt-5.6-sol', modelProvider: 'openai' } });
    }
  }
}
`;

await test('thread/settings/update modelProvider is a probe: an older server keeps the mode and model restore', async () => {
  return await withCodexHome({ 'config.toml': BASE_CONFIG_TOML }, async () => {
    return await withFakeCodex(OLD_SETTINGS_SERVER_FAKE, async (rollout, dir, marker) => {
      writeFileSync(rollout, profileRollout(dir, 'volcengine-coding-plan', 'volc-model').join('\n'));
      const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
      try {
        const updates = readMarkers(marker).filter((r) => r.kind === 'thread/settings/update');
        const probe = updates[0]?.params ?? {};
        const accepted = updates[1]?.params ?? {};
        return [
          updates.length === 2 &&
            probe.modelProvider === 'volcengine-coding-plan' &&
            !Object.prototype.hasOwnProperty.call(accepted, 'modelProvider') &&
            accepted.model === 'volc-model' &&
            accepted.approvalsReviewer === 'auto_review' &&
            conn.info.currentMode === 'approve-for-me' &&
            // Display truth still comes from the rollout, not from the process default.
            conn.info.currentModel?.providerID === 'volcengine-coding-plan',
          `updates=${JSON.stringify(updates.map((u) => u.params))} mode=${conn.info.currentMode} model=${JSON.stringify(conn.info.currentModel)}`,
        ];
      } finally {
        await conn.close().catch(() => {});
      }
    });
  });
});

const PROFILE_CREATE_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
let started = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/name/set') {
      // Legacy history persists the new thread's rollout here, as Codex does.
      if (started) appendFileSync(started.path, JSON.stringify({ type: 'session_meta', payload: { id: started.id, cwd: started.cwd } }) + String.fromCharCode(10));
      send({ id: msg.id, result: {} });
    }
    else if (msg.method === 'thread/start') {
      const config = msg.params && msg.params.config ? msg.params.config : null;
      mark({ kind: 'thread/start', provider: msg.params.modelProvider, model: msg.params.model, config, allowProviderModelFallback: msg.params.allowProviderModelFallback });
      const providers = config && config.model_providers ? config.model_providers : {};
      if (msg.params.modelProvider === 'vllm-hpc' && !providers['vllm-hpc']) {
        send({ id: msg.id, error: { code: -32600, message: "Model provider 'vllm-hpc' not found" } });
      } else {
        // Every create allocates a rollout of its own that does not exist yet.
        const id = crypto.randomUUID();
        started = { id, cwd: msg.params.cwd, path: '__DIR__/rollout-2026-06-16T00-00-00-' + id + '.jsonl' };
        send({ id: msg.id, result: {
          thread: { id, sessionId: id, path: started.path, cwd: msg.params.cwd, name: 'created', createdAt: 1800000000, updatedAt: 1800000001, turns: [] },
          cwd: msg.params.cwd,
          model: msg.params.model,
          modelProvider: msg.params.modelProvider,
        } });
      }
    }
  }
}
`;

await test('createSession materializes a profile-only provider on thread/start and sends nothing for a base one', async () => {
  return await withCodexHome({
    'config.toml': BASE_CONFIG_TOML,
    'vllm-hpc.config.toml': PROFILE_PROVIDER_TOML,
    'volcengine.config.toml': 'model = "glm-5.3"\nmodel_provider = "volcengine-coding-plan"\n',
    'model-catalogs/volcengine.json': JSON.stringify({
      models: [
        { id: 'glm-5.3', display_name: 'GLM 5.3' },
        { id: 'deepseek-v3.2', display_name: 'DeepSeek V3.2' },
      ],
    }),
  }, async () => {
    return await withFakeCodex(PROFILE_CREATE_FAKE, async (_rollout, dir, marker) => {
      let presenceScans = 0;
      const adapter = new CodexAdapter({
        scanCodexTuiPresence: async () => {
          presenceScans += 1;
          return fakeTuiScan();
        },
      });
      const profileSession = await adapter.createSession({
        directory: dir,
        title: 'Profile provider',
        model: { providerID: 'vllm-hpc', modelID: 'qwen3.8-27B-FP8' },
      });
      const baseSession = await adapter.createSession({
        directory: dir,
        title: 'Base provider',
        model: { providerID: 'volcengine-coding-plan', modelID: 'volc-model' },
      });
      const alternateProfileSession = await adapter.createSession({
        directory: dir,
        title: 'Alternate profile model',
        model: {
          providerID: 'volcengine-coding-plan',
          modelID: 'deepseek-v3.2',
          variant: 'volcengine',
        },
      });
      const starts = readMarkers(marker).filter((r) => r.kind === 'thread/start');
      const profileStart = starts.find((r) => r.provider === 'vllm-hpc');
      const baseStart = starts.find((r) => r.model === 'volc-model');
      const alternateProfileStart = starts.find((r) => r.model === 'deepseek-v3.2');
      return [
        profileStart?.config?.model_providers?.['vllm-hpc']?.base_url === 'http://hpc.invalid:8000/v1' &&
          profileStart.config.model_providers['vllm-hpc'].http_headers?.Authorization === FIXTURE_PROFILE_TOKEN &&
          profileStart.allowProviderModelFallback === false &&
          String(profileStart.config.model_catalog_json).endsWith('/vllm-hpc-models.json') &&
          baseStart?.config === null &&
          baseStart?.allowProviderModelFallback === false &&
          String(alternateProfileStart?.config?.model_catalog_json).endsWith('/model-catalogs/volcengine.json') &&
          alternateProfileStart?.config?.model_providers === undefined &&
          alternateProfileStart?.allowProviderModelFallback === false &&
          profileSession.currentModel?.providerID === 'vllm-hpc' &&
          profileSession.currentModel?.variant === 'vllm-hpc' &&
          baseSession.currentModel?.providerID === 'volcengine-coding-plan' &&
          alternateProfileSession.currentModel?.providerID === 'volcengine-coding-plan' &&
          alternateProfileSession.currentModel?.modelID === 'deepseek-v3.2' &&
          alternateProfileSession.currentModel?.variant === 'volcengine' &&
          presenceScans === 0,
        `starts=${JSON.stringify(starts)} profileInfo=${JSON.stringify(profileSession.currentModel)} baseInfo=${JSON.stringify(baseSession.currentModel)} alternateInfo=${JSON.stringify(alternateProfileSession.currentModel)} presenceScans=${presenceScans}`,
      ];
    });
  });
});

// ---------------------------------------------------------------------------
// Approval advertisement: every shape offers the third option, and every shape answers it with the
// session-scoped value. The request params below deliberately carry NO `availableDecisions` — that
// field does not exist in 0.149's approval params, and gating on it silently degraded
// "approve for this session" to "just this once" with no trace.
// ---------------------------------------------------------------------------

const APPROVAL_SHAPES_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
const requests = {
  71: ['item/commandExecution/requestApproval', { threadId: 'fake-thread', turnId: 'turn1', itemId: 'cmd1', command: 'printf hi', cwd: '/tmp', reason: 'v2 command', proposedExecpolicyAmendment: ['printf'], availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['printf'] } }, 'decline'] }],
  72: ['item/fileChange/requestApproval', { threadId: 'fake-thread', turnId: 'turn1', itemId: 'patch1', grantRoot: '/tmp', reason: 'v2 patch' }],
  73: ['item/permissions/requestApproval', { threadId: 'fake-thread', turnId: 'turn1', itemId: 'perm1', cwd: '/tmp', reason: 'v2 permissions', permissions: { network: 'enabled' } }],
  74: ['execCommandApproval', { threadId: 'fake-thread', turnId: 'turn1', callId: 'legacy-cmd', command: ['printf', 'hi'], cwd: '/tmp', reason: 'legacy command' }],
  75: ['applyPatchApproval', { threadId: 'fake-thread', turnId: 'turn1', callId: 'legacy-patch', fileChanges: { '/tmp/a.txt': { add: {} } }, reason: 'legacy patch' }],
};
let answered = 0;
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'openai' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      for (const id of Object.keys(requests)) send({ id: Number(id), method: requests[id][0], params: requests[id][1] });
    } else if (msg.id !== undefined && requests[msg.id] && msg.result !== undefined) {
      mark({ kind: 'approval-response', method: requests[msg.id][0], result: msg.result });
      if (++answered === 5) send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`;

await test('codex advertises and returns each request-local approval scope exactly', async () => {
  return await withFakeCodex(APPROVAL_SHAPES_FAKE, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'trigger every approval shape' });
      const arrived = await waitFor(() => messages.filter((m) => m.type === 'permission-request').length === 5, 5000);
      const requests = messages.filter((m) => m.type === 'permission-request');
      const pending: any[] = await Promise.resolve(conn.getPending?.() ?? []);
      const advertised = requests.every((m) => m.toolName === 'exec_command'
        && m.detail?.includes('v2 command')
        ? m.options?.join(',') === 'approve,approve-rule,reject'
        : m.options?.join(',') === 'approve,approve-session,reject');
      const pendingAdvertised = pending
        .filter((m: any) => m.type === 'permission-request')
        .every((m: any) => m.toolName === 'exec_command'
          && m.detail?.includes('v2 command')
          ? m.options?.join(',') === 'approve,approve-rule,reject'
          : m.options?.join(',') === 'approve,approve-session,reject');
      for (const request of requests) {
        await conn.respondPermission(
          request.requestId,
          request.toolName === 'exec_command' && request.detail?.includes('v2 command')
            ? 'approve-rule'
            : 'approve-session',
        );
      }
      const settled = await waitFor(() => readMarkers(marker).filter((r) => r.kind === 'approval-response').length === 5, 5000);
      const answers = new Map<string, string>(
        readMarkers(marker)
          .filter((r) => r.kind === 'approval-response')
          .map((r) => [String(r.method), JSON.stringify(r.result)] as const),
      );
      return [
        arrived &&
          settled &&
          advertised &&
          pendingAdvertised &&
          pending.filter((m: any) => m.type === 'permission-request').length === 5 &&
          // The exact bytes each button produces, pinned per method.
          answers.get('item/commandExecution/requestApproval') ===
            '{"decision":{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["printf"]}}}' &&
          answers.get('item/fileChange/requestApproval') === '{"decision":"acceptForSession"}' &&
          answers.get('execCommandApproval') === '{"decision":"approved_for_session"}' &&
          answers.get('applyPatchApproval') === '{"decision":"approved_for_session"}' &&
          answers.get('item/permissions/requestApproval') ===
            '{"permissions":{"network":"enabled"},"scope":"session","strictAutoReview":false}',
        `arrived=${arrived} settled=${settled} advertised=${advertised} pending=${pending.length} options=${JSON.stringify(requests.map((m) => m.options))} answers=${JSON.stringify([...answers])}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('approve-once and reject keep their turn-scoped bytes on every approval shape', async () => {
  return await withFakeCodex(APPROVAL_SHAPES_FAKE, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'trigger every approval shape' });
      await waitFor(() => messages.filter((m) => m.type === 'permission-request').length === 5, 5000);
      const requests = messages.filter((m) => m.type === 'permission-request');
      for (const request of requests) {
        await conn.respondPermission(request.requestId, request.toolName === 'apply_patch' ? 'reject' : 'approve');
      }
      const settled = await waitFor(() => readMarkers(marker).filter((r) => r.kind === 'approval-response').length === 5, 5000);
      const answers = new Map<string, string>(
        readMarkers(marker)
          .filter((r) => r.kind === 'approval-response')
          .map((r) => [String(r.method), JSON.stringify(r.result)] as const),
      );
      return [
        settled &&
          answers.get('item/commandExecution/requestApproval') === '{"decision":"accept"}' &&
          answers.get('execCommandApproval') === '{"decision":"approved"}' &&
          answers.get('item/fileChange/requestApproval') === '{"decision":"decline"}' &&
          answers.get('applyPatchApproval') === '{"decision":"denied"}' &&
          answers.get('item/permissions/requestApproval') ===
            '{"permissions":{"network":"enabled"},"scope":"turn","strictAutoReview":false}',
        `settled=${settled} answers=${JSON.stringify([...answers])}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

const APPROVAL_PROBE_FAKE = `#!/usr/bin/env bun
const enc = new TextDecoder();
let buf = '';
const { appendFileSync } = require('node:fs');
const send = (o) => console.log(JSON.stringify(o));
const mark = (entry) => appendFileSync('__MARKER__', JSON.stringify(entry) + String.fromCharCode(10));
for await (const chunk of Bun.stdin.stream()) {
  buf += enc.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/loaded/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
    else if (msg.method === 'thread/settings/update') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { name: 'fake' }, model: 'fake-model', modelProvider: 'openai' } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn1' } } });
      send({ method: 'turn/started', params: { threadId: 'fake-thread', turn: { id: 'turn1' } } });
      // A hypothetical future server that DOES advertise its vocabulary, and excludes session scope.
      send({ id: 81, method: 'item/commandExecution/requestApproval', params: { threadId: 'fake-thread', turnId: 'turn1', itemId: 'probe1', command: 'printf hi', availableDecisions: ['accept', 'decline'] } });
    } else if (msg.id === 81 && msg.result !== undefined) {
      mark({ kind: 'approval-response', result: msg.result });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id: 'turn1', status: 'completed' } } });
    }
  }
}
`;

await test('availableDecisions is honored when a server actually sends it, and never invented when it does not', async () => {
  return await withFakeCodex(APPROVAL_PROBE_FAKE, async (rollout, _dir, marker) => {
    const conn = await new CodexAdapter().attach(Buffer.from(rollout, 'utf8').toString('base64url'), 'resume');
    const messages: any[] = [];
    conn.subscribe((m: any) => messages.push(m));
    try {
      await conn.sendPrompt({ text: 'trigger the advertised-vocabulary shape' });
      await waitFor(() => messages.some((m) => m.type === 'permission-request'), 5000);
      const request = messages.find((m) => m.type === 'permission-request');
      // No dead button: a server that says session scope is unavailable gets two options.
      const twoOptions = request?.options?.join(',') === 'approve,reject';
      await conn.respondPermission(request.requestId, 'approve-session');
      const settled = await waitFor(() => readMarkers(marker).some((r) => r.kind === 'approval-response'), 5000);
      const answer = readMarkers(marker).find((r) => r.kind === 'approval-response');
      return [
        twoOptions && settled && JSON.stringify(answer?.result) === '{"decision":"accept"}',
        `options=${JSON.stringify(request?.options)} answer=${JSON.stringify(answer?.result)}`,
      ];
    } finally {
      await conn.close().catch(() => {});
    }
  });
});

await test('Codex background commands preserve exact lifecycle and bounded result ordering', async () => {
  await testBackgroundLedger();
  return [true, 'verified item identities, outcomes, withdrawal, reuse, and output limits'];
});
await test('Codex background commands reconcile capabilities, paging, detach and offline completion', async () => {
  await testBackgroundReconciliation();
  return [true, 'verified client gating, unsupported caching, recovery, and throttle'];
});
await test('Codex background commands use the owning daemon and actual Hub client lifecycle', async () => {
  await testBackgroundDaemonAndClients();
  return [true, 'verified real adapter notification and Hub fanout wiring'];
});

await test('Codex background commands repair incremental reconnect and restore fresh no-list output', async () => {
  await testBackgroundIncrementalReconnect();
  return [true, 'verified two-client cursor reconnect, retained resolutions, and notification-only restoration'];
});

await test('Codex background commands isolate stdio fixtures from host daemon routing', async () => {
  const previous = process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
  const hostEndpoint = '/unavailable-host-daemon-fixture.sock';
  process.env.COSYNCING_CODEX_APP_SERVER_SOCK = hostEndpoint;
  try {
    await withFakeCodex(RESUME_ONLY_FAKE, async (_rollout, dir) => {
      assert.equal(process.env.COSYNCING_CODEX_APP_SERVER_SOCK, join(dir, 'unused-app-server.sock'));
      await withLoadedDaemon(dir, [], async () => {
        assert.equal(process.env.COSYNCING_CODEX_APP_SERVER_SOCK, join(dir, 'app-server-control.sock'));
      });
      assert.equal(process.env.COSYNCING_CODEX_APP_SERVER_SOCK, join(dir, 'unused-app-server.sock'));
    });
    assert.equal(process.env.COSYNCING_CODEX_APP_SERVER_SOCK, hostEndpoint);
    return [true, 'stdio routing is fixture-local; explicit daemon overrides and outer restoration remain intact'];
  } finally {
    if (previous == null) delete process.env.COSYNCING_CODEX_APP_SERVER_SOCK;
    else process.env.COSYNCING_CODEX_APP_SERVER_SOCK = previous;
  }
});

await test('Codex background commands support control-socket symlinks without granting process ownership', async () => {
  return withFakeCodex(RESUME_ONLY_FAKE, async (rollout, dir) => withLoadedDaemon(dir, ['fake-thread'], async () => {
    const target = process.env.COSYNCING_CODEX_APP_SERVER_SOCK!;
    const alias = join(dir, 'control-link.sock');
    symlinkSync(target, alias);
    assert.deepEqual(inspectCodexRuntimeSocket(alias), inspectCodexRuntimeSocket(target));
    assert.equal(codexAppServerSocketFingerprint(alias), undefined, 'read-only routing does not relax process-stop ownership evidence');
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = alias;
    const conn = await new CodexAdapter().attach(Buffer.from(rollout).toString('base64url'), 'live');
    await conn.close();
    const before = inspectCodexRuntimeSocket(alias).fingerprint;
    const replacement = new FakeCodexDaemon(join(dir, 'replacement.sock'), []);
    await replacement.start();
    try {
      unlinkSync(alias);
      symlinkSync(join(dir, 'replacement.sock'), alias);
      assert.notDeepEqual(inspectCodexRuntimeSocket(alias).fingerprint, before, 'a replaced symlink target is a new runtime');
    } finally {
      await replacement.stop();
    }
    const missing = join(dir, 'missing.sock');
    const dangling = join(dir, 'dangling.sock');
    symlinkSync(missing, dangling);
    assert.equal(inspectCodexRuntimeSocket(missing).state, 'absent');
    assert.equal(inspectCodexRuntimeSocket(dangling).state, 'unknown');
    const regular = join(dir, 'regular');
    writeFileSync(regular, 'not a socket');
    symlinkSync(regular, join(dir, 'regular-link'));
    assert.equal(inspectCodexRuntimeSocket(join(dir, 'regular-link')).state, 'unknown');
    // An alias to something that is not a socket proves nothing about a daemon: Drive stays refused.
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = join(dir, 'regular-link');
    await assert.rejects(new CodexAdapter().attach(Buffer.from(rollout).toString('base64url'), 'resume'),
      /ownership could not be verified/);
    // An alias whose target is gone has nothing behind it to listen: no daemon, so Drive runs its own
    // app-server. The alias itself is still unknown routing evidence and is left in place.
    process.env.COSYNCING_CODEX_APP_SERVER_SOCK = dangling;
    const privateOwner = await new CodexAdapter().attach(Buffer.from(rollout).toString('base64url'), 'resume');
    try {
      assert.equal(privateOwner.info.attachMode, 'resume');
      assert.equal(privateOwner.info.control?.drive.state, 'driving');
    } finally {
      await privateOwner.close();
    }
    assert.equal(lstatSync(dangling).isSymbolicLink(), true);
    assert.equal(inspectCodexRuntimeSocket(dangling).state, 'unknown');
    return [true, 'real socket aliases support live attach; a dangling alias is no daemon, a non-socket alias stays unknown, and replacement changes scope'];
  }));
});

const passed = results.filter((r) => r.kind === 'pass').length;
const failed = results.filter((r) => r.kind === 'fail').length;
const skipped = results.filter((r) => r.kind === 'skip').length;
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
