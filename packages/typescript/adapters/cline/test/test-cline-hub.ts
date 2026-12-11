import { strict as assert } from 'node:assert';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentMessage, AttachMode, HistorySourceIdentity, SessionConnection } from '@cosyncing/adapter-api';
import { AgentRegistry, isNativeSessionRenameUnsupportedError } from '@cosyncing/adapter-api';
import { CLINE_HUB_CATALOG_FAILURE_TTL_MS, ClineAdapter } from '../src/implementation.ts';
import { ClineHubDriveConnection } from '../src/hub-drive.ts';
import type { ClineTerminalSummary } from '../src/mapping.ts';
import { Hub } from '../../../broker/src/sessions/hub.ts';
import { AttentionPolicy } from '../../../broker/src/attention/attention-policy.ts';
import { AttentionStore } from '../../../broker/src/attention/attention-store.ts';
import { historyRefreshRequest } from '../../../broker/src/sessions/history-delta.ts';
import { auditLiveAgainstHistory } from '../../../broker/test/helpers/live-history-key-audit.ts';
import {
  CLINE_HUB_CORE_MINIMUM_VERSION,
  CLINE_HUB_MAX_FRAME_BYTES,
  CLINE_HUB_PROTOCOL_VERSION,
  ClineHubClient,
  clineHubCoreVersionSupported,
  clineHubEpoch,
  clineHubHistoryIdentity,
  probeClineHub,
  readClineHubDiscovery,
  type ClineHubSocketFactory,
  type ClineHubSocketLike,
} from '../src/hub.ts';
import {
  CLINE_MEASURED_HUB_CORE,
  CLINE_MEASURED_VERSIONS,
  CLINE_MINIMUM_SUPPORTED_VERSION,
  clineNativeMessageDigest,
  clineVersionAllowsDrive,
} from '../src/store.ts';
import type { ClineNativeMessage, ClinePromptCorrelation } from '../src/store.ts';
import { CLINE_VERSION_SUCCESS_TTL_MS } from '../src/version.ts';
import { buildFakeClineAcp } from './fixtures/fake-acp.ts';

// Waits are on conditions, never durations: poll `condition` until it clears, failing loudly (not silently
// falling through) only if it never does.
async function waitWhile(condition: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const startedAt = Date.now();
  while (await condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out: ${condition.toString().slice(0, 160)}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

let passed = 0;
function check(name: string, condition: unknown, detail = ''): void {
  assert.ok(condition, `${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

type Listener = (event: any) => void;
type RunSummary = Extract<AgentMessage, { type: 'run-summary' }>;

function runSummaries(rows: readonly AgentMessage[], key?: string): RunSummary[] {
  return rows.filter((row): row is RunSummary => row.type === 'run-summary'
    && (key === undefined || row.key === key));
}

function hasRunningSummary(rows: readonly AgentMessage[]): boolean {
  return runSummaries(rows).some((row) => row.status === 'running');
}

/** The run-summary frames a turn published, as `status@key` in emission order. */
function runShape(rows: readonly AgentMessage[]): string {
  return JSON.stringify(runSummaries(rows).map((row) => `${row.status}@${row.key}`));
}

/** A Hub turn captured from Cline 3.0.76 (fixture `cline-3.0.76-hub-redacted.json`, `subagentTurn`). */
interface CapturedSubagentTurn {
  sessionId: string;
  prompt: string;
  events: Array<{ event: string; timestamp: number; payload: Record<string, unknown> }>;
  messages: Array<ClineNativeMessage & { ts: number }>;
  childFile: string;
  childDocument: Record<string, unknown>;
}

/** The managed profile's providers as a Hub with `providers.list` reports them. */
/** An answered `ask_question` turn captured from Cline 3.0.76 (prompt fixture, `question`). */
interface CapturedQuestion {
  requested: { sessionId: string; payload: Record<string, any> };
  respond: Record<string, any>;
  resolved: { sessionId: string; payload: Record<string, any> };
  messages: Array<ClineNativeMessage & { ts: number }>;
  emptyAnswerResult: ClineNativeMessage & { ts: number };
  createContributions: Array<Record<string, unknown>>;
}

interface FakeProviderCatalog {
  list: Record<string, unknown>;
  models: Record<string, Record<string, unknown>>;
}

class FakeHub {
  readonly sessionId = '1787424308272_2eapl';
  readonly messages: ClineNativeMessage[] = [];
  readonly frames: Array<Record<string, any>> = [];
  readonly protocols: string[][] = [];
  private sockets = new Set<FakeSocket>();
  latestSocket?: FakeSocket;
  private sequence = 0;
  private runCounter = 0;
  private status: string | undefined = 'idle';
  private created = false;
  private abortSucceeds = true;
  private abortRepliesToRun = true;
  private deferNextRunPersistence = false;
  private extraUserBlockNext = false;
  private toolResultNext = false;
  private omitNextAssistant = false;
  private lateUsageNext = false;
  private sessionUpdateMode: 'persist' | 'refuse' | 'lie' = 'persist';
  private rejectNextSessionGet = false;
  private sessionMetadata?: Record<string, any>;
  private snapshotFailureNext?: {
    text: string;
    persistence: 'exact' | 'missing' | 'mismatch';
    terminalBeforeStarted?: boolean;
    commandFails?: boolean;
    terminal?: 'run.failed' | 'run.aborted';
  };
  private heldNextRunPersistence?: { received: () => void; release: Promise<void> };
  private delayedSessionUpdate?: { received: () => void; release: Promise<void> };
  allApprovalsRejected = false;
  private pendingRun?: {
    socket: FakeSocket;
    envelope: Record<string, any>;
    prompt: string;
    userId: string;
    deferPersistence?: boolean;
    extraUserBlock?: boolean;
    toolResultTurn?: boolean;
    omitAssistant?: boolean;
    lateUsage?: boolean;
    trailingAssistantGate?: { received: () => void; release: Promise<void>; text: string; landed: () => void };
    persistenceGate?: { received: () => void; release: Promise<void> };
  };
  private deferredRun?: { socket: FakeSocket; envelope: Record<string, any> };
  private delayedMessages?: { received: () => void; release: Promise<void> };
  private delayedCreate?: { received: () => void; release: Promise<void> };
  private delayedCreatedReply?: { received: () => void; release: Promise<void> };
  private trailingAssistantNext?: { received: () => void; release: Promise<void>; text: string; landed: () => void };
  private streamedTurnNext?: { modelTool: boolean; iterationEvents: boolean; received: () => void; release: Promise<void> };
  private subagentTurnNext?: CapturedSubagentTurn;
  /** Unset, `providers.*` fail as a Hub without them does. */
  providerCatalog?: FakeProviderCatalog;
  providerListCalls = 0;
  /** Set, `client.register` is never answered, as by a Hub that serves `/health` but stalls. */
  stallRegistration = false;
  /** The client that created the session. The Hub asks it, and only it, `ask_question` (measured). */
  creatorClientId?: string;
  private questionTurnNext?: CapturedQuestion;
  private openQuestion?: {
    socket: FakeSocket;
    envelope: Record<string, any>;
    requestId: string;
    callId: string;
    run: number;
    turn: CapturedQuestion;
  };

  constructor(readonly profile: string, readonly cwd: string) {}

  /**
   * The user row the Hub persists for a `run.start` (core 0.2.2): the prompt's text block, each
   * `userImages` data URI as an `image` block, then each `userFiles` path as a `file` block holding
   * the text Cline read from it, or the error it read instead. The captured row this must
   * reproduce is the prompt fixture's `attachments.messages`; unlike the Hub, the fake keeps the
   * text without its mode envelope, which Drive reads either way.
   */
  private userContent(payload: Record<string, any>): Array<Record<string, unknown>> {
    const attachments = payload.attachments ?? {};
    const images = ((attachments.userImages ?? []) as string[]).map((uri) => {
      const match = /^data:([^;,]+);base64,(.+)$/u.exec(uri.trim());
      return match ? { type: 'image', mediaType: match[1], data: match[2] } : { type: 'image', mediaType: 'image/png', data: uri.trim() };
    });
    const files = ((attachments.userFiles ?? []) as string[]).map((path) => {
      let content: string;
      try {
        const text = readFileSync(path, 'utf8');
        content = text.includes('\0') ? 'Error fetching content: Cannot read binary file into context.' : text;
      } catch (error) {
        content = `Error fetching content: ${error instanceof Error ? error.message : String(error)}`;
      }
      return { type: 'file', path: path.replace(/\\/gu, '/'), content };
    });
    return [{ type: 'text', text: String(payload.prompt ?? '') }, ...images, ...files];
  }

  /** The next run.start replays the captured `ask_question` turn: the model asks, the Hub asks the
   *  session's creator, and the answer `capability.respond` returns decides the rest. */
  askQuestionNext(turn: CapturedQuestion): void { this.questionTurnNext = turn; }

  private startQuestionTurn(socket: FakeSocket, envelope: Record<string, any>, userId: string, turn: CapturedQuestion): void {
    const run = this.runCounter;
    const [, asking] = turn.messages;
    // Every id is made this run's own, so the captured turn can be replayed more than once.
    const callId = `${String(asking!.content[0]!.id)}-${run}`;
    this.status = 'running';
    this.messages.push({ id: userId, role: 'user', ts: Date.now(), content: this.userContent(envelope.payload) });
    this.event('run.started', this.sessionId, { clientId: envelope.clientId, runId: `run-${run}` });
    this.messages.push({ ...structuredClone(asking!), id: `${asking!.id}-${run}`, content: [{ ...asking!.content[0], id: callId }] });
    this.writeMessages();
    const requestId = `${turn.requested.payload.requestId}-${run}`;
    this.openQuestion = { socket, envelope, requestId, callId, run, turn };
    const requested = structuredClone(turn.requested.payload);
    requested.payload.context.sessionId = this.sessionId;
    requested.payload.context.toolCallId = callId;
    this.event('capability.requested', this.sessionId, {
      ...requested,
      requestId,
      targetClientId: this.creatorClientId,
    });
  }

  /** The Hub records the answer as the tool's result, adds its hook row when there was one, and the
   *  model answers: the captured rows, the result replaced by what was sent. */
  private finishQuestionTurn(respond: Record<string, any>, clientId: string): void {
    const open = this.openQuestion!;
    this.openQuestion = undefined;
    const { run, turn, callId } = open;
    const [, , answeredResult, hookRow, answer] = turn.messages;
    const result = respond.ok === true ? String(respond.payload?.result ?? '') : '';
    this.event('capability.resolved', this.sessionId, {
      ...structuredClone(turn.resolved.payload),
      requestId: open.requestId,
      targetClientId: this.creatorClientId,
      respondedByClientId: clientId,
      ok: respond.ok === true,
      ...(respond.ok === true ? { payload: { result } } : { error: respond.error }),
    });
    if (result.trim()) {
      this.messages.push(
        {
          ...structuredClone(answeredResult!),
          id: `${answeredResult!.id}-${run}`,
          content: [{ ...answeredResult!.content[0], tool_use_id: callId, content: result }],
        },
        { ...structuredClone(hookRow!), id: `${hookRow!.id}-${run}` },
      );
    } else {
      const failed = structuredClone(turn.emptyAnswerResult);
      if (respond.ok !== true) failed.content[0]!.content = JSON.stringify({ error: String(respond.error) });
      this.messages.push({ ...failed, id: `${failed.id}-${run}`, content: [{ ...failed.content[0], tool_use_id: callId }] });
    }
    this.messages.push({ ...structuredClone(answer!), id: `${answer!.id}-${run}`, content: [{ type: 'text', text: `GOT:${result}` }] });
    this.writeMessages();
    this.status = 'idle';
    open.socket.message({
      kind: 'reply',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        requestId: open.envelope.requestId,
        ok: true,
        payload: { result: { finishReason: 'completed', text: `GOT:${result}` } },
      },
    });
  }


  socketFactory: ClineHubSocketFactory = (url, protocols) => {
    assert.equal(url, 'ws://127.0.0.1:25464/hub');
    this.protocols.push([...protocols]);
    const socket = new FakeSocket(this);
    this.latestSocket = socket;
    this.sockets.add(socket);
    queueMicrotask(() => socket.emit('open', {}));
    return socket;
  };

  close(socket: FakeSocket, code = 1000): void {
    if (!this.sockets.delete(socket)) return;
    socket.emit('close', { code });
  }

  receive(socket: FakeSocket, raw: string): void {
    const frame = JSON.parse(raw) as Record<string, any>;
    this.frames.push(frame);
    if (frame.kind === 'stream.subscribe') {
      if (this.status === 'running') {
        this.event('approval.requested', this.sessionId, {
          approvalId: 'orphan-approval',
          toolCallId: 'orphan-tool',
          toolName: 'write_to_file',
          inputJson: '{"path":"orphan.txt"}',
          policy: 'ask',
        });
      }
      return;
    }
    const envelope = frame.envelope as Record<string, any>;
    const command = envelope.command as string;
    const payload = envelope.payload as Record<string, any>;
    const reply = (value: Record<string, unknown> = {}) => socket.message({
      kind: 'reply',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        requestId: envelope.requestId,
        ok: true,
        payload: value,
      },
    });
    if (command === 'client.register') {
      if (this.stallRegistration) return;
      reply({ clientId: payload.clientId });
      return;
    }
    if (command === 'client.unregister') {
      reply({ clientId: envelope.clientId });
      return;
    }
    if (command === 'providers.list' || command === 'providers.models.list') {
      if (command === 'providers.list') this.providerListCalls += 1;
      const catalog = this.providerCatalog;
      if (!catalog) {
        socket.message({
          kind: 'reply',
          envelope: {
            version: CLINE_HUB_PROTOCOL_VERSION,
            requestId: envelope.requestId,
            ok: false,
            error: { code: 'not_implemented', message: `fixture Hub has no ${command}` },
          },
        });
        return;
      }
      reply(structuredClone(command === 'providers.list'
        ? catalog.list
        : catalog.models[String(payload.providerId)] ?? { providerId: payload.providerId, models: [] }));
      return;
    }
    if (command === 'session.create') {
      if (!this.created) this.creatorClientId = envelope.clientId;
      const create = () => {
        if (!this.created) {
          this.created = true;
          this.writeStore(payload);
        }
        const respond = () => {
          reply({ session: { sessionId: this.sessionId }, snapshot: { sessionId: this.sessionId } });
          this.event('session.created', this.sessionId, { session: { sessionId: this.sessionId } });
        };
        const delayedReply = this.delayedCreatedReply;
        if (delayedReply) {
          this.delayedCreatedReply = undefined;
          delayedReply.received();
          void delayedReply.release.then(respond);
        } else {
          respond();
        }
      };
      const delayed = this.delayedCreate;
      if (delayed) {
        this.delayedCreate = undefined;
        delayed.received();
        void delayed.release.then(create);
      } else {
        create();
      }
      return;
    }
    if (command === 'session.messages') {
      const respond = () => reply({ sessionId: this.sessionId, messages: structuredClone(this.messages) });
      const delayed = this.delayedMessages;
      if (delayed) {
        this.delayedMessages = undefined;
        delayed.received();
        void delayed.release.then(respond);
      } else {
        respond();
      }
      return;
    }
    if (command === 'session.get') {
      if (this.rejectNextSessionGet) {
        this.rejectNextSessionGet = false;
        socket.message({
          kind: 'reply',
          envelope: {
            version: CLINE_HUB_PROTOCOL_VERSION,
            requestId: envelope.requestId,
            ok: false,
            error: { code: 'session_get_failed', message: 'fixture rejected session.get' },
          },
        });
        return;
      }
      reply({ session: { sessionId: this.sessionId, status: this.status, metadata: this.sessionMetadata?.metadata } });
      return;
    }
    if (command === 'session.update') {
      const mode = this.sessionUpdateMode;
      const update = () => {
        if (mode === 'refuse') {
          socket.message({
            kind: 'reply',
            envelope: {
              version: CLINE_HUB_PROTOCOL_VERSION,
              requestId: envelope.requestId,
              ok: false,
              error: { code: 'session_update_failed', message: 'fixture refused update' },
            },
          });
          return;
        }
        if (mode === 'persist') {
          this.sessionMetadata = {
            ...this.sessionMetadata,
            metadata: { ...(this.sessionMetadata?.metadata ?? {}), ...(payload.metadata ?? {}) },
          };
          this.writeMetadata();
        }
        reply({ updated: true, session: { sessionId: this.sessionId, metadata: payload.metadata } });
      };
      const delayed = this.delayedSessionUpdate;
      if (delayed) {
        this.delayedSessionUpdate = undefined;
        delayed.received();
        void delayed.release.then(update);
      } else {
        update();
      }
      return;
    }
    if (command === 'near.limit') {
      reply({ padding: 'x'.repeat(32 * 1024 * 1024) });
      return;
    }
    if (command === 'run.start') {
      this.runCounter += 1;
      const userId = `user-${this.runCounter}`;
      const deferPersistence = this.deferNextRunPersistence;
      const extraUserBlock = this.extraUserBlockNext;
      const omitAssistant = this.omitNextAssistant;
      const trailingAssistantGate = this.trailingAssistantNext;
      const persistenceGate = this.heldNextRunPersistence;
      const snapshotFailure = this.snapshotFailureNext;
      const toolResultTurn = this.toolResultNext;
      const lateUsage = this.lateUsageNext;
      this.lateUsageNext = false;
      this.deferNextRunPersistence = false;
      this.extraUserBlockNext = false;
      this.toolResultNext = false;
      this.omitNextAssistant = false;
      this.trailingAssistantNext = undefined;
      this.heldNextRunPersistence = undefined;
      this.snapshotFailureNext = undefined;
      const streamedTurn = this.streamedTurnNext;
      this.streamedTurnNext = undefined;
      const subagentTurn = this.subagentTurnNext;
      this.subagentTurnNext = undefined;
      const questionTurn = this.questionTurnNext;
      this.questionTurnNext = undefined;
      if (questionTurn) {
        this.startQuestionTurn(socket, envelope, userId, questionTurn);
        return;
      }
      if (subagentTurn) {
        this.status = 'running';
        this.messages.push({ id: userId, role: 'user', ts: Date.now(), content: [{ type: 'text', text: String(payload.prompt) }] });
        this.writeMessages();
        this.event('run.started', this.sessionId, { clientId: envelope.clientId, runId: `run-${this.runCounter}` });
        this.replaySubagentTurn(socket, envelope, subagentTurn);
        return;
      }
      if (streamedTurn) {
        this.status = 'running';
        this.messages.push({ id: userId, role: 'user', ts: Date.now(), content: [{ type: 'text', text: String(payload.prompt) }] });
        this.writeMessages();
        this.event('run.started', this.sessionId, { clientId: envelope.clientId, runId: `run-${this.runCounter}` });
        void this.streamTurn(socket, envelope, streamedTurn);
        return;
      }
      if (payload.delivery === 'queue') {
        this.status = 'running';
        this.messages.push({
          id: userId,
          role: 'user',
          content: [{ type: 'text', text: String(payload.prompt) }],
        });
        this.writeMessages();
        this.event('run.started', this.sessionId, {
          clientId: envelope.clientId,
          runId: `run-${this.runCounter}`,
        });
        this.event('session.pending_prompt_submitted', this.sessionId, {
          clientId: envelope.clientId,
        });
        reply({ snapshot: { sessionId: this.sessionId } });
        queueMicrotask(() => {
          this.status = 'idle';
          if (toolResultTurn) {
            // The measured shape of a tool-using Cline turn: the assistant's tool_use, then the
            // tool result persisted as its own `role: 'user'` row, then the reply.
            this.messages.push({
              id: `assistant-tool-${this.runCounter}`,
              role: 'assistant',
              modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
              content: [{ type: 'tool_use', id: `tool-${this.runCounter}`, name: 'read_file', input: {} }],
            });
            this.messages.push({
              id: `tool-result-${this.runCounter}`,
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: `tool-${this.runCounter}`,
                name: 'read_file',
                content: 'fixture file body',
              }],
            });
          }
          this.messages.push({
            id: `assistant-${this.runCounter}`,
            role: 'assistant',
            modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
            content: [{ type: 'text', text: `answer:${String(payload.prompt)}` }],
          });
          this.writeMessages();
          // Real Cline streams an answer as many small deltas — measured at 43 events for 128
          // characters. Emitting it as a single event hides every row-identity defect, so chunk it.
          for (const chunk of `answer:${String(payload.prompt)}`.match(/.{1,4}/gu) ?? []) {
            this.event('assistant.delta', this.sessionId, { text: chunk });
          }
          this.event('usage.updated', this.sessionId, { totals: { inputTokens: 11, outputTokens: 7 } });
          this.event('agent.done', this.sessionId, { reason: 'completed' });
        });
        return;
      }
      if (snapshotFailure) {
        this.status = 'idle';
        if (snapshotFailure.persistence !== 'missing') {
          this.messages.push({
            id: userId,
            role: 'user',
            content: [{
              type: 'text',
              text: snapshotFailure.persistence === 'exact'
                ? String(payload.prompt)
                : 'foreign replacement prompt',
            }],
          });
          this.writeMessages();
        }
        const started = () => this.event('run.started', this.sessionId, {
          clientId: envelope.clientId,
          runId: `run-${this.runCounter}`,
        });
        const failed = () => this.event(snapshotFailure.terminal ?? 'run.failed', this.sessionId, {
          reason: 'error',
          error: snapshotFailure.text,
          text: snapshotFailure.text,
          snapshot: { sessionId: this.sessionId },
        });
        if (snapshotFailure.terminalBeforeStarted) {
          failed();
          started();
        } else {
          started();
          failed();
        }
        if (snapshotFailure.commandFails) {
          socket.message({
            kind: 'reply',
            envelope: {
              version: CLINE_HUB_PROTOCOL_VERSION,
              requestId: envelope.requestId,
              ok: false,
              error: { code: 'command_failed', message: snapshotFailure.text },
            },
          });
        } else {
          reply({ snapshot: { sessionId: this.sessionId } });
        }
        return;
      }
      this.pendingRun = {
        socket,
        envelope,
        prompt: String(payload.prompt),
        userId,
        deferPersistence,
        extraUserBlock,
        toolResultTurn,
        omitAssistant,
        lateUsage,
        trailingAssistantGate,
        persistenceGate,
      };
      this.status = 'running';
      if (!deferPersistence) {
        this.messages.push({
          id: userId,
          role: 'user',
          content: [
            ...this.userContent(payload),
            ...(extraUserBlock ? [{ type: 'text', text: 'unexpected foreign block' }] : []),
          ],
        });
        this.writeMessages();
      }
      this.event('run.started', this.sessionId, { clientId: envelope.clientId, runId: `run-${this.runCounter}` });
      this.event('approval.requested', this.sessionId, {
        approvalId: `approval-${this.runCounter}`,
        toolCallId: `tool-${this.runCounter}`,
        toolName: 'write_to_file',
        inputJson: '{"path":"fixture.txt"}',
        policy: 'ask',
      });
      return;
    }
    if (command === 'approval.respond') {
      assert.equal(payload.payload, undefined);
      reply({ approvalId: payload.approvalId, approved: payload.approved });
      this.event('approval.resolved', this.sessionId, {
        approvalId: payload.approvalId,
        approved: payload.approved,
      });
      const run = this.pendingRun;
      if (payload.approved !== true) return;
      assert.equal(payload.reason, 'Approved in cosyncing.');
      assert.ok(run);
      this.pendingRun = undefined;
      this.status = 'idle';
      const persist = () => {
        if (run.deferPersistence) {
          this.messages.push({
            id: run.userId,
            role: 'user',
            content: [
              { type: 'text', text: run.prompt },
              ...(run.extraUserBlock ? [{ type: 'text', text: 'unexpected foreign block' }] : []),
            ],
          });
        }
        if (run.toolResultTurn) {
          // The measured shape of a tool-using Cline turn: the assistant's tool_use, then the tool
          // result persisted as its own `role: 'user'` row, then the reply.
          this.messages.push({
            id: `assistant-tool-${this.runCounter}`,
            role: 'assistant',
            modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
            content: [{ type: 'tool_use', id: `tool-${this.runCounter}`, name: 'read_file', input: {} }],
          });
          this.messages.push({
            id: `tool-result-${this.runCounter}`,
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: `tool-${this.runCounter}`,
              name: 'read_file',
              content: 'fixture file body',
            }],
          });
        }
        if (!run.omitAssistant) {
          this.messages.push(
            {
              id: `assistant-${this.runCounter}`,
              role: 'assistant',
              modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
              content: [{ type: 'text', text: `answer:${run.prompt}` }],
            },
          );
        }
        this.writeMessages();
        if (!run.omitAssistant) {
          for (const chunk of `answer:${run.prompt}`.match(/.{1,4}/gu) ?? []) {
            this.event('assistant.delta', this.sessionId, { text: chunk });
          }
          this.event('usage.updated', this.sessionId, { totals: { inputTokens: 11, outputTokens: 7 } });
        }
      };
      const replyToRun = () => run.socket.message({
        kind: 'reply',
        envelope: {
          version: CLINE_HUB_PROTOCOL_VERSION,
          requestId: run.envelope.requestId,
          ok: true,
          payload: { result: { finishReason: 'completed', text: `answer:${run.prompt}` } },
        },
      });
      if (run.deferPersistence) {
        replyToRun();
        if (run.persistenceGate) {
          run.persistenceGate.received();
          void run.persistenceGate.release.then(persist);
        } else {
          setTimeout(persist, 10);
        }
      } else {
        persist();
        replyToRun();
        if (run.lateUsage) {
          // Cline writes a turn's usage a beat after the reply the settle proof waits for. Land it
          // on an appended assistant row inside the Drive's bounded late-usage poll: after the
          // immediate settle read, before the last re-read at about 400ms.
          setTimeout(() => {
            this.messages.push({
              id: `assistant-usage-${this.runCounter}`,
              role: 'assistant',
              modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
              content: [{ type: 'text', text: ':usage-tail' }],
              metrics: { inputTokens: 23, outputTokens: 5 },
            });
            this.writeMessages();
          }, 150);
        }
        if (run.trailingAssistantGate) {
          run.trailingAssistantGate.received();
          void run.trailingAssistantGate.release.then(() => {
            this.messages.push({
              id: `assistant-trailing-${this.runCounter}`,
              role: 'assistant',
              modelInfo: { provider: 'openai-compatible', id: 'fixture-model' },
              content: [{ type: 'text', text: run.trailingAssistantGate!.text }],
            });
            this.writeMessages();
            run.trailingAssistantGate!.landed();
          });
        }
      }
      return;
    }
    if (command === 'run.abort' || command === 'session.delete') {
      if (command === 'run.abort') { const waiting = this.abortWaiters; this.abortWaiters = []; for (const wake of waiting) wake(); }
      reply(command === 'session.delete' ? { deleted: true } : { aborted: true });
      if (command === 'run.abort' && this.abortSucceeds) {
        this.status = 'idle';
        this.allApprovalsRejected = true;
      }
      if (command === 'run.abort' && this.abortSucceeds && this.pendingRun) {
        const run = this.pendingRun;
        this.pendingRun = undefined;
        if (this.abortRepliesToRun) {
          run.socket.message({
            kind: 'reply',
            envelope: {
              version: CLINE_HUB_PROTOCOL_VERSION,
              requestId: run.envelope.requestId,
              ok: true,
              payload: { result: { finishReason: 'aborted' } },
            },
          });
        } else {
          // Hold it so a test can deliver it LATE. "Lost" and "late" reach the
          // same demotion, and the difference is the whole question a reader
          // of that read-only session has to answer.
          this.deferredRun = run;
        }
      }
      return;
    }
    if (command === 'capability.respond') {
      if (this.openQuestion && payload.requestId === this.openQuestion.requestId) {
        // The captured reply to an answer.
        reply({ requestId: payload.requestId, ok: true });
        this.finishQuestionTurn(payload, String(envelope.clientId));
        return;
      }
      reply({ accepted: true });
      return;
    }
    if (command === 'session.update_connection') {
      // Measured: `{sessionId, updated: true}`, and the session file's top-level `model` follows
      // while its `metadata.model` keeps the model the session was created with.
      const updates = payload.updates as Record<string, unknown>;
      this.sessionMetadata = {
        ...this.sessionMetadata,
        ...(typeof updates.providerId === 'string' ? { provider: updates.providerId } : {}),
        ...(typeof updates.modelId === 'string' ? { model: updates.modelId } : {}),
      };
      this.writeMetadata();
      reply({ sessionId: payload.sessionId, updated: true });
      return;
    }
    throw new Error(`unexpected fake Hub command ${command}`);
  }

  foreignRun(): void {
    this.status = 'running';
    this.event('run.started', this.sessionId, { clientId: 'foreign-client', runId: 'foreign-run' });
  }

  foreignEnqueue(): void {
    this.status = 'pending';
    this.event('run.enqueued', this.sessionId, { clientId: 'foreign-client', runId: 'foreign-run' });
  }

  orphanRunWithoutPersistence(): void {
    assert.ok(this.latestSocket);
    this.status = 'running';
    this.pendingRun = {
      socket: this.latestSocket,
      envelope: { requestId: 'orphan-run-request' },
      prompt: 'orphan prompt',
      userId: 'orphan-user',
    };
  }

  deliverDeferredRunReply(): void {
    const run = this.deferredRun;
    if (!run) return;
    this.deferredRun = undefined;
    run.socket.message({
      kind: 'reply',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        requestId: run.envelope.requestId,
        ok: true,
        payload: { result: { finishReason: 'aborted' } },
      },
    });
  }

  setAbortSucceeds(value: boolean): void { this.abortSucceeds = value; }
  setAbortRepliesToRun(value: boolean): void { this.abortRepliesToRun = value; }
  setSessionStatus(value: string | undefined): void { this.status = value; }
  failNextSessionGet(): void { this.rejectNextSessionGet = true; }
  setSessionUpdateMode(value: 'persist' | 'refuse' | 'lie'): void { this.sessionUpdateMode = value; }
  setDurableTitle(title: string): void {
    this.sessionMetadata = {
      ...this.sessionMetadata,
      metadata: { ...(this.sessionMetadata?.metadata ?? {}), title },
    };
    this.writeMetadata();
  }
  deferNextCompletedPersistence(): void { this.deferNextRunPersistence = true; }
  addExtraUserBlockToNextRun(): void { this.extraUserBlockNext = true; }
  /** Real Cline persists tool results as `role: 'user'` rows carrying `tool_result` blocks. */
  useToolResultTurnNext(): void { this.toolResultNext = true; }
  /**
   * The next run.start streams a two-step turn the way Cline 3.0.61 (core and agents 0.0.82) does,
   * with no approval. Each model call is an iteration: its reasoning and text stream as deltas, the
   * message persists when the call ends, and only then does each of its tool calls start and finish
   * (`executePreparedTool`), each result persisting as its own `role: 'user'` row. Step one has
   * thinking, text and two tool calls; step two thinking and text. With `modelTool`, step one's
   * model also runs a tool mid-stream, as a provider-executed tool does: it starts between two text
   * deltas, and the message records it only in `metadata.modelToolActivities`. The turn pauses at
   * `midTurn` (after step one, or with `modelTool` just before step one persists) until released.
   * With `iterationEvents: false` it reports no iterations, as a Hub without those events would.
   */
  streamTurnNext(options: { modelTool?: boolean; iterationEvents?: boolean } = {}): { midTurn: Promise<void>; release: () => void } {
    let markReceived!: () => void;
    let release!: () => void;
    const midTurn = new Promise<void>((resolve) => { markReceived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.streamedTurnNext = {
      modelTool: options.modelTool === true,
      iterationEvents: options.iterationEvents !== false,
      received: markReceived,
      release: gate,
    };
    return { midTurn, release };
  }
  /** An answer delta this Drive's prompt did not cause, as a foreign client's run streams it. */
  foreignDelta(text: string): void { this.event('assistant.delta', this.sessionId, { text }); }

  /** The next run.start replays a captured turn: its events in order, each message persisted as the
   *  first event after it was written arrives, and the subagent document beside the parent's. */
  replaySubagentTurnNext(turn: CapturedSubagentTurn): void { this.subagentTurnNext = turn; }

  private replaySubagentTurn(socket: FakeSocket, envelope: Record<string, any>, turn: CapturedSubagentTurn): void {
    const own = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(turn.sessionId, this.sessionId)) as T;
    const unwritten = [...turn.messages];
    const persistWrittenBefore = (timestamp: number) => {
      let wrote = false;
      while (unwritten.length > 0 && unwritten[0]!.ts < timestamp) {
        this.messages.push(own(unwritten.shift()!));
        wrote = true;
      }
      if (wrote) this.writeMessages();
    };
    for (const captured of turn.events) {
      persistWrittenBefore(captured.timestamp);
      this.event(captured.event, this.sessionId, own(captured.payload), captured.timestamp);
    }
    persistWrittenBefore(Number.POSITIVE_INFINITY);
    writeFileSync(
      join(this.profile, 'sessions', this.sessionId, turn.childFile),
      `${JSON.stringify(own(turn.childDocument))}\n`,
    );
    this.status = 'idle';
    const last = turn.messages.at(-1)?.content[0];
    socket.message({
      kind: 'reply',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        requestId: envelope.requestId,
        ok: true,
        payload: { result: { finishReason: 'completed', text: typeof last?.text === 'string' ? last.text : '' } },
      },
    });
  }

  private async streamTurn(
    socket: FakeSocket,
    envelope: Record<string, any>,
    turn: { modelTool: boolean; iterationEvents: boolean; received: () => void; release: Promise<void> },
  ): Promise<void> {
    const n = this.runCounter;
    const iteration = (event: 'iteration.started' | 'iteration.finished', payload: Record<string, unknown>) => {
      if (turn.iterationEvents) this.event(event, this.sessionId, payload);
    };
    const modelInfo = { provider: 'openai-compatible', id: 'fixture-model' };
    const stream = (event: 'assistant.delta' | 'reasoning.delta', text: string) => {
      for (const chunk of text.match(/.{1,4}/gsu) ?? []) this.event(event, this.sessionId, { text: chunk });
    };
    const runTools = (ids: string[]) => {
      for (const id of ids) {
        this.event('tool.started', this.sessionId, { toolCallId: id, toolName: 'read_files', input: { path: `${id}.txt` } });
        this.event('tool.finished', this.sessionId, { toolCallId: id, toolName: 'read_files', output: `body of ${id}` });
      }
      for (const id of ids) {
        this.messages.push({
          id: `msg_result_${id}`, role: 'user', ts: Date.now(),
          content: [{ type: 'tool_result', tool_use_id: id, name: 'read_files', content: `body of ${id}` }],
        });
      }
      this.writeMessages();
    };
    const tools = [`toolu_a_${n}`, `toolu_b_${n}`];
    const modelToolId = `srvtoolu_${n}`;
    iteration('iteration.started', { iteration: 1 });
    stream('reasoning.delta', 'reading the task');
    stream('assistant.delta', turn.modelTool ? 'I will search first.' : 'I will read two files.');
    if (turn.modelTool) {
      this.event('tool.started', this.sessionId, { toolCallId: modelToolId, toolName: 'web_search', input: { query: 'fixture' } });
      this.event('tool.finished', this.sessionId, { toolCallId: modelToolId, toolName: 'web_search', output: 'search results' });
      stream('assistant.delta', ' Then I will read two files.');
      turn.received();
      await turn.release;
    }
    this.messages.push({
      id: `msg_step1_${n}`, role: 'assistant', ts: Date.now(), modelInfo,
      content: [
        { type: 'thinking', thinking: 'reading the task' },
        { type: 'text', text: turn.modelTool ? 'I will search first. Then I will read two files.' : 'I will read two files.' },
        ...tools.map((id) => ({ type: 'tool_use', id, name: 'read_files', input: { path: `${id}.txt` } })),
      ],
      metrics: { inputTokens: 20, outputTokens: 6 },
      ...(turn.modelTool ? {
        metadata: { modelToolActivities: [{ toolCallId: modelToolId, toolName: 'web_search', execution: 'provider', input: { query: 'fixture' }, output: 'search results' }] },
      } : {}),
    });
    this.writeMessages();
    runTools(tools);
    iteration('iteration.finished', { iteration: 1, hadToolCalls: true, toolCallCount: tools.length });
    if (!turn.modelTool) {
      turn.received();
      await turn.release;
    }
    iteration('iteration.started', { iteration: 2 });
    stream('reasoning.delta', 'both files read');
    stream('assistant.delta', 'Both files say the same thing.');
    this.messages.push({
      id: `msg_step2_${n}`, role: 'assistant', ts: Date.now(), modelInfo,
      content: [{ type: 'thinking', thinking: 'both files read' }, { type: 'text', text: 'Both files say the same thing.' }],
      metrics: { inputTokens: 31, outputTokens: 8 },
    });
    this.writeMessages();
    iteration('iteration.finished', { iteration: 2, hadToolCalls: false, toolCallCount: 0 });
    this.status = 'idle';
    socket.message({
      kind: 'reply',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        requestId: envelope.requestId,
        ok: true,
        payload: { result: { finishReason: 'completed', text: 'Both files say the same thing.' } },
      },
    });
  }
  omitAssistantFromNextCompletedRun(): void { this.omitNextAssistant = true; }
  landLateUsageAfterNextReply(): void { this.lateUsageNext = true; }
  /** `landed` resolves once the withheld tail is on disk, after `release`. */
  holdTrailingAssistantAfterNextReply(text = ':durable-tail'): { replySent: Promise<void>; release: () => void; landed: Promise<void> } {
    let markReplySent!: () => void;
    let release!: () => void;
    let markLanded!: () => void;
    const replySent = new Promise<void>((resolve) => { markReplySent = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const landed = new Promise<void>((resolve) => { markLanded = resolve; });
    this.trailingAssistantNext = { received: markReplySent, release: gate, text, landed: markLanded };
    return { replySent, release, landed };
  }
  failNextRunSnapshotOnly(
    text: string,
    persistence: 'exact' | 'missing' | 'mismatch' = 'exact',
    terminalBeforeStarted = false,
  ): void {
    this.snapshotFailureNext = { text, persistence, terminalBeforeStarted };
  }

  failNextRunCommand(text: string, persistence: 'exact' | 'missing' | 'mismatch' = 'exact'): void {
    this.snapshotFailureNext = { text, persistence, commandFails: true };
  }

  /** A native abort Cosyncing did not request (a native timeout or another stop), reported only
   *  by the owned run's `run.aborted` event. */
  abortNextRunSnapshotOnly(text: string): void {
    this.snapshotFailureNext = { text, persistence: 'exact', terminal: 'run.aborted' };
  }

  private abortWaiters: Array<() => void> = [];
  /** Resolves when the Hub next receives a `run.abort`. */
  nextAbort(): Promise<void> {
    return new Promise((resolve) => { this.abortWaiters.push(resolve); });
  }

  holdNextCompletedPersistence(): { replySent: Promise<void>; release: () => void } {
    let markReplySent!: () => void;
    let release!: () => void;
    const replySent = new Promise<void>((resolve) => { markReplySent = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.deferNextRunPersistence = true;
    this.heldNextRunPersistence = { received: markReplySent, release: gate };
    return { replySent, release };
  }

  delayNextMessagesReply(): { received: Promise<void>; release: () => void } {
    let markReceived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => { markReceived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.delayedMessages = { received: markReceived, release: gate };
    return { received, release };
  }

  delayNextCreateReply(): { received: Promise<void>; release: () => void } {
    let markReceived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => { markReceived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.delayedCreate = { received: markReceived, release: gate };
    return { received, release };
  }

  delayNextCreatedReply(): { received: Promise<void>; release: () => void } {
    let markReceived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => { markReceived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.delayedCreatedReply = { received: markReceived, release: gate };
    return { received, release };
  }

  resetCreatedSession(): void {
    this.created = false;
    this.status = 'idle';
    this.messages.length = 0;
    this.sessionMetadata = undefined;
    rmSync(join(this.profile, 'sessions', this.sessionId), { recursive: true, force: true });
  }

  activeSocketCount(): number { return this.sockets.size; }

  delayNextSessionUpdate(): { received: Promise<void>; release: () => void } {
    let markReceived!: () => void;
    let release!: () => void;
    const received = new Promise<void>((resolve) => { markReceived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.delayedSessionUpdate = { received: markReceived, release: gate };
    return { received, release };
  }

  approvalBurst(count: number): void {
    for (let index = 0; index < count; index += 1) {
      this.event('approval.requested', this.sessionId, {
        approvalId: `burst-approval-${index}`,
        toolCallId: `burst-tool-${index}`,
        toolName: 'write_to_file',
        inputJson: `{"index":${index}}`,
        policy: 'ask',
      });
    }
  }

  rewriteFirstMessage(): void {
    const first = this.messages[0];
    assert.ok(first);
    first.content = [{ type: 'text', text: 'same-id rewritten foreign content' }];
    this.writeMessages();
  }

  snapshotMessages(): ClineNativeMessage[] { return structuredClone(this.messages); }

  restoreMessages(messages: readonly ClineNativeMessage[]): void {
    this.messages.splice(0, this.messages.length, ...structuredClone(messages));
    this.pendingRun = undefined;
    this.status = 'idle';
    this.abortSucceeds = true;
    this.abortRepliesToRun = true;
    this.deferNextRunPersistence = false;
    this.extraUserBlockNext = false;
    this.toolResultNext = false;
    this.omitNextAssistant = false;
    this.snapshotFailureNext = undefined;
    this.heldNextRunPersistence = undefined;
    this.delayedSessionUpdate = undefined;
    this.rejectNextSessionGet = false;
    this.allApprovalsRejected = false;
    this.writeMessages();
  }

  private event(event: string, sessionId: string, payload: Record<string, unknown>, timestamp?: number): void {
    this.sequence += 1;
    for (const socket of this.sockets) socket.message({
      kind: 'event',
      envelope: {
        version: CLINE_HUB_PROTOCOL_VERSION,
        event,
        eventId: `event-${this.sequence}`,
        sequence: this.sequence,
        sessionId,
        ...(timestamp === undefined ? {} : { timestamp }),
        payload,
      },
    });
  }

  private writeStore(create: Record<string, any>): void {
    const sessionDir = join(this.profile, 'sessions', this.sessionId);
    mkdirSync(sessionDir, { recursive: true });
    this.sessionMetadata = {
      session_id: this.sessionId,
      cwd: this.cwd,
      provider: create.modelSelection.provider,
      model: create.modelSelection.model,
      started_at: '2026-09-01T00:00:00.000Z',
      status: 'idle',
      metadata: {
        // The Hub keeps every key Create sent (measured), the Drive client id among them.
        ...create.metadata,
        title: create.metadata.title,
        mode: create.runtimeOptions.mode,
        autoApproveTools: create.runtimeOptions.autoApproveTools,
      },
    };
    this.writeMetadata();
    this.writeMessages();
  }

  private writeMetadata(): void {
    const sessionDir = join(this.profile, 'sessions', this.sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${this.sessionId}.json`), `${JSON.stringify(this.sessionMetadata)}\n`);
  }

  private writeMessages(): void {
    const sessionDir = join(this.profile, 'sessions', this.sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${this.sessionId}.messages.json`), `${JSON.stringify({
      version: 1,
      agent: 'lead',
      sessionId: this.sessionId,
      // Exact Hub 0.0.81 shape measured from a session.create whose metadata
      // source is cosyncing. This must differ from the terminal CLI fixture.
      origin: { source: 'cosyncing', mode: 'user', sessionId: this.sessionId },
      updated_at: new Date().toISOString(),
      messages: this.messages,
    })}\n`);
  }
}

class FakeSocket implements ClineHubSocketLike {
  readonly readyState = 1;
  private listeners = new Map<string, Set<Listener>>();
  constructor(private readonly hub: FakeHub) {}
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string): void { this.hub.receive(this, data); }
  close(code = 1000): void { this.hub.close(this, code); }
  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  message(frame: unknown): void { this.emit('message', { data: JSON.stringify(frame) }); }
  rawMessage(data: string): void { this.emit('message', { data }); }
}

const fake = buildFakeClineAcp();
// Captured from a Cline 3.0.76 managed Hub (core 0.2.2); see the fixture's `captured`.
const captured076 = JSON.parse(readFileSync(new URL('./fixtures/cline-3.0.76-hub-redacted.json', import.meta.url), 'utf8'));
const profile = join(fake.root, 'managed-cline');
const discoveryPath = join(profile, 'locks', 'hub', 'cosyncing.json');
mkdirSync(join(profile, 'locks', 'hub'), { recursive: true });
writeFileSync(discoveryPath, `${JSON.stringify({
  hubId: 'fixture-hub',
  protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
  capabilities: ['session.create', 'session.run', 'session.abort', 'run.enqueue', 'run.list', 'stream.replay'],
  coreVersion: CLINE_HUB_CORE_MINIMUM_VERSION,
  authToken: 'fixture-owner-token',
  host: '127.0.0.1',
  port: 25464,
  url: 'ws://127.0.0.1:25464/hub',
  pid: process.pid,
  startedAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
})}\n`, { mode: 0o600 });

const fetcher = (async () => new Response(JSON.stringify({
  ok: true,
  draining: false,
  protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
  coreVersion: CLINE_HUB_CORE_MINIMUM_VERSION,
  host: '127.0.0.1',
  port: 25464,
  url: 'ws://127.0.0.1:25464/hub',
}), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch;

let brokerSessionHub: Hub | undefined;
try {
  const env: NodeJS.ProcessEnv = {
    ...fake.env,
    COSYNCING_CLINE_PROFILE_DIR: profile,
    COSYNCING_CLINE_HUB_PORT: '25464',
    COSYNCING_CLINE_PROVIDER: 'openai-compatible',
    COSYNCING_CLINE_MODEL: 'fixture-model',
    FAKE_CLINE_MANAGED_DATA_ROOT: profile,
    FAKE_CLINE_MANAGED_SESSION_ID: '1787424308272_2eapl',
  };
  const discovery = await probeClineHub({ env, homeDir: fake.root, fetcher });
  // Covered by e2e/adapters/managed-hosts-cline.test.ts: owner-only discovery plus exact health identifies the
  // managed Hub, group/world-readable discovery fails closed, and a live Hub that disagrees with its record is refused.
  assert.equal(discovery?.hubId, 'fixture-hub');
  const drainingFetcher = (async () => new Response(JSON.stringify({
    ok: true,
    draining: true,
    protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
    coreVersion: CLINE_HUB_CORE_MINIMUM_VERSION,
    host: '127.0.0.1', port: 25464, url: 'ws://127.0.0.1:25464/hub',
  }), { status: 200 })) as unknown as typeof globalThis.fetch;
  check('a draining native Hub fails create readiness despite a successful health response',
    await probeClineHub({ env, homeDir: fake.root, fetcher: drainingFetcher }) === undefined);

  // The Hub core floor, end to end.
  //
  // Every fixture above interpolates the CONSTANT as `coreVersion`, on disk and
  // in /health alike, so nothing here had ever fed a Hub off 0.0.82. That is
  // how a half-converted floor survived: `readClineHubDiscovery` was floored
  // while `probeClineHub` kept an exact `!==`, so a Hub one patch above the
  // floor was admitted by the first and refused by the second -- and since
  // `probeClineHub` is the only entry to the managed lane, Create, Drive and
  // Resume went with it. The dev host runs 0.0.82, so no amount of live lane
  // testing could have caught it; it has to be pinned here.
  const writeHubVersion = (coreVersion: string): void => {
    writeFileSync(discoveryPath, `${JSON.stringify({
      hubId: 'fixture-hub',
      protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
      capabilities: ['session.create', 'session.run', 'session.abort', 'run.enqueue', 'run.list', 'stream.replay'],
      coreVersion,
      authToken: 'fixture-owner-token',
      host: '127.0.0.1',
      port: 25464,
      url: 'ws://127.0.0.1:25464/hub',
      pid: process.pid,
      startedAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    })}\n`, { mode: 0o600 });
  };
  const healthAt = (coreVersion: string): typeof globalThis.fetch =>
    (async () => new Response(JSON.stringify({
      ok: true,
      draining: false,
      protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
      coreVersion,
      host: '127.0.0.1', port: 25464, url: 'ws://127.0.0.1:25464/hub',
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch;

  for (const newer of ['0.0.83', '0.1.0', '1.0.0']) {
    writeHubVersion(newer);
    const record = await readClineHubDiscovery({ env, homeDir: fake.root });
    check(`a Hub core ${newer} above the floor is admitted by discovery`,
      record?.hubId === 'fixture-hub');
    check(`discovery reports the ${newer} it actually read, not the floor constant`,
      record?.coreVersion === newer);
    check(`a Hub core ${newer} above the floor is admitted by the health probe too`,
      (await probeClineHub({ env, homeDir: fake.root, fetcher: healthAt(newer) }))?.hubId === 'fixture-hub');
  }

  // The discovery record and /health a real Cline 3.0.75 managed Hub (core 0.2.1) wrote and
  // served, captured in an isolated home. Both now carry `buildId` and a client protocol range,
  // and /health names its own `hubId`; 0.0.82's /health did not, which the fixtures above keep.
  {
    const captured = JSON.parse(readFileSync(new URL('./fixtures/cline-3.0.75-redacted.json', import.meta.url), 'utf8'));
    const recorded = captured.hub;
    const capturedEnv = { ...env, COSYNCING_CLINE_HUB_PORT: String(recorded.discovery.port) };
    writeFileSync(discoveryPath, `${JSON.stringify({ ...recorded.discovery, authToken: 'fixture-owner-token' })}\n`, { mode: 0o600 });
    const serving = (health: Record<string, unknown>): typeof globalThis.fetch =>
      (async () => new Response(JSON.stringify(health), {
        status: 200, headers: { 'content-type': 'application/json' },
      })) as unknown as typeof globalThis.fetch;
    const admitted = await probeClineHub({ env: capturedEnv, homeDir: fake.root, fetcher: serving(recorded.health) });
    check('the captured 3.0.75 Hub (core 0.2.1) record and /health are admitted for Drive',
      admitted !== undefined
        && admitted.hubId === recorded.discovery.hubId
        && admitted.coreVersion === '0.2.1'
        && recorded.health.hubId === recorded.discovery.hubId,
      JSON.stringify(admitted && { hubId: admitted.hubId, coreVersion: admitted.coreVersion }));
    check('a /health that names another Hub than the record is refused',
      await probeClineHub({
        env: capturedEnv, homeDir: fake.root, fetcher: serving({ ...recorded.health, hubId: 'hub_replacement' }),
      }) === undefined);
    const { hubId: _hubId, ...withoutHubId } = recorded.health;
    check('a /health without hubId (core 0.0.82) is still judged by the remaining fields',
      (await probeClineHub({ env: capturedEnv, homeDir: fake.root, fetcher: serving(withoutHubId) }))?.hubId
        === recorded.discovery.hubId);
  }

  writeHubVersion('0.0.81');
  check('a Hub core below the floor is refused by discovery',
    await readClineHubDiscovery({ env, homeDir: fake.root }) === undefined);
  check('a Hub core below the floor is refused by the health probe',
    await probeClineHub({ env, homeDir: fake.root, fetcher: healthAt('0.0.81') }) === undefined);

  // Flooring the probe must not cost the record-vs-reality check: both values
  // clear the floor here, so the disagreement alone is what refuses them.
  writeHubVersion('0.0.83');

  // The CLI floor and the Hub core floor must agree, for every measured build.
  //
  // They did not. 3.0.60 cleared the CLI gate, was advertised by doctor as the
  // minimum, and shipped `@cline/core 0.0.81` -- which this Hub floor refuses.
  // `probeClineHub` is the sole entry to the managed lane, so that operator was
  // told they were supported and then failed every Create, Drive and Resume.
  // The two floors are now derived from one table; this pins them together.
  for (const [cli, core] of Object.entries(CLINE_MEASURED_HUB_CORE)) {
    check(`measured CLI ${cli} and its Hub core ${core} agree on Drive`,
      clineVersionAllowsDrive(cli) === clineHubCoreVersionSupported(core),
      `cliDrives=${clineVersionAllowsDrive(cli)} hubOk=${clineHubCoreVersionSupported(core)}`);
  }
  // Not `clineVersionAllowsDrive(floor)`, which is true of any parsable floor
  // and was therefore true before the derivation existed. What matters is that
  // the floor came OUT of the measured list, so it names a build with evidence
  // behind it rather than an arbitrary version string.
  check('the advertised CLI floor is one of the measured builds',
    CLINE_MEASURED_VERSIONS.includes(CLINE_MINIMUM_SUPPORTED_VERSION),
    `${CLINE_MINIMUM_SUPPORTED_VERSION} in [${CLINE_MEASURED_VERSIONS.join(', ')}]`);
  check('and every measured build below it is refused, in step with its Hub core',
    CLINE_MEASURED_VERSIONS.every((cli) =>
      clineVersionAllowsDrive(cli) === clineHubCoreVersionSupported(CLINE_MEASURED_HUB_CORE[cli])),
    JSON.stringify(CLINE_MEASURED_VERSIONS.map((cli) =>
      `${cli}:${String(clineVersionAllowsDrive(cli))}`)));
  check('the CLI floor ships a Hub core at or above the Hub floor',
    clineHubCoreVersionSupported(CLINE_MEASURED_HUB_CORE[CLINE_MINIMUM_SUPPORTED_VERSION]),
    `${CLINE_MINIMUM_SUPPORTED_VERSION} -> ${String(CLINE_MEASURED_HUB_CORE[CLINE_MINIMUM_SUPPORTED_VERSION])}`);

  writeHubVersion(CLINE_HUB_CORE_MINIMUM_VERSION);

  // Without COSYNCING_CLINE_PROVIDER/_MODEL, a Hub with `providers.list` offers the providers its
  // managed profile has configured, each with the models Cline lists for it. The replies are the
  // ones a 3.0.76 Hub gave for a profile with DeepSeek and an OpenAI-compatible endpoint configured.
  {
    const catalogProfile = join(fake.root, 'managed-cline-catalog');
    const catalogDiscoveryPath = join(catalogProfile, 'locks', 'hub', 'cosyncing.json');
    mkdirSync(join(catalogProfile, 'locks', 'hub'), { recursive: true });
    const writeCatalogDiscovery = (capabilities: readonly string[]): void => {
      writeFileSync(catalogDiscoveryPath, `${JSON.stringify({
        hubId: 'fixture-catalog-hub',
        protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
        capabilities: ['session.create', 'session.run', 'session.abort', 'run.enqueue', 'run.list', 'stream.replay', ...capabilities],
        coreVersion: captured076.hubCoreVersion,
        authToken: 'fixture-owner-token',
        host: '127.0.0.1',
        port: 25464,
        url: 'ws://127.0.0.1:25464/hub',
        pid: process.pid,
        startedAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      })}\n`, { mode: 0o600 });
    };
    writeCatalogDiscovery(captured076.providers.capabilities);
    const { COSYNCING_CLINE_PROVIDER: _provider, COSYNCING_CLINE_MODEL: _model, ...unpaired } = env;
    const catalogEnv: NodeJS.ProcessEnv = {
      ...unpaired,
      COSYNCING_CLINE_PROFILE_DIR: catalogProfile,
      FAKE_CLINE_MANAGED_DATA_ROOT: catalogProfile,
    };
    const catalogHub = new FakeHub(catalogProfile, fake.cwd);
    const capturedCatalog: FakeProviderCatalog = {
      list: captured076.providers.list,
      models: captured076.providers.models,
    };
    catalogHub.providerCatalog = capturedCatalog;
    let catalogClock = Date.parse('2026-11-28T01:00:00.000Z');
    let catalogOwnershipChecks = 0;
    const catalogTraces: string[] = [];
    // Every `/health` probe the catalog adapters send, so a sweep's probe count can be asserted.
    let catalogHealthProbes = 0;
    const catalogHealth = healthAt(captured076.hubCoreVersion) as unknown as () => Promise<Response>;
    const countedCatalogHealth = (async () => {
      catalogHealthProbes += 1;
      return catalogHealth();
    }) as unknown as typeof globalThis.fetch;
    const catalogAdapter = (adapterEnv: NodeJS.ProcessEnv, catalogTimeoutMs?: number) => new ClineAdapter({
      command: fake.path,
      env: adapterEnv,
      homeDir: fake.root,
      fetcher: countedCatalogHealth,
      hubSocketFactory: catalogHub.socketFactory,
      isManagedHostOwned: async () => {
        catalogOwnershipChecks += 1;
        return true;
      },
      trace: (event) => { catalogTraces.push(JSON.stringify(event)); },
      now: () => catalogClock,
      ...(catalogTimeoutMs === undefined ? {} : { catalogTimeoutMs }),
    });
    const unpairedAdapter = catalogAdapter(catalogEnv);
    // The managed profile holds no session yet, so no row could use a writer.
    const probesBeforeEmptySweep = catalogHealthProbes;
    await unpairedAdapter.discoverSessions();
    check('a sweep with no managed session sends no Hub probe, with the pair unset',
      catalogHealthProbes === probesBeforeEmptySweep,
      `probes=${catalogHealthProbes - probesBeforeEmptySweep}`);
    // Each model carries the context window Cline's own catalog states for it.
    const expectedCatalog = [
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-v4-flash', label: 'deepseek-v4-flash', contextWindow: 128000 },
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-flash', label: 'DeepSeek V4.1 Flash 1017', contextWindow: 1048576 },
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', contextWindow: 1048576 },
      { providerID: 'openai-compatible', providerLabel: 'OpenAI Compatible', modelID: 'gpt-4o', label: 'gpt-4o', contextWindow: 128000 },
    ];
    const listed = await unpairedAdapter.listModels!();
    check('without the pair, the picker lists the configured providers in Hub order, each provider default first, with its catalog context window',
      JSON.stringify(listed) === JSON.stringify(expectedCatalog),
      JSON.stringify(listed));
    check('and Create is available from them, with one catalog read for both answers',
      await unpairedAdapter.canCreateSession() && catalogHub.providerListCalls === 1,
      `calls=${catalogHub.providerListCalls}`);
    check('the catalog client advertises no capability, so no approval is ever routed to it',
      catalogHub.frames.some((frame) => frame.envelope?.command === 'client.register'
        && Array.isArray(frame.envelope.payload.capabilities)
        && frame.envelope.payload.capabilities.length === 0)
        && catalogHub.activeSocketCount() === 0);
    await assert.rejects(
      unpairedAdapter.createSession!({ directory: fake.cwd, model: { providerID: 'openai-compatible', modelID: 'fixture-model' } }),
      /must match the configured isolated native profile/u,
    );
    await assert.rejects(
      unpairedAdapter.createSession!({ directory: fake.cwd, model: { providerID: 'anthropic', modelID: 'claude-sonnet-5-5' } }),
      /must match the configured isolated native profile/u,
    );
    await assert.rejects(
      unpairedAdapter.createSession!({
        directory: fake.cwd,
        model: { providerID: 'openai-compatible', modelID: 'gpt-4o', reasoningEffort: 'high' },
      }),
      /must match the configured isolated native profile/u,
    );
    check('Create refuses a model the Hub does not list, a provider it does not report configured, and a reasoning effort',
      !catalogHub.frames.some((frame) => frame.envelope?.command === 'session.create'));
    const catalogCreated = await unpairedAdapter.createSession!({
      directory: fake.cwd,
      model: { providerID: 'openai-compatible', modelID: 'gpt-4o' },
      permissionMode: 'auto',
    });
    const catalogCreate = catalogHub.frames.find((frame) => frame.envelope?.command === 'session.create')?.envelope.payload;
    check('Create with a listed model sends that provider and model, and the session carries no picker-only label',
      JSON.stringify(catalogCreated.currentModel)
        === JSON.stringify({ providerID: 'openai-compatible', modelID: 'gpt-4o', label: 'gpt-4o' })
        && catalogCreate?.sessionConfig.providerId === 'openai-compatible'
        && catalogCreate.sessionConfig.modelId === 'gpt-4o'
        && catalogCreate.modelSelection.provider === 'openai-compatible'
        && catalogCreate.modelSelection.model === 'gpt-4o'
        && catalogCreate.metadata.model === 'gpt-4o',
      JSON.stringify({ currentModel: catalogCreated.currentModel, create: catalogCreate?.sessionConfig }));
    const catalogConnection = await unpairedAdapter.attach(catalogCreated.id, 'resume');
    check('a driven session lists the models of its own provider only; this profile lists one',
      JSON.stringify(await catalogConnection.listModels!())
        === JSON.stringify([expectedCatalog.find((model) => model.providerID === 'openai-compatible')]));
    await catalogConnection.close();
    check('every answer so far came from the one cached catalog read', catalogHub.providerListCalls === 1,
      `calls=${catalogHub.providerListCalls}`);
    // The roster sweeps on a timer; only the picker, Create and Resume read the catalog.
    catalogClock += 60_001;
    const probesBeforeSweep = catalogHealthProbes;
    const sweepRows = await unpairedAdapter.discoverSessions();
    check('a roster sweep never reads the catalog, even after the cached read has expired, and probes the Hub once',
      catalogHub.providerListCalls === 1
        && catalogHealthProbes - probesBeforeSweep === 1
        && sweepRows.some((row) => row.id === catalogCreated.id && row.control?.drive.supported === true),
      `calls=${catalogHub.providerListCalls} probes=${catalogHealthProbes - probesBeforeSweep}`);
    // A managed row with a stored boundary compares it against the Hub's epoch. That comparison and
    // the writer check share the sweep's one probe rather than each sending their own. The stored
    // boundary names an earlier Hub, so the sweep drops it without opening a Hub client.
    const boundarySweeper = new ClineAdapter({
      command: fake.path,
      env: catalogEnv,
      homeDir: fake.root,
      fetcher: countedCatalogHealth,
      hubSocketFactory: catalogHub.socketFactory,
      isManagedHostOwned: async () => true,
      now: () => catalogClock,
      resolveStoredDriveState: () => ({
        historyBoundary: clineHubHistoryIdentity(catalogProfile, catalogCreated.id, 'earlier-hub:2026-11-27T00:00:00.000Z', []),
      }),
    });
    const probesBeforeBoundarySweep = catalogHealthProbes;
    const boundaryRows = await boundarySweeper.discoverSessions();
    check('a sweep that also checks a stored boundary still probes the Hub once',
      catalogHealthProbes - probesBeforeBoundarySweep === 1
        && boundaryRows.some((row) => row.id === catalogCreated.id),
      `probes=${catalogHealthProbes - probesBeforeBoundarySweep}`);

    const pairedAdapter = catalogAdapter({
      ...catalogEnv,
      COSYNCING_CLINE_PROVIDER: 'openai-compatible',
      COSYNCING_CLINE_MODEL: 'fixture-model',
    });
    check('the pair, when set, still decides, because the Cline catalog cannot name an endpoint model',
      JSON.stringify(await pairedAdapter.listModels!())
        === JSON.stringify([{ providerID: 'openai-compatible', modelID: 'fixture-model', label: 'fixture-model' }])
        && await pairedAdapter.canCreateSession()
        && catalogHub.providerListCalls === 1);

    catalogClock += 60_001;
    catalogHub.providerCatalog = {
      ...capturedCatalog,
      list: {
        providers: (capturedCatalog.list.providers as Array<Record<string, unknown>>)
          .map((provider) => ({ ...provider, configured: false })),
      },
    };
    check('a profile with no configured provider offers no model and no Create, once the cached read expires',
      JSON.stringify(await unpairedAdapter.listModels!()) === '[]'
        && !await unpairedAdapter.canCreateSession()
        && catalogHub.providerListCalls === 2,
      `calls=${catalogHub.providerListCalls}`);

    catalogClock += 60_001;
    catalogHub.providerCatalog = undefined;
    await assert.rejects(unpairedAdapter.listModels!(), /providers\.list failed/u);
    const socketsAfterFailure = catalogHub.protocols.length;
    const listCallsAfterFailure = catalogHub.providerListCalls;
    check('a catalog the Hub fails to return is no answer rather than an empty one, and leaves Create off',
      !await unpairedAdapter.canCreateSession());
    check('inside the failure window the failed read is answered again without reconnecting',
      catalogHub.protocols.length === socketsAfterFailure
        && catalogHub.providerListCalls === listCallsAfterFailure,
      `sockets=${catalogHub.protocols.length - socketsAfterFailure} calls=${catalogHub.providerListCalls - listCallsAfterFailure}`);
    catalogClock += CLINE_HUB_CATALOG_FAILURE_TTL_MS + 1;
    await assert.rejects(unpairedAdapter.listModels!(), /providers\.list failed/u);
    check('and once the window passes the catalog is read again',
      catalogHub.protocols.length === socketsAfterFailure + 1
        && catalogHub.providerListCalls === listCallsAfterFailure + 1,
      `sockets=${catalogHub.protocols.length - socketsAfterFailure} calls=${catalogHub.providerListCalls - listCallsAfterFailure}`);

    // Cline 3.0.75 (Hub core 0.2.1) answers in the same shapes as 3.0.76 (core 0.2.2).
    catalogClock += 60_001;
    catalogHub.providerCatalog = { list: captured076.providers021.list, models: captured076.providers021.models };
    const listed021 = await unpairedAdapter.listModels!();
    check('a core 0.2.1 Hub, captured from Cline 3.0.75, yields the same picker',
      captured076.providers021.coreVersion === '0.2.1'
        && JSON.stringify(listed021) === JSON.stringify(expectedCatalog),
      JSON.stringify(listed021));

    // `providers.list` carries each configured provider's API key in clear, in `apiKey` and in
    // `configValues.apiKey` (measured on both cores; the fixture drops them). A recognisable fake
    // key must not reach the picker, a trace, or an error, read whole or refused as malformed.
    const fakeKey = 'sk-fixture-provider-key-4f1c9e';
    const keyed = (capturedCatalog.list.providers as Array<Record<string, unknown>>).map((provider) =>
      provider.configured === true
        ? { ...provider, apiKey: fakeKey, configValues: { apiKey: fakeKey, baseUrl: 'https://provider.invalid/v1' } }
        : provider);
    catalogClock += 60_001;
    catalogHub.providerCatalog = {
      list: { providers: keyed, settingsPath: '/fixture/settings/providers.json' },
      models: Object.fromEntries(Object.entries(capturedCatalog.models).map(([id, reply]) => [id, { ...reply, apiKey: fakeKey }])),
    };
    const keyedListed = await unpairedAdapter.listModels!();
    const keyedCreatable = await unpairedAdapter.canCreateSession();
    catalogClock += 60_001;
    catalogHub.providerCatalog = {
      list: { providers: Object.fromEntries(keyed.map((provider) => [String(provider.id), provider])), apiKey: fakeKey },
      models: capturedCatalog.models,
    };
    const malformed = await unpairedAdapter.listModels!().then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)),
    );
    check('a key in the catalog reply reaches no model, trace or error, whether the reply is read or refused',
      JSON.stringify(keyedListed) === JSON.stringify(expectedCatalog)
        && keyedCreatable
        && /providers\.list reply is not the measured shape/u.test(malformed)
        && !JSON.stringify(keyedListed).includes(fakeKey)
        && !malformed.includes(fakeKey)
        && !catalogTraces.some((entry) => entry.includes(fakeKey)),
      JSON.stringify({ malformed: malformed.split('\n')[0], traces: catalogTraces.length }));

    catalogHub.providerCatalog = capturedCatalog;

    // A Hub that answers `/health` but never registers the catalog client. `GET /api/agents` waits
    // on Create availability, so the whole read, registration included, stays inside its budget
    // rather than the client's 30 s registration default. The guard is far above that budget.
    catalogHub.stallRegistration = true;
    const stalledAdapter = catalogAdapter(catalogEnv, 50);
    const stalledSockets = catalogHub.protocols.length;
    const listCallsBeforeStall = catalogHub.providerListCalls;
    let stallGuard: ReturnType<typeof setTimeout> | undefined;
    const stalledAnswer = await Promise.race([
      stalledAdapter.canCreateSession(),
      new Promise<'still waiting'>((resolve) => { stallGuard = setTimeout(() => resolve('still waiting'), 5_000); }),
    ]);
    clearTimeout(stallGuard);
    check('a Hub that stalls registration leaves Create off within the catalog budget, and its socket closed',
      stalledAnswer === false
        && catalogHub.protocols.length === stalledSockets + 1
        && catalogHub.activeSocketCount() === 0
        && catalogHub.providerListCalls === listCallsBeforeStall,
      JSON.stringify({ stalledAnswer, sockets: catalogHub.protocols.length - stalledSockets }));
    check('a second call inside the failure window answers at once, without reconnecting',
      !await stalledAdapter.canCreateSession()
        && catalogHub.protocols.length === stalledSockets + 1,
      `sockets=${catalogHub.protocols.length - stalledSockets}`);
    catalogHub.stallRegistration = false;

    writeCatalogDiscovery([]);
    const ownershipBeforeBareHub = catalogOwnershipChecks;
    const listCallsBeforeBareHub = catalogHub.providerListCalls;
    check('a Hub without the provider commands keeps Create on the pair, and asks neither the Hub nor ownership',
      JSON.stringify(await unpairedAdapter.listModels!()) === '[]'
        && !await unpairedAdapter.canCreateSession()
        && catalogHub.providerListCalls === listCallsBeforeBareHub
        && catalogOwnershipChecks === ownershipBeforeBareHub,
      `calls=${catalogHub.providerListCalls - listCallsBeforeBareHub} ownership=${catalogOwnershipChecks - ownershipBeforeBareHub}`);
    rmSync(catalogProfile, { recursive: true, force: true });
  }

  // A Cline 3.0.76 Hub (core 0.2.2) takes a prompt's attachments, asks the session's creator its
  // `ask_question` questions, and switches the session's model. Each exchange below is held to the
  // shapes the prompt fixture captured from one (`cline-3.0.76-prompt-redacted.json`).
  {
    const prompt076 = JSON.parse(readFileSync(new URL('./fixtures/cline-3.0.76-prompt-redacted.json', import.meta.url), 'utf8'));
    const promptProfile = join(fake.root, 'managed-cline-prompt');
    mkdirSync(join(promptProfile, 'locks', 'hub'), { recursive: true });
    writeFileSync(join(promptProfile, 'locks', 'hub', 'cosyncing.json'), `${JSON.stringify({
      hubId: 'fixture-prompt-hub',
      protocolVersion: CLINE_HUB_PROTOCOL_VERSION,
      capabilities: ['session.create', 'session.run', 'session.abort', 'run.enqueue', 'run.list', 'stream.replay',
        ...captured076.providers.capabilities],
      coreVersion: prompt076.hubCoreVersion,
      authToken: 'fixture-owner-token',
      host: '127.0.0.1',
      port: 25464,
      url: 'ws://127.0.0.1:25464/hub',
      pid: process.pid,
      startedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    })}\n`, { mode: 0o600 });
    const { COSYNCING_CLINE_PROVIDER: _promptProvider, COSYNCING_CLINE_MODEL: _promptModel, ...promptBase } = env;
    const promptHub = new FakeHub(promptProfile, fake.cwd);
    promptHub.providerCatalog = { list: captured076.providers.list, models: captured076.providers.models };
    const promptAdapter = new ClineAdapter({
      command: fake.path,
      env: { ...promptBase, COSYNCING_CLINE_PROFILE_DIR: promptProfile, FAKE_CLINE_MANAGED_DATA_ROOT: promptProfile },
      homeDir: fake.root,
      fetcher: healthAt(prompt076.hubCoreVersion),
      hubSocketFactory: promptHub.socketFactory,
      isManagedHostOwned: async () => true,
    });
    const approveTurn = async (connection: SessionConnection, turn: Promise<void>): Promise<void> => {
      await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
      const permission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
      await connection.respondPermission(permission!.requestId, 'approve');
      await turn;
    };
    const commandFrames = (command: string) => promptHub.frames.filter((frame) => frame.envelope?.command === command);
    const usersOf = (rows: readonly AgentMessage[]) => rows
      .filter((row): row is Extract<AgentMessage, { type: 'user-message' }> => row.type === 'user-message');

    const created = await promptAdapter.createSession!({
      directory: fake.cwd,
      model: { providerID: 'deepseek', modelID: 'deepseek-v4-flash' },
      permissionMode: 'ask',
    });
    const create = commandFrames('session.create').at(-1)?.envelope;
    check('Create on a core 0.2.2 Hub adds the captured ask_question executor, lets it run unapproved, and records its client',
      JSON.stringify(create?.payload.runtimeOptions.clientContributions) === JSON.stringify(prompt076.question.createContributions)
        && JSON.stringify(create?.payload.toolPolicies.ask_question) === JSON.stringify({ autoApprove: true, enabled: true })
        && create?.payload.toolPolicies['*'].autoApprove === false
        && create?.payload.metadata.cosyncingDriveClient === create?.clientId
        && promptHub.creatorClientId === create?.clientId,
      JSON.stringify(create?.payload.runtimeOptions));
    const first = await promptAdapter.attach(created.id, 'resume');
    const deepseek = [
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-v4-flash', label: 'deepseek-v4-flash', contextWindow: 128000 },
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-flash', label: 'DeepSeek V4.1 Flash 1017', contextWindow: 1048576 },
      { providerID: 'deepseek', providerLabel: 'DeepSeek', modelID: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', contextWindow: 1048576 },
    ];
    check('a driven session offers the models its provider lists, each with its context window, and no other provider',
      JSON.stringify(await first.listModels!()) === JSON.stringify(deepseek),
      JSON.stringify(await first.listModels!()));

    // Attachments: the image as a data URI and the text file by its inbox path, as captured.
    const capturedAttach = prompt076.attachments.messages[0];
    const inbox = join(fake.cwd, '.cosyncing', 'inbox');
    mkdirSync(inbox, { recursive: true });
    const pixel = join(inbox, 'pixel.png');
    const note = join(inbox, 'note.txt');
    const blob = join(inbox, 'blob.bin');
    writeFileSync(pixel, Buffer.from(capturedAttach.content[1].data, 'base64'));
    writeFileSync(note, capturedAttach.content[2].content);
    writeFileSync(blob, Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const outside = join(fake.root, 'outside.txt');
    writeFileSync(outside, 'not staged');
    const live: AgentMessage[] = [];
    const unsubscribe = first.subscribe((row) => live.push(row));
    await approveTurn(first, first.sendPrompt({
      text: 'ATTACH: what did I send?',
      files: [
        { name: 'pixel.png', mimeType: 'image/png', brokerPath: pixel },
        { name: 'note.txt', mimeType: 'text/plain', brokerPath: note },
      ],
      clientMessageId: 'client-attach',
    }));
    const sentAttachments = commandFrames('run.start').at(-1)?.envelope.payload.attachments;
    const persistedAttach = promptHub.snapshotMessages().find((message) => message.role === 'user'
      && message.content.length === 3);
    const capturedRow = JSON.parse(JSON.stringify(capturedAttach.content).replaceAll('/workspace', fake.cwd));
    check('an attachment prompt sends the image as a data URI and the file by its inbox path, as captured',
      isDeepStrictEqual(sentAttachments, JSON.parse(
        JSON.stringify(prompt076.attachments.runStart.attachments).replaceAll('/workspace', fake.cwd),
      )),
      JSON.stringify(sentAttachments).slice(0, 300));
    check('and its persisted echo carries the image and file blocks the Hub wrote',
      isDeepStrictEqual(persistedAttach?.content.slice(1), capturedRow.slice(1)),
      JSON.stringify(persistedAttach?.content.slice(1)).slice(0, 300));
    let history = await first.getHistory();
    const attachUser = usersOf(history).find((row) => row.clientKey === 'client-attach');
    check('the settled prompt is the sender\'s own row, with its image counted and its file shown as context',
      attachUser?.text === 'ATTACH: what did I send?' && attachUser.imageCount === 1
        && live.some((row) => row.type === 'user-message' && row.key === 'client-attach' && row.imageCount === 1)
        && history.some((row) => row.type === 'event' && (row.payload as { source?: string }).source === 'Cline attached file')
        && first.info.control?.drive.state === 'driving',
      JSON.stringify(attachUser));
    const runsBeforeRefusals = commandFrames('run.start').length;
    await assert.rejects(first.sendPrompt({
      text: 'and this binary?', files: [{ name: 'blob.bin', mimeType: 'application/octet-stream', brokerPath: blob }],
      clientMessageId: 'client-binary',
    }), /blob\.bin is binary/u);
    await assert.rejects(first.sendPrompt({
      text: 'from elsewhere', files: [{ name: 'outside.txt', mimeType: 'text/plain', brokerPath: outside }],
      clientMessageId: 'client-outside',
    }), /not staged in the session inbox/u);
    check('a binary file, which the Hub would read as an error, and a file outside the inbox are refused unsent',
      commandFrames('run.start').length === runsBeforeRefusals
        && (await first.getPending!()).length === 0);
    await approveTurn(first, first.sendPrompt({
      text: '', files: [{ name: 'pixel.png', mimeType: 'image/png', brokerPath: pixel }], clientMessageId: 'client-image-only',
    }));
    history = await first.getHistory();
    const imageOnly = usersOf(history).find((row) => row.clientKey === 'client-image-only');
    check('an image-only prompt is sent with an empty text, as captured, and settles as the sender\'s row',
      commandFrames('run.start').at(-1)?.envelope.payload.prompt === ''
        && imageOnly?.text === '' && imageOnly.imageCount === 1
        && first.info.control?.drive.state === 'driving',
      JSON.stringify(imageOnly));

    // ask_question: the card is the existing question card, and the answer goes back to the Hub.
    const question = prompt076.question as CapturedQuestion;
    promptHub.askQuestionNext(question);
    const asked = first.sendPrompt({ text: 'ASK_Q: ask me which colour.', clientMessageId: 'client-question' });
    await waitWhile(async () => !(await first.getPending!()).some((row) => row.type === 'question-request'));
    const card = (await first.getPending!()).find((row): row is Extract<AgentMessage, { type: 'question-request' }> =>
      row.type === 'question-request');
    check('ask_question opens the existing question card with Cline\'s question and options',
      JSON.stringify(card?.questions) === JSON.stringify([{
        question: question.requested.payload.payload.args[0],
        options: question.requested.payload.payload.args[1].map((label: string) => ({ label })),
      }]) && first.info.status === 'needs-input',
      JSON.stringify(card));
    await first.answerQuestion!(card!.requestId, [['Blue']]);
    await asked;
    const answered = commandFrames('capability.respond').at(-1)?.envelope.payload;
    history = await first.getHistory();
    check('the answer goes back as the captured capability.respond, and the card closes with it',
      JSON.stringify(answered) === JSON.stringify({ ...question.respond, requestId: card!.requestId })
        && live.some((row) => row.type === 'question-resolved' && row.requestId === card!.requestId
          && JSON.stringify(row.answers) === JSON.stringify([['Blue']])),
      JSON.stringify(answered));
    check('the answered turn settles as one prompt, its answer as the tool result and Cline\'s hook row as context',
      usersOf(history).filter((row) => row.turnId === usersOf(history).find((user) => user.clientKey === 'client-question')?.turnId).length === 1
        && history.some((row) => row.type === 'tool-result' && row.toolName === 'ask_question' && row.result === 'Blue')
        && history.some((row) => row.type === 'event' && (row.payload as { source?: string }).source === 'Cline hook context')
        && history.some((row) => row.type === 'model-output' && row.text === 'GOT:Blue')
        && first.info.control?.drive.state === 'driving',
      JSON.stringify(usersOf(history).map((row) => row.text)));
    promptHub.askQuestionNext(question);
    const dismissed = first.sendPrompt({ text: 'ASK_Q: dismiss this one.', clientMessageId: 'client-dismiss' });
    await waitWhile(async () => !(await first.getPending!()).some((row) => row.type === 'question-request'));
    const dismissCard = (await first.getPending!()).find((row) => row.type === 'question-request')!;
    await first.rejectQuestion!(dismissCard.type === 'question-request' ? dismissCard.requestId : '');
    await dismissed;
    const dismissal = promptHub.snapshotMessages().filter((message) => message.content[0]?.type === 'tool_result').at(-1);
    check('dismissing sends an empty answer, which Cline records as its own "did not answer" tool error',
      commandFrames('capability.respond').at(-1)?.envelope.payload.payload.result === ''
        && JSON.stringify(dismissal?.content[0]?.content) === JSON.stringify(question.emptyAnswerResult.content[0]!.content)
        && live.some((row) => row.type === 'question-resolved' && dismissCard.type === 'question-request'
          && row.requestId === dismissCard.requestId && row.answers === undefined)
        && first.info.control?.drive.state === 'driving');

    // Model switch: the next turn runs on another model of the same provider.
    await approveTurn(first, first.sendPrompt({
      text: 'SWITCH: hello',
      model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' },
      clientMessageId: 'client-switch',
    }));
    const switchIndex = promptHub.frames.findIndex((frame) => frame.envelope?.command === 'session.update_connection');
    const switchRun = promptHub.frames.findIndex((frame) => frame.envelope?.command === 'run.start'
      && frame.envelope.payload.prompt === 'SWITCH: hello');
    const update = promptHub.frames[switchIndex]?.envelope.payload;
    check('a listed model is switched to with the captured session.update_connection, before the turn it was sent with',
      switchIndex >= 0 && switchIndex < switchRun
        && JSON.stringify(Object.keys(update ?? {})) === JSON.stringify(Object.keys(prompt076.modelSwitch.command))
        && JSON.stringify(update) === JSON.stringify({
          sessionId: created.id, updates: { providerId: 'deepseek', modelId: 'deepseek-v4-pro' },
        })
        && JSON.stringify(first.info.currentModel)
          === JSON.stringify({ providerID: 'deepseek', modelID: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' })
        && live.some((row) => row.type === 'metadata-update'
          && (row.value as { currentModel?: { modelID?: string } }).currentModel?.modelID === 'deepseek-v4-pro'),
      JSON.stringify(update));
    const switchesBefore = commandFrames('session.update_connection').length;
    await assert.rejects(first.sendPrompt({ text: 'x', model: { providerID: 'openai-compatible', modelID: 'gpt-4o' } }), /own provider/u);
    await assert.rejects(first.sendPrompt({ text: 'x', model: { providerID: 'deepseek', modelID: 'deepseek-unlisted' } }), /does not list/u);
    await assert.rejects(first.sendPrompt({
      text: 'x', model: { providerID: 'deepseek', modelID: 'deepseek-v4-flash', reasoningEffort: 'high' },
    }), /reasoning effort/u);
    const row = (await promptAdapter.discoverSessions()).find((session) => session.id === created.id);
    check('another provider, an unlisted model and a reasoning effort are refused unsent; the roster follows the switch',
      commandFrames('session.update_connection').length === switchesBefore
        && row?.currentModel?.modelID === 'deepseek-v4-pro',
      JSON.stringify(row?.currentModel));
    unsubscribe();
    await first.close();

    // A later Resume registers under the creating client's id, which is the one the Hub asks.
    const second = await promptAdapter.attach(created.id, 'resume');
    const registered = commandFrames('client.register').at(-1)?.envelope.payload.clientId;
    promptHub.askQuestionNext(question);
    const askedAgain = second.sendPrompt({ text: 'ASK_Q: ask again.', clientMessageId: 'client-question-again' });
    await waitWhile(async () => !(await second.getPending!()).some((row) => row.type === 'question-request'));
    const againCard = (await second.getPending!()).find((row) => row.type === 'question-request')!;
    await second.answerQuestion!(againCard.type === 'question-request' ? againCard.requestId : '', [['Red']]);
    await askedAgain;
    check('a Resume after the creating connection closed is asked, and answers, the session\'s questions',
      registered === promptHub.creatorClientId
        && (await second.getHistory()).some((entry) => entry.type === 'model-output' && entry.text === 'GOT:Red')
        && second.info.control?.drive.state === 'driving',
      `registered=${String(registered)} creator=${String(promptHub.creatorClientId)}`);
    await second.close();
    rmSync(inbox, { recursive: true, force: true });
    rmSync(outside, { force: true });
    rmSync(promptProfile, { recursive: true, force: true });
  }

  const hub = new FakeHub(profile, fake.cwd);
  let boundary: HistorySourceIdentity | undefined;
  let storedPromptCorrelations: ClinePromptCorrelation[] = [];
  let storedTerminalSummaries: ClineTerminalSummary[] = [];
  const recordPromptCorrelation = (correlation: ClinePromptCorrelation): void => {
    storedPromptCorrelations = [
      ...storedPromptCorrelations.filter((entry) =>
        entry.nativeMessageId !== correlation.nativeMessageId),
      { ...correlation },
    ].slice(-64);
  };
  const recordBoundary = (record: {
    historyBoundary: HistorySourceIdentity;
    terminalSummary?: ClineTerminalSummary;
  }): void => {
    boundary = { ...record.historyBoundary };
    if (record.terminalSummary) {
      storedTerminalSummaries = [
        ...storedTerminalSummaries.filter((entry) => entry.key !== record.terminalSummary?.key),
        { ...record.terminalSummary },
      ].slice(-64);
    }
  };
  let unsafeStops = 0;
  let revokedStoredEligibility = 0;
  let managedOwnershipChecks = 0;
  const unsafeStop = async () => { unsafeStops += 1; };
  const adapter = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: async () => {
      managedOwnershipChecks += 1;
      return true;
    },
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => boundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundary,
      promptCorrelations: storedPromptCorrelations,
      terminalSummaries: storedTerminalSummaries,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      revokedStoredEligibility += 1;
      boundary = undefined;
      storedPromptCorrelations = [];
      storedTerminalSummaries = [];
    },
    recordStoredDriveBoundary: recordBoundary,
    recordStoredPromptCorrelation: (record) => recordPromptCorrelation(record.correlation),
  });
  check('production Cline advertises managed Hub Create/Resume only when ready and owned',
    adapter.capabilities.integrationKind === 'http-websocket'
      && adapter.capabilities.supportsResume
      && adapter.capabilities.permissionGranularity === 'per-tool'
      && await adapter.canCreateSession());
  const descriptor = await adapter.describeManagedHost();
  // The address triple is the whole isolation guarantee: it is what keeps this
  // Hub off the owner's own default-port Hub. Since 3.0.61 dropped the daemon
  // flag and its address arguments, the environment is the only place left to
  // state it, so assert it there — and assert the removed flag is NOT passed,
  // because 3.0.61 exits 1 on an unknown option rather than ignoring it.
  check('managed descriptor isolates profile, port, discovery, and native daemon launch',
    descriptor.identityKey.includes(profile)
      && descriptor.serving?.port === 25464
      && descriptor.launch?.args.length === 2
      && descriptor.launch?.args[0] === '--cwd'
      && descriptor.launch?.env?.CLINE_RUN_AS_HUB_DAEMON === '1'
      && descriptor.launch?.env?.CLINE_HUB_HOST === '127.0.0.1'
      && descriptor.launch?.env?.CLINE_HUB_PORT === '25464'
      && descriptor.launch?.env?.CLINE_HUB_PATHNAME === '/hub'
      && descriptor.launch?.env?.CLINE_NO_AUTO_UPDATE === '1'
      && descriptor.launch?.env?.CLINE_DATA_DIR === profile
      && descriptor.launch?.env?.CLINE_SESSION_DATA_DIR === join(profile, 'sessions')
      && descriptor.launch?.env?.CLINE_HUB_DISCOVERY_PATH === discoveryPath);

  // The roster leg's `cline --version` is cached per executable IDENTITY. Sweeps
  // land every 5m05-5m20 and each probe cost 1.65-2.06 s on the owner's host,
  // so a five-minute cache re-probed on nearly every sweep. A private copy of
  // the fake keeps this cache entry apart from every other adapter in this
  // file, and the clock is the adapter's own.
  {
    const probeTarget = join(fake.root, 'cline-version-cache.mjs');
    // A whole-second mtime, as an installer that keeps file times leaves it.
    // The replacement below has the same bytes and the same mtime, so only its
    // inode and ctime can tell it apart.
    const installedAt = new Date('2026-11-23T00:15:41.000Z');
    const install = (path: string): void => {
      writeFileSync(path, readFileSync(fake.path));
      chmodSync(path, 0o755);
      utimesSync(path, installedAt, installedAt);
    };
    install(probeTarget);
    const probedPath = realpathSync(probeTarget);
    let clock = Date.parse('2026-11-23T01:00:00.000Z');
    const sweeper = new ClineAdapter({ command: probeTarget, env, homeDir: fake.root, fetcher, now: () => clock });
    const probes = () => fake.ledger().filter((entry) =>
      entry.kind === 'version-probe' && entry.script === probedPath);
    const sweep = async (): Promise<number> => {
      await sweeper.discoverSessions();
      return probes().length;
    };
    const first = await sweep();
    clock += 5 * 60_000 + 5_000;
    const second = await sweep();
    clock += 5 * 60_000 + 20_000;
    const third = await sweep();
    check('an unchanged binary is probed once across sweeps that cross the old five-minute expiry',
      first === 1 && second === 1 && third === 1,
      JSON.stringify({ first, second, third }));
    const before = statSync(probeTarget);
    install(`${probeTarget}.next`);
    renameSync(`${probeTarget}.next`, probeTarget);
    const after = statSync(probeTarget);
    check('the replacement matches the probed file in path, size and mtime, and differs in inode',
      after.size === before.size && after.mtimeMs === before.mtimeMs && after.ino !== before.ino,
      JSON.stringify({ before: [before.size, before.mtimeMs, before.ino], after: [after.size, after.mtimeMs, after.ino] }));
    const replaced = await sweep();
    check('a binary replaced in place is probed again on the next sweep', replaced === 2, String(replaced));
    clock += CLINE_VERSION_SUCCESS_TTL_MS;
    const expired = await sweep();
    check('the success cache still expires, so the TTL bounds what the identity cannot see',
      expired === 3, String(expired));
    check('every roster version probe runs with Cline self-update disabled',
      probes().every((entry) => entry.noAutoUpdate === '1'),
      JSON.stringify(probes()));
  }

  const createOptions = {
    directory: fake.cwd,
    title: 'Managed Cline fixture',
    model: { providerID: 'openai-compatible', modelID: 'fixture-model' },
    permissionMode: 'ask',
  } as const;
  const foreignCreatedReply = hub.delayNextCreatedReply();
  const deletesBeforeForeignCreate = hub.frames.filter((frame) =>
    frame.envelope?.command === 'session.delete').length;
  const abortsBeforeForeignCreate = hub.frames.filter((frame) =>
    frame.envelope?.command === 'run.abort').length;
  const foreignClaimedCreate = adapter.createSession!(createOptions);
  await foreignCreatedReply.received;
  hub.foreignRun();
  foreignCreatedReply.release();
  await assert.rejects(foreignClaimedCreate, /not exactly idle/u);
  check('managed Create proves an empty idle boundary after subscribing and preserves a pre-reply foreign claim',
    hub.frames.filter((frame) => frame.envelope?.command === 'session.delete').length
      === deletesBeforeForeignCreate
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length
        === abortsBeforeForeignCreate
      && hub.activeSocketCount() === 0);
  hub.resetCreatedSession();

  const delayedCreateReply = hub.delayNextCreateReply();
  const firstCreate = adapter.createSession!(createOptions);
  await delayedCreateReply.received;
  const delayedWinnerMessages = hub.delayNextMessagesReply();
  const winningCreate = adapter.createSession!(createOptions);
  await delayedWinnerMessages.received;
  const deletesBeforeConcurrentCreate = hub.frames.filter((frame) =>
    frame.envelope?.command === 'session.delete').length;
  delayedCreateReply.release();
  await assert.rejects(firstCreate, /pre-existing or active id/u);
  delayedWinnerMessages.release();
  const created = await winningCreate;
  check('concurrent managed Create atomically reserves one returned id and preserves the loser',
    hub.frames.filter((frame) => frame.envelope?.command === 'session.delete').length
      === deletesBeforeConcurrentCreate
      && hub.activeSocketCount() === 1);
  check('Create propagates exact model/mode, enables tools and subagents, and disables unsupported teams',
    created.id === hub.sessionId
      && created.currentModel?.modelID === 'fixture-model'
      && created.currentMode === 'ask'
      && hub.frames.some((frame) => frame.envelope?.command === 'session.create'
        && frame.envelope.payload.sessionConfig.enableSpawnAgent === true
      && frame.envelope.payload.sessionConfig.enableAgentTeams === false
      && frame.envelope.payload.runtimeOptions.enableTeams === false
        && frame.envelope.payload.modelSelection.model === 'fixture-model'
        && frame.envelope.payload.runtimeOptions.autoApproveTools === false
        && frame.envelope.payload.runtimeOptions.clientContributions === undefined));
  check('Hub credential is sent only as the owner subprotocol',
    hub.protocols.every((protocols) => protocols.length === 1
      && protocols[0] === 'cline-hub-auth.fixture-owner-token')
      && !JSON.stringify(hub.frames).includes('fixture-owner-token'));

  await assert.rejects(
    adapter.attach(created.id),
    /empty created sessions require Resume/u,
  );
  // Was `check(name, true)`. The `assert.rejects` above is what enforces the
  // refusal; this line now carries the OTHER half of its own name — that the
  // refused attach left the created writer intact rather than abandoning it.
  check('a bare attach cannot abandon an empty newly-created Cline writer before its first prompt',
    created.id === hub.sessionId);

  let attachCalls = 0;
  const realAttach = adapter.attach.bind(adapter);
  adapter.attach = ((id: string, mode?: AttachMode): Promise<SessionConnection> => {
    attachCalls += 1;
    return realAttach(id, mode);
  }) as typeof adapter.attach;
  const registry = new AgentRegistry();
  registry.register(adapter);
  // The broker's own attention policy, fed the way production feeds it: the Hub's live `onMessage`
  // hook, serialized, and never a history read. A Cline turn notifies only if this sees `running`
  // and then a terminal under one key.
  const attentionStore = new AttentionStore({
    home: join(fake.root, 'attention'),
    onWarning: () => undefined,
  });
  const attentionPolicy = new AttentionPolicy(attentionStore);
  const attentionFailures: unknown[] = [];
  let attentionTail: Promise<void> = Promise.resolve();
  const drainAttention = async (): Promise<void> => {
    let tail: Promise<void>;
    do {
      tail = attentionTail;
      await tail;
    } while (tail !== attentionTail);
  };
  const runEvents = (kind: 'run-finished' | 'run-failed', turnId?: string) => attentionStore.listEvents()
    .filter((event) => event.kind === kind && event.agent === 'cline' && event.sessionId === created.id
      && (turnId === undefined || event.turnId === turnId));
  brokerSessionHub = new Hub(registry, 15_000, undefined, {
    onMessage: (info, message) => {
      attentionTail = attentionTail
        .then(() => attentionPolicy.handleMessage(info, message))
        .catch((error) => { attentionFailures.push(error); });
    },
  });
  const owner = await brokerSessionHub.ensure('cline', created.id, 'resume');
  const connection = owner.conn;
  const emptyReloadObserver = await brokerSessionHub.ensure('cline', created.id);
  await emptyReloadObserver.conn.getHistory();
  const emptyReloadLive: AgentMessage[] = [];
  emptyReloadObserver.conn.subscribe((message) => emptyReloadLive.push(message));
  check('a hard reload after the first Resume claim observes an empty managed session without consuming its writer',
    emptyReloadObserver !== owner
      && emptyReloadObserver.conn.info.control?.drive.state === 'observing'
      && !(emptyReloadObserver.conn instanceof ClineHubDriveConnection)
      && connection.info.control?.drive.state === 'driving'
      && attachCalls === 2);
  await assert.rejects(
    emptyReloadObserver.conn.sendPrompt({ text: 'empty reload must stay read-only' }),
    /Observe is read-only/u,
  );
  // Core 0.0.82 has no `run.start` attachments and no `session.update_connection`: both are refused
  // before anything is queued or sent.
  const framesBeforeOldCoreRefusals = hub.frames.length;
  await assert.rejects(connection.sendPrompt({
    text: 'with a file',
    files: [{ name: 'note.txt', mimeType: 'text/plain', brokerPath: join(fake.cwd, '.cosyncing', 'inbox', 'note.txt') }],
    clientMessageId: 'client-old-core-file',
  }), /does not take prompt attachments/u);
  await assert.rejects(connection.sendPrompt({
    text: 'on another model',
    model: { providerID: 'openai-compatible', modelID: 'another-model' },
    clientMessageId: 'client-old-core-model',
  }), /does not support per-turn model changes/u);
  check('a core 0.0.82 Hub refuses attachments and a model change before queueing or sending anything',
    hub.frames.length === framesBeforeOldCoreRefusals && (await connection.getPending!()).length === 0);
  const live: AgentMessage[] = [];
  connection.subscribe((message) => live.push(message));
  const turn = connection.sendPrompt({ text: 'first managed prompt', clientMessageId: 'client-first' });
  await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
  const permission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
  check('native approval exposes bounded tool and input detail',
    permission?.type === 'permission-request'
      && permission.toolName === 'write_to_file'
      && permission.detail === '{"path":"fixture.txt"}');
  const midTurnHistory = await connection.getHistory();
  // The read-only socket sees the native row before the writer has terminal
  // proof and therefore before the durable app correlation can be published.
  await emptyReloadObserver.conn.getHistory();
  const ownershipChecksBeforeRoster = managedOwnershipChecks;
  const midTurnRoster = await adapter.discoverSessions();
  check('a user row persisted before native completion replaces its queued echo without self-demotion',
    midTurnHistory.filter((row) => row.type === 'user-message' && row.text === 'first managed prompt').length === 1
      && midTurnHistory.some((row) => row.type === 'user-message'
        && row.text === 'first managed prompt' && row.key === 'client-first'
        && row.clientKey === 'client-first' && row.queued === false)
      && midTurnRoster.find((row) => row.id === created.id)?.control?.drive.state === 'driving');
  check('one asynchronous managed-host proof qualifies a complete Cline roster snapshot',
    managedOwnershipChecks === ownershipChecksBeforeRoster + 1,
    `checks=${managedOwnershipChecks - ownershipChecksBeforeRoster}`);
  await connection.respondPermission(permission!.requestId, 'approve');
  await turn;
  check('serialized owner run.start uses Cline direct delivery and waits for a terminal result',
    hub.frames.some((frame) => frame.envelope?.command === 'run.start'
      && frame.envelope.payload.delivery === undefined));
  const history = await connection.getHistory();
  check('direct run reply plus durable reread replaces queued echo with exact correlation',
    history.some((row) => row.type === 'user-message'
      && row.text === 'first managed prompt' && row.key === 'client-first'
      && row.clientKey === 'client-first' && !row.queued)
      && !history.some((row) => row.type === 'user-message' && row.queued));
  const firstTerminal = storedTerminalSummaries.find((row) => row.status === 'done');
  // The live stream now carries this key twice, `running` then `done`; the terminal itself is
  // still published once.
  check('an authoritative completed Hub reply stores and replays one durable Cline run summary',
    firstTerminal !== undefined
      && history.filter((row) => row.type === 'run-summary'
        && row.key === firstTerminal.key
        && row.turnId === firstTerminal.turnId
        && row.status === 'done').length === 1
      && runSummaries(live, firstTerminal.key).filter((row) => row.status !== 'running').length === 1);
  // The broker notifies "turn finished" only for a key it saw `running` on the live stream first.
  // Cline published the terminal alone, so no Cline turn ever notified.
  const firstRunFrames = runSummaries(live, firstTerminal?.key);
  check('a driven Hub turn publishes running then its terminal under one key and one turn id',
    firstTerminal !== undefined
      && firstRunFrames.length === 2
      && firstRunFrames[0]?.status === 'running'
      && firstRunFrames[0].turnId === firstTerminal.turnId
      && firstRunFrames[1]?.status === 'done'
      && firstRunFrames[1].turnId === firstTerminal.turnId
      && runSummaries(live).length === 2,
    runShape(live));
  const emptyReloadHistory = await emptyReloadObserver.conn.getHistory();
  check('an Observe opened before native settlement resets onto the shared durable prompt key',
    emptyReloadLive.some((row) => row.type === 'history-reset')
      && emptyReloadHistory.some((row) => row.type === 'user-message'
        && row.text === 'first managed prompt'
        && row.key === 'client-first'
        && row.clientKey === 'client-first'
        && row.queued === false)
      && emptyReloadHistory.filter((row) => row.type === 'run-summary'
        && row.key === firstTerminal?.key
        && row.status === 'done').length === 1);
  check('running is live-only: the writer history, a reload Observe, and its live stream carry none',
    !hasRunningSummary(history)
      && !hasRunningSummary(emptyReloadHistory)
      && !hasRunningSummary(emptyReloadLive)
      && !hasRunningSummary(await connection.getHistory()),
    runShape([...history, ...emptyReloadHistory, ...emptyReloadLive]));
  await drainAttention();
  check('the broker attention policy raises exactly one turn-finished event for the driven turn',
    attentionFailures.length === 0
      && runEvents('run-finished', firstTerminal?.turnId).length === 1
      && runEvents('run-finished').length === 1
      && runEvents('run-failed').length === 0,
    JSON.stringify(attentionStore.listEvents().map((event) => `${event.kind}:${event.turnId}`)));
  check('a broker-managed Hub session remains present after durable store rediscovery',
    (await adapter.discoverSessions()).some((row) => row.id === created.id));
  // The answer arrives as many deltas, so no single row carries it. Reassemble per key: streamed
  // rows coalesce by `key`, so one key must accumulate the whole answer.
  const answerByKey = new Map<string | undefined, string>();
  let answerChunkCount = 0;
  for (const row of live) {
    if (row.type !== 'model-output') continue;
    const delta = row.delta ?? '';
    if (delta === '') continue;
    answerChunkCount += 1;
    answerByKey.set(row.key, (answerByKey.get(row.key) ?? '') + delta);
  }
  check('native answer and usage events project live without session hooks',
    [...answerByKey.values()].includes('answer:first managed prompt')
      && live.some((row) => row.type === 'token-count' && row.input === 11 && row.output === 7)
      && live.filter((row) => row.type === 'permission-resolved').length === 1,
    JSON.stringify({ keys: [...answerByKey.keys()], texts: [...answerByKey.values()] }));
  // B3: keying each chunk by its own event id gave one transcript row per token — measured in the
  // browser as 43 rows for 128 characters. Fewer keys than chunks is what proves they coalesce.
  check('streamed answer chunks coalesce into one transcript row per turn',
    answerChunkCount > 1 && answerByKey.size < answerChunkCount,
    JSON.stringify({ chunks: answerChunkCount, keys: answerByKey.size }));
  {
    const liveAnswerKeys = [...answerByKey.entries()]
      .filter(([, text]) => text === 'answer:first managed prompt').map(([key]) => key);
    const durableAnswerKeys = history
      .filter((row) => row.type === 'model-output' && row.text === 'answer:first managed prompt')
      .map((row) => (row as { key?: string }).key);
    check('a Hub answer carries one key live and in history',
      liveAnswerKeys.length === 1 && durableAnswerKeys.length === 1
        && liveAnswerKeys[0] === durableAnswerKeys[0],
      JSON.stringify({ liveAnswerKeys, durableAnswerKeys }));
  }

  // Late usage re-publishes the settled terminal under the same key. The policy ignores that second
  // terminal because the first one closed the observation, so it is harmless, but only while no
  // second `running` precedes it.
  const liveBeforeLateUsage = live.length;
  hub.landLateUsageAfterNextReply();
  const lateUsageTurn = connection.sendPrompt({ text: 'usage lands after the reply', clientMessageId: 'client-late-usage' });
  await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
  const lateUsagePermission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
  await connection.respondPermission(lateUsagePermission!.requestId, 'approve');
  await lateUsageTurn;
  const lateUsageFrames = runSummaries(live.slice(liveBeforeLateUsage));
  const lateUsageKey = lateUsageFrames[0]?.key;
  check('late token usage republishes the terminal under its key with no second running',
    lateUsageFrames.length === 3
      && lateUsageFrames[0]?.status === 'running'
      && lateUsageFrames.every((row) => row.key === lateUsageKey && row.turnId === lateUsageFrames[0]?.turnId)
      && lateUsageFrames[1]?.status === 'done' && lateUsageFrames[1].tokens === undefined
      && lateUsageFrames[2]?.status === 'done' && lateUsageFrames[2].tokens?.input === 23
      && lateUsageFrames[2].tokens?.output === 5
      && storedTerminalSummaries.filter((row) => row.key === lateUsageKey).length === 1,
    runShape(live.slice(liveBeforeLateUsage)));
  await drainAttention();
  check('a republished terminal adds no second turn-finished event',
    runEvents('run-finished', lateUsageFrames[0]?.turnId).length === 1
      && runEvents('run-finished').length === 2,
    JSON.stringify(attentionStore.listEvents().map((event) => `${event.kind}:${event.turnId}`)));

  {
    // A client merges rows by key, so a streamed row and its history copy must carry one key, or a
    // history refresh or reconnect frame restating the copy shows it twice. The Hub streams a
    // two-step turn as Cline does (see `streamTurnNext`); the audit compares what this Drive
    // streamed with its own history read, mid-turn and settled.
    const attachHistory = await connection.getHistory();
    const turnLive: AgentMessage[] = [];
    const unsubscribeTurn = connection.subscribe((message) => turnLive.push(message));
    const step = hub.streamTurnNext();
    const streamedTurn = connection.sendPrompt({ text: 'compare the two files', clientMessageId: 'client-streamed' });
    await step.midTurn;
    const midTurnHistory = await connection.getHistory();
    const midTurnAudit = auditLiveAgainstHistory({ attachHistory, live: turnLive, history: midTurnHistory });
    const midTurnRefresh = historyRefreshRequest({ cursor: 'cursor' }, owner);
    step.release();
    await streamedTurn;
    unsubscribeTurn();
    const settledHistory = await connection.getHistory();
    const settledAudit = auditLiveAgainstHistory({ attachHistory, live: turnLive, history: settledHistory });
    const turnRows = (rows: readonly AgentMessage[]) => rows
      .filter((row) => (row.type === 'model-output' || row.type === 'thinking') && row.key?.startsWith('client-streamed:'))
      .map((row) => `${(row as { key?: string }).key}=${(row as { text?: string }).text}`);
    check('every row a Hub Drive turn streams carries its history key, mid-turn and settled',
      midTurnAudit.liveOnly.length === 0 && settledAudit.liveOnly.length === 0,
      JSON.stringify({ midTurn: midTurnAudit.liveOnly, settled: settledAudit.liveOnly }));
    check('a Hub turn keys text by its prompt and the tools started before it',
      JSON.stringify(turnRows(settledHistory)) === JSON.stringify([
        'client-streamed:reasoning:0=reading the task',
        'client-streamed:assistant:0=I will read two files.',
        'client-streamed:reasoning:2=both files read',
        'client-streamed:assistant:2=Both files say the same thing.',
      ]),
      JSON.stringify(turnRows(settledHistory)));
    check('a history refresh and a reconnect frame show no Hub Drive row twice or under another text, mid-turn and settled',
      midTurnAudit.refreshRows !== undefined && midTurnAudit.refreshRows > 0
        && settledAudit.refreshRows !== undefined && settledAudit.refreshRows > 0
        && midTurnAudit.duplicatesAfterRefresh.length === 0
        && midTurnAudit.duplicatesAfterReconnect.length === 0
        && settledAudit.duplicatesAfterRefresh.length === 0
        && settledAudit.duplicatesAfterReconnect.length === 0
        && midTurnAudit.textMismatches.length === 0
        && settledAudit.textMismatches.length === 0,
      JSON.stringify({ midTurnAudit, settledAudit }));
    check('the broker serves a history refresh on a Hub Drive connection',
      connection.liveRowsRekeyedInHistory === undefined
        && owner.historyRefreshRefusal() === undefined
        && 'since' in midTurnRefresh,
      JSON.stringify(midTurnRefresh));
  }

  {
    // A spawn_agent turn exactly as a Cline 3.0.76 Hub (core 0.2.2) streamed it. The subagent's own
    // events arrive on this session, labelled `agent.kind: 'subagent'`: taken as the lead's, its
    // answer joined the lead's answer row and its usage replaced the session's counts.
    const turn = captured076.subagentTurn as CapturedSubagentTurn;
    const spawn = turn.events.find((event) => event.event === 'tool.started')!.payload;
    const callId = String(spawn.toolCallId);
    const attachHistory = await connection.getHistory();
    const turnLive: AgentMessage[] = [];
    const unsubscribeTurn = connection.subscribe((message) => turnLive.push(message));
    hub.replaySubagentTurnNext(turn);
    await connection.sendPrompt({ text: turn.prompt, clientMessageId: 'client-subagent' });
    unsubscribeTurn();
    const settledHistory = await connection.getHistory();
    const audit = auditLiveAgainstHistory({ attachHistory, live: turnLive, history: settledHistory });
    check('a turn whose subagent streams on this session keeps every live row on its history key and text',
      audit.liveOnly.length === 0
        && audit.textMismatches.length === 0
        && audit.duplicatesAfterRefresh.length === 0
        && audit.duplicatesAfterReconnect.length === 0,
      JSON.stringify(audit));
    const answers = new Map<string, string>();
    for (const row of turnLive) {
      if (row.type !== 'model-output' || !row.key) continue;
      answers.set(row.key, (answers.get(row.key) ?? '') + (row.delta ?? row.text ?? ''));
    }
    check('the subagent answer stays out of the lead rows',
      JSON.stringify([...answers]) === JSON.stringify([['client-subagent:assistant:1', 'DONE']]),
      JSON.stringify([...answers]));
    const usage = turnLive.filter((row) => row.type === 'token-count')
      .map((row) => (row.type === 'token-count' ? `${row.input}/${row.output}` : ''));
    check('only the lead usage reaches the session token count',
      JSON.stringify(usage) === JSON.stringify(['8/4', '16/8']),
      JSON.stringify(usage));
    const cards = turnLive.filter((row): row is Extract<AgentMessage, { type: 'agent-activity' }> =>
      row.type === 'agent-activity' && row.key === `agent:${callId}`);
    const settledCards = settledHistory.filter((row): row is Extract<AgentMessage, { type: 'agent-activity' }> =>
      row.type === 'agent-activity' && row.key === `agent:${callId}`);
    check('the spawn_agent call opens its subagent card live, gives it the subagent usage, and closes it as history does',
      cards[0]?.status === 'running'
        && cards[0].title === (spawn.input as { task: string }).task
        && cards[0].tokens === undefined
        && cards.some((card) => card.status === 'running'
          && JSON.stringify(card.tokens) === JSON.stringify({ input: 8, output: 4, cacheRead: 0, cacheWrite: 0 }))
        && cards.at(-1)?.status === 'done'
        && JSON.stringify(cards.at(-1)) === JSON.stringify(settledCards.at(-1))
        && JSON.stringify(settledCards.at(-1)?.tokens) === JSON.stringify({ input: 8, output: 4 }),
      JSON.stringify({ cards, settledCards }));
    const childId = `${hub.sessionId}__${turn.childFile.replace(/\.messages\.json$/u, '')}`;
    const child = (await adapter.discoverSessions()).find((row) => row.id === childId);
    check('the subagent document the managed Hub wrote lists under its parent, Observe-only',
      child?.parentThreadId === hub.sessionId
        && child.origin === 'subagent'
        && child.control?.drive.supported === false,
      JSON.stringify(child));
    rmSync(join(profile, 'sessions', hub.sessionId, turn.childFile));
  }

  const nativeRenameSpawnsBefore = fake.ledger().filter((entry) => entry.kind === 'spawn'
    && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length;
  const renamed = await adapter.renameSession(created.id, 'Managed Cline renamed');
  const durableRenamed = (await adapter.discoverSessions()).find((row) => row.id === created.id);
  const nativeRenameSpawns = fake.ledger().filter((entry) => entry.kind === 'spawn'
    && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update');
  check('native rename fences the owned Hub, uses the exact managed store, proves durable rediscovery, and keeps Drive',
    renamed?.title === 'Managed Cline renamed'
      && durableRenamed?.title === 'Managed Cline renamed'
      && connection.info.control?.drive.state === 'driving'
      && nativeRenameSpawns.length === nativeRenameSpawnsBefore + 1
      && nativeRenameSpawns.at(-1)?.noAutoUpdate === '1'
      && nativeRenameSpawns.at(-1)?.dataRoot === profile
      && nativeRenameSpawns.at(-1)?.sessionDataRoot === join(profile, 'sessions'));

  const trailingGate = hub.holdTrailingAssistantAfterNextReply();
  const trailingTurn = connection.sendPrompt({
    text: 'completed reply before durable tail',
    clientMessageId: 'client-durable-tail',
  });
  await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
  const trailingPermission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
  await connection.respondPermission(trailingPermission!.requestId, 'approve');
  await trailingTurn;
  await trailingGate.replySent;
  trailingGate.release();
  await trailingGate.landed;
  const trailingRename = await adapter.renameSession(created.id, 'Cline rename after durable tail');
  // No tool starts between the answer and the tail, so the tail's text would stream into the
  // answer's row, and history joins it there. The tail is the newest message and carries no usage
  // yet, so the joined row is not final although its first part is.
  check('completed turns retain Drive only after the durable transcript tail is stable enough for native rename',
    trailingRename?.title === 'Cline rename after durable tail'
      && connection.info.control?.drive.state === 'driving'
      && (await connection.getHistory()).some((row) =>
        row.type === 'model-output' && row.key === 'client-durable-tail:assistant:0'
          && row.text === 'answer:completed reply before durable tail:durable-tail'
          && row.final === undefined));
  hub.setDurableTitle('Externally renamed Cline session');
  check('managed discovery reflects later native title changes instead of a stale broker cache',
    (await adapter.discoverSessions()).find((row) => row.id === created.id)?.title
      === 'Externally renamed Cline session');
  hub.setDurableTitle('Managed Cline renamed');

  hub.deferNextCompletedPersistence();
  const delayedPersistenceTurn = connection.sendPrompt({
    text: 'reply before durable persistence',
    clientMessageId: 'client-delayed-persistence',
  });
  await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
  const delayedPermission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
  const midTurnObserver = await brokerSessionHub.ensure('cline', created.id);
  check('a bare background reload during native persistence cannot demote its active Cline writer',
    midTurnObserver === emptyReloadObserver
      && midTurnObserver.conn.info.control?.drive.state === 'observing'
      && !(midTurnObserver.conn instanceof ClineHubDriveConnection)
      && connection.info.control?.drive.state === 'driving'
      && (await connection.getPending!()).some((row) => row.type === 'permission-request'
        && row.requestId === delayedPermission?.requestId)
      && unsafeStops === 0);
  await connection.respondPermission(delayedPermission!.requestId, 'approve');
  await delayedPersistenceTurn;
  const delayedHistory = await connection.getHistory();
  check('a run reply that wins the native persistence race settles to one durable correlated echo',
    delayedHistory.some((row) => row.type === 'user-message'
      && row.text === 'reply before durable persistence'
      && row.key === 'client-delayed-persistence'
      && row.clientKey === 'client-delayed-persistence'
      && row.queued === false)
      && (await adapter.discoverSessions()).find((row) => row.id === created.id)?.control?.drive.state === 'driving');

  const liveBeforeSnapshotFailure = live.length;
  hub.failNextRunSnapshotOnly('fixture provider connection refused');
  await connection.sendPrompt({
    text: 'snapshot-only failed prompt',
    clientMessageId: 'client-snapshot-failed',
  });
  const failedHistory = await connection.getHistory();
  check('an attributable snapshot-only run.failed ACKs the exact durable prompt and preserves correlation',
    failedHistory.filter((row) => row.type === 'user-message'
      && row.text === 'snapshot-only failed prompt').length === 1
      && failedHistory.some((row) => row.type === 'user-message'
        && row.text === 'snapshot-only failed prompt'
        && row.clientKey === 'client-snapshot-failed'
        && row.queued === false)
      && !(await connection.getPending!()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-snapshot-failed')
      && live.some((row) => row.type === 'error'
        && row.message === 'fixture provider connection refused')
      && connection.info.control?.drive.state === 'driving');
  const snapshotFailureFrames = runSummaries(live.slice(liveBeforeSnapshotFailure));
  check('an owned run.failed publishes running then an error terminal under one key',
    snapshotFailureFrames.length === 2
      && snapshotFailureFrames[0]?.status === 'running'
      && snapshotFailureFrames[1]?.status === 'error'
      && snapshotFailureFrames[0].key === snapshotFailureFrames[1].key
      && snapshotFailureFrames[0].turnId === snapshotFailureFrames[1].turnId,
    runShape(live.slice(liveBeforeSnapshotFailure)));
  await drainAttention();
  check('the broker attention policy raises one turn-failed event for the failed turn',
    runEvents('run-failed', snapshotFailureFrames[1]?.turnId).length === 1
      && runEvents('run-finished', snapshotFailureFrames[1]?.turnId).length === 0);

  const liveBeforeCommandFailure = live.length;
  hub.failNextRunCommand('fixture direct provider connection refused');
  await connection.sendPrompt({
    text: 'direct command-failed prompt',
    clientMessageId: 'client-direct-command-failed',
  });
  const commandFailedHistory = await connection.getHistory();
  check('an attributable direct command_failed reply ACKs only after its exact durable prompt is proved',
    commandFailedHistory.filter((row) => row.type === 'user-message'
      && row.text === 'direct command-failed prompt').length === 1
      && commandFailedHistory.some((row) => row.type === 'user-message'
        && row.text === 'direct command-failed prompt'
        && row.clientKey === 'client-direct-command-failed'
        && row.queued === false)
      && !(await connection.getPending!()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-direct-command-failed')
      && live.some((row) => row.type === 'error'
        && row.message === 'fixture direct provider connection refused')
      && connection.info.control?.drive.state === 'driving');
  // This terminal settles from the run.failed event after run.start itself failed, so the pairing
  // rests on the owned run.started the Drive saw first.
  const commandFailureFrames = runSummaries(live.slice(liveBeforeCommandFailure));
  check('a failed run.start settled by its own run.started and run.failed events still pairs once',
    commandFailureFrames.length === 2
      && commandFailureFrames[0]?.status === 'running'
      && commandFailureFrames[1]?.status === 'error'
      && commandFailureFrames[0].key === commandFailureFrames[1].key,
    runShape(live.slice(liveBeforeCommandFailure)));

  const liveBeforeNativeAbort = live.length;
  hub.abortNextRunSnapshotOnly('fixture native timeout');
  await connection.sendPrompt({
    text: 'natively aborted prompt',
    clientMessageId: 'client-native-abort',
  });
  const nativeAbortFrames = runSummaries(live.slice(liveBeforeNativeAbort));
  check('a native abort Cosyncing did not request pairs running with a cancelled terminal',
    nativeAbortFrames.length === 2
      && nativeAbortFrames[0]?.status === 'running'
      && nativeAbortFrames[1]?.status === 'cancelled'
      && nativeAbortFrames[0].key === nativeAbortFrames[1].key
      && connection.info.control?.drive.state === 'driving',
    runShape(live.slice(liveBeforeNativeAbort)));
  await drainAttention();
  check('a cancelled terminal clears its observation and raises no attention event',
    nativeAbortFrames[1] !== undefined
      && attentionStore.getObservation(`run:cline:${created.id}:${nativeAbortFrames[1].key}`) === undefined
      && runEvents('run-finished', nativeAbortFrames[1].turnId).length === 0
      && runEvents('run-failed', nativeAbortFrames[1].turnId).length === 0);

  const observer = await brokerSessionHub.ensure('cline', created.id);
  const offer = brokerSessionHub.sessionDetailFrame(observer, true);
  const joined = brokerSessionHub.joinExisting('cline', created.id, offer.joinExisting!.ownerRevision);
  check('a late app socket joins the exact broker-owned Cline writer without a third native attach',
    observer !== owner
      && observer.conn.info.control?.drive.state === 'observing'
      && !(observer.conn instanceof ClineHubDriveConnection)
      && joined === owner
      && joined.conn === connection
      && joined.conn instanceof ClineHubDriveConnection
      && attachCalls === 2);
  await assert.rejects(
    observer.conn.sendPrompt({ text: 'background Observe must refuse' }),
    /Observe is read-only/u,
  );
  check('bare background Observe cannot write and leaves the existing Hub owner driving',
    connection.info.control?.drive.state === 'driving');
  const sharedTurn = connection.sendPrompt({ text: 'cross-client prompt', clientMessageId: 'client-shared' });
  await waitWhile(async () => !(await joined.conn.getPending!()).some((row) => row.type === 'permission-request'));
  const sharedPermission = (await joined.conn.getPending!()).find((row) => row.type === 'permission-request');
  check('the joined socket sees the reconciled prompt and unresolved native permission',
    (await joined.conn.getHistory()).some((row) => row.type === 'user-message'
      && row.clientKey === 'client-shared' && row.queued === false)
      && sharedPermission?.type === 'permission-request');
  await joined.conn.respondPermission(sharedPermission!.requestId, 'approve');
  await sharedTurn;

  const restartTailGate = hub.holdTrailingAssistantAfterNextReply();
  const restartTailTurn = connection.sendPrompt({
    text: 'durable tail crosses broker restart',
    clientMessageId: 'client-restart-tail',
  });
  await waitWhile(async () => !(await connection.getPending!()).some((row) => row.type === 'permission-request'));
  const restartTailPermission = (await connection.getPending!()).find((row) => row.type === 'permission-request');
  await connection.respondPermission(restartTailPermission!.requestId, 'approve');
  await restartTailTurn;
  await restartTailGate.replySent;
  // Every turn this Hub drove, and nothing else: one event per settled done or error terminal, none
  // for the cancelled one, no open run observation left behind, and no Observe frame counted.
  await drainAttention();
  const drivenTurnIds = (status: ClineTerminalSummary['status']) => storedTerminalSummaries
    .filter((row) => row.status === status).map((row) => row.turnId).sort();
  const eventTurnIds = (kind: 'run-finished' | 'run-failed') => runEvents(kind)
    .map((event) => event.turnId ?? '').sort();
  check('each Hub-driven Cline turn raises exactly one attention event and leaves no open run',
    attentionFailures.length === 0
      && drivenTurnIds('done').length >= 6
      && JSON.stringify(eventTurnIds('run-finished')) === JSON.stringify(drivenTurnIds('done'))
      && JSON.stringify(eventTurnIds('run-failed')) === JSON.stringify(drivenTurnIds('error'))
      && drivenTurnIds('cancelled').length === 1
      && !attentionStore.listObservations().some((observation) => observation.kind === 'run'),
    JSON.stringify({
      finished: eventTurnIds('run-finished'),
      done: drivenTurnIds('done'),
      failed: eventTurnIds('run-failed'),
      error: drivenTurnIds('error'),
      open: attentionStore.listObservations().map((observation) => observation.key),
    }));
  await brokerSessionHub.dispose();
  brokerSessionHub = undefined;
  restartTailGate.release();
  await restartTailGate.landed;

  let lateTailRevocations = 0;
  const lateTailReplacement = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => boundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundary,
      promptCorrelations: storedPromptCorrelations,
      terminalSummaries: storedTerminalSummaries,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      lateTailRevocations += 1;
      boundary = undefined;
      storedPromptCorrelations = [];
      storedTerminalSummaries = [];
    },
    recordStoredDriveBoundary: recordBoundary,
    recordStoredPromptCorrelation: (record) => recordPromptCorrelation(record.correlation),
  });
  const staleBoundaryBeforeRetry = boundary ? { ...boundary } : undefined;
  hub.failNextSessionGet();
  const unavailableTailRows = await lateTailReplacement.discoverSessions();
  check('a transient Hub proof failure refuses Drive for that discovery without revoking stored provenance',
    lateTailRevocations === 0
      && JSON.stringify(boundary) === JSON.stringify(staleBoundaryBeforeRetry)
      && unavailableTailRows.find((row) => row.id === created.id)?.control?.drive.supported === false);
  const restartObserver = await lateTailReplacement.attach(created.id, 'observe');
  const restartObserveHistory = await restartObserver.getHistory();
  check('a replacement broker restores durable prompt keys into read-only Observe after exact boundary proof',
    restartObserveHistory.some((row) => row.type === 'user-message'
      && row.text === 'durable tail crosses broker restart'
      && row.key === 'client-restart-tail'
      && row.clientKey === 'client-restart-tail'
      && row.queued === false));
  check('a replacement broker replays each stored Cline terminal summary once',
    firstTerminal !== undefined
      && restartObserveHistory.filter((row) => row.type === 'run-summary'
        && row.key === firstTerminal.key).length === 1);
  check('a replacement broker replays stored terminals without inventing a running frame',
    runSummaries(restartObserveHistory).length > 0 && !hasRunningSummary(restartObserveHistory),
    runShape(restartObserveHistory));
  await restartObserver.close();
  const lateTailReopened = await lateTailReplacement.attach(created.id, 'resume');
  const lateTailRename = await lateTailReplacement.renameSession(
    created.id,
    'Cline rename after restart tail',
  );
  check('a restart re-establishes an exact stored prefix plus idle assistant-only tail before Drive and rename',
    lateTailReopened.info.control?.drive.state === 'driving'
      && lateTailRename?.title === 'Cline rename after restart tail'
      && boundary?.appendPosition === hub.messages.length);
  const reopenedHistory = await lateTailReopened.getHistory();
  check('a resumed writer after restart reads stored terminals but no running frame',
    runSummaries(reopenedHistory).length > 0 && !hasRunningSummary(reopenedHistory),
    runShape(reopenedHistory));
  hub.setDurableTitle('Managed Cline renamed');
  await lateTailReopened.close();

  let initializationRaceBoundary = boundary ? { ...boundary } : undefined;
  let initializationRaceRevocations = 0;
  const initializationRaceAdapter = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => initializationRaceBoundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: initializationRaceBoundary,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      initializationRaceRevocations += 1;
      initializationRaceBoundary = undefined;
    },
    recordStoredDriveBoundary: (record) => {
      initializationRaceBoundary = { ...record.historyBoundary };
    },
  });
  const delayedInitializationMessages = hub.delayNextMessagesReply();
  const abortsBeforeInitializationRace = hub.frames.filter((frame) =>
    frame.envelope?.command === 'run.abort').length;
  const racedAttach = initializationRaceAdapter.attach(created.id, 'resume');
  await delayedInitializationMessages.received;
  hub.foreignEnqueue();
  delayedInitializationMessages.release();
  await assert.rejects(racedAttach, /read-only|ownership generation changed/u);
  hub.setSessionStatus('idle');
  await assert.rejects(
    initializationRaceAdapter.attach(created.id, 'resume'),
    /limited to sessions created by this authenticated broker installation/u,
  );
  check('a foreign enqueue during Resume initialization revokes once and can never publish a Drive owner',
    initializationRaceRevocations === 1
      && initializationRaceBoundary === undefined
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length
        === abortsBeforeInitializationRace);

  const replacementAdapter = () => new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => boundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundary,
      promptCorrelations: storedPromptCorrelations,
      terminalSummaries: storedTerminalSummaries,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      boundary = undefined;
      storedPromptCorrelations = [];
      storedTerminalSummaries = [];
    },
    recordStoredDriveBoundary: recordBoundary,
    recordStoredPromptCorrelation: (record) => recordPromptCorrelation(record.correlation),
  });
  const abortsBeforeReattach = hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length;
  hub.orphanRunWithoutPersistence();
  const unknownRunReplacement = replacementAdapter();
  await assert.rejects(
    unknownRunReplacement.attach(created.id, 'resume'),
    /running native turn without persisted broker ownership proof/u,
  );
  check('a replacement broker refuses an unknown running turn without aborting foreign native work',
    hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length === abortsBeforeReattach);
  hub.setSessionStatus('idle');
  const replacementBroker = replacementAdapter();
  const reopened = await replacementBroker.attach(created.id, 'resume');
  check('a replacement broker client rejoins only after native idle and the exact durable boundary are proved',
    reopened.info.control?.drive.state === 'driving'
      && reopened.info.currentModel?.modelID === 'fixture-model'
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length === abortsBeforeReattach
      && (await reopened.getPending!()).length === 0);
  const second = reopened.sendPrompt({ text: 'after broker reconnect', clientMessageId: 'client-second' });
  await waitWhile(async () => !(await reopened.getPending!()).some((row) => row.type === 'permission-request'));
  const secondPermission = (await reopened.getPending!()).find((row) => row.type === 'permission-request');
  await reopened.respondPermission(secondPermission!.requestId, 'approve');
  await second;
  check('the replacement broker client preserves the same durable session identity',
    (await reopened.getHistory()).some((row) => row.type === 'user-message'
      && row.text === 'after broker reconnect' && row.clientKey === 'client-second'));

  const cancelled = reopened.sendPrompt({ text: 'cancel managed prompt', clientMessageId: 'client-cancel' });
  await waitWhile(async () => !(await reopened.getPending!()).some((row) => row.type === 'permission-request'));
  // Consume the pending echo before Stop. Stop must still flush this exact
  // unpublished claim after it proves the final idle boundary.
  await reopened.getHistory();
  await reopened.runCommand!('stop');
  await cancelled;
  await waitWhile(async () => !hub.frames.some((frame) => frame.envelope?.command === 'approval.respond' && frame.envelope.payload.approved === false));
  check('Stop aborts the native run and rejects every actionable permission',
    (await reopened.getPending!()).length === 0
      && hub.frames.some((frame) => frame.envelope?.command === 'run.abort')
      && hub.frames.some((frame) => frame.envelope?.command === 'approval.respond'
        && frame.envelope.payload.approved === false));
  check('confirmed Stop advances the durable boundary and keeps the cancelled user correlation',
    (await reopened.getHistory()).some((row) => row.type === 'user-message'
      && row.text === 'cancel managed prompt' && row.clientKey === 'client-cancel' && row.queued === false)
      && storedPromptCorrelations.some((entry) => entry.clientKey === 'client-cancel'));
  const cancelledReplayAdapter = replacementAdapter();
  const cancelledObserver = await cancelledReplayAdapter.attach(created.id, 'observe');
  check('a fresh read-only adapter restores a cancelled prompt consumed before Stop',
    (await cancelledObserver.getHistory()).some((row) => row.type === 'user-message'
      && row.text === 'cancel managed prompt'
      && row.key === 'client-cancel'
      && row.clientKey === 'client-cancel'
      && row.queued === false));
  await cancelledObserver.close();

  const postStop = reopened.sendPrompt({ text: 'prompt after confirmed stop', clientMessageId: 'client-after-stop' });
  await waitWhile(async () => !(await reopened.getPending!()).some((row) => row.type === 'permission-request'));
  const postStopPermission = (await reopened.getPending!()).find((row) => row.type === 'permission-request');
  await reopened.respondPermission(postStopPermission!.requestId, 'approve');
  await postStop;
  check('a prompt after confirmed Stop remains writable and durably correlated',
    (await reopened.getHistory()).some((row) => row.type === 'user-message'
      && row.text === 'prompt after confirmed stop' && row.clientKey === 'client-after-stop'));

  const startsBeforeStopRace = hub.frames.filter((frame) =>
    frame.envelope?.command === 'run.start').length;
  const queuedBeforeStop = reopened.sendPrompt({
    text: 'must not cross Stop boundary',
    clientMessageId: 'client-stop-race',
  });
  void queuedBeforeStop.catch(() => undefined);
  const stopRace = reopened.runCommand!('stop');
  const submittedDuringStop = reopened.sendPrompt({
    text: 'must refuse during Stop',
    clientMessageId: 'client-during-stop',
  });
  void submittedDuringStop.catch(() => undefined);
  await assert.rejects(queuedBeforeStop, /Stop is in progress|ownership generation changed/u);
  await assert.rejects(submittedDuringStop, /Stop is in progress/u);
  await stopRace;
  check('Stop fences prompts queued immediately before and submitted during its boundary transaction',
    hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length === startsBeforeStopRace
      && !(await reopened.getHistory()).some((row) => row.type === 'user-message'
        && (row.text === 'must not cross Stop boundary' || row.text === 'must refuse during Stop')));

  const deletesBeforeDuplicate = hub.frames.filter((frame) => frame.envelope?.command === 'session.delete').length;
  await assert.rejects(replacementBroker.createSession!({
    directory: fake.cwd,
    model: { providerID: 'openai-compatible', modelID: 'fixture-model' },
  }), /pre-existing or active id/u);
  check('a duplicate native create id is preserved and never passed to session.delete',
    hub.frames.filter((frame) => frame.envelope?.command === 'session.delete').length === deletesBeforeDuplicate);

  const stableMessages = hub.snapshotMessages();
  const stableBoundary = boundary ? { ...boundary } : undefined;

  const unprimedObserver = await replacementBroker.attach(created.id, 'observe');
  const unprimedLive: AgentMessage[] = [];
  unprimedObserver.subscribe((message) => unprimedLive.push(message));
  // `hub.allApprovalsRejected` has been true since the Stop earlier in this
  // file and is only reset by `restoreMessages`, which is not called until
  // after the check below — so it proved nothing about THIS demotion. Quiescence
  // is a `run.abort` the demotion issues itself; count it across the transition.
  const abortsBeforeForeignRun = hub.frames.filter(
    (frame) => frame.envelope?.command === 'run.abort').length;
  // No owned turn anchors a delta that arrives while the Drive is idle, so it keeps its event id,
  // which no history row has.
  const refusedBeforeStrayDelta = reopened.liveRowsRekeyedInHistory;
  hub.foreignDelta('answer no owned turn anchors');
  check('an answer delta no owned turn anchors makes the Drive refuse history refreshes from then on',
    refusedBeforeStrayDelta === undefined && reopened.liveRowsRekeyedInHistory === true
      && reopened.info.control?.drive.state === 'driving',
    String(refusedBeforeStrayDelta));
  hub.foreignRun();
  check('a foreign Hub run immediately demotes and retires writer authority',
    reopened.info.attachMode === 'observe' && reopened.info.control?.drive.supported === false);
  await assert.rejects(reopened.sendPrompt({ text: 'must refuse' }), /read-only/u);
  const demotedObserveHistory = await unprimedObserver.getHistory();
  check('writer demotion clears correlations held by an already-open unprimed Observe',
    unprimedLive.some((row) => row.type === 'history-reset')
      && demotedObserveHistory.some((row) => row.type === 'user-message'
        && row.text === 'after broker reconnect'
        && row.key !== 'client-second'
        && row.clientKey === undefined));
  await unprimedObserver.close();
  await reopened.close();
  const abortsAfterForeignRun = hub.frames.filter(
    (frame) => frame.envelope?.command === 'run.abort').length;
  check('foreign-run demotion confirms native quiescence without stopping the owned Hub',
    unsafeStops === 0 && abortsAfterForeignRun > abortsBeforeForeignRun,
    `aborts=${abortsAfterForeignRun - abortsBeforeForeignRun} unsafeStops=${unsafeStops}`);

  const resumeAdapter = () => new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => boundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundary,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      revokedStoredEligibility += 1;
      boundary = undefined;
    },
    recordStoredDriveBoundary: (record) => { boundary = { ...record.historyBoundary }; },
  });

  for (const failedRenameBehavior of ['fail', 'lie'] as const) {
    hub.restoreMessages(stableMessages);
    boundary = stableBoundary;
    env.FAKE_CLINE_RENAME_BEHAVIOR = failedRenameBehavior;
    const failedRenameAdapter = resumeAdapter();
    await assert.rejects(
      failedRenameAdapter.renameSession(created.id, `${failedRenameBehavior} native title`),
      isNativeSessionRenameUnsupportedError,
    );
    check(`${failedRenameBehavior} native history rename revokes unproved stored writer authority`,
      boundary === undefined
        && (await failedRenameAdapter.discoverSessions()).find((row) => row.id === created.id)?.title
          === 'Managed Cline renamed');
  }
  delete env.FAKE_CLINE_RENAME_BEHAVIOR;

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const staleRenameAdapter = resumeAdapter();
  hub.rewriteFirstMessage();
  const staleRenameUpdatesBefore = fake.ledger().filter((entry) => entry.kind === 'spawn'
    && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length;
  await assert.rejects(
    staleRenameAdapter.renameSession(created.id, 'Must not rename from stale ownership'),
    isNativeSessionRenameUnsupportedError,
  );
  check('inactive native rename refuses a stale stored transcript boundary before issuing history update',
    fake.ledger().filter((entry) => entry.kind === 'spawn'
      && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length === staleRenameUpdatesBefore
      && (await staleRenameAdapter.discoverSessions()).find((row) => row.id === created.id)?.title
        === 'Managed Cline renamed');

  for (const invalidStatus of [undefined, 'future-status'] as const) {
    hub.restoreMessages(stableMessages);
    boundary = stableBoundary;
    hub.setSessionStatus(invalidStatus);
    const invalidStatusAdapter = resumeAdapter();
    const invalidStatusSpawnsBefore = fake.ledger().filter((entry) => entry.kind === 'spawn'
      && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length;
    const revocationsBeforeInvalidStatus = revokedStoredEligibility;
    await assert.rejects(
      invalidStatusAdapter.renameSession(created.id, `Invalid status ${String(invalidStatus)}`),
      isNativeSessionRenameUnsupportedError,
    );
    check(`inactive native rename fails closed on ${invalidStatus === undefined ? 'missing' : 'unknown'} Hub status`,
      fake.ledger().filter((entry) => entry.kind === 'spawn'
        && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length === invalidStatusSpawnsBefore
        && revokedStoredEligibility === revocationsBeforeInvalidStatus + 1
        && boundary === undefined);
  }

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const afterStatusAdapter = resumeAdapter();
  const afterStatusGate = join(fake.root, 'after-status-rename.received');
  const afterStatusRelease = join(fake.root, 'after-status-rename.release');
  rmSync(afterStatusGate, { force: true });
  rmSync(afterStatusRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = afterStatusGate;
  env.FAKE_CLINE_RENAME_RELEASE = afterStatusRelease;
  const afterStatusRename = afterStatusAdapter.renameSession(created.id, 'Unknown-after native title');
  await waitWhile(async () => !existsSync(afterStatusGate));
  assert.ok(existsSync(afterStatusGate));
  hub.setSessionStatus('future-status');
  writeFileSync(afterStatusRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  const revocationsBeforeAfterStatus = revokedStoredEligibility;
  await assert.rejects(afterStatusRename, isNativeSessionRenameUnsupportedError);
  check('inactive native rename cannot report success when the post-mutation Hub status is unknown',
    revokedStoredEligibility === revocationsBeforeAfterStatus + 1 && boundary === undefined);
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const lockedInactiveAdapter = resumeAdapter();
  const lockedInactiveGate = join(fake.root, 'locked-inactive-rename.received');
  const lockedInactiveRelease = join(fake.root, 'locked-inactive-rename.release');
  rmSync(lockedInactiveGate, { force: true });
  rmSync(lockedInactiveRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = lockedInactiveGate;
  env.FAKE_CLINE_RENAME_RELEASE = lockedInactiveRelease;
  const startsBeforeLockedInactive = hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length;
  const lockedInactiveRename = lockedInactiveAdapter.renameSession(created.id, 'Serialized inactive title');
  await waitWhile(async () => !existsSync(lockedInactiveGate));
  assert.ok(existsSync(lockedInactiveGate));
  await assert.rejects(
    lockedInactiveAdapter.attach(created.id, 'resume'),
    /native metadata mutation/u,
  );
  await assert.rejects(
    lockedInactiveAdapter.renameSession(created.id, 'Competing inactive title'),
    isNativeSessionRenameUnsupportedError,
  );
  check('inactive native rename reserves the session against concurrent Resume and rename',
    hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length
      === startsBeforeLockedInactive);
  writeFileSync(lockedInactiveRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  const lockedInactiveResult = await lockedInactiveRename;
  check('inactive native rename releases its reservation only after complete durable proof',
    lockedInactiveResult?.title === 'Serialized inactive title'
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length
        === startsBeforeLockedInactive);
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const rejectedPostStatusAdapter = resumeAdapter();
  const rejectedPostStatusGate = join(fake.root, 'rejected-post-status.received');
  const rejectedPostStatusRelease = join(fake.root, 'rejected-post-status.release');
  rmSync(rejectedPostStatusGate, { force: true });
  rmSync(rejectedPostStatusRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = rejectedPostStatusGate;
  env.FAKE_CLINE_RENAME_RELEASE = rejectedPostStatusRelease;
  const revocationsBeforeRejectedPostStatus = revokedStoredEligibility;
  const rejectedPostStatusRename = rejectedPostStatusAdapter.renameSession(
    created.id,
    'Rejected post-status title',
  );
  await waitWhile(async () => !existsSync(rejectedPostStatusGate));
  assert.ok(existsSync(rejectedPostStatusGate));
  hub.failNextSessionGet();
  writeFileSync(rejectedPostStatusRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(rejectedPostStatusRename, isNativeSessionRenameUnsupportedError);
  await assert.rejects(
    rejectedPostStatusAdapter.attach(created.id, 'resume'),
    /not eligible|not app-owned|ownership|Resume/u,
  );
  check('inactive post-mutation session.get failure revokes persisted writer eligibility',
    revokedStoredEligibility === revocationsBeforeRejectedPostStatus + 1 && boundary === undefined);
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const foreignInactiveAdapter = resumeAdapter();
  const foreignInactiveGate = join(fake.root, 'inactive-foreign-rename.received');
  const foreignInactiveRelease = join(fake.root, 'inactive-foreign-rename.release');
  rmSync(foreignInactiveGate, { force: true });
  rmSync(foreignInactiveRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = foreignInactiveGate;
  env.FAKE_CLINE_RENAME_RELEASE = foreignInactiveRelease;
  const foreignInactiveRename = foreignInactiveAdapter.renameSession(created.id, 'Foreign inactive native title');
  await waitWhile(async () => !existsSync(foreignInactiveGate));
  assert.ok(existsSync(foreignInactiveGate));
  const abortsBeforeInactiveForeign = hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length;
  hub.foreignEnqueue();
  hub.foreignRun();
  writeFileSync(foreignInactiveRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(foreignInactiveRename, isNativeSessionRenameUnsupportedError);
  await assert.rejects(
    foreignInactiveAdapter.attach(created.id, 'resume'),
    /not eligible|not app-owned|ownership|Resume/u,
  );
  check('inactive foreign enqueue/start revokes persisted Drive eligibility without aborting the foreign run',
    boundary === undefined
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length
        === abortsBeforeInactiveForeign);
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const settleFenceConnection = await resumeAdapter().attach(created.id, 'resume');
  const settleFenceLive: AgentMessage[] = [];
  settleFenceConnection.subscribe((message) => settleFenceLive.push(message));
  const heldForeignPersistence = hub.holdNextCompletedPersistence();
  const settleFenceTurn = settleFenceConnection.sendPrompt({
    text: 'foreign run during durable settle',
    clientMessageId: 'client-settle-fence',
  });
  void settleFenceTurn.catch(() => undefined);
  await waitWhile(async () => !(await settleFenceConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const settleFencePermission = (await settleFenceConnection.getPending!())
    .find((row) => row.type === 'permission-request');
  await settleFenceConnection.respondPermission(settleFencePermission!.requestId, 'approve');
  await heldForeignPersistence.replySent;
  const refusedBeforeDemotion = settleFenceConnection.liveRowsRekeyedInHistory;
  hub.foreignRun();
  // Demotion drops the correlations history keys owned turns by, so a delta the still-open turn
  // streams now has a key its history no longer gives.
  hub.foreignDelta('answer after demotion');
  check('a delta streamed into an owned turn after demotion makes the Drive refuse history refreshes',
    refusedBeforeDemotion === undefined && settleFenceConnection.liveRowsRekeyedInHistory === true,
    String(refusedBeforeDemotion));
  heldForeignPersistence.release();
  await assert.rejects(settleFenceTurn, /read-only|ownership generation changed/u);
  const settleFenceHistory = await settleFenceConnection.getHistory();
  check('foreign demotion during durable settle cannot claim the delayed row and revokes its stored boundary',
    boundary === undefined
      && settleFenceConnection.info.attachMode === 'observe'
      && !settleFenceHistory.some((row) => row.type === 'user-message'
        && row.clientKey === 'client-settle-fence'));
  check('a turn demoted by a foreign run before it settles publishes no run summary at all',
    runSummaries(settleFenceLive).length === 0, runShape(settleFenceLive));
  await settleFenceConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const stopGapConnection = await resumeAdapter().attach(created.id, 'resume');
  const stopGapLive: AgentMessage[] = [];
  stopGapConnection.subscribe((message) => stopGapLive.push(message));
  const heldStopPersistence = hub.holdNextCompletedPersistence();
  const stopGapTurn = stopGapConnection.sendPrompt({
    text: 'Stop during durable settle',
    clientMessageId: 'client-stop-settle',
  });
  void stopGapTurn.catch(() => undefined);
  await waitWhile(async () => !(await stopGapConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const stopGapPermission = (await stopGapConnection.getPending!()).find((row) => row.type === 'permission-request');
  await stopGapConnection.respondPermission(stopGapPermission!.requestId, 'approve');
  await heldStopPersistence.replySent;
  const stopAborted = hub.nextAbort();
  const stopGap = stopGapConnection.runCommand!('stop');
  await stopAborted;
  heldStopPersistence.release();
  await stopGapTurn;
  await stopGap;
  const stopGapIdentity = await stopGapConnection.getHistorySourceIdentity!();
  check('Stop rereads the final durable history after the prior turn settlement gap',
    stopGapIdentity?.sourceId === boundary?.sourceId
      && stopGapIdentity?.appendPosition === boundary?.appendPosition
      && stopGapIdentity?.rewriteToken === boundary?.rewriteToken
      && stopGapIdentity?.revision.startsWith(`${boundary?.revision}:cline-correlation:`) === true
      && (await stopGapConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.text === 'Stop during durable settle'
        && row.clientKey === 'client-stop-settle'
        && row.queued === false));
  // Stop reports no terminal, so an early `running` would stay open with nothing to close it.
  check('a turn stopped from Cosyncing publishes no running frame',
    !hasRunningSummary(stopGapLive), runShape(stopGapLive));
  await stopGapConnection.close();

  hub.restoreMessages(stableMessages);
  let rewrittenStopBoundary: HistorySourceIdentity | undefined = stableBoundary
    ? { ...stableBoundary }
    : undefined;
  let rewrittenStopPublished = 0;
  let rewrittenStopRevoked = 0;
  const rewrittenStopAdapter = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: unsafeStop,
    authoritySettleTimeoutMs: 100,
    renameTimeoutMs: 1_000,
    resolveStoredDriveState: () => rewrittenStopBoundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: rewrittenStopBoundary,
    } : undefined,
    revokeStoredDriveEligibility: () => {
      rewrittenStopRevoked += 1;
      rewrittenStopBoundary = undefined;
    },
    recordStoredDriveBoundary: (record) => {
      rewrittenStopBoundary = { ...record.historyBoundary };
    },
    recordStoredPromptCorrelation: () => { rewrittenStopPublished += 1; },
  });
  const rewrittenStopConnection = await rewrittenStopAdapter.attach(created.id, 'resume');
  const rewrittenStopTurn = rewrittenStopConnection.sendPrompt({
    text: 'Stop must reject rewritten provisional prefix',
    clientMessageId: 'client-rewritten-stop',
  });
  void rewrittenStopTurn.catch(() => undefined);
  await waitWhile(async () => !(await rewrittenStopConnection.getPending!()).some((row) => row.type === 'permission-request'));
  // This consumes the queued prompt into an unpublished exact claim.
  await rewrittenStopConnection.getHistory();
  hub.rewriteFirstMessage();
  await assert.rejects(
    rewrittenStopConnection.runCommand!('stop'),
    /unproved final transcript boundary/u,
  );
  await rewrittenStopTurn;
  check('Stop rejects a rewritten prefix after getHistory consumed the provisional prompt claim',
    rewrittenStopRevoked === 1
      && rewrittenStopBoundary === undefined
      && rewrittenStopPublished === 0
      && rewrittenStopConnection.info.control?.drive.state === 'observing');
  await rewrittenStopConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const assistantGapConnection = await resumeAdapter().attach(created.id, 'resume');
  const assistantGapLive: AgentMessage[] = [];
  assistantGapConnection.subscribe((message) => assistantGapLive.push(message));
  hub.omitAssistantFromNextCompletedRun();
  const assistantGapTurn = assistantGapConnection.sendPrompt({
    text: 'completed without durable assistant',
    clientMessageId: 'client-assistant-gap',
  });
  void assistantGapTurn.catch(() => undefined);
  await waitWhile(async () => !(await assistantGapConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const assistantGapPermission = (await assistantGapConnection.getPending!())
    .find((row) => row.type === 'permission-request');
  await assistantGapConnection.respondPermission(assistantGapPermission!.requestId, 'approve');
  await assert.rejects(assistantGapTurn, /durable assistant response/u);
  check('a completed reply without a durable assistant response demotes stale Drive authority',
    assistantGapConnection.info.attachMode === 'observe'
      && assistantGapConnection.info.control?.drive.supported === false);
  check('a completion the Drive cannot prove publishes no run summary at all',
    runSummaries(assistantGapLive).length === 0, runShape(assistantGapLive));
  await assistantGapConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const missingFailedConnection = await resumeAdapter().attach(created.id, 'resume');
  hub.failNextRunSnapshotOnly('missing prompt failure', 'missing');
  await assert.rejects(
    missingFailedConnection.sendPrompt({
      text: 'failed run without durable prompt',
      clientMessageId: 'client-failed-missing',
    }),
    /exact causal user row/u,
  );
  check('snapshot-only run.failed without one exact durable prompt demotes without claiming correlation',
    missingFailedConnection.info.attachMode === 'observe'
      && !(await missingFailedConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-failed-missing'));
  await missingFailedConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const mismatchedFailedConnection = await resumeAdapter().attach(created.id, 'resume');
  hub.failNextRunSnapshotOnly('mismatched prompt failure', 'mismatch');
  await assert.rejects(
    mismatchedFailedConnection.sendPrompt({
      text: 'failed run with mismatched durable prompt',
      clientMessageId: 'client-failed-mismatch',
    }),
    /exact causal user row/u,
  );
  check('snapshot-only run.failed with a different durable prompt demotes without borrowing correlation',
    mismatchedFailedConnection.info.attachMode === 'observe'
      && !(await mismatchedFailedConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-failed-mismatch'));
  await mismatchedFailedConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const unattributedFailedConnection = await resumeAdapter().attach(created.id, 'resume');
  const unattributedFailedLive: AgentMessage[] = [];
  unattributedFailedConnection.subscribe((message) => unattributedFailedLive.push(message));
  hub.failNextRunSnapshotOnly('unattributed terminal failure', 'exact', true);
  await assert.rejects(
    unattributedFailedConnection.sendPrompt({
      text: 'terminal before own run started',
      clientMessageId: 'client-failed-unattributed',
    }),
    /unknown terminal run result/u,
  );
  check('run.failed before the owned run.started event is ignored and cannot claim the durable row',
    unattributedFailedConnection.info.attachMode === 'observe'
      && !(await unattributedFailedConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-failed-unattributed'));
  check('a terminal event that precedes the owned run.started publishes no run summary at all',
    runSummaries(unattributedFailedLive).length === 0, runShape(unattributedFailedLive));
  await unattributedFailedConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const extraBlockConnection = await resumeAdapter().attach(created.id, 'resume');
  hub.addExtraUserBlockToNextRun();
  const extraBlockTurn = extraBlockConnection.sendPrompt({
    text: 'one exact native block only',
    clientMessageId: 'client-extra-block',
  });
  void extraBlockTurn.catch(() => undefined);
  await waitWhile(async () => !(await extraBlockConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const extraBlockPermission = (await extraBlockConnection.getPending!()).find((row) => row.type === 'permission-request');
  await extraBlockConnection.respondPermission(extraBlockPermission!.requestId, 'approve');
  await assert.rejects(extraBlockTurn, /exact causal user row/u);
  const extraBlockHistory = await extraBlockConnection.getHistory();
  check('an extra native user content block is ambiguous and never inherits the queued correlation',
    extraBlockConnection.info.attachMode === 'observe'
      && !extraBlockHistory.some((row) => row.type === 'user-message'
        && row.clientKey === 'client-extra-block'));
  await extraBlockConnection.close();

  // Regression: Cline persists tool results as `role: 'user'` rows carrying `tool_result` blocks,
  // which is exactly what this adapter's own decoder reads back as `tool-result`. Counting them as
  // human prompts made the FIRST tool-using turn of every managed session fail its causal-turn
  // check and demote its own Drive, losing the correlation, the answer and the run summary. A
  // tool-using turn must complete and keep Drive.
  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const toolTurnConnection = await resumeAdapter().attach(created.id, 'resume');
  hub.useToolResultTurnNext();
  const toolTurn = toolTurnConnection.sendPrompt({
    text: 'read the fixture file',
    clientMessageId: 'client-tool-result-turn',
  });
  void toolTurn.catch(() => undefined);
  await waitWhile(async () => !(await toolTurnConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const toolTurnPermission = (await toolTurnConnection.getPending!()).find((row) => row.type === 'permission-request');
  await toolTurnConnection.respondPermission(toolTurnPermission!.requestId, 'approve');
  await toolTurn;
  const toolTurnHistory = await toolTurnConnection.getHistory();
  check('a tool-using turn keeps Drive and correlates its prompt despite the native user-role tool result',
    toolTurnConnection.info.attachMode !== 'observe'
      && toolTurnHistory.some((row) => row.type === 'user-message'
        && row.clientKey === 'client-tool-result-turn')
      && toolTurnHistory.some((row) => row.type === 'tool-result')
      && toolTurnHistory.some((row) => row.type === 'run-summary'),
    JSON.stringify({
      attachMode: toolTurnConnection.info.attachMode,
      types: toolTurnHistory.map((row) => row.type),
    }));
  // Regression: per-turn permission-mode switching is fixed at creation — sendPrompt refuses any
  // change and adapter-support.md F08 records it — so the SESSION-scoped catalog must advertise
  // only the mode this session is actually in. Advertising the whole creation vocabulary let the
  // composer render a picker of modes the session can never enter; selecting one attached it to
  // every later prompt and every one of those prompts failed, with nothing clearing the choice.
  const sessionModes = await toolTurnConnection.listModes!();
  check('a live Cline session advertises only the mode it was created with',
    sessionModes.length === 1 && sessionModes[0]?.value === 'ask',
    JSON.stringify(sessionModes.map((mode) => mode.value)));

  await toolTurnConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const admissionConnection = await resumeAdapter().attach(created.id, 'resume');
  const delayedMessages = hub.delayNextMessagesReply();
  const demotedAdmission = admissionConnection.sendPrompt({
    text: 'must not start after demotion',
    clientMessageId: 'client-demoted-admission',
  });
  void demotedAdmission.catch(() => undefined);
  await delayedMessages.received;
  const startsBeforeAdmissionDemotion = hub.frames.filter((frame) =>
    frame.envelope?.command === 'run.start').length;
  hub.foreignRun();
  delayedMessages.release();
  await assert.rejects(demotedAdmission, /read-only|ownership generation changed/u);
  await admissionConnection.close();
  check('demotion during the preflight snapshot refuses the prompt before native run.start',
    admissionConnection.info.attachMode === 'observe'
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length
        === startsBeforeAdmissionDemotion);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const closingConnection = await resumeAdapter().attach(created.id, 'resume');
  const closingTurn = closingConnection.sendPrompt({
    text: 'active turn at close',
    clientMessageId: 'client-active-close',
  });
  void closingTurn.catch(() => undefined);
  await waitWhile(async () => !(await closingConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const startsBeforeClose = hub.frames.filter((frame) =>
    frame.envelope?.command === 'run.start').length;
  const closing = closingConnection.close();
  const peerPromptDuringClose = closingConnection.sendPrompt({
    text: 'peer prompt during close',
    clientMessageId: 'client-peer-close',
  });
  void peerPromptDuringClose.catch(() => undefined);
  await assert.rejects(peerPromptDuringClose, /connection is closing/u);
  await closing;
  await closingTurn.catch(() => undefined);
  check('close fences peer prompt admission before aborting the active native turn',
    hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length === startsBeforeClose);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const lostReplyConnection = await resumeAdapter().attach(created.id, 'resume');
  const lostReplyTurn = lostReplyConnection.sendPrompt({
    text: 'native loses terminal reply',
    clientMessageId: 'client-lost-reply',
  });
  void lostReplyTurn.catch(() => undefined);
  await waitWhile(async () => !(await lostReplyConnection.getPending!()).some((row) => row.type === 'permission-request'));
  hub.setAbortRepliesToRun(false);
  const lostReplyLive: AgentMessage[] = [];
  lostReplyConnection.subscribe((message) => lostReplyLive.push(message));
  // The measured Hub never answers the `run.start` of a run it aborted. Once Stop has proved the
  // session idle with a stable transcript, the run is over: Stop acks, the stopped prompt is
  // answered, and Drive stays with this connection.
  const lostReplyStop = await lostReplyConnection.runCommand!('stop');
  await lostReplyTurn;
  check('Stop that proves native idle answers the stopped prompt and keeps Drive when the Hub never replies to the aborted run',
    lostReplyStop?.notice === 'Stop requested.'
      && lostReplyConnection.info.attachMode === 'resume'
      && lostReplyConnection.info.control?.drive.state === 'driving'
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length > 0
      && lostReplyLive.some((message) => message.type === 'permission-resolved' && message.decision === 'reject')
      && !lostReplyLive.some((message) => message.type === 'error'),
    JSON.stringify(lostReplyLive.filter((message) => message.type === 'error' || message.type === 'permission-resolved')));
  // The reply the Hub never sends, delivered anyway after Stop let go of it, changes nothing.
  hub.deliverDeferredRunReply();
  const afterLostReply = lostReplyConnection.sendPrompt({
    text: 'prompt after a lost run reply',
    clientMessageId: 'client-after-lost-reply',
  });
  await waitWhile(async () => !(await lostReplyConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const afterLostReplyPermission = (await lostReplyConnection.getPending!()).find((row) => row.type === 'permission-request');
  await lostReplyConnection.respondPermission(afterLostReplyPermission!.requestId, 'approve');
  await afterLostReply;
  check('a run reply delivered after Stop released it is ignored and the next prompt drives',
    lostReplyConnection.info.control?.drive.state === 'driving'
      && (await lostReplyConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.text === 'prompt after a lost run reply' && row.clientKey === 'client-after-lost-reply')
      && !lostReplyLive.some((message) => message.type === 'error'),
    JSON.stringify(lostReplyLive.filter((message) => message.type === 'error')));
  await lostReplyConnection.close();
  await lostReplyTurn.catch(() => undefined);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const rewriteConnection = await resumeAdapter().attach(created.id, 'resume');
  const rewriteTurn = rewriteConnection.sendPrompt({ text: 'rewrite race prompt', clientMessageId: 'client-rewrite' });
  void rewriteTurn.catch(() => undefined);
  await waitWhile(async () => !(await rewriteConnection.getPending!()).some((row) => row.type === 'permission-request'));
  hub.rewriteFirstMessage();
  await rewriteConnection.getHistory();
  check('a same-id rewrite of an earlier row during a turn demotes and clears old correlation',
    rewriteConnection.info.attachMode === 'observe'
      // `client-first` belonged to a DIFFERENT adapter instance and this one
      // never hydrates prompt correlations, so that key was unreachable and the
      // negation was true before the rewrite, after it, and with the rewrite
      // handling deleted. `client-rewrite` is this connection's own in-flight
      // correlation — the one `demote()` actually clears.
      && !(await rewriteConnection.getHistory()).some((row) => row.type === 'user-message'
        && row.clientKey === 'client-rewrite'));
  await rewriteConnection.close();
  await rewriteTurn.catch(() => undefined);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const transportConnection = await resumeAdapter().attach(created.id, 'resume');
  const transportTurn = transportConnection.sendPrompt({ text: 'transport loss prompt', clientMessageId: 'client-transport' });
  void transportTurn.catch(() => undefined);
  await waitWhile(async () => !(await transportConnection.getPending!()).some((row) => row.type === 'permission-request'));
  const abortsBeforeTransportLoss = hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length;
  hub.latestSocket!.rawMessage('{');
  await waitWhile(async () => hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length === abortsBeforeTransportLoss);
  await transportConnection.close();
  await transportTurn.catch(() => undefined);
  check('transport loss recovers a management client and proves the native turn stopped',
    transportConnection.info.attachMode === 'observe'
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length > abortsBeforeTransportLoss
      && unsafeStops === 0);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const preRewriteRenameAdapter = resumeAdapter();
  const preRewriteRenameConnection = await preRewriteRenameAdapter.attach(created.id, 'resume');
  const preRewriteUpdatesBefore = fake.ledger().filter((entry) => entry.kind === 'spawn'
    && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length;
  hub.rewriteFirstMessage();
  await assert.rejects(
    preRewriteRenameAdapter.renameSession(created.id, 'Pre-rewrite native title'),
    isNativeSessionRenameUnsupportedError,
  );
  check('an unannounced transcript rewrite before active rename demotes Drive without issuing history update',
    preRewriteRenameConnection.info.attachMode === 'observe'
      && fake.ledger().filter((entry) => entry.kind === 'spawn'
        && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length === preRewriteUpdatesBefore);
  await preRewriteRenameConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const rewriteRaceAdapter = resumeAdapter();
  const rewriteRaceConnection = await rewriteRaceAdapter.attach(created.id, 'resume');
  const rewriteRenameGate = join(fake.root, 'rewrite-rename.received');
  const rewriteRenameRelease = join(fake.root, 'rewrite-rename.release');
  rmSync(rewriteRenameGate, { force: true });
  rmSync(rewriteRenameRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = rewriteRenameGate;
  env.FAKE_CLINE_RENAME_RELEASE = rewriteRenameRelease;
  const rewriteRacedRename = rewriteRaceAdapter.renameSession(created.id, 'Rewrite-raced native title');
  await waitWhile(async () => !existsSync(rewriteRenameGate));
  assert.ok(existsSync(rewriteRenameGate));
  hub.rewriteFirstMessage();
  writeFileSync(rewriteRenameRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(rewriteRacedRename, isNativeSessionRenameUnsupportedError);
  check('an unannounced transcript rewrite during native rename prevents success and demotes Drive',
    rewriteRaceConnection.info.attachMode === 'observe'
      && rewriteRaceConnection.info.control?.drive.supported === false);
  await rewriteRaceConnection.close();
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const rejectedActiveStatusAdapter = resumeAdapter();
  const rejectedActiveStatusConnection = await rejectedActiveStatusAdapter.attach(created.id, 'resume');
  const rejectedActiveStatusGate = join(fake.root, 'active-rejected-post-status.received');
  const rejectedActiveStatusRelease = join(fake.root, 'active-rejected-post-status.release');
  rmSync(rejectedActiveStatusGate, { force: true });
  rmSync(rejectedActiveStatusRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = rejectedActiveStatusGate;
  env.FAKE_CLINE_RENAME_RELEASE = rejectedActiveStatusRelease;
  const rejectedActiveStatusRename = rejectedActiveStatusAdapter.renameSession(
    created.id,
    'Active rejected post-status title',
  );
  await waitWhile(async () => !existsSync(rejectedActiveStatusGate));
  assert.ok(existsSync(rejectedActiveStatusGate));
  hub.failNextSessionGet();
  writeFileSync(rejectedActiveStatusRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(rejectedActiveStatusRename, isNativeSessionRenameUnsupportedError);
  await assert.rejects(
    rejectedActiveStatusConnection.sendPrompt({ text: 'must refuse after unproved rename' }),
    /read-only/u,
  );
  check('active post-mutation session.get failure demotes writer authority',
    rejectedActiveStatusConnection.info.attachMode === 'observe'
      && rejectedActiveStatusConnection.info.control?.drive.supported === false);
  await rejectedActiveStatusConnection.close();
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const busyRenameAdapter = resumeAdapter();
  const busyRenameConnection = await busyRenameAdapter.attach(created.id, 'resume');
  const busyRenameTurn = busyRenameConnection.sendPrompt({
    text: 'turn survives refused rename',
    clientMessageId: 'client-busy-rename',
  });
  await waitWhile(async () => !(await busyRenameConnection.getPending!()) .some((row) => row.type === 'permission-request'));
  const busyRenamePermission = (await busyRenameConnection.getPending!())
    .find((row) => row.type === 'permission-request');
  assert.ok(busyRenamePermission?.type === 'permission-request');
  const busyRenameSpawnsBefore = fake.ledger().filter((entry) => entry.kind === 'spawn'
    && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length;
  const busyRenameAbortsBefore = hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length;
  await assert.rejects(
    busyRenameAdapter.renameSession(created.id, 'Must wait for active turn'),
    isNativeSessionRenameUnsupportedError,
  );
  check('rename admission refusal during an active turn preserves its writer and permission',
    busyRenameConnection.info.control?.drive.state === 'driving'
      && (await busyRenameConnection.getPending!()).some((row) =>
        row.type === 'permission-request' && row.requestId === busyRenamePermission.requestId)
      && fake.ledger().filter((entry) => entry.kind === 'spawn'
        && entry.argv?.[0] === 'history' && entry.argv?.[1] === 'update').length
        === busyRenameSpawnsBefore
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length
        === busyRenameAbortsBefore);
  await busyRenameConnection.respondPermission(busyRenamePermission.requestId, 'approve');
  await busyRenameTurn;
  check('the original turn completes after refused busy rename without native abort',
    busyRenameConnection.info.control?.drive.state === 'driving'
      && (await busyRenameConnection.getHistory()).some((row) =>
        row.type === 'model-output' && row.text === 'answer:turn survives refused rename')
      && hub.frames.filter((frame) => frame.envelope?.command === 'run.abort').length
        === busyRenameAbortsBefore);
  await busyRenameConnection.close();

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  {
    // A tool the model runs mid-stream (a provider-executed one) starts between two answer deltas,
    // so the text after it streams under the next segment, while the persisted message joins the
    // text into one block and records the tool only in its metadata. Nothing positions that text,
    // so the connection says so: live as soon as text follows such a tool, before the message
    // persists, and on a history read that finds one in an owned turn.
    const modelToolAdapter = resumeAdapter();
    const modelToolConnection = await modelToolAdapter.attach(created.id, 'resume');
    const modelToolLive: AgentMessage[] = [];
    modelToolConnection.subscribe((message) => modelToolLive.push(message));
    const step = hub.streamTurnNext({ modelTool: true });
    const modelToolTurn = modelToolConnection.sendPrompt({ text: 'search then read', clientMessageId: 'client-model-tool' });
    await step.midTurn;
    const refusedBeforePersisted = modelToolConnection.liveRowsRekeyedInHistory;
    step.release();
    await modelToolTurn;
    const modelToolHistory = await modelToolConnection.getHistory();
    await modelToolConnection.close();
    const liveStepTwoKeys = [...new Set(modelToolLive
      .filter((row) => row.type === 'model-output' && row.delta !== undefined)
      .map((row) => (row as { key?: string }).key))];
    check('text streamed after a mid-stream model tool makes the Drive refuse history refreshes before its message persists',
      refusedBeforePersisted === true,
      String(refusedBeforePersisted));
    check('a model tool counts toward the segment of the text after it, live and in history',
      JSON.stringify(liveStepTwoKeys) === JSON.stringify(['client-model-tool:assistant:0', 'client-model-tool:assistant:1', 'client-model-tool:assistant:3'])
        && modelToolHistory.some((row) => row.type === 'model-output'
          && row.key === 'client-model-tool:assistant:3' && row.text === 'Both files say the same thing.'),
      JSON.stringify(liveStepTwoKeys));
    const reattached = await modelToolAdapter.attach(created.id, 'resume');
    const refusedOnAttach = reattached.liveRowsRekeyedInHistory;
    await reattached.getHistory();
    check('a history read that finds a mid-stream model tool in an owned turn makes the Drive refuse history refreshes',
      refusedOnAttach === undefined && reattached.liveRowsRekeyedInHistory === true,
      String(refusedOnAttach));
    await reattached.close();
  }

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  {
    // Without iteration events a tool the model ran mid-stream looks like one its message asked
    // for, so the Drive cannot say where text streamed after either belongs.
    const quietAdapter = resumeAdapter();
    const quietConnection = await quietAdapter.attach(created.id, 'resume');
    const step = hub.streamTurnNext({ iterationEvents: false });
    const quietTurn = quietConnection.sendPrompt({ text: 'read without iterations', clientMessageId: 'client-no-iterations' });
    await step.midTurn;
    const beforeTextAfterTools = quietConnection.liveRowsRekeyedInHistory;
    step.release();
    await quietTurn;
    check('text streamed after a tool on a Hub that reports no iterations makes the Drive refuse history refreshes',
      beforeTextAfterTools === undefined && quietConnection.liveRowsRekeyedInHistory === true,
      String(beforeTextAfterTools));
    await quietConnection.close();
  }

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  {
    // Blocks that share a key join into one row, which must stay within the body bound one block
    // has, and say it was cut.
    const boundAdapter = resumeAdapter();
    const boundConnection = await boundAdapter.attach(created.id, 'resume');
    const tailGate = hub.holdTrailingAssistantAfterNextReply(`:${'x'.repeat(2 * 1024 * 1024)}`);
    const boundTurn = boundConnection.sendPrompt({ text: 'reply before an oversize tail', clientMessageId: 'client-oversize-tail' });
    await waitWhile(async () => !(await boundConnection.getPending!()).some((row) => row.type === 'permission-request'));
    const boundPermission = (await boundConnection.getPending!()).find((row) => row.type === 'permission-request');
    await boundConnection.respondPermission(boundPermission!.requestId, 'approve');
    await boundTurn;
    await tailGate.replySent;
    tailGate.release();
    await tailGate.landed;
    const joinedRow = (await boundConnection.getHistory()).find((row) =>
      row.type === 'model-output' && row.key === 'client-oversize-tail:assistant:0');
    const joinedText = joinedRow?.type === 'model-output' ? joinedRow.text ?? '' : '';
    check('a history row joined from blocks sharing a key stays within the body bound and says it was cut',
      joinedRow?.type === 'model-output' && joinedRow.bodyTruncated === true
        && Buffer.byteLength(joinedText, 'utf8') === 2 * 1024 * 1024
        && joinedText.startsWith('answer:reply before an oversize tail:xxx'),
      JSON.stringify({ bytes: Buffer.byteLength(joinedText, 'utf8'), truncated: joinedRow?.type === 'model-output' ? joinedRow.bodyTruncated : undefined }));
    await boundConnection.close();
  }

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const closeDuringRenameAdapter = resumeAdapter();
  const closeDuringRenameConnection = await closeDuringRenameAdapter.attach(created.id, 'resume');
  const closeDuringRenameGate = join(fake.root, 'close-during-rename.received');
  const closeDuringRenameRelease = join(fake.root, 'close-during-rename.release');
  rmSync(closeDuringRenameGate, { force: true });
  rmSync(closeDuringRenameRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = closeDuringRenameGate;
  env.FAKE_CLINE_RENAME_RELEASE = closeDuringRenameRelease;
  const startsBeforeCloseDuringRename = hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length;
  const closeDuringRename = closeDuringRenameAdapter.renameSession(
    created.id,
    'Closed writer native title',
  );
  await waitWhile(async () => !existsSync(closeDuringRenameGate));
  assert.ok(existsSync(closeDuringRenameGate));
  await closeDuringRenameConnection.close();
  await assert.rejects(
    closeDuringRenameAdapter.attach(created.id, 'resume'),
    /native metadata mutation/u,
  );
  await assert.rejects(
    closeDuringRenameAdapter.renameSession(created.id, 'Competing closed-writer title'),
    isNativeSessionRenameUnsupportedError,
  );
  check('active native rename keeps its adapter reservation after the writer closes',
    hub.frames.filter((frame) => frame.envelope?.command === 'run.start').length
      === startsBeforeCloseDuringRename);
  writeFileSync(closeDuringRenameRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(closeDuringRename, isNativeSessionRenameUnsupportedError);
  check('closed-writer rename revokes eligibility after the native child settles', boundary === undefined);
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const collisionRenameAdapter = resumeAdapter();
  const collisionRenameConnection = await collisionRenameAdapter.attach(created.id, 'resume');
  const collisionRenameGate = join(fake.root, 'collision-rename.received');
  const collisionRenameRelease = join(fake.root, 'collision-rename.release');
  const collisionTitle = 'Ambiguous ordinary-profile title';
  const collisionDir = join(fake.dataRoot, 'sessions', created.id);
  rmSync(collisionRenameGate, { force: true });
  rmSync(collisionRenameRelease, { force: true });
  rmSync(collisionDir, { recursive: true, force: true });
  env.FAKE_CLINE_RENAME_GATE = collisionRenameGate;
  env.FAKE_CLINE_RENAME_RELEASE = collisionRenameRelease;
  const collisionRename = collisionRenameAdapter.renameSession(created.id, collisionTitle);
  await waitWhile(async () => !existsSync(collisionRenameGate));
  assert.ok(existsSync(collisionRenameGate));
  mkdirSync(collisionDir, { recursive: true });
  writeFileSync(join(collisionDir, `${created.id}.json`), `${JSON.stringify({
    session_id: created.id,
    cwd: fake.cwd,
    provider: 'openai-compatible',
    model: 'fixture-model',
    started_at: '2026-09-01T00:00:00.000Z',
    status: 'idle',
    metadata: { title: collisionTitle, mode: 'ask', autoApproveTools: false },
  })}\n`);
  writeFileSync(join(collisionDir, `${created.id}.messages.json`), `${JSON.stringify({
    version: 1,
    agent: 'lead',
    sessionId: created.id,
    origin: { source: 'cli', mode: 'user', sessionId: created.id, version: '3.0.60' },
    updated_at: new Date().toISOString(),
    messages: stableMessages,
  })}\n`);
  writeFileSync(collisionRenameRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(collisionRename, isNativeSessionRenameUnsupportedError);
  check('same-id ordinary-profile collision cannot satisfy managed durable rename proof',
    collisionRenameConnection.info.attachMode === 'observe'
      && collisionRenameConnection.info.control?.drive.supported === false
      && boundary === undefined);
  await collisionRenameConnection.close();
  rmSync(collisionDir, { recursive: true, force: true });
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const renameRaceAdapter = resumeAdapter();
  const renameRaceConnection = await renameRaceAdapter.attach(created.id, 'resume');
  const foreignRenameGate = join(fake.root, 'foreign-rename.received');
  const foreignRenameRelease = join(fake.root, 'foreign-rename.release');
  rmSync(foreignRenameGate, { force: true });
  rmSync(foreignRenameRelease, { force: true });
  env.FAKE_CLINE_RENAME_GATE = foreignRenameGate;
  env.FAKE_CLINE_RENAME_RELEASE = foreignRenameRelease;
  const racedRename = renameRaceAdapter.renameSession(created.id, 'Foreign-raced native title');
  await waitWhile(async () => !existsSync(foreignRenameGate));
  assert.ok(existsSync(foreignRenameGate));
  hub.foreignRun();
  writeFileSync(foreignRenameRelease, 'release');
  delete env.FAKE_CLINE_RENAME_GATE;
  delete env.FAKE_CLINE_RENAME_RELEASE;
  await assert.rejects(racedRename, isNativeSessionRenameUnsupportedError);
  check('foreign ownership during an active native rename prevents a native-success result and demotes Drive',
    renameRaceConnection.info.attachMode === 'observe'
      && renameRaceConnection.info.control?.drive.supported === false);
  await renameRaceConnection.close();
  hub.setDurableTitle('Managed Cline renamed');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const failedStopConnection = await resumeAdapter().attach(created.id, 'resume');
  const failedStopTurn = failedStopConnection.sendPrompt({ text: 'native abort failure prompt' });
  void failedStopTurn.catch(() => undefined);
  await waitWhile(async () => !(await failedStopConnection.getPending!()).some((row) => row.type === 'permission-request'));
  hub.setAbortSucceeds(false);
  const unsafeBeforeFailedStop = unsafeStops;
  await assert.rejects(failedStopConnection.runCommand!('stop'), /failed closed/u);
  await failedStopConnection.close();
  await failedStopTurn.catch(() => undefined);
  check('a lying run.abort reply demotes and invokes the proven-owned Hub stop fence',
    failedStopConnection.info.attachMode === 'observe' && unsafeStops === unsafeBeforeFailedStop + 1);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const failedFenceAdapter = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    onUnsafeManagedAuthority: async () => { throw new Error('fixture managed-Hub stop failed'); },
    authoritySettleTimeoutMs: 100,
    resolveStoredDriveState: () => boundary ? {
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundary,
    } : undefined,
    recordStoredDriveBoundary: (record) => { boundary = { ...record.historyBoundary }; },
  });
  const failedFenceConnection = await failedFenceAdapter.attach(created.id, 'resume');
  const failedFenceTurn = failedFenceConnection.sendPrompt({ text: 'failed authority fence prompt' });
  void failedFenceTurn.catch(() => undefined);
  await waitWhile(async () => !(await failedFenceConnection.getPending!()).some((row) => row.type === 'permission-request'));
  hub.setAbortSucceeds(false);
  await assert.rejects(
    failedFenceConnection.close(),
    /closed without proving|stop fence both failed/u,
  );
  await failedFenceTurn.catch(() => undefined);
  check('a failed managed-Hub stop fence makes connection disposal report unsafe surviving authority',
    failedFenceConnection.info.attachMode === 'resume');

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;
  const overflowConnection = await resumeAdapter().attach(created.id, 'resume');
  const overflowTurn = overflowConnection.sendPrompt({ text: 'permission overflow prompt' });
  void overflowTurn.catch(() => undefined);
  await waitWhile(async () => !(await overflowConnection.getPending!()).some((row) => row.type === 'permission-request'));
  // Count REJECTIONS, not `hub.allApprovalsRejected`. That flag is set by any
  // successful `run.abort` (see the FakeHub receive handler), and the demotion
  // under test always issues one of its own — so it was true however the 65
  // approvals were handled. `cancelPendingPermissions` dispatches each
  // rejection fire-and-forget; if that dispatch broke, Cline would hold every
  // approval open forever while cosyncing showed none pending, and the old
  // assertion still passed. The delta is the discriminating measure.
  const rejectionsBefore = hub.frames.filter((frame) =>
    frame.envelope?.command === 'approval.respond'
      && frame.envelope.payload.approved === false).length;
  hub.approvalBurst(64);
  await overflowConnection.close();
  await overflowTurn.catch(() => undefined);
  const rejectionsAfter = hub.frames.filter((frame) =>
    frame.envelope?.command === 'approval.respond'
      && frame.envelope.payload.approved === false).length;
  check('permission overflow demotes and natively rejects the complete approval set',
    overflowConnection.info.attachMode === 'observe'
      && (await overflowConnection.getPending!()).length === 0
      && rejectionsAfter - rejectionsBefore >= 65,
    `rejected=${rejectionsAfter - rejectionsBefore}`);

  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;

  assert.ok(discovery);
  const boundedClaimMessages = Array.from({ length: 65 }, (_, index): ClineNativeMessage => ({
    id: `bounded-user-${index}`,
    role: 'user',
    content: [{ type: 'text', text: `bounded prompt ${index}` }],
  }));
  hub.restoreMessages(boundedClaimMessages);
  const boundedClaimBoundary = clineHubHistoryIdentity(
    profile,
    created.id,
    clineHubEpoch(discovery),
    boundedClaimMessages,
  );
  const boundedClaimCorrelations = boundedClaimMessages.map((message, index): ClinePromptCorrelation => ({
    nativeMessageId: message.id,
    nativeMessageDigest: clineNativeMessageDigest(message),
    key: `bounded-key-${index}`,
    clientKey: `bounded-client-${index}`,
  }));
  const boundedClaimAdapter = new ClineAdapter({
    command: fake.path,
    env,
    homeDir: fake.root,
    fetcher,
    hubSocketFactory: hub.socketFactory,
    isManagedHostOwned: () => true,
    resolveStoredDriveState: () => ({
      currentModel: { providerID: 'openai-compatible', modelID: 'fixture-model' },
      currentMode: 'ask',
      historyBoundary: boundedClaimBoundary,
      promptCorrelations: boundedClaimCorrelations,
    }),
  });
  const boundedClaimDrive = await boundedClaimAdapter.attach(created.id, 'resume');
  const boundedClaimObserve = await boundedClaimAdapter.attach(created.id, 'observe');
  const boundedDriveHistory = await boundedClaimDrive.getHistory();
  const boundedObserveHistory = await boundedClaimObserve.getHistory();
  const boundedDriveIdentity = await boundedClaimDrive.getHistorySourceIdentity!();
  const boundedObserveIdentity = await boundedClaimObserve.getHistorySourceIdentity!();
  check('Hub Drive and Observe share the same 64-row FIFO replay-correlation projection',
    boundedDriveHistory.some((row) => row.type === 'user-message'
      && row.text === 'bounded prompt 0'
      && row.key !== 'bounded-key-0'
      && row.clientKey === undefined)
      && boundedObserveHistory.some((row) => row.type === 'user-message'
        && row.text === 'bounded prompt 0'
        && row.key !== 'bounded-key-0'
        && row.clientKey === undefined)
      && boundedDriveHistory.some((row) => row.type === 'user-message'
        && row.text === 'bounded prompt 64'
        && row.key === 'bounded-key-64'
        && row.clientKey === 'bounded-client-64')
      && boundedObserveHistory.some((row) => row.type === 'user-message'
        && row.text === 'bounded prompt 64'
        && row.key === 'bounded-key-64'
        && row.clientKey === 'bounded-client-64')
      && boundedDriveIdentity?.revision.split(':cline-correlation:').at(-1)
        === boundedObserveIdentity?.revision.split(':cline-correlation:').at(-1));
  await boundedClaimObserve.close();
  await boundedClaimDrive.close();
  hub.restoreMessages(stableMessages);
  boundary = stableBoundary;

  const boundedClient = new ClineHubClient({
    discovery,
    clientId: 'bounded-client',
    workspaceRoot: fake.cwd,
    cwd: fake.cwd,
    socketFactory: hub.socketFactory,
  });
  await boundedClient.connect();
  check('a valid near-limit native reply fits inside the separate frame-overhead budget',
    String((await boundedClient.command('near.limit')).padding).length === 32 * 1024 * 1024);
  await assert.rejects(
    boundedClient.command('session.messages', { padding: 'x'.repeat(CLINE_HUB_MAX_FRAME_BYTES) }),
    /outbound frame exceeds/u,
  );
  check('an oversized outbound Hub frame is rejected while the bounded connection stays usable',
    (await boundedClient.command('session.messages', { sessionId: created.id }, created.id)).sessionId === created.id);
  let malformedClosed = false;
  boundedClient.onClose(() => { malformedClosed = true; });
  hub.latestSocket!.rawMessage('{');
  await Bun.sleep(0);
  await assert.rejects(
    boundedClient.command('session.messages', { sessionId: created.id }, created.id),
    /closed/u,
  );
  check('a malformed inbound Hub frame closes the writer transport and rejects further commands', malformedClosed);

  const original = [
    { id: 'a', role: 'user', content: [{ type: 'text', text: 'same' }] },
    { id: 'b', role: 'assistant', content: [{ type: 'text', text: 'before' }] },
    { id: 'c', role: 'assistant', content: [{ type: 'text', text: 'same' }] },
  ] as ClineNativeMessage[];
  const rewritten = structuredClone(original);
  (rewritten[1]!.content[0] as Record<string, unknown>).text = 'after';
  check('history identity detects a same-length middle-row rewrite with unchanged ids',
    clineHubHistoryIdentity(profile, created.id, 'fixture-hub:epoch', original).revision
      !== clineHubHistoryIdentity(profile, created.id, 'fixture-hub:epoch', rewritten).revision);
} finally {
  await brokerSessionHub?.dispose();
  fake.cleanup();
}

console.log(`\n${passed} passed, 0 failed`);
