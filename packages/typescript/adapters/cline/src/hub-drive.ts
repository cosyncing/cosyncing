/** Production Cline Drive over one broker-owned isolated Hub connection. */
import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type {
  AgentMessage,
  AgentMessageHandler,
  HistorySourceIdentity,
  ModeOption,
  ModelOption,
  PermissionDecision,
  PromptInput,
  SessionConnection,
  SessionInfo,
  Unsubscribe,
} from '@cosyncing/adapter-api';
import {
  classifyDirectoryWatchEvent,
  ControlRefusedError,
  PRODUCT_IDENTITY,
  TerminalSummaryRegistry,
} from '@cosyncing/adapter-api';
import {
  ClineHubClient,
  type ClineHubEvent,
  clineHubEpoch,
  clineHubHistoryIdentity,
  parseClineHubMessages,
  sameClineHubHistoryIdentity,
} from './hub.ts';
import {
  boundedText,
  clineDrivenUserText,
  clineMessageKey,
  clineSubagentFinished,
  clineSubagentStarted,
  clineTurnId,
  clineTurnTokens,
  isClineHookContextRow,
  mapClineTranscript,
} from './mapping.ts';
import type { ClineMapTrace, ClineTerminalSummary } from './mapping.ts';
import {
  CLINE_HUB_PROMPT_EXTENSIONS_CORE,
  CLINE_MAX_MESSAGES_BYTES,
  CLINE_MAX_PROMPT_CORRELATIONS,
  clineNativeMessageDigest,
  clinePromptCorrelationHistoryIdentity,
  clineTerminalSummaryHistoryIdentity,
  readClineMessages,
  type ClineNativeMessage,
  type ClinePromptCorrelation,
  type ClinePromptCorrelations,
  type ClineStoredSession,
} from './store.ts';

/** Bounded poll for token counts that land after the turn settles.
 *
 *  Sized to finish well inside a reader's late-telemetry window rather than to
 *  be generous: four reads at 400ms plus four Hub round-trips ran to roughly two
 *  seconds, which is exactly the budget the raw-wire oracle allows for telemetry
 *  arriving after a turn completes (`CORE_TELEMETRY_SETTLE_MS`). Counts that
 *  land after that window are real but arrive to nobody still listening, so the
 *  poll must be short, not long. */
const CLINE_LATE_USAGE_ATTEMPTS = 3;
const CLINE_LATE_USAGE_INTERVAL_MS = 200;

/** How long Stop waits for the prior turn to settle once native idle is proved.
 *
 *  The measured Hub never answers the `run.start` of a run it aborted: it
 *  announces `run.aborted` and leaves the request open. Waiting for that reply
 *  is what made Stop fail closed. Measured: at a 5000ms bound the chain settled
 *  at 5055ms, at 15000ms at 15050ms, because only giving up released it. So
 *  once Stop has proved the session idle and its transcript stable, it releases
 *  the wait itself (`releaseRunStart`) and the turn settles as cancelled. This
 *  bound now only covers a turn still inside its own settle proof. */
const CLINE_AUTHORITY_SETTLE_MS = 5_000;

/** Debounce for a change to the session's transcript file, as Observe's reparse uses. */
const TRANSCRIPT_CHECK_DEBOUNCE_MS = 80;
/** A transcript caught mid-write is read again this often, this many times, before giving up. */
const TRANSCRIPT_RETRY_MS = 50;
const TRANSCRIPT_RETRY_ATTEMPTS = 5;

const MAX_PENDING_PROMPTS = 64;
const MAX_PENDING_PERMISSIONS = 64;
const MAX_PENDING_QUESTIONS = 16;
const MAX_QUESTION_OPTIONS = 16;

/** The capability a session created with the `askQuestion` tool executor asks its creator for. */
const ASK_QUESTION_CAPABILITY = 'tool_executor.askQuestion';

/** Image types sent to Cline as images. Any other attachment goes as a text file, or is refused. */
const CLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/**
 * Cline keeps every attachment inline in the session's one transcript file: an image as base64 in
 * an `image` block, a text file's whole content in a `file` block. Every later read of the session
 * takes that file whole and refuses it past {@link CLINE_MAX_MESSAGES_BYTES}, so one attachment is
 * bounded well below that, and a prompt whose attachments would bring the transcript near it is
 * refused before it is sent, leaving room for the turn's own replies.
 */
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENTS = 16;
const TRANSCRIPT_REPLY_HEADROOM_BYTES = 2 * 1024 * 1024;
const MAX_LIVE_SUBAGENTS = 64;
const MAX_FIELD_CHARS = 4_096;

type SubagentCard = Extract<AgentMessage, { type: 'agent-activity' }>;

/** A `spawn_agent` call's card while its subagent streams, keyed by the call id. */
interface LiveSubagent {
  card: SubagentCard;
  /** The lead agent that started the call, when the Hub names agents. */
  leadAgentId?: string;
  /** The subagent bound to this call by its first event. */
  agentId?: string;
  finished: boolean;
}

interface ClineEventAgent {
  kind?: string;
  agentId?: string;
  parentAgentId?: string;
}

/**
 * The agent an event came from. Hub core 0.2.1 and later label every agent event with
 * `agent {kind, agentId, conversationId, parentAgentId}` (measured on 0.2.1 and 0.2.2): `lead` for
 * the session's own agent, `subagent` for one a `spawn_agent` call started, on the PARENT's
 * session id. Core 0.0.82 has no label, so every event there is the lead's, as before.
 */
function eventAgent(payload: Record<string, unknown>): ClineEventAgent | undefined {
  const agent = record(payload.agent);
  if (!agent) return undefined;
  const kind = field(agent.kind, 64);
  const agentId = field(agent.agentId, 512);
  const parentAgentId = field(agent.parentAgentId, 512);
  return { ...(kind ? { kind } : {}), ...(agentId ? { agentId } : {}), ...(parentAgentId ? { parentAgentId } : {}) };
}

/** A child agent's event: a subagent or teammate, or any agent with a parent. */
function isChildAgent(agent: ClineEventAgent): boolean {
  return agent.kind === 'subagent' || agent.kind === 'teammate' || agent.parentAgentId !== undefined;
}

/**
 * A prompt as Cline persists it on its user row: the text, inside Cline's mode envelope, then each
 * attached image as an `image` block (`mediaType`, base64 `data`) and each attached text file as a
 * `file` block (`path`, `content`), images first. An attachment-only prompt persists an empty text
 * block with no envelope. Measured on Hub cores 0.2.1 and 0.2.2.
 */
interface ClineUserEcho {
  text: string;
  images: Array<{ mediaType: string; data: string }>;
  files: string[];
}

/** The attachments of one prompt, read and checked before it is admitted. */
interface ClineAttachments {
  images: Array<{ mediaType: string; data: string }>;
  /** Absolute paths, in the session inbox, of text files the Hub reads into the prompt. */
  files: string[];
  /** What they add to the transcript file, as JSON. */
  encodedBytes: number;
}

interface PendingPrompt {
  key: string;
  echo: ClineUserEcho;
  /** The transcript its turn started from; absent while it waits behind an earlier turn. */
  beforeMessages?: readonly ClineNativeMessage[];
  row: Extract<AgentMessage, { type: 'user-message' }>;
}

interface PendingPermission {
  message: Extract<AgentMessage, { type: 'permission-request' }>;
  approvalId: string;
}

interface PendingQuestion {
  message: Extract<AgentMessage, { type: 'question-request' }>;
  /** An answer is on its way to the Hub; the turn may end before its reply, and must not cancel it. */
  answering?: boolean;
}

interface UnpublishedPromptCorrelation {
  correlation: ClinePromptCorrelation;
  claimedBoundary: HistorySourceIdentity;
}

interface ClineNativeTerminal {
  finishReason: 'completed' | 'aborted' | 'failed' | 'error';
  text?: string;
}

export interface ClineHubDriveOptions {
  info: SessionInfo;
  client: ClineHubClient;
  profileRoot: string;
  models: readonly ModelOption[];
  modes: readonly ModeOption[];
  permissionMode: string;
  expectedHistoryBoundary?: HistorySourceIdentity;
  promptCorrelations?: ClinePromptCorrelations;
  terminalSummaries?: readonly ClineTerminalSummary[];
  terminalSummaryRegistry?: TerminalSummaryRegistry<ClineTerminalSummary>;
  requireEmptyIdleBoundary?: boolean;
  /** The session's durable transcript file. Drive reads through the Hub, but Observe and every
   *  later Resume read this file: a rewrite or replacement of it between turns ends Drive. */
  transcript?: ClineStoredSession;
  watchFactory?: typeof watch;
  trace?: (event: ClineMapTrace | { op: 'observe'; detail: string }) => void;
  onHistoryBoundary?: (
    identity: HistorySourceIdentity,
    terminalSummary?: ClineTerminalSummary,
  ) => void;
  onPromptCorrelation?: (correlation: ClinePromptCorrelation) => void;
  onDemote?: (connection: ClineHubDriveConnection) => void;
  onClose?: (connection: ClineHubDriveConnection) => void;
  onConfiguration?: (connection: ClineHubDriveConnection) => void;
  createManagementClient?: () => Promise<ClineHubClient>;
  onUnsafeAuthority?: (reason: string) => Promise<void>;
  renameNativeTitle?: (title: string) => Promise<boolean>;
  turnTimeoutSeconds?: number;
  authoritySettleTimeoutMs?: number;
  /**
   * The Hub's core takes prompt attachments, asks this session's creator its `ask_question`
   * questions, and switches the session's model ({@link CLINE_HUB_PROMPT_EXTENSIONS_CORE}).
   */
  promptExtensions?: boolean;
  /** The models the managed profile offers, from which a switch picks one of the session's own
   *  provider. Read when the picker asks, so it follows the profile. */
  catalogModels?: () => Promise<readonly ModelOption[]>;
}

export class ClineHubCreateBoundaryUnprovenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClineHubCreateBoundaryUnprovenError';
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function field(value: unknown, maxChars = MAX_FIELD_CHARS): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function terminalText(payload: Record<string, unknown>): string | undefined {
  const error = record(payload.error);
  return field(payload.text, MAX_FIELD_CHARS)
    ?? field(payload.error, MAX_FIELD_CHARS)
    ?? field(error?.message, MAX_FIELD_CHARS)
    ?? field(payload.reason, MAX_FIELD_CHARS);
}

function sessionIsRunning(status: string): boolean {
  return status === 'running' || status === 'pending';
}

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function sameModel(left: PromptInput['model'] | undefined, right: SessionInfo['currentModel']): boolean {
  return left !== undefined && right !== undefined
    && left.providerID === right.providerID && left.modelID === right.modelID
    && (left.reasoningEffort ?? '') === (right.reasoningEffort ?? '');
}

/** A Drive-written user row read back as the prompt it persists, or `undefined` for any other row. */
function nativeUserEcho(message: ClineNativeMessage): ClineUserEcho | undefined {
  if (message.role !== 'user' || message.content.length === 0) return undefined;
  const [first, ...rest] = message.content;
  if (first?.type !== 'text' || typeof first.text !== 'string') return undefined;
  const images: ClineUserEcho['images'] = [];
  const files: string[] = [];
  for (const block of rest) {
    if (block.type === 'image' && files.length === 0
      && typeof block.mediaType === 'string' && typeof block.data === 'string') {
      images.push({ mediaType: block.mediaType, data: block.data });
    } else if (block.type === 'file' && typeof block.path === 'string') {
      files.push(block.path);
    } else {
      return undefined;
    }
  }
  const text = first.text === '' && rest.length > 0 ? '' : clineDrivenUserText(first.text);
  return text === undefined ? undefined : { text, images, files };
}

function sameEcho(native: ClineUserEcho | undefined, sent: ClineUserEcho): boolean {
  return native !== undefined && native.text === sent.text
    && native.images.length === sent.images.length
    && native.images.every((image, index) => image.mediaType === sent.images[index]!.mediaType
      && image.data === sent.images[index]!.data)
    && native.files.length === sent.files.length
    && native.files.every((path, index) => path === sent.files[index]);
}

/** A question as `ask_question` passes it to its executor: `[question, options]`. */
function askQuestionArgs(payload: Record<string, unknown> | undefined): { question: string; options: string[] } | undefined {
  const args = payload?.args;
  if (!Array.isArray(args) || args.length < 2) return undefined;
  const question = field(args[0], MAX_FIELD_CHARS);
  const options = args[1];
  if (!question || !Array.isArray(options) || options.length > MAX_QUESTION_OPTIONS) return undefined;
  const labels: string[] = [];
  for (const option of options) {
    const label = field(typeof option === 'string' ? option.trim() : undefined, 512);
    if (!label) return undefined;
    if (!labels.includes(label)) labels.push(label);
  }
  return { question, options: labels };
}

function messageIds(messages: readonly ClineNativeMessage[]): string[] {
  return messages.map((message) => message.id);
}

function isPrefix(before: readonly ClineNativeMessage[], after: readonly ClineNativeMessage[]): boolean {
  return before.length <= after.length
    && before.every((message, index) => JSON.stringify(message) === JSON.stringify(after[index]));
}

/**
 * Cline persists tool results as `role: 'user'` messages whose blocks are `tool_result` — the same
 * shape `mapping.ts` decodes into `tool-result`. They are the tool transport of the assistant's own
 * turn, not a competing human prompt. Reading them as user rows made the FIRST tool-using turn of
 * every managed session look like a foreign write and demote its own Drive.
 *
 * A row that merely CONTAINS a tool result alongside real text stays a user row, so a genuine
 * prompt can never be silently discounted.
 */
function isNativeToolResultCarrier(message: ClineNativeMessage): boolean {
  return message.role === 'user'
    && message.content.length > 0
    && message.content.every((block) => block?.type === 'tool_result');
}

/** Rows the assistant's own turn produces: its reply, the tool results feeding it, and the
 *  context row a hook adds after a tool. */
export function isTurnInternalRow(message: ClineNativeMessage): boolean {
  return message.role === 'assistant' || isNativeToolResultCarrier(message) || isClineHookContextRow(message);
}

/** Appended human prompts only — tool-result transport and hook context are not prompts. */
function appendedUserRows(appended: readonly ClineNativeMessage[]): ClineNativeMessage[] {
  return appended.filter((message) => message.role === 'user' && !isTurnInternalRow(message));
}

function isAssistantOnlyAppend(
  before: readonly ClineNativeMessage[],
  after: readonly ClineNativeMessage[],
): boolean {
  return isPrefix(before, after)
    && after.length > before.length
    && after.slice(before.length).every((message) => isTurnInternalRow(message));
}

function modelToolActivityCount(message: ClineNativeMessage): number {
  const activities = record(message.metadata)?.modelToolActivities;
  return Array.isArray(activities) ? activities.length : 0;
}

/**
 * Gives the answer and reasoning rows of each turn this Drive ran the keys it streamed them under:
 * `<prompt key>:assistant|reasoning:<segment>`, where the segment counts the tools started earlier
 * in the turn. Cline starts the tools a message asks for only after that message has streamed and
 * persisted, one `tool.started` per tool call it holds, skipped and rejected calls included. So all
 * the text of one message shares a segment, and blocks sharing a key form one row, joined in order
 * as their deltas were, and bounded again as one body. A tool the model runs itself starts
 * mid-stream and is kept only in the message's `metadata.modelToolActivities`: it counts toward
 * later messages, but text in its own message may have streamed on either side of it, which
 * `unpositioned` reports.
 */
function keyOwnedTurnRows(
  sessionId: string,
  messages: readonly ClineNativeMessage[],
  rows: readonly AgentMessage[],
  promptKey: (nativeUserId: string) => string | undefined,
): { rows: AgentMessage[]; unpositioned: boolean } {
  const owned = new Map<string, { anchor: string; segment: number }>();
  let unpositioned = false;
  let anchor: string | undefined;
  let segment = 0;
  for (const message of messages) {
    if (message.role === 'user' && !isTurnInternalRow(message)) {
      anchor = promptKey(message.id);
      segment = 0;
      continue;
    }
    if (!anchor || message.role !== 'assistant') continue;
    owned.set(message.id, { anchor, segment });
    const modelTools = modelToolActivityCount(message);
    if (modelTools > 0 && message.content.some((block) =>
      (block.type === 'text' && block.text) || (block.type === 'thinking' && block.thinking))) {
      unpositioned = true;
    }
    segment += message.content.filter((block) => block.type === 'tool_use').length + modelTools;
  }
  const prefix = clineMessageKey(sessionId, '');
  const out: AgentMessage[] = [];
  const joined = new Map<string, Extract<AgentMessage, { type: 'model-output' | 'thinking' }>>();
  for (const row of rows) {
    if ((row.type !== 'model-output' && row.type !== 'thinking') || !row.key?.startsWith(prefix)) {
      out.push(row);
      continue;
    }
    const tail = row.key.slice(prefix.length);
    const end = tail.indexOf(':block:');
    const turn = end > 0 ? owned.get(tail.slice(0, end)) : undefined;
    if (!turn) {
      out.push(row);
      continue;
    }
    const key = `${turn.anchor}:${row.type === 'model-output' ? 'assistant' : 'reasoning'}:${turn.segment}`;
    const held = joined.get(key);
    if (!held) {
      const keyed = { ...row, key };
      joined.set(key, keyed);
      out.push(keyed);
      continue;
    }
    // A cut block already fills the bound, so the joined body is cut whenever one of its parts was.
    const body = boundedText((held.text ?? '') + (row.text ?? ''));
    held.text = body?.text ?? '';
    if (body?.truncated) held.bodyTruncated = true;
    if (held.type === 'model-output') {
      // The last block decides: an earlier message is settled by the one after it.
      if (row.type === 'model-output' && row.final) held.final = true;
      else delete held.final;
    }
  }
  return { rows: out, unpositioned };
}

/**
 * Puts each stored terminal summary after the last row of its turn, before the next prompt. Kept
 * at the end instead, every settled turn's summaries moved behind the new turn's rows, so no cursor
 * into the earlier history survived a turn. A summary whose turn has no row here goes at the end.
 */
function placeTurnSummaries(
  rows: readonly AgentMessage[],
  summaries: readonly ClineTerminalSummary[],
): AgentMessage[] {
  const byTurn = new Map<string, ClineTerminalSummary[]>();
  for (const summary of summaries) {
    const turnId = summary.turnId ?? '';
    byTurn.set(turnId, [...(byTurn.get(turnId) ?? []), summary]);
  }
  const out: AgentMessage[] = [];
  let turn: string | undefined;
  const closeTurn = () => {
    if (turn === undefined) return;
    out.push(...(byTurn.get(turn) ?? []));
    byTurn.delete(turn);
  };
  for (const row of rows) {
    if (row.type === 'user-message' && row.turnId !== undefined && row.turnId !== turn) {
      closeTurn();
      turn = row.turnId;
    }
    out.push(row);
  }
  closeTurn();
  for (const rest of byTurn.values()) out.push(...rest);
  return out;
}

export class ClineHubDriveConnection implements SessionConnection {
  readonly info: SessionInfo;
  /** An owned turn's rows stream under the keys `getHistory` gives the same text (see
   *  {@link keyOwnedTurnRows}). Some streamed rows cannot have them (see {@link liveDeltaKey}): a
   *  delta no owned turn anchors, such as a foreign run's, keyed by its event id; text after a tool
   *  the model ran mid-stream, which the persisted message does not position; and a delta after
   *  demotion. Once this connection has streamed one, a refresh restating its history copy would
   *  show it twice. */
  get liveRowsRekeyedInHistory(): true | undefined {
    return this.unkeyedLiveRows ? true : undefined;
  }
  private unkeyedLiveRows = false;
  private readonly handlers = new Set<AgentMessageHandler>();
  private readonly pendingPrompts: PendingPrompt[] = [];
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly retiredPermissionIds = new Set<string>();
  /** Open `ask_question` cards, by the Hub's capability request id. */
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly claimedUserCorrelations = new Map<string, ClinePromptCorrelation>();
  private readonly unpublishedUserCorrelations = new Map<string, UnpublishedPromptCorrelation>();
  private readonly unsubscribeEvent: () => void;
  private readonly unsubscribeClose: () => void;
  private turnChain: Promise<void> = Promise.resolve();
  private turnGeneration = 0;
  private activeTurn = false;
  /** `toolInIteration` says whether a tool has started since the Hub last reported a new
   *  iteration of this turn. */
  private liveTurn: { anchor: string; segment: number; toolInIteration?: boolean } | undefined;
  private stopping = false;
  private nativeMutation = false;
  private initialized = false;
  private closing = false;
  private closed = false;
  private demoted = false;
  private ownershipBoundary?: HistorySourceIdentity;
  private ownershipMessages?: readonly ClineNativeMessage[];
  private foreignRunSeen = false;
  private ownRunStarted = false;
  private terminalRunEvent?: ClineNativeTerminal;
  /** Stops the active turn waiting for a `run.start` reply the Hub will not send (see Stop). */
  private releaseRunStart?: AbortController;
  private transcriptWatcher?: FSWatcher;
  private transcriptCheckTimer?: ReturnType<typeof setTimeout>;
  private transcriptChecking = false;
  private transcriptCheckAgain = false;
  private transcriptRetries = 0;
  /** The file (`dev:ino`) the owned boundary was last read back from. */
  private ownedTranscriptFile?: string;
  private authorityRecovery?: Promise<boolean>;
  private readonly terminalSummaryRegistry: TerminalSummaryRegistry<ClineTerminalSummary>;
  private readonly liveSubagents = new Map<string, LiveSubagent>();
  private readonly subagentCalls = new Map<string, string>();

  constructor(private readonly options: ClineHubDriveOptions) {
    this.info = options.info;
    this.terminalSummaryRegistry = options.terminalSummaryRegistry
      ?? new TerminalSummaryRegistry<ClineTerminalSummary>();
    this.unsubscribeEvent = options.client.subscribe((event) => this.acceptEvent(event));
    this.unsubscribeClose = options.client.onClose((error) => {
      if (!this.closed && !this.closing && !this.demoted) {
        this.demote(`Cline Hub connection closed: ${error.message}`);
      }
    });
  }

  subscribe(handler: AgentMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async initialize(): Promise<void> {
    const generation = this.turnGeneration;
    const assertCurrentGeneration = (): void => {
      this.assertWritable('initialize');
      if (generation !== this.turnGeneration) {
        throw new Error('Cline Hub initialize refused because its ownership generation changed.');
      }
    };
    assertCurrentGeneration();
    await this.options.client.connect();
    assertCurrentGeneration();
    let snapshot: Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>> | undefined;
    if (this.options.requireEmptyIdleBoundary) {
      try {
        const beforeStatus = await this.readNativeStatus(this.options.client);
        assertCurrentGeneration();
        if (beforeStatus !== 'idle') {
          throw new ClineHubCreateBoundaryUnprovenError(
            'Cline Hub Create found a native session that was not exactly idle.',
          );
        }
        snapshot = await this.readStableNativeMessages(this.options.client);
        assertCurrentGeneration();
        const afterStatus = await this.readNativeStatus(this.options.client);
        assertCurrentGeneration();
        if (!snapshot || snapshot.messages.length !== 0 || afterStatus !== 'idle') {
          throw new ClineHubCreateBoundaryUnprovenError(
            'Cline Hub Create could not prove one stable empty and idle native boundary.',
          );
        }
      } catch (error) {
        if (error instanceof ClineHubCreateBoundaryUnprovenError || this.demoted) throw error;
        throw new ClineHubCreateBoundaryUnprovenError(
          `Cline Hub Create could not prove its initial native boundary: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (this.options.expectedHistoryBoundary) {
      const status = await this.readNativeStatus(this.options.client);
      assertCurrentGeneration();
      if (sessionIsRunning(status)) {
        throw new Error('Cline Resume found a running native turn without persisted broker ownership proof.');
      }
      snapshot = await this.readStableNativeMessages(this.options.client);
      assertCurrentGeneration();
      if (!snapshot) {
        throw new Error('Cline Resume could not establish an idle native ownership boundary.');
      }
    } else {
      snapshot = await this.readNativeMessages();
      assertCurrentGeneration();
    }
    if (!snapshot) throw new Error('Cline could not read a stable native ownership boundary.');
    const { messages, identity } = snapshot;
    if (this.options.expectedHistoryBoundary
      && !sameClineHubHistoryIdentity(this.options.expectedHistoryBoundary, identity)) {
      throw new Error('Cline Hub transcript changed after durable ownership was recorded.');
    }
    assertCurrentGeneration();
    this.terminalSummaryRegistry.hydrate(
      clineTerminalSummaryHistoryIdentity(this.info.id, messages),
      this.options.terminalSummaries ?? [],
    );
    this.recordOwnership(messages, identity);
    this.restorePromptCorrelations(messages);
    if (messages.length > 0) this.reconcileClaims(messages);
    this.initialized = true;
    await this.captureOwnedTranscript();
  }

  /** Streamed rows coalesce by `key`, so keying each chunk by its own event id makes every chunk a
   *  separate transcript row. Cline's Hub gives deltas no part id — the identity peer adapters key
   *  on — only a per-event id, so anchor them to the prompt's client key, which already identifies
   *  this turn's user row and is what `claimUserCorrelation` maps onto the settled native id.
   *  Falls back to the event id when no broker-owned turn is running: a foreign app client's run
   *  has no prompt key here, and inventing one would merge unrelated turns into a single row.
   *
   *  The segment counts the tools started so far in the turn, which is how history keys the same
   *  text. History cannot place three kinds of delta: text after a tool started in the same
   *  iteration (it follows a tool the model ran mid-stream), an event-id row, and anything after
   *  demotion, which drops the correlations that history keys owned turns by. */
  private liveDeltaKey(kind: 'assistant' | 'reasoning', eventId: string | undefined): string | undefined {
    const live = this.liveTurn;
    if (!live || live.toolInIteration === true || this.demoted) this.unkeyedLiveRows = true;
    return live ? `${live.anchor}:${kind}:${live.segment}` : eventId;
  }

  private emit(message: AgentMessage): void {
    for (const handler of this.handlers) handler(message);
  }

  async getHistory(): Promise<AgentMessage[]> {
    let { messages, identity } = await this.readNativeMessages();
    if (!this.demoted && !this.closed && this.ownershipBoundary
      && !sameClineHubHistoryIdentity(this.ownershipBoundary, identity)
      && !this.activeTurn) {
      const reconciled = await this.reconcileLateAssistantAppend({ messages, identity });
      if (reconciled) ({ messages, identity } = reconciled);
      else this.demote('The Cline Hub transcript changed outside the owned prompt boundary.');
    }
    this.reconcilePendingEchoes(messages, identity);
    this.reconcileClaims(messages);
    const native = mapClineTranscript(this.info.id, messages, this.options.trace);
    for (const message of native) {
      if (message.type !== 'user-message' || !message.key) continue;
      const nativeId = this.nativeIdFromMappedKey(message.key);
      const correlation = nativeId ? this.claimedUserCorrelations.get(nativeId) : undefined;
      if (correlation) {
        message.key = correlation.key;
        if (correlation.clientKey) message.clientKey = correlation.clientKey;
        message.queued = false;
      }
    }
    const owned = keyOwnedTurnRows(
      this.info.id,
      messages,
      native,
      (nativeId) => this.claimedUserCorrelations.get(nativeId)?.key,
    );
    if (owned.unpositioned) this.unkeyedLiveRows = true;
    const mapped = owned.rows;
    const nativeSummaryKeys = new Set(mapped
      .filter((message) => message.type === 'run-summary')
      .map((message) => message.key));
    const nativeSummaryTurnIds = new Set(mapped
      .filter((message) => message.type === 'run-summary')
      .map((message) => message.turnId));
    const terminalSummaries = this.terminalSummaryRegistry.read(
      clineTerminalSummaryHistoryIdentity(this.info.id, messages),
      true,
    ).rows;
    return [
      ...placeTurnSummaries(mapped, terminalSummaries
        .filter((summary) => !nativeSummaryKeys.has(summary.key)
          && !nativeSummaryTurnIds.has(summary.turnId))
        .map((summary) => ({ ...summary }))),
      ...this.pendingPrompts.map((entry) => entry.row),
    ];
  }

  async getHistorySourceIdentity(): Promise<HistorySourceIdentity | undefined> {
    const snapshot = await this.readNativeMessages();
    this.reconcilePendingEchoes(snapshot.messages, snapshot.identity);
    this.reconcileClaims(snapshot.messages);
    return clinePromptCorrelationHistoryIdentity(snapshot.identity, this.claimedUserCorrelations);
  }

  getPending(): AgentMessage[] {
    return [
      ...this.pendingPrompts.map((entry) => entry.row),
      ...[...this.pendingPermissions.values()].map((entry) => entry.message),
      ...[...this.pendingQuestions.values()].map((entry) => entry.message),
    ];
  }

  /**
   * The session's own model and, on a Hub that switches models, every other model the managed
   * profile lists for the same provider. A switch to another provider is not offered: the Hub
   * changes only the provider id, and what it then does with the first provider's connection
   * settings is unmeasured.
   */
  async listModels(): Promise<ModelOption[]> {
    const current = this.info.currentModel;
    const own: ModelOption[] = current
      ? [{ providerID: current.providerID, modelID: current.modelID, label: current.label ?? current.modelID }]
      : this.options.models.map((model) => ({ ...model }));
    if (!current || !this.options.promptExtensions || !this.options.catalogModels) return own;
    const catalog = await this.options.catalogModels().catch(() => undefined);
    if (!catalog) return own;
    const sameProvider = catalog.filter((model) => model.providerID === current.providerID);
    const listed = sameProvider.some((model) => model.modelID === current.modelID)
      ? sameProvider
      : [...own, ...sameProvider];
    return listed.map((model) => ({ ...model }));
  }

  /** The listed model a prompt switches to, or `undefined` when it keeps the session's own. */
  private async requestedModelSwitch(model: PromptInput['model']): Promise<ModelOption | undefined> {
    if (!model || sameModel(model, this.info.currentModel)) return undefined;
    if (!this.options.promptExtensions) {
      throw new Error(`Cline Hub core below ${CLINE_HUB_PROMPT_EXTENSIONS_CORE} does not support per-turn model changes; create a session with the required model.`);
    }
    if (model.reasoningEffort !== undefined || model.variant !== undefined) {
      throw new Error('Cline Hub model switching takes no reasoning effort or variant.');
    }
    const current = this.info.currentModel;
    if (!current || model.providerID !== current.providerID) {
      throw new Error('Cline Hub switches a session only between models of its own provider; create a session for another provider.');
    }
    const listed = (await this.listModels()).find((candidate) =>
      candidate.providerID === model.providerID && candidate.modelID === model.modelID);
    if (!listed) throw new Error(`Cline Hub does not list ${model.providerID}/${model.modelID} for this session.`);
    return listed;
  }

  /** The next turn runs on `model`. Measured: the Hub answers `updated: true`, the next reply comes
   *  from the new model, and the session's stored model follows. */
  private async switchModel(model: ModelOption): Promise<void> {
    await this.options.client.command('session.update_connection', {
      sessionId: this.info.id,
      updates: { providerId: model.providerID, modelId: model.modelID },
    }, this.info.id, 10_000);
    this.info.currentModel = {
      providerID: model.providerID,
      modelID: model.modelID,
      label: model.label ?? model.modelID,
    };
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentModel: { ...this.info.currentModel } } });
    this.options.onConfiguration?.(this);
  }

  /**
   * A prompt's files and images, read and checked now so a refusal reaches the sender before
   * anything is queued. Files must be the broker's staged copies in this session's inbox. PNG,
   * JPEG, GIF and WebP go to Cline as images; any other file goes as a text file, whose content the
   * Hub reads into the prompt, and a binary one is refused here: the Hub would read nothing from it
   * and send the model an error in its place.
   */
  private async readAttachments(input: PromptInput): Promise<ClineAttachments | undefined> {
    const files = input.files ?? [];
    const images = input.images ?? [];
    if (files.length === 0 && images.length === 0) return undefined;
    if (!this.options.promptExtensions) {
      throw new Error(`Cline Hub core below ${CLINE_HUB_PROMPT_EXTENSIONS_CORE} does not take prompt attachments.`);
    }
    if (files.length + images.length > MAX_ATTACHMENTS) {
      throw new Error(`Cline takes at most ${MAX_ATTACHMENTS} attachments in one prompt.`);
    }
    const out: ClineAttachments = { images: [], files: [], encodedBytes: 0 };
    const maxBase64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
    for (const image of images) {
      const mediaType = typeof image.mimeType === 'string' ? image.mimeType.toLowerCase() : '';
      if (!CLINE_IMAGE_TYPES.has(mediaType)) {
        throw new Error(`Cline takes PNG, JPEG, GIF and WebP images, not ${mediaType || 'an untyped image'}.`);
      }
      if (typeof image.data !== 'string' || image.data.length === 0 || image.data.length > maxBase64
        || !/^[A-Za-z0-9+/]+={0,2}$/u.test(image.data)) {
        throw new Error(`Cline takes images up to ${MAX_ATTACHMENT_BYTES} bytes, as base64.`);
      }
      out.images.push({ mediaType, data: image.data });
      out.encodedBytes += image.data.length + 64;
    }
    const cwd = this.info.cwd;
    const inbox = cwd ? resolve(cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox') : undefined;
    for (const file of files) {
      const name = field(file.name, 512) ?? 'file';
      const path = file.brokerPath ? resolve(file.brokerPath) : undefined;
      if (!inbox || !path || dirname(path) !== inbox) {
        throw new Error('Cline rejected an attachment that is not staged in the session inbox.');
      }
      const stat = await lstat(path).catch(() => undefined);
      if (!stat?.isFile()) throw new Error(`Cline attachment ${name} is not a regular file.`);
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Cline takes attachments up to ${MAX_ATTACHMENT_BYTES} bytes; ${name} is ${stat.size}.`);
      }
      const bytes = await readFile(path);
      const mediaType = typeof file.mimeType === 'string' ? file.mimeType.toLowerCase() : '';
      if (CLINE_IMAGE_TYPES.has(mediaType)) {
        const data = bytes.toString('base64');
        out.images.push({ mediaType, data });
        out.encodedBytes += data.length + 64;
        continue;
      }
      if (bytes.includes(0)) {
        throw new Error(`Cline reads only text files and PNG, JPEG, GIF or WebP images into a prompt; ${name} is binary.`);
      }
      // Cline records the path with forward slashes.
      out.files.push(path.replace(/\\/gu, '/'));
      out.encodedBytes += Buffer.byteLength(JSON.stringify(bytes.toString('utf8')), 'utf8')
        + Buffer.byteLength(path, 'utf8') + 64;
    }
    return out;
  }

  /** Refuses attachments that would bring the transcript near the size every read refuses. */
  private assertTranscriptRoom(before: readonly ClineNativeMessage[], attachments: ClineAttachments): void {
    let bytes = 2;
    for (const message of before) bytes += Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
    if (bytes + attachments.encodedBytes + TRANSCRIPT_REPLY_HEADROOM_BYTES > CLINE_MAX_MESSAGES_BYTES) {
      throw new Error(`Cline keeps attachments inside the session transcript, and these would bring it past the ${CLINE_MAX_MESSAGES_BYTES} bytes a session may hold; attach them in a new session.`);
    }
  }

  /**
   * SESSION-scoped modes, which for a Hub session is exactly the one it was created with. Per-turn
   * switching is fixed at creation (`sendPrompt` below refuses any change, and
   * `docs/protocol/adapter-support.md` F08 records it), so advertising the full creation vocabulary
   * here was untrue: the composer renders a picker from this list, the user could select a mode the
   * session can never enter, the client attached it to every later prompt, and every one of those
   * prompts failed. Publishing only the live mode keeps the label visible while leaving nothing
   * selectable, and lets the broker's client-message policy refuse a crafted frame at the boundary
   * instead of in the adapter. The CREATE-time vocabulary is a separate surface
   * (`ClineAdapter.listModes`) and is unaffected.
   */
  async listModes(): Promise<ModeOption[]> {
    const current = this.options.modes.find((mode) => mode.value === this.options.permissionMode);
    return current ? [{ ...current }] : [];
  }

  async sendPrompt(input: PromptInput): Promise<void> {
    this.assertWritable('prompt');
    if (this.stopping) throw new Error('Cline Hub prompt refused because Stop is in progress.');
    if (input.permissionMode && input.permissionMode !== this.options.permissionMode) {
      throw new Error('Cline Hub permission mode is fixed at session creation.');
    }
    if (this.pendingPrompts.length >= MAX_PENDING_PROMPTS) {
      throw new Error(`Cline Hub Drive has ${MAX_PENDING_PROMPTS} pending prompts; refusing another.`);
    }
    const attachments = await this.readAttachments(input);
    const modelSwitch = await this.requestedModelSwitch(input.model);
    this.assertWritable('prompt');
    if (this.stopping) throw new Error('Cline Hub prompt refused because Stop is in progress.');
    const generation = this.turnGeneration;
    const key = input.clientMessageId?.trim()
      || `cline:queued:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    // The Hub sends an attachment-only prompt as an empty text block, without its mode envelope.
    const text = attachments && input.text.trim() === '' ? '' : input.text;
    const echo: ClineUserEcho = {
      text,
      images: attachments?.images.map((image) => ({ ...image })) ?? [],
      files: attachments?.files.slice() ?? [],
    };
    const pending: PendingPrompt = {
      key,
      echo,
      row: {
        type: 'user-message',
        text,
        ...(echo.images.length > 0 ? { imageCount: echo.images.length } : {}),
        key,
        clientKey: key,
        queued: true,
      },
    };
    // Admitted now, so every tab shows it queued while an earlier turn still runs, not only once
    // its own turn starts.
    this.pendingPrompts.push(pending);
    this.emit(pending.row);
    const run = async () => {
      let before: Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>>;
      try {
        this.assertPromptAdmission(generation);
        before = await this.readNativeMessages();
        this.assertPromptAdmission(generation);
        if (this.ownershipBoundary
          && !sameClineHubHistoryIdentity(this.ownershipBoundary, before.identity)) {
          const reconciled = await this.reconcileLateAssistantAppend(before);
          if (!reconciled) {
            this.demote('The Cline Hub transcript changed before prompt delivery.');
            throw new Error('Cline Hub Drive became read-only because ownership changed.');
          }
          before.messages = reconciled.messages;
          before.identity = reconciled.identity;
        }
        if (attachments) this.assertTranscriptRoom(before.messages, attachments);
        // Switched immediately before its own turn, so a queued prompt runs on the model it was
        // sent with, after the turns ahead of it ran on theirs.
        if (modelSwitch && !sameModel(modelSwitch, this.info.currentModel)) {
          await this.switchModel(modelSwitch);
          this.assertPromptAdmission(generation);
        }
      } catch (error) {
        // Never delivered: its queued row goes. (A demotion has already reset every view.)
        if (this.removePendingPrompt(key)) this.emit({ type: 'history-reset' });
        throw error;
      }
      pending.beforeMessages = before.messages;
      this.activeTurn = true;
      this.liveTurn = { anchor: key, segment: 0 };
      this.ownRunStarted = false;
      this.terminalRunEvent = undefined;
      this.info.status = 'working';
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'working' } });
      const settleOwnedTurn = async (
        result: Record<string, unknown> | undefined,
        terminalEvent: ClineNativeTerminal | undefined,
      ): Promise<void> => {
        const finishReason = field(result?.finishReason, 128) ?? terminalEvent?.finishReason;
        if (!finishReason || !['completed', 'aborted', 'failed', 'error'].includes(finishReason)) {
          throw new Error('Cline Hub returned an unknown terminal run result.');
        }
        // Cline 3.0.60 can reply to run.start just before its message file becomes visible. Preserve the
        // fail-closed causal proof, but give that durable write a bounded settle window instead of treating
        // one immediate empty snapshot as foreign ownership. A rewrite, second user, or mismatched user is
        // still terminal on the first snapshot that proves it.
        const settled = await this.readSettledCausalTurn(before.messages, echo, finishReason);
        // Stop owns this generation change and deliberately reconciles the still-pending key against its
        // final post-settlement snapshot. Foreign demotion clears pending state; close is not a correlation
        // handoff. Preserve the ordinary active-Stop behavior without allowing either of those paths through.
        if (this.stopping && generation !== this.turnGeneration
            && !this.demoted && !this.closed && !this.closing) return;
        this.assertPromptAdmission(generation);
        const correlation = this.claimUserCorrelation(settled.user, key, key, false);
        this.removePendingPrompt(key);
        const status = finishReason === 'completed' ? 'done'
          : finishReason === 'aborted' ? 'cancelled'
            : 'error';
        // The turn's own token usage, carried on the summary that already binds
        // to the turn. Without it this drive path published no attributable
        // usage at all: Cline reports counts per assistant message and emits no
        // live `token-count`, so a reader saw numbers only when a later history
        // re-lay happened to include the assistant row. Absent counts stay
        // absent -- `clineTurnTokens` returns undefined rather than zeroes.
        const turnTokens = clineTurnTokens(settled.messages, settled.user.id);
        const terminalSummary: ClineTerminalSummary = {
          type: 'run-summary',
          key: `${clineMessageKey(this.info.id, settled.user.id)}:${status}`,
          turnId: clineTurnId(this.info.id, settled.user.id),
          status,
          source: 'cline',
          ...(turnTokens === undefined ? {} : { tokens: turnTokens }),
        };
        this.recordOwnership(settled.messages, settled.identity, terminalSummary);
        this.publishPromptCorrelation(correlation);
        // The broker raises "turn finished" / "turn failed" only for a run key it saw `running`
        // on this live stream first, so a terminal alone notified nobody. The key and the turn id
        // both name the settled native user row, which is known only now. An earlier frame would
        // need a provisional key and turn id, and the policy stamps its event with the running
        // frame's turn id, so the notification would point at a turn no row carries; a turn that
        // then never settles (Stop, demotion) would also leave that run open. So it goes out
        // once, here, for a turn this connection ran and settled itself: its own run.start
        // reply, or its own run.started before the terminal event. History and the shared
        // registry keep terminal rows only, so no reload or replacement connection sees it. It
        // precedes the history-reset so the resync replaces it with the durable terminal.
        if (this.activeTurn) {
          this.emit({
            type: 'run-summary',
            key: terminalSummary.key,
            turnId: terminalSummary.turnId,
            status: 'running',
            source: 'cline',
          });
        }
        this.emit({ type: 'history-reset' });
        this.emit(terminalSummary);
        if (finishReason === 'failed' || finishReason === 'error') {
          const error = field(result?.text, MAX_FIELD_CHARS)
            ?? terminalEvent?.text
            ?? 'Cline Hub run failed.';
          this.emit({ type: 'error', message: error });
        }
        // Cline writes an assistant row's `metrics` AFTER the row itself, and
        // the settle proof above deliberately does not wait for them: it needs
        // only "an assistant row exists" (`causallyComplete`). So the summary is
        // routinely built before the counts land, which is why binding them at
        // construction changed nothing measurable -- v73 kept reporting
        // `usagePublished: false` while `runCompleted` was true, i.e. the bound
        // summary arrived and arrived empty.
        //
        // One bounded re-read, strictly AFTER the fence and after every emit
        // above, so nothing the settled turn depends on can shift. The registry
        // supersedes a row with the same key/turnId, so republishing carries the
        // counts to any later reader, and the re-emit carries them to this one.
        // Wholly failure-isolated: a read error, a rewritten transcript, or
        // still-absent metrics all leave the turn exactly as it already settled.
        // A SINGLE immediate re-read was not enough, measured: the Hub does
        // carry `metrics` (`keys: id,role,content,ts,modelInfo,metrics`) and
        // `clineTurnTokens` reads them correctly off a live reply, but they
        // land when the provider returns usage -- a beat after the assistant
        // text the settle proof waits for. So poll briefly rather than once.
        if (turnTokens === undefined && !this.closed && !this.demoted) {
          try {
            for (let attempt = 0; attempt < CLINE_LATE_USAGE_ATTEMPTS; attempt += 1) {
              if (attempt > 0) await delay(CLINE_LATE_USAGE_INTERVAL_MS);
              if (this.closed || this.demoted || generation !== this.turnGeneration) break;
              const later = await this.readNativeMessages();
              const landed = isPrefix(settled.messages, later.messages)
                ? clineTurnTokens(later.messages, settled.user.id)
                : undefined;
              if (landed === undefined) continue;
              const settledSummary: ClineTerminalSummary = { ...terminalSummary, tokens: landed };
              this.recordOwnership(later.messages, later.identity, settledSummary);
              this.emit(settledSummary);
              break;
            }
          } catch {
            /* the turn is already settled; late usage is an enrichment, never a gate */
          }
        }
        // Before the prompt is answered: a replacement right after the turn must not be taken
        // for the file this turn's transcript was written to.
        await this.captureOwnedTranscript();
      };
      try {
        this.assertPromptAdmission(generation);
        const mode = this.options.permissionMode === 'plan' ? 'plan' : 'act';
        let reply: Record<string, unknown>;
        const release = new AbortController();
        this.releaseRunStart = release;
        try {
          reply = await this.options.client.command('run.start', {
            prompt: text,
            mode,
            ...(attachments ? {
              attachments: {
                ...(attachments.images.length > 0 ? {
                  userImages: attachments.images.map((image) => `data:${image.mediaType};base64,${image.data}`),
                } : {}),
                ...(attachments.files.length > 0 ? { userFiles: attachments.files.slice() } : {}),
              },
            } : {}),
            timeoutSeconds: this.options.turnTimeoutSeconds ?? 600,
          }, this.info.id, null, release.signal);
        } catch (commandError) {
          // Stop proved the session idle and the run aborted, and released this wait: Stop
          // reconciles the still-pending prompt against its final snapshot and answers it.
          if (release.signal.aborted && commandError === release.signal.reason
            && this.stopping && !this.demoted && !this.closed && !this.closing) return;
          const terminalEvent = this.readTerminalRunEvent();
          if (this.ownRunStarted && !this.foreignRunSeen && !this.demoted && !this.closed && terminalEvent) {
            await settleOwnedTurn(undefined, terminalEvent);
            return;
          }
          throw commandError;
        } finally {
          if (this.releaseRunStart === release) this.releaseRunStart = undefined;
        }
        if (generation !== this.turnGeneration) {
          if (this.stopping && !this.demoted && !this.closed && !this.closing) return;
          this.assertPromptAdmission(generation);
        }
        this.assertWritable('prompt');
        await settleOwnedTurn(record(reply.result), this.readTerminalRunEvent());
      } catch (error) {
        this.removePendingPrompt(key);
        this.emit({ type: 'history-reset' });
        if (!this.demoted && !this.closed
          && /timed out|closed|malformed|oversized|rewrote|causal|ownership|durable assistant|unknown terminal/u.test(
            error instanceof Error ? error.message : String(error),
          )) {
          this.demote(`Cline Hub prompt became ambiguous: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      } finally {
        this.activeTurn = false;
        this.liveTurn = undefined;
        this.ownRunStarted = false;
        this.terminalRunEvent = undefined;
        this.liveSubagents.clear();
        this.subagentCalls.clear();
        // A Stop in progress rejects the open cards itself: the user did refuse them.
        if (!this.stopping) {
          this.cancelPendingPermissions('Cline turn ended before the permission was resolved.');
          this.cancelPendingQuestions('The Cline turn ended before the question was answered.');
        }
        if (!this.demoted && !this.closed && generation === this.turnGeneration) {
          this.info.status = 'idle';
          this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'idle' } });
        }
      }
    };
    const scheduled = this.turnChain.then(run, run);
    this.turnChain = scheduled.catch((error) => {
      this.emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    });
    await scheduled;
  }

  async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    this.assertWritable('permission');
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) throw new ControlRefusedError('Cline Hub permission request is no longer pending.', 'request-not-pending');
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error(`Cline Hub does not advertise permission decision ${decision}.`);
    }
    await this.options.client.command('approval.respond', {
      approvalId: pending.approvalId,
      approved: decision === 'approve',
      reason: decision === 'approve' ? 'Approved in cosyncing.' : 'Rejected in cosyncing.',
    }, this.info.id);
    if (this.pendingPermissions.delete(requestId)) {
      this.retirePermissionId(requestId);
      this.emit({ type: 'permission-resolved', requestId, decision });
    }
    if (!this.demoted && !this.closed) {
      this.info.status = 'working';
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'working' } });
    }
  }

  /**
   * Answers an `ask_question` card. The tool takes one answer as text, so the labels picked, or the
   * text typed, are sent as one line. Cline then records the answer as the tool's result and the
   * turn goes on.
   */
  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    this.assertWritable('question');
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw new ControlRefusedError('Cline question is no longer pending.', 'request-not-pending');
    const picked = (answers[0] ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
    const answer = picked.join(', ');
    if (!answer) throw new Error('A Cline question needs an answer; dismiss it instead to leave it unanswered.');
    if (answer.length > MAX_FIELD_CHARS) throw new Error(`A Cline answer is at most ${MAX_FIELD_CHARS} characters.`);
    await this.respondToQuestion(pending, requestId, answer);
    this.settleQuestion(requestId, picked);
  }

  private async respondToQuestion(pending: PendingQuestion, requestId: string, result: string): Promise<void> {
    if (pending.answering) throw new ControlRefusedError('Cline question is already being answered.', 'request-not-pending');
    pending.answering = true;
    try {
      await this.options.client.command('capability.respond', {
        requestId,
        ok: true,
        payload: { result },
      }, this.info.id, 5_000);
    } catch (error) {
      pending.answering = false;
      throw error;
    }
  }

  /** Dismisses an `ask_question` card. Sent as an empty answer, which Cline itself turns into the
   *  tool error "The user did not answer. Do not assume an answer: ...". */
  async rejectQuestion(requestId: string): Promise<void> {
    this.assertWritable('question');
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw new ControlRefusedError('Cline question is no longer pending.', 'request-not-pending');
    await this.respondToQuestion(pending, requestId, '');
    this.settleQuestion(requestId);
  }

  private settleQuestion(requestId: string, answers?: string[]): void {
    if (!this.pendingQuestions.delete(requestId)) return;
    this.emit({ type: 'question-resolved', requestId, ...(answers ? { answers: [answers] } : {}) });
    if (!this.demoted && !this.closed && this.activeTurn
      && this.pendingPermissions.size === 0 && this.pendingQuestions.size === 0) {
      this.info.status = 'working';
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'working' } });
    }
  }

  /** Closes every open question. The Hub is told the question failed, so the tool returns an
   *  error rather than waiting on a card nobody can answer any more. */
  private cancelPendingQuestions(reason: string): void {
    for (const [requestId, pending] of [...this.pendingQuestions]) {
      if (pending.answering) continue;
      this.pendingQuestions.delete(requestId);
      if (this.options.client.alive) {
        void this.options.client.command('capability.respond', {
          requestId,
          ok: false,
          error: reason,
        }, this.info.id, 2_000).catch(() => undefined);
      }
      this.emit({ type: 'question-resolved', requestId });
    }
  }

  async listCommands() {
    return [{ name: 'stop', description: 'Stop the running Cline turn', kind: 'action' as const }];
  }

  async runCommand(name: string) {
    if (name !== 'stop' && name !== 'abort') throw new ControlRefusedError(`Cline Hub does not support /${name}.`, 'command-unsupported');
    this.assertWritable('cancel');
    if (this.stopping) throw new Error('Cline Hub Stop is already in progress.');
    this.stopping = true;
    const priorTurnChain = this.turnChain;
    this.turnGeneration += 1;
    try {
      const stoppedSnapshot = await this.abortAndVerify(this.options.client, 'Stopped from cosyncing.');
      if (!stoppedSnapshot) {
        this.demote('Cline could not prove that the native turn stopped.');
        await this.authorityRecovery;
        throw new Error('Cline Stop failed closed because the native turn did not become idle.');
      }
      // The session is idle with a stable transcript, so the aborted run is over. The measured Hub
      // never answers its `run.start`; stop waiting for that reply instead of failing closed on it.
      this.releaseRunStart?.abort(new Error('Cline Stop proved the native run aborted.'));
      if (!await this.settleTurnChain(priorTurnChain)) {
        this.demote('Cline Stop proved native idle but did not receive the terminal run reply.');
        await this.authorityRecovery;
        throw new Error('Cline Stop failed closed because the prior native request did not settle.');
      }
      const finalStatus = await this.readNativeStatus(this.options.client);
      const snapshot = sessionIsRunning(finalStatus)
        ? undefined
        : await this.readStableNativeMessages(this.options.client);
      if (!snapshot) {
        this.demote('Cline Stop could not prove the final durable transcript boundary.');
        await this.authorityRecovery;
        throw new Error('Cline Stop failed closed because its final transcript did not settle.');
      }
      this.reconcilePendingEchoes(snapshot.messages, snapshot.identity);
      if (this.demoted || this.closed) {
        throw new Error('Cline Stop lost its transcript ownership boundary.');
      }
      if (!this.unpublishedClaimsMatch(snapshot.messages)) {
        this.demote('Cline Stop found a rewrite or foreign user after its provisional prompt claim.');
        await this.authorityRecovery;
        throw new Error('Cline Stop refused an unproved final transcript boundary.');
      }
      this.reconcileClaims(snapshot.messages);
      this.recordOwnership(snapshot.messages, snapshot.identity);
      await this.captureOwnedTranscript();
      this.publishUnpublishedClaims();
      this.cancelPendingPermissions('Stopped from cosyncing.', 'reject');
      this.cancelPendingQuestions('Stopped from cosyncing.');
      this.pendingPrompts.length = 0;
      this.emit({ type: 'history-reset' });
      this.info.status = 'idle';
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'idle' } });
      return { notice: 'Stop requested.' };
    } finally {
      this.stopping = false;
    }
  }

  private async readNativeMessages(): Promise<{
    messages: ClineNativeMessage[];
    identity: HistorySourceIdentity;
  }> {
    return this.readNativeMessagesFrom(this.options.client);
  }

  private async readSettledCausalTurn(
    before: readonly ClineNativeMessage[],
    prompt: ClineUserEcho,
    finishReason: string,
  ): Promise<{
    messages: ClineNativeMessage[];
    identity: HistorySourceIdentity;
    user: ClineNativeMessage;
  }> {
    const deadline = Date.now() + (this.options.authoritySettleTimeoutMs ?? CLINE_AUTHORITY_SETTLE_MS);
    let sawExactUser = false;
    do {
      const after = await this.readNativeMessages();
      if (!isPrefix(before, after.messages)) {
        throw new Error('Cline Hub rewrote the transcript during the owned turn.');
      }
      const appended = after.messages.slice(before.length);
      const userRows = appendedUserRows(appended);
      if (userRows.length > 1 || (userRows.length === 1 && !sameEcho(nativeUserEcho(userRows[0]!), prompt))) {
        throw new Error('Cline Hub turn did not persist one exact causal user row.');
      }
      const user = userRows[0];
      if (user) {
        sawExactUser = true;
        const userIndex = appended.indexOf(user);
        const causallyComplete = finishReason !== 'completed'
          || appended.slice(userIndex + 1).some((message) => message.role === 'assistant');
        if (causallyComplete) return { ...after, user };
      }
      await delay(25);
    } while (Date.now() < deadline);
    if (!sawExactUser) throw new Error('Cline Hub turn did not persist one exact causal user row.');
    throw new Error('Cline Hub completed without one durable assistant response.');
  }

  /** Whether the turn Stop interrupted settles within the bound. Stop has already released the
   *  `run.start` wait, so only a turn still inside its own settle proof can take this long. */
  private settleTurnChain(chain: Promise<void>): Promise<boolean> {
    const timeoutMs = this.options.authoritySettleTimeoutMs ?? CLINE_AUTHORITY_SETTLE_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      void chain.then(() => {
        clearTimeout(timer);
        resolve(true);
      }, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async readNativeMessagesFrom(client: ClineHubClient): Promise<{
    messages: ClineNativeMessage[];
    identity: HistorySourceIdentity;
  }> {
    const reply = await client.command(
      'session.messages',
      { sessionId: this.info.id },
      this.info.id,
      10_000,
    );
    if (reply.sessionId !== undefined && reply.sessionId !== this.info.id) {
      throw new Error('Cline Hub returned messages for a different session.');
    }
    const messages = parseClineHubMessages(this.info.id, reply.messages);
    if (!messages) throw new Error('Cline Hub returned an invalid or oversized durable message set.');
    return {
      messages,
      identity: clineHubHistoryIdentity(
        this.options.profileRoot,
        this.info.id,
        clineHubEpoch(client.options.discovery),
        messages,
      ),
    };
  }

  private async readNativeStatus(client: ClineHubClient): Promise<string> {
    const reply = await client.command(
      'session.get',
      { includeSnapshot: false },
      this.info.id,
      5_000,
    );
    const session = record(reply.session);
    if (session?.sessionId !== undefined && session.sessionId !== this.info.id) {
      throw new Error('Cline Hub returned status for a different session.');
    }
    const status = field(session?.status, 128);
    if (!status || !['idle', 'pending', 'completed', 'failed', 'aborted', 'running'].includes(status)) {
      throw new Error('Cline Hub returned an unknown native session status.');
    }
    return status;
  }

  private async readStableNativeMessages(
    client: ClineHubClient,
  ): Promise<Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>> | undefined> {
    const first = await this.readNativeMessagesFrom(client);
    await Promise.resolve();
    const second = await this.readNativeMessagesFrom(client);
    return sameClineHubHistoryIdentity(first.identity, second.identity) ? second : undefined;
  }

  private recordOwnership(
    messages: readonly ClineNativeMessage[],
    identity: HistorySourceIdentity,
    terminalSummary?: ClineTerminalSummary,
  ): void {
    this.ownershipMessages = messages;
    this.ownershipBoundary = identity;
    // The Hub rewrote the file with this turn: which file holds it is learned again.
    this.ownedTranscriptFile = undefined;
    this.terminalSummaryRegistry.publish(
      clineTerminalSummaryHistoryIdentity(this.info.id, messages),
      terminalSummary,
    );
    this.options.onHistoryBoundary?.(identity, terminalSummary);
  }

  private async reconcileLateAssistantAppend(
    candidate: Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>>,
  ): Promise<Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>> | undefined> {
    if (!this.ownershipMessages || !this.ownershipBoundary
      || this.activeTurn || this.stopping || this.foreignRunSeen
      || this.pendingPrompts.length > 0 || this.pendingPermissions.size > 0
      || this.demoted || this.closed || this.closing || this.info.status !== 'idle'
      || !isAssistantOnlyAppend(this.ownershipMessages, candidate.messages)) return undefined;
    const generation = this.turnGeneration;
    const status = await this.readNativeStatus(this.options.client);
    const stable = status === 'idle'
      ? await this.readStableNativeMessages(this.options.client)
      : undefined;
    if (!stable || generation !== this.turnGeneration || this.activeTurn || this.stopping
      || this.foreignRunSeen || this.demoted || this.closed || this.closing
      || !isAssistantOnlyAppend(this.ownershipMessages, stable.messages)) return undefined;
    this.recordOwnership(stable.messages, stable.identity);
    await this.captureOwnedTranscript();
    return stable;
  }

  private async abortAndVerify(
    client: ClineHubClient,
    reason: string,
  ): Promise<Awaited<ReturnType<ClineHubDriveConnection['readNativeMessages']>> | undefined> {
    try {
      await client.command('run.abort', {
        sessionId: this.info.id,
        reason,
      }, this.info.id, 5_000);
      const deadline = Date.now() + (this.options.authoritySettleTimeoutMs ?? CLINE_AUTHORITY_SETTLE_MS);
      do {
        const status = await this.readNativeStatus(client);
        if (!sessionIsRunning(status)) {
          const stable = await this.readStableNativeMessages(client);
          if (stable) return stable;
        }
        await delay(25);
      } while (Date.now() < deadline);
    } catch {
      // The caller either retries through a fresh management client or stops
      // the proven-owned Hub. A native ok reply alone is not cancellation proof.
    }
    return undefined;
  }

  private async quiesceNativeAuthority(reason: string): Promise<boolean> {
    let management: ClineHubClient | undefined;
    try {
      const client = this.options.client.alive
        ? this.options.client
        : (management = await this.options.createManagementClient?.());
      if (!client) return false;
      const status = await this.readNativeStatus(client);
      const stable = sessionIsRunning(status)
        ? await this.abortAndVerify(client, reason)
        : await this.readStableNativeMessages(client);
      return stable !== undefined;
    } catch {
      return false;
    } finally {
      if (management) await management.close().catch(() => undefined);
    }
  }

  private async escalateUnsafeAuthority(reason: string): Promise<boolean> {
    if (!this.options.onUnsafeAuthority) {
      this.emit({ type: 'error', message: `Cline has no managed-Hub stop fence: ${reason}` });
      return false;
    }
    try {
      await this.options.onUnsafeAuthority(reason);
      return true;
    } catch (error) {
      this.emit({
        type: 'error',
        message: `Cline could not stop its unsafe managed Hub: ${error instanceof Error ? error.message : String(error)}`,
      });
      return false;
    }
  }

  private beginAuthorityRecovery(reason: string): void {
    if (this.authorityRecovery) return;
    this.authorityRecovery = (async () => {
      const settled = await this.quiesceNativeAuthority(reason);
      return settled || await this.escalateUnsafeAuthority(reason);
    })();
  }

  private acceptEvent(event: ClineHubEvent): void {
    const payload = event.payload ?? {};
    if (event.event === 'capability.requested') {
      if (event.sessionId === this.info.id) this.acceptCapabilityRequest(payload);
      return;
    }
    if (event.event === 'capability.resolved') {
      // Settled by another client, so the card closes. This connection's own answer settles it
      // when the Hub replies, which may come after this event.
      const requestId = field(payload.requestId, 512);
      if (event.sessionId === this.info.id && requestId && this.pendingQuestions.has(requestId)
        && payload.respondedByClientId !== this.options.client.clientId) {
        this.settleQuestion(requestId);
      }
      return;
    }
    if (event.sessionId !== this.info.id) return;
    if (event.event === 'run.enqueued' || event.event === 'run.started') {
      const origin = field(payload.clientId, 512);
      if (!origin || origin !== this.options.client.clientId) {
        this.foreignRunSeen = true;
        this.demote('A foreign Cline Hub client attempted to drive this session.');
      } else if (event.event === 'run.started' && this.activeTurn && !this.demoted) {
        this.ownRunStarted = true;
        this.terminalRunEvent = undefined;
        this.restateStartedPrompt();
      }
      return;
    }
    if (event.event === 'run.completed' || event.event === 'run.aborted' || event.event === 'run.failed') {
      if (!this.activeTurn || !this.ownRunStarted || this.foreignRunSeen || this.demoted
        || this.terminalRunEvent) return;
      this.terminalRunEvent = {
        finishReason: event.event === 'run.completed' ? 'completed'
          : event.event === 'run.aborted' ? 'aborted'
            : 'error',
        ...(terminalText(payload) ? { text: terminalText(payload) } : {}),
      };
      return;
    }
    if (event.event === 'approval.requested') {
      this.acceptApproval(payload);
      return;
    }
    if (event.event === 'approval.resolved') {
      const approvalId = field(payload.approvalId, 512);
      const pending = approvalId ? this.pendingPermissions.get(approvalId) : undefined;
      if (approvalId && pending) {
        this.pendingPermissions.delete(approvalId);
        this.retirePermissionId(approvalId);
        // Three-valued, because `approved` is: true, false, or absent. Folding
        // the missing case into `reject` rendered a malformed or unrecognised
        // native frame as a USER REJECTION the user never made. `62c1edbf`
        // introduced `'external'` for exactly this ("resolved somewhere else,
        // by something other than you") and changed only the pi bridge.
        // Display-only either way — the native side has already decided.
        const decision = payload.approved === true ? 'approve'
          : payload.approved === false ? 'reject'
          : 'external';
        this.emit({ type: 'permission-resolved', requestId: approvalId, decision });
        if (!this.demoted && !this.closed) {
          this.info.status = 'working';
          this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'working' } });
        }
      }
      return;
    }
    // Run, approval and capability events above are the session's whichever agent raised them: a
    // subagent's approval still needs an answer. Everything below is one agent's own output, and a
    // subagent's streams on its parent's session id. Taken as the lead's, its text joined the
    // lead's answer row, its iterations and tools moved the lead's row keys off the ones history
    // gives, and its usage replaced the lead's counts.
    const agent = eventAgent(payload);
    if (agent && isChildAgent(agent)) {
      this.acceptSubagentEvent(event.event, agent, payload);
      return;
    }
    if (event.event === 'assistant.delta') {
      const text = field(payload.text, 2 * 1024 * 1024);
      if (text) this.emit({ type: 'model-output', delta: text, key: this.liveDeltaKey('assistant', event.eventId) });
      return;
    }
    if (event.event === 'reasoning.delta') {
      const text = typeof payload.text === 'string' && payload.text.length <= 2 * 1024 * 1024
        ? payload.text : undefined;
      if (text !== undefined) this.emit({ type: 'thinking', delta: text, key: this.liveDeltaKey('reasoning', event.eventId) });
      return;
    }
    if (event.event === 'iteration.started') {
      // One model call. The tools it asks for start after its message has streamed, so a tool
      // started while its text is still streaming is one the model ran itself.
      if (this.liveTurn) this.liveTurn.toolInIteration = false;
      return;
    }
    if (event.event === 'tool.started') {
      const callId = field(payload.toolCallId, 512) ?? event.eventId ?? `cline-tool:${Date.now()}`;
      const toolName = field(payload.toolName, 512) ?? 'Cline tool';
      this.emit({ type: 'tool-call', callId, toolName, title: toolName, args: payload.input });
      if (toolName === 'spawn_agent') this.openSubagentCard(callId, payload.input, agent?.agentId, event.timestamp);
      // Answer text resumed after a tool call belongs in its own row, below the tool, not appended
      // to the text that preceded it.
      if (this.liveTurn) {
        this.liveTurn.segment += 1;
        // Only a new iteration clears it. A Hub that reports no iterations cannot tell a tool the
        // model ran mid-stream from one its message asked for, so text after either is unplaced.
        this.liveTurn.toolInIteration = true;
      }
      return;
    }
    if (event.event === 'tool.finished') {
      const callId = field(payload.toolCallId, 512) ?? event.eventId ?? `cline-tool:${Date.now()}`;
      const toolName = field(payload.toolName, 512) ?? 'Cline tool';
      this.emit({
        type: 'tool-result', callId, toolName, title: toolName,
        result: payload.output,
        isError: payload.error !== undefined,
      });
      if (toolName === 'spawn_agent') this.closeSubagentCard(callId, payload.error !== undefined, payload.output);
      return;
    }
    if (event.event === 'usage.updated') {
      const totals = record(payload.totals) ?? record(payload.usage);
      const input = nonNegative(totals?.inputTokens);
      const output = nonNegative(totals?.outputTokens);
      const cacheRead = nonNegative(totals?.cacheReadTokens);
      const cacheWrite = nonNegative(totals?.cacheWriteTokens);
      const cost = nonNegative(totals?.totalCost);
      if ([input, output, cacheRead, cacheWrite, cost].some((value) => value !== undefined)) {
        this.emit({
          type: 'token-count',
          ...(input === undefined ? {} : { input }),
          ...(output === undefined ? {} : { output }),
          ...(cacheRead === undefined ? {} : { cacheRead }),
          ...(cacheWrite === undefined ? {} : { cacheWrite }),
          ...(cost === undefined ? {} : { cost }),
        });
      }
    }
  }

  /** The Hub started this connection's turn: its prompt is no longer queued, and every tab says so
   *  now rather than when the settled transcript replaces the row. */
  private restateStartedPrompt(): void {
    const key = this.liveTurn?.anchor;
    const pending = key ? this.pendingPrompts.find((entry) => entry.key === key) : undefined;
    if (!pending || pending.row.queued !== true) return;
    pending.row = { ...pending.row, queued: false };
    this.emit(pending.row);
  }

  private readTerminalRunEvent(): ClineNativeTerminal | undefined {
    return this.terminalRunEvent;
  }

  /** The lead started a `spawn_agent` call: open its card now, under the key history gives it,
   *  rather than only when the settled transcript replays it. */
  private openSubagentCard(callId: string, input: unknown, leadAgentId: string | undefined, timestamp?: number): void {
    const card = clineSubagentStarted(callId, input, timestamp ?? Date.now());
    this.liveSubagents.set(callId, { card, ...(leadAgentId ? { leadAgentId } : {}), finished: false });
    if (this.liveSubagents.size > MAX_LIVE_SUBAGENTS) {
      const [oldest, entry] = this.liveSubagents.entries().next().value!;
      this.liveSubagents.delete(oldest);
      if (entry.agentId) this.subagentCalls.delete(entry.agentId);
    }
    this.emit({ ...card });
  }

  private closeSubagentCard(callId: string, isError: boolean, output: unknown): void {
    const entry = this.liveSubagents.get(callId);
    if (entry) {
      entry.finished = true;
      if (entry.agentId) this.subagentCalls.delete(entry.agentId);
    }
    this.emit(clineSubagentFinished(callId, isError, output));
  }

  /**
   * A child agent's own output goes to its card, never to the lead's rows: its usage becomes the
   * card's tokens, and its text stays in its own subagent session. A subagent is bound to the one
   * `spawn_agent` call of its parent still open without one; while two are open they cannot be told
   * apart, so neither card claims it. Teammates are not cards: Create disables agent teams.
   */
  private acceptSubagentEvent(name: string, agent: ClineEventAgent, payload: Record<string, unknown>): void {
    if (agent.kind !== 'subagent' || !agent.agentId) return;
    let callId = this.subagentCalls.get(agent.agentId);
    if (!callId) {
      const open = [...this.liveSubagents].filter(([, entry]) => !entry.finished && !entry.agentId
        && (!agent.parentAgentId || !entry.leadAgentId || entry.leadAgentId === agent.parentAgentId));
      if (open.length !== 1) return;
      callId = open[0]![0];
      open[0]![1].agentId = agent.agentId;
      this.subagentCalls.set(agent.agentId, callId);
    }
    const entry = this.liveSubagents.get(callId);
    if (!entry || entry.finished) return;
    if (name !== 'usage.updated') return;
    // A subagent's `totals` are its own; `usage` beside them is the lead's (measured).
    const totals = record(payload.totals);
    const input = nonNegative(totals?.inputTokens);
    const output = nonNegative(totals?.outputTokens);
    const cacheRead = nonNegative(totals?.cacheReadTokens);
    const cacheWrite = nonNegative(totals?.cacheWriteTokens);
    if ([input, output, cacheRead, cacheWrite].every((value) => value === undefined)) return;
    entry.card = {
      ...entry.card,
      tokens: {
        ...(input === undefined ? {} : { input }),
        ...(output === undefined ? {} : { output }),
        ...(cacheRead === undefined ? {} : { cacheRead }),
        ...(cacheWrite === undefined ? {} : { cacheWrite }),
      },
    };
    this.emit({ ...entry.card });
  }

  private acceptCapabilityRequest(payload: Record<string, unknown>): void {
    if (payload.targetClientId !== this.options.client.clientId) return;
    const requestId = field(payload.requestId, 512);
    const capabilityName = field(payload.capabilityName, 512);
    if (!requestId || !capabilityName) return;
    if (capabilityName === ASK_QUESTION_CAPABILITY) {
      this.acceptQuestion(requestId, record(payload.payload));
      return;
    }
    const allowed = capabilityName === 'hook.beforeRun'
      || capabilityName === 'hook.onEvent'
      || capabilityName === 'hook.afterRun';
    const stop = capabilityName === 'hook.beforeRun'
      && (this.closed || this.demoted || this.foreignRunSeen || !this.activeTurn);
    void this.options.client.command('capability.respond', {
      requestId,
      ok: allowed,
      ...(allowed ? {
        payload: stop
          ? { control: { stop: true, reason: 'Cline Hub Drive ownership is not active.' } }
          : {},
      } : { error: `Unsupported cosyncing capability ${capabilityName}.` }),
    }, this.info.id, 5_000).catch((error) => {
      if (!this.demoted && !this.closed) {
        this.demote(`Cline Hub capability response failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  /**
   * `ask_question`, through the executor Create contributes: the Hub asks the session's creating
   * client, by client id, and waits for its answer with no time limit while that client is
   * connected. Shown as the existing question card. A question this connection cannot show is
   * failed back to the Hub at once, so the tool returns an error instead of waiting.
   */
  private acceptQuestion(requestId: string, payload: Record<string, unknown> | undefined): void {
    if (this.pendingQuestions.has(requestId)) return;
    const asked = askQuestionArgs(payload);
    const refusal = this.closed || this.closing || this.demoted ? 'Cline Hub Drive is no longer active.'
      : !this.activeTurn ? 'This Cline session has no turn running in cosyncing.'
        : !asked ? 'cosyncing could not read the question.'
          : this.pendingQuestions.size >= MAX_PENDING_QUESTIONS ? 'Too many Cline questions are open.'
            : undefined;
    if (refusal || !asked) {
      void this.options.client.command('capability.respond', {
        requestId,
        ok: false,
        error: refusal ?? 'cosyncing could not read the question.',
      }, this.info.id, 5_000).catch(() => undefined);
      return;
    }
    const message: PendingQuestion['message'] = {
      type: 'question-request',
      requestId,
      questions: [{ question: asked.question, options: asked.options.map((label) => ({ label })) }],
    };
    this.pendingQuestions.set(requestId, { message });
    this.info.status = 'needs-input';
    this.emit(message);
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'needs-input' } });
  }

  private acceptApproval(payload: Record<string, unknown>): void {
    if (payload.targetClientId !== undefined && payload.targetClientId !== this.options.client.clientId) return;
    const approvalId = field(payload.approvalId, 512);
    if (!approvalId || this.pendingPermissions.has(approvalId) || this.retiredPermissionIds.has(approvalId)
      || this.closed || this.demoted || !this.activeTurn) return;
    const native = payload;
    const toolName = field(native.toolName ?? native.name, 512) ?? 'Cline tool';
    const detailValue = native.inputJson ?? native.input ?? native.detail ?? native.description;
    let detail: string | undefined;
    try {
      const encoded = typeof detailValue === 'string' ? detailValue : JSON.stringify(detailValue);
      detail = encoded && encoded.length <= MAX_FIELD_CHARS ? encoded : undefined;
    } catch { detail = undefined; }
    const message: PendingPermission['message'] = {
      type: 'permission-request',
      requestId: approvalId,
      title: field(native.title, 512) ?? `Allow ${toolName}?`,
      toolName,
      ...(detail ? { detail } : {}),
      options: ['approve', 'reject'],
    };
    this.pendingPermissions.set(approvalId, { message, approvalId });
    if (this.pendingPermissions.size > MAX_PENDING_PERMISSIONS) {
      this.demote('Cline exceeded the bounded native approval queue.');
      return;
    }
    this.info.status = 'needs-input';
    this.emit(message);
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { status: 'needs-input' } });
  }

  private reconcileClaims(messages: readonly ClineNativeMessage[]): void {
    const nativeById = new Map(messages.map((message) => [message.id, message]));
    for (const [id, correlation] of this.claimedUserCorrelations) {
      const native = nativeById.get(id);
      if (native?.role !== 'user'
        || clineNativeMessageDigest(native) !== correlation.nativeMessageDigest) {
        this.claimedUserCorrelations.delete(id);
      }
    }
  }

  private reconcilePendingEchoes(
    messages: readonly ClineNativeMessage[],
    identity: HistorySourceIdentity,
  ): ClinePromptCorrelation[] {
    const claimed: ClinePromptCorrelation[] = [];
    for (const pending of [...this.pendingPrompts]) {
      // A prompt still waiting behind an earlier turn has no native echo to reconcile yet.
      if (!pending.beforeMessages) continue;
      if (!isPrefix(pending.beforeMessages, messages)) {
        this.demote('The Cline Hub rewrote the transcript before the queued prompt was reconciled.');
        return claimed;
      }
      const appended = messages.slice(pending.beforeMessages.length);
      const userRows = appendedUserRows(appended);
      if (userRows.length === 0) continue;
      if (userRows.length !== 1 || !sameEcho(nativeUserEcho(userRows[0]!), pending.echo)) {
        this.demote('The Cline Hub persisted an ambiguous user echo for the queued prompt.');
        return claimed;
      }
      claimed.push(this.claimUserCorrelation(userRows[0]!, pending.key, pending.key, false, identity));
      this.removePendingPrompt(pending.key);
    }
    return claimed;
  }

  private claimUserCorrelation(
    user: ClineNativeMessage,
    key: string,
    clientKey: string | undefined,
    publish: boolean,
    claimedBoundary?: HistorySourceIdentity,
  ): ClinePromptCorrelation {
    const correlation: ClinePromptCorrelation = {
      nativeMessageId: user.id,
      nativeMessageDigest: clineNativeMessageDigest(user),
      key,
      ...(clientKey ? { clientKey } : {}),
    };
    this.setClaimedUserCorrelation(correlation);
    if (publish) this.publishPromptCorrelation(correlation);
    else if (claimedBoundary) {
      this.unpublishedUserCorrelations.set(user.id, {
        correlation,
        claimedBoundary: { ...claimedBoundary },
      });
    }
    return correlation;
  }

  private setClaimedUserCorrelation(correlation: ClinePromptCorrelation): void {
    this.claimedUserCorrelations.delete(correlation.nativeMessageId);
    this.claimedUserCorrelations.set(correlation.nativeMessageId, correlation);
    while (this.claimedUserCorrelations.size > CLINE_MAX_PROMPT_CORRELATIONS) {
      const oldest = this.claimedUserCorrelations.keys().next().value;
      if (oldest === undefined) break;
      this.claimedUserCorrelations.delete(oldest);
      this.unpublishedUserCorrelations.delete(oldest);
    }
  }

  private publishPromptCorrelation(correlation: ClinePromptCorrelation): void {
    this.unpublishedUserCorrelations.delete(correlation.nativeMessageId);
    this.options.onPromptCorrelation?.(correlation);
  }

  private publishUnpublishedClaims(): void {
    for (const entry of [...this.unpublishedUserCorrelations.values()]) {
      this.publishPromptCorrelation(entry.correlation);
    }
  }

  private unpublishedClaimsMatch(messages: readonly ClineNativeMessage[]): boolean {
    const epoch = clineHubEpoch(this.options.client.options.discovery);
    for (const { correlation, claimedBoundary } of this.unpublishedUserCorrelations.values()) {
      const appendPosition = claimedBoundary.appendPosition;
      if (appendPosition === undefined || !Number.isSafeInteger(appendPosition)
        || appendPosition < 0 || appendPosition > messages.length) return false;
      const prefix = messages.slice(0, appendPosition);
      const prefixIdentity = clineHubHistoryIdentity(
        this.options.profileRoot,
        this.info.id,
        epoch,
        prefix,
      );
      if (!sameClineHubHistoryIdentity(claimedBoundary, prefixIdentity)
        || messages.slice(appendPosition).some((message) => !isTurnInternalRow(message))) return false;
      const native = prefix.find((message) => message.id === correlation.nativeMessageId);
      if (native?.role !== 'user'
        || clineNativeMessageDigest(native) !== correlation.nativeMessageDigest) return false;
    }
    return true;
  }

  private restorePromptCorrelations(messages: readonly ClineNativeMessage[]): void {
    const nativeById = new Map(messages.map((message) => [message.id, message]));
    for (const correlation of this.options.promptCorrelations?.values() ?? []) {
      const native = nativeById.get(correlation.nativeMessageId);
      if (native?.role !== 'user'
        || clineNativeMessageDigest(native) !== correlation.nativeMessageDigest) continue;
      this.setClaimedUserCorrelation({ ...correlation });
    }
  }

  private nativeIdFromMappedKey(key: string): string | undefined {
    const prefix = `${clineMessageKey(this.info.id, '')}`;
    if (!key.startsWith(prefix)) return undefined;
    const tail = key.slice(prefix.length);
    const marker = ':block:';
    const end = tail.indexOf(marker);
    return end > 0 ? tail.slice(0, end) : undefined;
  }

  private removePendingPrompt(key: string): boolean {
    const index = this.pendingPrompts.findIndex((entry) => entry.key === key);
    if (index < 0) return false;
    this.pendingPrompts.splice(index, 1);
    return true;
  }

  private retirePermissionId(id: string): void {
    this.retiredPermissionIds.add(id);
    while (this.retiredPermissionIds.size > 256) {
      const oldest = this.retiredPermissionIds.values().next().value;
      if (!oldest) break;
      this.retiredPermissionIds.delete(oldest);
    }
  }

  /**
   * `decision` is what the CLIENT is told. A user pressing Stop did make a
   * choice, so `'reject'` is honest there; a turn ending or a demotion did not,
   * and reporting those as a rejection attributes to the user a refusal they
   * never made — the case `62c1edbf` introduced `'external'` for. The NATIVE
   * side is told `approved: false` either way, and that does not change.
   */
  private cancelPendingPermissions(
    reason: string,
    decision: PermissionDecision | 'external' = 'external',
  ): void {
    for (const [id, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(id);
      this.retirePermissionId(id);
      void this.options.client.command('approval.respond', {
        approvalId: pending.approvalId,
        approved: false,
        reason,
      }, this.info.id, 2_000).catch(() => undefined);
      this.emit({ type: 'permission-resolved', requestId: id, decision });
    }
  }

  async renameNativeTitle(
    title: string,
    verifyDurable: () => Promise<boolean>,
  ): Promise<boolean> {
    this.assertWritable('rename');
    if (this.activeTurn || this.stopping || this.pendingPrompts.length > 0
      || this.pendingPermissions.size > 0 || this.info.status !== 'idle') return false;
    this.nativeMutation = true;
    this.turnGeneration += 1;
    const generation = this.turnGeneration;
    let mutationAttempted = false;
    let mutationProved = false;
    try {
      await this.turnChain;
      if (generation !== this.turnGeneration || this.demoted || this.closed || this.closing) return false;
      let before = await this.readStableNativeMessages(this.options.client);
      if (!before || !this.ownershipBoundary
        || (!sameClineHubHistoryIdentity(this.ownershipBoundary, before.identity)
          && !(before = await this.reconcileLateAssistantAppend(before)))) {
        this.demote('The Cline Hub transcript changed before native rename.');
        return false;
      }
      if (generation !== this.turnGeneration || this.demoted || this.closed || this.closing) return false;
      const beforeStatus = await this.readNativeStatus(this.options.client);
      if (sessionIsRunning(beforeStatus)) {
        this.demote('The Cline Hub became active before native rename.');
        return false;
      }
      if (!this.options.renameNativeTitle) return false;
      mutationAttempted = true;
      try {
        if (!await this.options.renameNativeTitle(title)) return false;
      } catch (error) {
        const afterFailure = await this.readStableNativeMessages(this.options.client).catch(() => undefined);
        if (!afterFailure || !sameClineHubHistoryIdentity(before.identity, afterFailure.identity)) {
          this.demote('The Cline Hub transcript changed during a failed native rename.');
        }
        throw error;
      }
      if (generation !== this.turnGeneration || this.demoted || this.closed || this.closing) return false;
      const afterStatus = await this.readNativeStatus(this.options.client);
      if (sessionIsRunning(afterStatus)) {
        this.demote('The Cline Hub became active during native rename.');
        return false;
      }
      const durable = await verifyDurable();
      if (!durable || generation !== this.turnGeneration
        || this.demoted || this.closed || this.closing) return false;
      let after = await this.readStableNativeMessages(this.options.client);
      if (!after || (!sameClineHubHistoryIdentity(before.identity, after.identity)
        && !(after = await this.reconcileLateAssistantAppend(after)))) {
        this.demote('The Cline Hub transcript changed during native rename.');
        return false;
      }
      if (sameClineHubHistoryIdentity(before.identity, after.identity)) {
        this.recordOwnership(after.messages, after.identity);
        await this.captureOwnedTranscript();
      }
      mutationProved = generation === this.turnGeneration
        && !this.demoted && !this.closed && !this.closing;
      return mutationProved;
    } finally {
      if (mutationAttempted && !mutationProved && !this.demoted && !this.closed && !this.closing) {
        this.demote('Cline could not prove that native rename preserved writer ownership.');
      }
      this.nativeMutation = false;
    }
  }

  /** Remembers which file holds the transcript just proved, so a later replacement is noticed. */
  private async captureOwnedTranscript(): Promise<void> {
    const transcript = this.options.transcript;
    const owned = this.ownershipBoundary;
    if (!transcript || !owned || this.closed || this.closing || this.demoted) return;
    this.armTranscriptWatch();
    try {
      const snapshot = await readClineMessages(transcript);
      if (owned !== this.ownershipBoundary || this.ownedTranscriptFile !== undefined
        || snapshot.issues.length > 0 || !snapshot.fileId) return;
      // A file the Hub has not written this boundary to yet is learned at its next change.
      if (sameClineHubHistoryIdentity(owned, this.transcriptFileIdentity(snapshot.messages))) {
        this.ownedTranscriptFile = snapshot.fileId;
      }
    } catch {
      // Learned at the file's next change instead.
    }
  }

  private transcriptFileIdentity(messages: readonly ClineNativeMessage[]): HistorySourceIdentity {
    return clineHubHistoryIdentity(
      this.options.profileRoot,
      this.info.id,
      clineHubEpoch(this.options.client.options.discovery),
      messages,
    );
  }

  private armTranscriptWatch(): void {
    const transcript = this.options.transcript;
    if (!transcript || this.transcriptWatcher || this.closed || this.closing || this.demoted) return;
    const names = new Set([basename(transcript.messagesPath)]);
    try {
      const watcher = (this.options.watchFactory ?? watch)(
        dirname(transcript.messagesPath),
        { persistent: false },
        (eventType, filename) => {
          // Bun names a rename by the file renamed FROM, so any rename may have replaced ours.
          if (classifyDirectoryWatchEvent(eventType, filename, names) === 'unrelated') return;
          this.transcriptRetries = 0;
          this.scheduleTranscriptCheck(TRANSCRIPT_CHECK_DEBOUNCE_MS);
        },
      );
      watcher.on('error', () => {
        if (this.transcriptWatcher === watcher) this.disarmTranscriptWatch();
      });
      this.transcriptWatcher = watcher;
    } catch {
      // No session directory yet (nothing persisted): armed again at the next proved boundary.
    }
  }

  private disarmTranscriptWatch(): void {
    if (this.transcriptCheckTimer) clearTimeout(this.transcriptCheckTimer);
    this.transcriptCheckTimer = undefined;
    this.transcriptWatcher?.close();
    this.transcriptWatcher = undefined;
  }

  private scheduleTranscriptCheck(delayMs: number): void {
    if (this.transcriptCheckTimer || this.closed || this.closing || this.demoted) return;
    this.transcriptCheckTimer = setTimeout(() => {
      this.transcriptCheckTimer = undefined;
      void this.checkTranscriptFile();
    }, delayMs);
    this.transcriptCheckTimer.unref?.();
  }

  private async checkTranscriptFile(): Promise<void> {
    if (this.transcriptChecking) {
      this.transcriptCheckAgain = true;
      return;
    }
    this.transcriptChecking = true;
    try {
      do {
        this.transcriptCheckAgain = false;
        await this.inspectTranscriptFile();
      } while (this.transcriptCheckAgain && !this.closed && !this.demoted);
    } catch {
      // A failed read decides nothing: the next prompt still proves its boundary through the Hub.
    } finally {
      this.transcriptChecking = false;
    }
  }

  /** Between turns of this connection, nothing but a foreign writer changes the transcript. */
  private betweenOwnedTurns(): boolean {
    return this.initialized && !this.demoted && !this.closed && !this.closing
      && !this.activeTurn && !this.stopping && !this.nativeMutation;
  }

  /**
   * Notices a rewrite or replacement of the transcript file as it happens, rather than at the next
   * prompt, so every tab learns Drive ended before anyone writes. Drive reads through the Hub,
   * which never sees a file replaced under it; Observe and a later Resume read the file.
   */
  private async inspectTranscriptFile(): Promise<void> {
    const transcript = this.options.transcript;
    const owned = this.ownershipBoundary;
    const ownedMessages = this.ownershipMessages;
    if (!transcript || !owned || !ownedMessages || !this.betweenOwnedTurns()) return;
    const generation = this.turnGeneration;
    const unchanged = () => this.betweenOwnedTurns() && generation === this.turnGeneration
      && owned === this.ownershipBoundary;
    const snapshot = await readClineMessages(transcript);
    if (!unchanged()) return;
    if (snapshot.issues.length > 0 || !snapshot.fileId) {
      // Caught mid-write: read it again shortly.
      if (this.transcriptRetries < TRANSCRIPT_RETRY_ATTEMPTS) {
        this.transcriptRetries += 1;
        this.scheduleTranscriptCheck(TRANSCRIPT_RETRY_MS);
      }
      return;
    }
    if (sameClineHubHistoryIdentity(owned, this.transcriptFileIdentity(snapshot.messages))) {
      if (this.ownedTranscriptFile === undefined) this.ownedTranscriptFile = snapshot.fileId;
      else if (this.ownedTranscriptFile !== snapshot.fileId) {
        this.demote('The Cline transcript file was replaced outside this Drive.');
      }
      return;
    }
    // The Hub has not written the owned boundary out yet.
    if (snapshot.messages.length < ownedMessages.length && isPrefix(snapshot.messages, ownedMessages)) return;
    const current = await this.readNativeMessages();
    if (!unchanged()) return;
    if (sameClineHubHistoryIdentity(owned, current.identity)) {
      this.demote('The Cline transcript file was rewritten outside this Drive.');
      return;
    }
    if (!await this.reconcileLateAssistantAppend(current) && unchanged()) {
      this.demote('The Cline Hub transcript changed outside the owned prompt boundary.');
    }
  }

  private assertWritable(action: string): void {
    if (this.closed) throw new Error(`Cline Hub ${action} refused because the connection is closed.`);
    if (this.closing) throw new Error(`Cline Hub ${action} refused because the connection is closing.`);
    if (this.nativeMutation) throw new Error(`Cline Hub ${action} refused because a native metadata update is in progress.`);
    if (this.demoted) throw new Error(`Cline Hub ${action} refused because Drive is read-only.`);
  }

  private assertPromptAdmission(generation: number): void {
    this.assertWritable('prompt');
    if (this.stopping) throw new Error('Cline Hub prompt refused because Stop is in progress.');
    if (generation !== this.turnGeneration) {
      throw new Error('Cline Hub prompt refused because its ownership generation changed.');
    }
  }

  revokeOwnership(reason: string): void { this.demote(reason); }

  private demote(reason: string): void {
    if (this.demoted || this.closed) return;
    this.demoted = true;
    this.turnGeneration += 1;
    this.disarmTranscriptWatch();
    this.info.attachMode = 'observe';
    this.info.status = 'idle';
    this.info.control = {
      ...(this.info.control ?? {}),
      drive: { state: 'observing', supported: false, reason },
      terminalSync: this.info.control?.terminalSync ?? {
        supported: false,
        syncAvailable: false,
        active: false,
        reason: 'Cline Hub Drive was demoted.',
      },
    };
    this.cancelPendingPermissions(reason);
    this.cancelPendingQuestions(reason);
    this.pendingPrompts.length = 0;
    this.claimedUserCorrelations.clear();
    this.unpublishedUserCorrelations.clear();
    this.emit({ type: 'history-reset' });
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: {
      attachMode: 'observe', status: 'idle', control: this.info.control,
    } });
    this.emit({ type: 'error', message: reason });
    // Before initialize() proves and records a boundary, this socket has no
    // writer authority to recover. In particular, never abort a foreign run
    // merely because it raced a Resume attempt that was not yet admitted.
    if (this.initialized) this.beginAuthorityRecovery(reason);
    this.options.onDemote?.(this);
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.turnGeneration += 1;
    const priorTurnChain = this.turnChain;
    this.closePromise = this.finishClose(priorTurnChain);
    return this.closePromise;
  }

  private closePromise?: Promise<void>;

  private async finishClose(priorTurnChain: Promise<void>): Promise<void> {
    let unsafeAuthority: string | undefined;
    if (this.activeTurn && !this.demoted) {
      const stopped = await this.abortAndVerify(this.options.client, 'Cline Hub Drive connection closed.');
      if (!stopped && !await this.escalateUnsafeAuthority(
        'Cline Hub Drive closed before its native turn stopped.',
      )) {
        unsafeAuthority = 'Cline Hub Drive closed without proving that its native turn stopped.';
      }
    }
    if (await this.authorityRecovery === false) {
      unsafeAuthority = 'Cline Hub Drive authority recovery and the managed-Hub stop fence both failed.';
    }
    this.closed = true;
    this.disarmTranscriptWatch();
    this.cancelPendingPermissions('Cline Hub Drive connection closed.');
    this.cancelPendingQuestions('Cline Hub Drive connection closed.');
    this.pendingPrompts.length = 0;
    this.unsubscribeEvent();
    this.unsubscribeClose();
    await this.options.client.close();
    await priorTurnChain;
    this.handlers.clear();
    this.options.onClose?.(this);
    if (unsafeAuthority) throw new Error(unsafeAuthority);
  }
}
