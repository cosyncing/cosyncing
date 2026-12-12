/**
 * A stand-in `agy` binary that speaks `agy acp` the way agy 1.5.27 did when this repository
 * captured it (`agy-1.5.27-acp.json`).
 *
 * The fake answers from the captured frames only: `initialize`, `session/new` and
 * `session/resume` return the captured results with the conversation's id put in; the refusals
 * (`Authentication required`, `Unknown model ID`, Auto not available) are the captured errors;
 * `session/set_mode` answers `{}` and then reports `current_mode_update`, in that order, as
 * captured. Each `session/prompt` plays one turn plan: transcript lines to append (captured lines,
 * with `<home>` and `<workspace>` put back), `session/update` notifications to send, an approval
 * to ask, and the response. The plans themselves are built by the suites from the same file.
 *
 * Like the stream-json fake in `tree.ts`, `agy models` and `agy --version` are probes, answered
 * and not recorded. Every other launch records its argv and cwd, and every frame it receives.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AgyAcpCapture {
  version: string;
  initialize: Record<string, unknown>;
  sessionNew: Record<string, unknown>;
  sessionResume: Record<string, unknown>;
  authRequired: { code: number; message: string };
  setModeAutoRefused: { code: number; message: string };
  setModelUnknown: { code: number; message: string };
  steering: { first: Record<string, unknown>; second: Record<string, unknown> };
  cancelled: Record<string, unknown>;
  turn: AgyAcpCapturedTurn;
  failedTurn: AgyAcpCapturedTurn & {
    /** The same failure on agy's stream-json input: its `result` event (exit 3). */
    streamJsonResult: Record<string, unknown>;
  };
  permissionTurn: {
    prompt: string;
    request: Record<string, unknown>;
    answer: Record<string, unknown>;
    updatesAfter: Array<Record<string, unknown>>;
    result: Record<string, unknown>;
    transcript: Array<Record<string, unknown>>;
  };
  attachments: Array<{
    scenario: string;
    prompt: Array<Record<string, unknown>>;
    userInput: Record<string, unknown>;
    result: Record<string, unknown>;
  }>;
  userInputTemplate: Record<string, unknown>;
  models: string[];
  /** Captured model failures over `agy acp` (2026-12-11), each with every row agy wrote for it. */
  failureClasses: {
    http429: AgyAcpCapturedTurn & { seconds: number };
    http500: AgyAcpCapturedTurn & { seconds: number };
    http503: AgyAcpCapturedTurn & { seconds: number };
    connectionDropped: AgyAcpCapturedTurn & { seconds: number };
    /** The 500 on agy's stream-json input: its `result` event. */
    streamJsonHttp500Result: Record<string, unknown>;
  };
}

export interface AgyAcpCapturedTurn {
  prompt: string;
  updates: Array<Record<string, unknown>>;
  result: Record<string, unknown>;
  transcript: Array<Record<string, unknown>>;
}

/** Load the captured `agy acp` frames this fake answers from. */
export async function loadAgyAcpCapture(): Promise<AgyAcpCapture> {
  return await Bun.file(new URL('./agy-1.5.27-acp.json', import.meta.url)).json() as AgyAcpCapture;
}

/** One step of a turn the fake plays when it receives a `session/prompt`. */
export type AgyAcpTurnAction =
  /** Append these transcript lines (placeholders replaced) to the conversation's transcript. */
  | { append: Array<Record<string, unknown>> }
  /** Send one `session/update` for the prompted session. */
  | { update: Record<string, unknown> }
  /** Ask `session/request_permission` (the session id put in) and wait for the answer. */
  | { permission: Record<string, unknown> }
  /** Hold the turn until this file exists. */
  | { awaitFile: string }
  /** Hold the turn until `session/cancel` arrives. */
  | { awaitCancel: true }
  /** Answer the prompt. */
  | { result: Record<string, unknown> }
  /** Answer the prompt with a JSON-RPC error. */
  | { error: { code: number; message: string } }
  /** Exit without answering. */
  | { exit: number };

export interface AgyAcpFakeScript {
  /** What `agy --version` prints; absent → the probe exits 64 (version unreadable). */
  version?: string;
  models?: string[];
  capture: AgyAcpCapture;
  /** Where `append` writes. */
  transcriptPath?: string;
  /** Replaces `<home>` and `<workspace>` in appended lines. */
  home?: string;
  workspace?: string;
  /** The id `session/new` answers with. */
  newSessionId?: string;
  /** `session/new` answers the captured `Authentication required` instead. */
  signedOut?: boolean;
  /** `session/set_mode auto` answers the captured refusal. */
  autoRefused?: boolean;
  /** Turns, consumed in order across every launch. */
  turns?: AgyAcpTurnAction[][];
  /** Played once `turns` is exhausted. */
  defaultTurn?: AgyAcpTurnAction[];
}

export interface AgyAcpFrame {
  launch: number;
  msg: Record<string, unknown>;
}

export interface AgyAcpFakeBinary {
  path: string;
  /** Launches that were not probes, with argv and cwd. */
  launches: () => Array<{ argv: string[]; cwd: string; autoUpdateDisabled: boolean }>;
  /** Every frame the fake received, in order. */
  received: () => AgyAcpFrame[];
  /** Received requests or notifications by method. */
  calls: (method: string) => AgyAcpFrame[];
}

export function writeFakeAgyAcpBinary(dir: string, script: AgyAcpFakeScript): AgyAcpFakeBinary {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'agy-acp-script.json');
  const launchesPath = join(dir, 'agy-acp-launches.ndjson');
  const framesPath = join(dir, 'agy-acp-frames.ndjson');
  const turnPath = join(dir, 'agy-acp-turn.txt');
  const binPath = join(dir, 'agy');
  writeFileSync(scriptPath, JSON.stringify(script));
  writeFileSync(launchesPath, '');
  writeFileSync(framesPath, '');
  writeFileSync(turnPath, '0');

  writeFileSync(
    binPath,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const script = JSON.parse(readFileSync(${JSON.stringify(scriptPath)}, 'utf8'));
const capture = script.capture;
if (process.argv[2] === 'models') {
  for (const line of script.models ?? []) process.stdout.write(line + '\\n');
  process.exit(0);
}
if (process.argv[2] === '--version') {
  if (script.version) process.stdout.write(script.version + '\\n');
  process.exit(script.version ? 0 : 64);
}
const launchesPath = ${JSON.stringify(launchesPath)};
const launch = readFileSync(launchesPath, 'utf8').split('\\n').filter(Boolean).length;
appendFileSync(launchesPath, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true',
}) + '\\n');
if (process.argv[2] !== 'acp') process.exit(2);

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const placeholders = (value) => JSON.parse(JSON.stringify(value)
  .replaceAll('<home>', script.home ?? '<home>')
  .replaceAll('<workspace>', script.workspace ?? '<workspace>'));
const withSession = (result, sessionId) => ({ ...result, sessionId });
const answers = new Map();
let cancelled = false;
let wakeCancel = () => {};
let outgoing = 0;
let session;

function nextTurn() {
  const path = ${JSON.stringify(turnPath)};
  const index = Number(readFileSync(path, 'utf8')) || 0;
  writeFileSync(path, String(index + 1));
  return (script.turns ?? [])[index] ?? script.defaultTurn ?? [{ result: { stopReason: 'end_turn' } }];
}

async function playTurn(id, sessionId) {
  cancelled = false;
  for (const action of nextTurn()) {
    if (action.append) {
      mkdirSync(dirname(script.transcriptPath), { recursive: true });
      for (const line of action.append) appendFileSync(script.transcriptPath, JSON.stringify(placeholders(line)) + '\\n');
    } else if (action.update) {
      send({ method: 'session/update', params: { sessionId, update: placeholders(action.update) } });
    } else if (action.permission) {
      const requestId = String(++outgoing);
      const answered = new Promise((resolve) => answers.set(requestId, resolve));
      send({ id: requestId, method: 'session/request_permission', params: { ...placeholders(action.permission), sessionId } });
      await answered;
    } else if (action.awaitFile) {
      while (!existsSync(action.awaitFile) && !cancelled) await Bun.sleep(10);
    } else if (action.awaitCancel) {
      if (!cancelled) await new Promise((resolve) => { wakeCancel = resolve; });
      send({ id, result: capture.cancelled });
      return;
    } else if (action.result) {
      send({ id, result: cancelled ? capture.cancelled : action.result });
      return;
    } else if (action.error) {
      send({ id, error: action.error });
      return;
    } else if ('exit' in action) {
      process.exit(action.exit);
    }
  }
}

function handle(msg) {
  appendFileSync(${JSON.stringify(framesPath)}, JSON.stringify({ launch, msg }) + '\\n');
  if (msg.method === undefined && msg.id !== undefined) {
    answers.get(String(msg.id))?.(msg);
    answers.delete(String(msg.id));
    return;
  }
  const params = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      return send({ id: msg.id, result: capture.initialize });
    case 'session/new':
      if (script.signedOut) return send({ id: msg.id, error: capture.authRequired });
      session = script.newSessionId;
      return send({ id: msg.id, result: withSession(capture.sessionNew, session) });
    case 'session/resume':
      session = params.sessionId;
      return send({ id: msg.id, result: withSession(capture.sessionResume, session) });
    case 'session/set_model': {
      const known = (capture.sessionNew.models?.availableModels ?? []).some((m) => m.modelId === params.modelId);
      if (!known) return send({ id: msg.id, error: { ...capture.setModelUnknown, message: 'Unknown model ID: ' + params.modelId } });
      return send({ id: msg.id, result: {} });
    }
    case 'session/set_mode':
      if (params.modeId === 'auto' && script.autoRefused) return send({ id: msg.id, error: capture.setModeAutoRefused });
      send({ id: msg.id, result: {} });
      return send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: params.modeId } } });
    case 'session/prompt':
      void playTurn(msg.id, params.sessionId);
      return;
    case 'session/cancel':
      cancelled = true;
      wakeCancel();
      return;
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
}

let buffered = '';
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let nl;
  while ((nl = buffered.indexOf('\\n')) !== -1) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
`,
  );
  chmodSync(binPath, 0o755);

  const received = (): AgyAcpFrame[] => {
    try {
      return readFileSync(framesPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as AgyAcpFrame);
    } catch {
      return [];
    }
  };
  return {
    path: binPath,
    launches: () => {
      try {
        return readFileSync(launchesPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    received,
    calls: (method) => received().filter((frame) => frame.msg.method === method),
  };
}
