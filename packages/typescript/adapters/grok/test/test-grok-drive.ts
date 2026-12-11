#!/usr/bin/env bun
export {};
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, type FSWatcher, type watch } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AcpRpcError,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionPromptResult,
  type AcpSessionUpdateParams,
} from '@cosyncing/acp-client';
import type {
  AgentMessage,
  HistorySnapshotSink,
  ModelOption,
  PromptInput,
  SessionInfo,
  SlashCommand,
} from '@cosyncing/adapter-api';
import { TerminalSummaryRegistry } from '@cosyncing/adapter-api';
import {
  GrokDriveConnection,
  parseGrokModelCatalog,
  type GrokAcpTransport,
  type GrokQuestionAnswer,
} from '../src/drive.ts';
import {
  GrokObserveConnection,
  GrokReplayCorrelationRegistry,
  type GrokReplayCorrelation,
  type GrokTerminalSummary,
} from '../src/observe.ts';
import { discoverGrokStore, grokHistorySourceIdentity } from '../src/store.ts';
import { buildGrokFixtureTree } from './fixtures/tree.ts';

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
/** Settle `work`, or report `'timed out'` after `ms`: a Stop that never reaches the turn must fail
 *  the check that waits for it, not hang the suite. */
const within = <T>(work: Promise<T>, ms = 5_000): Promise<T | 'timed out'> => Promise.race([
  work,
  new Promise<'timed out'>((resolve) => { setTimeout(() => resolve('timed out'), ms).unref?.(); }),
]);

type RunSummary = Extract<AgentMessage, { type: 'run-summary' }>;
const runSummaries = (messages: readonly AgentMessage[]): RunSummary[] =>
  messages.filter((message): message is RunSummary => message.type === 'run-summary');
const terminalRuns = (messages: readonly AgentMessage[]): RunSummary[] =>
  runSummaries(messages).filter((message) => message.status !== 'running');
const runningRuns = (messages: readonly AgentMessage[]): RunSummary[] =>
  runSummaries(messages).filter((message) => message.status === 'running');

/** What the broker's attention policy makes of a live stream (attention-policy.ts,
 *  `handleRunSummary`): a `done` or `error` notifies only when a `running` under the SAME key
 *  arrived first and is still open; `cancelled` clears; anything else is silent. */
function runNotifications(messages: readonly AgentMessage[]): RunSummary[] {
  const open = new Set<string>();
  const fired: RunSummary[] = [];
  for (const message of runSummaries(messages)) {
    if (message.status === 'running') {
      open.add(message.key);
      continue;
    }
    if (!open.delete(message.key)) continue;
    if (message.status === 'done' || message.status === 'error') fired.push(message);
  }
  return fired;
}

/** The one pairing a driven turn owes the live stream: its single `running` comes before
 *  EVERY terminal the turn published, under the key of the turn's first terminal, anchored to
 *  the same turn and prompt, and no key is ever reopened after its terminal. */
function pairedFirstTerminal(messages: readonly AgentMessage[], key: string): boolean {
  const summaries = runSummaries(messages);
  const running = summaries.filter((message) => message.status === 'running');
  const runningIndex = summaries.findIndex((message) => message.status === 'running');
  const firstTerminal = summaries.find((message) => message.status !== 'running');
  const pairedTerminal = summaries.find((message) => message.status !== 'running' && message.key === key);
  return running.length === 1
    && running[0]?.key === key
    && firstTerminal?.key === key
    && summaries.findIndex((message) => message.status !== 'running') > runningIndex
    && running[0]?.turnId === pairedTerminal?.turnId
    && running[0]?.userMessageKey === pairedTerminal?.userMessageKey;
}

/** Grok 1.0.106's `promptCapabilities` from its `initialize` answer (a 2026-12-10 capture). */
const CAPTURED_PROMPT_CAPABILITIES = JSON.parse(readFileSync(
  join(import.meta.dir, 'fixtures', 'grok-1.0.106', 'prompt-capabilities.json'), 'utf8',
)).promptCapabilities as Record<string, unknown>;

class FakeTransport implements GrokAcpTransport {
  alive = true;
  prompts: Array<{ sessionId: string; prompt: Array<{ type: string; text?: string }> }> = [];
  configurations: Array<{ model?: PromptInput['model']; mode?: string }> = [];
  cancels: string[] = [];
  closes: boolean[] = [];
  models: ModelOption[] = [{ providerID: 'xai', modelID: 'grok-4.6', label: 'Grok 4.6' }];
  commands: SlashCommand[] = [{ name: 'compact', description: 'Compact context', kind: 'prompt' }];
  onPrompt?: (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => Promise<AcpSessionPromptResult>;
  onCancel?: () => void;
  onClose?: () => void;
  /** What the child said in `initialize`: Grok 1.0.106's own answer unless a test replaces it. */
  promptCapabilities: Record<string, unknown> = { ...CAPTURED_PROMPT_CAPABILITIES };

  initialize(): Promise<void> { return Promise.resolve(); }
  acceptsImages(): Promise<boolean> { return Promise.resolve(this.promptCapabilities.image === true); }
  async sessionPrompt(params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }): Promise<AcpSessionPromptResult> {
    this.prompts.push(params);
    return this.onPrompt ? this.onPrompt(params) : { stopReason: 'end_turn' };
  }
  sessionCancel(sessionId: string): void {
    this.cancels.push(sessionId);
    this.onCancel?.();
  }
  configure(model?: PromptInput['model'], mode?: string): Promise<void> {
    this.configurations.push({ ...(model ? { model } : {}), ...(mode ? { mode } : {}) });
    return Promise.resolve();
  }
  listModels(): Promise<ModelOption[]> { return Promise.resolve(this.models); }
  listCommands(): Promise<SlashCommand[]> { return Promise.resolve(this.commands); }
  close(force = false): Promise<void> {
    this.closes.push(force);
    this.alive = false;
    this.onClose?.();
    return Promise.resolve();
  }
}

type InternalDrive = {
  acceptUpdate(method: string, params: AcpSessionUpdateParams): void;
  requestPermission(params: AcpRequestPermissionParams): Promise<AcpRequestPermissionResult>;
  requestQuestion(params: unknown): Promise<GrokQuestionAnswer>;
  withdrawQuestion(toolCallId: string): void;
};

function driveInfo(id: string, cwd: string): SessionInfo {
  return {
    id,
    nativeId: id,
    tool: 'grok',
    title: 'Grok fixture',
    cwd,
    status: 'idle',
    attachMode: 'resume',
    control: {
      drive: { state: 'driving', supported: true },
      terminalSync: { supported: false, syncAvailable: false, active: false },
    },
  };
}

const tree = buildGrokFixtureTree();
try {
  const restartRaceTree = buildGrokFixtureTree();
  try {
    const restartRaceSession = (await discoverGrokStore({ root: restartRaceTree.root }))[0]!;
    const expectedBoundary = await grokHistorySourceIdentity(restartRaceSession);
    restartRaceTree.append({
      timestamp: '2026-08-23T09:59:59.000Z',
      method: 'session/update',
      params: {
        sessionId: restartRaceSession.id,
        _meta: { eventId: 'foreign-race-event', promptId: 'foreign-race-prompt' },
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'foreign restart race' } },
      },
    });
    const restartRaceTransport = new FakeTransport();
    let restartRaceRefused = false;
    try {
      await GrokDriveConnection.fromTransport(
        restartRaceSession,
        driveInfo(restartRaceSession.id, restartRaceSession.cwd),
        restartRaceTransport,
        { expectedHistoryBoundary: expectedBoundary },
      );
    } catch { restartRaceRefused = true; }
    check('Drive refuses a transcript append between durable-boundary validation and ownership priming',
      restartRaceRefused && restartRaceTransport.closes.includes(true));
  } finally {
    restartRaceTree.cleanup();
  }

  const lazyTree = buildGrokFixtureTree();
  try {
    unlinkSync(lazyTree.updatesPath);
    const lazySession = (await discoverGrokStore({ root: lazyTree.root }))[0]!;
    const lazyTransport = new FakeTransport();
    const lazyConnection = await GrokDriveConnection.fromTransport(
      lazySession,
      driveInfo(lazySession.id, lazySession.cwd),
      lazyTransport,
    );
    // A never-prompted session starts Drive before Grok creates updates.jsonl: grok extra 'the lazily created updates log is an append'.
    if (!lazyConnection.driving) throw new Error('lazy Drive did not start');
    await lazyConnection.getHistory();
    writeFileSync(lazyTree.updatesPath, '');
    await lazyConnection.getHistory();
    check('the first empty updates.jsonl creation is an append-lineage transition, not foreign rewrite',
      lazyConnection.driving && !lazyTransport.closes.includes(true));
    lazyTransport.onPrompt = async (params) => {
      setTimeout(() => writeFileSync(lazyTree.updatesPath, `${JSON.stringify({
        timestamp: '2026-08-23T10:00:00.000Z',
        method: 'session/update',
        params: {
          sessionId: lazySession.id,
          _meta: { eventId: 'lazy-owned-event', promptId: 'lazy-owned-prompt' },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0] },
        },
      })}\n`), 10);
      return { stopReason: 'end_turn' };
    };
    await lazyConnection.sendPrompt({ text: 'lazy durable prompt', clientMessageId: 'lazy-client' });
    await lazyConnection.getHistory();
    // The first durable lazy-log row claims its queued correlation without demotion: grok extra above (second prompt still acks).
    if (!lazyConnection.driving) throw new Error('the lazy-log row demoted Drive');
    unlinkSync(lazyTree.updatesPath);
    writeFileSync(lazyTree.updatesPath, `${JSON.stringify({
      timestamp: '2026-08-23T10:00:01.000Z',
      method: 'session/update',
      params: {
        sessionId: lazySession.id,
        _meta: { eventId: 'foreign-event', promptId: 'foreign-prompt' },
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'foreign replacement' } },
      },
    })}\n`);
    await lazyConnection.getHistory();
    await tick();
    check('a later lazy-log inode replacement force-demotes after the accepted creation transition',
      !lazyConnection.driving && lazyTransport.closes.includes(true));
    await lazyConnection.close();
  } finally {
    lazyTree.cleanup();
  }

  const session = (await discoverGrokStore({ root: tree.root }))[0];
  if (!session) throw new Error('fixture discovery failed');
  const transport = new FakeTransport();
  const replayCorrelations = new Map<string, GrokReplayCorrelation>();
  const connection = await GrokDriveConnection.fromTransport(
    session,
    driveInfo(session.id, session.cwd),
    transport,
    { replayCorrelations },
  );
  const internal = connection as unknown as InternalDrive;
  const live: AgentMessage[] = [];
  const stop = connection.subscribe((message) => live.push(message));

  let releasePrompt: (() => void) | undefined;
  let markPromptStarted: (() => void) | undefined;
  const promptStarted = new Promise<void>((resolve) => { markPromptStarted = resolve; });
  transport.onPrompt = async () => {
    markPromptStarted?.();
    await new Promise<void>((resolve) => { releasePrompt = resolve; });
    return { stopReason: 'end_turn' };
  };
  const send = connection.sendPrompt({ text: 'queued prompt', clientMessageId: 'client-1' });
  await promptStarted;
  check('prompt admission mints and replays a bounded queued row before native completion',
    connection.getPending().some((message) => message.type === 'user-message'
      && message.text === 'queued prompt' && message.queued === true && message.clientKey === 'client-1')
      && live.some((message) => message.type === 'user-message' && message.queued === true),
    JSON.stringify(connection.getPending()));
  // The exact prompt text reaches the agent once: conformance C10 (grok).

  const durable = {
    timestamp: '2026-08-23T10:01:00.000Z',
    method: 'session/update',
    params: {
      sessionId: session.id,
      _meta: { eventId: 'owned-event' },
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'queued prompt' } },
    },
  };
  internal.acceptUpdate('session/update', durable.params);
  const beforeDurableAppend = live.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.clientKey === 'client-1',
  );
  check('an event-bearing live user echo remains queued until persistence supplies stable anchors',
    beforeDurableAppend.length === 1
      && beforeDurableAppend[0]?.queued === true,
    JSON.stringify(beforeDurableAppend));
  tree.append(durable);
  // The tail watcher publishes the durable row asynchronously: wait for the delivered transition, not a delay.
  for (let attempt = 0; attempt < 500 && !live.some((message) => message.type === 'user-message'
    && message.clientKey === 'client-1' && message.queued === false); attempt += 1) await Bun.sleep(10);
  releasePrompt?.();
  await send;
  const replay = await connection.getHistory();
  const delivered = replay.filter((message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message' && message.text === 'queued prompt');
  const correlatedLive = live.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.clientKey === 'client-1',
  );
  const deliveredLive = correlatedLive.filter((message) => message.queued === false);
  check('the durable eventId publishes one replay-stable correlated user transition',
    delivered.length === 1
      && delivered[0]?.key?.startsWith('queued:grok:') === true
      && delivered[0]?.clientKey === 'client-1'
      && delivered[0]?.queued === false
      && delivered[0]?.sentAt === Date.parse(durable.timestamp)
      && delivered[0]?.turnId?.includes(':turn-line:') === true
      && correlatedLive.length === 2
      && correlatedLive[0]?.queued === true
      && deliveredLive.length === 1
      && deliveredLive[0]?.key === delivered[0]?.key
      && deliveredLive[0]?.clientKey === delivered[0]?.clientKey
      && deliveredLive[0]?.sentAt === delivered[0]?.sentAt
      && deliveredLive[0]?.turnId === delivered[0]?.turnId
      && connection.getPending().every((message) => message.type !== 'user-message'),
    JSON.stringify({ delivered, correlatedLive }));

  tree.append({
    timestamp: '2026-08-23T10:01:00.100Z',
    method: 'session/update',
    params: {
      sessionId: session.id,
      _meta: { eventId: 'owned-answer-event', promptId: 'owned-prompt' },
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'owned answer' } },
    },
  });
  tree.append({
    timestamp: '2026-08-23T10:01:00.200Z',
    method: '_x.ai/session/update',
    params: {
      sessionId: session.id,
      _meta: { eventId: 'owned-complete-event', promptId: 'owned-prompt' },
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: 'owned-prompt',
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    },
  });
  const observerInfo = driveInfo(session.id, session.cwd);
  observerInfo.attachMode = 'observe';
  observerInfo.control = {
    drive: { state: 'observing', supported: false },
    terminalSync: { supported: false, syncAvailable: false, active: false },
  };
  const distinctObserver = new GrokObserveConnection({
    session,
    info: observerInfo,
    replayCorrelations,
  });
  const observedReplay: AgentMessage[] = [];
  const captured = await distinctObserver.captureHistorySnapshot({
    accept: (message) => {
      observedReplay.push(structuredClone(message));
      return true;
    },
  });
  const replayedOwnedUsers = observedReplay.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.text === 'queued prompt',
  );
  check('a distinct Observe capture replays the proved queued key/clientKey and native answer',
    captured !== undefined
      && replayedOwnedUsers.length === 1
      && replayedOwnedUsers[0]?.key === delivered[0]?.key
      && replayedOwnedUsers[0]?.clientKey === 'client-1'
      && replayedOwnedUsers[0]?.queued === false
      // Replay carries the COMPLETE answer in `text`; only the live path
      // streams `delta`. `settleStreamedText` in the mapping records the
      // installed measurement that separated the two.
      && observedReplay.some((message) => message.type === 'model-output'
        && message.text === 'owned answer' && message.delta === undefined),
    JSON.stringify({ replayedOwnedUsers, observedReplay }));
  await distinctObserver.close();

  let releaseIdlessPrompt: (() => void) | undefined;
  let markIdlessStarted: (() => void) | undefined;
  const idlessStarted = new Promise<void>((resolve) => { markIdlessStarted = resolve; });
  transport.onPrompt = async () => {
    markIdlessStarted?.();
    await new Promise<void>((resolve) => { releaseIdlessPrompt = resolve; });
    return { stopReason: 'end_turn' };
  };
  const idlessSend = connection.sendPrompt({ text: 'eventless prompt', clientMessageId: 'client-eventless' });
  await idlessStarted;
  const eventlessUser = {
    timestamp: '2026-08-23T10:01:01.000Z',
    method: 'session/update',
    params: {
      sessionId: session.id,
      _meta: { promptId: 'eventless-prompt' },
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'eventless prompt' } },
    },
  };
  const eventlessOutput = {
    timestamp: '2026-08-23T10:01:02.000Z',
    method: 'session/update',
    params: {
      sessionId: session.id,
      _meta: { promptId: 'eventless-prompt' },
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'eventless answer' } },
    },
  };
  const beforeEventlessLive = live.length;
  internal.acceptUpdate('session/update', eventlessUser.params);
  internal.acceptUpdate('session/update', eventlessOutput.params);
  const eventlessNativeLive = live.slice(beforeEventlessLive);
  check('id-less live frames wait for a durable line identity instead of minting synthetic keys',
    eventlessNativeLive.every((message) =>
      !(message.type === 'user-message' && message.text === 'eventless prompt' && message.queued === false)
      && !(message.type === 'model-output' && message.delta === 'eventless answer')),
    JSON.stringify(eventlessNativeLive));
  tree.append(eventlessUser);
  tree.append(eventlessOutput);
  releaseIdlessPrompt?.();
  await idlessSend;
  const eventlessReplay = await connection.getHistory();
  const eventlessUsers = eventlessReplay.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.text === 'eventless prompt',
  );
  const eventlessAnswers = eventlessReplay.filter(
    // Replay's complete-text shape, not the live path's `delta`.
    (message): message is Extract<AgentMessage, { type: 'model-output' }> =>
      message.type === 'model-output' && message.text === 'eventless answer',
  );
  check('id-less durable replay claims the queued user once and emits output once without demotion',
    eventlessUsers.length === 1
      && eventlessUsers[0]?.key?.startsWith('queued:grok:') === true
      && eventlessUsers[0]?.clientKey === 'client-eventless'
      && eventlessAnswers.length === 1
      && connection.driving,
    JSON.stringify({ eventlessUsers, eventlessAnswers, driving: connection.driving }));

  // Drive's model, mode and command catalogs: conformance C18 (catalog) and C19 (grok). The command catalog must be loaded for runCommand.
  await connection.listCommands();

  transport.onPrompt = async (params) => {
    tree.append({
      timestamp: '2026-08-23T10:01:03.000Z',
      method: 'session/update',
      params: {
        sessionId: session.id,
        _meta: { eventId: 'compact-user', promptId: 'compact-prompt' },
        update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0] },
      },
    });
    return { stopReason: 'end_turn' };
  };
  await connection.runCommand('compact', 'now', { permissionMode: 'default' });
  check('slash commands use the same prompt queue and per-turn mode path',
    transport.prompts.at(-1)?.prompt[0]?.text === '/compact now'
      && transport.configurations.at(-1)?.mode === 'default',
    JSON.stringify({ prompts: transport.prompts, configurations: transport.configurations }));

  const permission = internal.requestPermission({
    sessionId: session.id,
    toolCall: { toolCallId: 'permission-1', title: 'Run command', rawInput: { command: 'true' } },
    options: [
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'reject', kind: 'reject_once' },
    ],
  });
  await tick();
  check('an unresolved ACP permission is replayable to late joiners',
    connection.getPending().some((message) => message.type === 'permission-request'
      && message.requestId === 'permission-1'
      && message.options?.includes('approve') === true
      && message.options.includes('reject')
      && !message.options.includes('approve-rule')),
    JSON.stringify(connection.getPending()));
  await assert.rejects(
    connection.respondPermission('permission-1', 'approve-session'),
    /not advertised/u,
  );
  check('a forged Grok permission decision leaves the native request pending',
    connection.getPending().some((message) => message.type === 'permission-request'
      && message.requestId === 'permission-1'));
  await connection.respondPermission('permission-1', 'approve');
  const permissionResult = await permission;
  check('permission handling maps allow-once but withholds unmeasured allow-always',
    permissionResult.outcome.outcome === 'selected' && permissionResult.outcome.optionId === 'once');

  connection.cancel();
  check('cancel uses ACP session/cancel and leaves no actionable permission',
    transport.cancels.includes(session.id) && connection.getPending().every((message) => message.type !== 'permission-request'));

  const parsed = parseGrokModelCatalog({
    availableModels: [{
      modelId: 'grok-4.6',
      name: 'Grok 4.6',
      description: 'Fixture',
      _meta: { reasoningEfforts: [{ value: 'high', label: 'High', default: true }] },
    }],
  });
  check('initialize modelState supplies labels and bounded reasoning choices without a scraped family table',
    parsed[0]?.providerID === 'xai'
      && parsed[0]?.modelID === 'grok-4.6'
      && parsed[0]?.reasoningEfforts?.[0]?.effort === 'high'
      && parsed[0]?.defaultReasoningEffort === 'high',
    JSON.stringify(parsed));
  const overLimitEfforts = parseGrokModelCatalog({
    availableModels: [{
      modelId: 'grok-bounded',
      name: 'Grok bounded',
      _meta: {
        reasoningEfforts: Array.from({ length: 33 }, (_, index) => ({
          value: index === 0 ? 'x'.repeat(1_024) : `effort-${index}`,
          label: `Effort ${index}`,
          default: index === 0,
        })),
      },
    }],
  });
  check('an over-limit reasoning catalog cannot leak an unaccepted default effort',
    overLimitEfforts[0]?.reasoningEfforts === undefined
      && overLimitEfforts[0]?.defaultReasoningEffort === undefined,
    JSON.stringify(overLimitEfforts));

  const foreign = {
    timestamp: '2026-08-23T10:02:00.000Z',
    method: 'session/update',
    params: {
      sessionId: session.id,
      _meta: { eventId: 'foreign-event', promptId: 'foreign-prompt' },
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'foreign prompt' } },
    },
  };
  tree.append(foreign);
  await connection.getHistory();
  check('a nonmatching durable user event demotes, cancels, and force-closes the writer',
    connection.driving === false
      && transport.closes.includes(true)
      && live.some((message) => message.type === 'notice' && message.message.includes('read-only')),
    JSON.stringify({ closes: transport.closes, cancels: transport.cancels, live }));
  let refused = false;
  try { await connection.sendPrompt({ text: 'after demotion' }); } catch { refused = true; }
  if (!refused) throw new Error('a demoted connection accepted a write'); // refused before native state: conformance C14 (grok)
  stop();
  await connection.close();

  tree.writeRows(tree.rows.slice(0, -1));
  const rewriteSession = (await discoverGrokStore({ root: tree.root }))[0]!;
  const rewriteTransport = new FakeTransport();
  const rewriteReplayCorrelations = new Map<string, GrokReplayCorrelation>();
  rewriteReplayCorrelations.set('stale-native-key', {
    key: 'queued:grok:stale',
    text: 'stale prompt',
    clientKey: 'stale-client',
  });
  const rewriteConnection = await GrokDriveConnection.fromTransport(
    rewriteSession,
    driveInfo(rewriteSession.id, rewriteSession.cwd),
    rewriteTransport,
    { replayCorrelations: rewriteReplayCorrelations },
  );
  await rewriteConnection.getHistory();
  const replacement = structuredClone(tree.rows);
  const first = replacement[0]?.params as { update?: { content?: { text?: string } } } | undefined;
  if (first?.update?.content) first.update.content.text = 'replacement prompt';
  tree.writeRows(replacement);
  await rewriteConnection.getHistory();
  check('history rewrite invalidates correlations and force-demotes before another prompt',
    !rewriteConnection.driving
      && rewriteTransport.closes.includes(true)
      && rewriteReplayCorrelations.size === 0);
  await rewriteConnection.close();

  const durableOnlyTree = buildGrokFixtureTree();
  try {
    const durableOnlySession = (await discoverGrokStore({ root: durableOnlyTree.root }))[0]!;
    const durableOnlyTransport = new FakeTransport();
    const durableOnlyConnection = await GrokDriveConnection.fromTransport(
      durableOnlySession,
      driveInfo(durableOnlySession.id, durableOnlySession.cwd),
      durableOnlyTransport,
    );
    durableOnlyTransport.onPrompt = async (params) => {
      durableOnlyTree.append({
        timestamp: '2026-08-23T10:03:00.000Z',
        method: 'session/update',
        params: {
          sessionId: durableOnlySession.id,
          _meta: { eventId: 'durable-only-event', promptId: 'durable-only-prompt' },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0]?.text },
        },
      });
      throw new Error('fixture child exited before live echo');
    };
    let durableOnlyRejected = false;
    try {
      await durableOnlyConnection.sendPrompt({ text: 'durable without live echo', clientMessageId: 'durable-client' });
    } catch { durableOnlyRejected = true; }
    const durableOnlyHistory = await durableOnlyConnection.getHistory();
    const durableOnlyUsers = durableOnlyHistory.filter(
      (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
        message.type === 'user-message' && message.text === 'durable without live echo',
    );
    check('durable replay claims a queued row even when the child exits before its live echo',
      durableOnlyRejected
        && durableOnlyUsers.length === 1
        && durableOnlyUsers[0]?.key?.startsWith('queued:grok:') === true
        && durableOnlyUsers[0]?.clientKey === 'durable-client'
        && durableOnlyConnection.getPending().every((message) => message.type !== 'user-message'),
      JSON.stringify(durableOnlyUsers));
    await durableOnlyConnection.close();
  } finally {
    durableOnlyTree.cleanup();
  }

  const durableFirstTree = buildGrokFixtureTree();
  try {
    const durableFirstSession = (await discoverGrokStore({ root: durableFirstTree.root }))[0]!;
    const durableFirstTransport = new FakeTransport();
    const durableFirstCorrelations = new GrokReplayCorrelationRegistry();
    // Hold Drive's filesystem notification until Observe has published the
    // native row. Real watcher scheduling cannot establish this ordering.
    let notifyDurableFirstDrive: (() => void) | undefined;
    const durableFirstConnection = await GrokDriveConnection.fromTransport(
      durableFirstSession,
      driveInfo(durableFirstSession.id, durableFirstSession.cwd),
      durableFirstTransport,
      {
        replayCorrelations: durableFirstCorrelations,
        watchFactory: ((...args: unknown[]) => {
          const listener = args[2] as (event: string, filename: string) => void;
          notifyDurableFirstDrive = () => listener('change', 'updates.jsonl');
          return Object.assign(new EventEmitter(), { close() {} }) as unknown as FSWatcher;
        }) as typeof watch,
      },
    );
    const durableFirstObserverInfo = driveInfo(durableFirstSession.id, durableFirstSession.cwd);
    durableFirstObserverInfo.attachMode = 'observe';
    durableFirstObserverInfo.control = {
      drive: { state: 'observing', supported: false },
      terminalSync: { supported: false, syncAvailable: false, active: false },
    };
    const durableFirstObserver = new GrokObserveConnection({
      session: durableFirstSession,
      info: durableFirstObserverInfo,
      replayCorrelations: durableFirstCorrelations,
    });
    const durableFirstObserverLive: AgentMessage[] = [];
    let markNativeObserved: (() => void) | undefined;
    const nativeObserved = new Promise<void>((resolve) => { markNativeObserved = resolve; });
    durableFirstObserver.subscribe((message) => {
      durableFirstObserverLive.push(message);
      if (message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === undefined
        && message.key?.startsWith('grok:') === true) markNativeObserved?.();
    });
    await durableFirstObserver.getHistory();
    const durableFirstInternal = durableFirstConnection as unknown as InternalDrive;
    const durableFirstLive: AgentMessage[] = [];
    let resolveDurableFirstObserved: ((message: Extract<AgentMessage, { type: 'user-message' }>) => void) | undefined;
    const durableFirstObserved = new Promise<Extract<AgentMessage, { type: 'user-message' }>>((resolve) => {
      resolveDurableFirstObserved = resolve;
    });
    durableFirstConnection.subscribe((message) => {
      durableFirstLive.push(message);
      if (message.type === 'user-message'
        && message.clientKey === 'durable-first-client'
        && message.queued === false) {
        resolveDurableFirstObserved?.(message);
        resolveDurableFirstObserved = undefined;
      }
    });
    let releaseDurableFirst: (() => void) | undefined;
    let markDurableFirstStarted: (() => void) | undefined;
    const durableFirstStarted = new Promise<void>((resolve) => { markDurableFirstStarted = resolve; });
    durableFirstTransport.onPrompt = async () => {
      markDurableFirstStarted?.();
      await new Promise<void>((resolve) => { releaseDurableFirst = resolve; });
      return { stopReason: 'end_turn' };
    };
    const durableFirstSend = durableFirstConnection.sendPrompt({
      text: 'durable wins before ACP',
      clientMessageId: 'durable-first-client',
    });
    await durableFirstStarted;
    const durableFirstRow = {
      timestamp: '2026-08-23T10:03:05.000Z',
      method: 'session/update',
      params: {
        sessionId: durableFirstSession.id,
        _meta: { eventId: 'durable-first-event' },
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'durable wins before ACP' },
        },
      },
    };
    durableFirstTree.append(durableFirstRow);
    const freshHistoryInfo = structuredClone(durableFirstObserverInfo);
    const freshHistoryObserver = new GrokObserveConnection({
      session: durableFirstSession,
      info: freshHistoryInfo,
      replayCorrelations: durableFirstCorrelations,
    });
    const freshHistoryLive: AgentMessage[] = [];
    freshHistoryObserver.subscribe((message) => freshHistoryLive.push(message));
    const freshInitialHistory = await freshHistoryObserver.getHistory();
    check('a fresh Observe initial history can precede Drive correlation with the native key',
      freshInitialHistory.some((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === undefined
        && message.key?.startsWith('grok:') === true));
    const freshCaptureObserver = new GrokObserveConnection({
      session: durableFirstSession,
      info: structuredClone(durableFirstObserverInfo),
      replayCorrelations: durableFirstCorrelations,
    });
    const freshCaptureLive: AgentMessage[] = [];
    const freshCaptured: AgentMessage[] = [];
    freshCaptureObserver.subscribe((message) => freshCaptureLive.push(message));
    const freshCapture = await freshCaptureObserver.captureHistorySnapshot({
      accept: (message) => {
        freshCaptured.push(structuredClone(message));
        return true;
      },
    });
    check('a fresh Observe initial snapshot can precede Drive correlation with the native key',
      freshCapture !== undefined
        && freshCaptured.some((message) => message.type === 'user-message'
          && message.text === 'durable wins before ACP'
          && message.clientKey === undefined
          && message.key?.startsWith('grok:') === true));
    await (durableFirstObserver as unknown as { drain(): Promise<void> }).drain();
    const nativeRead = await within(nativeObserved);
    check('a distinct Observe can physically drain the durable-first row before Drive correlation exists',
      nativeRead !== 'timed out'
        && durableFirstObserverLive.some((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === undefined
        && message.key?.startsWith('grok:') === true),
      JSON.stringify(durableFirstObserverLive));
    notifyDurableFirstDrive?.();
    const durableFirstPhysical = await Promise.race([
      durableFirstObserved,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error('durable-first watcher did not publish before ACP injection')),
        2_000,
      )),
    ]);
    check('the Grok durable-first fixture observes the physical tail row before ACP injection',
      durableFirstPhysical.turnId?.startsWith(`grok:${durableFirstSession.id}:turn-line:`) === true,
      JSON.stringify(durableFirstPhysical));
    durableFirstInternal.acceptUpdate('session/update', durableFirstRow.params);
    releaseDurableFirst?.();
    await durableFirstSend;
    const durableFirstTransitions = durableFirstLive.filter(
      (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
        message.type === 'user-message' && message.clientKey === 'durable-first-client',
    );
    check('a durable-first Grok echo suppresses the later matching ACP user transition',
      durableFirstTransitions.filter((message) => message.queued === true).length === 1
        && durableFirstTransitions.filter((message) => message.queued === false).length === 1
        && durableFirstConnection.driving,
      JSON.stringify(durableFirstTransitions));
    check('late correlation invalidates the distinct observer identity before correlated recapture',
      durableFirstObserverLive.some((message) => message.type === 'history-reset')
        && freshHistoryLive.some((message) => message.type === 'history-reset')
        && freshCaptureLive.some((message) => message.type === 'history-reset'));
    const durableFirstObserverReplay = await durableFirstObserver.getHistory();
    check('the distinct observer recaptures exactly one durable-first row under the queued key/clientKey',
      durableFirstObserverReplay.filter((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP').length === 1
      && durableFirstObserverReplay.some((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === 'durable-first-client'
        && message.key === durableFirstPhysical.key));
    const freshHistoryReplay = await freshHistoryObserver.getHistory();
    const freshCapturedReplay: AgentMessage[] = [];
    await freshCaptureObserver.captureHistorySnapshot({
      accept: (message) => {
        freshCapturedReplay.push(structuredClone(message));
        return true;
      },
    });
    check('fresh history and snapshot observers recapture exactly one correlated durable-first row',
      freshHistoryReplay.filter((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === 'durable-first-client'
        && message.key === durableFirstPhysical.key).length === 1
      && freshCapturedReplay.filter((message) => message.type === 'user-message'
        && message.text === 'durable wins before ACP'
        && message.clientKey === 'durable-first-client'
        && message.key === durableFirstPhysical.key).length === 1);
    await freshHistoryObserver.close();
    await freshCaptureObserver.close();
    await durableFirstObserver.close();
    await durableFirstConnection.close();
  } finally {
    durableFirstTree.cleanup();
  }

  const splitAppendTree = buildGrokFixtureTree();
  try {
    const splitAppendSession = (await discoverGrokStore({ root: splitAppendTree.root }))[0]!;
    const splitAppendTransport = new FakeTransport();
    const splitAppendConnection = await GrokDriveConnection.fromTransport(
      splitAppendSession,
      driveInfo(splitAppendSession.id, splitAppendSession.cwd),
      splitAppendTransport,
    );
    let releaseSplit: (() => void) | undefined;
    let markSplit: (() => void) | undefined;
    const splitStarted = new Promise<void>((resolve) => { markSplit = resolve; });
    splitAppendTransport.onPrompt = async (params) => {
      const encoded = `${JSON.stringify({
        timestamp: '2026-08-23T10:03:10.000Z',
        method: 'session/update',
        params: {
          sessionId: splitAppendSession.id,
          _meta: { eventId: 'split-append-event', promptId: 'split-append-prompt' },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0]?.text },
        },
      })}\n`;
      const splitAt = Math.floor(encoded.length / 2);
      appendFileSync(splitAppendTree.updatesPath, encoded.slice(0, splitAt));
      markSplit?.();
      await new Promise<void>((resolve) => { releaseSplit = resolve; });
      appendFileSync(splitAppendTree.updatesPath, encoded.slice(splitAt));
      return { stopReason: 'end_turn' };
    };
    const splitSend = splitAppendConnection.sendPrompt({
      text: 'split append prompt',
      clientMessageId: 'split-append-client',
    });
    await splitStarted;
    const splitDuring = await splitAppendConnection.getHistory();
    check('an owned active turn defers an unterminated split append without releasing Drive',
      splitAppendConnection.driving
        && splitDuring.some((message) => message.type === 'user-message'
          && message.text === 'split append prompt'
          && message.queued === true));
    releaseSplit?.();
    await splitSend;
    const splitReplay = await splitAppendConnection.getHistory();
    const splitUsers = splitReplay.filter(
      (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
        message.type === 'user-message' && message.text === 'split append prompt',
    );
    check('completion of the split append preserves correlation and the writer',
      splitAppendConnection.driving
        && splitUsers.length === 1
        && splitUsers[0]?.clientKey === 'split-append-client'
        && splitUsers[0]?.queued === false,
      JSON.stringify(splitUsers));
    await splitAppendConnection.close();
  } finally {
    splitAppendTree.cleanup();
  }

  const recoverableTree = buildGrokFixtureTree();
  try {
    const recoverableSession = (await discoverGrokStore({ root: recoverableTree.root }))[0]!;
    const recoverableTransport = new FakeTransport();
    const recoverableConnection = await GrokDriveConnection.fromTransport(
      recoverableSession,
      driveInfo(recoverableSession.id, recoverableSession.cwd),
      recoverableTransport,
    );
    let promptNumber = 0;
    recoverableTransport.onPrompt = async (params) => {
      promptNumber += 1;
      const durableRow = {
        timestamp: `2026-08-23T10:03:${20 + promptNumber}.000Z`,
        method: 'session/update',
        params: {
          sessionId: recoverableSession.id,
          _meta: { eventId: `recoverable-event-${promptNumber}`, promptId: `recoverable-prompt-${promptNumber}` },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0]?.text },
        },
      };
      if (promptNumber === 1) {
        setTimeout(() => recoverableTree.append(durableRow), 80);
        throw new AcpRpcError(429, 'fixture backend quota exhausted');
      }
      recoverableTree.append(durableRow);
      return { stopReason: 'end_turn' };
    };
    await assert.rejects(
      recoverableConnection.sendPrompt({ text: 'rejected once', clientMessageId: 'recoverable-client-1' }),
      /quota exhausted/u,
    );
    const afterRejected = await recoverableConnection.getHistory();
    check('a correlated ACP backend rejection reconciles durable history without revoking Drive',
      recoverableConnection.driving
        && !recoverableTransport.closes.includes(true)
        && afterRejected.some((message) => message.type === 'user-message'
          && message.text === 'rejected once'
          && message.clientKey === 'recoverable-client-1'
          && message.queued === false));
    await recoverableConnection.sendPrompt({ text: 'accepted next', clientMessageId: 'recoverable-client-2' });
    const afterRetry = await recoverableConnection.getHistory();
    check('the same Grok writer accepts the prompt after a recoverable ACP rejection',
      recoverableConnection.driving
        && recoverableTransport.prompts.length === 2
        && afterRetry.some((message) => message.type === 'user-message'
          && message.text === 'accepted next'
          && message.clientKey === 'recoverable-client-2'
          && message.queued === false));
    await recoverableConnection.close();
  } finally {
    recoverableTree.cleanup();
  }

  // The installed v80 shape: a 429 rejects `session/prompt` after Grok has
  // already written the turn's `retry_state` rows and a `turn_completed`
  // carrying `stop_reason: "rate_limit"`. The drive published a notice and
  // `status: idle` and no terminal row, so the turn had no terminal state live
  // and one on reattach -- and the Stop that followed found no run summary to
  // settle against and timed out.
  const rejectedTerminalTree = buildGrokFixtureTree();
  try {
    const rejectedSession = (await discoverGrokStore({ root: rejectedTerminalTree.root }))[0]!;
    const rejectedTransport = new FakeTransport();
    const rejectedConnection = await GrokDriveConnection.fromTransport(
      rejectedSession,
      driveInfo(rejectedSession.id, rejectedSession.cwd),
      rejectedTransport,
    );
    const rejectedPromptId = 'rejected-prompt-988ae2bb';
    rejectedTransport.onPrompt = async (params) => {
      rejectedTerminalTree.append({
        timestamp: '2026-08-23T10:06:00.000Z',
        method: 'session/update',
        params: {
          sessionId: rejectedSession.id,
          _meta: { eventId: 'rejected-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
        },
      });
      rejectedTerminalTree.append({
        timestamp: '2026-08-23T10:06:01.000Z',
        method: 'session/update',
        params: {
          sessionId: rejectedSession.id,
          _meta: { eventId: 'rejected-retry' },
          update: {
            sessionUpdate: 'retry_state',
            type: 'exhausted',
            reason: 'API error (status 429 Too Many Requests): subscription:free-usage-exhausted',
          },
        },
      });
      rejectedTerminalTree.append({
        timestamp: '2026-08-23T10:06:02.000Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: rejectedSession.id,
          _meta: { eventId: 'rejected-terminal' },
          update: {
            sessionUpdate: 'turn_completed',
            prompt_id: rejectedPromptId,
            stop_reason: 'rate_limit',
            elapsed_ms: 2243,
          },
        },
      });
      throw new AcpRpcError(429, 'fixture free usage exhausted');
    };
    const rejectedLive: AgentMessage[] = [];
    rejectedConnection.subscribe((message) => rejectedLive.push(message));
    await assert.rejects(
      rejectedConnection.sendPrompt({ text: 'rate limited prompt', clientMessageId: 'rejected-client' }),
      /free usage exhausted/u,
    );
    const rejectedTurnId = `grok:${rejectedSession.id}:turn:${rejectedPromptId}`;
    const rejectedSummaries = terminalRuns(rejectedLive);
    const rejectedPromptRow = rejectedLive.filter((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.queued !== true).at(-1);
    check('a turn Grok rejected still reports the terminal state its log recorded',
      rejectedSummaries.length === 1
        && rejectedSummaries[0]?.status === 'error'
        && rejectedSummaries[0].turnId === rejectedTurnId
        && rejectedSummaries[0].userMessageKey === rejectedPromptRow?.key
        && rejectedPromptRow?.turnId === rejectedTurnId,
      JSON.stringify({ rejectedSummaries, rejectedPromptRow }));
    check('a rejected driven Grok turn opens its native terminal with one running frame and notifies once as failed',
      rejectedSummaries[0] !== undefined
        && pairedFirstTerminal(rejectedLive, rejectedSummaries[0].key)
        && runNotifications(rejectedLive).length === 1
        && runNotifications(rejectedLive)[0]?.status === 'error',
      JSON.stringify(runSummaries(rejectedLive)));
    check('a rejected Grok turn keeps its writer',
      rejectedConnection.driving && !rejectedTransport.closes.includes(true));
    await rejectedConnection.close();
  } finally {
    rejectedTerminalTree.cleanup();
  }

  const missingRejectedEchoTree = buildGrokFixtureTree();
  try {
    const missingRejectedEchoSession = (await discoverGrokStore({ root: missingRejectedEchoTree.root }))[0]!;
    const missingRejectedEchoTransport = new FakeTransport();
    const missingRejectedEchoConnection = await GrokDriveConnection.fromTransport(
      missingRejectedEchoSession,
      driveInfo(missingRejectedEchoSession.id, missingRejectedEchoSession.cwd),
      missingRejectedEchoTransport,
    );
    missingRejectedEchoTransport.onPrompt = async () => {
      throw new AcpRpcError(429, 'fixture rejection without durable echo');
    };
    await assert.rejects(
      missingRejectedEchoConnection.sendPrompt({ text: 'missing durable echo', clientMessageId: 'missing-echo-client' }),
      /rejection without durable echo/u,
    );
    check('a rejected prompt with no exact durable echo fails closed and keeps its pending correlation',
      !missingRejectedEchoConnection.driving
        && missingRejectedEchoTransport.closes.includes(true)
        && missingRejectedEchoConnection.getPending().some((message) => message.type === 'user-message'
          && message.text === 'missing durable echo'
          && message.clientKey === 'missing-echo-client'));
    await missingRejectedEchoConnection.close();
  } finally {
    missingRejectedEchoTree.cleanup();
  }

  const foreignRejectedEchoTree = buildGrokFixtureTree();
  try {
    const foreignRejectedEchoSession = (await discoverGrokStore({ root: foreignRejectedEchoTree.root }))[0]!;
    const foreignRejectedEchoTransport = new FakeTransport();
    const foreignRejectedEchoConnection = await GrokDriveConnection.fromTransport(
      foreignRejectedEchoSession,
      driveInfo(foreignRejectedEchoSession.id, foreignRejectedEchoSession.cwd),
      foreignRejectedEchoTransport,
    );
    foreignRejectedEchoTransport.onPrompt = async () => {
      foreignRejectedEchoTree.append({
        timestamp: '2026-08-23T10:03:40.000Z',
        method: 'session/update',
        params: {
          sessionId: foreignRejectedEchoSession.id,
          _meta: { eventId: 'foreign-rejected-event', promptId: 'foreign-rejected-prompt' },
          update: { sessionUpdate: 'user_message_chunk', content: 'foreign while rejected' },
        },
      });
      throw new AcpRpcError(429, 'fixture rejection with foreign append');
    };
    await assert.rejects(
      foreignRejectedEchoConnection.sendPrompt({ text: 'owned rejected prompt', clientMessageId: 'foreign-rejected-client' }),
      /rejection with foreign append/u,
    );
    check('foreign durable history during ACP rejection demotes without erasing the pending correlation',
      !foreignRejectedEchoConnection.driving
        && foreignRejectedEchoTransport.closes.includes(true)
        && foreignRejectedEchoConnection.getPending().some((message) => message.type === 'user-message'
          && message.text === 'owned rejected prompt'
          && message.clientKey === 'foreign-rejected-client'));
    await foreignRejectedEchoConnection.close();
  } finally {
    foreignRejectedEchoTree.cleanup();
  }

  const partialTree = buildGrokFixtureTree();
  try {
    appendFileSync(partialTree.updatesPath, '{"partial":');
    const partialSession = (await discoverGrokStore({ root: partialTree.root }))[0]!;
    const partialTransport = new FakeTransport();
    let partialRefused = false;
    try {
      await GrokDriveConnection.fromTransport(
        partialSession,
        driveInfo(partialSession.id, partialSession.cwd),
        partialTransport,
      );
    } catch { partialRefused = true; }
    check('Drive refuses and closes before claiming an unterminated pre-ownership record',
      partialRefused && partialTransport.closes.includes(true));
  } finally {
    partialTree.cleanup();
  }

  const postOwnershipPartialTree = buildGrokFixtureTree();
  try {
    const postOwnershipSession = (await discoverGrokStore({ root: postOwnershipPartialTree.root }))[0]!;
    const postOwnershipTransport = new FakeTransport();
    const postOwnershipConnection = await GrokDriveConnection.fromTransport(
      postOwnershipSession,
      driveInfo(postOwnershipSession.id, postOwnershipSession.cwd),
      postOwnershipTransport,
    );
    appendFileSync(postOwnershipPartialTree.updatesPath, '{"partial":');
    await postOwnershipConnection.getHistory();
    check('a new unterminated tail immediately demotes an established Drive connection',
      !postOwnershipConnection.driving && postOwnershipTransport.closes.includes(true));
    await postOwnershipConnection.close();
  } finally {
    postOwnershipPartialTree.cleanup();
  }

  const corruptTree = buildGrokFixtureTree();
  try {
    const corruptSession = (await discoverGrokStore({ root: corruptTree.root }))[0]!;
    const corruptTransport = new FakeTransport();
    const corruptConnection = await GrokDriveConnection.fromTransport(
      corruptSession,
      driveInfo(corruptSession.id, corruptSession.cwd),
      corruptTransport,
    );
    appendFileSync(corruptTree.updatesPath, 'not-json\n');
    const captureSink: HistorySnapshotSink = { accept: () => true };
    const corruptCapture = await corruptConnection.captureHistorySnapshot(captureSink);
    check('snapshot capture of a new malformed row immediately demotes an established Drive connection',
      corruptCapture === undefined
        && !corruptConnection.driving
        && corruptTransport.closes.includes(true));
    await corruptConnection.close();
  } finally {
    corruptTree.cleanup();
  }

  const preConfigureTree = buildGrokFixtureTree();
  try {
    const preConfigureSession = (await discoverGrokStore({ root: preConfigureTree.root }))[0]!;
    const preConfigureTransport = new FakeTransport();
    const preConfigureConnection = await GrokDriveConnection.fromTransport(
      preConfigureSession,
      driveInfo(preConfigureSession.id, preConfigureSession.cwd),
      preConfigureTransport,
    );
    preConfigureTree.append({
      timestamp: '2026-08-23T10:04:00.000Z',
      method: 'session/update',
      params: {
        sessionId: preConfigureSession.id,
        _meta: { eventId: 'foreign-before-configure', promptId: 'foreign-before-configure' },
        update: { sessionUpdate: 'user_message_chunk', content: 'foreign before configure' },
      },
    });
    let rejectedBeforeConfigure = false;
    try {
      await preConfigureConnection.sendPrompt({ text: 'must not configure', permissionMode: 'default' });
    } catch { rejectedBeforeConfigure = true; }
    check('prompt admission rechecks ownership before configuring or touching the ACP child',
      rejectedBeforeConfigure
        && preConfigureTransport.configurations.length === 0
        && preConfigureTransport.prompts.length === 0
        && !preConfigureConnection.driving,
      JSON.stringify({ configurations: preConfigureTransport.configurations, prompts: preConfigureTransport.prompts }));
    await preConfigureConnection.close();
  } finally {
    preConfigureTree.cleanup();
  }

  const fallbackSummaryTree = buildGrokFixtureTree();
  try {
    const fallbackSession = (await discoverGrokStore({ root: fallbackSummaryTree.root }))[0]!;
    const fallbackTransport = new FakeTransport();
    const fallbackCorrelations = new Map<string, GrokReplayCorrelation>();
    const fallbackTerminalSummaries = new TerminalSummaryRegistry<GrokTerminalSummary>();
    const storedSummaries: GrokTerminalSummary[] = [];
    fallbackTransport.onPrompt = async (params) => {
      const prompt = params.prompt[0]?.text ?? '';
      fallbackSummaryTree.append({
        timestamp: '2026-08-23T10:04:00.000Z',
        method: 'session/update',
        params: {
          sessionId: fallbackSession.id,
          _meta: { eventId: 'fallback-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } },
        },
      });
      fallbackSummaryTree.append({
        timestamp: '2026-08-23T10:04:01.000Z',
        method: 'session/update',
        params: {
          sessionId: fallbackSession.id,
          _meta: { eventId: 'fallback-answer' },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fallback answer' } },
        },
      });
      return { stopReason: 'end_turn' };
    };
    const fallbackConnection = await GrokDriveConnection.fromTransport(
      fallbackSession,
      driveInfo(fallbackSession.id, fallbackSession.cwd),
      fallbackTransport,
      {
        replayCorrelations: fallbackCorrelations,
        terminalSummaryRegistry: fallbackTerminalSummaries,
        onHistoryBoundary: (_identity, terminalSummary) => {
          if (terminalSummary) storedSummaries.push(structuredClone(terminalSummary));
        },
      },
    );
    const fallbackObserverInfo = driveInfo(fallbackSession.id, fallbackSession.cwd);
    fallbackObserverInfo.attachMode = 'observe';
    fallbackObserverInfo.control = {
      drive: { state: 'observing', supported: false },
      terminalSync: { supported: false, syncAvailable: false, active: false },
    };
    const fallbackObserver = new GrokObserveConnection({
      session: fallbackSession,
      info: fallbackObserverInfo,
      replayCorrelations: fallbackCorrelations,
      terminalSummaryRegistry: fallbackTerminalSummaries,
    });
    await fallbackObserver.getHistory();
    const fallbackObserverLive: AgentMessage[] = [];
    fallbackObserver.subscribe((message) => fallbackObserverLive.push(message));
    const fallbackLive: AgentMessage[] = [];
    fallbackConnection.subscribe((message) => fallbackLive.push(message));
    await fallbackConnection.sendPrompt({
      text: 'native log omits turn_completed',
      clientMessageId: 'fallback-client',
    });
    const fallbackHistory = await fallbackConnection.getHistory();
    const fallbackObserverHistory = await fallbackObserver.getHistory();
    const fallbackTerminal = fallbackHistory.filter((message) =>
      message.type === 'run-summary' && message.turnId === storedSummaries[0]?.turnId);
    check('ACP completion plus one settled durable Grok turn emits and stores one fallback run summary',
      storedSummaries.length === 1
        && storedSummaries[0]?.status === 'done'
        && fallbackTerminal.length === 1
        && terminalRuns(fallbackLive).filter((message) => message.key === storedSummaries[0]?.key).length === 1
        && fallbackObserverLive.some((message) => message.type === 'history-reset')
        && fallbackObserverHistory.filter((message) => message.type === 'run-summary'
          && message.key === storedSummaries[0]?.key).length === 1,
      JSON.stringify({ storedSummaries, fallbackTerminal, fallbackObserverLive, fallbackObserverHistory }));
    const fallbackKey = storedSummaries[0]?.key ?? '';
    check('a driven Grok turn closed by the ACP fallback opens that :acp-terminal key with one running frame first',
      fallbackKey.endsWith(':acp-terminal')
        && pairedFirstTerminal(fallbackLive, fallbackKey)
        && runNotifications(fallbackLive).length === 1
        && runNotifications(fallbackLive)[0]?.key === fallbackKey,
      JSON.stringify(runSummaries(fallbackLive)));

    // The filesystem watcher can already be draining when the explicit drain
    // below joins it. That method requests another pass but does not await the
    // existing pass; await the terminal publication this scenario observes.
    let completeLateTerminal!: () => void;
    const lateTerminal = new Promise<void>((resolve) => { completeLateTerminal = resolve; });
    const stopLateTerminal = fallbackConnection.subscribe((message) => {
      if (message.type === 'run-summary' && message.status !== 'running'
        && message.key.includes('fallback-native-complete')) completeLateTerminal();
    });
    fallbackSummaryTree.append({
      timestamp: '2026-08-23T10:04:02.000Z',
      method: '_x.ai/session/update',
      params: {
        sessionId: fallbackSession.id,
        _meta: { eventId: 'fallback-native-complete' },
        update: {
          sessionUpdate: 'turn_completed',
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 2 },
        },
      },
    });
    await (fallbackConnection as unknown as { drain(): Promise<void> }).drain();
    try { await within(lateTerminal); } finally { stopLateTerminal(); }
    const lateNativeLive = terminalRuns(fallbackLive).filter((message) =>
      message.key.includes('fallback-native-complete'));
    check('the late native terminal after an ACP fallback is published without reopening the settled turn',
      lateNativeLive.length === 1
        && runningRuns(fallbackLive).length === 1
        && runNotifications(fallbackLive).length === 1,
      JSON.stringify(runSummaries(fallbackLive)));
    const nativeLateHistory = await fallbackConnection.getHistory();
    check('an id-less late native Grok completion replaces its exact causal fallback',
      !nativeLateHistory.some((message) => message.type === 'run-summary'
        && message.key === storedSummaries[0]?.key)
        && nativeLateHistory.filter((message) => message.type === 'run-summary'
          && message.key?.includes('fallback-native-complete')).length === 1);

    const restartedHistory = await fallbackObserver.getHistory();
    check('a Grok Observe suppresses the stored fallback when its id-less native turn becomes terminal',
      restartedHistory.filter((message) => message.type === 'run-summary'
        && message.key?.includes('fallback-native-complete')).length === 1
        && !restartedHistory.some((message) => message.type === 'run-summary'
          && message.key === storedSummaries[0]?.key));
    await fallbackObserver.close();
    await fallbackConnection.close();
  } finally {
    fallbackSummaryTree.cleanup();
  }

  // The exact record shape the installed v79 Grok transcript has, read off
  // `updates.jsonl`: an id-less `user_message_chunk`, then rows carrying
  // `_meta.promptId`, then a `turn_completed` naming the prompt in
  // `update.prompt_id` and carrying the turn's ONLY token usage. Every earlier
  // fixture in this file omits the prompt id entirely, which is why the whole
  // divergence below went unmeasured here and had to be found on the wire.
  const nativeUsageTree = buildGrokFixtureTree();
  try {
    const usageSession = (await discoverGrokStore({ root: nativeUsageTree.root }))[0]!;
    const usagePromptId = 'usage-prompt-67962d4b';
    const usageTransport = new FakeTransport();
    const usageCorrelations = new Map<string, GrokReplayCorrelation>();
    const usageSummaries = new TerminalSummaryRegistry<GrokTerminalSummary>();
    usageTransport.onPrompt = async (params) => {
      const prompt = params.prompt[0]?.text ?? '';
      nativeUsageTree.append({
        timestamp: '2026-08-23T10:05:00.000Z',
        method: 'session/update',
        params: {
          sessionId: usageSession.id,
          _meta: { eventId: 'usage-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } },
        },
      });
      nativeUsageTree.append({
        timestamp: '2026-08-23T10:05:01.000Z',
        method: 'session/update',
        params: {
          sessionId: usageSession.id,
          _meta: { eventId: 'usage-answer', promptId: usagePromptId },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'usage answer' } },
        },
      });
      nativeUsageTree.append({
        timestamp: '2026-08-23T10:05:02.000Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: usageSession.id,
          _meta: { eventId: 'usage-terminal', promptId: usagePromptId },
          update: {
            sessionUpdate: 'turn_completed',
            prompt_id: usagePromptId,
            stop_reason: 'end_turn',
            usage: { inputTokens: 16067, outputTokens: 67, cachedReadTokens: 128 },
          },
        },
      });
      return { stopReason: 'end_turn' };
    };
    const usageStored: GrokTerminalSummary[] = [];
    const usageConnection = await GrokDriveConnection.fromTransport(
      usageSession,
      driveInfo(usageSession.id, usageSession.cwd),
      usageTransport,
      {
        replayCorrelations: usageCorrelations,
        terminalSummaryRegistry: usageSummaries,
        onHistoryBoundary: (_identity, terminalSummary) => {
          if (terminalSummary) usageStored.push(structuredClone(terminalSummary));
        },
      },
    );
    const usageLive: AgentMessage[] = [];
    usageConnection.subscribe((message) => usageLive.push(message));
    await usageConnection.sendPrompt({ text: 'usage prompt', clientMessageId: 'usage-client' });
    const usageLiveSummaries = terminalRuns(usageLive);
    const usageLiveUsers = usageLive.filter((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.queued !== true);
    const usageTurnId = `grok:${usageSession.id}:turn:${usagePromptId}`;
    // Before this, the drive published a synthesized `:acp-terminal` row instead
    // and Grok's own summary was swallowed: the settle read moves the tail cursor
    // past the line that carries it, so nothing else ever emits it, and the turn
    // published no attributable usage at all on the wire.
    check('a completed Grok turn publishes its native summary, tokens and all',
      usageLiveSummaries.length === 1
        && usageLiveSummaries[0]?.turnId === usageTurnId
        && usageLiveSummaries[0].key.includes('usage-terminal')
        && usageLiveSummaries[0].tokens?.input === 16067
        && usageLiveSummaries[0].tokens?.output === 67
        && usageLiveSummaries[0].tokens?.cacheRead === 128,
      JSON.stringify(usageLiveSummaries));
    check('a driven Grok turn opens its native :summary key with one running frame before the terminal',
      usageLiveSummaries[0] !== undefined
        && usageLiveSummaries[0].key.endsWith(':summary')
        && pairedFirstTerminal(usageLive, usageLiveSummaries[0].key)
        && runNotifications(usageLive).length === 1
        && runNotifications(usageLive)[0]?.status === 'done',
      JSON.stringify(runSummaries(usageLive)));
    const usagePromptKey = usageLiveUsers.at(-1)?.key;
    check('the summary names the key its prompt was emitted under, not the native one',
      typeof usagePromptKey === 'string'
        && usagePromptKey.startsWith('queued:grok:')
        && usageLiveSummaries[0]?.userMessageKey === usagePromptKey,
      JSON.stringify({ usagePromptKey, anchor: usageLiveSummaries[0]?.userMessageKey }));
    check('the prompt ends on the same turn as the summary that closes it',
      usageLiveUsers.at(-1)?.turnId === usageTurnId,
      JSON.stringify(usageLiveUsers.map((message) => ({ key: message.key, turnId: message.turnId }))));

    const usageObserver = new GrokObserveConnection({
      session: usageSession,
      info: { ...driveInfo(usageSession.id, usageSession.cwd), attachMode: 'observe' },
      replayCorrelations: usageCorrelations,
      terminalSummaryRegistry: usageSummaries,
    });
    const usageReplay = await usageObserver.getHistory();
    const replaySummary = usageReplay.find((message): message is Extract<AgentMessage, { type: 'run-summary' }> =>
      message.type === 'run-summary' && message.turnId === usageTurnId);
    const replayPrompt = usageReplay.find((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.text === 'usage prompt');
    check('a reattaching reader re-derives the same anchor, turn and usage',
      replaySummary?.userMessageKey === usagePromptKey
        && replayPrompt?.key === usagePromptKey
        && replayPrompt?.turnId === usageTurnId
        && replaySummary?.tokens?.input === 16067,
      JSON.stringify({ replaySummary, replayPrompt }));
    await usageObserver.close();
    await usageConnection.close();
  } finally {
    nativeUsageTree.cleanup();
  }

  const summaryRaceTree = buildGrokFixtureTree();
  try {
    const summaryRaceSession = (await discoverGrokStore({ root: summaryRaceTree.root }))[0]!;
    const expectedSummaryBoundary = await grokHistorySourceIdentity(summaryRaceSession);
    if (!expectedSummaryBoundary) throw new Error('missing Grok summary-race boundary');
    let summaryBoundaryInvalid = false;
    let summaryRaceMutated = false;
    const staleSummary: GrokTerminalSummary = {
      type: 'run-summary',
      key: 'stale-grok-terminal',
      turnId: 'stale-grok-turn',
      status: 'done',
      source: 'grok',
    };
    const summaryRaceObserver = new GrokObserveConnection({
      session: summaryRaceSession,
      info: {
        ...driveInfo(summaryRaceSession.id, summaryRaceSession.cwd),
        attachMode: 'observe',
      },
      expectedTerminalSummaryBoundary: expectedSummaryBoundary,
      terminalSummaries: [staleSummary],
      onTerminalSummaryBoundaryInvalid: () => { summaryBoundaryInvalid = true; },
      snapshotTestHook: () => {
        if (summaryRaceMutated) return;
        summaryRaceMutated = true;
        summaryRaceTree.append({
          timestamp: '2026-08-23T10:04:10.000Z',
          method: 'session/update',
          params: {
            sessionId: summaryRaceSession.id,
            _meta: { eventId: 'summary-race-foreign' },
            update: { sessionUpdate: 'user_message_chunk', content: 'foreign replacement' },
          },
        });
      },
    });
    const summaryRaceHistory = await summaryRaceObserver.getHistory();
    check('Grok drops stored terminal summaries when history changes before the first stable Observe read',
      summaryBoundaryInvalid
        && !summaryRaceHistory.some((message) => message.type === 'run-summary'
          && message.key === staleSummary.key));
    await summaryRaceObserver.close();
  } finally {
    summaryRaceTree.cleanup();
  }

  const nativeOnlyTurnTree = buildGrokFixtureTree();
  try {
    const nativeOnlySession = (await discoverGrokStore({ root: nativeOnlyTurnTree.root }))[0]!;
    const nativeAKey = `grok:${nativeOnlySession.id}:event:native-only-a-user`;
    nativeOnlyTurnTree.append({
      timestamp: '2026-08-23T10:04:20.000Z',
      method: 'session/update',
      params: {
        sessionId: nativeOnlySession.id,
        _meta: { eventId: 'native-only-a-user' },
        update: { sessionUpdate: 'user_message_chunk', content: 'stored fallback a' },
      },
    });
    nativeOnlyTurnTree.append({
      timestamp: '2026-08-23T10:04:21.000Z',
      method: 'session/update',
      params: {
        sessionId: nativeOnlySession.id,
        _meta: { eventId: 'native-only-a-answer' },
        update: { sessionUpdate: 'agent_message_chunk', content: 'a answer' },
      },
    });
    const nativeOnlyBoundary = await grokHistorySourceIdentity(nativeOnlySession);
    if (!nativeOnlyBoundary) throw new Error('missing native-only replay boundary');
    const storedA: GrokTerminalSummary = {
      type: 'run-summary',
      key: `${nativeAKey}:acp-terminal`,
      turnId: `grok:${nativeOnlySession.id}:turn-line:9`,
      userMessageKey: nativeAKey,
      status: 'done',
      source: 'grok',
    };
    const nativeOnlyObserver = new GrokObserveConnection({
      session: nativeOnlySession,
      info: { ...driveInfo(nativeOnlySession.id, nativeOnlySession.cwd), attachMode: 'observe' },
      expectedTerminalSummaryBoundary: nativeOnlyBoundary,
      terminalSummaries: [storedA],
    });
    await nativeOnlyObserver.getHistory();
    nativeOnlyTurnTree.append({
      timestamp: '2026-08-23T10:04:22.000Z',
      method: 'session/update',
      params: {
        sessionId: nativeOnlySession.id,
        _meta: { eventId: 'native-only-b-user' },
        update: { sessionUpdate: 'user_message_chunk', content: 'native-only b' },
      },
    });
    nativeOnlyTurnTree.append({
      timestamp: '2026-08-23T10:04:23.000Z',
      method: '_x.ai/session/update',
      params: {
        sessionId: nativeOnlySession.id,
        _meta: { eventId: 'native-only-b-terminal' },
        update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
      },
    });
    const nativeOnlyHistory = await nativeOnlyObserver.getHistory();
    check('a later native-only user keeps its id-less terminal from consuming an older stored Grok fallback',
      nativeOnlyHistory.filter((message) => message.type === 'run-summary'
        && message.key === storedA.key).length === 1
        && nativeOnlyHistory.some((message) => message.type === 'run-summary'
          && message.key?.includes('native-only-b-terminal')
          && message.userMessageKey === undefined
          && message.turnId !== storedA.turnId));
    await nativeOnlyObserver.close();
  } finally {
    nativeOnlyTurnTree.cleanup();
  }

  const delayedIdlessTree = buildGrokFixtureTree();
  try {
    const delayedSession = (await discoverGrokStore({ root: delayedIdlessTree.root }))[0]!;
    const delayedTransport = new FakeTransport();
    const delayedStored: GrokTerminalSummary[] = [];
    let turn = 'a';
    delayedTransport.onPrompt = async (params) => {
      const prompt = params.prompt[0]?.text ?? '';
      const event = turn;
      delayedIdlessTree.append({
        timestamp: event === 'a' ? '2026-08-23T10:05:00.000Z' : '2026-08-23T10:05:02.000Z',
        method: 'session/update',
        params: {
          sessionId: delayedSession.id,
          _meta: { eventId: `delayed-${event}-user` },
          update: { sessionUpdate: 'user_message_chunk', content: prompt },
        },
      });
      if (event === 'b') {
        delayedIdlessTree.append({
          timestamp: '2026-08-23T10:05:03.000Z',
          method: '_x.ai/session/update',
          params: {
            sessionId: delayedSession.id,
            _meta: { eventId: 'delayed-a-native-terminal' },
            update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
          },
        });
      }
      delayedIdlessTree.append({
        timestamp: event === 'a' ? '2026-08-23T10:05:01.000Z' : '2026-08-23T10:05:04.000Z',
        method: 'session/update',
        params: {
          sessionId: delayedSession.id,
          _meta: { eventId: `delayed-${event}-answer` },
          update: { sessionUpdate: 'agent_message_chunk', content: `${event} answer` },
        },
      });
      return { stopReason: 'end_turn' };
    };
    const delayedConnection = await GrokDriveConnection.fromTransport(
      delayedSession,
      driveInfo(delayedSession.id, delayedSession.cwd),
      delayedTransport,
      {
        onHistoryBoundary: (_identity, terminalSummary) => {
          if (terminalSummary) delayedStored.push(structuredClone(terminalSummary));
        },
      },
    );
    const delayedLive: AgentMessage[] = [];
    delayedConnection.subscribe((message) => delayedLive.push(message));
    await delayedConnection.sendPrompt({ text: 'turn a', clientMessageId: 'delayed-client-a' });
    const delayedLiveA = delayedLive.length;
    turn = 'b';
    await delayedConnection.sendPrompt({ text: 'turn b', clientMessageId: 'delayed-client-b' });
    const delayedHistory = await delayedConnection.getHistory();
    const delayedFallbacks = delayedHistory.filter(
      (message): message is Extract<AgentMessage, { type: 'run-summary' }> =>
      message.type === 'run-summary' && message.key?.endsWith(':acp-terminal'));
    // Each fallback must name the key of ITS OWN prompt -- and name it in the
    // form a reader holds, which is the key the row was emitted under, not the
    // native event key the row no longer carries.
    const delayedPromptKey = (text: string) => delayedHistory.find(
      (message): message is Extract<AgentMessage, { type: 'user-message' }> =>
        message.type === 'user-message' && message.text === text)?.key;
    check('a delayed id-less native terminal after the next user cannot steal that newer Grok turn',
      delayedStored.length === 2
        && delayedFallbacks.length === 2
        && delayedPromptKey('turn a') !== delayedPromptKey('turn b')
        && delayedFallbacks.some((message) => message.userMessageKey === delayedPromptKey('turn a'))
        && delayedFallbacks.some((message) => message.userMessageKey === delayedPromptKey('turn b'))
        && delayedHistory.some((message) => message.type === 'run-summary'
          && message.key?.includes('delayed-a-native-terminal')
          && message.userMessageKey === undefined
          && !delayedFallbacks.some((fallback) => fallback.turnId === message.turnId)),
      JSON.stringify({ delayedStored, delayedFallbacks }));
    const liveTurnA = delayedLive.slice(0, delayedLiveA);
    // The delayed id-less terminal belongs to turn a; if a drain wins the race it is published,
    // unpaired, inside turn b's slice.
    const liveTurnB = delayedLive.slice(delayedLiveA).filter((message) =>
      !(message.type === 'run-summary' && message.key.includes('delayed-a-native-terminal')));
    check('each of two serial driven Grok turns gets exactly one pairing, under its own terminal key',
      delayedStored.length === 2
        && pairedFirstTerminal(liveTurnA, delayedStored[0]!.key)
        && pairedFirstTerminal(liveTurnB, delayedStored[1]!.key)
        && delayedStored[0]!.key !== delayedStored[1]!.key
        && runNotifications(delayedLive).map((message) => message.key).join('|')
          === delayedStored.map((summary) => summary.key).join('|'),
      JSON.stringify(runSummaries(delayedLive)));
    await delayedConnection.close();
  } finally {
    delayedIdlessTree.cleanup();
  }

  // The broker notifies "turn finished" only for a live `running` followed by a terminal under the
  // same key. A driven turn's native terminal can reach the stream three ways before the settle read
  // does: ACP's own `turn_completed` notification, a tail drain of the durable line, and then the
  // settle itself. The pairing has to open the key once, ahead of every copy.
  const raceTree = buildGrokFixtureTree();
  try {
    const raceSession = (await discoverGrokStore({ root: raceTree.root }))[0]!;
    const raceTransport = new FakeTransport();
    const raceConnection = await GrokDriveConnection.fromTransport(
      raceSession,
      driveInfo(raceSession.id, raceSession.cwd),
      raceTransport,
      { replayCorrelations: new GrokReplayCorrelationRegistry() },
    );
    const raceInternal = raceConnection as unknown as InternalDrive & { drain(): Promise<void> };
    const racePromptId = 'race-prompt-5f1d';
    raceTransport.onPrompt = async (params) => {
      const rows = [
        {
          timestamp: '2026-08-23T10:07:00.000Z',
          method: 'session/update',
          params: {
            sessionId: raceSession.id,
            _meta: { eventId: 'race-user' },
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
          },
        },
        {
          timestamp: '2026-08-23T10:07:01.000Z',
          method: 'session/update',
          params: {
            sessionId: raceSession.id,
            _meta: { eventId: 'race-answer', promptId: racePromptId },
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'race answer' } },
          },
        },
        {
          timestamp: '2026-08-23T10:07:02.000Z',
          method: '_x.ai/session/update',
          params: {
            sessionId: raceSession.id,
            _meta: { eventId: 'race-terminal' },
            update: {
              sessionUpdate: 'turn_completed',
              prompt_id: racePromptId,
              stop_reason: 'end_turn',
              usage: { inputTokens: 9, outputTokens: 3 },
            },
          },
        },
      ];
      for (const row of rows) {
        raceInternal.acceptUpdate(row.method, row.params as AcpSessionUpdateParams);
        raceTree.append(row);
      }
      await raceInternal.drain();
      return { stopReason: 'end_turn' };
    };
    const raceLive: AgentMessage[] = [];
    raceConnection.subscribe((message) => raceLive.push(message));
    await raceConnection.sendPrompt({ text: 'race prompt', clientMessageId: 'race-client' });
    const raceKey = `grok:${raceSession.id}:event:race-terminal:summary`;
    const raceTerminals = terminalRuns(raceLive);
    check('a driven Grok terminal delivered by ACP, the tail drain and the settle read gets one running, ahead of all three',
      raceTerminals.length === 3
        && raceTerminals.every((message) => message.key === raceKey && message.status === 'done')
        && pairedFirstTerminal(raceLive, raceKey)
        && runNotifications(raceLive).length === 1
        && runNotifications(raceLive)[0]?.turnId === `grok:${raceSession.id}:turn:${racePromptId}`,
      JSON.stringify(runSummaries(raceLive)));
    const raceHistory = await raceConnection.getHistory();
    check('history never carries the live-only running frame',
      runningRuns(raceHistory).length === 0 && terminalRuns(raceHistory).some((message) => message.key === raceKey),
      JSON.stringify(runSummaries(raceHistory)));

    // A second driven turn on the same connection gets its own single pairing.
    const secondStart = raceLive.length;
    raceTransport.onPrompt = async (params) => {
      raceTree.append({
        timestamp: '2026-08-23T10:07:10.000Z',
        method: 'session/update',
        params: {
          sessionId: raceSession.id,
          _meta: { eventId: 'race-second-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
        },
      });
      raceTree.append({
        timestamp: '2026-08-23T10:07:11.000Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: raceSession.id,
          _meta: { eventId: 'race-second-terminal' },
          update: { sessionUpdate: 'turn_completed', prompt_id: 'race-second-prompt', stop_reason: 'end_turn' },
        },
      });
      return { stopReason: 'end_turn' };
    };
    await raceConnection.sendPrompt({ text: 'second race prompt', clientMessageId: 'race-client-2' });
    const secondKey = `grok:${raceSession.id}:event:race-second-terminal:summary`;
    check('the next driven turn opens only its own key, and the settled key is never reopened',
      pairedFirstTerminal(raceLive.slice(secondStart), secondKey)
        && runningRuns(raceLive).filter((message) => message.key === raceKey).length === 1
        && runNotifications(raceLive).map((message) => message.key).join('|') === `${raceKey}|${secondKey}`,
      JSON.stringify(runSummaries(raceLive)));

    // A later turn whose terminal reuses an already-published event id lands on a key whose
    // terminal the stream has already seen. Reopening it would make the broker treat a stale key
    // as a fresh run, so that turn stays unpaired.
    raceTransport.onPrompt = async (params) => {
      raceTree.append({
        timestamp: '2026-08-23T10:07:20.000Z',
        method: 'session/update',
        params: {
          sessionId: raceSession.id,
          _meta: { eventId: 'race-third-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
        },
      });
      raceTree.append({
        timestamp: '2026-08-23T10:07:21.000Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: raceSession.id,
          _meta: { eventId: 'race-terminal' },
          update: { sessionUpdate: 'turn_completed', prompt_id: 'race-third-prompt', stop_reason: 'end_turn' },
        },
      });
      return { stopReason: 'end_turn' };
    };
    const thirdStart = raceLive.length;
    await raceConnection.sendPrompt({ text: 'third race prompt', clientMessageId: 'race-client-3' });
    check('a terminal key already published live is never reopened by a later running',
      terminalRuns(raceLive.slice(thirdStart)).some((message) => message.key === raceKey)
        && runningRuns(raceLive.slice(thirdStart)).length === 0
        && runningRuns(raceLive).filter((message) => message.key === raceKey).length === 1,
      JSON.stringify(runSummaries(raceLive.slice(thirdStart))));
    await raceConnection.close();
  } finally {
    raceTree.cleanup();
  }

  // ACP can deliver `turn_completed` before Grok's durable line lands. The settle read then proves
  // the turn but finds no native terminal, so the drive also publishes its `:acp-terminal`
  // fallback. The running must still open the FIRST of the two -- the live native one ACP bound to
  // this prompt -- and the durable copy that lands later must not reopen it.
  const liveFirstTree = buildGrokFixtureTree();
  try {
    const liveFirstSession = (await discoverGrokStore({ root: liveFirstTree.root }))[0]!;
    const liveFirstTransport = new FakeTransport();
    const liveFirstConnection = await GrokDriveConnection.fromTransport(
      liveFirstSession,
      driveInfo(liveFirstSession.id, liveFirstSession.cwd),
      liveFirstTransport,
      { replayCorrelations: new GrokReplayCorrelationRegistry() },
    );
    const liveFirstInternal = liveFirstConnection as unknown as InternalDrive & { drain(): Promise<void> };
    const liveFirstPromptId = 'live-first-prompt-2c77';
    const liveFirstTerminalRow = {
      timestamp: '2026-08-23T10:08:02.000Z',
      method: '_x.ai/session/update',
      params: {
        sessionId: liveFirstSession.id,
        _meta: { eventId: 'live-first-terminal' },
        update: { sessionUpdate: 'turn_completed', prompt_id: liveFirstPromptId, stop_reason: 'end_turn' },
      },
    };
    liveFirstTransport.onPrompt = async (params) => {
      const rows = [
        {
          timestamp: '2026-08-23T10:08:00.000Z',
          method: 'session/update',
          params: {
            sessionId: liveFirstSession.id,
            _meta: { eventId: 'live-first-user' },
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
          },
        },
        {
          timestamp: '2026-08-23T10:08:01.000Z',
          method: 'session/update',
          params: {
            sessionId: liveFirstSession.id,
            _meta: { eventId: 'live-first-answer', promptId: liveFirstPromptId },
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live first answer' } },
          },
        },
      ];
      for (const row of rows) {
        liveFirstInternal.acceptUpdate(row.method, row.params as AcpSessionUpdateParams);
        liveFirstTree.append(row);
      }
      liveFirstInternal.acceptUpdate(liveFirstTerminalRow.method, liveFirstTerminalRow.params as AcpSessionUpdateParams);
      return { stopReason: 'end_turn' };
    };
    const liveFirstLive: AgentMessage[] = [];
    liveFirstConnection.subscribe((message) => liveFirstLive.push(message));
    await liveFirstConnection.sendPrompt({ text: 'live first prompt', clientMessageId: 'live-first-client' });
    const liveFirstKey = `grok:${liveFirstSession.id}:event:live-first-terminal:summary`;
    const liveFirstFallback = terminalRuns(liveFirstLive).find((message) => message.key.endsWith(':acp-terminal'));
    liveFirstTree.append(liveFirstTerminalRow);
    await liveFirstInternal.drain();
    check('a live native terminal that beats its durable line is the one the running opens, not the later fallback',
      liveFirstFallback !== undefined
        && terminalRuns(liveFirstLive).filter((message) => message.key === liveFirstKey).length === 2
        && pairedFirstTerminal(liveFirstLive, liveFirstKey)
        && runNotifications(liveFirstLive).map((message) => message.key).join('|') === liveFirstKey,
      JSON.stringify(runSummaries(liveFirstLive)));
    await liveFirstConnection.close();
  } finally {
    liveFirstTree.cleanup();
  }

  // Nothing this connection did not start and watch run may open a run. A terminal that reaches an
  // idle drive (tail catch-up or a stray ACP frame), an Observe tail, or an unprimed first drain
  // is published as it always was, and stays silent.
  const catchUpTree = buildGrokFixtureTree();
  try {
    const catchUpSession = (await discoverGrokStore({ root: catchUpTree.root }))[0]!;
    const catchUpTransport = new FakeTransport();
    const catchUpConnection = await GrokDriveConnection.fromTransport(
      catchUpSession,
      driveInfo(catchUpSession.id, catchUpSession.cwd),
      catchUpTransport,
    );
    const catchUpInternal = catchUpConnection as unknown as InternalDrive & { drain(): Promise<void> };
    const catchUpLive: AgentMessage[] = [];
    catchUpConnection.subscribe((message) => catchUpLive.push(message));
    catchUpTree.append({
      timestamp: '2026-08-23T10:09:00.000Z',
      method: '_x.ai/session/update',
      params: {
        sessionId: catchUpSession.id,
        _meta: { eventId: 'catch-up-terminal' },
        update: { sessionUpdate: 'turn_completed', prompt_id: 'catch-up-prompt', stop_reason: 'end_turn' },
      },
    });
    await catchUpInternal.drain();
    catchUpInternal.acceptUpdate('_x.ai/session/update', {
      sessionId: catchUpSession.id,
      _meta: { eventId: 'stray-live-terminal' },
      update: { sessionUpdate: 'turn_completed', prompt_id: 'stray-prompt', stop_reason: 'end_turn' },
    } as AcpSessionUpdateParams);
    check('a terminal reaching an idle drive by catch-up or a stray ACP frame never opens a run',
      terminalRuns(catchUpLive).some((message) => message.key.includes('catch-up-terminal'))
        && terminalRuns(catchUpLive).some((message) => message.key.includes('stray-live-terminal'))
        && runningRuns(catchUpLive).length === 0
        && runNotifications(catchUpLive).length === 0
        && catchUpConnection.driving,
      JSON.stringify(runSummaries(catchUpLive)));
    await catchUpConnection.close();

    const observeOnlyInfo = { ...driveInfo(catchUpSession.id, catchUpSession.cwd), attachMode: 'observe' as const };
    const primedObserver = new GrokObserveConnection({ session: catchUpSession, info: structuredClone(observeOnlyInfo) });
    await primedObserver.getHistory();
    const primedObserverLive: AgentMessage[] = [];
    primedObserver.subscribe((message) => primedObserverLive.push(message));
    const unprimedObserver = new GrokObserveConnection({ session: catchUpSession, info: structuredClone(observeOnlyInfo) });
    const unprimedObserverLive: AgentMessage[] = [];
    unprimedObserver.subscribe((message) => unprimedObserverLive.push(message));
    catchUpTree.append({
      timestamp: '2026-08-23T10:09:10.000Z',
      method: 'session/update',
      params: {
        sessionId: catchUpSession.id,
        _meta: { eventId: 'terminal-typed-user' },
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'typed in the Grok terminal' } },
      },
    });
    catchUpTree.append({
      timestamp: '2026-08-23T10:09:11.000Z',
      method: '_x.ai/session/update',
      params: {
        sessionId: catchUpSession.id,
        _meta: { eventId: 'terminal-typed-terminal' },
        update: { sessionUpdate: 'turn_completed', prompt_id: 'terminal-typed-prompt', stop_reason: 'end_turn' },
      },
    });
    await (primedObserver as unknown as { drain(): Promise<void> }).drain();
    await (unprimedObserver as unknown as { drain(): Promise<void> }).drain();
    check('Observe tails and an unprimed first drain publish no running for a turn they only read',
      terminalRuns(primedObserverLive).some((message) => message.key.includes('terminal-typed-terminal'))
        && runningRuns(primedObserverLive).length === 0
        && runSummaries(unprimedObserverLive).length === 0,
      JSON.stringify({ primed: runSummaries(primedObserverLive), unprimed: runSummaries(unprimedObserverLive) }));
    await primedObserver.close();
    await unprimedObserver.close();
  } finally {
    catchUpTree.cleanup();
  }

  // A terminal held for the owned turn describes the history it was read from. When that history is
  // rewritten mid-turn, the reader reloads without it, the turn is no longer provable, and neither
  // the stale terminal nor a running may follow the reset.
  const heldRewriteTree = buildGrokFixtureTree();
  try {
    const heldRewriteSession = (await discoverGrokStore({ root: heldRewriteTree.root }))[0]!;
    const heldRewriteTransport = new FakeTransport();
    const heldRewriteConnection = await GrokDriveConnection.fromTransport(
      heldRewriteSession,
      driveInfo(heldRewriteSession.id, heldRewriteSession.cwd),
      heldRewriteTransport,
    );
    const heldRewriteInternal = heldRewriteConnection as unknown as { drain(): Promise<void> };
    heldRewriteTransport.onPrompt = async (params) => {
      heldRewriteTree.append({
        timestamp: '2026-08-23T10:10:00.000Z',
        method: 'session/update',
        params: {
          sessionId: heldRewriteSession.id,
          _meta: { eventId: 'held-rewrite-user' },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: params.prompt[0]?.text } },
        },
      });
      heldRewriteTree.append({
        timestamp: '2026-08-23T10:10:01.000Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: heldRewriteSession.id,
          _meta: { eventId: 'held-rewrite-terminal' },
          update: { sessionUpdate: 'turn_completed', prompt_id: 'held-rewrite-prompt', stop_reason: 'end_turn' },
        },
      });
      await heldRewriteInternal.drain();
      const rewritten = structuredClone(heldRewriteTree.rows);
      const opening = rewritten[0]?.params as { update?: { content?: { text?: string } } } | undefined;
      if (opening?.update?.content) opening.update.content.text = 'rewritten opening prompt';
      heldRewriteTree.writeRows(rewritten);
      await heldRewriteInternal.drain();
      return { stopReason: 'end_turn' };
    };
    const heldRewriteLive: AgentMessage[] = [];
    heldRewriteConnection.subscribe((message) => heldRewriteLive.push(message));
    let heldRewriteRejected = false;
    try {
      await heldRewriteConnection.sendPrompt({ text: 'held across a rewrite', clientMessageId: 'held-rewrite-client' });
    } catch { heldRewriteRejected = true; }
    const resetIndex = heldRewriteLive.findIndex((message) => message.type === 'history-reset');
    check('a mid-turn history rewrite drops the held terminal and opens no run',
      heldRewriteRejected
        && resetIndex >= 0
        && !heldRewriteConnection.driving
        && runningRuns(heldRewriteLive).length === 0
        && runSummaries(heldRewriteLive.slice(resetIndex)).length === 0,
      JSON.stringify(heldRewriteLive.map((message) => message.type === 'run-summary'
        ? `${message.type}:${message.status}:${message.key}` : message.type)));
    await heldRewriteConnection.close();
  } finally {
    heldRewriteTree.cleanup();
  }

  const replacedTree = buildGrokFixtureTree();
  try {
    const replacedSession = (await discoverGrokStore({ root: replacedTree.root }))[0]!;
    const observerInfo = driveInfo(replacedSession.id, replacedSession.cwd);
    observerInfo.attachMode = 'observe';
    const replacedObserver = new GrokObserveConnection({ session: replacedSession, info: observerInfo });
    await replacedObserver.getHistory();
    const observed: AgentMessage[] = [];
    replacedObserver.subscribe((message) => observed.push(message));
    const replacedTransport = new FakeTransport();
    const replacedDrive = await GrokDriveConnection.fromTransport(
      replacedSession,
      driveInfo(replacedSession.id, replacedSession.cwd),
      replacedTransport,
    );
    const driven: AgentMessage[] = [];
    replacedDrive.subscribe((message) => driven.push(message));
    await Bun.sleep(50);
    // The same bytes, written aside and renamed over the log: Bun reports only the temporary name.
    writeFileSync(`${replacedTree.updatesPath}.tmp`, readFileSync(replacedTree.updatesPath));
    renameSync(`${replacedTree.updatesPath}.tmp`, replacedTree.updatesPath);
    for (let attempt = 0; attempt < 300 && (replacedDrive.driving
      || !observed.some((message) => message.type === 'history-reset')); attempt += 1) await Bun.sleep(10);
    // Past the tail debounce: a second reset for the same replacement would have arrived by now.
    await Bun.sleep(300);
    check('a log renamed over between turns resets Observe once and demotes Drive before any prompt',
      observed.filter((message) => message.type === 'history-reset').length === 1
        && !replacedDrive.driving
        && replacedTransport.closes.includes(true)
        && replacedTransport.prompts.length === 0
        && driven.some((message) => message.type === 'notice' && message.message.includes('read-only')),
      JSON.stringify({ observed: observed.map((message) => message.type), driven: driven.map((message) => message.type) }));
    await replacedObserver.close();
    await replacedDrive.close();
  } finally {
    replacedTree.cleanup();
  }

  const settledFirstTree = buildGrokFixtureTree();
  try {
    const settledSession = (await discoverGrokStore({ root: settledFirstTree.root }))[0]!;
    const settledTransport = new FakeTransport();
    const settledConnection = await GrokDriveConnection.fromTransport(
      settledSession,
      driveInfo(settledSession.id, settledSession.cwd),
      settledTransport,
    );
    const settledLive: AgentMessage[] = [];
    settledConnection.subscribe((message) => settledLive.push(message));
    settledTransport.onPrompt = async (params) => {
      // The whole turn is durable before ACP answers, well inside the tail's debounce: the
      // turn's own settle read is the first read of the echo.
      const turn = { promptId: 'settled-prompt' };
      settledFirstTree.append({
        timestamp: '2026-08-23T10:06:00.000Z',
        method: 'session/update',
        params: {
          sessionId: settledSession.id,
          _meta: { eventId: 'settled-user', ...turn },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0] },
        },
      });
      settledFirstTree.append({
        timestamp: '2026-08-23T10:06:00.100Z',
        method: 'session/update',
        params: {
          sessionId: settledSession.id,
          _meta: { eventId: 'settled-answer', ...turn },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'settled answer' } },
        },
      });
      settledFirstTree.append({
        timestamp: '2026-08-23T10:06:00.200Z',
        method: '_x.ai/session/update',
        params: {
          sessionId: settledSession.id,
          _meta: { eventId: 'settled-done', ...turn },
          update: { sessionUpdate: 'turn_completed', prompt_id: 'settled-prompt', stop_reason: 'end_turn' },
        },
      });
      return { stopReason: 'end_turn' };
    };
    await settledConnection.sendPrompt({ text: 'settled before the tail', clientMessageId: 'settled-client' });
    const ownRows = () => settledLive.filter((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message' && message.clientKey === 'settled-client');
    const atSettle = ownRows();
    // Past the tail's debounce: the drain that follows finds nothing left to publish.
    await Bun.sleep(300);
    const afterTail = ownRows();
    check('a turn durable before the tail first reads it still takes the sender\'s row out of the queue live, once',
      atSettle.length === 2
        && atSettle[0]?.queued === true
        && atSettle[1]?.queued === false
        && atSettle[1]?.key === atSettle[0]?.key
        && afterTail.length === 2
        && settledConnection.driving,
      JSON.stringify({ atSettle, afterTail }));
    await settledConnection.close();
  } finally {
    settledFirstTree.cleanup();
  }

  const stopTree = buildGrokFixtureTree();
  try {
    const stopSession = (await discoverGrokStore({ root: stopTree.root }))[0]!;
    const stopTransport = new FakeTransport();
    const stopConnection = await GrokDriveConnection.fromTransport(
      stopSession,
      driveInfo(stopSession.id, stopSession.cwd),
      stopTransport,
    );
    let releaseActive: (() => void) | undefined;
    let markActive: (() => void) | undefined;
    const activeStarted = new Promise<void>((resolve) => { markActive = resolve; });
    stopTransport.onPrompt = async (params) => {
      markActive?.();
      await new Promise<void>((resolve) => { releaseActive = resolve; });
      stopTree.append({
        timestamp: '2026-08-23T10:05:00.000Z',
        method: 'session/update',
        params: {
          sessionId: stopSession.id,
          _meta: { eventId: 'cancelled-active', promptId: 'cancelled-active' },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0]?.text },
        },
      });
      return { stopReason: 'cancelled' };
    };
    const active = stopConnection.sendPrompt({ text: 'active before stop' });
    await activeStarted;
    const queued = stopConnection.sendPrompt({ text: 'queued before stop' });
    stopConnection.cancel();
    releaseActive?.();
    await Promise.all([active, queued]);
    check('Stop cancels the active turn and fences every already-queued prompt from native delivery',
      stopTransport.cancels.includes(stopSession.id)
        && stopTransport.prompts.length === 1
        && stopTransport.prompts[0]?.prompt[0]?.text === 'active before stop'
        && stopConnection.getPending().every((message) => message.type !== 'user-message'),
      JSON.stringify({ prompts: stopTransport.prompts, pending: stopConnection.getPending() }));
    await stopConnection.close();
  } finally {
    stopTree.cleanup();
  }

  // The Stop action: Grok lists no stop command, so the adapter offers ACP `session/cancel` as one
  // (conformance C12 drives it through a broker). Here: the catalog, the settled cancelled turn that
  // keeps Drive, and the fail-closed bound when the stopped prompt never answers.
  const stopActionTree = buildGrokFixtureTree();
  try {
    const session = (await discoverGrokStore({ root: stopActionTree.root }))[0]!;
    const transport = new FakeTransport();
    const connection = await GrokDriveConnection.fromTransport(
      session,
      driveInfo(session.id, session.cwd),
      transport,
      { stopSettleMs: 50 },
    );
    const commands = await connection.listCommands();
    check('Stop is offered as an action ahead of the native ACP catalog',
      commands[0]?.name === 'stop' && commands[0]?.kind === 'action'
        && commands.some((command) => command.name === 'compact')
        && commands.filter((command) => command.name === 'stop').length === 1,
      JSON.stringify(commands));
    const live: AgentMessage[] = [];
    connection.subscribe((message) => live.push(message));
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let answer: ((result: AcpSessionPromptResult) => void) | undefined;
    transport.onPrompt = (params) => {
      stopActionTree.append({
        timestamp: '2026-08-23T10:06:00.000Z',
        method: 'session/update',
        params: {
          sessionId: session.id,
          _meta: { eventId: 'stop-action-user', promptId: 'stop-action' },
          update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0] },
        },
      });
      started?.();
      return new Promise<AcpSessionPromptResult>((resolve) => { answer = resolve; });
    };
    const turn = connection.sendPrompt({ text: 'a long turn' }).then(() => 'answered');
    await running;
    transport.onCancel = () => answer?.({ stopReason: 'cancelled' });
    const result = await connection.runCommand('stop');
    const settled = await within(turn);
    check('Stop cancels the running turn natively and acknowledges the request',
      settled === 'answered'
        && transport.cancels.filter((id) => id === session.id).length === 1
        && (result as { notice?: string } | undefined)?.notice === 'Stop requested.',
      JSON.stringify({ settled, cancels: transport.cancels, result }));
    // Unblock a turn the Stop never reached, so the suite goes on to report it.
    answer?.({ stopReason: 'end_turn' });
    // Past the fail-closed bound: a turn that DID answer its Stop is never demoted afterwards.
    await new Promise((resolve) => setTimeout(resolve, 150));
    check('the stopped turn closes as a cancelled run and Drive stays',
      terminalRuns(live).some((run) => run.status === 'cancelled')
        && connection.driving
        && !live.some((message) => message.type === 'notice' && /read-only/.test(message.message)),
      JSON.stringify({ runs: runSummaries(live), driving: connection.driving }));
    transport.onPrompt = undefined;
    transport.onCancel = undefined;
    await connection.close();
    await assert.rejects(connection.runCommand('stop'), /read-only/u);
    check('Stop on a closed connection is refused before touching native state',
      transport.cancels.filter((id) => id === session.id).length === 1);
  } finally {
    stopActionTree.cleanup();
  }

  const stuckStopTree = buildGrokFixtureTree();
  try {
    const session = (await discoverGrokStore({ root: stuckStopTree.root }))[0]!;
    const transport = new FakeTransport();
    const connection = await GrokDriveConnection.fromTransport(
      session,
      driveInfo(session.id, session.cwd),
      transport,
      { stopSettleMs: 50 },
    );
    const live: AgentMessage[] = [];
    connection.subscribe((message) => live.push(message));
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let fail: ((error: Error) => void) | undefined;
    transport.onPrompt = () => {
      started?.();
      // Grok never answers the cancelled prompt; only the forced close ends the call.
      return new Promise<AcpSessionPromptResult>((_resolve, reject) => { fail = reject; });
    };
    transport.onClose = () => fail?.(new Error('Grok ACP child exited'));
    const turn = connection.sendPrompt({ text: 'a turn that ignores cancel' }).then(() => 'answered', () => 'failed');
    await running;
    await connection.runCommand('stop');
    const outcome = await within(turn);
    if (outcome === 'timed out') fail?.(new Error('released by the test after the Stop bound did not fire'));
    const notice = live.find((message) => message.type === 'notice' && /did not end the turn/.test(message.message));
    check('a stopped turn that never answers fails closed: demoted, read-only, with a notice saying why',
      outcome === 'failed'
        && !connection.driving
        && transport.closes.includes(true)
        && notice?.type === 'notice' && /within 1 second of Stop\. This connection is now read-only\./.test(notice.message),
      JSON.stringify({ outcome, driving: connection.driving, closes: transport.closes, notices: live.filter((m) => m.type === 'notice') }));
    await connection.close();
  } finally {
    stuckStopTree.cleanup();
  }

  const lateStopTree = buildGrokFixtureTree();
  try {
    const session = (await discoverGrokStore({ root: lateStopTree.root }))[0]!;
    const transport = new FakeTransport();
    const connection = await GrokDriveConnection.fromTransport(session, driveInfo(session.id, session.cwd), transport);
    // The model label is read after the last admission check: hold that read, and Stop inside it.
    let catalogRead: (() => void) | undefined;
    const catalogReached = new Promise<void>((resolve) => { catalogRead = resolve; });
    let releaseCatalog: (() => void) | undefined;
    transport.listModels = () => {
      catalogRead?.();
      return new Promise<ModelOption[]>((resolve) => { releaseCatalog = () => resolve(transport.models); });
    };
    const turn = connection.sendPrompt({ text: 'stopped while its model label is read', model: { providerID: 'xai', modelID: 'grok-4.6' } });
    await catalogReached;
    await connection.runCommand('stop');
    releaseCatalog?.();
    await within(turn.catch(() => undefined));
    check('a Stop that lands while the prompt reads its model label keeps that prompt from Grok',
      transport.prompts.length === 0 && connection.driving
        && connection.getPending().every((message) => message.type !== 'user-message'),
      JSON.stringify({ prompts: transport.prompts, pending: connection.getPending() }));
    await connection.close();
  } finally {
    lateStopTree.cleanup();
  }
} finally {
  tree.cleanup();
}

// A write inside watcher replacement cannot be scheduled deterministically
// through the wire journey. Use the existing watchFactory seam for this gap;
// conformance still exercises real rename/append delivery through WebSockets.
const watcherGapTree = buildGrokFixtureTree();
let watcherGapConnection: GrokObserveConnection | undefined;
let watcherGapDeadline: ReturnType<typeof setTimeout> | undefined;
try {
  const session = (await discoverGrokStore({ root: watcherGapTree.root }))[0]!;
  const watchers: EventEmitter[] = [];
  const live: AgentMessage[] = [];
  let priorClosed = false;
  let delivered: (() => void) | undefined;
  const arrived = new Promise<boolean>((resolve) => {
    delivered = () => resolve(true);
    watcherGapDeadline = setTimeout(() => resolve(false), 5_000);
  });
  watcherGapConnection = new GrokObserveConnection({
    session,
    info: { ...driveInfo(session.id, session.cwd), attachMode: 'observe' },
    watchFactory: (() => {
      const watcher = Object.assign(new EventEmitter(), {
        close() { priorClosed = true; },
      });
      if (watchers.length === 1) {
        assert(priorClosed, 'the previous watcher must be closed');
        watcherGapTree.append({
          timestamp: '2026-08-23T10:20:00.000Z',
          method: 'session/update',
          params: {
            sessionId: session.id,
            _meta: { eventId: 'watcher-gap-answer' },
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'answer written during watcher replacement' },
            },
          },
        });
        // Neither watcher delivers a filesystem event for this write.
      }
      watchers.push(watcher);
      return watcher as unknown as FSWatcher;
    }) as typeof watch,
  });
  await watcherGapConnection.getHistory();
  watcherGapConnection.subscribe((message) => {
    live.push(message);
    if (message.type === 'model-output'
      && (message.text ?? message.delta) === 'answer written during watcher replacement') delivered?.();
  });
  watchers[0]!.emit('error', new Error('controlled watcher replacement'));
  const received = await arrived;
  check('watcher replacement delivers an append from the unwatched gap exactly once',
    received && watchers.length === 2 && live.filter((message) => message.type === 'model-output'
      && (message.text ?? message.delta) === 'answer written during watcher replacement').length === 1);
} finally {
  clearTimeout(watcherGapDeadline);
  await watcherGapConnection?.close();
  watcherGapTree.cleanup();
}

// Grok 1.0.106's catalogue as initialize states it (a 2026-12-10 capture, scrubbed into
// fixtures/grok-1.0.106/model-state.json): its hosted models, a custom model with
// `context_window = 131072`, and one with none, for which Grok states its 200000 default.
{
  const modelState = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'grok-1.0.106', 'model-state.json'), 'utf8'));
  const windows = parseGrokModelCatalog(modelState).map((model) => `${model.modelID}=${model.contextWindow ?? '-'}`);
  const unstated = parseGrokModelCatalog({ availableModels: [
    { modelId: 'a', name: 'A' },
    { modelId: 'b', name: 'B', _meta: { totalContextTokens: -1 } },
    { modelId: 'c', name: 'C', _meta: { totalContextTokens: 1.5 } },
    { modelId: 'd', name: 'D', _meta: { totalContextTokens: '500000' } },
  ] });
  check('each model\'s context window is the one Grok\'s catalogue states for it',
    windows.join() === 'grok-4.6=500000,grok-4.5=500000,fixture=131072,fixture-nowin=200000',
    windows.join());
  check('a model whose window is missing or not a positive whole number has none',
    unstated.length === 4 && unstated.every((model) => model.contextWindow === undefined),
    JSON.stringify(unstated));
}

// Images and files sent with a prompt, as ACP content blocks after its text.
const attachTree = buildGrokFixtureTree();
let attachConnection: GrokDriveConnection | undefined;
try {
  const attachSession = (await discoverGrokStore({ root: attachTree.root }))[0]!;
  const attachTransport = new FakeTransport();
  attachConnection = await GrokDriveConnection.fromTransport(attachSession, driveInfo(attachSession.id, attachSession.cwd), attachTransport);
  const inbox = join(attachSession.cwd, '.cosyncing', 'inbox');
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, 'notes.txt'), 'staged notes\n');
  writeFileSync(join(inbox, 'shot.png'), Buffer.from('png bytes'));
  writeFileSync(join(attachTree.root, 'outside.txt'), 'not staged\n');
  let outsideRefused = false;
  try {
    await attachConnection.sendPrompt({
      text: 'outside',
      files: [{ name: 'outside.txt', mimeType: 'text/plain', brokerPath: join(attachTree.root, 'outside.txt') }],
    });
  } catch { outsideRefused = true; }
  check('a file from outside the workspace inbox is refused before anything is sent',
    outsideRefused && attachTransport.prompts.length === 0 && attachConnection.getPending().length === 0);
  let started: (() => void) | undefined;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  attachTransport.onPrompt = () => {
    started?.();
    return new Promise<AcpSessionPromptResult>(() => undefined);
  };
  const attachSend = attachConnection.sendPrompt({
    text: 'look at these',
    images: [{ data: 'aW1hZ2U=', mimeType: 'image/png', name: 'pasted.png' }],
    files: [
      { name: 'notes.txt', mimeType: 'text/plain', brokerPath: join(inbox, 'notes.txt') },
      { name: 'shot.png', mimeType: 'image/png', brokerPath: join(inbox, 'shot.png') },
    ],
  });
  attachSend.catch(() => undefined);
  await within(sent, 2_000);
  const blocks = (attachTransport.prompts[0]?.prompt ?? []) as Array<Record<string, unknown>>;
  check('the prompt goes as its text, then each image inline and each other file as a link to its staged copy',
    JSON.stringify(blocks) === JSON.stringify([
      { type: 'text', text: 'look at these' },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
      { type: 'resource_link', uri: pathToFileURL(join(inbox, 'notes.txt')).href, name: 'notes.txt', mimeType: 'text/plain' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('png bytes').toString('base64') },
    ]),
    JSON.stringify(blocks));
  check('the queued row counts the images sent with it',
    attachConnection.getPending().some((message) => message.type === 'user-message'
      && message.text === 'look at these' && message.imageCount === 2),
    JSON.stringify(attachConnection.getPending()));
} finally {
  await attachConnection?.close();
  attachTree.cleanup();
}

// A child that did not advertise image input (`promptCapabilities.image` not true) gets no image.
const noImageTree = buildGrokFixtureTree();
let noImageConnection: GrokDriveConnection | undefined;
try {
  const noImageSession = (await discoverGrokStore({ root: noImageTree.root }))[0]!;
  const noImageTransport = new FakeTransport();
  noImageTransport.promptCapabilities = { ...CAPTURED_PROMPT_CAPABILITIES, image: false };
  noImageConnection = await GrokDriveConnection.fromTransport(noImageSession, driveInfo(noImageSession.id, noImageSession.cwd), noImageTransport);
  const noImageLive: AgentMessage[] = [];
  noImageConnection.subscribe((message) => noImageLive.push(message));
  let refusal = '';
  try {
    await noImageConnection.sendPrompt({ text: 'look', images: [{ data: 'aW1hZ2U=', mimeType: 'image/png', name: 'pasted.png' }] });
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  check('an image prompt to a child that did not advertise images is refused with the reason, and nothing is sent',
    /did not advertise image input/.test(refusal)
      && noImageTransport.prompts.length === 0
      && noImageConnection.getPending().length === 0
      && noImageLive.some((message) => message.type === 'history-reset')
      && noImageConnection.driving,
    JSON.stringify({ refusal, prompts: noImageTransport.prompts, pending: noImageConnection.getPending() }));
  const noImageInbox = join(noImageSession.cwd, '.cosyncing', 'inbox');
  mkdirSync(noImageInbox, { recursive: true });
  writeFileSync(join(noImageInbox, 'notes.txt'), 'staged notes\n');
  noImageTransport.onPrompt = () => new Promise<AcpSessionPromptResult>(() => undefined);
  const fileSend = noImageConnection.sendPrompt({
    text: 'a file instead',
    files: [{ name: 'notes.txt', mimeType: 'text/plain', brokerPath: join(noImageInbox, 'notes.txt') }],
  });
  fileSend.catch(() => undefined);
  for (let waited = 0; noImageTransport.prompts.length === 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
  check('a prompt with only a file still goes to the same child',
    JSON.stringify(noImageTransport.prompts[0]?.prompt) === JSON.stringify([
      { type: 'text', text: 'a file instead' },
      { type: 'resource_link', uri: pathToFileURL(join(noImageInbox, 'notes.txt')).href, name: 'notes.txt', mimeType: 'text/plain' },
    ]),
    JSON.stringify(noImageTransport.prompts));
  const silentTransport = new FakeTransport();
  (silentTransport as { acceptsImages?: unknown }).acceptsImages = undefined;
  const silentTree = buildGrokFixtureTree();
  try {
    const silentSession = (await discoverGrokStore({ root: silentTree.root }))[0]!;
    const silent = await GrokDriveConnection.fromTransport(silentSession, driveInfo(silentSession.id, silentSession.cwd), silentTransport);
    let silentRefused = false;
    try { await silent.sendPrompt({ text: 'look', images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }] }); } catch { silentRefused = true; }
    check('a transport that cannot say whether images are taken sends none',
      silentRefused && silentTransport.prompts.length === 0 && silent.driving);
    await silent.close();
  } finally {
    silentTree.cleanup();
  }
} finally {
  await noImageConnection?.close();
  noImageTree.cleanup();
}

// Grok's `_x.ai/ask_user_question` request (a 2026-12-10 capture of 1.0.106, scrubbed into
// fixtures/grok-1.0.106/ask-user-question.json) as a question card, and the answers Grok took.
const questionTree = buildGrokFixtureTree();
let questionConnection: GrokDriveConnection | undefined;
try {
  const questionSession = (await discoverGrokStore({ root: questionTree.root }))[0]!;
  const questionTransport = new FakeTransport();
  questionConnection = await GrokDriveConnection.fromTransport(
    questionSession,
    driveInfo(questionSession.id, questionSession.cwd),
    questionTransport,
  );
  const questionInternal = questionConnection as unknown as InternalDrive;
  const questionLive: AgentMessage[] = [];
  questionConnection.subscribe((message) => questionLive.push(message));
  const capturedQuestion = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'grok-1.0.106', 'ask-user-question.json'), 'utf8'));
  const ask = (toolCallId: string, multiSelect: boolean | null = null) => questionInternal.requestQuestion({
    ...capturedQuestion.request.params,
    sessionId: questionSession.id,
    toolCallId,
    questions: capturedQuestion.request.params.questions.map((question: Record<string, unknown>) => ({ ...question, multiSelect })),
  });
  const cards = () => questionLive.filter((message): message is Extract<AgentMessage, { type: 'question-request' }> =>
    message.type === 'question-request');
  const resolutions = () => questionLive.filter((message): message is Extract<AgentMessage, { type: 'question-resolved' }> =>
    message.type === 'question-resolved');

  const picked = ask('call_fixture_0a6ea8e7');
  check('the question becomes a card under its tool call id, with Grok\'s options, pending until answered',
    JSON.stringify(cards()[0]) === JSON.stringify({
      type: 'question-request',
      requestId: 'call_fixture_0a6ea8e7',
      questions: [{
        question: 'Which color do you want?',
        options: [{ label: 'Blue (Recommended)', description: 'A cool color' }, { label: 'Red', description: 'A warm color' }],
      }],
    })
      && questionConnection.getPending().some((message) => message.type === 'question-request'),
    JSON.stringify(cards()));
  await questionConnection.answerQuestion('call_fixture_0a6ea8e7', [['Red']]);
  check('a picked label goes back as Grok took it: the question text mapped to that label',
    JSON.stringify(await within(picked, 1_000)) === JSON.stringify({ outcome: 'accepted', answers: { 'Which color do you want?': 'Red' } })
      && JSON.stringify(resolutions()[0]) === JSON.stringify({ type: 'question-resolved', requestId: 'call_fixture_0a6ea8e7', answers: [['Red']] })
      && questionConnection.getPending().every((message) => message.type !== 'question-request'),
    JSON.stringify(resolutions()));

  const several = ask('multi-1', true);
  check('a multi-select question is offered as one', cards().at(-1)?.questions[0]?.multiple === true);
  await questionConnection.answerQuestion('multi-1', [['Blue (Recommended)', 'Red']]);
  const typed = ask('typed-1');
  await questionConnection.answerQuestion('typed-1', [['Green please']]);
  check('several labels go back as a list, and typed text as the answer itself',
    JSON.stringify(await within(several, 1_000)) === JSON.stringify({ outcome: 'accepted', answers: { 'Which color do you want?': ['Blue (Recommended)', 'Red'] } })
      && JSON.stringify(await within(typed, 1_000)) === JSON.stringify({ outcome: 'accepted', answers: { 'Which color do you want?': 'Green please' } }));

  const dismissed = ask('dismissed-1');
  await questionConnection.rejectQuestion('dismissed-1');
  check('a dismissed question tells Grok the user declined it',
    JSON.stringify(await within(dismissed, 1_000)) === JSON.stringify({ outcome: 'cancelled' })
      && resolutions().at(-1)?.requestId === 'dismissed-1' && resolutions().at(-1)?.answers === undefined);

  const withdrawn = ask('withdrawn-1');
  questionInternal.withdrawQuestion('withdrawn-1');
  const stopped = ask('stopped-1');
  questionConnection.cancel();
  check('a question Grok withdraws, or one open when the turn is stopped, closes its card',
    JSON.stringify(await within(withdrawn, 1_000)) === JSON.stringify({ outcome: 'cancelled' })
      && JSON.stringify(await within(stopped, 1_000)) === JSON.stringify({ outcome: 'cancelled' })
      && ['withdrawn-1', 'stopped-1'].every((id) => resolutions().some((message) => message.requestId === id))
      && questionConnection.getPending().every((message) => message.type !== 'question-request'));

  let unknownRefused = false;
  try { await questionConnection.answerQuestion('never-asked', [['Red']]); } catch { unknownRefused = true; }
  const foreignSession = await within(questionInternal.requestQuestion({ ...capturedQuestion.request.params, sessionId: 'another-session' }), 1_000);
  check('an answer to no pending question is refused, and a question for another session is declined unshown',
    unknownRefused
      && JSON.stringify(foreignSession) === JSON.stringify({ outcome: 'cancelled' })
      && cards().length === 6,
    JSON.stringify({ unknownRefused, foreignSession, cards: cards().length }));
} finally {
  await questionConnection?.close();
  questionTree.cleanup();
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
