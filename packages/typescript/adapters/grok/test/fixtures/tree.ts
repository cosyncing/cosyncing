import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GrokUpdateRecord } from '../../src/mapping.ts';

export const GROK_FIXTURE_ID = '019f9d70-e38e-7591-9a24-74a06ad89476';

function update(
  line: number,
  sessionUpdate: string,
  value: Record<string, unknown>,
  method = 'session/update',
): GrokUpdateRecord {
  return {
    timestamp: `2026-08-23T10:00:${String(line).padStart(2, '0')}.000Z`,
    method,
    params: {
      sessionId: GROK_FIXTURE_ID,
      _meta: { eventId: `event-${line}`, promptId: 'prompt-1', agentTimestampMs: 1_787_479_200_000 + line },
      update: { sessionUpdate, ...value },
    },
  };
}

export function fixtureUpdates(): GrokUpdateRecord[] {
  return [
    update(1, 'user_message_chunk', { content: { type: 'text', text: 'fixture prompt' }, _meta: { modelId: 'grok-4.6', promptIndex: 0 } }),
    update(2, 'agent_thought_chunk', { content: { type: 'text', text: 'fixture thought' } }),
    update(3, 'agent_message_chunk', { content: { type: 'text', text: 'fixture answer' } }),
    update(4, 'tool_call', {
      toolCallId: 'call-1',
      title: 'Read fixture',
      rawInput: { path: 'README.md' },
      _meta: { 'x.ai/tool': { name: 'read_file', kind: 'read', label: 'Read file', read_only: true } },
    }),
    update(5, 'tool_call_update', {
      toolCallId: 'call-1',
      title: 'Read fixture',
      status: 'completed',
      rawOutput: 'fixture output',
      _meta: { 'x.ai/tool': { name: 'read_file', kind: 'read', label: 'Read file', read_only: true } },
    }),
    update(6, 'retry_state', { type: 'retrying', attempt: 1, max_retries: 3, reason: 'temporary fixture error' }, '_x.ai/session/update'),
    update(7, 'task_backgrounded', { task_id: 'task-1', description: 'Fixture task', command: 'fixture' }, '_x.ai/session/update'),
    update(8, 'task_completed', {
      task_snapshot: [{ id: 'task-1', title: 'Fixture task', status: 'completed' }],
      will_wake: false,
    }, '_x.ai/session/update'),
    update(9, 'turn_completed', {
      prompt_id: 'prompt-1',
      stop_reason: 'end_turn',
      usage: { input_tokens: 11, output_tokens: 4 },
    }, '_x.ai/session/update'),
  ];
}

export interface GrokFixtureTree {
  root: string;
  cwd: string;
  id: string;
  sessionDir: string;
  summaryPath: string;
  updatesPath: string;
  signalsPath: string;
  rows: GrokUpdateRecord[];
  writeRows(rows: GrokUpdateRecord[]): void;
  append(row: GrokUpdateRecord): void;
  cleanup(): void;
}

export function buildGrokFixtureTree(): GrokFixtureTree {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-grok-tree-'));
  const cwd = join(root, 'workspace');
  const id = GROK_FIXTURE_ID;
  const sessionDir = join(root, 'sessions', encodeURIComponent(cwd), id);
  const summaryPath = join(sessionDir, 'summary.json');
  const updatesPath = join(sessionDir, 'updates.jsonl');
  const signalsPath = join(sessionDir, 'signals.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const rows = fixtureUpdates();
  const tree: GrokFixtureTree = {
    root,
    cwd,
    id,
    sessionDir,
    summaryPath,
    updatesPath,
    signalsPath,
    rows,
    writeRows(nextRows) {
      rows.splice(0, rows.length, ...nextRows);
      writeFileSync(updatesPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
      writeFileSync(summaryPath, `${JSON.stringify({
        info: { id, cwd },
        session_kind: 'headless',
        session_summary: 'Grok fixture',
        generated_title: 'Generated fixture',
        created_at: '2026-08-23T10:00:00.000Z',
        updated_at: '2026-08-23T10:00:09.000Z',
        last_active_at: '2026-08-23T10:00:09.000Z',
        num_messages: rows.length,
        current_model_id: 'grok-4.6',
        agent_name: 'build',
        reasoning_effort: 'high',
        sandbox_profile: 'workspace-write',
      })}\n`);
      writeFileSync(signalsPath, `${JSON.stringify({
        turnCount: 1,
        contextTokensUsed: 15,
        contextWindowTokens: 500_000,
        modelsUsed: ['grok-4.6'],
        toolCallCount: 1,
      })}\n`);
    },
    append(row) { tree.writeRows([...rows, row]); },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
  tree.writeRows([...rows]);
  return tree;
}

export interface FakeGrokBinary {
  path: string;
  env: NodeJS.ProcessEnv;
  events(): Array<Record<string, unknown>>;
  spawnCount(): number;
  setVersion(version: string): void;
}

/** Executable ACP stub with a real scratch Grok store and process ledger. */
export function writeFakeGrokBinary(
  directory: string,
  root: string,
  version = '1.0.13',
  sessionId = GROK_FIXTURE_ID,
): FakeGrokBinary {
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, 'sessions'), { recursive: true });
  const path = join(directory, 'grok');
  const ledger = join(directory, 'grok-ledger.jsonl');
  const configPath = join(directory, 'grok-config.json');
  writeFileSync(ledger, '');
  writeFileSync(configPath, JSON.stringify({ ledger, root, version, sessionId }));
  writeFileSync(path, `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const config = JSON.parse(readFileSync(process.env.FAKE_GROK_CONFIG, 'utf8'));
const record = (value) => appendFileSync(config.ledger, JSON.stringify(value) + '\\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
// Version probes get their OWN kind, recorded before the early exit. They used
// to go unrecorded entirely, so the "every start carries the updater guard"
// assertion silently covered ACP children only -- and the version probe was the
// one grok start still handing over a bare environment. Recording them as
// 'spawn' instead would have been wrong in the other direction: several tests
// count spawns to prove exactly one ACP CHILD started, and a probe is not that.
if (process.argv.includes('--version')) {
  record({ kind: 'version-probe', argv: process.argv.slice(2), pid: process.pid, autoUpdateDisabled: process.env.GROK_DISABLE_AUTOUPDATER });
  process.stdout.write('grok ' + config.version + ' (fixture) [stable]\\n');
  process.exit(0);
}
record({ kind: 'spawn', argv: process.argv.slice(2), pid: process.pid, autoUpdateDisabled: process.env.GROK_DISABLE_AUTOUPDATER });
// Grok's stdio agent treats stdin EOF as its cleanup path, but that shutdown
// usually outlasts a 2-second grace on a real host. FAKE_GROK_LINGER_AFTER_STDIN_END_MS
// stands in for that slow shutdown, and the SIGTERM handler for Grok's documented
// "143 Terminated by SIGTERM". The linger is bounded, so a fake can never outlive it.
const lingerAfterStdinEndMs = Number(process.env.FAKE_GROK_LINGER_AFTER_STDIN_END_MS || 0);
if (lingerAfterStdinEndMs > 0) {
  process.on('SIGTERM', () => {
    record({ kind: 'sigterm', pid: process.pid });
    process.exit(143);
  });
}
process.stdin.on('end', () => {
  record({ kind: 'stdin-end', pid: process.pid });
  if (lingerAfterStdinEndMs > 0) setTimeout(() => process.exit(0), lingerAfterStdinEndMs);
});
let buffer = '';
let promptCount = 0;
let pendingPermissionFinish;
const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
// FAKE_GROK_CUSTOM_MODEL lists custom models whose [model.<key>] keys differ from the model ids
// they name: byok names byok-model, byok-alt names byok-alt-model. As Grok 1.0.92 did with one
// (a 2026-11-24 capture), --model takes either, the child answers with the key, and summary.json
// stores the id.
const customModel = process.env.FAKE_GROK_CUSTOM_MODEL === '1';
const customIds = { byok: 'byok-model', 'byok-alt': 'byok-alt-model' };
const modelKey = (value) => customModel ? Object.keys(customIds).find((key) => customIds[key] === value) || value : value;
const storedModelId = (key) => customModel && customIds[key] ? customIds[key] : key;
// The model the child runs: a load override stands for Grok picking another one.
const runningModel = process.env.FAKE_GROK_LOAD_MODEL_OVERRIDE || modelKey(argValue('--model')) || 'grok-4.6';
const models = {
  currentModelId: runningModel,
  currentReasoningEffort: process.env.FAKE_GROK_LOAD_EFFORT_OVERRIDE || argValue('--reasoning-effort') || 'high',
  // totalContextTokens as Grok 1.0.106 states it for its hosted models (a 2026-12-10 capture).
  availableModels: [
    { modelId: 'grok-4.6', name: 'Grok 4.6', _meta: { totalContextTokens: 500000, reasoningEfforts: [
      { value: 'high', label: 'High', default: true },
      { value: 'low', label: 'Low', default: false },
    ] } },
    { modelId: 'grok-4.5', name: 'Grok 4.5', _meta: { totalContextTokens: 500000 } },
    ...(customModel ? [{ modelId: 'byok', name: 'BYOK model' }, { modelId: 'byok-alt', name: 'BYOK alt model' }] : []),
  ],
};
const modes = {
  currentModeId: process.env.FAKE_GROK_LOAD_MODE_OVERRIDE || argValue('--permission-mode') || 'default',
};
const sessionPaths = (cwd) => {
  const dir = join(config.root, 'sessions', encodeURIComponent(cwd), config.sessionId);
  return { dir, summary: join(dir, 'summary.json'), updates: join(dir, 'updates.jsonl'), signals: join(dir, 'signals.json') };
};
// A title set with _x.ai/session/rename survives Grok's later summary saves, as Grok 1.0.106 keeps it.
const manualTitle = (summaryPath) => {
  try {
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    return summary.title_is_manual === true ? { generated_title: summary.generated_title, title_is_manual: true } : {};
  } catch { return {}; }
};
const ensureSession = (cwd) => {
  const paths = sessionPaths(cwd);
  mkdirSync(paths.dir, { recursive: true });
  const kept = manualTitle(paths.summary);
  writeFileSync(paths.summary, JSON.stringify({
    ...kept,
    info: { id: config.sessionId, cwd },
    session_summary: 'Fake Grok session',
    created_at: '2026-08-30T10:00:00.000Z',
    updated_at: '2026-08-30T10:00:00.000Z',
    last_active_at: '2026-08-30T10:00:00.000Z',
    num_messages: 0,
    // FAKE_GROK_SUMMARY_MODEL_OVERRIDE: a summary that names another model than the one loaded.
    current_model_id: process.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE
      || storedModelId(customModel ? runningModel : argValue('--model') || 'grok-4.6'),
    reasoning_effort: process.env.FAKE_GROK_SUMMARY_EFFORT_OVERRIDE || argValue('--reasoning-effort') || 'high',
    agent_name: 'build',
  }) + '\\n');
  try { readFileSync(paths.updates); } catch { writeFileSync(paths.updates, ''); }
  writeFileSync(paths.signals, JSON.stringify({ contextTokensUsed: 0, contextWindowTokens: 500000 }) + '\\n');
  return paths;
};
// Every session directory in the store, as Grok finds one by id.
const findSessionDir = (id) => {
  const groups = join(config.root, 'sessions');
  if (typeof id !== 'string' || !existsSync(groups)) return undefined;
  for (const group of readdirSync(groups)) {
    const dir = join(groups, group, id);
    if (existsSync(join(dir, 'summary.json'))) return dir;
  }
  return undefined;
};
let loadedSessionId;
let pendingQuestion;
const handle = (frame) => {
  record({ kind: 'frame', frame });
  if (frame.method === undefined && pendingQuestion && frame.id === pendingQuestion.id) {
    const question = pendingQuestion;
    pendingQuestion = undefined;
    record({ kind: 'question-answer', result: frame.result, pid: process.pid });
    send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
      update: { sessionUpdate: 'interaction_resolved', tool_call_id: question.toolCallId } } });
    setTimeout(question.finish, 0);
    return;
  }
  if (frame.method === 'session/cancel' && pendingQuestion) {
    // Grok 1.0.106 on session/cancel with a question open (a 2026-12-10 capture): it withdraws the
    // interaction, leaves the question request unanswered, and ends the turn cancelled.
    const question = pendingQuestion;
    pendingQuestion = undefined;
    record({ kind: 'question-withdrawn', pid: process.pid });
    send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
      update: { sessionUpdate: 'interaction_resolved', tool_call_id: question.toolCallId } } });
    question.cancel();
    return;
  }
  if (frame.method === undefined && frame.id === 'permission-before-exit' && pendingPermissionFinish) {
    const finish = pendingPermissionFinish;
    pendingPermissionFinish = undefined;
    setTimeout(finish, 0);
    return;
  }
  if (frame.id === undefined || frame.method === undefined) return;
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: {
      protocolVersion: 1,
      // Synthetic default: no image input. FAKE_GROK_PROMPT_CAPABILITIES takes a captured object
      // (fixtures/grok-1.0.106/prompt-capabilities.json) when a test needs Grok's own answer.
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: process.env.FAKE_GROK_PROMPT_CAPABILITIES
          ? JSON.parse(process.env.FAKE_GROK_PROMPT_CAPABILITIES)
          : { image: false },
      },
      authMethods: process.env.FAKE_GROK_AUTH_METHODS ? JSON.parse(process.env.FAKE_GROK_AUTH_METHODS) : [
        { id: 'cached_token', name: 'cached_token' },
        { id: 'grok.com', name: 'Grok' },
      ],
      _meta: {
        agentVersion: '1.0.13',
        defaultAuthMethodId: 'cached_token',
        modelState: models,
        availableCommands: [{ name: 'compact', description: 'Compact context', input: null }],
      },
    } });
    if (process.env.FAKE_GROK_VENDOR_NOTICES === '1') {
      // _x.ai/mcp/servers_updated and its params are as Grok 1.0.92 sends them after every
      // initialize (a 2026-11-24 capture). The other two are deliberately unknown, so a client
      // must still trace them.
      send({ jsonrpc: '2.0', method: '_x.ai/mcp/servers_updated', params: { mcpServers: [] } });
      for (const method of ['_vendor.test/notice', 'fake/unknown_notice']) {
        send({ jsonrpc: '2.0', method, params: {} });
      }
      record({ kind: 'vendor-notices', at: 'initialize', pid: process.pid });
    }
    return;
  }
  if (frame.method === 'authenticate') {
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
    return;
  }
  if (frame.method === 'session/new') {
    if (process.env.FAKE_GROK_VENDOR_NOTICES === '1') {
      // Grok 1.0.92 reports session/new progress phases this way, a dozen per create (a
      // 2026-11-24 capture).
      for (const phase of ['auth', 'persistence_init', 'response_ready']) {
        send({ jsonrpc: '2.0', method: '_x.ai/session/setup', params: { method: 'session/new', phase, sessionId: phase === 'auth' ? null : config.sessionId } });
      }
      record({ kind: 'vendor-notices', at: 'session/new', pid: process.pid });
    }
    ensureSession(frame.params.cwd);
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: config.sessionId } });
    return;
  }
  if (frame.method === 'session/load') {
    // Grok 1.0.92 saves summary.json by writing a temp file and renaming it over the old one,
    // five times within ~45 ms of session/load, some after its answer (a 2026-11-24
    // capture). Same mechanism here, repeated for a bounded window so that the client's
    // first read after the answer lands inside it; the event loop is yielded every 5 ms so the
    // answer is flushed first and later frames are still read. With
    // FAKE_GROK_LOAD_SUMMARY_STALE_MS, the summary as it was before this session/load (the
    // previous model and effort) is what the store holds at the answer and what the rewrites
    // put back for that long; the summary for this load follows, and is the last one saved.
    const summaryPath = sessionPaths(frame.params.cwd).summary;
    const rewriteMs = Math.min(1000, Number(process.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS || 0) || 0);
    const staleMs = Math.min(rewriteMs, Number(process.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS || 0) || 0);
    let previous;
    if (staleMs > 0) {
      try { previous = readFileSync(summaryPath); } catch {}
    }
    ensureSession(frame.params.cwd);
    const fresh = rewriteMs > 0 ? readFileSync(summaryPath) : undefined;
    let count = 0;
    let stale = 0;
    const save = (text) => {
      const temporary = summaryPath + '.' + process.pid + '-' + count + '.tmp';
      writeFileSync(temporary, text);
      renameSync(temporary, summaryPath);
      count += 1;
    };
    if (previous) save(previous);
    if (process.env.FAKE_GROK_SESSION_NOTICES === '1') {
      // Grok 1.0.92 names the model it loaded just before it answers session/load (a 2026-11-24
      // capture), with the catalogue id the answer carries.
      send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
        update: { sessionUpdate: 'model_changed', model_id: runningModel } } });
    }
    loadedSessionId = frame.params.sessionId;
    send({ jsonrpc: '2.0', id: frame.id, result: { models, modes } });
    if (rewriteMs > 0) {
      const started = Date.now();
      const deadline = started + rewriteMs;
      const staleUntil = started + staleMs;
      const rewrite = () => {
        const sliceEnd = Math.min(deadline, Date.now() + 5);
        while (Date.now() < sliceEnd) {
          const useStale = previous !== undefined && Date.now() < staleUntil;
          save(useStale ? previous : fresh);
          if (useStale) stale += 1;
        }
        if (Date.now() < deadline) {
          setTimeout(rewrite, 0);
          return;
        }
        save(fresh);
        record({ kind: 'summary-rewrites-done', count, stale, pid: process.pid });
      };
      setTimeout(rewrite, 0);
    }
    return;
  }
  if (frame.method === 'session/close') {
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
    return;
  }
  if (frame.method === '_x.ai/session/rename') {
    // As Grok 1.0.106 renames (a 2026-12-10 capture): the title goes to summary.json as
    // generated_title with title_is_manual, and also to session_summary while no prompt has run;
    // a child that has the session loaded announces it; an unknown id or a blank title is refused.
    const dir = findSessionDir(frame.params?.sessionId);
    const title = typeof frame.params?.title === 'string' ? frame.params.title.trim() : '';
    record({ kind: 'rename', sessionId: frame.params?.sessionId, title, pid: process.pid });
    if (process.env.FAKE_GROK_RENAME_UNSUPPORTED === '1') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (!dir) {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32600, message: 'Invalid request', data: 'session not found' } });
      return;
    }
    if (!title) {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Invalid params', data: 'title must not be blank' } });
      return;
    }
    const summaryPath = join(dir, 'summary.json');
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    summary.generated_title = title;
    summary.title_is_manual = true;
    if (!summary.num_messages) summary.session_summary = title;
    writeFileSync(summaryPath, JSON.stringify(summary) + '\\n');
    if (loadedSessionId === frame.params.sessionId && process.env.FAKE_GROK_SESSION_NOTICES === '1') {
      send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: loadedSessionId,
        update: { sessionUpdate: 'session_summary_generated', session_summary: title }, _meta: { 'x.ai/titleIsManual': true } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: loadedSessionId,
        update: { sessionUpdate: 'session_info_update', title }, _meta: { 'x.ai/titleIsManual': true } } });
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { success: true } });
    return;
  }
  if (frame.method === '_x.ai/session/fork') {
    // As Grok 1.0.106 forks (a 2026-12-10 capture): a whole-session copy under a new id, its
    // updates rewritten to the new id, summary.json with session_kind "fork" and the source as
    // parent_session_id, and the answer naming both.
    const source = findSessionDir(frame.params?.sourceSessionId);
    if (!source || typeof frame.params?.sourceCwd !== 'string' || typeof frame.params?.newCwd !== 'string') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Invalid params' } });
      return;
    }
    const forkId = process.env.FAKE_GROK_FORK_ID || '019f9d70-e38e-7591-9a24-74a06ad89490';
    const target = join(config.root, 'sessions', encodeURIComponent(frame.params.newCwd), forkId);
    mkdirSync(target, { recursive: true });
    let updates = '';
    try { updates = readFileSync(join(source, 'updates.jsonl'), 'utf8'); } catch {}
    const lines = updates.split('\\n').filter(Boolean);
    writeFileSync(join(target, 'updates.jsonl'), lines.map((line) => line.split(frame.params.sourceSessionId).join(forkId) + '\\n').join(''));
    const summary = JSON.parse(readFileSync(join(source, 'summary.json'), 'utf8'));
    writeFileSync(join(target, 'summary.json'), JSON.stringify({
      ...summary,
      info: { id: forkId, cwd: frame.params.newCwd },
      parent_session_id: frame.params.sourceSessionId,
      forked_at: new Date().toISOString(),
      session_kind: 'fork',
    }) + '\\n');
    record({ kind: 'fork', sourceSessionId: frame.params.sourceSessionId, forkId, pid: process.pid });
    send({ jsonrpc: '2.0', id: frame.id, result: {
      newSessionId: forkId,
      chatMessagesCopied: lines.length,
      updatesCopied: lines.length,
      planStateCopied: false,
      newCwd: frame.params.newCwd,
      parentSessionId: frame.params.sourceSessionId,
    } });
    return;
  }
  if (frame.method === 'session/prompt') {
    promptCount += 1;
    if (process.env.FAKE_GROK_SESSION_NOTICES === '1' && promptCount === 1) {
      // Grok 1.0.92 sends the title it generated once, during the first prompt (a 2026-11-24 capture).
      send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
        update: { sessionUpdate: 'session_summary_generated', session_summary: 'Generated fixture title' } } });
    }
    if (process.env.FAKE_GROK_MODEL_CHANGED_TO) {
      // Not captured: the captured shape, sent by the running child during a turn instead of
      // during session/load, to stand for a model change Grok makes on its own.
      send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
        update: { sessionUpdate: 'model_changed', model_id: process.env.FAKE_GROK_MODEL_CHANGED_TO } } });
    }
    const text = frame.params.prompt[0]?.text || '';
    const eventId = 'event-' + process.pid + '-' + promptCount;
    const promptId = 'prompt-' + process.pid + '-' + promptCount;
    const params = {
      sessionId: config.sessionId,
      _meta: { eventId, promptId, agentTimestampMs: Date.now() },
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: { promptIndex: promptCount - 1 } },
    };
    // Grok 1.0.106 stores each further prompt block as its own chunk after the text, under the same
    // promptIndex (a 2026-12-10 capture). The blocks are also kept on the ledger as sent.
    const attachmentParams = frame.params.prompt.slice(1).map((content, index) => ({
      sessionId: config.sessionId,
      _meta: { eventId: eventId + '-block-' + (index + 1), agentTimestampMs: Date.now() },
      update: { sessionUpdate: 'user_message_chunk', content, _meta: { promptIndex: promptCount - 1 } },
    }));
    record({ kind: 'prompt-blocks', blocks: frame.params.prompt, pid: process.pid });
    const echoDelay = Math.max(0, Math.min(2000, Number(process.env.FAKE_GROK_ECHO_DELAY_MS || 0) || 0));
    if (process.env.FAKE_GROK_VENDOR_NOTICES === '1') {
      // Shapes as Grok 1.0.92 sends them during a turn (a 2026-11-24 capture): one
      // tool_call_delta_chunk per streamed tool-argument chunk, and the prompt queue.
      send({ jsonrpc: '2.0', method: '_x.ai/queue/changed', params: { sessionId: config.sessionId, entries: [] } });
      send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
        update: { sessionUpdate: 'tool_call_delta_chunk', tool_call_id: 'call-' + promptId, tool_index: 0, name: 'run_terminal_command' } } });
      // Not a captured shape: an _x.ai/session/update whose params cannot be read, which a
      // client must still trace rather than drop with the other _x.ai/ notices.
      send({ jsonrpc: '2.0', method: '_x.ai/session/update', params: 'malformed' });
      record({ kind: 'vendor-notices', at: 'session/prompt', pid: process.pid });
    }
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params });
      const paths = ensureSession(process.cwd());
      appendFileSync(paths.updates, JSON.stringify({ timestamp: new Date().toISOString(), method: 'session/update', params }) + '\\n');
      for (const attachment of attachmentParams) {
        send({ jsonrpc: '2.0', method: 'session/update', params: attachment });
        appendFileSync(paths.updates, JSON.stringify({ timestamp: new Date().toISOString(), method: 'session/update', params: attachment }) + '\\n');
      }
      const end = (stopReason) => {
        const doneParams = {
          sessionId: config.sessionId,
          _meta: { eventId: eventId + '-done', promptId },
          update: { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: stopReason },
        };
        const doneMethod = process.env.FAKE_GROK_DONE_METHOD || '_x.ai/session/update';
        send({ jsonrpc: '2.0', method: doneMethod, params: doneParams });
        appendFileSync(paths.updates, JSON.stringify({ timestamp: new Date().toISOString(), method: doneMethod, params: doneParams }) + '\\n');
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason } });
      };
      const finish = () => {
        const answerParams = {
          sessionId: config.sessionId,
          _meta: { eventId: eventId + '-answer', promptId },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fake answer' } },
        };
        send({ jsonrpc: '2.0', method: 'session/update', params: answerParams });
        appendFileSync(paths.updates, JSON.stringify({ timestamp: new Date().toISOString(), method: 'session/update', params: answerParams }) + '\\n');
        const doneParams = {
          sessionId: config.sessionId,
          _meta: { eventId: eventId + '-done', promptId },
          update: { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: 'end_turn' },
        };
        const doneMethod = process.env.FAKE_GROK_DONE_METHOD || '_x.ai/session/update';
        send({ jsonrpc: '2.0', method: doneMethod, params: doneParams });
        appendFileSync(paths.updates, JSON.stringify({ timestamp: new Date().toISOString(), method: doneMethod, params: doneParams }) + '\\n');
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
      };
      if (process.env.FAKE_GROK_QUESTION_FILE && promptCount === 1) {
        // The _x.ai/ask_user_question request as Grok 1.0.106 sent it (a 2026-12-10 capture, kept
        // as a fixture): an interaction_resolved notice first, then the request, which stays open
        // until the client answers it.
        const captured = JSON.parse(readFileSync(process.env.FAKE_GROK_QUESTION_FILE, 'utf8'));
        const toolCallId = captured.request.params.toolCallId;
        send({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: config.sessionId,
          update: { sessionUpdate: 'interaction_resolved', tool_call_id: toolCallId } } });
        pendingQuestion = { id: 'ask-user-question-1', toolCallId, finish, cancel: () => end('cancelled') };
        send({ jsonrpc: '2.0', id: 'ask-user-question-1', method: '_x.ai/ask_user_question',
          params: { ...captured.request.params, sessionId: config.sessionId } });
      } else if (process.env.FAKE_GROK_PERMISSION_BEFORE_EXIT === '1' && promptCount === 1) {
        pendingPermissionFinish = finish;
        send({ jsonrpc: '2.0', id: 'permission-before-exit', method: 'session/request_permission', params: {
          sessionId: config.sessionId,
          toolCall: { toolCallId: 'permission-before-exit', title: 'Run fixture command', rawInput: { command: 'true' } },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        } });
      } else {
        setTimeout(finish, 20);
      }
    }, echoDelay);
  }
};
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
`);
  chmodSync(path, 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GROK_HOME: root,
    FAKE_GROK_CONFIG: configPath,
  };
  return {
    path,
    env,
    events() {
      const text = readFileSync(ledger, 'utf8');
      return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    spawnCount() { return this.events().filter((event) => event.kind === 'spawn').length; },
    setVersion(nextVersion: string) {
      writeFileSync(configPath, JSON.stringify({ ledger, root, version: nextVersion, sessionId }));
    },
  };
}
