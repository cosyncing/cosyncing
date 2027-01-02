/**
 * Codex adapter — integrationKind 'jsonrpc-stdio'; attach modes: RESUME + OBSERVE.
 *
 * Codex (codex-cli) persists every session as an append-only rollout JSONL under
 *   $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<iso>-<uuid>.jsonl (default: ~/.codex)
 * Each line is `{timestamp, type, payload}` with `type` ∈ session_meta | response_item | event_msg |
 * turn_context | compacted. Observe replays this file as history and live-follows appended lines — no
 * daemon, no spawned process, no model cost: the dependable surface that makes the app "never empty"
 * for Codex. Resume/live (drive a turn) need `codex app-server` over a broker-owned stdio process and
 * are a later increment — see docs/protocol/adapter-support.md
 *
 * Mapping is DOUBLE-FREE by design: the same content appears as both an `event_msg/*` (the UI event)
 * and a `response_item/*` (the model's turn item). We take TEXT/user from `event_msg`, reasoning from
 * `response_item/reasoning` (the one form every rollout writes, and the one carrying the item's
 * native id), tool calls/results from `response_item/{function_call,function_call_output}` (and, for
 * a call the model did not issue itself, from its `event_msg/item_completed`), and
 * correlate the rich `event_msg/{patch_apply_end,exec_command_end}` detail onto the matching
 * tool-result by `call_id` (enrichment, never a second bubble). Keys are the rollout LINE INDEX, so a history copy and a
 * live-tailed copy of the same line dedupe in the app (the observe attach-window race is harmless).
 *
 * Resume uses a broker-owned `codex app-server --stdio` JSONL process. The live app-server stream is
 * NOT the rollout shape: it emits v2 `item/*` notifications plus text deltas, while optional raw
 * response items are a second channel. The resume mapper ignores raw response items and maps v2
 * items directly to the existing canonical message union.
 */
import { SessionTitleCache, sessionPromptPreview, isSessionInstruction } from '@cosyncing/adapter-api';

import { createHash, randomBytes } from 'node:crypto';
import { CodexBackgroundCommands } from './background-commands.ts';
import { type CodexRuntimeSocketListener, inspectCodexRuntimeSocket, probeCodexRuntimeSocketListener } from './runtime-socket.ts';
import { codexWindowsTerminalPresence, type CodexWindowsPresenceEvidence } from './windows-presence.ts';
import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { readdir } from 'node:fs/promises';
import {
  existsSync,
  fstatSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  readSync,
  closeSync,
  watch,
  mkdirSync,
  writeFileSync,
  realpathSync,
  type FSWatcher,
  type Stats,
} from 'node:fs';
import { join, sep, basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createJsonlSplitter,
  PRODUCT_IDENTITY,
  summarizeDiff,
  splitUnifiedDiffFiles,
  fileChangesOperation,
  gitDiffPath,
  isRestoreDriveAttachReason,
  AgentOwnedSessionError,
  NativeSessionUnresumableError,
  OwnershipConflictError,
  SessionNotFoundError,
  containedStorePath,
  ControlRefusedError,
  openRegularFileSync,
  type AgentBackend,
  type AttachOptions,
  type FileChange,
  type FileOperation,
  type AgentCapabilities,
  type AgentMessage,
  type AgentMessageHandler,
  type AttachMode,
  type CommandResult,
  type CommandInput,
  type FileInput,
  type HistorySnapshotCapture,
  type HistorySnapshotPageRead,
  type HistorySnapshotPageReader,
  type HistorySnapshotRefusal,
  type HistorySnapshotSink,
  type HistorySourceIdentity,
  type ModeOption,
  type ManagedRuntimeStartReporter,
  type ModelOption,
  type PeerMessagePayload,
  type PermissionDecision,
  type PlanSemantic,
  type PromptInput,
  type SessionConnection,
  type SessionControlState,
  type SessionDiscoveryOptions,
  type SessionLaunchSurface,
  type SessionInfo,
  type SessionTerminalAction,
  type SessionTerminalPresence,
  type AgentSetupDiagnosis,
  type SetupDiagnosisContext,
  type SlashCommand,
  type ToolCommandState,
  type ToolDisplayClass,
  type ToolSemantic,
  type Unsubscribe,
  boundContextBody,
  boundToolSemantic,
  boundedStream,
  bunSpawnResolvedInvocation,
  clipTailBytes,
  commandSemantic,
  webSemantic,
  COMMAND_MAX_CHARS,
  COMMAND_STREAM_MAX_BYTES,
  PATH_MAX_CHARS,
  PEER_MESSAGE_BODY_MAX_UNITS,
  PEER_MESSAGE_EVENT,
  HostProcessProvider,
  resolveInvocation,
} from '@cosyncing/adapter-api';
import {
  codexCandidateBirthMatches,
  type CodexTuiUnattributedCandidate,
  type CodexTuiScan,
  type CodexMacConfiguredExecutable,
  codexAttachedTuisAsync,
  resolveCodexMacConfiguredExecutable,
} from './tui-presence.ts';
import { diagnoseCodexSetup } from './diagnostics.ts';
import {
  CodexSessionOutboxMemory,
  withCodexSessionOutbox,
  type CodexSessionOutboxCapability,
  type CodexSessionOutboxIssuer,
} from './session-outbox.ts';
import { readCodexDaemonProcess, codexDaemonReceiptFingerprint, createCodexNewThreadFolderScan, codexDaemonProcessState, gracefullyStopCodexDaemonProcess, forceStopCodexDaemonProcess } from './daemon-process.ts';
import { restartCodexDaemonVerified, type CodexRestartOptions, type CodexDaemonCommandResult } from './daemon-restart.ts';
export type { CodexRestartOptions } from './daemon-restart.ts';
import {
  type CodexConfigFiles,
  codexBaseHasCustomModelCatalog,
  codexModelCatalogSources,
  codexOfficialModelCacheIsFresh,
  codexThreadConfigOverride,
  codexDefaultProvider,
  resolveCodexModelProvider,
  resolveCodexProfile,
} from './provider-resolver.ts';
import {
  codexBaselineSourceIntact,
  codexSeedContextCouldDemote,
  codexTurnStartGeneration,
  decideCodexObserveRunState,
  decideCodexRunStateRepair,
  mergeCodexNativeRunEvidence,
  readCodexNativeRunEvidence,
} from './run-state-repair.ts';
import {
  asyncQuestionCard,
  asyncQuestionRequestId,
  asyncQuestionsFromAgentItem,
  CodexAsyncQuestionTracker,
  isAsyncQuestionToolCall,
  isAsyncQuestionRequestId,
} from './async-user-input.ts';

const configuredHome = process.env.CODEX_HOME?.trim();
const CODEX_HOME = configuredHome || join(homedir(), '.codex');
const controlSocket = (home: string) => join(home, 'app-server-control', 'app-server-control.sock');
const DEFAULT_APP_SERVER_CONTROL_SOCK = controlSocket(CODEX_HOME);

// The primary provider resolver and child processes read the current environment per call.
// Pin only secondary accounts, without mutating the broker's shared environment.
function providerOptions(home: string, files?: CodexConfigFiles) {
  return { ...(home === CODEX_HOME ? {} : { codexHome: home }), ...(files ? { files } : {}) };
}

function codexProcessEnv(home = CODEX_HOME) {
  return home === CODEX_HOME ? { ...process.env } : { ...process.env, CODEX_HOME: home };
}

// Only the default installation enumerates siblings. An explicit CODEX_HOME isolates the broker.
// Never execute shell aliases or admit a symlink to a different store as another account.
function additionalCodexHomes(): string[] {
  if (configuredHome) return [];
  const root = homedir();
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const homes: string[] = [];
  for (const name of names) {
    if (!/^\.codex[a-zA-Z0-9_-]+$/.test(name)) continue;
    const home = join(root, name);
    try {
      if (lstatSync(home).isDirectory() && lstatSync(join(home, 'sessions')).isDirectory()) homes.push(home);
    } catch { /* missing or unreadable account */ }
  }
  return homes;
}
const ROLLOUT_STATUS_CHUNK_BYTES = 128 * 1024;
const ROLLOUT_STATUS_MAX_RECORD_BYTES = 1024 * 1024;
const ROLLOUT_STATUS_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const ROLLOUT_STATUS_MAX_ELAPSED_MS = 250;
const ROLLOUT_AUTHORITY_SAMPLE_BYTES = 1024;
const ROLLOUT_AUTHORITY_CACHE_MAX = 8192;
const ROLLOUT_SURFACE_SCAN_BYTES = 1024 * 1024;
const LIVE_THREAD_CACHE_MS = 5000;
/**
 * How long a failed daemon read stands for the roster before the control socket is asked again.
 *
 * A success is reused for {@link LIVE_THREAD_CACHE_MS}, shorter than the roster's own cadence, and
 * a failure was not kept at all, so every sweep dialled a dead or silent socket again: a silent one
 * cost the RPC deadline twice (loaded ids and activity) per sweep. The memory speaks only for the
 * socket file it failed against, and any answer the daemon gives ends it.
 */
export const CODEX_DAEMON_READ_FAILURE_RETRY_MS = 30_000;
const CODEX_LOADED_ACTIVITY_MAX = 256;
const CODEX_NATIVE_ACTIVITY_FAILURE_GRACE_MS = 10_000;
const CODEX_SYNC_WATCH_MS = Math.max(250, Number(process.env.COSYNCING_CODEX_SYNC_WATCH_MS ?? 2500) || 2500);
const CODEX_SYNC_DROP_GRACE_POLLS = Math.max(1, Number(process.env.COSYNCING_CODEX_SYNC_DROP_GRACE_POLLS ?? 2) || 2);
const CODEX_DEFAULT_PERMISSION_MODE = 'ask-permission';
const CODEX_RECENT_COMPLETED_TURN_LIMIT = 32;
const CODEX_RESUME_START_TIMEOUT_MS = 30_000;
const CODEX_RESUME_PROCESS_STOP_TIMEOUT_MS = 2_000;
type CodexTurnRunState = { kind: 'hydrating' } | { kind: 'unknown' } | { kind: 'idle' } | { kind: 'active'; turnId: string };
/** What qualifying one rollout's run state needs to know about the thread (see
 *  {@link codexQualificationFromEvidence}). */
type CodexQualificationTarget = {
  threadId: string;
  parentThreadId?: string;
  agentOwned: boolean;
  cwd?: string;
  createdAtMs?: number;
  threadSource?: string;
};
/** A live owner the adapter may ask to re-derive its run state from exact native evidence (R0c.4). */
type CodexRepairableOwner = {
  readonly info: SessionInfo;
  requestRunStateRepair(): Promise<void>;
  /** The thread's files changed on disk: move to its new one when it was rewound. */
  followRollout(rollout: CodexThreadRollout): void | Promise<void>;
  reconcileDaemonTransport?(): Promise<void>;
  /** Present on an Observe owner: the thread whose possible owners the watcher checks for it when
   *  the daemon does not report that thread. */
  readonly qualificationTarget?: CodexQualificationTarget;
};
type BootstrapQueuedMessage = { method: string; params: any; rpcId?: number | string };
type CodexCompletedTurnEvidence = { params: any; emitted: boolean };
export type CodexLoadedThreadDecision = 'loaded' | 'absent' | 'unknown';
/** `daemon` says what the decision rests on: the daemon answered the loaded-thread RPC, or nothing
 *  listens at its control socket any more (a crash left the socket file behind). */
type CodexLoadedThreadProbe = { decision: CodexLoadedThreadDecision; daemon?: 'answered' | 'gone' };

/** Redacted, bounded attach diagnostics. No rollout paths, cwd, prompts, transcript
 *  bodies, credentials, or dynamic-tool schemas are admitted to this shape. */
export interface CodexAttachDiagnostic {
  event: 'daemon-loaded-probe' | 'transport-selected' | 'rpc-stage' | 'child-lifecycle';
  threadId: string;
  outcome?: string;
  transport?: CodexTransport;
  stage?: 'initialize' | 'thread/resume' | 'turn/start';
  pid?: number;
  pendingRpcCount?: number;
  nativeCode?: string;
  message?: string;
}

export type CodexAttachDiagnosticReporter = (diagnostic: CodexAttachDiagnostic) => void;

function emitCodexAttachDiagnostic(diagnostic: CodexAttachDiagnostic): void {
  if (!truthyEnv(process.env.COSYNCING_CODEX_ATTACH_DIAGNOSTICS)) return;
  try {
    console.error(`[codex-attach] ${JSON.stringify(diagnostic)}`);
  } catch {
    /* diagnostics never change attach behavior */
  }
}

/** Default mode for fresh app-created threads and cold loads with no recorded permission settings.
 *  Recorded rollout settings and already-loaded existing threads are never overridden;
 *  an explicit pick always wins.
 *  Overridable via COSYNCING_CODEX_DEFAULT_MODE (ask-permission | approve-for-me | full-access). */
const CODEX_DEFAULT_SESSION_MODE = ((): string => {
  const v = (process.env.COSYNCING_CODEX_DEFAULT_MODE ?? 'approve-for-me').trim();
  return v === 'ask-permission' || v === 'approve-for-me' || v === 'full-access' ? v : 'approve-for-me';
})();

const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const dec = (s: string): string => Buffer.from(s, 'base64url').toString('utf8');

/** A file name discovery accepts; {@link codexRolloutName} reads the ids out of it. */
const ROLLOUT_FILE_NAME = /^rollout-.*\.jsonl$/;

/**
 * The rollout a session id names, admitted only when it is one discovery would publish: a
 * `rollout-*.jsonl` that lies inside `$CODEX_HOME/sessions` with every symlink and `..` resolved.
 * A path that does not exist yet is admitted (a thread created but not yet written has no rollout
 * on Codex >= 0.151); a dangling symlink is not, and neither is a FIFO, socket, device or directory
 * under a rollout name. Returns the decoded path exactly as the id spells it, so a valid id behaves
 * as it always did.
 */
function codexRolloutPathOf(sessionId: string, root: string): string {
  const path = dec(sessionId);
  if (
    !ROLLOUT_FILE_NAME.test(basename(path))
    || !containedStorePath([root], path, { allowMissing: root === join(CODEX_HOME, 'sessions'), regularFile: true })
  ) {
    throw new SessionNotFoundError('This Codex session id does not name a rollout in the Codex session store.');
  }
  return path;
}

type CodexTitle = { title: string; titlePending?: boolean };
type CodexTitleIndex = Map<string, string> & { complete?: boolean };

class CodexHomeAdapter implements AgentBackend {
  get sessionsRoot(): string { return join(this.home, 'sessions'); }
  readonly id = 'codex';
  readonly displayName = 'Codex';
  readonly capabilities = codexCapabilities();
  readonly sharedMutableAttachModes = ['resume', 'live'] as const;
  readonly integration = {
    managedRuntime: { kind: 'process', failureJournal: true },
  } as const;
  private liveThreadCache: { at: number; ids: Set<string> } | undefined;
  private liveActivityCache: { at: number; activities: Map<string, CodexThreadActivityStatus> } | undefined;
  /** Creates between their `thread/start` request and their outcome. A create can hold a thread
   *  loaded on the shared daemon only until it releases it (a stored thread `thread/start` answered
   *  with, which the create refuses), so the daemon's loaded threads read across a create are not
   *  settled evidence: published, they would show that stored session as driven. */
  private createsInFlight = 0;
  /** Bumped as each create starts and ends, so a probe that spanned one is recognised. */
  private createEpoch = 0;
  /** What the daemon's control socket last proved about its listener. Taken only after the daemon
   *  failed to answer, never on a healthy read, and reused for one watch interval. `dead` speaks only
   *  for the socket file it was read against (`key`): a daemon that starts again binds a new one. */
  private daemonListener: { socket: string; key: string; at: number; verdict: CodexRuntimeSocketListener } | undefined;
  /** The listener probe in flight, shared by every failed read that asks while it runs. */
  private daemonListenerProbe: { socket: string; key: string; verdict: Promise<CodexRuntimeSocketListener> } | undefined;
  /** The stale-snapshot model refresh in flight, shared by every picker that opens while it runs. */
  private modelCatalogRefresh: Promise<ModelOption[]> | undefined;
  /** When the last stale-snapshot refresh started; the snapshot serves until the retry window passes. */
  private modelCatalogRefreshAt = 0;
  /** Bumped each time the daemon answers, so a probe that started before an answer records nothing. */
  private daemonAnswers = 0;
  /** The last loaded-thread or activity read the daemon did not answer, against which socket file. */
  private daemonReadFailure: { socket: string; key: string; at: number } | undefined;
  /** Connections this adapter handed out and that are still open, for the R0c.4 owner self-check.
   *  Bounded by the number of live owners; every connection removes itself on close. */
  private readonly openOwners = new Set<CodexRepairableOwner>();

  /** The delivery capability each thread was configured with by this broker process. */
  private outboxMemory?: CodexSessionOutboxMemory;
  private get outboxes(): CodexSessionOutboxMemory {
    return this.outboxMemory ??= new CodexSessionOutboxMemory(this.options.sessionOutbox);
  }

  private readonly automaticNames = new Map<string, string>();
  private readonly namingInFlight = new Map<string, Promise<CodexTitle>>();
  private readonly namingLocks = new Map<string, Promise<unknown>>();
  private readonly namingFailures = new Map<string, { failures: number; retryAt: number }>();
  private namingCompletion?: Promise<void>;

  private async serializeName<T>(nativeId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.namingLocks.get(nativeId) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(action);
    this.namingLocks.set(nativeId, work);
    try { return await work; } finally {
      if (this.namingLocks.get(nativeId) === work) this.namingLocks.delete(nativeId);
    }
  }


  private automaticName(info: { tool: string; id: string; nativeId?: string }): string | undefined {
    return this.options.resolveProvisionalName?.(info) ?? this.automaticNames.get(info.nativeId ?? info.id);
  }

  private recordName(info: { tool: string; id: string; nativeId?: string }, value: string | undefined, origin: 'automatic' | 'explicit'): void {
    // The broker persists this before name/set. Failure must prevent assigning an untracked name.
    this.options.recordNativeName?.(info, value, origin);
    if (value === undefined) this.automaticNames.delete(info.nativeId ?? info.id);
    else this.automaticNames.set(info.nativeId ?? info.id, value);
  }

  private async resolvedTitle(path: string, nativeId: string, names?: CodexTitleIndex, signal?: AbortSignal, meta?: any): Promise<CodexTitle> {
    const held = this.namingInFlight.get(nativeId);
    if (held) {
      try { return await held; } catch {
        signal?.throwIfAborted();
        return this.resolvedTitle(path, nativeId, names, signal, meta);
      }
    }
    const work = this.serializeName(nativeId, async () => this.resolveAutomaticTitle(path, nativeId, names ?? await readSessionIndexTitles(this.home, signal), signal, meta));
    this.namingInFlight.set(nativeId, work);
    try { return await work; } finally { this.namingInFlight.delete(nativeId); }
  }

  private async resolveAutomaticTitle(path: string, nativeId: string, names: CodexTitleIndex, signal?: AbortSignal, meta?: any): Promise<CodexTitle> {
    const info = { tool: this.id, id: enc(path), nativeId };
    const provisional = this.automaticName(info);
    if (provisional === undefined) return readCodexTitle(path, nativeId, names, signal, meta);
    const prompt = await codexTitleCache.readResult(path, signal);
    const firstPrompt = prompt.facts.firstPrompt;
    // Discovery may have captured its index before waiting for a requested
    // rename's lock. Re-read an apparent replacement inside that lock before
    // allowing it to settle the newly written provisional provenance.
    if (names.complete !== false && names.has(nativeId) && names.get(nativeId) !== provisional) {
      names = await readSessionIndexTitles(this.home, signal);
    }
    const display: CodexTitle = { title: firstPrompt ?? '', titlePending: !prompt.complete || names.complete === false || undefined };
    const indexed = names.get(nativeId);
    if (names.complete !== false && indexed !== undefined && indexed !== provisional) {
      this.recordName(info, undefined, 'explicit');
      return { title: indexed || firstPrompt || '', titlePending: !indexed && !prompt.complete || undefined };
    }
    if (!firstPrompt || names.complete === false) return display;
    const now = this.options.namingNow?.() ?? Date.now();
    if (this.namingCompletion || now < (this.namingFailures.get(nativeId)?.retryAt ?? 0)) return display;
    // Metadata reads never start a private native process or wait on a naming RPC.
    const job = this.serializeName(nativeId, async () => {
      if (this.automaticName(info) !== provisional) return;
      const fail = (): void => {
        const failures = (this.namingFailures.get(nativeId)?.failures ?? 0) + 1;
        this.namingFailures.delete(nativeId);
        this.namingFailures.set(nativeId, { failures, retryAt: (this.options.namingNow?.() ?? Date.now())
          + Math.min(15 * 60_000, 60_000 * 2 ** Math.min(failures - 1, 4)) });
        if (this.namingFailures.size > 2048) this.namingFailures.delete(this.namingFailures.keys().next().value!);
      };
      const socket = codexAppServerSock(this.home);
      if (!socket || inspectCodexRuntimeSocket(socket).state !== 'socket') { fail(); return; }
      try {
        await withCodexDaemonRpc(socket, async (rpc) => {
          const response = await rpc<any>('thread/read', { threadId: nativeId }, 2000);
          const current = response?.thread?.name;
          if (response?.thread?.id !== nativeId || typeof current !== 'string') {
            throw new Error('Codex did not identify the current native thread name.');
          }
          if (current === provisional) await rpc('thread/name/set', { threadId: nativeId, name: firstPrompt }, 2000);
          this.recordName(info, undefined, current === provisional ? 'automatic' : 'explicit');
          this.namingFailures.delete(nativeId);
        });
      } catch { fail(); }
    });
    this.namingCompletion = job;
    void job.finally(() => { if (this.namingCompletion === job) this.namingCompletion = undefined; }).catch(() => {});
    return display;
  }

  private async resumeTitle(path: string, nativeId: string, nativeName: unknown): Promise<CodexTitle> {
    const identity = { tool: this.id, id: enc(path), nativeId };
    const provisional = this.automaticName(identity);
    // Null is an unidentified/absent name, not evidence of an explicit replacement.
    if (typeof nativeName !== 'string') return this.resolvedTitle(path, nativeId);
    if (provisional !== undefined && nativeName !== provisional) this.recordName(identity, undefined, 'explicit');
    if (nativeName && nativeName !== provisional) return { title: nativeName };
    const prompt = await codexTitleCache.readResult(path);
    return { title: prompt.facts.firstPrompt ?? '', titlePending: !prompt.complete || undefined };
  }

  constructor(protected readonly options: {
    /** Issues the per-thread delivery directory a thread this broker configures is started with. */
    sessionOutbox?: CodexSessionOutboxIssuer;
    namingNow?: () => number;
    resolveProvisionalName?: (info: { tool: string; id: string; nativeId?: string }) => string | undefined;
    recordNativeName?: (info: { tool: string; id: string; nativeId?: string }, value: string | undefined, origin: 'automatic' | 'explicit') => void;
    queryLoadedThreadIds?: () => Promise<Set<string>>;
    queryLoadedThreadActivities?: () => Promise<CodexLoadedThreadActivity[]>;
    /** `sockPath` is undefined when no daemon control socket exists; terminals are scanned regardless. */
    scanCodexTuiPresence?: (sockPath: string | undefined, fresh?: boolean) => Promise<CodexTuiScan>;
    /** Test seam: the Windows process snapshot and command-line reads a restore consults there. */
    windowsTerminalEvidence?: CodexWindowsPresenceEvidence;
    reportManagedStart?: ManagedRuntimeStartReporter;
    reportDaemonOwnership?: CodexDaemonOwnershipReporter;
    reportAttachDiagnostic?: CodexAttachDiagnosticReporter;
    resolveStoredCurrentModel?: (info: {
      tool: string;
      id: string;
      nativeId?: string;
    }) => SessionInfo['currentModel'] | undefined;
    resumeStartupTimeoutMs?: number;
    resumeProcessStopTimeoutMs?: number;
    /** Test seams, never set by the broker runtime: how long the loaded-thread probe waits on a daemon
     *  that does not answer (default 1.5 s), and how long `/goal pause` waits for a turn to appear
     *  when the session is idle (default 3 s). */
    daemonProbeTimeoutMs?: number;
    goalPauseTurnWaitMs?: number;
    /** Test seam, never set by the broker runtime: the clock an Observe history read measures its
     *  wait for a trailing answer's paired record on (default `Date.now`). */
    historySettleClock?: () => number;
    /** Test seam measuring source bytes scanned before Observe can open. */
    onObserveBaselineScan?: (bytes: number) => void;
    /** Test seam, never set by the broker runtime: the clock a failed daemon read's memory ages on
     *  (default `Date.now`). */
    daemonReadClock?: () => number;
  } = {}, private readonly home = CODEX_HOME) {}

  private reportAttachDiagnostic(diagnostic: CodexAttachDiagnostic): void {
    try {
      (this.options.reportAttachDiagnostic ?? emitCodexAttachDiagnostic)(diagnostic);
    } catch {
      /* diagnostics never change attach behavior */
    }
  }

  async isAvailable(): Promise<boolean> {
    return existsSync(this.sessionsRoot) || resolveBin('codex') !== null;
  }

  async diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> {
    return diagnoseCodexSetup(context);
  }

  canCreateSession(): boolean {
    return resolveBin('codex') !== null;
  }

  /** The same PATH/override resolve every Codex spawn uses; never a launch. A `live` join of a
   *  daemon-synced thread is not gated by it (the terminal is that writer). */
  isInstalled(): boolean {
    return resolveBin('codex') !== null;
  }

  async listModels(): Promise<ModelOption[]> {
    // Codex persists the authenticated default catalog and profile catalogs on disk. When those
    // snapshots cover the default picker, reading them avoids starting a whole app-server once to
    // render the sheet and again to revalidate Create. Homes without a complete snapshot retain the
    // native model/list fallback below.
    const configured = codexConfiguredModelOptions(undefined, 'openai');
    const customBaseCatalog = codexBaseHasCustomModelCatalog();
    const hasDefaultSnapshot = customBaseCatalog
      || codexModelCatalogSources().some((source) => !source.profile);
    if (!hasDefaultSnapshot || !configured.length) return this.nativeModelOptions();

    // The official snapshot is only as new as the last Codex process that refreshed it. A stale one
    // is refreshed through model/list, which makes Codex fetch and rewrite it, so Create's
    // revalidation reads the new file instead of starting a second app-server. A custom base catalog
    // replaces that fetch entirely (Codex never refreshes the cache there), so asking would cost a
    // spawn on every open for nothing. A refresh that fails or overruns serves the snapshot, and the
    // snapshot also serves for a while after any attempt, so an offline host pays once, not per open.
    if (
      customBaseCatalog
      || codexOfficialModelCacheIsFresh({ installedVersion: codexInstalledVersion() })
      || Date.now() - this.modelCatalogRefreshAt < CODEX_MODEL_REFRESH_RETRY_MS
    ) {
      return configured;
    }
    if (!this.modelCatalogRefresh) {
      this.modelCatalogRefreshAt = Date.now();
      this.modelCatalogRefresh = this.nativeModelOptions(CODEX_STALE_MODEL_REFRESH_DEADLINE_MS)
        .finally(() => { this.modelCatalogRefresh = undefined; });
    }
    try {
      const refreshed = await this.modelCatalogRefresh;
      return refreshed.length ? refreshed : configured;
    } catch {
      return configured;
    }
  }

  private nativeModelOptions(deadlineMs?: number): Promise<ModelOption[]> {
    const cwd = homedir();
    return withCodexAppServerRpc(cwd, async (rpc) => {
      const [config, response] = await Promise.all([
        rpc('config/read', { cwd, includeLayers: false }, 5000).catch(
          () => ({}),
        ),
        rpc(
          'model/list',
          { limit: CODEX_MAX_MODEL_OPTIONS, includeHidden: false },
          10000,
        ),
      ]);
      const provider = String(config?.config?.model_provider ?? 'openai');
      return codexConfiguredModelOptions(response, provider);
    }, { deadlineMs });
  }

  async createSession(opts: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
  } = {}): Promise<SessionInfo> {
    const cwd = opts.directory?.trim() || homedir();
    if (!existsSync(cwd)) throw new Error(`Codex createSession directory does not exist: ${cwd}`);
    this.createsInFlight += 1;
    this.createEpoch += 1;
    let started: any;
    // Issued before the thread exists: its `config` is fixed at thread/start for as long as it stays loaded.
    const outbox = this.outboxes.issueForCreate(cwd);
    try {
      started = await createCodexThread(cwd, opts.title, opts.model, this.capabilities.supportsLiveAttach, (path, nativeId, value) => {
        this.recordName({ tool: this.id, id: enc(path), nativeId }, value, opts.title?.trim() ? 'explicit' : 'automatic');
      }, outbox);
    } catch (error) {
      outbox?.dispose();
      throw error;
    } finally {
      this.createsInFlight -= 1;
      this.createEpoch += 1;
    }
    const createdThreadId = String(started?.thread?.id ?? '');
    if (outbox && createdThreadId) this.outboxes.remember(createdThreadId, outbox);
    else outbox?.dispose();
    const thread = started?.thread ?? {};
    const path = typeof thread.path === 'string' && thread.path ? thread.path : undefined;
    if (!path) throw new Error('Codex thread/start did not return a durable rollout path.');
    const threadId = String(thread.id ?? '');
    const actualCwd = String(started?.cwd ?? thread.cwd ?? cwd);
    const currentProvider = String(
      started?.modelProvider ?? opts.model?.providerID ?? 'openai',
    );
    const currentModel = started?.model
      ? String(started.model)
      : opts.model?.modelID;
    const currentProfile =
      opts.model?.variant ??
      resolveCodexProfile(currentProvider, currentModel)?.name;
    const terminalSyncHint = unavailableCodexSyncHint(this.syncHint(
      threadId,
      actualCwd,
      currentModel,
      false,
      currentProvider,
      currentProfile,
    ), started.cosyncingSyncUnavailableReason);
    // A newly created thread has no terminal yet, even when daemon-hosted.
    const terminalPresence = 'absent' as const;
    const explicit = !started.cosyncingNameWriteFailed && opts.title?.trim();
    const native = String(thread.name ?? '');
    const naming: CodexTitle = explicit ? { title: explicit } : started.cosyncingProvisionalName
      ? { title: '' } : native ? { title: native } : await this.resolvedTitle(path, threadId);
    return {
      id: enc(path),
      tool: this.id,
      ...naming,
      cwd: actualCwd,
      nativeId: threadId || undefined,
      launchSurface: 'app',
      status: 'idle',
      attachMode: 'observe',
      model: started?.model
        ? String(started.model)
        : opts.model?.modelID,
      currentMode: codexModeFromSettings(started?.approvalPolicy, started?.approvalsReviewer, started?.sandbox),
      currentServiceTier: firstMetadataString([started], ['serviceTier']) ?? opts.model?.serviceTier,
      currentModel: started?.model || opts.model
        ? {
            providerID: String(
              started?.modelProvider ?? opts.model?.providerID ?? 'openai',
            ),
            modelID: String(started?.model ?? opts.model?.modelID),
            ...(currentProfile ? { variant: currentProfile } : {}),
            // createCodexThread applies an explicit effort through the
            // schema-supported thread/settings/update RPC and rejects if that
            // update fails. Its successful selection therefore supersedes a
            // stale/default effort echoed by thread/start.
            reasoningEffort: opts.model?.reasoningEffort
              ?? (started?.reasoningEffort
                ? String(started.reasoningEffort)
                : undefined),
          }
        : undefined,
      createdAt: timestampToMs(thread.createdAt),
      updatedAt: timestampToMs(thread.updatedAt),
      terminalSyncHint,
      control: codexControlState({
        canResume: true,
        driveState: 'observing',
        terminalSyncActive: false,
        terminalSyncHint,
        terminalSyncPresence: terminalPresence,
        terminalSyncAction: 'join',
        syncEnabled: this.capabilities.supportsLiveAttach,
        syncUnavailableReason: started.cosyncingSyncUnavailableReason,
      }),
    };
  }

  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    if (!existsSync(this.sessionsRoot)) return [];
    const titles = await readSessionIndexTitles(this.home, options?.signal); // id → thread_name (best-effort)
    const canResume = resolveBin('codex') !== null;
    if (this.home === CODEX_HOME) ensureCodexDaemon(
      canResume ? resolveBin('codex') : null,
      this.options.reportManagedStart,
      this.options.reportDaemonOwnership,
    ); // sync-on-by-default needs the shared daemon up
    const [liveThreadIds, liveActivities, presenceScan] = await Promise.all([
      this.liveLoadedThreadIds(),
      this.liveLoadedThreadActivities(),
      // Through the seam, not the raw scanner: discovery-derived presence must classify with the
      // same evidence attach and repair classify with, injected harness included — round 4 made
      // presence a retirement gate, so a bypassed seam here turns hermetic suites host-dependent.
      this.presenceScan(),
    ]);
    const out: SessionInfo[] = [];
    const configFiles: CodexConfigFiles = new Map();
    let scannedFiles = 0;
    const files = findRollouts(this.sessionsRoot);
    void this.followRewinds(files);
    for (const rollout of codexThreadRollouts(this.sessionsRoot, files)) {
      const full = rollout.path;
      // Cold authority recovery yields every 128 KiB. This outer yield still bounds the metadata/
      // surface work across many small rollouts that resolve without entering a long authority scan.
      if (++scannedFiles % 25 === 0) await new Promise((r) => setTimeout(r, 0));
      const st = statSafe(full);
      // Only a regular file is a rollout: a FIFO named like one would block every read of it, and a
      // socket, device or directory under the name holds no session either. Every rollout read opens
      // through `openRegularFileSync`, which refuses them without blocking.
      if (!st?.isFile()) continue;
      // Incremental discovery must apply its cutoff before decoding an old rollout. A daemon-loaded
      // thread is the one bounded exception: it is live native authority and still needs projection.
      const pathId = rolloutUuid(full);
      if (
        options?.updatedAfter !== undefined &&
        st.mtimeMs < options.updatedAfter &&
        !liveThreadIds.has(pathId)
      ) {
        continue;
      }
      // Only a rollout inside the store is a session: a symlink (or a symlinked directory) named
      // like one that resolves elsewhere is never decoded or listed, because attach refuses it.
      if (!containedStorePath([this.sessionsRoot], full)) continue;
      const facts = await rolloutFacts(this.home, full, st, configFiles); // meta (line 1: cwd + id) + surface + exact status, stat-cached
      const meta = facts.meta;
      const id = meta?.id ? String(meta.id) : pathId;
      options?.onWork?.({ kind: 'decode-file', source: full });
      // Tag-not-drop (issues-part3 subagent display): subagent/exec/vscode rollouts stay in the
      // roster payload with an `origin` tag; the app hides auto origins by default (Settings toggles).
      const originTag = codexSessionOrigin(meta);
      const cwd = meta?.cwd ? String(meta.cwd) : undefined;
      const surface = codexThreadSurface(rollout, facts.surface, this.home, configFiles);
      const launchSurface = facts.launchSurface;
      const terminalPresence = classifyCodexTerminalPresence(presenceScan, id, cwd, codexThreadCreatedAtMs(rollout, meta), meta?.thread_source);
      const name = await this.resolvedTitle(rollout.idPath, id, titles, options?.signal, rollout.idPath === full ? meta : undefined);
      const liveLoaded = liveThreadIds.has(id);
      const agentOwned = codexAgentOwned(originTag.origin);
      const parentThreadId = originTag.parentThreadId;
      const status = qualifyCodexRolloutStatus(facts.rawStatus, {
        liveLoaded,
        nativeActivity: liveActivities.get(id),
        terminalPresence,
        agentOwned,
        parentLiveLoaded: parentThreadId ? liveThreadIds.has(parentThreadId) : false,
        parentNativeActivity: parentThreadId ? liveActivities.get(parentThreadId) : undefined,
        parentTerminalPresence: parentThreadId
          ? classifyCodexTerminalPresence(presenceScan, parentThreadId)
          : undefined,
      });
      const attachMode = agentOwned ? 'observe' : codexAttachMode(canResume, status, liveLoaded);
      const terminalSyncHint = this.syncHint(
        id,
        cwd,
        surface.model,
        agentOwned,
        surface.currentModel?.providerID ?? firstMetadataString([meta], ['modelProvider', 'model_provider', 'provider']),
        surface.currentModel?.variant,
        configFiles,
      );
      out.push({
        id: enc(rollout.idPath), // base64url of the thread's first rollout path, so a rewind keeps the id
        tool: this.id,
        ...name,
        cwd,
        ...originTag,
        nativeId: id,
        launchSurface,
        model: surface.model,
        currentModel: surface.currentModel,
        currentMode: surface.currentMode,
        currentServiceTier: surface.currentServiceTier,
        // Observe cannot infer needs-input from a file alone, but rollout task markers do expose
        // active-vs-idle for terminal-owned sessions.
        status,
        attachMode,
        updatedAt: st.mtimeMs,
        terminalSyncHint,
        control: codexControlState({
          canResume,
          // A daemon-loaded thread WITHOUT a shared terminal is app-driven through the live daemon
          // conn (the composer is the mutable path); with a shared terminal attached it is terminal-
          // owned and sync is the input path. Keying this on loaded alone left the composer gated shut
          // the moment the badge dropped (canPromptSession allows driving OR active-sync, not "live").
          driveState: liveLoaded ? (terminalPresence === 'shared' ? 'unavailable' : 'driving') : 'observing',
          agentOwned,
          terminalSyncActive: liveLoaded && terminalPresence === 'shared',
          terminalSyncPresence: terminalPresence,
          terminalSyncAction: 'join',
          terminalSyncHint,
          syncEnabled: this.capabilities.supportsLiveAttach,
        }),
      });
    }
    return this.preserveOpenOwners(out, liveThreadIds);
  }

  watchSessionInfo(onChange: (info: SessionInfo, observationStartedAt?: number) => void): Unsubscribe {
    if (!this.capabilities.supportsLiveAttach) return () => {};
    let stopped = false;
    let initialized = false;
    let pollInFlight = false;
    let confirmedLive = new Set<string>();
    const missingPolls = new Map<string, number>();
    let lastPresenceKey = '';
    let lastActivityKey = '';
    let lastDaemonGone = false;
    let lastInfoKeys = new Map<string, string>();
    const readScan = (): Promise<CodexTuiScan> => this.presenceScan();
    // Fingerprint of the TUI presence scan. A terminal join/exit usually changes NOTHING in the
    // loaded list (it is a one-way latch), so presence flips are only visible here. startedAt is
    // included because downgrade safety depends on not losing a live shared candidate.
    const presenceKey = (scan: CodexTuiScan): string => codexPresenceFingerprint(scan);
    const poll = async () => {
      if (pollInFlight || stopped || !existsSync(this.sessionsRoot)) return;
      pollInFlight = true;
      const observationStartedAt = performance.now();
      try {
        let observedLive: Set<string>;
        let activities: Map<string, CodexThreadActivityStatus>;
        // Both probes are async. In particular, the presence path uses the coalesced async
        // socket diagnostic and never runs the synchronous `ss` probe from the watch timer.
        const [loaded, active, scanned] = await Promise.allSettled([
          this.refreshLiveLoadedThreadIds(),
          this.refreshLiveLoadedThreadActivities(),
          readScan(),
        ]);
        if (scanned.status === 'rejected') return;
        const scan = scanned.value;
        if (loaded.status === 'fulfilled' && active.status === 'fulfilled') {
          observedLive = loaded.value;
          activities = active.value;
        } else {
          // Probe failure is unknown, never an authoritative empty loaded list. Treating a socket/RPC
          // error as empty would synthesize a sync-degraded transition and downgrade live terminals.
          // The one exception is proof that nothing listens at the daemon socket: a crashed daemon
          // holds no thread, and keeping its last set would leave those rows driven indefinitely.
          const failures = [loaded, active].flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
          if (!await this.daemonGoneAfter(failures)) return;
          observedLive = new Set();
          activities = new Map();
        }
        if (stopped) return;
        const daemonGone = this.daemonProvenGone();
        // Exact native evidence for every open owner, on the interval that already exists.
        this.checkOpenOwnerRunStates(activities, observedLive, scan);
        await this.followRewinds();
        if (stopped) return;
        if (!initialized) {
          confirmedLive = observedLive;
          lastPresenceKey = presenceKey(scan);
          lastActivityKey = codexActivityFingerprint(activities);
          lastDaemonGone = daemonGone;
          const firstInfos = await this.sessionInfosForLiveIds(confirmedLive, scan, activities);
          if (stopped) return;
          lastInfoKeys = sessionInfoKeys(firstInfos);
          initialized = true;
          // R0c.4: publish the first derived state instead of only recording it. The watcher used to
          // seed its fingerprints silently, so after a broker restart an UNOWNED row kept whatever
          // the last discovery pass journaled until some later input edge happened to fire — the
          // watcher could observe the correct state and never say so. Publication is idempotent: the
          // revision journal records nothing for a row that already matches.
          //
          // Scoped to the daemon-loaded set, which is exactly what this poll's live probes ATTEST
          // to. The rest of the disk roster is discovery's to publish and is derived identically
          // there, so republishing it here would only duplicate a startup burst.
          for (const info of firstInfos) {
            if (confirmedLive.has(sessionInfoThreadId(info))) onChange(info, observationStartedAt);
          }
          return;
        }

        const changedLoadedIds = new Set<string>();
        const pk = presenceKey(scan);
        const presenceRefresh = codexPresenceRequiresFullWatchReemit(lastPresenceKey, pk);
        if (presenceRefresh) lastPresenceKey = pk;
        const ak = codexActivityFingerprint(activities);
        const activityRefresh = ak !== lastActivityKey;
        if (activityRefresh) lastActivityKey = ak;
        // The daemon dying (or a new one starting) changes every row's join offer even when no thread
        // was loaded, so it re-derives the roster like a presence change does.
        const daemonRefresh = daemonGone !== lastDaemonGone;
        lastDaemonGone = daemonGone;
        for (const id of confirmedLive) {
          if (observedLive.has(id)) {
            missingPolls.delete(id);
            continue;
          }
          const misses = (missingPolls.get(id) ?? 0) + 1;
          if (misses >= CODEX_SYNC_DROP_GRACE_POLLS) {
            missingPolls.delete(id);
            confirmedLive.delete(id);
            changedLoadedIds.add(id);
          } else {
            missingPolls.set(id, misses);
          }
        }
        for (const id of observedLive) {
          missingPolls.delete(id);
          if (!confirmedLive.has(id)) {
            confirmedLive.add(id);
            changedLoadedIds.add(id);
          }
        }

        if (!presenceRefresh && !activityRefresh && !daemonRefresh && changedLoadedIds.size === 0) return;
        const nextInfos = await this.sessionInfosForLiveIds(confirmedLive, scan, activities);
        if (stopped) return;
        const nextInfoKeys = sessionInfoKeys(nextInfos);
        // Suppression is decided per session against what was actually PUBLISHED, never against the
        // input fingerprints above — those only decide when it is worth re-deriving. A row that is
        // computed but not published therefore keeps its previously published key and stays eligible.
        const published = new Map<string, string>();
        for (const info of nextInfos) {
          const threadId = sessionInfoThreadId(info);
          const nextKey = nextInfoKeys.get(threadId);
          const derivedChanged = lastInfoKeys.get(threadId) !== nextKey;
          // A loaded-set transition is itself a derived SessionInfo/control transition. Keep this
          // explicit guard so a future renderer-only change cannot accidentally suppress the
          // required affected-row notification.
          if (derivedChanged || changedLoadedIds.has(threadId)) {
            onChange(info, observationStartedAt);
            if (nextKey !== undefined) published.set(threadId, nextKey);
          } else if (nextKey !== undefined) {
            published.set(threadId, nextKey);
          }
        }
        // Rebuilt rather than merged, so rows whose rollouts disappeared cannot accumulate.
        lastInfoKeys = published;
      } finally {
        pollInFlight = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), CODEX_SYNC_WATCH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private async sessionInfosForLiveIds(
    liveThreadIds: Set<string>,
    scan: CodexTuiScan = emptyCodexTuiScan(),
    activities: Map<string, CodexThreadActivityStatus> = new Map(),
  ): Promise<SessionInfo[]> {
    if (!existsSync(this.sessionsRoot)) return [];
    const titles = await readSessionIndexTitles(this.home);
    const canResume = resolveBin('codex') !== null;
    const out: SessionInfo[] = [];
    const configFiles: CodexConfigFiles = new Map();
    let scannedFiles = 0;
    for (const rollout of codexThreadRollouts(this.sessionsRoot)) {
      const full = rollout.path;
      // As in discovery: thousands of sessions in one piece keep every other request waiting.
      if (++scannedFiles % 25 === 0) await new Promise((r) => setTimeout(r, 0));
      const st = statSafe(full);
      if (!st?.isFile()) continue; // a FIFO, socket or directory under a rollout name is no session
      if (!containedStorePath([this.sessionsRoot], full)) continue;
      const facts = await rolloutFacts(this.home, full, st, configFiles);
      const meta = facts.meta;
      const originTag = codexSessionOrigin(meta); // tag-not-drop (same contract as discoverSessions)
      const id = meta?.id ? String(meta.id) : rolloutUuid(full);
      const cwd = meta?.cwd ? String(meta.cwd) : undefined;
      const surface = codexThreadSurface(rollout, facts.surface, this.home, configFiles);
      const launchSurface = facts.launchSurface;
      const terminalPresence = classifyCodexTerminalPresence(scan, id, cwd, codexThreadCreatedAtMs(rollout, meta), meta?.thread_source);
      const liveLoaded = liveThreadIds.has(id);
      const agentOwned = codexAgentOwned(originTag.origin);
      const parentThreadId = originTag.parentThreadId;
      const status = qualifyCodexRolloutStatus(facts.rawStatus, {
        liveLoaded,
        nativeActivity: activities.get(id),
        terminalPresence,
        agentOwned,
        parentLiveLoaded: parentThreadId ? liveThreadIds.has(parentThreadId) : false,
        parentNativeActivity: parentThreadId ? activities.get(parentThreadId) : undefined,
        parentTerminalPresence: parentThreadId
          ? classifyCodexTerminalPresence(scan, parentThreadId)
          : undefined,
      });
      const terminalSyncHint = this.syncHint(
        id,
        cwd,
        surface.model,
        agentOwned,
        surface.currentModel?.providerID ?? firstMetadataString([meta], ['modelProvider', 'model_provider', 'provider']),
        surface.currentModel?.variant,
        configFiles,
      );
      out.push({
        id: enc(rollout.idPath),
        tool: this.id,
        ...await this.resolvedTitle(rollout.idPath, id, titles, undefined, rollout.idPath === full ? meta : undefined),
        cwd,
        ...originTag,
        nativeId: id,
        launchSurface,
        model: surface.model,
        currentModel: surface.currentModel,
        currentMode: surface.currentMode,
        currentServiceTier: surface.currentServiceTier,
        status,
        attachMode: agentOwned ? 'observe' : codexAttachMode(canResume, status, liveLoaded),
        updatedAt: st.mtimeMs,
        terminalSyncHint,
        control: codexControlState({
          canResume,
          // A daemon-loaded thread WITHOUT a shared terminal is app-driven through the live daemon
          // conn (the composer is the mutable path); with a shared terminal attached it is terminal-
          // owned and sync is the input path. Keying this on loaded alone left the composer gated shut
          // the moment the badge dropped (canPromptSession allows driving OR active-sync, not "live").
          driveState: liveLoaded ? (terminalPresence === 'shared' ? 'unavailable' : 'driving') : 'observing',
          agentOwned,
          terminalSyncActive: liveLoaded && terminalPresence === 'shared',
          terminalSyncPresence: terminalPresence,
          terminalSyncAction: 'join',
          terminalSyncHint,
          syncEnabled: this.capabilities.supportsLiveAttach,
        }),
      });
    }
    return this.preserveOpenOwners(out, liveThreadIds);
  }

  private preserveOpenOwners(out: SessionInfo[], liveThreadIds: Set<string>): SessionInfo[] {
    // A disconnected daemon proxy still owns its interrupted app session and
    // reconnects on the next action. A loader snapshot must not replace it with Observe.
    for (const owner of this.openOwners) {
      if (!owner.reconcileDaemonTransport || owner.info.attachMode !== 'live') continue;
      const row = out.find((row) => row.id === owner.info.id);
      if (!row || liveThreadIds.has(owner.info.nativeId ?? '')) continue;
      row.attachMode = owner.info.attachMode;
      row.control = structuredClone(owner.info.control);
      row.status = owner.info.status;
      row.terminalSyncHint = owner.info.terminalSyncHint;
    }
    return out;
  }

  /** Native rename via `thread/name/set` — propagates to the codex TUI/session index, not just our
   *  roster alias (issues-part2 rename check). Short-lived app-server RPC; the rollout stays put. */
  async renameSession(sessionId: string, title: string | null): Promise<SessionInfo> {
    const path = codexRolloutPathOf(sessionId, this.sessionsRoot);
    const threadId = String(readSessionMeta(path)?.id ?? rolloutUuid(path));
    return this.serializeName(threadId, () => this.renameSessionUnlocked(sessionId, title));
  }

  private async renameSessionUnlocked(sessionId: string, title: string | null): Promise<SessionInfo> {
    const path = codexRolloutPathOf(sessionId, this.sessionsRoot);
    const meta = readSessionMeta(path);
    const threadId = meta?.id ? String(meta.id) : rolloutUuid(path);
    const cwd = meta?.cwd ? String(meta.cwd) : process.cwd();
    if (!threadId) throw new Error('Codex rename: could not resolve the thread id from the rollout.');
    const requested = title?.trim();
    const prompt = requested ? undefined : await codexTitleCache.readResult(path);
    const preview = prompt?.facts.firstPrompt;
    const name = requested || preview || 'Untitled session';
    const identity = { tool: this.id, id: sessionId, nativeId: threadId };
    if (!title?.trim() && !preview) this.recordName(identity, name, 'automatic');
    await withCodexAppServerRpc(cwd, async (rpc) => {
      await rpc('thread/name/set', { threadId, name }, 10000);
    }, { home: this.home });
    if (title?.trim() || preview) this.recordName(identity, undefined, title?.trim() ? 'explicit' : 'automatic');
    const st = statSafe(codexThreadRolloutOf(path, this.sessionsRoot).path);
    const originTag = codexSessionOrigin(meta);
    const agentOwned = codexAgentOwned(originTag.origin);
    const canResume = resolveBin('codex') !== null;
    const terminalSyncHint = this.syncHint(threadId, cwd, undefined, agentOwned,
      firstMetadataString([meta], ['modelProvider', 'model_provider', 'provider']));
    // thread/name/set acknowledges success but returns no Thread. The submitted
    // normalized name is therefore the immediate native title authority; do
    // not rediscover the index and risk returning its delayed old value.
    return {
      id: sessionId,
      tool: this.id,
      title: requested || preview || '',
      titlePending: prompt?.complete === false || undefined,
      cwd,
      ...originTag,
      nativeId: threadId,
      status: 'idle',
      attachMode: 'observe',
      createdAt: timestampToMs(meta?.timestamp) ?? st?.birthtimeMs ?? st?.ctimeMs,
      updatedAt: st?.mtimeMs,
      terminalSyncHint,
      control: codexControlState({
        canResume,
        driveState: 'observing',
        agentOwned,
        terminalSyncActive: false,
        terminalSyncAction: 'join',
        terminalSyncHint,
        syncEnabled: this.capabilities.supportsLiveAttach,
      }),
    };
  }

  /** Native fork via app-server `thread/fork` — forks the loaded rollout into a NEW thread (new rollout
   *  path, `forkedFromId` set) so the app and terminal never write the same transcript. Codex forks the
   *  whole thread at head (no message-point param), i.e. clone-at-head semantics; the `messageId` opt is
   *  therefore ignored. The forked rollout is forced to disk before we return so the immediate attach can
   *  find it. Command-surface action (maintainer §4.6): no button, honest evidence D,L0. */
  async forkSession(sessionId: string, _opts: { messageId?: string | null } = {}): Promise<SessionInfo> {
    const path = codexRolloutPathOf(sessionId, this.sessionsRoot);
    const meta = readSessionMeta(path);
    const threadId = meta?.id ? String(meta.id) : rolloutUuid(path);
    const cwd = meta?.cwd ? String(meta.cwd) : process.cwd();
    if (!threadId) throw new Error('Codex fork: could not resolve the thread id from the rollout.');
    // Refuse the USER-INITIATED fork of a child thread, ABOVE `forkCodexThread` — the same shape as
    // `attach()`: no app-server RPC, no spawn, no new rollout on disk before it fails. Forking a child
    // could only ever produce another permanently Observe-only thread and drop the user into it, so the
    // honest answer is "no", not "yes, into a dead end".
    //
    // SCOPE — this blocks OUR fork route only (client Fork button → broker POST …/fork → here). Codex
    // implements its own subagent spawn as an internal `thread/fork` inside the codex process; that never
    // enters this adapter, and nothing here can or should constrain it (maintainer, 2026-07-25: "not
    // blocked in the codex side, since maybe codex later on will perform fork for its subagent itself…
    // but for user initiated fork, should be blocked"). Do not widen this into the app-server client
    // (`forkCodexThread`) or into any discovery/roster path.
    //
    // TYPED, not a plain Error: the broker's own route gate answers this with 409 SESSION_AGENT_OWNED,
    // but only when `discoverSession()` could see the source. When it could not (a rollout outside the
    // discovered tree, a stale/absent roster row, a peer-served row) this refusal is the ONLY one, and
    // an untyped throw fell into the route's catch-all `502 native session fork failed` — a transient-
    // sounding answer to a permanent capability boundary, which invites a retry that can never work.
    // NOT an OwnershipConflictError: that advertises a competing owner to take over from, and there is
    // no other owner here — the capability simply does not exist for a child thread.
    if (codexAgentOwned(codexSessionOrigin(meta).origin)) {
      throw new AgentOwnedSessionError(`Codex subagent threads cannot be forked. ${CODEX_AGENT_OWNED_DRIVE_REASON}`, 'fork');
    }
    const forked = await forkCodexThread(cwd, threadId, path);
    const thread = forked?.thread ?? {};
    const newPath = typeof thread.path === 'string' && thread.path ? thread.path : undefined;
    if (!newPath) throw new Error('Codex thread/fork did not return a durable rollout path.');
    const actualCwd = String(forked?.cwd ?? thread.cwd ?? cwd);
    const naming: CodexTitle = (typeof thread.name === 'string' && thread.name) ? { title: thread.name } : await this.resolvedTitle(newPath, String(thread.id ?? ''));
    // DEFENCE IN DEPTH, now that an agent-owned SOURCE is refused above. What is left to cover is the
    // fork whose OWN meta comes back agent-owned from a source that was not: the app-server decides what
    // the new rollout's `session_meta` says, so a future codex could mark an app-requested fork of a
    // normal thread as a child (a spawn-shaped fork, `originator` policy change, …) and discovery would
    // then call Observe-only a row we had already handed the client as drivable.
    // This row is returned straight to the client, so it must carry BOTH halves of what that discovery
    // would say: the tag-not-drop `origin`/`parentThreadId` fields, and the suppressed capabilities that
    // follow from them. Untagged-but-suppressed is the worst of the two — the client would see an
    // ordinary session whose Drive is mysteriously gone, and the tag would only appear on the next
    // roster rebuild. Both metas are still folded (`thread/fork` COPIES source provenance into the new
    // rollout on this machine's forks: user→user, marker-absent→marker-absent — never defaulted), so the
    // source arm stays as a second floor under the up-front refusal rather than its only enforcement.
    // When the fork's own meta names no origin, only the source's ORIGIN carries over. A side chat's
    // `parentThreadId` is its attachment to the thread it was opened from, and a fork does not inherit
    // attachment (upstream), so a fork of a side chat is a session of its own, not a second side chat.
    const forkTag = codexSessionOrigin(readSessionMeta(newPath));
    const sourceTag = codexSessionOrigin(meta);
    const originTag =
      forkTag.origin === 'subagent' ? forkTag
        : sourceTag.origin === 'subagent' ? sourceTag
          : forkTag.origin ? forkTag
            : { ...forkTag, ...(sourceTag.origin ? { origin: sourceTag.origin } : {}) };
    const agentOwned = codexAgentOwned(originTag.origin);
    const terminalSyncHint = this.syncHint(String(thread.id ?? ''), actualCwd, undefined, agentOwned);
    return {
      id: enc(newPath),
      tool: this.id,
      ...naming,
      // Lineage = the PARENT thread this was forked from (`forkedFromId`), not the fork's own
      // `sessionId` (which the app-server sets to the fork's new uuid, not a shared tree id — verified
      // against codex 0.142.5; Fable review 2026-07-08 #2). Omitted if the runtime didn't report it.
      ...(thread.forkedFromId ? { lineageId: String(thread.forkedFromId) } : {}),
      ...originTag, // tag-not-drop: the fork carries the provenance it inherited, from its first row on
      cwd: actualCwd,
      launchSurface: 'app',
      status: 'idle',
      attachMode: 'observe',
      model: forked?.model ? String(forked.model) : undefined,
      currentModel: forked?.model
        ? {
            providerID: String(forked.modelProvider ?? 'openai'),
            modelID: String(forked.model),
            reasoningEffort: forked?.reasoningEffort ? String(forked.reasoningEffort) : undefined,
          }
        : undefined,
      createdAt: timestampToMs(thread.createdAt),
      updatedAt: timestampToMs(thread.updatedAt),
      terminalSyncHint,
      control: codexControlState({
        canResume: true,
        driveState: 'observing',
        agentOwned,
        terminalSyncActive: false,
        terminalSyncHint,
        terminalSyncPresence: 'absent',
        terminalSyncAction: 'join',
        syncEnabled: this.capabilities.supportsLiveAttach,
      }),
    };
  }

  /** A rewound thread is listed by its first file, whichever of its files the id names. */
  listedSessionId(sessionId: string): string {
    return enc(codexThreadRolloutOf(codexRolloutPathOf(sessionId, this.sessionsRoot), this.sessionsRoot).idPath);
  }

  async attach(sessionId: string, mode?: AttachMode, opts?: AttachOptions): Promise<SessionConnection> {
    // Any of a thread's files opens the thread, at the file Codex is writing.
    const rollout = codexThreadRolloutOf(codexRolloutPathOf(sessionId, this.sessionsRoot), this.sessionsRoot);
    const path = rollout.path;
    const meta = readSessionMeta(path);
    const cwd = meta?.cwd ? String(meta.cwd) : undefined;
    const threadId = meta?.id ? String(meta.id) : rolloutUuid(path);
    const surface = codexThreadSurface(rollout, codexSessionSurface(path, meta, this.home), this.home);
    const launchSurface = codexRolloutLaunchSurface(meta);
    const originTag = codexSessionOrigin(meta);
    const agentOwned = codexAgentOwned(originTag.origin);
    if (!surface.currentModel) {
      const stored = this.options.resolveStoredCurrentModel?.({
        tool: this.id,
        id: sessionId,
        nativeId: threadId,
      });
      if (stored) {
        surface.model = stored.modelID;
        surface.currentModel = { ...stored };
      }
    }
    const restorationAttempt = mode === 'resume' && !!opts?.reason && isRestoreDriveAttachReason(opts.reason);
    // A permanent capability boundary, so a plain Error (an OwnershipConflictError would advertise a
    // contended owner the caller could take over from). Refused ABOVE the daemon probe and every
    // resolveBin/spawn path: a driving attach on a child thread must not start a process or reach an
    // owner before it fails, whatever routed here (including reason-tagged Drive restores).
    if (agentOwned && (mode === 'resume' || mode === 'live')) {
      throw new Error(`Codex subagent threads are Observe-only. ${CODEX_AGENT_OWNED_DRIVE_REASON}`);
    }
    if (mode === 'live' && !this.capabilities.supportsLiveAttach) {
      throw new Error('Codex sync server mode is not enabled; set COSYNCING_CODEX_SYNC_SERVER=1 after configuring the app-server daemon.');
    }
    const loadedProbe: CodexLoadedThreadProbe = this.capabilities.supportsLiveAttach
      ? await this.liveLoadedDecision(threadId, mode === 'resume' || mode === 'live')
      : { decision: 'absent' };
    const loadedDecision = loadedProbe.decision;
    this.reportAttachDiagnostic({
      event: 'daemon-loaded-probe',
      threadId,
      outcome: loadedDecision,
      ...(loadedProbe.daemon === 'gone' ? { message: 'nothing listens at the daemon control socket' } : {}),
    });
    if ((mode === 'resume' || mode === 'live') && loadedDecision === 'unknown') {
      throw new OwnershipConflictError(
        'Codex daemon ownership could not be verified. This session stays in Observe; no private app-server was started.',
        'daemon-ownership-unknown',
      );
    }
    const liveLoaded = loadedDecision === 'loaded';
    if (mode === 'live' && !liveLoaded) {
      throw new Error('This Codex thread is not loaded in the managed app-server daemon; start or attach the terminal through Codex remote-control first.');
    }
    // `!agentOwned`: a mode-less attach silently becomes the mutable daemon-proxy owner once the thread
    // is daemon-loaded (the roster's sync-upgrade reattach takes exactly that route), which would drive
    // a child thread without any caller asking for Drive. It stays a read-only Observe conn instead.
    const providerReason = codexSharedProviderReason(surface.currentModel?.providerID
      ?? firstMetadataString([meta], ['modelProvider', 'model_provider', 'provider']), this.home);
    const daemonSocket = codexAppServerSock(this.home);
    const daemonSocketPresent = inspectCodexRuntimeSocket(daemonSocket).state === 'socket';
    let daemonGone = loadedProbe.daemon === 'gone';
    if (!loadedProbe.daemon && mode === 'resume' && loadedDecision === 'absent' && daemonSocketPresent && daemonSocket) {
      // Drive is about to route through the daemon and nothing has proved it alive (sync off asks no
      // RPC first). A socket a crash left behind is no daemon: Drive starts its own app-server instead.
      daemonGone = await probeCodexRuntimeSocketListener(daemonSocket) === 'dead';
    }
    const daemonReachable = liveLoaded || (loadedDecision === 'absent' && !daemonGone && daemonSocketPresent);
    const liveEligible = !agentOwned && !providerReason && daemonReachable
      && mode !== 'observe' && (liveLoaded || mode === 'resume');
    if (mode === 'resume' && !liveEligible && resolveBin('codex') === null) {
      throw new Error('Codex CLI is not available on PATH; cannot Drive this session.');
    }
    const observe = mode === 'observe' || (!liveEligible && mode !== 'resume');
    const syncUnavailableReason = providerReason ?? (!daemonReachable ? CODEX_DAEMON_UNAVAILABLE_REASON : undefined);
    const terminalSyncHint = unavailableCodexSyncHint(this.syncHint(
      threadId,
      cwd,
      surface.model,
      agentOwned,
      surface.currentModel?.providerID ?? firstMetadataString([meta], ['modelProvider', 'model_provider', 'provider']),
      surface.currentModel?.variant,
    ), syncUnavailableReason);
    // Restoration is a control decision, not a badge refresh. It must bypass a cached absence so a
    // terminal that appeared inside the normal 2-second display TTL cannot be overwritten.
    const presenceScan = await this.presenceScan(restorationAttempt);
    let terminalPresence = classifyCodexTerminalPresence(presenceScan, threadId, cwd, codexThreadCreatedAtMs(rollout, meta), meta?.thread_source);
    if (restorationAttempt && presenceScan.source === 'unsupported') {
      // Windows has no terminal scanner. A restore checks this one thread, here and nowhere else:
      // no foreign `codex.exe` is absent, one whose command line names the thread is private, and an
      // unreadable host is unknown. Discovery and an explicit Take over never run it.
      terminalPresence = (await codexWindowsTerminalPresence(threadId, this.options.windowsTerminalEvidence)).presence;
    }
    const liveActivities = await this.liveLoadedThreadActivities();
    const parentThreadId = originTag.parentThreadId;
    const st = statSafe(path);
    const rolloutStatus = st ? (await rolloutFacts(this.home, path, st)).rawStatus : 'idle';
    const qualification: CodexRolloutQualificationContext = {
      liveLoaded,
      nativeActivity: liveActivities.get(threadId),
      terminalPresence,
      agentOwned,
      parentLiveLoaded: parentThreadId ? this.liveThreadCache?.ids.has(parentThreadId) ?? false : false,
      parentNativeActivity: parentThreadId ? liveActivities.get(parentThreadId) : undefined,
      parentTerminalPresence: parentThreadId
        ? classifyCodexTerminalPresence(presenceScan, parentThreadId)
        : undefined,
    };
    const qualifiedRolloutStatus = qualifyCodexRolloutStatus(rolloutStatus, qualification);
    if (restorationAttempt && terminalPresence !== 'absent' && !(liveEligible && terminalPresence === 'shared')) {
      // An automatic restore must PROVE it is safe. A private terminal writing this rollout,
      // unprovable presence, or shared evidence without a loaded thread are all competing-owner
      // facts; fail closed to Observe and leave the explicit user-confirmed Take over path as
      // the recovery. This check runs inside the Hub's single owner-creating call, so it is
      // atomic with the decision to spawn the Resume owner.
      throw new OwnershipConflictError(
        terminalPresence === 'private'
          ? 'A terminal is running this Codex session privately; Drive was not restored automatically.'
          : terminalPresence === 'shared'
            ? 'A terminal appears attached to this Codex session; Drive was not restored automatically.'
            : 'Terminal presence for this Codex session could not be verified; Drive was not restored automatically.',
        `terminal-${terminalPresence}`,
      );
    }
    const info: SessionInfo = {
      id: sessionId,
      tool: this.id,
      ...await this.resolvedTitle(rollout.idPath, threadId),
      cwd,
      ...originTag, // an OPEN subagent/exec session keeps its tag on pushed frames
      nativeId: threadId,
      launchSurface,
      model: surface.model,
      currentModel: surface.currentModel,
      currentMode: surface.currentMode,
      currentServiceTier: surface.currentServiceTier,
      status: qualifiedRolloutStatus,
      attachMode: observe ? 'observe' : liveEligible ? 'live' : 'resume',
      // The SAME timestamp discovery publishes for this rollout, from the stat already taken above.
      // An attached session's SessionInfo is not only what the socket carries: the broker overlays it
      // onto the roster, and where a bounded window has aged the disk row out it becomes the only
      // record of the session. Without this the row reached a client undated, so a seven-day roster
      // showed one 24-day-old session and nothing else.
      ...(st ? { updatedAt: st.mtimeMs } : {}),
      terminalSyncHint,
      control: codexControlState({
        canResume: resolveBin('codex') !== null,
        // A live daemon conn without a terminal attached is app-driven (composer mutable); with a
        // terminal it is terminal-owned and active sync is the input path.
        driveState: liveEligible
          ? (terminalPresence === 'shared' ? 'unavailable' : 'driving')
          : observe
            ? 'observing'
            : 'driving',
        agentOwned,
        terminalSyncActive: liveEligible && terminalPresence === 'shared',
        terminalSyncPresence: terminalPresence,
        terminalSyncAction: 'join',
        terminalSyncHint,
        syncEnabled: this.capabilities.supportsLiveAttach,
        syncUnavailableReason,
      }),
    };
    if (observe) {
      const target: CodexQualificationTarget = {
        threadId,
        parentThreadId,
        agentOwned,
        cwd,
        createdAtMs: codexThreadCreatedAtMs(rollout, meta),
        threadSource: meta?.thread_source,
      };
      const observeConn = new CodexObserveConnection(
        rollout,
        info,
        qualification,
        () => this.freshQualification(target),
        target,
        this.options.historySettleClock,
      );
      await observeConn.start(this.options.onObserveBaselineScan);
      return this.trackOwner(observeConn);
    }
    const transport = liveEligible ? 'daemon-proxy' : 'stdio';
    this.reportAttachDiagnostic({ event: 'transport-selected', threadId, transport });
    const conn = new CodexResumeConnection(
      rollout,
      threadId,
      cwd,
      info,
      transport,
      (diagnostic) => this.reportAttachDiagnostic(diagnostic),
      this.options.resumeStartupTimeoutMs,
      this.options.resumeProcessStopTimeoutMs,
      () => {
        this.liveThreadCache = undefined;
        this.liveActivityCache = undefined;
        this.daemonReadFailure = undefined;
      },
      this.options.goalPauseTurnWaitMs,
      (name) => this.resumeTitle(rollout.idPath, threadId, name),
      (issue) => this.outboxes.forThread(threadId, cwd, issue),
      this.home,
    );
    await conn.start();
    return this.trackOwner(conn);
  }

  /** Register a live owner for the run-state self-check and unregister it on close. Wrapping
   *  `close` keeps the registry exact without a second lifecycle to keep in sync. */
  private trackOwner<T extends SessionConnection & CodexRepairableOwner>(conn: T): T {
    this.openOwners.add(conn);
    const close = conn.close.bind(conn);
    conn.close = async () => {
      this.openOwners.delete(conn);
      await close();
    };
    return conn;
  }

  /**
   * Re-take EVERY dynamic input `qualifyCodexRolloutStatus` consults, at ONE instant, bypassing
   * every cache (R0c.4 round 3).
   *
   * The qualifier weighs daemon-loaded state, exact native activity, and terminal presence — for a
   * subagent, its parent's too. Refreshing only the activity left the presence classification stale,
   * so a TUI that appeared inside the attach window was still read as `absent` and demoted a start
   * marker the scan had just found. Anything unprovable becomes an explicit unknown rather than a
   * false negative: a failed daemon probe cannot prove idle, and a failed presence scan cannot prove
   * no terminal owns the rollout.
   */
  private async freshQualification(target: CodexQualificationTarget): Promise<CodexRolloutQualificationContext> {
    if (!this.capabilities.supportsLiveAttach) {
      return { liveLoaded: false, nativeActivity: 'unknown', terminalPresence: 'unknown', agentOwned: target.agentOwned };
    }
    const failures: unknown[] = [];
    const failed = (error: unknown): undefined => {
      failures.push(error);
      return undefined;
    };
    let [ids, activities, scan] = await Promise.all([
      this.refreshLiveLoadedThreadIds().then((value) => value, failed),
      this.refreshLiveLoadedThreadActivities().then((value) => value, failed),
      this.presenceScan().then((value) => value, () => undefined),
    ]);
    // A daemon proven gone holds nothing: that is evidence, not an unanswered probe.
    if (failures.length > 0 && await this.daemonGoneAfter(failures)) {
      ids ??= new Set();
      activities ??= new Map();
    }
    return codexQualificationFromEvidence(target, ids, activities, scan);
  }

  /**
   * The R0c.4 owner self-check, riding the EXISTING watcher poll (no new cadence, timer, or probe).
   *
   * The broker's publication boundary only hands a contradiction to the owner when the watcher
   * actually publishes one, and a session whose native activity has been steadily Working since
   * before the owner latched Idle produces no watcher edge at all. This closes that case: the
   * activity map the poll already fetched is exact native evidence, and any open owner whose
   * published run state disagrees with it is asked to re-derive. The owner still decides — this
   * passes no status, only the fact that a contradiction exists.
   *
   * The daemon speaks only for threads it holds. For an Observe owner of any other thread — a
   * private terminal's, say — the poll's own loaded set and terminal scan are the evidence: a turn
   * it still shows open while the same qualifier discovery runs finds no possible owner left (no
   * terminal process names the thread, the daemon does not hold it) is the contradiction. Without
   * this, a terminal that died mid-turn left the owner Working for as long as a client stayed
   * attached. The owner's repair re-takes every input at one instant and still needs the absence to
   * survive a round over unchanged rollout bytes ({@link decideCodexObserveRunState} rule (b)).
   */
  private checkOpenOwnerRunStates(
    activities: Map<string, CodexThreadActivityStatus>,
    loadedIds: Set<string>,
    scan: CodexTuiScan,
  ): void {
    if (this.openOwners.size === 0) return;
    for (const owner of this.openOwners) {
      const threadId = owner.info.nativeId;
      if (!threadId) continue;
      const activity = activities.get(threadId);
      if (activity === 'idle' || activity === 'working' || activity === 'needs-input') {
        const nativeInFlight = activity !== 'idle';
        if (nativeInFlight === (owner.info.status !== 'idle')) continue;
        void owner.requestRunStateRepair().catch(() => {});
        continue;
      }
      const target = owner.qualificationTarget;
      if (!target || owner.info.status === 'idle') continue;
      const context = codexQualificationFromEvidence(target, loadedIds, activities, scan);
      if (qualifyCodexRolloutStatus('working', context) !== 'idle') continue;
      void owner.requestRunStateRepair().catch(() => {});
    }
  }

  /** Hand every open owner whose thread was rewound the files it now consists of. A live owner also
   *  hears of it from the daemon; an Observe owner, or one that missed that, learns it only here. */
  private async followRewinds(files?: string[]): Promise<void> {
    if (this.openOwners.size === 0) return;
    const open = new Map<string, CodexRepairableOwner[]>();
    for (const owner of this.openOwners) {
      const threadId = owner.info.nativeId?.toLowerCase();
      if (threadId) open.set(threadId, [...open.get(threadId) ?? [], owner]);
    }
    const theirs = (files ?? await findRolloutsAsync(this.sessionsRoot))
      .filter((path) => open.has(codexRolloutName(path)?.threadId ?? ''));
    for (const rollout of codexThreadRollouts(this.sessionsRoot, theirs)) {
      if (!rollout.rewound) continue;
      for (const owner of open.get(codexRolloutName(rollout.path)?.threadId ?? '') ?? []) {
        void Promise.resolve(owner.followRollout(rollout)).catch(() => {});
      }
    }
  }

  private async liveLoadedThreadIds(): Promise<Set<string>> {
    if (!this.capabilities.supportsLiveAttach) return new Set();
    if (this.liveThreadCache && Date.now() - this.liveThreadCache.at < LIVE_THREAD_CACHE_MS) return this.liveThreadCache.ids;
    // The daemon just failed to answer: the same answer as that failure gave, without dialling it
    // again. A daemon proven gone already cleared the last-known set, so this is empty for it.
    if (this.recentDaemonReadFailure()) return this.liveThreadCache?.ids ?? new Set();
    try {
      return await this.refreshLiveLoadedThreadIds();
    } catch (error) {
      // A daemon that crashed left its socket behind and nothing listens there: the threads it held
      // went with it, so its last-known set is no longer anyone's.
      if (await this.daemonGoneAfter([error])) {
        this.liveThreadCache = undefined;
        return new Set();
      }
      // Discovery remains available while the daemon probe is transiently unhealthy, but we do not
      // overwrite a last-known loaded set with fabricated emptiness.
      return this.liveThreadCache?.ids ?? new Set();
    }
  }

  /**
   * The daemon's loaded threads, now. A read that overlapped a create is not settled (see
   * {@link createsInFlight}): it is never cached, and for anything that publishes it — the watcher,
   * discovery, a run-state repair — it fails like an unanswered probe, which each already treats as
   * unknown (the watcher skips that poll, discovery keeps the last settled set). A Drive decision
   * about one thread still gets the answer: the daemon either holds that thread or does not.
   */
  private async refreshLiveLoadedThreadIds(purpose: 'publish' | 'decide' = 'publish'): Promise<Set<string>> {
    const epoch = this.createEpoch;
    let ids: Set<string>;
    try {
      ids = await (this.options.queryLoadedThreadIds ?? (() => queryCodexLoadedThreadIds(this.options.daemonProbeTimeoutMs, this.home)))();
    } catch (error) {
      this.noteDaemonReadFailure();
      throw error;
    }
    this.daemonAnswered();
    if (this.createSpanned(epoch)) {
      if (purpose === 'publish') throw new CodexUnsettledDaemonRead('Codex loaded threads were read while a create was in flight.');
      return ids;
    }
    this.liveThreadCache = { at: Date.now(), ids };
    return ids;
  }

  private createSpanned(epoch: number): boolean {
    return this.createsInFlight > 0 || this.createEpoch !== epoch;
  }

  private async liveLoadedThreadActivities(): Promise<Map<string, CodexThreadActivityStatus>> {
    if (!this.capabilities.supportsLiveAttach) return new Map();
    if (this.liveActivityCache && Date.now() - this.liveActivityCache.at < LIVE_THREAD_CACHE_MS) {
      return this.liveActivityCache.activities;
    }
    // As for the loaded set: a failure that still stands answers as that failure did.
    if (this.recentDaemonReadFailure()) return this.activitiesAfterFailedRead();
    try {
      return await this.refreshLiveLoadedThreadActivities();
    } catch (error) {
      // Nothing listens at the daemon's socket any more: no thread there is doing anything.
      if (await this.daemonGoneAfter([error])) {
        this.liveActivityCache = undefined;
        return new Map();
      }
      return this.activitiesAfterFailedRead();
    }
  }

  /** A point-in-time native status failure is unknown. Preserve a recent successful snapshot;
   *  otherwise the rollout/process qualification fails open rather than inventing Idle. */
  private activitiesAfterFailedRead(): Map<string, CodexThreadActivityStatus> {
    const previous = this.liveActivityCache;
    return previous && Date.now() - previous.at <= CODEX_NATIVE_ACTIVITY_FAILURE_GRACE_MS
      ? previous.activities
      : new Map();
  }

  private async refreshLiveLoadedThreadActivities(): Promise<Map<string, CodexThreadActivityStatus>> {
    // Existing tests inject only the older loaded-id seam. Do not reach the operator's real daemon
    // from those fixtures; absence from this map means unknown, not Idle.
    if (this.options.queryLoadedThreadIds && !this.options.queryLoadedThreadActivities) return new Map();
    const epoch = this.createEpoch;
    let rows: CodexLoadedThreadActivity[];
    try {
      rows = await (this.options.queryLoadedThreadActivities ?? (() => queryCodexLoadedThreadActivitiesStrict(this.options.daemonProbeTimeoutMs, this.home)))();
    } catch (error) {
      this.noteDaemonReadFailure();
      throw error;
    }
    this.daemonAnswered();
    // Activity of a thread a create holds only until it releases it is no more settled than its
    // being loaded (see refreshLiveLoadedThreadIds).
    if (this.createSpanned(epoch)) throw new CodexUnsettledDaemonRead('Codex thread activity was read while a create was in flight.');
    const activities = new Map(rows.map((row) => [row.id, row.status] as const));
    this.liveActivityCache = { at: Date.now(), activities };
    return activities;
  }

  /** The daemon answered: whatever an earlier probe proved about its socket no longer holds. */
  private daemonAnswered(): void {
    this.daemonAnswers += 1;
    this.daemonListener = undefined;
    this.daemonReadFailure = undefined;
  }

  private daemonReadNow(): number {
    return (this.options.daemonReadClock ?? Date.now)();
  }

  /** A loaded-thread or activity read went unanswered (refused, timed out, or the socket is gone). */
  private noteDaemonReadFailure(): void {
    const socket = codexDaemonSocketPath(this.home);
    this.daemonReadFailure = { socket, key: codexSocketObservationKey(socket), at: this.daemonReadNow() };
  }

  /**
   * The roster's reads skip the daemon while its last failure stands: for
   * {@link CODEX_DAEMON_READ_FAILURE_RETRY_MS}, and only while the same socket file is in place. A
   * daemon that starts again binds a new file, so it is asked at once. Drive decisions never consult
   * this: they always ask the daemon now.
   */
  private recentDaemonReadFailure(): boolean {
    const failure = this.daemonReadFailure;
    if (!failure) return false;
    const socket = codexDaemonSocketPath(this.home);
    if (failure.socket !== socket || failure.key !== codexSocketObservationKey(socket)) return false;
    const age = this.daemonReadNow() - failure.at;
    return age >= 0 && age < CODEX_DAEMON_READ_FAILURE_RETRY_MS;
  }

  /**
   * After loaded-set or activity reads failed: is the daemon proven gone? Only positive evidence that
   * nothing listens at its control socket counts ({@link probeCodexRuntimeSocketListener}); an
   * unresponsive listener, a timeout, or a host that cannot tell is `unknown` and stays unknown, as
   * does a read that failed only because a create was in flight (the daemon answered it). The probe
   * runs only on a failure, is shared by concurrent callers, and is reused for one watch interval.
   * Injected loaded-thread seams never reach a socket.
   */
  private async daemonGoneAfter(errors: unknown[]): Promise<boolean> {
    if (this.options.queryLoadedThreadIds || errors.some((error) => error instanceof CodexUnsettledDaemonRead)) return false;
    const socket = codexDaemonSocketPath(this.home);
    const key = codexSocketObservationKey(socket);
    const known = this.daemonListener;
    if (known && known.socket === socket && known.key === key && Date.now() - known.at < CODEX_SYNC_WATCH_MS) {
      return known.verdict === 'dead';
    }
    let probe = this.daemonListenerProbe;
    if (!probe || probe.socket !== socket || probe.key !== key) {
      const answers = this.daemonAnswers;
      const verdict = probeCodexRuntimeSocketListener(socket).catch((): CodexRuntimeSocketListener => 'unknown');
      const started = { socket, key, verdict };
      probe = started;
      this.daemonListenerProbe = started;
      void verdict.then((value) => {
        if (this.daemonListenerProbe === started) this.daemonListenerProbe = undefined;
        // An answer that arrived while the probe ran outranks it.
        if (this.daemonAnswers === answers) this.daemonListener = { socket, key, at: Date.now(), verdict: value };
      });
    }
    return await probe.verdict === 'dead';
  }

  /** The last probe proved nothing listens at the daemon socket, and that socket file is unchanged. */
  private daemonProvenGone(): boolean {
    const known = this.daemonListener;
    if (known?.verdict !== 'dead') return false;
    const socket = codexDaemonSocketPath(this.home);
    return known.socket === socket && known.key === codexSocketObservationKey(socket);
  }

  private async liveLoadedDecision(threadId: string, requireCurrentProof = false): Promise<CodexLoadedThreadProbe> {
    const socket = codexAppServerSock(this.home);
    const nativeDaemon = !this.options.queryLoadedThreadIds;
    // Only positive evidence that nothing can listen there turns an unanswered socket into "no daemon";
    // an unresponsive listener, a timeout, or a host that cannot tell stays unknown.
    const gone = async () => nativeDaemon && !!socket && await probeCodexRuntimeSocketListener(socket) === 'dead';
    if (nativeDaemon) {
      const observation = inspectCodexRuntimeSocket(socket);
      if (observation.state === 'absent') return { decision: 'absent' };
      // An alias whose target is gone has nothing behind it for a daemon to listen on.
      if (observation.state === 'unknown') return await gone() ? { decision: 'absent', daemon: 'gone' } : { decision: 'unknown' };
    }
    const cached = this.liveThreadCache;
    // Display discovery may reuse a short-lived cache. A Drive/take-over
    // decision may not: cached non-membership cannot prove that a daemon did
    // not load the thread after the snapshot was taken.
    if (!requireCurrentProof && cached && Date.now() - cached.at < LIVE_THREAD_CACHE_MS) {
      return { decision: cached.ids.has(threadId) ? 'loaded' : 'absent' };
    }
    try {
      return { decision: (await this.refreshLiveLoadedThreadIds('decide')).has(threadId) ? 'loaded' : 'absent', daemon: 'answered' };
    } catch {
      // A crashed daemon leaves its socket file behind. Proof that nothing listens there outranks the
      // last-known loaded set: the process that held those threads is gone.
      if (await gone()) return { decision: 'absent', daemon: 'gone' };
      // A last-known loaded thread remains potentially owned even after the
      // daemon stops answering. Cached non-membership is not equivalent: a
      // failed current probe cannot prove the thread stayed absent.
      return { decision: cached?.ids.has(threadId) ? 'loaded' : 'unknown' };
    }
  }

  /** The top-level `codex resume --remote …` offer. Suppressed for an agent-owned child thread for the
   *  same reason its control state advertises no sync ({@link CODEX_AGENT_OWNED_SYNC_REASON}): the hint
   *  is a runnable join command that travels in the roster payload as its OWN field, so suppressing
   *  only `control.terminalSync` would leave it on the wire. (No client in this repo renders it today
   *  — the contract is what is being kept honest, not one renderer.) */
  private syncHint(
    threadId: string,
    cwd?: string,
    model?: string,
    agentOwned = false,
    provider?: string,
    profile?: string,
    files?: CodexConfigFiles,
  ): SessionInfo['terminalSyncHint'] | undefined {
    if (!this.capabilities.supportsLiveAttach || agentOwned) return undefined;
    const privateOwner = [...this.openOwners].find((owner) => owner.info.nativeId === threadId && owner.info.attachMode === 'resume');
    // A socket a crashed daemon left behind is no daemon to join: the hint names it only while
    // something may still listen there.
    const reason = codexSharedProviderReason(provider, this.home, files)
      ?? (inspectCodexRuntimeSocket(codexAppServerSock(this.home)).state !== 'socket' || this.daemonProvenGone()
        ? CODEX_DAEMON_UNAVAILABLE_REASON : undefined)
      ?? (privateOwner ? privateOwner.info.control?.terminalSync.reason ?? CODEX_DAEMON_UNAVAILABLE_REASON : undefined);
    return unavailableCodexSyncHint(codexTerminalSyncHint(threadId, cwd, model, provider, profile, this.home, files), reason);
  }

  /** Attach-time presence evidence. Honors the injected test scanner so restore
   *  arbitration is deterministic under the fake-codex harness. */
  private async presenceScan(fresh = false): Promise<CodexTuiScan> {
    const sock = codexAppServerSock(this.home);
    if (this.options.scanCodexTuiPresence) return this.options.scanCodexTuiPresence(sock, fresh);
    return codexPresenceScanAsync(this.home, sock, fresh);
  }

}

/** Keep the primary account's create, fork, setup and daemon lifecycle. Existing sessions
 * use the home containing the rollout, including when attached before the first roster scan.
 * Each home owns its own loaded-thread caches, watcher, naming locks and open connections. */
export class CodexAdapter extends CodexHomeAdapter {
  private readonly accounts = new Map<string, CodexHomeAdapter>();
  private readonly subscriptions = new Set<() => void>();

  constructor(options: ConstructorParameters<typeof CodexHomeAdapter>[0] = {}) {
    super(options);
  }

  private refreshAccounts(): CodexHomeAdapter[] {
    const homes = new Set(additionalCodexHomes());
    for (const home of this.accounts.keys()) {
      if (!homes.has(home)) this.accounts.delete(home);
    }
    for (const home of homes) {
      if (!this.accounts.has(home)) this.accounts.set(home, new CodexHomeAdapter(this.options, home));
    }
    for (const reconcile of this.subscriptions) reconcile();
    return [...this.accounts.values()];
  }

  private accountFor(sessionId: string): CodexHomeAdapter | undefined {
    const path = resolve(dec(sessionId));
    if (path.startsWith(resolve(this.sessionsRoot) + sep)) return undefined;
    // The selected adapter still validates the real path and file type before any RPC.
    return this.refreshAccounts().find((account) => path.startsWith(account.sessionsRoot + sep));
  }

  override async isAvailable(): Promise<boolean> {
    return await super.isAvailable() || additionalCodexHomes().length > 0;
  }

  override async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    const accounts = this.refreshAccounts();
    if (!accounts.length) return super.discoverSessions(options);
    const rows = await Promise.all([
      super.discoverSessions(options),
      ...accounts.map((account) => account.discoverSessions(options)),
    ]);
    return rows.flat();
  }

  override watchSessionInfo(onChange: (info: SessionInfo, observationStartedAt?: number) => void): Unsubscribe {
    const primary = super.watchSessionInfo(onChange);
    const watching = new Map<CodexHomeAdapter, Unsubscribe>();
    const reconcile = () => {
      const current = new Set(this.accounts.values());
      for (const [account, stop] of watching) {
        if (!current.has(account)) {
          stop();
          watching.delete(account);
        }
      }
      for (const account of current) {
        if (!watching.has(account)) watching.set(account, account.watchSessionInfo(onChange));
      }
    };
    this.subscriptions.add(reconcile);
    this.refreshAccounts();
    return () => {
      this.subscriptions.delete(reconcile);
      primary();
      for (const stop of watching.values()) stop();
      watching.clear();
    };
  }

  override listedSessionId(sessionId: string): string {
    const name = codexRolloutName(dec(sessionId));
    if (!name || name.rolloutId === name.threadId) return sessionId;
    return this.accountFor(sessionId)?.listedSessionId(sessionId) ?? super.listedSessionId(sessionId);
  }

  override async attach(sessionId: string, mode?: AttachMode, opts?: AttachOptions): Promise<SessionConnection> {
    return this.accountFor(sessionId)?.attach(sessionId, mode, opts) ?? super.attach(sessionId, mode, opts);
  }

  override async renameSession(sessionId: string, title: string | null): Promise<SessionInfo> {
    return this.accountFor(sessionId)?.renameSession(sessionId, title) ?? super.renameSession(sessionId, title);
  }
}

function codexCapabilities(): AgentCapabilities {
  const live = codexLiveSyncEnabled();
  return {
    integrationKind: 'jsonrpc-stdio',
    attachModes: live ? ['live', 'resume', 'observe'] : ['resume', 'observe'],
    supportsObserve: true,
    supportsResume: true,
    supportsLiveAttach: live,
    supportsCrossClientDriveSharing: true,
    supportsNativeArtifact: false,
    supportsNativeFileInput: true,
    supportsModelSwitch: true,
    permissionGranularity: 'per-tool',
  };
}

const CODEX_PERMISSION_MODES: ModeOption[] = [
  {
    value: 'ask-permission',
    label: 'Ask permission',
    category: 'ask-permission',
    description: 'Codex asks before untrusted commands and permission escalations; the workspace sandbox stays active.',
  },
  {
    value: 'approve-for-me',
    label: 'Approve for me',
    category: 'approve-for-me',
    description: 'Codex does not pause for approval prompts and uses the baseline safe sandbox policy.',
  },
  {
    value: 'full-access',
    label: 'Full access',
    category: 'full-access',
    description: 'Codex runs without approval prompts and switches the turn to danger-full-access. Use only for trusted sessions.',
  },
];

export function codexAttachMode(canResume: boolean, status: SessionInfo['status'], liveLoaded = false): AttachMode {
  if (liveLoaded) return 'live';
  void canResume;
  void status;
  // Resume is a broker-owned app-server driver, not terminal sync. Keep normal Codex rollouts
  // observe-first so opening a session never silently creates a second controller; Drive sends
  // ?mode=resume when the user explicitly accepts the takeover warning.
  return 'observe';
}

export function codexLiveSyncEnabled(
  persisted?: boolean,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.COSYNCING_CODEX_SYNC_SERVER ?? env.COSYNCING_CODEX_LIVE;
  if (value != null) return truthyEnv(value);
  // The terminal daemon has no supported Windows join path. Setup's persisted
  // default must not turn it on before the adapter gets to apply this gate.
  return platform !== 'win32' && persisted !== false;
}

function brokerClientInfo(): { name: string; title: string; version: string } {
  const version = process.env.COSYNCING_BROKER_BUILD_VERSION?.trim() || 'development';
  return { name: PRODUCT_IDENTITY.productName, title: PRODUCT_IDENTITY.productName, version };
}

// Fire-and-forget, once per broker lifetime: make sure the shared app-server daemon that terminal
// `codex resume --remote` sessions join is actually up. `daemon start` is a no-op when it already runs.
let _codexDaemonEnsured = false;
let _codexDaemonEnsureProcess: Bun.Subprocess | null = null;
let _codexDaemonEnsureCancelled: Bun.Subprocess | null = null;
function boundedStreamCapture(stream: ReadableStream<Uint8Array>, limit = 8 * 1024): {
  read: () => string;
  done: Promise<void>;
  cancel: () => void;
} {
  let value = '';
  const reader = stream.getReader();
  const done = (async () => {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (value.length < limit) value += decoder.decode(next.value, { stream: true }).slice(0, limit - value.length);
      }
      if (value.length < limit) value += decoder.decode().slice(0, limit - value.length);
    } catch {
      /* process ended while the bounded diagnostic stream was draining */
    }
  })();
  return { read: () => value, done, cancel: () => { void reader.cancel().catch(() => {}); } };
}

function notifyManagedStart(
  reporter: ManagedRuntimeStartReporter | undefined,
  failure?: Parameters<ManagedRuntimeStartReporter>[0],
): void {
  try { reporter?.(failure); } catch {
    /* diagnostic persistence must never break session discovery */
  }
}

/** Result of the pre-spawn daemon probe used to decide app-server ownership. */
export type CodexDaemonProbeOutcome = 'running' | 'absent' | 'unknown';

/**
 * Control-socket identity of the broker-started daemon. A replacement daemon recreates the socket file at
 * the same path (new inode/mtime), so a changed fingerprint proves the live daemon is not the recorded one.
 */
export interface CodexDaemonSocketFingerprint {
  dev: number;
  ino: number;
  mtimeMs: number;
}

/** Ownership evidence the broker persists so uninstall knows whether cosyncing started the daemon. */
export interface CodexDaemonOwnershipEvidence {
  startedByBroker: boolean;
  /** Fingerprint of the control socket right after the broker started the daemon (best-effort). */
  socket?: CodexDaemonSocketFingerprint;
}

/** Reporter the broker supplies to persist (or ignore) daemon ownership evidence; null → record nothing. */
export type CodexDaemonOwnershipReporter = (evidence: CodexDaemonOwnershipEvidence | null) => void;

/**
 * Pure ownership decision. Only a confidently-absent daemon that we then spawned is broker-owned; a
 * pre-existing ('running') daemon, an ambiguous ('unknown') probe, or a spawn we did not perform records
 * nothing (null). Absence of evidence is unknown ownership, and uninstall never stops on unknown.
 */
export function decideCodexDaemonOwnership(
  probe: CodexDaemonProbeOutcome,
  spawned: boolean,
): CodexDaemonOwnershipEvidence | null {
  return probe === 'absent' && spawned ? { startedByBroker: true } : null;
}

function notifyDaemonOwnership(
  reporter: CodexDaemonOwnershipReporter | undefined,
  evidence: CodexDaemonOwnershipEvidence | null,
): void {
  try { reporter?.(evidence); } catch {
    /* durable ownership-evidence persistence must never break session discovery */
  }
}

/**
 * Probe the daemon BEFORE `daemon start` so we can prove whether cosyncing started it. A missing control
 * socket is a confident "absent" (nothing is listening); a socket that answers `version` is a pre-existing
 * daemon; a present-but-unresponsive socket is "unknown" (stale/transient) and never claimed as ours.
 */
async function probeCodexDaemonForOwnership(): Promise<CodexDaemonProbeOutcome> {
  if (!codexAppServerSock()) return 'absent';
  try {
    return (await readCodexDaemonVersion()) ? 'running' : 'unknown';
  } catch {
    return 'unknown';
  }
}

function ensureCodexDaemon(
  bin: string | null,
  reporter?: ManagedRuntimeStartReporter,
  ownershipReporter?: CodexDaemonOwnershipReporter,
): void {
  if (_codexDaemonEnsured || !bin || !codexLiveSyncEnabled()) return;
  _codexDaemonEnsured = true;
  if (process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim()) return; // explicitly pointed at an external daemon
  // Keep the broker-startup path non-blocking: the probe+spawn+ownership record all run in this async tail.
  void ensureCodexDaemonAsync(bin, reporter, ownershipReporter);
}

/**
 * Read-only stat of the resolved app-server control socket; undefined when the file is absent or not a
 * socket. Used to fingerprint the broker-started daemon so uninstall can prove instance identity.
 */
export function codexAppServerSocketFingerprint(pathOverride?: string): CodexDaemonSocketFingerprint | undefined {
  const explicit = pathOverride?.trim() || process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim();
  try {
    const stat = lstatSync(explicit || DEFAULT_APP_SERVER_CONTROL_SOCK);
    if (!stat.isSocket()) return undefined;
    return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * {@link codexAppServerSocketFingerprint} for a daemon that may still be alive. A socket a crashed daemon
 * left behind is that dead instance's file, so it cannot prove a live daemon is the one cosyncing started:
 * on proof that nothing listens there ({@link probeCodexRuntimeSocketListener}) this is undefined, and so
 * is a socket replaced while the probe ran. A listener, or a host that cannot tell, keeps the fingerprint.
 */
export async function codexAppServerLiveSocketFingerprint(pathOverride?: string): Promise<CodexDaemonSocketFingerprint | undefined> {
  const before = codexAppServerSocketFingerprint(pathOverride);
  if (!before) return undefined;
  const path = pathOverride?.trim() || process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim() || DEFAULT_APP_SERVER_CONTROL_SOCK;
  if (await probeCodexRuntimeSocketListener(path) === 'dead') return undefined;
  const after = codexAppServerSocketFingerprint(pathOverride);
  return after && after.dev === before.dev && after.ino === before.ino && after.mtimeMs === before.mtimeMs ? after : undefined;
}

async function ensureCodexDaemonAsync(
  bin: string,
  reporter?: ManagedRuntimeStartReporter,
  ownershipReporter?: CodexDaemonOwnershipReporter,
): Promise<void> {
  const probe = await probeCodexDaemonForOwnership();
  if (probe === 'running') {
    // A pre-existing daemon is already up; `daemon start` would be a no-op and we do not own it.
    notifyDaemonOwnership(ownershipReporter, decideCodexDaemonOwnership(probe, false));
    notifyManagedStart(reporter); // the daemon is healthy — clear any stale start-failure evidence
    return;
  }
  try {
    const proc = spawnCodex(bin, ['app-server', 'daemon', 'start'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: homedir() });
    const stdout = boundedStreamCapture(proc.stdout);
    const stderr = boundedStreamCapture(proc.stderr);
    _codexDaemonEnsureProcess = proc;
    void proc.exited
      .then(async (code) => {
        await Promise.all([stdout.done, stderr.done]);
        if (_codexDaemonEnsureCancelled === proc) return;
        if (code === 0) {
          notifyManagedStart(reporter);
          // Only a confidently-absent daemon we then started is broker-owned; 'unknown' records nothing.
          // Attach the control-socket fingerprint so uninstall can later prove the live daemon is the same
          // instance (a user-started replacement recreates the socket and must never be stopped).
          const evidence = decideCodexDaemonOwnership(probe, true);
          if (evidence) {
            const socket = codexAppServerSocketFingerprint();
            notifyDaemonOwnership(ownershipReporter, socket ? { ...evidence, socket } : evidence);
          } else {
            notifyDaemonOwnership(ownershipReporter, null);
          }
        } else {
          notifyManagedStart(reporter, {
            detailCode: 'codex-daemon-start-exited',
            capturedOutput: `stdout:\n${stdout.read()}\nstderr:\n${stderr.read()}`,
          });
        }
      })
      .catch((error) => {
        if (_codexDaemonEnsureCancelled !== proc) {
          notifyManagedStart(reporter, {
            detailCode: 'codex-daemon-start-error',
            capturedOutput: String(error),
          });
        }
      })
      .finally(() => {
        if (_codexDaemonEnsureProcess === proc) _codexDaemonEnsureProcess = null;
        if (_codexDaemonEnsureCancelled === proc) _codexDaemonEnsureCancelled = null;
      });
  } catch (error) {
    notifyManagedStart(reporter, {
      detailCode: 'codex-daemon-start-spawn-error',
      capturedOutput: String(error),
    });
  }
}

/** Stop only the short-lived broker-spawned `daemon start` helper, never the persistent Codex daemon. */
export async function stopCodexDaemonEnsureProcess(graceMs = 1000): Promise<void> {
  const proc = _codexDaemonEnsureProcess;
  _codexDaemonEnsureProcess = null;
  if (!proc || proc.exitCode != null) return;
  _codexDaemonEnsureCancelled = proc;
  try {
    proc.kill();
    const killer = setTimeout(() => {
      try {
        proc.kill(9);
      } catch {
        /* already exited */
      }
    }, graceMs);
    await proc.exited;
    clearTimeout(killer);
  } catch {
    /* already exited */
  }
}

function truthyEnv(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
}

function codexAppServerSock(home = CODEX_HOME): string | undefined {
  const explicit = process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim();
  if (home === CODEX_HOME && explicit) return explicit;
  const socket = controlSocket(home);
  return inspectCodexRuntimeSocket(socket).state === 'absent' ? undefined : socket;
}

/** Keep an explicitly configured primary socket even while absent. */
function codexDaemonSocketPath(home: string): string {
  if (home !== CODEX_HOME) return controlSocket(home);
  const explicit = process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim();
  return explicit || DEFAULT_APP_SERVER_CONTROL_SOCK;
}

/** Identity of what sits at the socket path: a daemon that starts again binds a new file. */
function codexSocketObservationKey(path: string): string {
  return JSON.stringify(inspectCodexRuntimeSocket(path));
}

/** A daemon read that was answered but overlapped a create: unsettled, yet proof the daemon is up. */
class CodexUnsettledDaemonRead extends Error {}

function emptyCodexTuiScan(): CodexTuiScan {
  return {
    attributed: new Set(),
    unattributed: [],
    privateUnattributed: [],
    unknownUnattributed: [],
    privateThreadIds: new Set(),
    unknownThreadIds: new Set(),
    candidates: [],
    socketDiagAvailable: false,
    processScanAvailable: false,
  };
}

const readCodexNewThreadFolders = createCodexNewThreadFolderScan();

/** Async presence scan for discovery/create/open paths: the socket probe must never run a
 *  synchronous `ss` on the broker event loop (same rule as the watch poll). Shares the sync
 *  variant's TTL cache, so cached results stay consistent across both paths. */
async function codexPresenceScanAsync(home: string, sockPath?: string, fresh = false): Promise<CodexTuiScan> {
  // No daemon socket on disk is not "no evidence": terminals are scanned all the same. None of them can
  // share a daemon that does not exist, so a `--remote` one is private and a plain one unknown, and a host
  // with no Codex terminal at all proves absence. Skipping the scan refused every automatic restore.
  const sock = sockPath ?? '';
  const scan = await codexAttachedTuisAsync(sock, undefined, {
    fresh,
    macConfiguredExecutable: macConfiguredCodexExecutableIdentity(),
  });
  return readCodexNewThreadFolders(scan, sock, home, resolveBin('codex') ?? undefined);
}

/** Resolve an explicit Codex override to both the invocation path and canonical executable target.
 * `null` is deliberate evidence: an override exists but cannot be mapped safely, so macOS absence
 * must remain unknown. Linux ignores this identity and retains its existing /proc behavior. */
function macConfiguredCodexExecutableIdentity(): CodexMacConfiguredExecutable | null | undefined {
  if (process.platform !== 'darwin') return undefined;
  return resolveCodexMacConfiguredExecutable(process.env.COSYNCING_CODEX_BIN);
}

function codexPresenceFingerprint(scan: CodexTuiScan): string {
  const setKey = (values: Set<string>) => [...values].sort().join(',');
  const compact = (value?: string) => value ?? '';
  const formatCandidates = (list: Array<{ pid: number; proof: string; cwd?: string; matchCwd?: string; usesDaemonCwd?: boolean; startedAtMs?: number; threadIds?: string[] }>) =>
    list
      .map((candidate) =>
        `${candidate.pid}|${candidate.proof}|${candidate.threadIds?.slice().sort().join(',') || '-'}|${compact(candidate.cwd)}|${compact(candidate.matchCwd)}|${candidate.usesDaemonCwd ? 1 : 0}|${candidate.startedAtMs ?? ''}`,
      )
      .sort()
      .join('^');
  const formatUnattributed = (list: CodexTuiUnattributedCandidate[]) =>
    list
      .map((candidate) => `${compact(candidate.cwd)}|${candidate.usesDaemonCwd ? 1 : 0}|${candidate.startedAtMs ?? ''}`)
      .sort()
      .join('^');

  return [
    `ps:${scan.processScanAvailable ? 1 : 0}`,
    `sd:${scan.socketDiagAvailable ? 1 : 0}`,
    `a:${setKey(scan.attributed)}`,
    `p:${setKey(scan.privateThreadIds)}`,
    `u:${setKey(scan.unknownThreadIds)}`,
    `ua:${formatUnattributed(scan.unattributed)}`,
    `pu:${formatUnattributed(scan.privateUnattributed)}`,
    `uu:${formatUnattributed(scan.unknownUnattributed)}`,
    `c:${formatCandidates(scan.candidates)}`,
  ].join('|');
}

function codexActivityFingerprint(activities: Map<string, CodexThreadActivityStatus>): string {
  return [...activities]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, status]) => `${id}:${status}`)
    .join('|');
}

export function codexPresenceRequiresFullWatchReemit(previousPresenceKey: string, nextPresenceKey: string): boolean {
  return previousPresenceKey !== nextPresenceKey;
}

function sessionInfoThreadId(info: SessionInfo): string {
  if (info.nativeId) return String(info.nativeId);
  try {
    return rolloutUuid(dec(info.id));
  } catch {
    return info.id;
  }
}

/** Stable derived-row snapshots for watch diffing. Raw TUI candidate identity (PID/start time)
 * is deliberately not compared directly: a replacement process can refresh the scan without
 * changing any session's derived presence/control state. */
function sessionInfoKeys(infos: SessionInfo[]): Map<string, string> {
  return new Map(infos.map((info) => [sessionInfoThreadId(info), JSON.stringify(info) ?? '']));
}

function codexRemoteAddr(home: string): string {
  if (home !== CODEX_HOME) return `unix://${controlSocket(home)}`;
  const explicit = process.env.COSYNCING_CODEX_REMOTE_ADDR?.trim();
  if (explicit) return explicit;
  return `unix://${process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim() || DEFAULT_APP_SERVER_CONTROL_SOCK}`;
}

export function codexControlState(opts: {
  canResume: boolean;
  driveState: 'observing' | 'driving' | 'unavailable';
  /** The session is a child thread its parent agent owns ({@link codexAgentOwned}). Overrides every
   *  drive state: the capability is absent, not merely blocked by a current owner. */
  agentOwned?: boolean;
  terminalSyncActive: boolean;
  terminalSyncPresence?: SessionTerminalPresence;
  terminalSyncAction?: SessionTerminalAction;
  terminalSyncHint?: SessionInfo['terminalSyncHint'];
  syncEnabled: boolean;
  syncUnavailableReason?: string;
}): SessionControlState {
  const terminalSyncPresence = opts.terminalSyncPresence;
  const terminalSyncActive = opts.terminalSyncActive && (terminalSyncPresence === undefined || terminalSyncPresence === 'shared');
  const drive = opts.agentOwned
    ? { supported: false, state: 'unavailable' as const, reason: CODEX_AGENT_OWNED_DRIVE_REASON }
    : opts.driveState === 'driving'
      ? { supported: true, state: 'driving' as const }
      : opts.driveState === 'unavailable'
        ? { supported: false, state: 'unavailable' as const, reason: 'This Codex session is already using true terminal sync; Drive is a takeover path, not the sync path.' }
        : opts.canResume
          ? { supported: true, state: 'observing' as const }
          : { supported: false, state: 'unavailable' as const, reason: `Codex CLI is not available on PATH, so ${PRODUCT_IDENTITY.productName} cannot Drive this session.` };

  // An agent-owned child thread offers NOTHING to join, and the offer was never cosmetic: joining
  // loads the child into the managed app-server daemon — exactly the mutable live surface Drive is
  // already refused for. Overrides syncEnabled/terminalSyncActive/presence/hint alike, so no caller
  // combination can put a `codex resume --remote` command back on a child row.
  const terminalSync = opts.agentOwned
    ? {
        supported: false,
        syncAvailable: false,
        active: false,
        reason: CODEX_AGENT_OWNED_SYNC_REASON,
      }
    : opts.syncEnabled && !opts.syncUnavailableReason && opts.terminalSyncHint?.command !== ''
    ? {
        supported: true,
        // Ability is on (COSYNCING_CODEX_SYNC_SERVER=1) → the managed app-server daemon makes this
        // thread joinable now or via `codex resume --remote` (one setup step), so sync is
        // AVAILABLE (D16: the agents endpoint advertises ability; control reflects live state).
        // `active` requires per-session proof that a terminal is attached RIGHT NOW (shared proof)
        // — the loaded list alone is a one-way latch that survives every terminal exit.
        syncAvailable: true,
        active: terminalSyncActive,
        presence: terminalSyncPresence ?? (terminalSyncActive ? 'shared' : undefined),
        action: opts.terminalSyncAction,
        label: terminalSyncActive ? 'Synced with Codex terminal' : opts.terminalSyncHint?.label ?? 'Sync with Codex terminal',
        // A profile-only-provider hint carries no runnable command (empty string) — render that as
        // "nothing to copy", not an empty copy-field.
        command: terminalSyncActive ? undefined : (opts.terminalSyncHint?.command || undefined),
        note: terminalSyncActive
          ? 'A terminal is attached to this thread on the shared Codex daemon; it and the app share the same live session.'
          : opts.terminalSyncHint?.note,
      }
    : {
        supported: false,
        syncAvailable: false,
        active: false,
        presence: terminalSyncPresence,
        reason: process.platform === 'win32'
          ? 'Codex true terminal sync is not available on Windows: there is no app-server control socket for a terminal to join.'
          : opts.syncEnabled
            ? opts.syncUnavailableReason ?? opts.terminalSyncHint?.note ?? CODEX_DAEMON_UNAVAILABLE_REASON
            : 'Codex true terminal sync is disabled. Configure the standalone Codex daemon, then enable COSYNCING_CODEX_SYNC_SERVER=1.',
      };

  return { drive, terminalSync };
}

function codexTerminalSyncHint(
  threadId: string,
  cwd?: string,
  model?: string,
  provider?: string,
  profile?: string,
  home = CODEX_HOME,
  files?: CodexConfigFiles,
): SessionInfo['terminalSyncHint'] {
  const remote = codexRemoteAddr(home);
  const env = home === CODEX_HOME ? '' : `CODEX_HOME=${shellQuote(home)} `;
  const cd = cwd ? `cd ${shellQuote(cwd)} && ` : '';
  const resolvedProfile = profile ?? resolveCodexProfile(provider, model, undefined, providerOptions(home, files))?.name;
  let profileArg = resolvedProfile ? ` -p ${shellQuote(resolvedProfile)}` : '';
  // Rollouts never record the profile name, so the profile is inferred (resolveCodexProfile). When the
  // inference finds nothing but the provider is known and non-default, branch on WHERE the provider is
  // defined (resolveCodexModelProvider). Materializing the provider TABLE here is forbidden either way:
  // the hint renders on the phone and lands in shell history and `ps`, and provider entries can carry
  // bearer tokens (same rule as the thread config-injection comment in this file).
  const carriedProvider = !resolvedProfile && provider && provider !== 'openai' && provider !== 'default' ? provider : undefined;
  let carriedNote: string | undefined;
  if (carriedProvider) {
    const where = resolveCodexModelProvider(carriedProvider, providerOptions(home, files));
    if (where?.source === 'base') {
      // A `-c` value is TOML-parsed, so quote the name as a string — a provider literally named
      // `true` or `123` must not arrive as a boolean or integer.
      profileArg = ` -c ${shellQuote(`model_provider="${carriedProvider}"`)}`;
      carriedNote = ' The owning profile could not be identified, so this selects the provider by name; the daemon resolves it from base config.toml.';
    } else {
      // Profile-only (or undefined): `--remote` forwards the name only (upstream #49161) and the
      // shared daemon loads base config.toml alone, so the join would be refused outright
      // ("Model provider `x` not found" — measured on 0.160 against a daemonless app-server).
      // Explain instead of emitting a command that cannot work; Drive still works because the
      // broker injects the definition over its own stdio.
      return {
        label: 'Sync with your terminal (unavailable)',
        command: '',
        note: where
          ? `This session's provider \`${carriedProvider}\` is defined only inside the Codex profile \`${where.file}\`, which the shared Codex daemon does not load — a terminal could join only after the provider moves into base config.toml. ${PRODUCT_IDENTITY.productName} can still Drive this session.`
          : `This session's provider \`${carriedProvider}\` is not defined anywhere in this machine's Codex configuration, so no terminal can join it. ${PRODUCT_IDENTITY.productName} can still Drive this session.`,
      };
    }
  }
  // Carry the session's recorded model: a bare resume falls back to the user's default model and
  // codex warns "recorded with X but resuming with Y" (maintainer hit spark→sol drift on this hint).
  const modelArg = model ? ` -m ${shellQuote(model)}` : '';
  const baseNote = `Optional — this joins the same Codex app-server daemon as ${PRODUCT_IDENTITY.productName}. Plain Codex sessions on the same machine can auto-connect after daemon startup; use this exact command when you need manual fallback behavior.`;
  return {
    label: 'Sync with your terminal (optional)',
    command: `${cd}${env}codex${profileArg} resume --remote ${shellQuote(remote)}${modelArg} ${shellQuote(threadId)}`,
    note: carriedNote ? `${baseNote}${carriedNote}` : baseNote,
  };
}

type CodexSessionSurface = Pick<SessionInfo, 'model' | 'currentModel' | 'currentMode' | 'currentServiceTier'>;

function canonicalizePathForPresence(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function scanCandidateByProof(candidates: CodexTuiUnattributedCandidate[], cwd?: string, createdAtMs?: number, threadSource?: string): boolean {
  if (!cwd || createdAtMs === undefined) return false;
  let targetCwd: string | undefined;
  return candidates.some(
    (candidate) => {
      const folder = 'matchCwd' in candidate ? candidate.matchCwd : candidate.cwd;
      return folder !== undefined && codexCandidateBirthMatches(candidate, createdAtMs, threadSource) &&
      // Archived sessions rarely pass the birth test. Do not resolve their
      // paths (possibly on a mounted filesystem) until there is a candidate.
      canonicalizePathForPresence(folder) === (targetCwd ??= canonicalizePathForPresence(cwd));
    },
  );
}

/** Classify live terminal evidence for one thread from a scan bucket.
 *  Ordering is intentionally strict:
 *  - shared beats private / unknown
 *  - private beats unknown
 *  - absent is only returned when /proc evidence exists and nothing matches.
 */
export function classifyCodexTerminalPresence(
  scan: CodexTuiScan,
  threadId: string,
  cwd?: string,
  createdAtMs?: number,
  threadSource?: string,
): SessionTerminalPresence {
  if (!scan.processScanAvailable) return 'unknown';
  const canonicalThreadId = threadId.toLowerCase();
  const isUnattributedCandidate = (candidate: { threadIds?: string[] }) => !(candidate.threadIds && candidate.threadIds.length);

  if (scan.source === 'darwin') {
    const matchingCandidates = scan.candidates.filter((candidate) => {
      if (candidate.threadIds?.some((id) => id.toLowerCase() === canonicalThreadId)) return true;
      if (candidate.threadIds?.length) return false;
      return scanCandidateByProof([candidate], cwd, createdAtMs, threadSource);
    });
    // One stable process identity is required for positive macOS ownership. Multiple matches could
    // be duplicate launchers, PID churn, or competing owners, so automatic restore must not guess.
    // Multiple proven shared new-thread terminals are enough for a badge, not an exclusive owner.
    // Preserve the existing ambiguity refusal for every other macOS matching path.
    if (matchingCandidates.length > 1 && !matchingCandidates.every((candidate) =>
      candidate.proof === 'shared' && candidate.usesDaemonCwd)) return 'unknown';
    if (matchingCandidates.some((candidate) => !candidate.startToken || !candidate.argv?.length
      || !candidate.cwd || !candidate.socketPaths)) return 'unknown';
  }

  const sharedEvidence =
    scan.attributed.has(canonicalThreadId) ||
    scanCandidateByProof(scan.unattributed, cwd, createdAtMs, threadSource) ||
    scanCandidateByProof(
      scan.candidates
        .filter((candidate) => candidate.proof === 'shared' && isUnattributedCandidate(candidate)),
      cwd,
      createdAtMs,
      threadSource,
    );
  if (sharedEvidence) return 'shared';

  const privateEvidence =
    scan.privateThreadIds.has(canonicalThreadId) ||
    scanCandidateByProof(scan.privateUnattributed, cwd, createdAtMs, threadSource) ||
    scanCandidateByProof(
      scan.candidates
        .filter((candidate) => candidate.proof === 'private' && isUnattributedCandidate(candidate)),
      cwd,
      createdAtMs,
      threadSource,
    );
  if (privateEvidence) return 'private';

  const unknownEvidence =
    scan.unknownThreadIds.has(canonicalThreadId) ||
    scanCandidateByProof(scan.unknownUnattributed, cwd, createdAtMs, threadSource) ||
    scanCandidateByProof(
      scan.candidates
        .filter((candidate) => candidate.proof === 'unknown' && isUnattributedCandidate(candidate)),
      cwd,
      createdAtMs,
      threadSource,
    );

  return unknownEvidence ? 'unknown' : 'absent';
}

/** Qualify durable rollout Working evidence with a current owner.
 *
 * An unmatched task_started is necessary lifecycle evidence, but it is not sufficient forever: a
 * killed TUI can leave that final record behind. For daemon-loaded threads, point-in-time
 * `thread/read` activity outranks the sticky loaded-id set. Other normal threads become Idle only
 * when a successful process scan proves no terminal owns them. Unknown evidence fails open to the
 * durable rollout status. Agent-owned child rollouts qualify through their parent owner because
 * they do not have a separate TUI.
 */
export interface CodexRolloutQualificationContext {
  liveLoaded: boolean;
  nativeActivity?: CodexThreadActivityStatus;
  terminalPresence: SessionTerminalPresence;
  agentOwned: boolean;
  parentLiveLoaded?: boolean;
  parentNativeActivity?: CodexThreadActivityStatus;
  parentTerminalPresence?: SessionTerminalPresence;
}

/**
 * The qualification context for one thread from one set of probe results. A probe that failed is
 * `undefined` and becomes an explicit unknown rather than a false negative: a failed daemon probe
 * cannot prove idle (either one failing makes the whole daemon side unprovable, since "not loaded"
 * from a failed probe would fabricate an absent owner), and a failed presence scan cannot prove no
 * terminal owns the rollout.
 */
export function codexQualificationFromEvidence(
  target: CodexQualificationTarget,
  ids: Set<string> | undefined,
  activities: Map<string, CodexThreadActivityStatus> | undefined,
  scan: CodexTuiScan | undefined,
): CodexRolloutQualificationContext {
  const daemon = ids !== undefined && activities !== undefined ? { ids, activities } : undefined;
  const presence = (threadId: string): SessionTerminalPresence => scan
    ? classifyCodexTerminalPresence(scan, threadId, target.cwd, target.createdAtMs, target.threadSource)
    : 'unknown';
  return {
    liveLoaded: daemon?.ids.has(target.threadId) ?? false,
    nativeActivity: daemon ? daemon.activities.get(target.threadId) : 'unknown',
    terminalPresence: presence(target.threadId),
    agentOwned: target.agentOwned,
    ...(target.parentThreadId
      ? {
          parentLiveLoaded: daemon?.ids.has(target.parentThreadId) ?? false,
          parentNativeActivity: daemon ? daemon.activities.get(target.parentThreadId) : 'unknown',
          parentTerminalPresence: presence(target.parentThreadId),
        }
      : {}),
  };
}

export function qualifyCodexRolloutStatus(
  rawStatus: 'working' | 'idle',
  opts: CodexRolloutQualificationContext,
): 'working' | 'needs-input' | 'idle' {
  if (opts.agentOwned) {
    if (opts.nativeActivity === 'idle') {
      // Daemon idle for the child retires only a turn no terminal could own. The child has no TUI
      // of its own; the PARENT's terminal is the possible owner, and the daemon cannot see a turn
      // that terminal is running — they are different processes (round-3 rule (b): owner absence,
      // not daemon idleness, retires an open turn). Undefined parent presence is unproven absence
      // and therefore a possible owner.
      if (rawStatus !== 'working') return 'idle';
      return opts.parentTerminalPresence === 'absent' ? 'idle' : 'working';
    }
    if (opts.nativeActivity === 'working' || opts.nativeActivity === 'needs-input') return 'working';
    if (rawStatus !== 'working') return 'idle';
    if (opts.parentNativeActivity === 'idle') {
      return opts.parentTerminalPresence === 'absent' ? 'idle' : 'working';
    }
    if (opts.parentNativeActivity === 'working' || opts.parentNativeActivity === 'needs-input') return 'working';
    if (opts.parentLiveLoaded) return 'working';
    if (opts.parentTerminalPresence === 'absent') return 'idle';
    return 'working';
  }
  if (opts.nativeActivity === 'idle') {
    // Same rule for a session's own terminal: an exact daemon idle is authoritative for the
    // daemon's turn, never for one a PRESENT terminal may be running. With no open turn the idle
    // stands as before; with one, only proven owner absence retires it.
    if (rawStatus !== 'working') return 'idle';
    return opts.terminalPresence === 'absent' ? 'idle' : 'working';
  }
  if (opts.nativeActivity === 'needs-input') return 'needs-input';
  if (opts.nativeActivity === 'working') return 'working';
  if (rawStatus !== 'working') return 'idle';
  // Unknown is an explicit failed thread/read and therefore cannot retire durable evidence. A
  // missing activity on a loaded thread is the legacy injected-test seam and follows the same rule.
  if (opts.nativeActivity === 'unknown' || opts.liveLoaded) return 'working';
  return opts.terminalPresence === 'absent' ? 'idle' : 'working';
}

export function codexRolloutLaunchSurface(meta: any): SessionLaunchSurface {
  const raw = typeof meta?.originator === 'string' ? meta.originator.toLowerCase() : '';
  if (raw === 'codex-tui' || raw === 'codex_tui' || raw === 'codex_cli_rs') return 'terminal';
  if (raw === 'codex_vscode') return 'ide';
  if (raw === 'cosyncing' || raw === 'cosyncing' || raw.startsWith('cosyncing-') || raw.startsWith('cosyncing-')) return 'app';
  return 'unknown';
}

function codexSessionSurface(path: string, meta: any, home: string, files?: CodexConfigFiles): CodexSessionSurface {
  const firstContext = readRolloutTurnContext(path, 'head');
  const lastContext = readRolloutTurnContext(path, 'tail');
  const candidates = [lastContext, firstContext, meta, lastContext?.config, firstContext?.config, meta?.config, meta?.settings].filter(Boolean);
  const modelID = firstMetadataString(candidates, ['model', 'modelID', 'modelId', 'model_id', 'modelName', 'model_name']);
  const providerID = firstMetadataString(candidates, ['modelProvider', 'model_provider', 'providerID', 'providerId', 'provider_id', 'provider']);
  const reasoningEffort = firstMetadataString(candidates, ['reasoningEffort', 'reasoning_effort', 'model_reasoning_effort', 'effort']);
  const approvalPolicy = firstDefinedMetadata(candidates, ['approvalPolicy', 'approval_policy']);
  const approvalsReviewer = firstDefinedMetadata(candidates, ['approvalsReviewer', 'approvals_reviewer']);
  const sandboxPolicy = firstDefinedMetadata(candidates, ['sandboxPolicy', 'sandbox_policy', 'sandbox']);
  const explicitMode = firstMetadataString(candidates, ['currentMode', 'permissionMode', 'permission_mode']);
  const surface: CodexSessionSurface = {};
  if (modelID) surface.model = modelID;
  if (modelID && providerID) {
    const profile = resolveCodexProfile(providerID, modelID, undefined, providerOptions(home, files))?.name;
    surface.currentModel = { providerID, modelID, ...(profile ? { variant: profile } : {}) };
    if (reasoningEffort) surface.currentModel.reasoningEffort = reasoningEffort;
  }
  if (approvalPolicy !== undefined || approvalsReviewer !== undefined || sandboxPolicy !== undefined) {
    surface.currentMode = codexModeFromSettings(approvalPolicy, approvalsReviewer, sandboxPolicy);
  } else if (explicitMode) surface.currentMode = explicitMode;
  // Only the newest record: an older speed is not the one the thread runs at now.
  const serviceTier = firstMetadataString([lastContext], ['service_tier', 'serviceTier']);
  if (serviceTier) surface.currentServiceTier = serviceTier;
  return surface;
}

function codexCurrentModelFromNative(value: any, home: string, fallbackProvider?: string): SessionInfo['currentModel'] | undefined {
  const candidates = [value, value?.threadSettings, value?.turn, value?.thread, value?.status, value?.config, value?.settings].filter(Boolean);
  const modelID = firstMetadataString(candidates, ['model', 'modelID', 'modelId', 'model_id', 'modelName', 'model_name']);
  if (!modelID) return undefined;
  const providerID =
    firstMetadataString(candidates, ['modelProvider', 'model_provider', 'providerID', 'providerId', 'provider_id', 'provider']) ??
    fallbackProvider;
  if (!providerID) return undefined;
  const reasoningEffort = firstMetadataString(candidates, ['reasoningEffort', 'reasoning_effort', 'model_reasoning_effort', 'effort']);
  const profile = resolveCodexProfile(providerID, modelID, undefined, providerOptions(home))?.name;
  return {
    providerID,
    modelID,
    ...(profile ? { variant: profile } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function firstMetadataString(candidates: any[], keys: string[]): string | undefined {
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
  }
  return undefined;
}

function firstDefinedMetadata(candidates: any[], keys: string[]): unknown {
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
    }
  }
  return undefined;
}

function readRolloutTurnContext(path: string, side: 'head' | 'tail'): any | undefined {
  const st = statSafe(path);
  if (!st?.size) return undefined;
  const length = Math.min(st.size, ROLLOUT_SURFACE_SCAN_BYTES);
  const offset = side === 'tail' ? Math.max(0, st.size - length) : 0;
  let latest: any | undefined;
  let serviceTier: unknown;
  try {
    for (const raw of splitRolloutLines(readBytesFrom(path, offset, length).toString('utf8'))) {
      const line = parseLineOrNull(raw);
      if (line?.type === 'turn_context' && line.payload && typeof line.payload === 'object') latest = line.payload;
      // The turn context carries no speed; the settings record beside it does.
      else if (line?.type === 'event_msg' && line.payload?.type === 'thread_settings_applied') {
        serviceTier = line.payload.thread_settings?.service_tier;
      }
    }
  } catch {
    return undefined;
  }
  return latest && typeof serviceTier === 'string' ? { ...latest, service_tier: serviceTier } : latest;
}

function codexCurrentModelOption(current: NonNullable<SessionInfo['currentModel']>, label?: string): ModelOption {
  const option: ModelOption = {
    providerID: current.providerID,
    modelID: current.modelID,
    label: label || current.modelID,
  };
  if (current.variant) option.variant = current.variant;
  if (current.reasoningEffort) {
    option.reasoningEfforts = [{ effort: current.reasoningEffort, label: reasoningEffortLabel(current.reasoningEffort) }];
    option.defaultReasoningEffort = current.reasoningEffort;
  }
  return option;
}

function codexModeOption(value: string): ModeOption {
  return (
    CODEX_PERMISSION_MODES.find((m) => m.value === value) ?? {
      value,
      label: value,
      category: 'custom',
      description: 'Native Codex permission mode recovered from rollout metadata.',
    }
  );
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_/:=.,@%+\-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

type CodexRpc = <R = any>(method: string, params: unknown, timeoutMs?: number) => Promise<R>;
const CODEX_DAEMON_UNAVAILABLE_REASON = 'The shared Codex daemon is not running or reachable. Start it to enable terminal sync; the app can still Drive privately.';

function codexSharedProviderReason(providerID?: string, home = CODEX_HOME, files?: CodexConfigFiles): string | undefined {
  const provider = providerID ?? codexDefaultProvider(providerOptions(home, files));
  if (provider === 'openai' || provider === 'default') return undefined;
  const resolution = resolveCodexModelProvider(provider, providerOptions(home, files));
  if (resolution?.source === 'base') return undefined;
  return `Provider ${provider} ${resolution ? `is defined only in ${resolution.file}. Define it` : 'must be defined'} in base config.toml and restart Codex to enable terminal sync; the app can still Drive privately.`;
}

function unavailableCodexSyncHint(hint: SessionInfo['terminalSyncHint'], reason?: string): SessionInfo['terminalSyncHint'] {
  return hint && reason
    ? { label: 'Sync with your terminal (unavailable)', command: '', note: reason }
    : hint;
}

async function withCodexDaemonRpc<T>(
  sock: string,
  fn: (rpc: <R = any>(method: string, params: unknown, timeoutMs?: number) => Promise<R>) => Promise<T>,
  defaultTimeoutMs = 1500,
): Promise<T> {
  const pending = new Map<string, PendingRpc>();
  let reqId = 0;
  let transport: CodexUnixSocketTransport | undefined;
  const write = (obj: unknown) => {
    transport?.write(obj);
  };
  const rpc = <T = any>(method: string, params: unknown, timeoutMs = defaultTimeoutMs): Promise<T> => {
    const id = ++reqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(String(id))) reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      pending.set(String(id), { resolve, reject, timer });
      write({ id, method, params });
    });
  };
  transport = new CodexUnixSocketTransport(sock, (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.id == null || (!('result' in msg) && !('error' in msg))) return;
    const p = pending.get(String(msg.id));
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(String(msg.id));
    msg.error ? p.reject(new Error(String(msg.error?.message ?? msg.error))) : p.resolve(msg.result);
  });

  try {
    await transport.connect();
    await rpc('initialize', {
      clientInfo: brokerClientInfo(),
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    write({ method: 'initialized', params: {} });
    return await fn(rpc);
  } finally {
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
    transport.close();
  }
}

async function loadedCodexThreadIds(rpc: <R = any>(method: string, params: unknown, timeoutMs?: number) => Promise<R>): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | null | undefined = null;
  do {
    const page: any = await rpc('thread/loaded/list', { cursor, limit: 200 });
    for (const id of page?.data ?? []) ids.add(String(id));
    cursor = page?.nextCursor ?? null;
  } while (cursor);
  return ids;
}

export async function queryCodexLoadedThreadIds(rpcTimeoutMs?: number, home = CODEX_HOME): Promise<Set<string>> {
  const sock = codexAppServerSock(home);
  if (!sock) return new Set();
  return withCodexDaemonRpc(sock, loadedCodexThreadIds, rpcTimeoutMs);
}

/** Safety-critical form used before automatic daemon restart: socket absence is unknown, never idle. */
export async function queryCodexLoadedThreadIdsStrict(): Promise<Set<string>> {
  if (!codexAppServerSock()) throw new Error('Codex managed daemon socket is unavailable.');
  return queryCodexLoadedThreadIds();
}

export type CodexThreadActivityStatus = 'idle' | 'working' | 'needs-input' | 'unknown';
export interface CodexLoadedThreadActivity {
  id: string;
  status: CodexThreadActivityStatus;
  detail?: string;
}

/** Map the native v2 `thread/read` status; waiting flags are stronger than generic active. */
export function codexThreadActivityFromNative(id: string, response: any): CodexLoadedThreadActivity {
  const native = response?.thread?.status;
  const type = typeof native?.type === 'string' ? native.type : '';
  if (type === 'idle') return { id, status: 'idle' };
  if (type === 'active') {
    const flags = Array.isArray(native.activeFlags) ? native.activeFlags.map(String) : [];
    if (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput')) {
      return { id, status: 'needs-input', detail: flags.join(', ') };
    }
    return { id, status: 'working' };
  }
  return { id, status: 'unknown', detail: type ? `native status: ${type}` : 'thread/read returned no native status' };
}

/**
 * Safety-critical native activity probe for every daemon-loaded thread.
 * `thread/read` is point-in-time native state, so no rollout recency/staleness heuristic is involved.
 * Individual read failures remain visible unknown blockers instead of collapsing the whole list.
 */
export async function queryCodexLoadedThreadActivitiesStrict(rpcTimeoutMs?: number, home = CODEX_HOME): Promise<CodexLoadedThreadActivity[]> {
  const sock = codexAppServerSock(home);
  if (!sock) throw new Error('Codex managed daemon socket is unavailable.');
  return withCodexDaemonRpc(sock, async (rpc) => {
    const ids = [...await loadedCodexThreadIds(rpc)];
    if (ids.length > CODEX_LOADED_ACTIVITY_MAX) {
      throw new Error(`Codex loaded-thread activity exceeds the ${CODEX_LOADED_ACTIVITY_MAX}-thread bound.`);
    }
    return Promise.all(ids.map(async (id) => {
      try {
        const response = await rpc('thread/read', { threadId: id, includeTurns: false }, 1500);
        return codexThreadActivityFromNative(id, response);
      } catch (error) {
        return {
          id,
          status: 'unknown' as const,
          detail: `thread/read failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }));
  }, rpcTimeoutMs);
}

export interface CodexDaemonVersion {
  status: string;
  cliVersion: string;
  appServerVersion: string;
  socketPath?: string;
  /** Present when the Codex CLI recognizes the running daemon as one it manages. */
  backend?: string;
  /** Additive daemon identity exposed by newer Codex CLIs. */
  pid?: number;
}

export class CodexUnmanagedDaemonError extends Error {
  constructor() {
    super('The running Codex app server is not managed by the Codex daemon command. Run `cosyncing setup` to review and migrate this legacy process before retrying.');
    this.name = 'CodexUnmanagedDaemonError';
  }
}

export function codexDaemonIsManaged(version: CodexDaemonVersion | undefined): boolean {
  return version?.status === 'running' && typeof version.backend === 'string' && version.backend.trim().length > 0;
}

export interface LegacyCodexDaemonProcess {
  state: 'detected';
  pid: number;
  start: string;
  boot: string;
  executable: string;
  /** Exact current Codex CLI selected by setup; takeover never falls back to the host PATH. */
  managerExecutable: string;
  argv: string[];
  socketPath: string;
}

export type LegacyCodexDaemonInspection = LegacyCodexDaemonProcess | {
  state: 'unproven';
  detail: string;
};

const legacyCodexProcessProvider = new HostProcessProvider();

function linuxUnixListenerPid(socketPath: string): number | undefined {
  const ss = Bun.which('ss');
  if (!ss) return undefined;
  const result = Bun.spawnSync([ss, '-xlpH'], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env }, timeout: 5_000,
  });
  if (result.exitCode !== 0) return undefined;
  const matches = new Set<number>();
  for (const line of new TextDecoder().decode(result.stdout).split('\n')) {
    if (!line.split(/\s+/).includes(socketPath)) continue;
    for (const match of line.matchAll(/\bpid=(\d+)\b/g)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && pid > 0) matches.add(pid);
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

function readLegacyCodexProcess(
  pid: number,
  socketPath: string,
  expectedExecutable: string,
): LegacyCodexDaemonProcess | undefined {
  if (process.platform !== 'linux' || pid === process.pid) return undefined;
  const live = legacyCodexProcessProvider.liveProcess(pid, { fresh: true });
  if (live.state !== 'running') return undefined;
  let executable: string;
  let argv: string[];
  try {
    if (typeof process.getuid !== 'function' || lstatSync(`/proc/${pid}`).uid !== process.getuid()) return undefined;
    executable = realpathSync(`/proc/${pid}/exe`);
    argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((part) => part.length > 0);
  } catch {
    return undefined;
  }
  let resolvedExpected: string;
  try { resolvedExpected = realpathSync(expectedExecutable); } catch { return undefined; }
  // Updates retarget `standalone/current` before setup migrates the still-running previous release. Accept
  // only another versioned binary under the same trusted `standalone/releases` root; an arbitrary binary
  // with the same name is not enough.
  const sameExecutable = executable === resolvedExpected;
  const executableRelease = dirname(dirname(executable));
  const expectedRelease = dirname(dirname(resolvedExpected));
  const sameStandaloneReleaseRoot = dirname(executableRelease) === dirname(expectedRelease)
    && basename(executable) === basename(resolvedExpected)
    && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9._-]+)?$/.test(basename(executableRelease));
  if (!sameExecutable && !sameStandaloneReleaseRoot) return undefined;
  // This is intentionally the exact argv emitted by the legacy cosyncing launch path. A daemon with extra
  // or reordered arguments may be legitimate, but setup has no proof it owns that variant and preserves it.
  if (JSON.stringify(argv.slice(1)) !== JSON.stringify(['app-server', '--remote-control', '--listen', 'unix://'])) {
    return undefined;
  }
  return {
    state: 'detected',
    pid,
    start: live.identity.start,
    boot: live.identity.boot,
    executable,
    managerExecutable: resolvedExpected,
    argv,
    socketPath,
  };
}

/** Read-only proof for the one legacy direct-launch shape cosyncing used before managed daemon startup. */
export async function inspectLegacyCodexDaemon(options: {
  codexBin?: string;
} = {}): Promise<LegacyCodexDaemonInspection | undefined> {
  const codexBin = options.codexBin?.trim();
  if (!codexBin) return undefined;
  const version = await readCodexDaemonVersion(codexBin);
  if (!version || version.status !== 'running' || codexDaemonIsManaged(version)) return undefined;
  if (process.platform !== 'linux') {
    return { state: 'unproven', detail: 'Automatic legacy Codex daemon migration is not supported on this host.' };
  }
  const socketPath = version.socketPath?.trim() || DEFAULT_APP_SERVER_CONTROL_SOCK;
  const pid = linuxUnixListenerPid(socketPath);
  if (!pid) return { state: 'unproven', detail: 'The Codex control-socket owner could not be identified uniquely.' };
  return readLegacyCodexProcess(pid, socketPath, codexBin)
    ?? { state: 'unproven', detail: 'The Codex process identity or exact legacy launch arguments could not be proven.' };
}

function sameLegacyCodexProcess(expected: LegacyCodexDaemonProcess): boolean {
  const current = readLegacyCodexProcess(
    expected.pid,
    expected.socketPath,
    expected.managerExecutable,
  );
  return !!current
    && current.start === expected.start
    && current.boot === expected.boot
    && current.executable === expected.executable
    && current.managerExecutable === expected.managerExecutable
    && JSON.stringify(current.argv) === JSON.stringify(expected.argv)
    && linuxUnixListenerPid(expected.socketPath) === expected.pid;
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    const live = legacyCodexProcessProvider.liveProcess(pid, { fresh: true });
    if (live.state === 'absent') return true;
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  } while (true);
}

/** Confirmed setup-only takeover. Re-proves PID/start/boot/executable/argv/socket immediately before signals. */
export async function migrateLegacyCodexDaemon(
  expected: LegacyCodexDaemonProcess,
): Promise<CodexDaemonOwnershipEvidence> {
  if (!sameLegacyCodexProcess(expected)) {
    throw new Error('The legacy Codex daemon changed after confirmation; no process was signalled.');
  }
  process.kill(expected.pid, 'SIGTERM');
  if (!await waitForProcessExit(expected.pid, 5_000)) {
    if (!sameLegacyCodexProcess(expected)) {
      throw new Error('The legacy Codex daemon identity changed while stopping; takeover was abandoned.');
    }
    process.kill(expected.pid, 'SIGKILL');
    if (!await waitForProcessExit(expected.pid, 5_000)) {
      throw new Error('The confirmed legacy Codex daemon did not stop.');
    }
  }
  const started = await runCodexDaemonCommand('start', 30_000, expected.managerExecutable);
  if (started.code !== 0) throw new Error(daemonCommandFailure('start', started));
  const version = await waitForCodexDaemon(codexDaemonIsManaged, 15_000, expected.managerExecutable);
  if (!codexDaemonIsManaged(version)) throw new Error('The managed Codex daemon did not start after legacy takeover.');
  const socket = codexAppServerSocketFingerprint(expected.socketPath);
  if (!socket) throw new Error('The managed Codex daemon started, but its control socket could not be fingerprinted.');
  return { startedByBroker: true, socket };
}

export interface CodexConfigFreshness {
  changed: boolean;
  detail: string;
  /** Internal content identity used to distinguish pending config occurrences. */
  fingerprint: string;
}

export interface CodexConfigFreshnessProbe {
  inspect(version: CodexDaemonVersion): Promise<CodexConfigFreshness>;
}

/** ENOENT check that survives minification (no `error.code` narrowing dependency). */
function isEnoent(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error
    && String((error as { code?: unknown }).code ?? '') === 'ENOENT';
}

/** Content fingerprint of a single file: `file:<sha256>` + its mtime, or `absent`/0 when missing. */
function fileFingerprint(path: string): { value: string; mtimeMs: number } {
  try {
    const contents = readFileSync(path);
    return { value: `file:${createHash('sha256').update(contents).digest('hex')}`, mtimeMs: statSync(path).mtimeMs };
  } catch (error) {
    if (isEnoent(error)) return { value: 'absent', mtimeMs: 0 };
    throw error;
  }
}

/** Content+structure fingerprint of a directory tree: sorted (relative-path → content-hash) over every
 *  regular file, so any add, remove, rename, or edit changes the value. mtimeMs is the newest across the
 *  dir itself (add/remove/rename) and its files (content edits). Bounded by depth + a file budget so a
 *  pathological tree can't stall the probe; symlinks are skipped (no loop risk). `absent`/0 when missing. */
function dirFingerprint(root: string, depth = 6, budget = { files: 2000 }): { value: string; mtimeMs: number } {
  let newest: number;
  try {
    newest = statSync(root).mtimeMs;
  } catch (error) {
    if (isEnoent(error)) return { value: 'absent', mtimeMs: 0 };
    throw error;
  }
  const files: Array<{ rel: string; hash: string }> = [];
  const walk = (dir: string, rel: string, remaining: number): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (budget.files <= 0) break;
        const child = join(dir, entry.name);
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        try {
          if (entry.isDirectory()) {
            if (remaining > 0) {
              newest = Math.max(newest, statSync(child).mtimeMs); // subdir mtime catches add/remove/rename inside it
              walk(child, childRel, remaining - 1);
            }
          } else if (entry.isFile()) {
            budget.files -= 1;
            const contents = readFileSync(child);
            files.push({ rel: childRel, hash: createHash('sha256').update(contents).digest('hex') });
            newest = Math.max(newest, statSync(child).mtimeMs);
          }
        } catch {
          /* raced: the entry vanished between readdir and stat — ignore */
        }
      }
    } catch {
      /* unreadable subtree — ignore */
    }
  };
  walk(root, '', depth);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const combined = createHash('sha256');
  for (const file of files) combined.update(`${file.rel}\0${file.hash}\n`);
  return { value: `dir:${files.length}:${combined.digest('hex')}`, mtimeMs: newest };
}

/**
 * Tracks the daemon-owned Codex user config + agent definitions without exposing their contents.
 *
 * Watches `$CODEX_HOME/config.toml` AND `$CODEX_HOME/agents/` (custom subagent `.toml` defs): both are the
 * one global daemon layer, and the app-server daemon reads them at startup, so an edit needs a daemon
 * restart to take effect. A combined content fingerprint catches edits, replacement, and deletion while
 * this broker is running. On broker startup, the newest config/agent mtime vs the socket mtime establishes
 * whether the existing independently-managed daemon predates them. A new socket generation clears drift
 * after a daemon restart. Project `.codex/config.toml` and per-run profile overlays stay OUT of this
 * shared-daemon detector; they are selected per cwd/invocation rather than being one global daemon layer.
 */
export function createCodexConfigFreshnessProbe(options: {
  configPath?: string;
  socketPath?: string;
  agentsDir?: string;
} = {}): CodexConfigFreshnessProbe {
  const configPath = options.configPath ?? join(CODEX_HOME, 'config.toml');
  const agentsDir = options.agentsDir ?? join(dirname(configPath), 'agents');
  let generation: string | undefined;
  let baselineFingerprint: string | undefined;
  let generationStartedStale = false;

  const fingerprint = (): { value: string; mtimeMs: number } => {
    const config = fileFingerprint(configPath);
    const agents = dirFingerprint(agentsDir);
    return {
      value: `config:${config.value}|agents:${agents.value}`,
      mtimeMs: Math.max(config.mtimeMs, agents.mtimeMs),
    };
  };

  return {
    async inspect(version) {
      const current = fingerprint();
      const daemonSocketPath = options.socketPath ?? version.socketPath ?? DEFAULT_APP_SERVER_CONTROL_SOCK;
      const socketStat = statSync(daemonSocketPath);
      const nextGeneration = `${socketStat.dev}:${socketStat.ino}:${socketStat.mtimeMs}`;
      if (nextGeneration !== generation) {
        generation = nextGeneration;
        baselineFingerprint = current.value;
        generationStartedStale = current.mtimeMs > socketStat.mtimeMs;
      }
      const changed = generationStartedStale || current.value !== baselineFingerprint;
      return {
        changed,
        fingerprint: current.value,
        detail: changed
          ? 'Codex user configuration or agent definitions changed after this daemon started.'
          : 'Codex user configuration and agent definitions match this daemon generation.',
      };
    },
  };
}

export function parseCodexDaemonVersionOutput(output: string): CodexDaemonVersion | undefined {
  try {
    const value = JSON.parse(output);
    if (!value || typeof value !== 'object') return undefined;
    const cliVersion = typeof value.cliVersion === 'string' ? value.cliVersion.trim() : '';
    const appServerVersion = typeof value.appServerVersion === 'string' ? value.appServerVersion.trim() : '';
    if (!cliVersion || !appServerVersion) return undefined;
    return {
      status: typeof value.status === 'string' ? value.status : 'unknown',
      cliVersion,
      appServerVersion,
      ...(typeof value.socketPath === 'string' ? { socketPath: value.socketPath } : {}),
      ...(typeof value.backend === 'string' && value.backend.trim() ? { backend: value.backend.trim() } : {}),
      ...(Number.isSafeInteger(value.pid) && value.pid > 0 ? { pid: value.pid } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function runCodexDaemonCommand(
  command: 'version' | 'restart' | 'stop' | 'start',
  timeoutMs: number,
  binOverride?: string,
  args: readonly string[] = [],
): Promise<CodexDaemonCommandResult> {
  const bin = binOverride?.trim() || resolveBin('codex');
  if (!bin) throw new Error('Codex CLI is not available on PATH.');
  const proc = spawnCodex(bin, ['app-server', 'daemon', command, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
    cwd: homedir(),
  });
  const stdout = boundedStreamCapture(proc.stdout);
  const stderr = boundedStreamCapture(proc.stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // This is the short-lived lifecycle CLI, never the independently running daemon. SIGTERM can
    // itself enter Codex's graceful drain and leave this supposedly bounded command hung forever.
    try { proc.kill('SIGKILL'); } catch { /* already exited */ }
  }, timeoutMs);
  try {
    const code = await proc.exited;
    // A detached child can inherit a pipe. Reading until EOF must not defeat the command deadline.
    await Promise.race([Promise.all([stdout.done, stderr.done]), new Promise((resolve) => setTimeout(resolve, 100))]);
    return { code: timedOut ? -1 : code, stdout: stdout.read(), stderr: stderr.read(), timedOut };
  } finally {
    clearTimeout(timer);
    stdout.cancel();
    stderr.cancel();
  }
}

/** Read-only native probe. A stopped daemon returns undefined; this command does not start it. */
export async function readCodexDaemonVersion(binOverride?: string): Promise<CodexDaemonVersion | undefined> {
  const bin = binOverride?.trim() || resolveBin('codex');
  if (!bin) return undefined;
  const result = await runCodexDaemonCommand('version', 5000, bin);
  return result.code === 0 ? parseCodexDaemonVersionOutput(result.stdout.trim()) : undefined;
}

export interface CodexDaemonHealth {
  state: 'absent' | 'running' | 'unknown';
  installedVersion?: string;
  runningVersion?: string;
  detail: string;
}

/** A standalone install names its release in the executable path (`…/releases/<version>-<target>/bin/codex`). */
function codexReleaseVersionFromPath(path: string): string | undefined {
  return path.match(/[/\\]releases[/\\](\d+\.\d+\.\d+)(?:-[^/\\]+)?[/\\]bin[/\\]codex(?:\.exe)?$/)?.[1];
}

/** The installed release without running Codex; `undefined` for installs whose path names none (npm). */
function codexInstalledVersion(bin: string | null = resolveBin('codex')): string | undefined {
  if (!bin) return undefined;
  try { return codexReleaseVersionFromPath(realpathSync(bin)); } catch { return undefined; }
}

/** Retain independently observed versions and orphan ownership when the control RPC stops answering. */
export function inspectCodexDaemonHealth(): CodexDaemonHealth {
  const bin = resolveBin('codex');
  if (!bin) return { state: 'absent', detail: 'Codex CLI is not installed.' };
  const versionFromPath = codexReleaseVersionFromPath;
  const installedVersion = codexInstalledVersion(bin);
  const external = process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim();
  if (external && resolve(external) !== resolve(DEFAULT_APP_SERVER_CONTROL_SOCK)) {
    return { state: 'unknown', installedVersion, detail: 'An external Codex app server is configured; cosyncing cannot recover its daemon.' };
  }
  const daemon = readCodexDaemonProcess(CODEX_HOME, bin);
  return {
    state: daemon.state,
    installedVersion,
    ...(daemon.state === 'running' ? { runningVersion: versionFromPath(daemon.process.executable) } : {}),
    detail: daemon.state === 'running'
      ? `Codex daemon pid=${daemon.process.pid} is still running but its control endpoint is unavailable. Use Restart to recover the daemon and release its session locks.`
      : daemon.state === 'unknown' ? daemon.detail : 'Codex managed daemon is not running.',
  };
}

/** Read-only change marker for the daemon PID receipts a restart would verify (no process inspection). */
export function readCodexDaemonReceiptFingerprint(): string {
  return codexDaemonReceiptFingerprint(CODEX_HOME);
}

function codexRestartVerifyMs(): number {
  const configured = Number(process.env.COSYNCING_CODEX_DAEMON_RESTART_VERIFY_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 2_000;
}

async function waitForCodexDaemon(
  predicate: (version: CodexDaemonVersion | undefined) => boolean,
  timeoutMs: number,
  binOverride?: string,
): Promise<CodexDaemonVersion | undefined> {
  const deadline = Date.now() + timeoutMs;
  let version: CodexDaemonVersion | undefined;
  do {
    version = await readCodexDaemonVersion(binOverride);
    if (predicate(version)) return version;
    if (Date.now() >= deadline) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  } while (true);
  return version;
}

function daemonCommandFailure(command: string, result: { code: number; stdout: string; stderr: string }): string {
  return result.stderr.trim() || result.stdout.trim() || `codex daemon ${command} exited ${result.code}`;
}

/** Explicit lifecycle mutation used only after the idle-only gate or a confirmed manual action. */
let codexRestartInFlight: Promise<void> | undefined;

export function restartCodexDaemon(options: CodexRestartOptions = {}): Promise<void> {
  if (codexRestartInFlight) return codexRestartInFlight;
  const operation = restartCodexDaemonOnce(options);
  codexRestartInFlight = operation;
  void operation.finally(() => { if (codexRestartInFlight === operation) codexRestartInFlight = undefined; }).catch(() => {});
  return operation;
}

async function restartCodexDaemonOnce(options: CodexRestartOptions): Promise<void> {
  const bin = resolveBin('codex');
  if (!bin) throw new Error('Codex CLI is not available on PATH.');
  const external = process.env.COSYNCING_CODEX_APP_SERVER_SOCK?.trim();
  if (external && resolve(external) !== resolve(DEFAULT_APP_SERVER_CONTROL_SOCK)) {
    throw new Error('An external Codex app server is configured; its lifecycle is not managed by cosyncing.');
  }
  const before = await readCodexDaemonVersion();
  // An older directly-launched app server answers the daemon status probe but rejects every managed
  // lifecycle command. Do not disguise that state as a failed stop/start fallback: setup owns the one-time,
  // explicitly confirmed takeover path.
  if (before?.status === 'running' && !codexDaemonIsManaged(before)) {
    throw new CodexUnmanagedDaemonError();
  }
  await restartCodexDaemonVerified({
    readVersion: () => readCodexDaemonVersion(bin),
    captureProcess: () => readCodexDaemonProcess(CODEX_HOME, bin),
    processState: codexDaemonProcessState,
    gracefulStop: gracefullyStopCodexDaemonProcess,
    forceStop: forceStopCodexDaemonProcess,
    run: (command, timeoutMs, args) => runCodexDaemonCommand(command, timeoutMs, bin, args),
    verifyMs: codexRestartVerifyMs(),
    log: (message) => console.log(`[${PRODUCT_IDENTITY.productName}] Codex daemon restart: ${message}`),
  }, options);
}

/**
 * Stop the managed Codex app-server daemon. Used only by uninstall, and only with broker ownership proven by
 * the recorded control-socket fingerprint. Throws when the codex CLI is unavailable (see
 * `runCodexDaemonCommand`) so the caller can preserve-and-warn.
 * A daemon that is already down is a benign no-op: a non-zero exit is re-checked with a read-only version
 * probe, and only a still-running daemon after the stop attempt is reported as a failure.
 */
export async function stopCodexDaemon(timeoutMs = 15_000): Promise<void> {
  const result = await runCodexDaemonCommand('stop', timeoutMs);
  if (result.code === 0) return;
  if (await readCodexDaemonVersion()) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `codex daemon stop exited ${result.code}`);
  }
}

/** Spawn a short-lived `codex app-server --stdio`, run `fn` with an initialized RPC handle, then kill it. */
/** `deadlineMs` bounds the whole exchange, `initialize` included: at the deadline every pending
 *  request fails and the process is killed, rather than outliving the caller that gave up on it. */
async function withCodexAppServerRpc<T>(
  cwd: string,
  fn: (rpc: <R = any>(method: string, params: unknown, timeoutMs?: number) => Promise<R>, write: (obj: unknown) => void) => Promise<T>,
  options: { deadlineMs?: number; home?: string } = {},
): Promise<T> {
  const bin = resolveBin('codex');
  if (!bin) throw new Error('Codex CLI is not available on PATH.');
  const proc = spawnCodex(bin, ['app-server', '--stdio'], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd,
    env: codexProcessEnv(options.home),
  });
  const pending = new Map<string, PendingRpc>();
  let reqId = 0;
  let expired = false;
  const deadline = options.deadlineMs === undefined ? undefined : setTimeout(() => {
    expired = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('codex app-server deadline exceeded'));
    }
    pending.clear();
    try { proc.kill(); } catch { /* already closed */ }
  }, options.deadlineMs);
  const write = (obj: unknown) => {
    proc.stdin.write(JSON.stringify(obj) + '\n');
    try {
      proc.stdin.flush?.();
    } catch {
      /* ignore flush support differences in probe scripts */
    }
  };
  const rpc = <T = any>(method: string, params: unknown, timeoutMs = 30000): Promise<T> => {
    const id = ++reqId;
    if (expired) return Promise.reject(new Error('codex app-server deadline exceeded'));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(String(id))) reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      pending.set(String(id), { resolve, reject, timer });
      write({ id, method, params });
    });
  };
  const split = createJsonlSplitter((line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.id == null || (!('result' in msg) && !('error' in msg))) return;
    const p = pending.get(String(msg.id));
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(String(msg.id));
    msg.error ? p.reject(new Error(String(msg.error?.message ?? msg.error))) : p.resolve(msg.result);
  });
  void (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* process ended */
    }
  })();
  void drainStream(proc.stderr);
  try {
    await rpc('initialize', {
      clientInfo: brokerClientInfo(),
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    write({ method: 'initialized', params: {} });
    return await fn(rpc, write);
  } finally {
    if (deadline) clearTimeout(deadline);
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
    try { proc.kill(); } catch { /* already closed */ }
  }
}

async function createCodexThread(
  cwd: string,
  name?: string,
  model?: PromptInput['model'],
  syncEnabled = codexLiveSyncEnabled(),
  recordName?: (path: string, nativeId: string, value: string | undefined) => void,
  outbox?: CodexSessionOutboxCapability,
): Promise<any> {
  // A provider defined only in a `$CODEX_HOME/<profile>.config.toml` overlay does not exist for a
  // broker-spawned app-server, which loads the base config alone: `thread/start` refuses it with
  // "Model provider `X` not found". Materialize the definition through the per-thread `config`
  // override (probed accepted on 0.149.0). Nothing is sent when the base config already resolves the
  // provider — an override there would be a no-op that also puts a credential on the wire.
  const threadConfig = codexThreadConfigOverride(
    model?.providerID,
    model?.modelID,
    model?.variant,
  );
  const startConfig = withCodexSessionOutbox(threadConfig, outbox);
  const providerReason = codexSharedProviderReason(model?.providerID);
  const sock = syncEnabled && !providerReason ? codexAppServerSock() : undefined;
  let shared = false;
  if (sock && inspectCodexRuntimeSocket(sock).state === 'socket') {
    // Probe before creating anything. A failed creation itself must never be retried privately.
    try { await withCodexDaemonRpc(sock, loadedCodexThreadIds); shared = true; } catch { /* private fallback */ }
  }
  const run = shared
    ? <T>(fn: (rpc: CodexRpc) => Promise<T>) => withCodexDaemonRpc(sock!, (rpc) => fn((method, params, timeoutMs = 30000) => rpc(method, params, timeoutMs)))
    : <T>(fn: (rpc: CodexRpc) => Promise<T>) => withCodexAppServerRpc(cwd, fn);
  return run(async (rpc) => {
    // Before the request goes out: a rollout born before this instant is not one this thread wrote.
    const requestedAt = Date.now();
    const started = await rpc('thread/start', {
      cwd,
      serviceName: brokerClientInfo().name,
      // Discovery and Observe consume JSONL rollouts. Codex 0.151+ can default
      // to paginated history, where naming an empty thread writes no rollout.
      historyMode: 'legacy',
      ...(model
        ? {
            model: model.modelID,
            modelProvider: model.providerID,
            allowProviderModelFallback: false,
            ...(model.serviceTier ? { serviceTier: model.serviceTier } : {}),
          }
        : {}),
      // The delivery leaf rides the same per-thread override: it reaches only this thread's shell.
      ...(startConfig ? { config: startConfig } : {}),
    });
    if (
      model &&
      ((started?.model && String(started.model) !== model.modelID) ||
        (started?.modelProvider &&
          String(started.modelProvider) !== model.providerID))
    ) {
      throw new Error(
        `Codex started ${String(started?.modelProvider ?? 'unknown')}/${String(started?.model ?? 'unknown')} instead of the selected ${model.providerID}/${model.modelID}.`,
      );
    }
    // Legacy history allocates the path at start and persists on name/set,
    // without a prompt. Keep the file check before handing the session out.
    const threadId = started?.thread?.id;
    const path = typeof started?.thread?.path === 'string' ? started.thread.path : undefined;
    // Refused before anything below can write into it: the effort update, the name (an index row
    // that would retitle the stored session), and the session the caller would then claim.
    if (path && codexCreateAnsweredStoredRollout(path, requestedAt, threadId)) {
      // thread/start loaded that stored thread for this connection. Let go of it, so a shared daemon
      // is not left holding it loaded as though the app were driving it.
      if (threadId != null) await rpc('thread/unsubscribe', { threadId: String(threadId) }, 5000).catch(() => undefined);
      throw new Error('Codex answered with a session that already exists in its session store, so it was not created.');
    }
    const mode = codexPermissionMode(CODEX_DEFAULT_SESSION_MODE, safeCodexSandboxPolicy(started?.sandbox, cwd));
    if (threadId != null) {
      // This new thread is already loaded on the daemon, so its first attach trusts the live
      // settings and skips cold-load defaults. Apply the app default here or an untrusted cwd
      // inherits untrusted + auto_review and still asks the user despite the automatic badge.
      // Do this only after refusing stored rollouts above, so creation cannot alter an old thread.
      // Effort is a thread-settings field too (not a ThreadStartParams field on older Codex).
      await rpc('thread/settings/update', {
        threadId,
        approvalPolicy: mode.approvalPolicy,
        approvalsReviewer: mode.approvalsReviewer,
        sandboxPolicy: mode.sandboxPolicy,
        ...(model?.reasoningEffort ? { model: model.modelID, effort: model.reasoningEffort } : {}),
      }, 5000);
      const explicit = name?.trim();
      if (path && !existsSync(path)) {
        // 0.164 materializes a legacy rollout on a supported metadata update. Replay one exact
        // native field (including null outside Git) so persistence assigns no conversation name.
        try {
          await rpc('thread/metadata/update', {
            threadId, gitInfo: { branch: started?.thread?.gitInfo?.branch ?? null },
          }, 10000);
          // The acknowledgement can precede the writer flush. Match the native probe's barrier
          // and await the actual file before deciding this runtime needs a compatibility name.
          await rpc('thread/read', { threadId }, 2000).catch(() => undefined);
          await waitForCodexRollout(path, 2000);
        } catch { /* older runtimes need the tracked provisional-name fallback below */ }
      }
      // On legacy history a neutral name is needed only for a file-less zero-turn thread.
      if (explicit || (path && !existsSync(path))) {
        const value = explicit || 'Untitled session';
        if (path && !explicit) recordName?.(path, String(threadId), value);
        try {
          await rpc('thread/name/set', { threadId, name: value }, 10000);
          if (path && explicit) recordName?.(path, String(threadId), undefined);
          started.cosyncingProvisionalName = explicit ? undefined : value;
          started.thread.name = value;
        } catch {
          started.cosyncingNameWriteFailed = true;
          const current = await rpc('thread/read', { threadId }, 2000).catch(() => undefined);
          const identified = current?.thread?.id === threadId
            && (current.thread.name === null || typeof current.thread.name === 'string');
          if (identified) {
            started.thread.name = current.thread.name;
            if (path && !explicit && current.thread.name !== value) recordName?.(path, String(threadId), undefined);
          }
          // A timeout is ambiguous. Keep exact automatic provenance only until native metadata
          // can prove whether the write landed; a rejected write with a known name is settled.
          if (!explicit && (!identified || current.thread.name === value)) started.cosyncingProvisionalName = value;
        }
      }
    }
    if (path) {
      await waitForCodexRollout(path, 4000);
      if (!existsSync(path)) throw new Error('Codex did not persist the new session rollout after requesting legacy history.');
    }
    return {
      ...started,
      approvalPolicy: mode.approvalPolicy,
      approvalsReviewer: mode.approvalsReviewer,
      sandbox: mode.sandboxPolicy,
      cosyncingSyncUnavailableReason: shared ? undefined : providerReason ?? CODEX_DAEMON_UNAVAILABLE_REASON,
    };
  });
}

export async function waitForCodexRollout(path: string, timeoutMs: number,
  deadline: (callback: () => void, ms: number) => () => void = (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  }): Promise<boolean> {
  if (existsSync(path)) return true;
  return new Promise((resolve) => {
    let watcher: ReturnType<typeof watch> | undefined;
    let done = false;
    let cancelDeadline = (): void => {};
    const finish = (): void => {
      if (done) return;
      done = true;
      cancelDeadline();
      watcher?.close();
      resolve(existsSync(path));
    };
    const arm = (): void => {
      if (done) return;
      if (existsSync(path)) return finish();
      let directory = dirname(path);
      while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
      watcher?.close();
      try { watcher = watch(directory, arm); watcher.on('error', finish); }
      catch { finish(); return; }
      if (existsSync(path)) finish();
    };
    cancelDeadline = deadline(finish, timeoutMs);
    arm();
  });
}

/** Filesystem clocks are coarse (a scheduler tick, or worse): a rollout this create's thread wrote
 *  can carry a birth time a little before the instant measured before `thread/start` was sent. */
const CODEX_CREATE_CLOCK_SLACK_MS = 1_000;
/** Far more than a fresh thread's setup records take (its `session_meta` carries the base
 *  instructions, tens of KiB), and the bound on how much of the named file this check reads. */
const CODEX_CREATE_FRESH_ROLLOUT_MAX_BYTES = 1024 * 1024;

/** A record only a turn writes: its context, its lifecycle, its prompt, or anything the model
 *  produced. A `response_item` message from the user, developer or system role is not one: Codex
 *  can record a thread's initial instructions and environment that way before any turn. */
function codexRolloutRecordShowsTurn(record: any): boolean {
  const p = record?.payload;
  if (record?.type === 'turn_context' || record?.type === 'compacted') return true;
  if (record?.type === 'event_msg') {
    return rolloutTurnTransition(record) !== undefined
      || p?.type === 'user_message'
      || p?.type === 'agent_message'
      || p?.type === 'item_completed';
  }
  if (record?.type === 'response_item') return p?.type !== 'message' || p?.role === 'assistant';
  return false;
}

/**
 * Whether the rollout a create's `thread/start` names belongs to a session already in the store.
 *
 * Legacy history allocates the path at start and persists it no earlier than the thread's own
 * setup (name/set at the latest), so a create names a path that is absent, or one its own thread
 * wrote after the request went out. A file that is not a regular file, was born before the request,
 * is larger than a fresh thread's setup, records a turn, or whose `session_meta` names another
 * thread is a stored session: accepting it would claim that session as app-created and write the
 * create's settings and name into it. A path that cannot be examined is not proven new either.
 */
function codexCreateAnsweredStoredRollout(path: string, requestedAt: number, threadId: unknown): boolean {
  const st = codexAnsweredRolloutFile(path, requestedAt);
  if (st === 'absent') return false;
  if (st === 'stored' || st.size > CODEX_CREATE_FRESH_ROLLOUT_MAX_BYTES) return true;
  let text: string;
  try {
    text = readBytesFrom(path, 0, st.size).toString('utf8');
  } catch {
    return true;
  }
  const thread = threadId == null ? '' : String(threadId);
  for (const raw of text.split('\n')) {
    const record = parseLineOrNull(raw);
    if (!record) continue;
    if (record.type === 'session_meta') {
      const metaId = record.payload?.id;
      if (thread && metaId != null && String(metaId) !== thread) return true;
      continue;
    }
    if (codexRolloutRecordShowsTurn(record)) return true;
  }
  return false;
}

/**
 * The part of the stored-rollout judgement the file itself answers, before its records are read: a
 * path that does not exist yet (the new thread has not persisted) is `absent`; one that is not a
 * regular file, was born before the request went out, or cannot be examined is `stored`.
 */
function codexAnsweredRolloutFile(path: string, requestedAt: number): 'absent' | 'stored' | Stats {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (error) {
    const code = String((error as { code?: unknown })?.code ?? '');
    return isEnoent(error) || code === 'ENOTDIR' ? 'absent' : 'stored';
  }
  if (!st.isFile()) return 'stored';
  const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  return born < requestedAt - CODEX_CREATE_CLOCK_SLACK_MS ? 'stored' : st;
}

/**
 * Whether the rollout a `thread/fork` names belongs to a session already in the store: the create
 * guard above, as far as it applies to a fork. A fork is a NEW thread with a new rollout, persisted
 * no earlier than the fork itself, so the source's own thread or rollout, a path that is not a
 * regular file or was born before the request, a `session_meta` naming another thread, or an answer
 * or `session_meta` forked from another thread is a stored session. A fork copies its source's
 * history (its size, its turns, and the source's own `session_meta` further down say nothing), so
 * only its own setup record, the first line, read within the same bound, is examined.
 */
function codexForkAnsweredStoredRollout(
  path: string,
  requestedAt: number,
  answered: { threadId: unknown; forkedFromId: unknown },
  source: { path: string; threadId: string },
): boolean {
  const thread = answered.threadId == null ? '' : String(answered.threadId);
  if (thread === source.threadId || resolve(path) === resolve(source.path)) return true;
  if (answered.forkedFromId != null && String(answered.forkedFromId) !== source.threadId) return true;
  const st = codexAnsweredRolloutFile(path, requestedAt);
  if (st === 'absent') return false;
  if (st === 'stored') return true;
  let head: string;
  try {
    head = readBytesFrom(path, 0, Math.min(st.size, CODEX_CREATE_FRESH_ROLLOUT_MAX_BYTES)).toString('utf8');
  } catch {
    return true;
  }
  const newline = head.indexOf('\n');
  const record = newline < 0 ? null : parseLineOrNull(head.slice(0, newline));
  if (record?.type !== 'session_meta') return false;
  const metaId = record.payload?.id;
  if (thread && metaId != null && String(metaId) !== thread) return true;
  const forkedFrom = record.payload?.forked_from_id;
  return forkedFrom != null && String(forkedFrom) !== source.threadId;
}

/** Fork an existing thread into a new one via `thread/fork`, forcing the forked rollout to disk (same
 *  lazy-write concern as thread/start) so a create→attach flow can find the new file. */
async function forkCodexThread(cwd: string, threadId: string, sourcePath: string): Promise<any> {
  return withCodexAppServerRpc(cwd, async (rpc) => {
    // Before the request goes out: a rollout born before this instant is not one the fork wrote.
    const requestedAt = Date.now();
    const forked = await rpc('thread/fork', { threadId }, 30000);
    const newThreadId = forked?.thread?.id;
    const path = typeof forked?.thread?.path === 'string' ? forked.thread.path : undefined;
    // Refused before the name below (an index row that would retitle the stored session) and before
    // the caller hands that session out as the fork. The private app-server goes with this call.
    const answered = { threadId: newThreadId, forkedFromId: forked?.thread?.forkedFromId };
    if (path && codexForkAnsweredStoredRollout(path, requestedAt, answered, { path: sourcePath, threadId })) {
      throw new Error('Codex answered the fork with a session that already exists in its session store, so it was not forked.');
    }
    if (path) {
      for (let i = 0; i < 20 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 200));
      if (!existsSync(path)) throw new Error('Codex did not persist the forked session rollout.');
    }
    return forked;
  });
}

async function drainStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    /* process ended */
  }
}

/** Longest EITHER surface waits for the record that carries an assistant line's native id — the live
 *  tail holding a deferred line, and a history read polling a rollout that ends on one.
 *
 *  Codex writes the pair in a single append: across 60 real rollouts the paired record was always the
 *  immediately next line, never further, so the physical window is one filesystem event rather than
 *  anything human-scale. The bound only has to cover that append surfacing as two watcher
 *  notifications instead of one; beyond that it is pure attach latency paid by the ~12% of records
 *  that carry no native id anywhere and can never be resolved by waiting longer.
 *
 *  Both surfaces derive from this one constant deliberately. Two independent deadlines would let a
 *  tailed line and a history read of the same file time out against different clocks and publish two
 *  identities for one answer. */
export const ASSISTANT_PAIR_WAIT_MS = 150;
/** How long a synthetic-baseline tail holds deferred lines after a capture ends WITHOUT adoption,
 *  waiting for the attach sequence's next capture (indexed refusal → bounded tail). See
 *  {@link CodexObserveConnection.captureHistorySnapshot}. */
const CODEX_OBSERVE_DEFERRED_FLUSH_MS = 250;

/** Re-read interval while a history read waits for a trailing assistant line's paired record. */
const ROLLOUT_PAIR_SETTLE_POLL_MS = 25;

/** A rollout not written within this long is not mid-append, so nothing is coming: an unpaired
 *  trailing record there is genuinely unpaired and must cost an attach nothing. */
const ROLLOUT_ACTIVE_WRITE_MS = 2_000;

/** Assistant lines one connection remembers publishing an identity for. The boundary that needs
 *  remembering is always at the tail of the rollout, so a few hundred covers any realistic overlap
 *  between a tailed line and a later history read of the same file. */
const PUBLISHED_IDENTITY_LIMIT = 512;

/**
 * Identities a connection has ALREADY published for assistant rollout lines, by line index.
 *
 * The two surfaces decide from different amounts of the file: the tail sees one following line within
 * {@link ASSISTANT_PAIR_WAIT_MS}, a history read sees whatever the file holds when it runs. A pair
 * split wider than that bound resolves differently on each — the tail flushes `c<n>` while a later
 * `getHistory()` reads the now-settled pair and returns the native key — which is one answer under two
 * identities in one client's transcript, the exact duplicate this lane removes.
 *
 * Whichever surface decides first therefore binds the rest of the connection: the client already
 * stored that key, so reproducing it is what keeps the message single. Bounded and per-connection,
 * because rollout line indices only mean anything within one append-only file.
 */
class CodexPublishedIdentities {
  private readonly byLine = new Map<number, string>();

  /** The key already published for `lineIndex`, or `decided` — now published — when it is new. */
  adopt(lineIndex: number, decided: string): string {
    const published = this.byLine.get(lineIndex);
    if (published !== undefined) return published;
    this.byLine.set(lineIndex, decided);
    // Evict the oldest LINE, not the oldest insertion: a whole-file re-read republishes from the
    // start, and insertion-order eviction would drop the tail entries that re-read is about to
    // consult. Line order is also the order in which decisions stop being able to change.
    while (this.byLine.size > PUBLISHED_IDENTITY_LIMIT) {
      let oldest: number | undefined;
      for (const line of this.byLine.keys()) if (oldest === undefined || line < oldest) oldest = line;
      if (oldest === undefined) break;
      this.byLine.delete(oldest);
    }
    return decided;
  }

  clear(): void {
    this.byLine.clear();
  }
}

/**
 * The mapping state a live tail inherits from the records before its boundary.
 *
 * A tail that starts mid-rollout maps each appended record with what a whole-file read knows at
 * that point, or the two surfaces disagree about the same line: a steer inside a turn open at attach
 * took that turn's first ordinal again, a tailed result for a call read at attach lost the call's
 * name, class and command, and a child joined on the tail lost the nickname and role its spawn
 * named. So the boundary carries the very tracker a whole-file read builds, fed every record before
 * it through {@link mapLine}, and the detail of the calls still waiting for their result.
 */
type ActiveRolloutContext = {
  /** Turn, prompt, run and subagent bookkeeping exactly as {@link mapRollout} holds it here. */
  runtime: CodexRuntimeTracker;
  /** Enrichment of the tool calls read before the boundary whose result has not been read yet. */
  pendingCalls: CodexEnrichStore;
};

/** Calls a boundary keeps waiting for their result; the oldest are forgotten beyond this. */
const ACTIVE_ROLLOUT_CONTEXT_TOOL_LIMIT = 256;

function freshActiveRolloutContext(): ActiveRolloutContext {
  return { runtime: new CodexRuntimeTracker(), pendingCalls: new CodexEnrichStore() };
}

/** Fold one record's call detail into the pending calls: a call opens an entry, every later
 *  call-scoped record of a pending call adds to it (bounded like the live tail's own map). */
function notePendingCall(pending: CodexEnrichStore, record: any): void {
  const p = record?.payload;
  if (p?.call_id == null) return;
  const callId = String(p.call_id);
  const opens = record.type === 'response_item'
    && (p.type === 'function_call' || p.type === 'custom_tool_call');
  if (!opens && !pending.entries.has(callId)) return;
  pending.accumulate(record);
  pending.evictUntilWithin(ACTIVE_ROLLOUT_CONTEXT_TOOL_LIMIT, CODEX_LIVE_ENRICH_MAX_BYTES, callId);
}

/** A call's result settles it: nothing after the result needs the call's detail any more. */
function settlePendingCall(pending: CodexEnrichStore, record: any): void {
  const p = record?.payload;
  if (
    record?.type === 'response_item'
    && (p?.type === 'function_call_output' || p?.type === 'custom_tool_call_output')
    && p.call_id != null
  ) {
    pending.delete(String(p.call_id));
  }
}

/**
 * Feeds records into an {@link ActiveRolloutContext} the way {@link mapRollout} maps them: each
 * record through {@link mapLine} once the record after it is known (assistant text takes its
 * identity from that next record), with the pending calls as its enrichment. The messages are
 * discarded; only the state they leave behind is the point.
 */
class ActiveRolloutContextFolder {
  private held?: { record: any; index: number };

  constructor(readonly context: ActiveRolloutContext) {}

  push(record: any, index: number): void {
    if (this.held) this.map(this.held.record, this.held.index, record);
    notePendingCall(this.context.pendingCalls, record);
    this.held = { record, index };
  }

  /** Maps the last record with no successor, as a whole-file read of these bytes does. */
  finish(): ActiveRolloutContext {
    if (this.held) this.map(this.held.record, this.held.index, undefined);
    this.held = undefined;
    return this.context;
  }

  private map(record: any, index: number, next: any): void {
    // No row escapes this fold. Resolving a queue sender would read other
    // threads just to discard the label, with no effect on turn bookkeeping.
    mapLine(record, index, this.context.pendingCalls.entries, this.context.runtime, next, undefined, () => undefined);
    settlePendingCall(this.context.pendingCalls, record);
  }
}

type ObserveTailBaseline = {
  size: number;
  lineIndex: number;
  context: ActiveRolloutContext;
  /** True only for a COMPLETE validated scan of the current source. A ceiling refusal or a source
   *  that moved yields no run-state evidence at all — treating its empty task state as "no open
   *  turn" would manufacture Idle for exactly the largest, busiest rollouts. */
  scanned: boolean;
  /** The unmatched `task_started` at the tail boundary, or undefined. Distinct from the turn the
   *  context's tracker holds open, which `turn_context` also opens: a turn_context can persist
   *  settings for an idle thread and is not lifecycle evidence (same exclusion
   *  {@link exactActiveRolloutTurnId} documents). */
  openTaskTurnId?: string;
};

// An ordinary Observe open folds the whole transcript before the broker can
// even consult its paging cache. Keep a few exact, independent boundary states
// so reopening an unchanged session can skip that pass. No file handles or rows.
const observeBaselines = new Map<string, ObserveTailBaseline & { revision: string }>();
const OBSERVE_BASELINE_LIMIT = 4;

/**
 * Establish the byte and line boundary inherited by a new observe tail.
 *
 * The eager baseline scans at most 256 MiB. For larger sources, resume
 * from a known watermark or wait for a streaming capture to supply one.
 * Until then a synthetic line base keeps live-only keys disjoint.
 *
 * Asynchronous for the same reason the capture is (H1c round 3): this was the
 * last synchronous whole-source scan, and a 256 MiB rollout being observed for
 * the first time held the broker's event loop for the whole read.
 */
async function readObserveTailBaseline(
  rollout: CodexThreadRollout,
  onScan?: (bytes: number) => void,
): Promise<ObserveTailBaseline | undefined> {
  let source: CodexRolloutSource | undefined;
  try {
    source = CodexRolloutSource.open(rollout);
    const before = source.stat();
    const size = before.size;
    const revision = size <= HISTORY_SNAPSHOT_MAX_SOURCE_BYTES ? source.baselineRevision(before) : undefined;
    const cached = observeBaselines.get(rollout.path);
    if (revision && cached?.revision === revision) {
      if (!codexBaselineSourceIntact(before, source.stat(), rollout.stat(), size)) return undefined;
      observeBaselines.delete(rollout.path);
      observeBaselines.set(rollout.path, cached);
      return { ...cached, context: cloneActiveRolloutContext(cached.context) };
    }
    let startOffset = 0;
    let startRecordIndex = 0;
    let openTaskTurnId: string | undefined;
    let context = freshActiveRolloutContext();
    if (size > HISTORY_SNAPSHOT_MAX_SOURCE_BYTES) {
      // Over the whole-source scan ceiling. A completed bounded-tail capture may have left an
      // exact watermark for these same bytes: record count, mapping state, and prefix token at
      // its stop position. Scanning only [watermark, EOF) then yields the SAME line base and
      // mapping state a full scan would, so live-tailed rows key identically to a history read — the
      // synthetic byte base below survives only for a source no capture has ever completed on.
      const watermark = codexTailPositions.get(`${before.dev}:${before.ino}`);
      const delta = watermark ? size - watermark.size : Number.POSITIVE_INFINITY;
      const usable = watermark
        && codexTailWatermarkValid(watermark, before)
        && delta <= HISTORY_SNAPSHOT_MAX_SOURCE_BYTES;
      if (!usable) {
        return {
          size,
          lineIndex: Math.min(size, Number.MAX_SAFE_INTEGER - 1),
          context,
          scanned: false,
        };
      }
      const prefixProbe = Buffer.alloc(Math.min(watermark.prefixLength, size));
      const prefixProbeBytes = prefixProbe.length > 0
        ? source.read(prefixProbe, 0, prefixProbe.length, 0)
        : 0;
      if (
        prefixTokenOver(prefixProbe, prefixProbeBytes, watermark.prefixLength)
          !== watermark.rewriteToken
      ) {
        return {
          size,
          lineIndex: Math.min(size, Number.MAX_SAFE_INTEGER - 1),
          context,
          scanned: false,
        };
      }
      startOffset = watermark.size;
      startRecordIndex = watermark.recordIndex;
      context = cloneActiveRolloutContext(watermark.context);
      openTaskTurnId = watermark.openTaskTurnId;
    }

    let lineIndex = startRecordIndex;
    const folder = new ActiveRolloutContextFolder(context);
    const scan = await scanFileLinesAsync(source, size, (raw, _start, _end, index) => {
      lineIndex = index + 1;
      // Folded from the SAME bytes that fix the tail boundary. The observe seed used to come from a
      // stat-cached qualification taken several awaits earlier, so a task_started written inside
      // that window landed behind the tail and was never emitted while the seed still said Idle.
      const marker = rolloutTaskMarker(raw);
      if (marker?.kind === 'start') openTaskTurnId = marker.turnId;
      else if (marker?.kind === 'terminal' && (openTaskTurnId === undefined || openTaskTurnId === marker.turnId)) {
        openTaskTurnId = undefined;
      }
      const line = parseLineOrNull(raw);
      if (line) folder.push(line, index);
      return true;
      // The delta path skips oversized records exactly as the bounded-tail capture it resumes
      // does, so both count record indices identically; the whole-source path keeps its
      // established abort.
    }, { startOffset, startRecordIndex, skipOversizedRecords: startOffset > 0 });
    if (scan === 'timed-out' || scan.recordOverflow || scan.bytes !== size) return undefined;
    // Source fencing: see {@link codexBaselineSourceIntact} for why the PATH, not the descriptor,
    // is the thing whose identity has to be checked.
    if (!codexBaselineSourceIntact(before, source.stat(), rollout.stat(), size)) return undefined;
    onScan?.(size - startOffset);
    const baseline = { size, lineIndex, context: folder.finish(), scanned: true, ...(openTaskTurnId ? { openTaskTurnId } : {}) };
    if (revision && scan.endedAtRecordBoundary && source.baselineRevision(source.stat()) === revision) {
      observeBaselines.delete(rollout.path);
      observeBaselines.set(rollout.path, { ...baseline, revision, context: cloneActiveRolloutContext(baseline.context) });
      if (observeBaselines.size > OBSERVE_BASELINE_LIMIT) observeBaselines.delete(observeBaselines.keys().next().value!);
    }
    return baseline;
  } catch {
    return undefined;
  } finally {
    source?.close();
  }
}

/** True when the rollout's last decodable record is an assistant event with nothing after it — the
 *  window in which the paired `response_item/message` carrying its native id has not landed yet.
 *  Trailing blank/partial segments are skipped: a half-written line is not an answer, it is the pair
 *  still arriving. */
function endsOnUnpairedAssistant(segs: string[]): boolean {
  for (let i = segs.length - 1; i >= 0; i--) {
    const ln = parseLineOrNull(segs[i]!);
    if (ln) return isDeferrableAssistantLine(ln);
  }
  return false;
}

/** Read a rollout for mapping, briefly waiting out the gap between an assistant event and the paired
 *  record that carries its native id.
 *
 *  Codex appends the pair together, so the gap is measured in milliseconds — but a history read that
 *  lands inside it keys that answer by line index while the app-server is already delivering it under
 *  the native key, which is exactly the duplicate this identity lane removes. The wait is bounded by
 *  {@link ASSISTANT_PAIR_WAIT_MS} (the same bound the live tail holds a deferred line for) and gated
 *  on the file still being written. A record that is never paired at all pays the full bound, so that
 *  bound is kept close to the physical window rather than to what a client would tolerate. */
async function readRolloutSegmentsSettled(rollout: CodexThreadRollout, now: () => number = Date.now): Promise<string[]> {
  let segs = splitRolloutLines(readRolloutText(rollout));
  const deadline = now() + ASSISTANT_PAIR_WAIT_MS;
  while (endsOnUnpairedAssistant(segs) && now() < deadline) {
    const st = rollout.stat();
    if (!st || now() - st.mtimeMs > ROLLOUT_ACTIVE_WRITE_MS) break;
    await new Promise((r) => setTimeout(r, ROLLOUT_PAIR_SETTLE_POLL_MS));
    segs = splitRolloutLines(readRolloutText(rollout));
  }
  return segs;
}

/** Test-only capture gate: while the file named by COSYNCING_TEST_CODEX_CAPTURE_HOLD_FILE exists,
 *  an observe capture waits before scanning, so a wire test can deterministically land an append
 *  INSIDE the capture window (the cold-attach adoption race). Unset env → immediate no-op; the
 *  wait is bounded so a leaked hold file cannot wedge a broker under test. */
async function codexObserveCaptureTestHold(): Promise<void> {
  const holdPath = process.env.COSYNCING_TEST_CODEX_CAPTURE_HOLD_FILE?.trim();
  if (!holdPath) return;
  const deadline = Date.now() + 10_000;
  while (statSafe(holdPath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Test-only, with the capture gate above: a live tail that deferred appended bytes because a
 *  capture was in flight writes `<hold file>.deferred`, so the test releases the hold only once its
 *  append has provably landed inside the capture window. */
function codexObserveNoteDeferredTail(): void {
  const holdPath = process.env.COSYNCING_TEST_CODEX_CAPTURE_HOLD_FILE?.trim();
  if (!holdPath) return;
  try {
    writeFileSync(`${holdPath}.deferred`, '1');
  } catch {
    /* a test marker never affects the tail */
  }
}

/**
 * A read-only observe connection: replays the rollout as history and live-follows appended lines.
 * Keys every message by its rollout line index so the history snapshot and any live-tailed line
 * dedupe in the app (no double-render across the attach window).
 */
class CodexObserveConnection implements SessionConnection {
  readonly historyUsesNativeOffsets = true;
  private readonly handlers = new Set<AgentMessageHandler>();
  private watcher?: FSWatcher;
  private offset = 0; // bytes of the joined history consumed by the live tail
  private lineIndex = 0; // next rollout line number (history sets the base; the tail continues it)
  private tailBuf = '';
  /** The baseline scan was refused (over-ceiling source, no watermark), so live keys sit on the
   *  synthetic byte base and disagree with every history read of the same lines. Cleared when a
   *  completed capture's watermark is adopted before the tail consumed anything. */
  private baselineSynthetic = false;
  /** A cold synthetic tail starts waiting before the watcher is installed, closing the small
   *  subscribe -> first-capture gap as well as the capture itself. The first successful bounded
   *  capture clears this by adopting its record-index watermark; a refused/failed attach gets the
   *  bounded fallback below so a connection used outside the broker cannot wait forever. */
  private initialCapturePending = false;
  /** Lines the live tail has consumed since the baseline was fixed — adoption is only sound
   *  while this is zero and no partial line is buffered. */
  private tailLinesConsumed = 0;
  /** Captures currently running against this connection. While one is in flight and a synthetic
   *  baseline could still adopt its watermark, the tail DEFERS reading appended bytes: a line
   *  drained mid-capture would go out under the synthetic byte base and permanently block
   *  adoption — the cold-attach race on an over-ceiling source that is being written to. The
   *  deferred bytes stay in the file; after adoption the tail resumes from the watermark, which
   *  discards the capture-covered prefix and emits only the remainder under record-index keys. */
  private captureInFlight = 0;
  /** A watcher event arrived while the tail was deferring — drain once the capture settles. */
  private deferredDrainPending = false;
  /** Flush fallback armed when a capture ends WITHOUT adoption (refusal/failure): the attach
   *  sequence usually runs another capture moments later (indexed refusal → bounded tail), and
   *  flushing between them would put synthetic-keyed lines out and block that second capture's
   *  adoption. The next capture cancels this; if none comes, the timer delivers the deferred
   *  lines under the base the connection always had — bounded, never retained indefinitely. */
  private deferredFlushTimer?: ReturnType<typeof setTimeout>;
  /** call_id → tool name + rich detail, accumulated live so a function_call_output can be enriched.
   *
   *  Bounded, because a long-lived observe connection would otherwise keep every
   *  completed call's detail until disconnect. Eviction is oldest-call-first and
   *  costs only enrichment: an output whose call was evicted still renders from
   *  its own canonical fields. */
  private liveEnrichStore = new CodexEnrichStore();
  private get liveEnrich(): Map<string, CodexEnrich> {
    return this.liveEnrichStore.entries;
  }
  /** Replaced by the boundary's own tracker when the baseline (or an adopted watermark) is fixed. */
  private liveRuntime = new CodexRuntimeTracker();
  /** One assistant line held until the following line settles its identity — the native id lives on
   *  the paired record, so emitting before seeing it would key the answer differently here than a
   *  fresh getHistory() of the same file does. Never held longer than
   *  {@link ASSISTANT_PAIR_WAIT_MS}. */
  private deferredAssistant?: { ln: any; index: number };
  private deferredTimer?: ReturnType<typeof setTimeout>;
  /** Shared by the tail and every history read on this connection, so a pair split wider than the
   *  wait cannot resolve two ways for one line. */
  private published = new CodexPublishedIdentities();

  /** Streaming decoder so a line flushed mid-multibyte-character isn't corrupted: partial bytes are
   *  held internally across reads instead of decoding to U+FFFD and advancing past them. */
  private decoder = new TextDecoder();
  private closed = false;
  /** Moves to a rewound thread's new file, one at a time. */
  private following: Promise<void> = Promise.resolve();
  /** Such a move is reading the new file, so the tail has no position to read from yet. */
  private moving = false;

  /** Serializes the repair probe: the watcher self-check and the broker's contradiction hand-off can
   *  both arrive within one interval, and a second probe would only re-read the same source. */
  private repairInFlight?: Promise<void>;
  /** Rollout identity at the last fresh-idle observation that CONTRADICTED an unmatched open turn.
   *  Retirement needs the same disagreement to survive a round over unchanged bytes; see
   *  {@link decideCodexObserveRunState}. */
  private retirementHoldIdentity?: string;

  constructor(
    private rollout: CodexThreadRollout,
    readonly info: SessionInfo,
    /** The exact attach-time qualification for this rollout, reused verbatim so the seed re-derived
     *  in {@link start} is qualified IDENTICALLY to the one `attach` computed — only its raw rollout
     *  status is refreshed. */
    private readonly qualification?: CodexRolloutQualificationContext,
    /** Re-take EVERY dynamic qualification input at one instant, bypassing each cache. Supplied by
     *  the adapter, which owns the bounded daemon and presence probes; the connection never opens
     *  its own. Refreshing one field at a time is what left the seed race half open: the qualifier
     *  consults loaded-state, native activity AND terminal presence, and any of them can be the
     *  stale one. */
    private readonly refreshQualification?: () => Promise<CodexRolloutQualificationContext>,
    /** The thread the adapter's watcher checks for possible owners on this owner's behalf. */
    readonly qualificationTarget?: CodexQualificationTarget,
    /** The clock {@link readRolloutSegmentsSettled} measures a history read's pair wait on. */
    private readonly historyClock: () => number = Date.now,
  ) {}

  /**
   * Establish the tail's starting boundary.
   *
   * Separate from the constructor only because the baseline scan yields to the event loop now
   * (H1c round 3): reading a large rollout synchronously here froze every other session while one
   * observe connection was being opened. `subscribe` starts the tail lazily, and the adapter awaits
   * this before handing the connection out, so no line can be read before the boundary is known.
   */
  async start(onScan?: (bytes: number) => void): Promise<void> {
    // Start the live tail from the CURRENT end of file so we only emit NEW lines. getHistory()
    // replays everything up to here; overlap (if the file grew between) dedupes via line-index keys.
    // The base index MUST match getHistory's segment indexing (splitRolloutLines) so the keys align.
    const baseline = await readObserveTailBaseline(this.rollout, onScan);
    if (baseline) {
      this.offset = baseline.size;
      this.lineIndex = baseline.lineIndex;
      // Continue the mapping state of the history this tail starts after. Attaching mid-turn leaves
      // the turn's opening marker, its prompts, its calls and its spawned children behind us —
      // without them, the tail would key, name and title the rest of the turn differently than
      // getHistory() does. Attaching after that turn ENDED leaves no turn open at all, or the next
      // turn's opening records would be keyed under the finished one.
      this.adoptRolloutContext(baseline.context);
      // R0c.4: close the attach seed race. The seed `attach` computed came from stat-cached rollout
      // facts plus a <=5s activity cache, several awaits before this scan fixed the tail at the
      // then-current EOF. A task_started written inside that window is BEHIND the tail — it will
      // never be emitted as `running` — while the seed still says Idle, which is the stuck-Idle
      // reproduction with tool events streaming. Re-derive the raw rollout status from the very
      // bytes that fixed the boundary and qualify it with the SAME owner evidence, so this is a
      // fresher input to the identical decision, never a second, weaker rule. A refused or moved
      // scan carries no run-state evidence and leaves the seed alone.
      if (baseline.scanned && this.qualification) {
        const raw = baseline.openTaskTurnId ? 'working' : 'idle';
        this.info.status = qualifyCodexRolloutStatus(raw, await this.coherentSeedContext(raw));
      }
      this.baselineSynthetic = !baseline.scanned;
    } else {
      const st = this.rollout.stat();
      this.offset = st?.size ?? this.rollout.start;
      // A source that moved during the bounded scan has no attachable
      // snapshot. Keep later live-only identities disjoint until retry.
      this.lineIndex = Math.min(
        this.offset,
        Number.MAX_SAFE_INTEGER - 1,
      );
      this.baselineSynthetic = true;
    }
    // Arm before subscribe() can install the watcher. captureInFlight alone starts too late: the
    // broker subscribes, then awaits source identity before it invokes the first capture, and an
    // append in that gap used to escape under the synthetic byte base.
    this.initialCapturePending = this.baselineSynthetic;
  }

  /**
   * Adopt a just-completed capture's watermark in place of a synthetic baseline.
   *
   * An over-ceiling source fixes its tail base at the byte size, so every live-only key
   * (`c<byteOffset>`) disagrees with the line-index key a history read gives the same record —
   * the same message renders twice across a refresh. The attach that created this connection
   * runs an indexed or bounded-tail capture, and that capture knows the true record count at
   * its stop position. While the tail has consumed nothing, moving the base to the watermark is
   * pure relabeling: bytes between the old offset and the watermark were delivered by that same
   * capture as history, so the tail must skip them, and everything after keys identically to a
   * later read. Once a single live line is out under the synthetic base, adoption would re-key
   * the stream mid-flight — the window simply stays synthetic, exactly as before this path.
   */
  private adoptCaptureWatermark(): void {
    if (!this.baselineSynthetic) return;
    if (this.tailLinesConsumed > 0 || this.tailBuf !== '') return;
    const st = this.rollout.stat();
    if (!st) return;
    const watermark = codexTailPositions.get(`${st.dev}:${st.ino}`);
    if (!watermark || watermark.size < this.offset) return;
    if (!codexTailWatermarkValid(watermark, st)) return;
    this.offset = watermark.size;
    this.lineIndex = watermark.recordIndex;
    // The watermark keeps its own copy for the next baseline that resumes from it.
    this.adoptRolloutContext(cloneActiveRolloutContext(watermark.context));
    this.baselineSynthetic = false;
    this.initialCapturePending = false;
  }

  /** The tail maps on from [context]: its tracker becomes the tail's, and the detail of the calls
   *  still waiting for a result seeds the tail's enrichment, which accumulates on from there. */
  private adoptRolloutContext(context: ActiveRolloutContext): void {
    this.liveRuntime = context.runtime;
    this.liveEnrichStore = context.pendingCalls;
  }

  subscribe(handler: AgentMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    if (!this.watcher) this.startTail();
    return () => this.handlers.delete(handler);
  }

  /**
   * One coherent evidence boundary for the attach seed (R0c.4 round 2).
   *
   * The attach-time context carries a ≤5s-cached native activity that can PREDATE the start marker
   * the baseline scan just read off disk — the same TOCTOU as the rollout memo, on a different
   * input. `qualifyCodexRolloutStatus` checks exact native idle FIRST and unconditionally, so a
   * stale cached idle would demote the fresh evidence straight back to Idle and re-open the very
   * race this lane closed. Re-probe once, cache-bypassing, so both inputs describe one instant. A
   * FRESH exact idle still demotes — R0c.3's rule is about current evidence and is untouched; only
   * a superseded value is refused. Unknown follows the ordinary qualifier rules.
   */
  private async coherentSeedContext(raw: 'working' | 'idle'): Promise<CodexRolloutQualificationContext> {
    const context = this.qualification!;
    if (raw !== 'working' || !this.refreshQualification) return context;
    if (!codexSeedContextCouldDemote(context)) return context;
    try {
      return await this.refreshQualification();
    } catch {
      // Neither runtime nor terminal ownership could be re-established. Unknown on both axes is the
      // qualifier's fail-open input, which keeps the freshly-observed open turn rather than letting
      // a value we have just proven superseded retire it.
      return { ...context, nativeActivity: 'unknown', terminalPresence: 'unknown' };
    }
  }

  /**
   * Re-derive this Observe owner's run state from exact native evidence (R0c.4 repair channel).
   *
   * An Observe tail has no turn-notification channel, so its only edges are appended rollout lines
   * — and a start marker that landed behind the tail baseline produces none. Both exact sources are
   * read here: a cache-bypassing runtime probe and the durable rollout's exact authority. Admission
   * takes either; retirement takes their agreement, or the same disagreement surviving a round over
   * unchanged bytes ({@link decideCodexObserveRunState}). The status frame carries the correction to
   * the Hub fold and to every attached client.
   */
  requestRunStateRepair(): Promise<void> {
    if (this.repairInFlight) return this.repairInFlight;
    const flight = (async () => {
      let context: CodexRolloutQualificationContext | undefined;
      try {
        context = await this.refreshQualification?.();
      } catch {
        /* a failed probe is unknown evidence, never Idle */
      }
      if (!context) return;
      let rollout: { openTurn: boolean; identity: string } | undefined;
      try {
        const path = this.rollout.path;
        const st = statSafe(path);
        const inferred = await inferRolloutRawStatus(path, st);
        // Only an EXACT authority result counts. A typed bounded fallback is a catch-up state, which
        // is precisely the inferred evidence R0c.1 refused to publish. The identity comes from the
        // SAME stat the scan answered about, so it describes those exact bytes.
        if (st && inferred.kind === 'authority') {
          rollout = {
            openTurn: inferred.status === 'working',
            identity: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`,
          };
        }
      } catch {
        /* unreadable source is unknown evidence */
      }
      const decision = decideCodexObserveRunState({
        // The SAME qualification discovery and the watcher run, so a repaired Observe owner and the
        // row discovery would publish for it cannot disagree by construction.
        qualified: rollout ? qualifyCodexRolloutStatus(rollout.openTurn ? 'working' : 'idle', context) : 'idle',
        rollout,
        heldIdentity: this.retirementHoldIdentity,
      });
      this.retirementHoldIdentity = decision.heldIdentity;
      if (!decision.next || this.info.status === decision.next) return;
      // The status vocabulary carries only running/idle, so exact Needs input — a Working run state
      // that additionally blocks on the user — is emitted as `running` and the finer projection is
      // written after, where the Hub's adapter-status fold picks it up. Real permission/question
      // frames remain the only route to exact Needs input for an owned connection; this preserves
      // what discovery already publishes for the same row.
      this.emit({ type: 'status', status: decision.next === 'idle' ? 'idle' : 'running' });
      this.info.status = decision.next;
    })().finally(() => {
      if (this.repairInFlight === flight) this.repairInFlight = undefined;
    });
    this.repairInFlight = flight;
    return flight;
  }

  private emit(m: AgentMessage): void {
    for (const h of this.handlers) {
      try {
        h(m);
      } catch {
        /* isolate one bad subscriber */
      }
    }
  }

  async getHistory(): Promise<AgentMessage[]> {
    // Position-preserving parse: each newline segment maps to its raw index (blank/malformed → null
    // slot that still occupies its index), so keys match the live tail's per-segment counter.
    const segs = await readRolloutSegmentsSettled(this.rollout, this.historyClock);
    return [...mapRollout(segs.map(parseLineOrNull), this.published), ...await this.getHistoryOverlays()];
  }

  async getHistoryOverlays(): Promise<AgentMessage[]> {
    // Observe has no runtime liveness authority. Clear cached running Codex cards
    // when reconnect falls back to this connection, while preserving known outcomes.
    return [{ type: 'event', name: 'codex.background-running-snapshot', payload: { keys: [] } }];
  }

  /** H1b: messages and identity from ONE captured rollout prefix, so an append stays compatible.
   *
   *  Asynchronous because the scan yields between chunks (H1c round 3): a large source costs this
   *  attach wall-clock time, never the broker's event loop. */
  async captureHistorySnapshot(
    sink: HistorySnapshotSink,
  ): Promise<HistorySnapshotCapture | HistorySnapshotRefusal | undefined> {
    this.captureInFlight += 1;
    // A follow-up capture in the same attach sequence supersedes the refusal fallback below.
    if (this.deferredFlushTimer) {
      clearTimeout(this.deferredFlushTimer);
      this.deferredFlushTimer = undefined;
    }
    try {
      await codexObserveCaptureTestHold();
      const captured = await captureFileHistoryInto(this.rollout, sink, this.published);
      // A completed bounded-tail capture leaves an exact watermark; a synthetic over-ceiling
      // baseline adopts it so this connection's live keys agree with the history it just served.
      if (captured && !('refusal' in captured)) this.adoptCaptureWatermark();
      return captured;
    } finally {
      this.captureInFlight -= 1;
      if (this.captureInFlight === 0) {
        if (!this.baselineSynthetic) {
          // Adopted: the read starts at the capture's stop position — capture-covered bytes are
          // discarded and the remainder goes out under record-index keys.
          this.flushDeferredDrain();
        } else if (this.initialCapturePending) {
          // No adoption (refusal/failure). The attach path typically tries another capture
          // immediately — an indexed refusal is followed by the bounded-tail capture — and it
          // must find the tail still unfed or its watermark can never be adopted. Hold the
          // deferred lines across that gap; release the initial hold on a short fallback if no
          // capture comes. Arm this even when no watcher event has fired yet, or the first later
          // append on a direct/refused connection would wait indefinitely.
          this.deferredFlushTimer = setTimeout(() => {
            this.deferredFlushTimer = undefined;
            if (this.captureInFlight === 0) {
              this.initialCapturePending = false;
              this.flushDeferredDrain();
            }
          }, CODEX_OBSERVE_DEFERRED_FLUSH_MS);
        }
      }
    }
  }

  private flushDeferredDrain(): void {
    if (!this.deferredDrainPending) return;
    this.deferredDrainPending = false;
    if (this.watcher) this.drainTail();
  }

  getHistorySourceIdentity(): HistorySourceIdentity | undefined {
    return fileHistorySourceIdentity(this.rollout);
  }

  async listModels(): Promise<ModelOption[]> {
    // Observe must stay read-only and zero-cost; expose only the current model Codex persisted.
    // docs/architecture/client-ui.md requires the UI to show this as locked.
    return this.info.currentModel ? [codexCurrentModelOption(this.info.currentModel, this.info.model)] : [];
  }

  async listModes(): Promise<ModeOption[]> {
    return this.info.currentMode ? [codexModeOption(this.info.currentMode)] : [];
  }

  private startTail(): void {
    try {
      this.watcher = watch(this.rollout.path, () => setTimeout(() => this.drainTail(), 80));
    } catch {
      /* fs.watch unsupported here → history-only (no live follow) */
    }
  }

  /** The thread was rewound, so the file read so far gets no more records: tail the new one from its
   *  end and have the clients reload, which is what takes the rewound turns off their screens. */
  followRollout(rollout: CodexThreadRollout): Promise<void> {
    this.following = this.following.catch(() => {}).then(async () => {
      if (this.closed || !rewoundSince(this.rollout, rollout)) return;
      this.moving = true;
      try {
        this.watcher?.close();
        this.watcher = undefined;
        for (const timer of [this.deferredTimer, this.deferredFlushTimer]) if (timer) clearTimeout(timer);
        this.deferredTimer = undefined;
        this.deferredFlushTimer = undefined;
        // An answer still held for its paired record is in the reloaded history, or was rewound.
        this.deferredAssistant = undefined;
        this.deferredDrainPending = false;
        this.retirementHoldIdentity = undefined;
        this.tailBuf = '';
        this.tailLinesConsumed = 0;
        this.decoder = new TextDecoder();
        this.rollout = rollout;
        // Record numbers after the cut now name other records. Replaced, not cleared: a history read
        // of the old file may still be adding to it.
        this.published = new CodexPublishedIdentities();
        await this.start();
      } finally {
        this.moving = false;
      }
      if (this.closed) return;
      if (this.handlers.size > 0 && !this.watcher) this.startTail();
      this.emit({ type: 'status', status: this.info.status === 'idle' ? 'idle' : 'running' });
      this.emit(CODEX_REWOUND);
      this.drainTail(); // records written while the new file was being read
    });
    return this.following;
  }

  /** Read bytes appended past `offset`, map each newly-completed line, emit. Best-effort enrichment:
   *  a patch_apply_end/exec_command_end/function_call usually precedes the function_call_output, so
   *  the rolling liveEnrich map is populated in time; if not, the result just lacks a chip. */
  private drainTail(): void {
    if (this.closed || this.moving) return;
    // A synthetic baseline that could still adopt an in-flight capture's watermark must not
    // consume a line yet: doing so pins the synthetic byte base forever (adoptCaptureWatermark
    // refuses once anything is out). Defer — the bytes are still in the file, and the capture's
    // completion re-drains from whichever base survives (see captureHistorySnapshot).
    if (
      this.baselineSynthetic
      && this.tailLinesConsumed === 0
      && this.tailBuf === ''
      && (
        this.initialCapturePending
        || this.captureInFlight > 0
        || this.deferredFlushTimer !== undefined
      )
    ) {
      this.deferredDrainPending = true;
      codexObserveNoteDeferredTail();
      return;
    }
    let bytes: Buffer;
    try {
      const { path, start } = this.rollout;
      const st = this.rollout.stat();
      if (!st || st.size <= this.offset) return;
      bytes = readBytesFrom(path, this.offset - start, st.size - this.offset);
      this.offset = st.size;
    } catch {
      return;
    }
    this.tailBuf += this.decoder.decode(bytes, { stream: true }); // partial multibyte chars held across reads
    let nl: number;
    while ((nl = this.tailBuf.indexOf('\n')) !== -1) {
      const raw = this.tailBuf.slice(0, nl);
      this.tailBuf = this.tailBuf.slice(nl + 1);
      this.tailLinesConsumed += 1; // once a line is out, a synthetic base can no longer be re-keyed
      const idx = this.lineIndex++; // consume the index FIRST — a blank/malformed line still advances it,
      const ln = parseLineOrNull(raw); // exactly as getHistory's position-preserving parse does (key alignment)
      // A null slot is not a record, so it settles nothing: the held line keeps waiting for a real
      // record or its timer, exactly as a whole-file map skips null slots looking for the pair.
      if (!ln) continue;
      // Whatever real record arrived settles a held assistant line, one way or the other.
      this.resolveDeferredAssistant(ln);
      this.accumulateLiveEnrich(ln);
      if (isDeferrableAssistantLine(ln)) {
        this.deferAssistant(ln, idx);
        continue;
      }
      const messages = mapLine(ln, idx, this.liveEnrich, this.liveRuntime, undefined, this.published);
      for (const m of messages) this.emit(m);
      recheckQueuedMessage(messages, ln.payload?.item?.client_id, ln.payload?.thread_id, (m) => this.emit(m));
    }
  }

  /** Accumulates one tailed line, then re-establishes the map's ceiling.
   *
   *  Work is proportional to the line just read plus whatever it evicts, never
   *  to the accumulated map. */
  private accumulateLiveEnrich(ln: any): void {
    this.liveEnrichStore.accumulate(ln);
    const rawId = ln?.payload?.call_id;
    this.liveEnrichStore.evictUntilWithin(
      CODEX_LIVE_ENRICH_MAX_ENTRIES,
      CODEX_LIVE_ENRICH_MAX_BYTES,
      rawId == null ? undefined : String(rawId),
    );
  }

  /** Hold one assistant line until the next line reveals whether the paired record carrying its
   *  native id follows. */
  private deferAssistant(ln: any, index: number): void {
    this.deferredAssistant = { ln, index };
    if (this.deferredTimer) clearTimeout(this.deferredTimer);
    // The pair is written with the event record, so it nearly always lands in this same drain and the
    // timer never fires. It exists for the record that is genuinely never paired (all mid-turn
    // commentary, and carrying no native id anywhere): that answer is emitted on the line-index
    // fallback rather than withheld — a differing key costs a duplicate, a withheld line costs the
    // text itself. The key that goes out is recorded, so a later history read cannot decide again.
    this.deferredTimer = setTimeout(() => this.resolveDeferredAssistant(null), ASSISTANT_PAIR_WAIT_MS);
  }

  private resolveDeferredAssistant(next: any): void {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = undefined;
    }
    const held = this.deferredAssistant;
    if (!held) return;
    this.deferredAssistant = undefined;
    for (const m of mapLine(held.ln, held.index, this.liveEnrich, this.liveRuntime, next, this.published)) this.emit(m);
  }

  // Observe is read-only: driving a Codex turn needs the app-server (resume increment).
  async sendPrompt(): Promise<void> {
    throw new Error('This Codex session is view-only here; driving requires an idle broker-owned resume session, not an active terminal-owned turn.');
  }
  async respondPermission(): Promise<void> {
    throw new Error('This Codex session is read-only in Observe mode. Tap Drive or use active terminal sync before approving.');
  }
  async answerQuestion(): Promise<void> {
    throw new Error('This Codex session is read-only in Observe mode. Tap Drive or use active terminal sync before answering.');
  }
  async rejectQuestion(): Promise<void> {
    throw new Error('This Codex session is read-only in Observe mode. Tap Drive or use active terminal sync before answering.');
  }
  async sendFile(_file: FileInput): Promise<void> {
    throw new Error('This Codex session is read-only in Observe mode. Tap Drive or use active terminal sync before uploading files.');
  }

  async close(): Promise<void> {
    this.closed = true;
    this.watcher?.close();
    this.watcher = undefined;
    if (this.deferredFlushTimer) {
      clearTimeout(this.deferredFlushTimer);
      this.deferredFlushTimer = undefined;
    }
    this.initialCapturePending = false;
    this.resolveDeferredAssistant(null); // last boundary: flush before the subscribers go away
    this.handlers.clear();
    this.liveEnrich.clear();
    this.published.clear(); // line indices only mean anything to the connection that published them
  }
}

type PendingRpc = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function nativeRpcRejected(error: unknown): boolean {
  return error instanceof Error && (error as Error & { rpcRejected?: unknown }).rpcRejected === true;
}

const NATIVE_SESSION_UNRESUMABLE_CODES = new Set([
  'SESSION_NOT_RESUMABLE',
  'THREAD_NOT_RESUMABLE',
  'SESSION_UNRESUMABLE',
  'THREAD_UNRESUMABLE',
  'SESSION_APP_ONLY',
  'THREAD_APP_ONLY',
  'APP_ONLY_SESSION',
  'APP_ONLY_THREAD',
  'SESSION_RESUME_UNSUPPORTED',
  'THREAD_RESUME_UNSUPPORTED',
]);

/** Codex refuses `thread/resume` (captured on 0.172.0) for a thread whose saved model provider
 *  this host can no longer serve: the provider left the config (`modelProviderNotConfigured`) or a
 *  managed policy requires another one (`modelProviderPolicyConflict`). Both arrive as `-32600`
 *  with the kind in `data.type` and a message that says what to restore. Only the user can change
 *  either, so a retry would be refused the same way: the session stays readable in Observe with
 *  that message. */
const CODEX_PROVIDER_REFUSAL_TYPES = new Set(['modelProviderNotConfigured', 'modelProviderPolicyConflict']);

const NATIVE_OWNERSHIP_CONFLICT_CODES = new Set([
  'ACTIVE_WRITER',
  'SESSION_ACTIVE_WRITER',
  'THREAD_ACTIVE_WRITER',
  'SESSION_ALREADY_HAS_ACTIVE_WRITER',
  'THREAD_ALREADY_HAS_ACTIVE_WRITER',
]);

function normalizedNativeSignal(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return normalized || undefined;
}

/** A native active-writer rejection is explicit session ownership evidence.
 * Codex Desktop currently runs a private stdio app-server, so the separate
 * shared daemon can truthfully report the thread absent even while Desktop
 * retains its writer. In that case thread/resume is the first native boundary
 * that can identify the conflict. Keep the match limited to exact structured
 * signals or the observed native phrase; a generic -32600 remains retryable. */
function nativeOwnershipConflictRejection(error: unknown): boolean {
  if (!nativeRpcRejected(error)) return false;
  const rpcError = error as Error & { rpcCode?: unknown; rpcData?: unknown };
  const data = rpcError.rpcData && typeof rpcError.rpcData === 'object'
    ? rpcError.rpcData as Record<string, unknown>
    : undefined;
  const signals = [data?.code, data?.reason, data?.kind];
  if (signals.some((value) => {
    const normalized = normalizedNativeSignal(value);
    return normalized !== undefined && NATIVE_OWNERSHIP_CONFLICT_CODES.has(normalized);
  })) return true;
  return /\balready has an active writer\b/i.test(rpcError.message);
}

/** Only explicit native capability/rejection facts are permanent enough to
 *  call a session unresumable. Generic JSON-RPC rejection, including internal
 *  and invalid-request failures, remains a retryable Drive restore failure. */
function nativeSessionUnresumableRejection(error: unknown): boolean {
  if (!nativeRpcRejected(error)) return false;
  const rpcError = error as Error & { rpcCode?: unknown; rpcData?: unknown };
  if (rpcError.rpcCode === -32601) return true; // thread/resume method unsupported
  const data = rpcError.rpcData && typeof rpcError.rpcData === 'object'
    ? rpcError.rpcData as Record<string, unknown>
    : undefined;
  const signals = [rpcError.rpcCode, data?.code, data?.reason, data?.kind, data?.capability];
  if (signals.some((value) => {
    const normalized = normalizedNativeSignal(value);
    return normalized !== undefined && NATIVE_SESSION_UNRESUMABLE_CODES.has(normalized);
  })) return true;
  if (typeof data?.type === 'string' && CODEX_PROVIDER_REFUSAL_TYPES.has(data.type)) return true;
  return data?.appOnly === true || data?.resumable === false;
}

function diagnosticStrings(value: unknown, out = new Set<string>(), seen = new Set<object>()): Set<string> {
  if (typeof value === 'string') {
    if (value) out.add(value);
    return out;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) diagnosticStrings(item, out, seen);
    return out;
  }
  for (const item of Object.values(value as Record<string, unknown>)) diagnosticStrings(item, out, seen);
  return out;
}

function nativeRpcDiagnostic(
  error: unknown,
  sensitiveValues: readonly unknown[] = [],
): Pick<CodexAttachDiagnostic, 'nativeCode' | 'message'> {
  const redactions = new Set<string>();
  for (const value of sensitiveValues) diagnosticStrings(value, redactions);
  let message = error instanceof Error ? error.message : compactText(error);
  for (const sensitive of [...redactions].sort((a, b) => b.length - a.length)) {
    message = message.split(sensitive).join('[redacted]');
  }
  if (!(error instanceof Error)) return { message: compactText(message) };
  const rpcCode = (error as Error & { rpcCode?: unknown }).rpcCode;
  return {
    ...(rpcCode !== undefined ? { nativeCode: compactText(rpcCode) } : {}),
    message: compactText(message),
  };
}

async function boundedProcessExit(
  proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>,
  timeoutMs: number,
): Promise<{ exited: boolean; code?: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.exited.then((code) => ({ exited: true as const, code })),
      new Promise<{ exited: false }>((resolve) => {
        timer = setTimeout(() => resolve({ exited: false }), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type PendingApproval = {
  rpcId: number | string;
  method: string;
  params: any;
};

type PendingQuestion = {
  rpcId: number | string;
  method: string;
  params: any;
};

type CodexTransport = 'stdio' | 'daemon-proxy';

class CodexUnixSocketTransport {
  private socket: Socket | undefined;
  private buffer = Buffer.alloc(0);
  private connected = false;
  private closed = false;

  constructor(
    private readonly socketPath: string,
    private readonly onMessage: (line: string) => void,
    private readonly onError?: (message: string) => void,
    private readonly onClose?: () => void,
  ) {}

  connect(timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      this.socket = socket;
      const key = randomBytes(16).toString('base64');
      let handshake = Buffer.alloc(0);
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => finish(new Error('Codex daemon WebSocket handshake timed out')), timeoutMs);
      socket.on('connect', () => {
        socket.write(
          [
            'GET / HTTP/1.1',
            'Host: localhost',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n'),
        );
      });
      socket.on('data', (chunk) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!this.connected) {
          handshake = Buffer.concat([handshake, data]);
          const idx = handshake.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const header = handshake.subarray(0, idx).toString('utf8');
          if (!/^HTTP\/1\.[01] 101\b/.test(header)) {
            finish(new Error(`Codex daemon WebSocket upgrade failed: ${header.split('\r\n')[0] || 'no status'}`));
            socket.destroy();
            return;
          }
          this.connected = true;
          finish();
          const rest = handshake.subarray(idx + 4);
          if (rest.length) this.consume(rest);
          return;
        }
        this.consume(data);
      });
      socket.on('error', (err) => {
        this.onError?.(String(err?.message ?? err));
        finish(err instanceof Error ? err : new Error(String(err)));
      });
      socket.on('close', () => {
        finish(new Error('Codex daemon connection closed'));
        if (!this.closed) this.onClose?.();
        this.closed = true;
      });
    });
  }

  write(obj: unknown): void {
    if (!this.socket || this.closed) return;
    this.socket.write(webSocketFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1));
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.buffer = Buffer.alloc(0);
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = readWebSocketFrame(this.buffer);
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.bytes);
      if (frame.opcode === 0x1) {
        this.onMessage(frame.payload.toString('utf8'));
      } else if (frame.opcode === 0x8) {
        if (!this.closed) this.onClose?.();
        this.close();
        return;
      } else if (frame.opcode === 0x9 && this.socket && !this.closed) {
        this.socket.write(webSocketFrame(frame.payload, 0xA));
      }
    }
  }
}

function webSocketFrame(payload: Buffer, opcode: number): Buffer {
  const mask = randomBytes(4);
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
      : payload.length <= 0xffff
        ? Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 126]), u16(payload.length)])
        : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), u64(payload.length)]);
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) out[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, mask, out]);
}

function readWebSocketFrame(buf: Buffer): { opcode: number; payload: Buffer; bytes: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = Boolean(buf[1]! & 0x80);
  let len = buf[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off);
    off += 2;
  } else if (len === 127) {
    if (buf.length < off + 8) return null;
    const big = buf.readBigUInt64BE(off);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Codex daemon WebSocket frame is too large.');
    len = Number(big);
    off += 8;
  }
  const mask = masked ? buf.subarray(off, off + 4) : undefined;
  if (masked) off += 4;
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (mask) {
    const out = Buffer.alloc(len);
    for (let i = 0; i < len; i++) out[i] = payload[i]! ^ mask[i % 4]!;
    payload = out;
  }
  return { opcode, payload, bytes: off + len };
}

function u16(n: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(n);
  return buf;
}

function u64(n: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(n));
  return buf;
}

/** Monotonic per-process tiebreaker for [CodexResumeConnection.waitingPlaceholderEpoch]. */
let codexWaitingEpochCounter = 0;

/**
 * Broker-owned Codex app-server resume connection. JSONL framing intentionally mirrors Pi's
 * adapter shape, but the event mapper is Codex-v2-specific.
 */
class CodexResumeConnection implements SessionConnection {
  readonly historyUsesNativeOffsets = true;
  private readonly handlers = new Set<AgentMessageHandler>();
  /** The thread's delivery capability, active for this connection while it is open. */
  private outbox?: CodexSessionOutboxCapability;
  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  private daemon: CodexUnixSocketTransport | undefined;
  private daemonRuntimeFingerprint?: string;
  private daemonDisconnected = false;
  private reconnectFlight?: Promise<void>;
  private reqId = 0;
  /** When this connection last asked Codex to refresh a stale official model snapshot. */
  private modelCatalogRefreshAt = 0;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  /** Async `request_user_input_async` questions. Deliberately NOT in pendingQuestions: those settle
   *  when their turn ends, while an async question outlives it (a late answer opens a new turn). */
  private readonly asyncQuestions = new CodexAsyncQuestionTracker();
  /** Which synthetic waiting placeholders are ACTIVE (emitted and not yet resolved). A
   *  resolution frame may only be emitted for a placeholder that was actually emitted —
   *  turn completion/idle/system-error settling paths fire after every ordinary turn, and
   *  unconditionally emitting `*-resolved` there manufactured orphan "Permission resolved"/
   *  "Question resolved" cards in every client (CR2). */
  private readonly activeWaitingPlaceholders = new Map<'approval' | 'question', string>();
  /** Clients pair request/resolution frames by exact canonical id, and canonical history outlives
   *  this connection. A plain per-connection counter restarts at 1 after every reconnect (and after
   *  a broker restart), so a fresh post-reconnect placeholder could reuse an id whose resolution is
   *  already in history and render as instantly settled. The wall-clock epoch plus a per-process
   *  tiebreaker makes every connection's ids disjoint from every other's. */
  private readonly waitingPlaceholderEpoch =
    `${Date.now().toString(36)}-${(++codexWaitingEpochCounter).toString(36)}`;
  /** Assistant identities this connection has already published from the rollout, so a re-read for an
   *  older page or a post-compaction refresh reproduces them instead of deciding again. */
  private published = new CodexPublishedIdentities();
  private waitingPlaceholderSequence = 0;
  private readonly skills = new Map<string, { name: string; path: string; description?: string }>();
  private readonly turnWaiters = new Set<(turnId: string | undefined) => void>();
  private promptChain: Promise<void> = Promise.resolve();
  private pendingPromptStarts = 0;
  private turnRunState: CodexTurnRunState = { kind: 'hydrating' };
  private bootstrapApplying = true;
  private bootstrapQueue: BootstrapQueuedMessage[] = [];
  private turnStartPending = false;
  private turnRunStateVersion = 0;
  private reconcileActiveTurnFlight?: Promise<void>;
  private reconcileActiveTurnFlightVersion = 0;
  /** Serializes the exact-evidence repair probe: the watcher self-check and the broker's
   *  contradiction hand-off can both fire within one watcher interval. */
  private repairRunStateFlight?: Promise<void>;
  private readonly recentlyCompletedTurnIds = new Set<string>();
  private readonly recentlyCompletedTurnOrder: string[] = [];
  private readonly completedTurnEvidence = new Map<string, CodexCompletedTurnEvidence>();
  private userSeq = 0;
  /** Our submitted userMessage clientId → the broker's PromptInput.clientMessageId, so the echoed
   *  item (key = clientId) is stamped with `clientKey` by EXACT identity, never by text. Bounded. */
  private readonly appSendClientKeys = new Map<string, string>();
  /**
   * turnId → that turn's opening prompt key, its monotonic ordinal, and a BOUNDED recent-item index
   * for idempotent re-delivery (CR4b).
   *
   * The ordinal is assigned from `count`, so a re-delivered `item/started` for a userMessage this
   * connection already echoed keeps its first key instead of inventing a second row. `opening` is
   * what lets a terminal `turn/completed` name the prompt this socket actually rendered, so the
   * footer lands on the open turn without waiting for a rollout replay.
   *
   * Retaining every item id and key per turn was bounded only by the TURN count: one long turn with
   * many steers grew for the connection's lifetime. Ownership needs exactly the first key, the
   * ordinal needs exactly a counter, and re-delivery is a short window — so the lookup keeps only
   * the {@link CODEX_TURN_RECENT_ITEM_LIMIT} most recent items. An item evicted from that window and
   * then re-delivered is issued a new ordinal rather than merged into another message: this lane
   * never merges two prompts to stay small.
   *
   * Bounded to {@link CODEX_TURN_USER_KEY_LIMIT} turns, oldest evicted first, and released with the
   * connection. Nothing here outlives the socket.
   */
  private readonly liveTurnUserKeys = new Map<string, LiveTurnUserKeys>();
  /** Generation ordinal per turn id whose reuse was PROVEN ({@link forgetCompletedTurn}); absent
   *  means generation one. Feeds {@link codexRunKey} so reused generations keep distinct canonical
   *  run identities downstream. */
  private readonly liveRunGeneration = new Map<string, number>();
  /** turnId → newest assistant text key emitted for it, same bound and lifetime. */
  private readonly liveTurnAssistantKeys = new Map<string, string>();
  private baselineSandboxPolicy: unknown;
  private liveRuntimeTotalMs = 0;
  private liveRuntimeTurnCount = 0;
  private liveRuntimeUpdatedAt: number | undefined;
  private readonly countedLiveRuntimeTurns = new Set<string>();
  private closeFlight: Promise<void> | undefined;
  private backgroundCommands?: CodexBackgroundCommands;

  setClientCount(count: number): void { this.backgroundCommands?.setClientCount(count); }
  private firstRealTurnStart = true;
  /** `undefined` = not yet read; `null` = read, the rollout records no provider. */
  private rolloutProviderCache: string | null | undefined;

  constructor(
    private rollout: CodexThreadRollout,
    private readonly threadId: string,
    private readonly cwd: string | undefined,
    readonly info: SessionInfo,
    private readonly transport: CodexTransport = 'stdio',
    private readonly reportDiagnostic: CodexAttachDiagnosticReporter = emitCodexAttachDiagnostic,
    private readonly startupTimeoutMs = CODEX_RESUME_START_TIMEOUT_MS,
    private readonly processStopTimeoutMs = CODEX_RESUME_PROCESS_STOP_TIMEOUT_MS,
    private readonly onDaemonLost?: () => void,
    private readonly goalPauseTurnWaitMs = 3000,
    private readonly resolveTitle?: (nativeName: unknown) => Promise<CodexTitle>,
    /** The thread's delivery capability: the remembered one, or (`issue`) a new one for a cold load. */
    private readonly outboxRoute?: (issue: boolean) => CodexSessionOutboxCapability | undefined,
    private readonly home = CODEX_HOME,
  ) {}

  private diagnostic(diagnostic: Omit<CodexAttachDiagnostic, 'threadId'>): void {
    try {
      this.reportDiagnostic({ threadId: this.threadId, ...diagnostic });
    } catch {
      /* diagnostics never change connection behavior */
    }
  }

  private emit(m: AgentMessage): void {
    for (const h of this.handlers) {
      try {
        h(m);
      } catch {
        /* isolate */
      }
    }
  }

  subscribe(handler: AgentMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async start(): Promise<void> {
    try {
      await this.startConnection();
    } catch (error) {
      // Startup owns every resource it creates until the final successful
      // return. A rejected/timed-out initialize or resume therefore cannot
      // escape with a child, socket, timer, or pending RPC behind it.
      await this.close();
      throw error;
    }
  }

  /** The thread was rewound: read its new file from here on, and have the clients reload. */
  followRollout(rollout: CodexThreadRollout): void {
    if (!rewoundSince(this.rollout, rollout)) return;
    this.rollout = rollout;
    // Record numbers after the cut now name other records. Replaced, not cleared: a history read of
    // the old file may still be adding to it.
    this.published = new CodexPublishedIdentities();
    this.emit(CODEX_REWOUND);
    // The rewind reloaded the thread, so a turn it cut short may never report its end.
    if (!this.daemonDisconnected) void this.requestRunStateRepair().catch(() => {});
  }

  private async startConnection(): Promise<void> {
    // A thread rewound while the daemon was gone sent this connection nothing.
    if (this.daemonDisconnected) this.followRollout(codexThreadRolloutOf(this.rollout.path, join(this.home, 'sessions')));
    // Rollout evidence exists before either app-server transport reconnects. Admit its exact open
    // turn first so a weak thread/resume idle/notLoaded frame cannot manufacture an Idle gap. A
    // later exact matching terminal retires it through the same generic turn-id fence used for
    // main and subagent threads.
    const rolloutActiveTurnId = await exactActiveRolloutTurnId(this.rollout.path);
    const storedCreateModel = this.info.currentModel
      ? { ...this.info.currentModel }
      : undefined;
    if (rolloutActiveTurnId && !this.recentlyCompletedTurnIds.has(rolloutActiveTurnId)) this.markRunning(rolloutActiveTurnId);
    const bin = resolveBin('codex') ?? 'codex';
    if (this.transport === 'daemon-proxy') {
      const sock = codexAppServerSock(this.home);
      if (!sock) throw new Error('Codex sync server mode is enabled, but the app-server daemon socket is not configured or present.');
      const daemon = new CodexUnixSocketTransport(sock,
        (line) => { if (this.daemon === daemon) this.onLine(line); },
        (message) => this.emit({ type: 'error', message: message.slice(0, 220) }),
        () => { if (this.daemon === daemon && !this.closeFlight) this.daemonLost(); });
      this.daemon = daemon;
      await this.daemon.connect();
      this.daemonRuntimeFingerprint = JSON.stringify(inspectCodexRuntimeSocket(sock).fingerprint);
    } else {
      this.proc = spawnCodex(bin, ['app-server', '--stdio'], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        cwd: this.cwd && existsSync(this.cwd) ? this.cwd : undefined,
        env: codexProcessEnv(this.home),
      });
      this.diagnostic({
        event: 'child-lifecycle',
        transport: this.transport,
        outcome: 'spawned',
        pid: this.proc.pid,
      });
      const split = createJsonlSplitter((line) => this.onLine(line));
      void (async () => {
        const reader = this.proc!.stdout.getReader();
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            split(decoder.decode(value, { stream: true }));
          }
        } catch {
          /* process ended */
        }
      })();
      void (async () => {
        const reader = this.proc!.stderr.getReader();
        const decoder = new TextDecoder();
        let stderr = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            stderr += decoder.decode(value, { stream: true });
          }
        } catch {
          /* process ended */
        }
        const line = stderr.trim().split('\n').find((s) => s.trim());
        if (line && this.proc) this.emit({ type: 'error', message: line.slice(0, 220) });
      })();
    }

    this.diagnostic({ event: 'rpc-stage', transport: this.transport, stage: 'initialize', outcome: 'started' });
    try {
      await this.rpc('initialize', {
        clientInfo: brokerClientInfo(),
        capabilities: { experimentalApi: true, requestAttestation: false },
      }, this.startupTimeoutMs);
      this.diagnostic({ event: 'rpc-stage', transport: this.transport, stage: 'initialize', outcome: 'succeeded' });
    } catch (error) {
      this.diagnostic({
        event: 'rpc-stage',
        transport: this.transport,
        stage: 'initialize',
        outcome: nativeRpcRejected(error) ? 'rejected' : 'failed-or-timed-out',
        ...nativeRpcDiagnostic(error),
      });
      throw error;
    }
    this.write({ method: 'initialized', params: {} });
    // Rejoin vs cold load: an already-loaded thread carries live settings someone may have explicitly
    // set (an app pick or a synced terminal) — trust the resume response. A COLD load initializes the
    // thread from the daemon's config defaults (verified 0.144.1: resume ignores the rollout's
    // approval_policy/approvals_reviewer AND model), so the session's last-used mode and model must be restored from the
    // rollout tail or every reopen silently resets to "ask permission" on the config-default model.
    let alreadyLoaded = false;
    try {
      // Short timeout: this is an attach-path pre-check; a server that cannot answer it quickly
      // (older binary, minimal fake) must degrade to the cold-load path, not stall the attach.
      alreadyLoaded = (await loadedCodexThreadIds((m, p) => this.rpc(m, p, 5000))).has(this.threadId);
    } catch {
      /* fresh stdio server or older daemon: treat as a cold load */
    }
    this.diagnostic({ event: 'rpc-stage', transport: this.transport, stage: 'thread/resume', outcome: 'started' });
    // Profile Drive parity: a session started with `codex -p <profile>` records a provider that
    // lives only in `$CODEX_HOME/<profile>.config.toml`, which this app-server never loaded — native
    // `thread/resume` refuses it ("Model provider `X` not found") and the row is permanently Observe.
    // Supplying the definition through the per-thread `config` override makes the provider resolvable
    // and the subsequent cold-restore settings update lands (probes B/C, 0.149.0). Undefined when the
    // base config already resolves the provider, and when nobody defines it — the second case stays
    // honestly Observe rather than resuming onto the process default provider.
    const rolloutProvider = this.rolloutModelProvider();
    const rolloutModel = this.info.currentModel?.modelID ?? this.info.model;
    const threadConfig = codexThreadConfigOverride(
      rolloutProvider,
      rolloutModel,
      this.info.currentModel?.variant,
      providerOptions(this.home),
    );
    // A cold load takes the thread's delivery leaf with its config; a loaded thread keeps whatever it
    // was loaded with (a new `config` is ignored there), so only a capability it already carries applies.
    const outbox = this.outboxRoute?.(!alreadyLoaded);
    const resumeConfig = alreadyLoaded ? undefined : withCodexSessionOutbox(threadConfig, outbox);
    let resumed: any;
    try {
      resumed = await this.rpc('thread/resume', {
        threadId: this.threadId,
        // Codex refuses a rewound thread by any file but its current one, and picks that by id.
        ...(this.rollout.rewound ? {} : { path: this.rollout.path }),
        cwd: this.cwd,
        // A config override rebuilds Codex's loaded thread settings from the base defaults
        // (observed on 0.164.0), replacing a profile's live model with GPT. Loaded threads already
        // have their provider/catalog; only a cold load needs that material injected.
        ...(resumeConfig ? { config: resumeConfig } : {}),
        // A resume response populates thread.turns by default. That made the
        // 451 MB Computer Use session serialize and synchronously JSON.parse
        // its complete native history on the broker event loop before the
        // startup timer could fire. Ask the native protocol for metadata/live
        // state only; the bounded page below retains the one recent turn used
        // to seed run state. This is capability-driven for every thread, never
        // a title, origin, content, or rollout-size classification.
        excludeTurns: true,
        // Requesting raw events during resume would create a second live content channel. Keep it off.
        initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' },
      }, this.startupTimeoutMs);
      this.diagnostic({ event: 'rpc-stage', transport: this.transport, stage: 'thread/resume', outcome: 'succeeded' });
    } catch (error) {
      const rejected = nativeRpcRejected(error);
      // The injected provider definition can carry a bearer token. A server that echoes our params
      // back inside a rejection message would otherwise put it in an attach diagnostic, so every
      // string leaf of the override joins the redaction set (the provider NAME is a key, not a
      // value, so ``Model provider `vllm-hpc` not found`` stays readable).
      const facts = nativeRpcDiagnostic(error, [this.threadId, this.rollout.path, this.cwd, resumeConfig ?? threadConfig]);
      this.diagnostic({
        event: 'rpc-stage',
        transport: this.transport,
        stage: 'thread/resume',
        outcome: rejected ? 'rejected' : 'failed-or-timed-out',
        ...facts,
      });
      if (nativeOwnershipConflictRejection(error)) {
        throw new OwnershipConflictError(
          'Codex refused Take over because this session already has an active writer.',
          'native-active-writer',
        );
      }
      if (nativeSessionUnresumableRejection(error)) {
        throw new NativeSessionUnresumableError(
          `Codex could not resume this session for app control: ${facts.message ?? 'the native runtime rejected thread/resume'}`,
          facts.nativeCode,
        );
      }
      throw error;
    }
    if (outbox && outbox !== this.outbox) this.outbox?.deactivate(this);
    if (outbox?.activate(this)) this.outbox = outbox;
    await this.applyResumedThreadState(resumed);
    if (resumed?.model) {
      const providerID = String(resumed.modelProvider ?? 'openai');
      const modelID = String(resumed.model);
      const profile = resolveCodexProfile(providerID, modelID, undefined, providerOptions(this.home))?.name;
      this.info.currentModel = {
        providerID,
        modelID,
        ...(profile ? { variant: profile } : {}),
        reasoningEffort: resumed?.reasoningEffort ? String(resumed.reasoningEffort) : undefined,
      };
    }
    // Codex keeps a thread's speed across a cold load and through the settings restored below.
    const serviceTier = firstMetadataString([resumed], ['serviceTier']);
    if (serviceTier) this.info.currentServiceTier = serviceTier;
    else delete this.info.currentServiceTier;
    let approvalPolicy: unknown = resumed?.approvalPolicy;
    let approvalsReviewer: unknown = resumed?.approvalsReviewer;
    let sandboxPolicy: unknown = resumed?.sandbox;
    if (!alreadyLoaded) {
      const restored = await this.restoreRolloutThreadSettings();
      const rolloutHadMode = !!restored && (
        restored.approvalPolicy !== undefined ||
        restored.approvalsReviewer !== undefined ||
        restored.sandboxPolicy !== undefined
      );
      if (restored) {
        approvalPolicy = restored.approvalPolicy ?? approvalPolicy;
        approvalsReviewer = restored.approvalsReviewer ?? approvalsReviewer;
        sandboxPolicy = restored.sandboxPolicy ?? sandboxPolicy;
        if (restored.model) {
          // `restored.modelProvider` now comes from session_meta when turn_context has none, which
          // it never does — before that, every cold-restored non-OpenAI session was labelled
          // `openai` here. The literal remains only as the last resort for a rollout with no
          // provider anywhere (codex's own default).
          const providerID =
            restored.modelProvider ?? this.info.currentModel?.providerID ?? 'openai';
          const profile = resolveCodexProfile(providerID, restored.model, undefined, providerOptions(this.home))?.name;
          this.info.currentModel = {
            providerID,
            modelID: restored.model,
            ...(profile ? { variant: profile } : {}),
            ...(restored.effort ? { reasoningEffort: restored.effort } : {}),
          };
        }
      }
      // Empty Codex rollouts persist model_provider in session_meta but no
      // model. A fresh app-server therefore resumes them on its own default.
      // Reapply the app's durable create-time choice until a real turn_context
      // becomes the native source of truth.
      if (!restored?.model && storedCreateModel) {
        try {
          await this.rpc('thread/settings/update', {
            threadId: this.threadId,
            model: storedCreateModel.modelID,
            modelProvider: storedCreateModel.providerID,
            ...(storedCreateModel.reasoningEffort
              ? { effort: storedCreateModel.reasoningEffort }
              : {}),
          }, 5000);
          this.info.model = storedCreateModel.modelID;
          this.info.currentModel = storedCreateModel;
        } catch {
          // Older app-servers that cannot apply an exact provider/model keep
          // their native resume result; never claim a selection that did not land.
        }
      }
      // Never-configured session (no turn_context mode in the rollout): the daemon's config default
      // would govern — usually "ask permission". Always assert the complete canonical app-default
      // tuple. Comparing only the derived product mode is insufficient because legacy
      // `never + user + safe` also derives to Approve for me but disables Codex's auto reviewer.
      // Recorded modes above and already-loaded threads are untouched; an explicit pick (app or
      // terminal) still overrides.
      if (!rolloutHadMode) {
        const def = codexPermissionMode(CODEX_DEFAULT_SESSION_MODE, safeCodexSandboxPolicy(sandboxPolicy, this.cwd));
        try {
          await this.rpc('thread/settings/update', {
            threadId: this.threadId,
            approvalPolicy: def.approvalPolicy,
            approvalsReviewer: def.approvalsReviewer,
            ...(def.sandboxPolicy !== undefined ? { sandboxPolicy: def.sandboxPolicy } : {}),
          }, 5000);
          approvalPolicy = def.approvalPolicy;
          approvalsReviewer = def.approvalsReviewer;
          sandboxPolicy = def.sandboxPolicy ?? sandboxPolicy;
        } catch {
          /* older server without settings/update — the config default stands */
        }
      }
    }
    this.baselineSandboxPolicy = safeCodexSandboxPolicy(sandboxPolicy, this.cwd);
    this.info.currentMode = codexModeFromSettings(approvalPolicy, approvalsReviewer, sandboxPolicy);
    if (this.resolveTitle) Object.assign(this.info, { titlePending: undefined, ...await this.resolveTitle(resumed?.thread?.name) });
    else if (resumed?.thread?.name) this.info.title = String(resumed.thread.name);
    const reconnected = this.transport === 'daemon-proxy' && this.daemonDisconnected;
    if (reconnected) this.daemonDisconnected = false;
    this.refreshSyncHint();
    if (reconnected) {
      this.info.control = codexControlState({
        canResume: true, driveState: 'driving', terminalSyncActive: false,
        terminalSyncPresence: 'absent', terminalSyncAction: 'join',
        terminalSyncHint: this.info.terminalSyncHint, syncEnabled: true,
      });
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { control: this.info.control, terminalSyncHint: this.info.terminalSyncHint } });
    }
    const backgroundRuntime = this.daemon ? inspectCodexRuntimeSocket(codexAppServerSock(this.home)).fingerprint : undefined;
    this.backgroundCommands = new CodexBackgroundCommands(this.threadId,
      JSON.stringify([this.threadId, backgroundRuntime ?? this.waitingPlaceholderEpoch]),
      (method, params, timeout) => this.rpc(method, params, timeout), (message) => this.emit(message));
    this.bootstrapApplying = false;
    await this.flushBootstrapQueue();
    this.diagnostic({
      event: 'child-lifecycle',
      transport: this.transport,
      outcome: 'start-complete',
      pid: this.proc?.pid,
      pendingRpcCount: this.pendingRpc.size,
    });
  }

  /** Cold load only: push the rollout tail's approval/reviewer/sandbox/model settings into the freshly loaded
   *  thread so the daemon's config default does not masquerade as this session's mode OR model (a cold
   *  resume returns the config default for both — maintainer's spark session reopened as gpt-5.6-sol, and
   *  every undirty prompt would then RUN on sol). Model values are restored verbatim from the rollout:
   *  codex accepts them unvalidated (probed 0.144.3), same trust as the `-m` in the sync hint. Returns
   *  what was restored, or null when the rollout has no turn_context or the server lacks the RPC. */
  private async restoreRolloutThreadSettings(): Promise<{ approvalPolicy?: unknown; approvalsReviewer?: unknown; sandboxPolicy?: unknown; model?: string; modelProvider?: string; effort?: string } | null> {
    let ctx = readRolloutTurnContext(this.rollout.path, 'tail');
    // A rewound thread's new file has no settings until its first turn.
    for (const { path } of [...this.rollout.earlier].reverse()) ctx ??= readRolloutTurnContext(path, 'tail');
    const approvalPolicy = ctx?.approval_policy ?? ctx?.approvalPolicy;
    const approvalsReviewer = ctx?.approvals_reviewer ?? ctx?.approvalsReviewer;
    const sandboxPolicy = wireSandboxPolicyFromRollout(ctx?.sandbox_policy ?? ctx?.sandboxPolicy);
    const model = firstMetadataString([ctx], ['model', 'modelID', 'modelId', 'model_id']);
    // turn_context carries the model but NEVER the provider — measured over a 125-rollout sample:
    // 2,575 turn_context lines, 0 with `model_provider`; 139 session_meta lines, 139 with it. Reading
    // only turn_context therefore always returned undefined, which is why the caller's `?? 'openai'`
    // mislabelled every cold-restored non-OpenAI session.
    const modelProvider =
      firstMetadataString([ctx], ['modelProvider', 'model_provider', 'provider']) ?? this.rolloutModelProvider();
    const effort = firstMetadataString([ctx], ['effort', 'reasoningEffort', 'reasoning_effort', 'model_reasoning_effort']);
    if (approvalPolicy === undefined && approvalsReviewer === undefined && sandboxPolicy === undefined && !model) return null;
    const settings = {
      threadId: this.threadId,
      ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
      ...(approvalsReviewer !== undefined ? { approvalsReviewer } : {}),
      ...(sandboxPolicy !== undefined ? { sandboxPolicy } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
    // A cold resume initializes the thread from the process config default, so restoring the model
    // without its provider is exactly the masquerading case this method exists to prevent: the model
    // name would park on the default provider and the first turn would run against the wrong
    // endpoint. `modelProvider` on `thread/settings/update` is not in 0.149's stable schema, so it is
    // sent as a probe and retried without it — an older server keeps today's mode/model restore
    // instead of losing the whole update to one unknown field.
    if (modelProvider) {
      try {
        await this.rpc('thread/settings/update', { ...settings, modelProvider }, 5000);
        return { approvalPolicy, approvalsReviewer, sandboxPolicy, model, modelProvider, effort };
      } catch {
        /* server without modelProvider support — fall through to the settings it does accept */
      }
    }
    try {
      await this.rpc('thread/settings/update', settings, 5000);
      return { approvalPolicy, approvalsReviewer, sandboxPolicy, model, modelProvider, effort };
    } catch {
      return null;
    }
  }

  /** `model_provider` from session_meta (rollout line 1), the only record that carries it. Cached:
   *  codex writes it once, at session creation, and it never changes for the life of the rollout. */
  private rolloutModelProvider(): string | undefined {
    if (this.rolloutProviderCache === undefined) {
      this.rolloutProviderCache =
        firstMetadataString([readSessionMeta(this.rollout.path)], ['modelProvider', 'model_provider', 'provider']) ?? null;
    }
    return this.rolloutProviderCache ?? undefined;
  }

  /** Rebuild the advertised sync command whenever this conn learns a new current model. The roster
   *  overlays an OPEN conn's info over discovery rows, so a stale attach-time hint (built before the
   *  first turn recorded a model) would otherwise shadow the on-disk `-m` until reattach. */
  private refreshSyncHint(): void {
    const ts = this.info.control?.terminalSync;
    if (!this.info.terminalSyncHint && !ts?.supported) return; // sync disabled at attach time
    const hint = unavailableCodexSyncHint(codexTerminalSyncHint(
      this.threadId,
      this.cwd,
      this.info.currentModel?.modelID ?? this.info.model,
      this.info.currentModel?.providerID,
      this.info.currentModel?.variant,
      this.home,
    ), this.transport === 'stdio' || this.daemonDisconnected ? this.info.control?.terminalSync.reason ?? CODEX_DAEMON_UNAVAILABLE_REASON : undefined);
    if (!hint) return;
    this.info.terminalSyncHint = hint;
    if (ts?.supported && !ts.active && ts.command && hint.command) ts.command = hint.command;
  }

  private write(obj: unknown): void {
    if (this.daemon) {
      this.daemon.write(obj);
      return;
    }
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    try {
      this.proc.stdin.flush?.();
    } catch {
      /* ignore flush support differences in spawn environment */
    }
  }

  private daemonLost(): void {
    this.daemonDisconnected = true;
    this.daemon = undefined;
    this.onDaemonLost?.();
    this.backgroundCommands?.close();
    for (const p of this.pendingRpc.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex daemon connection closed.'));
    }
    this.pendingRpc.clear();
    this.bootstrapApplying = false;
    this.bootstrapQueue = [];
    const turnId = this.activeTurnId();
    const reason = 'Codex restarted; this turn was interrupted';
    if (turnId) {
      this.rememberCompletedTurn(turnId, { turn: { id: turnId, status: 'interrupted', completedAt: Date.now() }, interruptionMessage: reason });
    }
    this.markIdle();
    if (turnId) this.emitCompletedTurnEvidence(turnId, true, true);
    else {
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
      this.emit({ type: 'status', status: 'idle' });
    }
    this.asyncQuestions.clear();
    this.info.terminalSyncHint = unavailableCodexSyncHint(this.info.terminalSyncHint, CODEX_DAEMON_UNAVAILABLE_REASON);
    this.info.control = codexControlState({
      canResume: true, driveState: 'driving', terminalSyncActive: false,
      terminalSyncPresence: 'absent', terminalSyncAction: 'join',
      terminalSyncHint: this.info.terminalSyncHint, syncEnabled: true,
      syncUnavailableReason: CODEX_DAEMON_UNAVAILABLE_REASON,
    });
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { control: this.info.control, terminalSyncHint: this.info.terminalSyncHint } });
  }

  private async reconnectDaemon(): Promise<void> {
    if (!this.daemonDisconnected) return;
    if (this.closeFlight) throw new Error('Codex connection closed.');
    if (this.reconnectFlight) return this.reconnectFlight;
    const flight = (async () => {
      this.bootstrapApplying = true;
      try { await this.startConnection(); }
      catch (error) {
        this.daemon?.close();
        this.daemon = undefined;
        this.bootstrapApplying = false;
        this.bootstrapQueue = [];
        this.markIdle();
        throw error;
      }
    })().finally(() => { this.reconnectFlight = undefined; });
    this.reconnectFlight = flight;
    return flight;
  }

  async reconcileDaemonTransport(): Promise<void> {
    if (this.transport !== 'daemon-proxy' || this.closeFlight) return;
    if (this.daemon && JSON.stringify(inspectCodexRuntimeSocket(codexAppServerSock(this.home)).fingerprint) !== this.daemonRuntimeFingerprint) {
      this.daemon.close();
      this.daemonLost();
    }
    await this.reconnectDaemon();
  }

  private rpc<T = any>(method: string, params: unknown, timeoutMs = 30000): Promise<T> {
    const id = ++this.reqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(String(id))) reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      this.pendingRpc.set(String(id), { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  private makeCodexRpcError(payload: unknown): Error {
    if (payload && typeof payload === 'object') {
      const rpcErr = payload as { message?: unknown; code?: unknown; data?: unknown };
      const err: Error & { rpcCode?: unknown; rpcData?: unknown; rpcRejected?: true } = new Error(String(rpcErr.message ?? payload));
      err.rpcCode = rpcErr.code;
      err.rpcData = rpcErr.data;
      err.rpcRejected = true;
      return err;
    }
    const err: Error & { rpcRejected?: true } = new Error(String(payload));
    err.rpcRejected = true;
    return err;
  }

  private onLine(line: string): void {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    const id = obj?.id;
    if (id != null && ('result' in obj || 'error' in obj)) {
      const p = this.pendingRpc.get(String(id));
      if (p) {
        clearTimeout(p.timer);
        this.pendingRpc.delete(String(id));
        if (obj.error) p.reject(this.makeCodexRpcError(obj.error));
        else p.resolve(obj.result);
        return;
      }
    }
    if (id != null && obj?.method) {
      if (!this.shouldProcessInboundMessage(obj.method, obj.params)) {
        return;
      }
      if (this.bootstrapApplying && this.isThreadScopedMessage(obj.method)) {
        this.bootstrapQueue.push({ method: obj.method, rpcId: id, params: obj.params ?? {} });
        return;
      }
      this.handleServerRequest(obj.method, id, obj.params ?? {});
      return;
    }
    if (!obj?.method) return;
    if (!this.shouldProcessInboundMessage(obj.method, obj.params)) return;
    if (this.bootstrapApplying && this.isThreadScopedMessage(obj.method)) {
      this.bootstrapQueue.push({ method: obj.method, params: obj.params ?? {} });
      return;
    }
    this.handleNotification(obj.method, obj.params ?? {});
  }

  private shouldProcessInboundMessage(method: string, params: any): boolean {
    if (!params || typeof params !== 'object') return this.transport !== 'daemon-proxy' || !this.isThreadScopedMessage(method);
    if (params.threadId !== undefined) {
      return String(params.threadId) === this.threadId;
    }
    if (this.isThreadScopedMessage(method)) {
      return this.transport !== 'daemon-proxy';
    }
    return true;
  }

  private handleNotification(method: string, params: any): void {
    this.backgroundCommands?.notification(method, params);
    this.updateCurrentModelFromNative(params);
    switch (method) {
      case 'turn/started': {
        const startedTurnId = params?.turn?.id;
        if (typeof startedTurnId === 'string' && startedTurnId) {
          if (this.isReplayedTurnStart(startedTurnId, params?.turn)) {
            const settleTurn = this.turnRunState.kind !== 'active' || this.turnRunState.turnId === startedTurnId;
            const idleChanged = settleTurn && this.turnRunState.kind !== 'idle';
            if (settleTurn) this.markIdle();
            this.emitCompletedTurnEvidence(startedTurnId, settleTurn, idleChanged);
          } else {
            const newlyAdmitted = this.turnRunState.kind !== 'active' || this.turnRunState.turnId !== startedTurnId;
            this.markRunning(startedTurnId);
            if (newlyAdmitted) {
              this.emit({ type: 'status', status: 'running' });
              this.emitNativeRunSummary(params, 'running');
            }
          }
        } else {
          this.markUnknown();
          this.emit({ type: 'status', status: 'running' });
          this.emitNativeRunSummary(params, 'running');
        }
        return;
      }
      case 'turn/completed': {
        const completedTurnId = typeof params?.turn?.id === 'string' && params.turn.id ? String(params.turn.id) : undefined;
        if (!completedTurnId) {
          // There is no safe run key to retain for a missing-id completion, but its terminal error
          // and idle status are still useful when no newer active turn is present.
          if (this.turnRunState.kind === 'active') return;
          const idleChanged = this.turnRunState.kind !== 'idle';
          this.markIdle();
          this.settleExternallyResolved('approval');
          this.settleExternallyResolved('question');
          if (params?.turn?.status === 'failed' && params?.turn?.error) {
            this.emit({ type: 'error', message: compactText(params.turn.error) });
          }
          if (idleChanged) this.emit({ type: 'status', status: 'idle' });
          this.emitNativeRunSummary(params, codexRunStatusFromNative(params?.turn?.status));
          return;
        }
        this.rememberCompletedTurn(completedTurnId, params);
        const hasMatchingActiveTurn = this.turnRunState.kind === 'active' && completedTurnId === this.turnRunState.turnId;
        if (hasMatchingActiveTurn) {
          this.markIdle();
          this.emitCompletedTurnEvidence(completedTurnId, true, true);
          return;
        }
        // Do not let an old completion clear a newer active turn, but still preserve the terminal
        // evidence. A completion can arrive before the matching turn/start result in one read chunk.
        if (this.turnRunState.kind === 'active') {
          this.emitCompletedTurnEvidence(completedTurnId, false);
          return;
        }
        const idleChanged = this.turnRunState.kind !== 'idle';
        this.markIdle();
        this.emitCompletedTurnEvidence(completedTurnId, true, idleChanged);
        return;
      }
      case 'serverRequest/resolved':
        this.handleServerRequestResolved(params);
        return;
      case 'thread/settings/updated':
        this.handleThreadSettingsUpdated(params);
        return;
      case 'thread/status/changed':
        this.handleThreadStatusChanged(params);
        return;
      case 'thread/goal/updated':
        this.handleGoalUpdated(params);
        return;
      case 'thread/goal/cleared':
        this.handleGoalCleared(params);
        return;
      case 'turn/plan/updated': {
        const taskList = taskListStateFromCodexNativePlan(params);
        if (taskList) this.emit(taskList);
        return;
      }
      case 'item/started':
        this.handleItemStarted(params?.item, String(params?.turnId ?? ''));
        return;
      case 'item/completed':
        this.handleItemCompleted(params?.item, String(params?.turnId ?? ''));
        return;
      case 'item/agentMessage/delta':
        if (params?.delta) this.emit({ type: 'model-output', delta: String(params.delta), key: codexTextKey(params, 't') });
        return;
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta':
        if (params?.delta) this.emit({ type: 'thinking', delta: String(params.delta), key: codexTextKey(params, 'r') });
        return;
      case 'thread/tokenUsage/updated': {
        const u = params?.tokenUsage?.total;
        if (u) this.emit({ type: 'token-count', input: u.inputTokens, output: u.outputTokens, cacheRead: u.cachedInputTokens });
        return;
      }
      case 'thread/reverted':
        this.followRollout(codexThreadRolloutOf(this.rollout.path, join(this.home, 'sessions')));
        return;
      case 'thread/compacted':
        this.emit({
          type: 'history-reset',
          notice: 'Compacted the conversation.',
          semantic: { kind: 'compaction' },
        });
        return;
      case 'error':
        this.emit({ type: 'error', message: compactText(params?.error ?? params) });
        return;
      default:
        return;
    }
  }

  /**
   * Generation fence for a `turn/started` whose id this connection already retired (R0c.4 round 2).
   *
   * The replay guard exists because the daemon can redeliver a start after its completion — a
   * reconnect, a bootstrap flush, an out-of-order batch — and admitting that would resurrect a
   * finished turn. Keyed on the id ALONE it also swallows a genuine new turn that reuses the id,
   * which nothing in the protocol forbids. The runtime's own timestamps separate the two: a start
   * that began after the completion this connection recorded cannot be that completion's start.
   * Missing or equal timestamps prove nothing and stay on the replay side.
   *
   * A proven new generation forgets the retired record entirely; otherwise the new turn's own
   * completion would be swallowed by the exactly-once evidence guard it inherited.
   */
  private isReplayedTurnStart(turnId: string, startedTurn: any): boolean {
    if (!this.recentlyCompletedTurnIds.has(turnId)) return false;
    const completedTurn = this.completedTurnEvidence.get(turnId)?.params?.turn;
    const generation = codexTurnStartGeneration(
      timestampToMs(startedTurn?.startedAt ?? startedTurn?.started_at ?? startedTurn?.createdAt ?? startedTurn?.created_at),
      timestampToMs(completedTurn?.completedAt ?? completedTurn?.completed_at ?? completedTurn?.finishedAt ?? completedTurn?.finished_at),
    );
    if (generation === 'replay') return true;
    this.forgetCompletedTurn(turnId);
    return false;
  }

  private forgetCompletedTurn(turnId: string): void {
    this.recentlyCompletedTurnIds.delete(turnId);
    this.completedTurnEvidence.delete(turnId);
    const at = this.recentlyCompletedTurnOrder.indexOf(turnId);
    if (at !== -1) this.recentlyCompletedTurnOrder.splice(at, 1);
    // The runtime-total ledger is keyed by turn id too; a new generation must be countable again.
    this.countedLiveRuntimeTurns.delete(turnId);
    // Transcript identity is generation-scoped as well. Without this the new turn's footer names the
    // PREVIOUS generation's opening prompt and its newest answer — the summary would attach to
    // output the new turn never produced. The prompt ORDINAL deliberately survives (see
    // {@link beginCodexTurnGeneration}), which is also what keeps live and replay convergent.
    beginCodexTurnGeneration(this.liveTurnUserKeys.get(turnId));
    this.liveTurnAssistantKeys.delete(turnId);
    // Canonical RUN identity is generation-scoped too: entries exist only for ids that PROVED a
    // second generation, so this map stays tiny for any real session.
    this.liveRunGeneration.set(turnId, (this.liveRunGeneration.get(turnId) ?? 1) + 1);
  }

  private rememberCompletedTurn(turnId: string, params: any): void {
    if (!this.recentlyCompletedTurnIds.has(turnId)) {
      this.recentlyCompletedTurnIds.add(turnId);
      this.recentlyCompletedTurnOrder.push(turnId);
      while (this.recentlyCompletedTurnOrder.length > CODEX_RECENT_COMPLETED_TURN_LIMIT) {
        const expired = this.recentlyCompletedTurnOrder.shift();
        if (expired) {
          this.recentlyCompletedTurnIds.delete(expired);
          this.completedTurnEvidence.delete(expired);
        }
      }
    }
    if (!this.completedTurnEvidence.has(turnId)) {
      this.completedTurnEvidence.set(turnId, { params, emitted: false });
    }
  }

  private emitCompletedTurnEvidence(turnId: string, settleTurn: boolean, emitIdle: boolean = settleTurn): void {
    const evidence = this.completedTurnEvidence.get(turnId);
    if (!evidence || evidence.emitted) return;
    evidence.emitted = true;
    const params = evidence.params;
    const terminalStatus = codexRunStatusFromNative(params?.turn?.status);
    if (settleTurn) {
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
    }
    if (params?.turn?.status === 'failed' && params?.turn?.error) {
      this.emit({ type: 'error', message: compactText(params.turn.error) });
    }
    // The rollout records this marker as `turn_aborted`, but an attached
    // app-server connection sees the terminal state first as
    // `turn/completed`. Emit the same structured boundary here so a stopped
    // zero-output turn is correct immediately instead of only after refresh.
    // `evidence.emitted` makes this exactly-once even when completion wins the
    // race with `turn/started`.
    if (terminalStatus === 'cancelled') {
      this.emit({
        type: 'notice',
        message: params.interruptionMessage ?? CODEX_INTERRUPTED_NOTICE,
        semantic: {
          kind: 'interruption',
          reason: 'generic',
          turnId,
        },
      });
      if (params.interruptionMessage) this.emit({ type: 'notice', message: params.interruptionMessage });
    }
    if (emitIdle) this.emit({ type: 'status', status: 'idle' });
    this.emitNativeRunSummary(params, terminalStatus);
  }

  private isTurnSteerMismatchError(error: unknown): boolean {
    const anyErr = error as { message?: unknown; rpcCode?: unknown; rpcData?: unknown } | undefined;
    const code = anyErr?.rpcCode;
    if (code === 'expected_active_turn' || code === 'MISMATCHED_ACTIVE_TURN' || code === 'ACTIVE_TURN_MISMATCH') return true;
    const data = anyErr?.rpcData;
    const dataCode = typeof data === 'object' && data !== null ? String((data as any).code ?? (data as any).name ?? '') : '';
    if (dataCode && (dataCode === 'expected_active_turn' || dataCode === 'MISMATCHED_ACTIVE_TURN' || dataCode === 'ACTIVE_TURN_MISMATCH')) return true;
    const message = String(anyErr?.message ?? '').toLowerCase();
    return message.includes('expected active turn');
  }

  private canApplyReconciledState(expectedTurnRunVersion: number): boolean {
    return this.turnRunStateVersion === expectedTurnRunVersion
      && (this.turnRunState.kind === 'unknown' || this.turnRunState.kind === 'hydrating');
  }

  /**
   * Repair a DEFINITE latched run state from exact native evidence (R0c.4).
   *
   * {@link canApplyReconciledState} deliberately admits only unknown/hydrating, so a wrong-but-
   * definite Idle (or an Active pinned to a turn id the runtime no longer has) was unrepairable —
   * the steer path only got past it by forcing `markUnknown()` first, which is not something a
   * passive observer may do. This is the same reconciliation, version-fenced identically, with one
   * difference: the evidence must be exact. An in-progress turn id admits Working; an exact
   * non-active thread status retires an admitted turn ONLY with a matching terminal for that exact
   * id. Weak Idle/notLoaded frames, inferred scans, and recency reach none of this.
   *
   * Callers offer a contradiction, never an answer. Failure is unknown evidence and changes nothing.
   */
  requestRunStateRepair(): Promise<void> {
    if (this.daemonDisconnected) return this.reconnectDaemon();
    if (this.repairRunStateFlight) return this.repairRunStateFlight;
    const flight = this.repairRunStateFromNative().finally(() => {
      if (this.repairRunStateFlight === flight) this.repairRunStateFlight = undefined;
    });
    this.repairRunStateFlight = flight;
    return flight;
  }

  private async repairRunStateFromNative(): Promise<void> {
    // Bootstrap owns the initial projection and queues thread-scoped traffic behind itself; a repair
    // racing it would decide from a half-applied resume.
    if (this.bootstrapApplying) return;
    const expectedVersion = this.turnRunStateVersion;
    let read: any;
    try {
      read = await this.rpc('thread/read', { threadId: this.threadId, includeTurns: true }, 5000);
    } catch {
      try {
        read = await this.rpc('thread/turns/list', { threadId: this.threadId, limit: 1, sortDirection: 'desc' }, 5000);
      } catch {
        return; // an unavailable runtime is unknown evidence
      }
    }
    // Any live frame delivered while the probe was in flight is NEWER than what it read.
    if (this.turnRunStateVersion !== expectedVersion) return;
    const current = this.turnRunState.kind === 'active'
      ? { kind: 'active' as const, turnId: this.turnRunState.turnId }
      : { kind: this.turnRunState.kind };
    let evidence = readCodexNativeRunEvidence(read);
    const nativeEvidenceReads: any[] = [read];
    if (
      current.kind === 'active'
      && current.turnId
      && evidence.statusType
      && evidence.statusType !== 'active'
      && !evidence.terminalTurnIds.has(current.turnId)
    ) {
      try {
        // Codex may omit old turns from `thread/read`. Walk a bounded number of native pages so an
        // admitted turn just beyond the first page is still accounted for, while a pathological
        // history cannot make one watcher repair unbounded.
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        for (let page = 0; page < 10; page++) {
          const turns = await this.rpc(
            'thread/turns/list',
            {
              threadId: this.threadId,
              limit: 100,
              sortDirection: 'desc',
              ...(cursor ? { cursor } : {}),
            },
            5000,
          );
          nativeEvidenceReads.push(turns);
          evidence = mergeCodexNativeRunEvidence(evidence, readCodexNativeRunEvidence(turns));
          if (evidence.activeTurnId || evidence.terminalTurnIds.has(current.turnId)) break;
          // Cursors are opaque. Preserve the daemon's exact bytes; only the empty string terminates.
          const nextCursor = typeof turns?.nextCursor === 'string' ? turns.nextCursor : '';
          if (!nextCursor || seenCursors.has(nextCursor)) break;
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
      } catch {
        // The rollout proof below is the second exact source. Failure stays unknown.
      }
    }
    let rolloutTerminalTurnId: string | undefined;
    if (
      current.kind === 'active'
      && current.turnId
      && evidence.statusType
      && evidence.statusType !== 'active'
      && !evidence.terminalTurnIds.has(current.turnId)
      && !this.recentlyCompletedTurnIds.has(current.turnId)
      && await rolloutHasExactTerminalTurn(this.rollout.path, current.turnId)
    ) {
      rolloutTerminalTurnId = current.turnId;
    }
    // The bounded rollout proof above yields to the event loop. A delivered live frame is newer
    // than both reads and must win instead of being repaired over.
    if (this.turnRunStateVersion !== expectedVersion) return;
    const repair = decideCodexRunStateRepair(
      current,
      evidence,
      (turnId) => this.recentlyCompletedTurnIds.has(turnId) || rolloutTerminalTurnId === turnId,
    );
    if (repair.kind === 'none') return;
    // A repaired transition is a real turn boundary, so it takes the SAME lifecycle a delivered one
    // takes — run-summary open/close, footer, Attention observation, retention release. Emitting only
    // a status frame left the run key open in `ManagedConn.activeRunKeys` forever: retention stayed
    // active behind a visibly Idle session, and a terminal discovered by repair produced no footer.
    // Everything below routes through `completedTurnEvidence`, so the exactly-once guard is shared
    // with delivered terminals rather than duplicated.
    if (repair.kind === 'running') {
      const superseded = this.activeTurnId();
      if (superseded && superseded !== repair.turnId) {
        // The runtime reports a DIFFERENT turn in progress, so the one this owner held is over.
        // Close its lifecycle without settling to idle — a newer turn is active — exactly as the
        // "old completion while a newer turn is active" branch of `turn/completed` does.
        this.rememberCompletedTurn(superseded, this.nativeTurnEvidence(nativeEvidenceReads, superseded));
        this.emitCompletedTurnEvidence(superseded, false);
      }
      this.markRunning(repair.turnId);
      this.emit({ type: 'status', status: 'running' });
      this.emitNativeRunSummary(this.nativeTurnEvidence(nativeEvidenceReads, repair.turnId), 'running');
      return;
    }
    const admitted = this.activeTurnId();
    if (!admitted) {
      // Nothing to account for: no run key is open, so there is no summary to close. Mirrors the
      // id-less `turn/completed` branch.
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
      this.markIdle();
      this.emit({ type: 'status', status: 'idle' });
      return;
    }
    const alreadyEmitted = this.completedTurnEvidence.get(admitted)?.emitted === true;
    this.rememberCompletedTurn(admitted, this.nativeTurnEvidence(nativeEvidenceReads, admitted));
    this.markIdle();
    if (alreadyEmitted) {
      // This turn's terminal evidence was already published (e.g. closed while a newer turn was
      // active). Re-emitting it would break exactly-once, so only the run-state settle is left.
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
      this.emit({ type: 'status', status: 'idle' });
      return;
    }
    this.emitCompletedTurnEvidence(admitted, true, true);
  }

  /** Native evidence for one turn out of a `thread/read`/`thread/turns/list` result, shaped like the
   *  notification params the run-summary path consumes. A turn the read does not list carries no
   *  status: `codexRunStatusFromNative(undefined)` is the neutral terminal, which is the most this
   *  knows — the runtime proved the turn is no longer in progress, not how it ended. */
  private nativeTurnEvidence(readOrReads: any | any[], turnId: string): any {
    const reads = Array.isArray(readOrReads) ? readOrReads : [readOrReads];
    const turns: any[] = reads.flatMap((read) => [
      ...(Array.isArray(read?.thread?.turns) ? read.thread.turns : []),
      ...(Array.isArray(read?.turns) ? read.turns : []),
      ...(Array.isArray(read?.data) ? read.data : []),
      ...(Array.isArray(read?.initialTurnsPage?.data) ? read.initialTurnsPage.data : []),
    ]);
    // Supplemental pages are appended after `thread/read` specifically because the read omitted an
    // exact state for this turn. Prefer the later native record if both surfaces mention the id.
    const record = turns.findLast((turn) => turn?.id != null && String(turn.id) === turnId);
    return { threadId: this.threadId, turn: { ...(record ?? {}), id: turnId } };
  }

  private async reconcileActiveTurnFromNative(expectedTurnRunVersion: number = this.turnRunStateVersion): Promise<void> {
    if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
    if (this.reconcileActiveTurnFlight && this.reconcileActiveTurnFlightVersion === expectedTurnRunVersion) {
      return this.reconcileActiveTurnFlight;
    }
    const flight = (async () => {
      try {
        const read = await this.rpc('thread/read', { threadId: this.threadId, includeTurns: true }, 5000);
        if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
        const statusType = String(read?.thread?.status?.type ?? '').trim();
        if (statusType && statusType !== 'active') {
          this.markIdle();
          return;
        }
        const turns = [
          ...(Array.isArray(read?.thread?.turns) ? read.thread.turns : []),
          ...(Array.isArray(read?.turns) ? read.turns : []),
        ];
        const activeTurnId = this.pickNewestInProgressTurnId(turns);
        if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
        if (activeTurnId) {
          this.markRunning(activeTurnId);
          return;
        }
        try {
          const list = await this.rpc('thread/turns/list', { threadId: this.threadId, limit: 1, sortDirection: 'desc' }, 5000);
          if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
          const turns = Array.isArray(list?.data) ? list.data : [];
          const activeTurnId = this.pickNewestInProgressTurnId(turns);
          if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
          if (activeTurnId) this.markRunning(activeTurnId);
          else this.markUnknown();
        } catch {
          if (this.canApplyReconciledState(expectedTurnRunVersion)) this.markUnknown();
        }
        return;
      } catch {
        try {
          const list = await this.rpc('thread/turns/list', { threadId: this.threadId, limit: 1, sortDirection: 'desc' }, 5000);
          if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
          const turns = Array.isArray(list?.data) ? list.data : [];
          const activeTurnId = this.pickNewestInProgressTurnId(turns);
          if (!this.canApplyReconciledState(expectedTurnRunVersion)) return;
          if (activeTurnId) this.markRunning(activeTurnId);
          else this.markUnknown();
        } catch {
          if (this.canApplyReconciledState(expectedTurnRunVersion)) this.markUnknown();
        }
      }
    })();
    this.reconcileActiveTurnFlight = flight;
    this.reconcileActiveTurnFlightVersion = expectedTurnRunVersion;
    return flight.finally(() => {
      if (this.reconcileActiveTurnFlight === flight) {
        this.reconcileActiveTurnFlight = undefined;
        this.reconcileActiveTurnFlightVersion = 0;
      }
    });
  }

  private turnRunStateMatches(expectedVersion: number, expectedState: CodexTurnRunState): boolean {
    if (this.turnRunStateVersion !== expectedVersion || expectedState.kind !== this.turnRunState.kind) return false;
    if (expectedState.kind !== 'active') return true;
    if (this.turnRunState.kind !== 'active') return false;
    return expectedState.turnId === this.turnRunState.turnId;
  }

  private async submitTurnSteerWithRecovery(
    expectedTurnId: string,
    clientUserMessageId: string,
    content: any[],
    model?: PromptInput['model'],
    permissionMode?: string,
    canSend?: () => boolean,
  ): Promise<void> {
    if (canSend?.() === false) return;
    try {
      await this.rpc('turn/steer', {
        threadId: this.threadId,
        expectedTurnId,
        clientUserMessageId,
        input: content,
      }, 15000);
      return;
    } catch (error) {
      if (!this.isTurnSteerMismatchError(error)) throw error;
      // The native precondition is authoritative. Reconcile even if an intervening completion
      // notification already moved our local state to idle; that is the race this recovery covers.
      if (this.turnRunState.kind !== 'unknown' && this.turnRunState.kind !== 'hydrating') this.markUnknown();
      await this.reconcileActiveTurnFromNative(this.turnRunStateVersion);
      if (canSend?.() === false) return;
      const resolvedTurnId = this.activeTurnId();
      if (resolvedTurnId) {
        await this.rpc('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: resolvedTurnId,
          clientUserMessageId,
          input: content,
        }, 15000);
        return;
      }
      if (this.turnRunState.kind === 'idle') {
        await this.submitTurnStart(content, clientUserMessageId, model, permissionMode, canSend);
        return;
      }
      throw error;
    }
  }

  private async submitTurnStart(
    content: any[],
    clientUserMessageId: string,
    model?: PromptInput['model'],
    permissionMode?: string,
    canSend?: () => boolean,
  ): Promise<void> {
    if (canSend?.() === false) return;
    // Only an EXPLICIT app pick overrides the permission tuple. Codex persists turn/start's
    // approval/reviewer settings "for this turn and subsequent turns", so unconditionally re-asserting a
    // fallback here is what used to clobber a synced terminal's approve-for-me back to "ask"
    // on every prompt (issues-part3). No pick → omit → the thread's live settings govern.
    const mode = permissionMode !== undefined ? codexPermissionMode(permissionMode, this.baselineSandboxPolicy) : undefined;
    const expectedTurnRunVersion = this.turnRunStateVersion;
    const expectedTurnRunState = this.turnRunState;
    const captureFirstTurnStart = this.firstRealTurnStart;
    this.firstRealTurnStart = false;
    this.turnStartPending = true;
    try {
      const started: any = await this.rpc('turn/start', {
        threadId: this.threadId,
        clientUserMessageId,
        input: content,
        cwd: this.cwd,
        ...(mode ? {
          approvalPolicy: mode.approvalPolicy,
          approvalsReviewer: mode.approvalsReviewer,
          ...(mode.sandboxPolicy ? { sandboxPolicy: mode.sandboxPolicy } : {}),
        } : {}),
        model: model?.modelID,
        modelProvider: model?.providerID,
        effort: model?.reasoningEffort,
        // Holds for this turn and later ones on this thread; Codex writes it to no config file.
        serviceTier: model?.serviceTier,
      }, 15000);
      if (mode) this.info.currentMode = mode.value;
      const startedTurnId = started?.turn?.id ? String(started.turn.id) : undefined;
      if (startedTurnId && this.isReplayedTurnStart(startedTurnId, started?.turn)) {
        const settleTurn = this.turnRunState.kind !== 'active' || this.turnRunState.turnId === startedTurnId;
        const idleChanged = settleTurn && this.turnRunState.kind !== 'idle';
        if (settleTurn) this.markIdle();
        this.emitCompletedTurnEvidence(startedTurnId, settleTurn, idleChanged);
        return;
      }
      if (this.turnRunStateMatches(expectedTurnRunVersion, expectedTurnRunState)) {
        if (startedTurnId) {
          // The response can precede turn/started; whichever admits the turn emits its opening.
          this.markRunning(startedTurnId);
          this.emit({ type: 'status', status: 'running' });
          this.emitNativeRunSummary(started, 'running');
        } else this.markUnknown();
      }
    } catch (err) {
      if (captureFirstTurnStart) {
        this.diagnostic({
          event: 'rpc-stage',
          transport: this.transport,
          stage: 'turn/start',
          outcome: nativeRpcRejected(err) ? 'rejected' : 'failed-or-timed-out',
          ...nativeRpcDiagnostic(err, [this.threadId, this.cwd, clientUserMessageId, content]),
        });
      }
      if (this.turnRunStateMatches(expectedTurnRunVersion, expectedTurnRunState)) {
        this.markUnknown();
        const reconcileVersion = this.turnRunStateVersion;
        await this.reconcileActiveTurnFromNative(reconcileVersion);
      }
      throw err;
    }
  }

  private updateCurrentModelFromNative(params: any): void {
    const currentModel = codexCurrentModelFromNative(params, this.home, this.info.currentModel?.providerID);
    if (!currentModel) return;
    const previous = this.info.currentModel;
    // Native notifications are not all complete thread snapshots. A settings/turn update can repeat
    // the current model while omitting its effort; treating that omission as a reset silently loses
    // an exact selection such as Ultra. Preserve the known effort only for the exact same
    // provider/model. A real model change never inherits another model's effort ladder.
    if (
      currentModel.reasoningEffort === undefined &&
      previous?.reasoningEffort !== undefined &&
      previous.providerID === currentModel.providerID &&
      previous.modelID === currentModel.modelID
    ) {
      currentModel.reasoningEffort = previous.reasoningEffort;
    }
    const changed =
      previous?.providerID !== currentModel.providerID ||
      previous?.modelID !== currentModel.modelID ||
      previous?.reasoningEffort !== currentModel.reasoningEffort;
    this.info.currentModel = currentModel;
    this.info.model = currentModel.modelID;
    if (changed) {
      this.refreshSyncHint();
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentModel, model: this.info.model } });
    }
  }

  private handleThreadStatusChanged(params: any): void {
    const status = params?.status;
    if (status?.type === 'active') {
      const exactTurnAlreadyActive = this.turnRunState.kind === 'active' && !!this.turnRunState.turnId;
      if (this.turnRunState.kind !== 'active' || !this.turnRunState.turnId) {
        this.markUnknown();
      }
      const flags = Array.isArray(status.activeFlags) ? status.activeFlags.map(String) : [];
      if (flags.includes('waitingOnApproval') && this.pendingApprovals.size === 0
        && !this.activeWaitingPlaceholders.has('approval')) {
        const requestId = this.nextWaitingRequestId('approval');
        this.activeWaitingPlaceholders.set('approval', requestId);
        this.emit({
          type: 'permission-request',
          requestId,
          title: 'Codex is waiting for approval',
          detail: 'Codex reports a pending approval, but the original app-server request was not replayed. Answer in the terminal, or wait for a fresh request.',
          readOnly: true,
        });
      } else if (!flags.includes('waitingOnApproval')) {
        // A synthetic card exists only while the native waiting flag does.
        // Do not settle native pending requests here: an unrelated/stale
        // active-status update is weaker evidence than serverRequest/resolved
        // or a terminal turn state.
        this.clearWaitingPlaceholders('approval');
      }
      if (flags.includes('waitingOnUserInput')
        && ![...this.pendingQuestions.values()].some((q) => q.params?.isBlocking !== false)
        && !this.activeWaitingPlaceholders.has('question')) {
        const requestId = this.nextWaitingRequestId('question');
        this.activeWaitingPlaceholders.set('question', requestId);
        this.emit({
          type: 'question-request',
          requestId,
          readOnly: true,
          questions: [
            {
              header: 'Codex is waiting for input',
              question: 'Codex reports a pending user-input request, but the original app-server request was not replayed.',
              options: [],
            },
          ],
        });
      } else if (!flags.includes('waitingOnUserInput')) {
        this.clearWaitingPlaceholders('question');
      }
      if (!exactTurnAlreadyActive) this.emit({ type: 'status', status: 'running' });
      if (this.turnRunState.kind !== 'active' || !this.turnRunState.turnId) {
        void this.reconcileActiveTurnFromNative().catch(() => {});
      }
    } else if (status?.type === 'idle' || status?.type === 'notLoaded') {
      // Thread-level idle/notLoaded is weaker than an admitted exact turn. It can be replayed,
      // reordered around reconnect, or describe loader state; only that turn's completion,
      // failure, or interruption may retire the exact owner.
      if (this.turnRunState.kind === 'active') return;
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
      const idleChanged = this.turnRunState.kind !== 'idle';
      this.markIdle();
      if (idleChanged) this.emit({ type: 'status', status: 'idle' });
    } else if (status?.type === 'systemError') {
      const activeTurnId = this.activeTurnId();
      if (activeTurnId) {
        const reportedTurnId = params?.turnId ?? params?.turn?.id ?? status?.turnId ?? status?.turn?.id;
        // Some app-server revisions include the affected turn on the thread-level error. When they
        // do, retain the exact-turn fence: a delayed failure for a retired turn cannot stop its
        // successor. An unscoped systemError still applies to the currently active thread turn.
        if (typeof reportedTurnId === 'string' && reportedTurnId && reportedTurnId !== activeTurnId) return;
        const completedAt = timestampToMs(params?.timestamp ?? status?.timestamp ?? status?.at) ?? Date.now();
        const evidence = {
          ...params,
          turn: {
            id: activeTurnId,
            status: 'failed',
            error: { message: 'Codex reported a system error for this thread.' },
            completedAt,
          },
        };
        this.rememberCompletedTurn(activeTurnId, evidence);
        this.markIdle();
        this.emitCompletedTurnEvidence(activeTurnId, true, true);
        return;
      }
      this.settleExternallyResolved('approval');
      this.settleExternallyResolved('question');
      const idleChanged = this.turnRunState.kind !== 'idle';
      this.markIdle();
      this.emit({ type: 'error', message: 'Codex reported a system error for this thread.' });
      if (idleChanged) this.emit({ type: 'status', status: 'idle' });
    }
  }

  private clearWaitingPlaceholders(kind: 'approval' | 'question'): void {
    // Exactly-once: a resolution exists only for a placeholder that was actually
    // emitted. Settling paths (turn completion, idle, system error, a real
    // request arriving) call this unconditionally; without the guard every
    // ordinary turn manufactured an orphan resolution card (CR2).
    const requestId = this.activeWaitingPlaceholders.get(kind);
    if (!requestId) return;
    this.activeWaitingPlaceholders.delete(kind);
    this.emit(kind === 'approval' ? { type: 'permission-resolved', requestId, decision: 'external' } : { type: 'question-resolved', requestId });
  }

  private nextWaitingRequestId(kind: 'approval' | 'question'): string {
    this.waitingPlaceholderSequence += 1;
    return codexWaitingRequestId(
      this.threadId,
      kind,
      `${this.waitingPlaceholderEpoch}-${this.waitingPlaceholderSequence}`,
    );
  }

  /** The shared daemon closed a server→client request. It does not report the decision or
   *  decider, so 'external' only closes our card; it cannot attribute an answer to another client. */
  private handleServerRequestResolved(params: any): void {
    if (params?.threadId && String(params.threadId) !== this.threadId) return;
    const requestId = params?.requestId;
    if (requestId === undefined || requestId === null) return;
    for (const [id, pending] of this.pendingApprovals) {
      if (String(pending.rpcId) !== String(requestId)) continue;
      this.pendingApprovals.delete(id);
      this.emit({ type: 'permission-resolved', requestId: id, decision: 'external' });
      return;
    }
    for (const [id, pending] of this.pendingQuestions) {
      if (String(pending.rpcId) !== String(requestId)) continue;
      this.pendingQuestions.delete(id);
      this.emit({ type: 'question-resolved', requestId: id });
      return;
    }
  }

  /** Thread settings changed (our restore, an app pick riding turn/start, or a synced terminal's
   *  update) — mirror the authoritative approval/reviewer/sandbox state into currentMode so every client
   *  shows the mode codex will actually use. */
  private handleThreadSettingsUpdated(params: any): void {
    if (params?.threadId && String(params.threadId) !== this.threadId) return;
    const settings = params?.threadSettings;
    if (!settings || typeof settings !== 'object') return;
    // An app pick lands here too, once a new turn applies it. A prompt that steers a running turn
    // does not change the speed, so a pick is never reported before Codex confirms it.
    if ('serviceTier' in settings) {
      const serviceTier = firstMetadataString([settings], ['serviceTier']) ?? 'default';
      if (serviceTier !== this.info.currentServiceTier) {
        this.info.currentServiceTier = serviceTier;
        this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentServiceTier: serviceTier } });
      }
    }
    this.baselineSandboxPolicy = safeCodexSandboxPolicy(settings.sandboxPolicy, this.cwd);
    const mode = codexModeFromSettings(settings.approvalPolicy, settings.approvalsReviewer, settings.sandboxPolicy);
    if (mode !== this.info.currentMode) {
      this.info.currentMode = mode;
      this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentMode: mode } });
    }
  }

  /** A turn ended (or codex reports it is no longer waiting) while we still hold pending request
   *  cards: they were answered in another client or died with the turn. Without this they stay
   *  "needs input" forever AND replay to every late-joining app client via getPending(). */
  private settleExternallyResolved(kind: 'approval' | 'question'): void {
    this.clearWaitingPlaceholders(kind);
    const map = kind === 'approval' ? this.pendingApprovals : this.pendingQuestions;
    if (!map.size) return;
    for (const id of [...map.keys()]) {
      map.delete(id);
      this.emit(kind === 'approval' ? { type: 'permission-resolved', requestId: id, decision: 'external' } : { type: 'question-resolved', requestId: id });
    }
  }

  private handleGoalUpdated(params: any): void {
    if (params?.threadId && String(params.threadId) !== this.threadId) return;
    const msg = codexGoalMessage(params?.goal);
    if (msg) this.emit(msg);
  }

  private handleGoalCleared(params: any): void {
    if (params?.threadId && String(params.threadId) !== this.threadId) return;
    this.emit({ type: 'goal-state', key: this.threadId, status: 'cleared' });
  }

  private async applyResumedThreadState(resumed: any): Promise<void> {
    const statusType = String(resumed?.thread?.status?.type ?? '').trim();
    const candidateTurns = [
      ...(Array.isArray(resumed?.initialTurnsPage?.data) ? resumed.initialTurnsPage.data : []),
      ...(Array.isArray(resumed?.thread?.turns) ? resumed.thread.turns : []),
    ];
    if (statusType === 'idle') {
      if (this.turnRunState.kind === 'active') {
        this.info.status = 'working';
        return;
      }
      this.markIdle();
      return;
    }
    if (statusType === 'active') {
      const activeTurnId = this.pickNewestInProgressTurnId(candidateTurns);
      if (activeTurnId) {
        this.markRunning(activeTurnId);
        return;
      }
      if (this.turnRunState.kind === 'active') {
        this.info.status = 'working';
        return;
      }
      this.markUnknown();
      await this.reconcileActiveTurnFromNative();
      this.info.status = this.activeTurnId() ? 'working' : 'idle';
      return;
    }
    if (!statusType) {
      const activeTurnId = this.pickNewestInProgressTurnId(candidateTurns);
      if (activeTurnId) {
        this.markRunning(activeTurnId);
      } else if (this.turnRunState.kind === 'active') {
        this.info.status = 'working';
      } else {
        this.markIdle();
      }
      return;
    }
    if (this.turnRunState.kind === 'active') {
      this.info.status = 'working';
      return;
    }
    this.markUnknown();
  }

  private pickNewestInProgressTurnId(turns: any[]): string | undefined {
    let best: { id: string; startedAt: number } | undefined;
    for (const turn of turns) {
      const status = String(turn?.status ?? '').toLowerCase();
      if (!status.includes('progress') && status !== 'running' && status !== 'active') continue;
      const id = turn?.id ? String(turn.id) : '';
      if (!id) continue;
      const startedAt = timestampToMs(turn.startedAt ?? turn.started_at ?? turn.createdAt ?? turn.created_at) ?? 0;
      if (!best || startedAt >= best.startedAt) best = { id, startedAt };
    }
    return best?.id;
  }

  private async flushBootstrapQueue(): Promise<void> {
    const queued = [...this.bootstrapQueue];
    this.bootstrapQueue = [];
    for (const item of queued) {
      if (item.rpcId === undefined) {
        this.handleNotification(item.method, item.params);
      } else {
        this.handleServerRequest(item.method, item.rpcId, item.params);
      }
    }
  }

  private isThreadScopedMessage(method: string): boolean {
    return [
      'turn/started',
      'turn/completed',
      'serverRequest/resolved',
      'thread/settings/updated',
      'thread/status/changed',
      'thread/goal/updated',
      'thread/goal/cleared',
      'thread/tokenUsage/updated',
      'thread/compacted',
      'turn/plan/updated',
      'item/started',
      'item/completed',
      'item/commandExecution/outputDelta',
      'item/agentMessage/delta',
      'item/reasoning/textDelta',
      'item/reasoning/summaryTextDelta',
      'error',
      'item/tool/requestUserInput',
      'item/fileChange/requestApproval',
      'item/fileChange/response',
      'item/commandExecution/requestApproval',
      'item/commandExecution/response',
      'item/permissions/requestApproval',
      'item/tool/call',
      'mcpServer/elicitation/request',
      'mcpServer/elicitation/response',
      'item/permissions/requestInput',
      'execCommandApproval',
      'applyPatchApproval',
    ].includes(method);
  }

  private markRunning(turnId: string | undefined): void {
    this.turnRunStateVersion += 1;
    this.turnStartPending = false;
    if (typeof turnId === 'string' && turnId) this.turnRunState = { kind: 'active', turnId };
    else this.turnRunState = { kind: 'unknown' };
    if (this.turnRunState.kind === 'active') this.info.status = 'working';
    this.resolveTurnWaiters(this.activeTurnId());
  }

  private markIdle(): void {
    this.turnRunStateVersion += 1;
    this.turnStartPending = false;
    this.turnRunState = { kind: 'idle' };
    this.info.status = 'idle';
    this.resolveTurnWaiters(undefined);
  }

  private markUnknown(): void {
    this.turnRunStateVersion += 1;
    this.turnStartPending = false;
    this.turnRunState = { kind: 'unknown' };
    this.resolveTurnWaiters(undefined);
  }

  private activeTurnId(): string | undefined {
    return this.turnRunState.kind === 'active' ? this.turnRunState.turnId : undefined;
  }

  private isHydratingOrUnknown(): boolean {
    return this.turnRunState.kind === 'hydrating' || this.turnRunState.kind === 'unknown';
  }

  private resolveTurnWaiters(turnId: string | undefined): void {
    const waiters = [...this.turnWaiters];
    this.turnWaiters.clear();
    for (const waiter of waiters) waiter(turnId);
  }

  private waitForActiveTurnId(timeoutMs: number, waitForStart = false): Promise<string | undefined> {
    const activeTurnId = this.activeTurnId();
    if (activeTurnId) return Promise.resolve(activeTurnId);
    if (!waitForStart && !this.turnStartPending && !this.isHydratingOrUnknown()) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const waiter = (turnId: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.turnWaiters.delete(waiter);
        resolve(turnId ?? this.activeTurnId());
      };
      const timer = setTimeout(() => waiter(this.activeTurnId()), timeoutMs);
      this.turnWaiters.add(waiter);
    });
  }

  private handleItemStarted(item: any, turnId: string): void {
    if (!item?.type) return;
    if (item.type === 'userMessage') {
      const text = userInputText(item.content);
      const clientKey = item.clientId ? this.appSendClientKeys.get(String(item.clientId)) : undefined;
      if (text) {
        const row = codexUserRow({
          type: 'user-message',
          text,
          imageCount: imageInputCount(item.content),
          // CR4b: the same `(turnId, ordinal)` identity the rollout rebuilds, not the invented
          // `clientId`. `clientKey` still correlates the optimistic bubble by exact send token — that
          // is echo correlation, not identity, and it is never derived from text.
          key: this.liveUserMessageKey(turnId, item),
          turnId,
          // Codex 0.171+ stamps the item with `startedAtMs`, the instant its rollout record carries.
          sentAt: timestampToMs(item.createdAt ?? item.created_at ?? item.timestamp ?? item.startedAt ?? item.started_at ?? item.startedAtMs),
          ...(clientKey ? { clientKey } : {}),
        }, codexQueuedSender(item.clientId, this.threadId));
        this.emit(row);
        recheckQueuedMessage([row], item.clientId, this.threadId, (message) => this.emit(message));
      }
      // Native answers have no request id. Match only a unique quoted question title and a
      // fresh user item; replaying an old answer cannot settle a later question with the same title.
      if (text && item.id) {
        for (const requestId of this.asyncQuestions.resolveFromUserText(text, `${turnId}:${item.id}`)) {
          this.emit({ type: 'question-resolved', requestId, answers: this.asyncQuestions.answersFor(requestId) });
        }
      }
      return;
    }
    // An async question item carries its full questions from item/started on; the card goes up
    // immediately and item/completed merges into it (same native item id, same requestId).
    const asyncCard = this.asyncQuestions.observe(item, turnId);
    if (asyncCard) this.emit(asyncCard);
    const call = codexToolCallFromItem(item, turnId);
    if (call) this.emit(call);
  }

  /** Canonical key for one live userMessage item, stable across re-delivery. */
  private liveUserMessageKey(turnId: string, item: any): string {
    const itemId = String(item?.clientId ?? item?.id ?? '');
    const entry = this.liveTurnUserKeys.get(turnId);
    if (entry) {
      const known = itemId ? entry.recent.get(itemId) : undefined;
      if (known !== undefined) return known;
      const key = codexUserMessageKey(turnId, entry.count);
      entry.count += 1;
      // A generation that has not claimed an opener yet takes this prompt as its own, so a reused
      // turn id's footer names the prompt of the generation it actually belongs to.
      if (entry.opening === undefined) entry.opening = key;
      if (itemId) rememberRecentLiveItem(entry.recent, itemId, key);
      return key;
    }
    const key = codexUserMessageKey(turnId, 0);
    const recent = new Map<string, string>();
    if (itemId) recent.set(itemId, key);
    this.liveTurnUserKeys.set(turnId, { opening: key, count: 1, recent });
    while (this.liveTurnUserKeys.size > CODEX_TURN_USER_KEY_LIMIT) {
      const oldest = this.liveTurnUserKeys.keys().next().value;
      if (oldest === undefined) break;
      this.liveTurnUserKeys.delete(oldest);
    }
    return key;
  }

  /** Remembers the newest assistant text key for a turn, for the terminal footer. */
  private noteLiveAssistantKey(turnId: string, key: string): void {
    this.liveTurnAssistantKeys.set(turnId, key);
    while (this.liveTurnAssistantKeys.size > CODEX_TURN_USER_KEY_LIMIT) {
      const oldest = this.liveTurnAssistantKeys.keys().next().value;
      if (oldest === undefined) break;
      this.liveTurnAssistantKeys.delete(oldest);
    }
  }

  private emitNativeRunSummary(params: any, status: RunStatus): void {
    const base = codexNativeRunSummary(params, status);
    if (!base) return;
    // CR4b: the live terminal boundary must name the prompt and answer THIS socket rendered, so the
    // open turn grows its `Ran for … · Finished at …` footer on the first terminal frame instead of
    // waiting for authoritative history to be rebuilt on refresh. Both keys are the connection's own
    // emissions — never guessed, never text-matched — so an unknown turn stays unowned.
    const summary: RunSummaryMessage = {
      ...base,
      key: codexRunKey(base.turnId, this.liveRunGeneration.get(base.turnId)),
      ...(base.userMessageKey === undefined
        ? { userMessageKey: this.liveTurnUserKeys.get(base.turnId)?.opening }
        : {}),
      ...(base.assistantMessageKey === undefined
        ? { assistantMessageKey: this.liveTurnAssistantKeys.get(base.turnId) }
        : {}),
    };
    this.emit(summary);
    const totals = this.liveRuntimeTotalsFromSummary(summary);
    if (totals) this.emit(totals);
  }

  private liveRuntimeTotalsFromSummary(summary: RunSummaryMessage): AgentMessage | null {
    if (summary.status === 'running' || typeof summary.totalRuntimeMs !== 'number') return null;
    if (this.countedLiveRuntimeTurns.has(summary.turnId)) return null;
    this.countedLiveRuntimeTurns.add(summary.turnId);
    this.liveRuntimeTotalMs += summary.totalRuntimeMs;
    this.liveRuntimeTurnCount += 1;
    if (typeof summary.completedAt === 'number') this.liveRuntimeUpdatedAt = summary.completedAt;
    const value: Record<string, unknown> = {
      totalRuntimeMs: this.liveRuntimeTotalMs,
      turnCount: this.liveRuntimeTurnCount,
      source: 'codex-app-server-live-only',
    };
    if (typeof this.liveRuntimeUpdatedAt === 'number') value.updatedAt = this.liveRuntimeUpdatedAt;
    return { type: 'metadata-update', key: 'runtimeTotals', value };
  }

  private handleItemCompleted(item: any, turnId: string): void {
    if (!item?.type) return;
    if (item.type === 'agentMessage') {
      if (asyncQuestionsFromAgentItem(item)) {
        const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
        if (itemId) {
          // The question card carries this item's content. Its `text` repeats the same question as
          // markdown and no deltas ever stream for it, so emitting model-output here would render
          // the question twice (measured on 0.154.0: started and completed carry identical payloads).
          const card = this.asyncQuestions.observe(item, turnId);
          if (card) this.emit(card);
          return;
        }
        // No native identity: the question cannot be tracked or answered — fall through so its
        // text still renders as an ordinary assistant message.
      }
      if (item.text) {
        const key = codexItemTextKey(turnId, String(item.id ?? 'unknown'), 't');
        this.noteLiveAssistantKey(turnId, key);
        this.emit({ type: 'model-output', text: String(item.text), final: true, key });
      }
      return;
    }
    if (item.type === 'reasoning') {
      const text = codexReasoningText(item.summary, item.content);
      if (text) this.emit({ type: 'thinking', text, key: codexItemTextKey(turnId, String(item.id ?? 'unknown'), 'r') });
      return;
    }
    const result = codexThreadDelivery(item, turnId) ?? codexToolResultFromItem(item);
    if (result) this.emit(result);
  }

  private handleServerRequest(method: string, rpcId: number | string, params: any): void {
    if (method === 'item/tool/requestUserInput') {
      const requestId = `codex:q:${rpcId}:${params?.itemId ?? ''}`;
      this.pendingQuestions.set(requestId, { rpcId, method, params });
      this.clearWaitingPlaceholders('question');
      this.emit(codexQuestionMessage(method, requestId, params));
      return;
    }

    if (method === 'mcpServer/elicitation/request') {
      const requestId = `codex:q:${rpcId}:${params?.serverName ?? 'mcp'}`;
      this.pendingQuestions.set(requestId, { rpcId, method, params });
      this.clearWaitingPlaceholders('question');
      this.emit(codexQuestionMessage(method, requestId, params));
      return;
    }

    if (isApprovalMethod(method)) {
      const requestId = `codex:p:${rpcId}:${params?.approvalId ?? params?.itemId ?? params?.callId ?? ''}`;
      this.pendingApprovals.set(requestId, { rpcId, method, params });
      this.clearWaitingPlaceholders('approval');
      this.emit(approvalMessage(method, requestId, params));
      return;
    }

    // Avoid hanging Codex on server-initiated requests this adapter does not yet implement.
    this.write({ id: rpcId, error: { code: -32601, message: `unsupported server request: ${method}` } });
    this.emit({ type: 'event', name: 'codex-server-request-skipped', payload: { method } });
  }

  async getHistory(): Promise<AgentMessage[]> {
    const segs = await readRolloutSegmentsSettled(this.rollout);
    const out = mapRollout(segs.map(parseLineOrNull), this.published);
    const goal = await this.currentGoalMessage();
    if (goal) out.push(goal);
    // Client attachment owns reconciliation; transcript reads use its current snapshot.
    out.push(...(this.backgroundCommands?.replayCards() ?? []));
    return out;
  }

  /** Current app-server state is bounded and deliberately outside rollout cursors. */
  async getHistoryOverlays(): Promise<AgentMessage[]> {
    const goal = await this.currentGoalMessage();
    // Client attachment owns reconciliation; transcript reads use its current snapshot.
    return [...(goal ? [goal] : []), ...(this.backgroundCommands?.replayCards() ?? [])];
  }

  /** H1b: messages and identity from ONE captured rollout prefix.
   *
   *  The live goal state is deliberately absent: it is current session state, not part of any
   *  rollout prefix, and the broker's cursor index is built from durable messages only.
   *
   *  Asynchronous for the same reason as the observe connection's: the scan yields between chunks
   *  so a large source never blocks the broker (H1c round 3). */
  captureHistorySnapshot(
    sink: HistorySnapshotSink,
  ): Promise<HistorySnapshotCapture | HistorySnapshotRefusal | undefined> {
    return captureFileHistoryInto(this.rollout, sink, this.published);
  }

  getHistorySourceIdentity(): HistorySourceIdentity | undefined {
    return fileHistorySourceIdentity(this.rollout);
  }

  private async currentGoalMessage(): Promise<AgentMessage | null> {
    try {
      const resp: any = await this.rpc('thread/goal/get', { threadId: this.threadId }, 5000);
      return codexGoalMessage(resp?.goal);
    } catch {
      return null;
    }
  }

  getPending(): AgentMessage[] {
    return [
      ...[...this.pendingApprovals].map(([requestId, pending]) => approvalMessage(pending.method, requestId, pending.params)),
      ...[...this.pendingQuestions].map(([requestId, pending]) => codexQuestionMessage(pending.method, requestId, pending.params)),
      ...this.asyncQuestions.cards(),
      ...(this.activeWaitingPlaceholders.has('approval') ? [{
        type: 'permission-request' as const,
        requestId: this.activeWaitingPlaceholders.get('approval')!,
        title: 'Codex is waiting for approval',
        detail: 'Codex reports a pending approval, but the original app-server request was not replayed. Answer in the terminal, or wait for a fresh request.',
        readOnly: true,
      }] : []),
      ...(this.activeWaitingPlaceholders.has('question') ? [{
        type: 'question-request' as const,
        requestId: this.activeWaitingPlaceholders.get('question')!,
        readOnly: true,
        questions: [{
          header: 'Codex is waiting for input',
          question: 'Codex reports a pending user-input request, but the original app-server request was not replayed.',
          options: [],
        }],
      }] : []),
    ];
  }

  async sendPrompt(input: PromptInput): Promise<void> {
    let text = input.text;
    if (input.files?.length) {
      const refs = input.files.map((f) => {
        const abs = this.writeInboxFile(f);
        return `- ${f.name} (${f.mimeType}) -> \`${abs}\``;
      });
      const note = `Attached file(s) - read them from these paths:\n${refs.join('\n')}`;
      text = text.trim() ? `${text}\n\n${note}` : note;
    }
    const content: any[] = [];
    if (text.trim()) content.push({ type: 'text', text, text_elements: [] });
    for (const img of input.images ?? []) content.push({ type: 'image', url: `data:${img.mimeType};base64,${img.data}` });
    if (!content.length) return;

    await this.enqueueContent(content, input.model, input.permissionMode, input.clientMessageId);
  }

  private enqueueContent(content: any[], model?: PromptInput['model'], permissionMode?: string, clientMessageId?: string, canSend?: () => boolean): Promise<void> {
    this.pendingPromptStarts += 1;
    const run = this.promptChain
      .catch(() => undefined)
      .then(() => this.submitContent(content, model, permissionMode, clientMessageId, canSend))
      .finally(() => {
        this.pendingPromptStarts = Math.max(0, this.pendingPromptStarts - 1);
      });
    this.promptChain = run.catch(() => undefined);
    return run;
  }

  private async submitContent(content: any[], model?: PromptInput['model'], permissionMode?: string, clientMessageId?: string, canSend?: () => boolean): Promise<void> {
    await this.reconcileDaemonTransport();
    if (canSend?.() === false || !content.length) return;
    const clientUserMessageId = `cosyncing-${Date.now()}-${++this.userSeq}`;
    if (clientMessageId) {
      this.appSendClientKeys.set(clientUserMessageId, clientMessageId);
      while (this.appSendClientKeys.size > 64) {
        this.appSendClientKeys.delete(this.appSendClientKeys.keys().next().value!);
      }
    }
    if (model?.modelID) {
      // Route through the shared updater so the change is BROADCAST (metadata-update → session
      // frame), not just recorded locally: the attach-time frame carried the config-default model
      // in its sync hint, and a silent update left the app's sync dialog advertising `-m` for a
      // model this session never ran (maintainer copied `-m gpt-5.6-sol` off his spark session).
      this.updateCurrentModelFromNative({
        model: model.modelID,
        modelProvider: model.providerID,
        reasoningEffort: model.reasoningEffort,
      });
    }
    let activeTurnId = this.activeTurnId();
    if (this.turnStartPending || this.isHydratingOrUnknown()) {
      await this.waitForActiveTurnId(5000, true);
      activeTurnId = this.activeTurnId();
    }
    if (canSend?.() === false) return;
    if (this.isHydratingOrUnknown() && !activeTurnId) {
      throw new Error('Codex is recovering thread state; retry this prompt after a moment.');
    }
    if (activeTurnId) {
      await this.submitTurnSteerWithRecovery(activeTurnId, clientUserMessageId, content, model, permissionMode, canSend);
    } else {
      await this.submitTurnStart(content, clientUserMessageId, model, permissionMode, canSend);
    }
  }

  async sendFile(file: FileInput): Promise<void> {
    await this.sendPrompt({ text: '', files: [file] });
  }

  private writeInboxFile(file: FileInput): string {
    if (!this.cwd) throw new Error('Codex attachment delivery requires a workspace.');
    const inbox = resolve(this.cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox');
    if (file.brokerPath) {
      const brokerPath = resolve(file.brokerPath);
      if (dirname(brokerPath) !== inbox || !existsSync(brokerPath)) {
        throw new Error('Codex rejected an untrusted broker attachment path.');
      }
      return brokerPath;
    }
    if (typeof file.data !== 'string') {
      throw new Error('Codex attachment bytes are missing.');
    }
    try {
      mkdirSync(inbox, { recursive: true });
      const base = sanitizeFileName(file.name);
      let safe = base;
      if (existsSync(join(inbox, safe))) {
        const ext = extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        let n = 2;
        while (existsSync(join(inbox, `${stem}-${n}${ext}`))) n++;
        safe = `${stem}-${n}${ext}`;
      }
      const abs = join(inbox, safe);
      writeFileSync(abs, Buffer.from(file.data, 'base64'));
      return abs;
    } catch (error) {
      throw new Error(`Codex could not materialize attachment ${file.name}: ${String(error)}`);
    }
  }

  async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    const pending = this.pendingApprovals.get(requestId);
    // Never issued, already answered by any client, or settled by Codex: nothing is waiting on it.
    if (!pending) throw new ControlRefusedError(`Codex approval ${requestId} is not pending.`, 'request-not-pending');
    const result = approvalResponse(pending.method, pending.params, decision);
    this.pendingApprovals.delete(requestId);
    this.write({ id: pending.rpcId, result });
    this.emit({ type: 'permission-resolved', requestId, decision, decidedBy: 'app' });
  }

  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    if (isAsyncQuestionRequestId(requestId)) {
      // Never asked here, already answered or dismissed: no answer would reach Codex.
      if (!this.asyncQuestions.isOpen(requestId)) throw codexQuestionNotPending(requestId);
      const resolved = await this.asyncQuestions.answer(requestId, answers, (text, isPending) =>
        this.enqueueContent([{ type: 'text', text, text_elements: [] }], undefined, undefined, undefined, isPending));
      if (resolved) this.emit({ type: 'question-resolved', requestId });
      return;
    }
    const pending = this.pendingQuestions.get(requestId);
    // Never issued, already answered by any client, or settled by Codex: nothing is waiting on it.
    if (!pending) throw codexQuestionNotPending(requestId);
    this.pendingQuestions.delete(requestId);
    if (pending.method === 'mcpServer/elicitation/request') {
      this.write({ id: pending.rpcId, result: mcpElicitationResponse(pending.params, answers) });
      this.emit({ type: 'question-resolved', requestId });
      return;
    }
    const out: Record<string, { answers: string[] }> = {};
    const qs = pending.params?.questions ?? [];
    for (let i = 0; i < qs.length; i++) {
      const qid = qs[i]?.id ? String(qs[i].id) : String(i);
      out[qid] = { answers: answers?.[i] ?? [] };
    }
    this.write({ id: pending.rpcId, result: { answers: out } });
    this.emit({ type: 'question-resolved', requestId });
  }

  async rejectQuestion(requestId: string): Promise<void> {
    // Native async-question skip records nothing on any channel (measured: no wire event, no
    // rollout line), so dismissing the card locally IS the complete and correct operation.
    if (isAsyncQuestionRequestId(requestId)) {
      if (!this.asyncQuestions.isOpen(requestId)) throw codexQuestionNotPending(requestId);
      if (await this.asyncQuestions.dismiss(requestId)) this.emit({ type: 'question-resolved', requestId });
      return;
    }
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw codexQuestionNotPending(requestId);
    this.pendingQuestions.delete(requestId);
    const result = pending.method === 'mcpServer/elicitation/request'
      ? { action: 'decline', content: null, _meta: null }
      : { answers: {} };
    this.write({ id: pending.rpcId, result });
    this.emit({ type: 'question-resolved', requestId });
  }

  async listCommands(): Promise<SlashCommand[]> {
    const builtins: SlashCommand[] = [
      { name: 'stop', description: 'Stop the running turn', kind: 'action' },
      { name: 'compact', description: 'Compact / summarize the conversation', kind: 'action' },
      // Native goal lifecycle is an action command, not a prompt turn. Syntax and replay behavior:
      // docs/architecture/client-ui.md
      { name: 'goal', description: 'Set a goal, or use pause, resume, or clear', kind: 'action' },
    ];
    const skills = await this.refreshSkills();
    const used = new Set(builtins.map((c) => c.name));
    return [
      ...builtins,
      ...skills
        .filter((s) => !used.has(s.name))
        .map((s) => ({ name: s.name, description: s.description || `Use Codex skill ${s.name}`, kind: 'prompt' as const })),
    ];
  }

  async runCommand(name: string, args?: string, input?: CommandInput): Promise<CommandResult | void> {
    await this.reconcileDaemonTransport();
    if (name === 'stop' || name === 'abort') {
      const isStarting = this.pendingPromptStarts > 0 || this.turnStartPending;
      let activeTurnId = this.activeTurnId();
      if (!activeTurnId && this.isHydratingOrUnknown()) {
        await this.reconcileActiveTurnFromNative(this.turnRunStateVersion).catch(() => {});
        activeTurnId = this.activeTurnId();
      }
      if (!activeTurnId && (isStarting || this.isHydratingOrUnknown())) {
        activeTurnId = await this.waitForActiveTurnId(5000, true);
      }
      if (!activeTurnId) {
        return {
          notice: this.isHydratingOrUnknown()
            ? 'Codex is still reconciling the turn; try Stop again.'
            : isStarting
            ? 'Codex is starting a turn but has not reported a turn id yet; try Stop again.'
            : 'No running turn to stop.',
        };
      }
      await this.rpc('turn/interrupt', { threadId: this.threadId, turnId: activeTurnId }, 10000);
      return { notice: 'Stopped the turn.' };
    }
    if (name === 'compact') {
      await this.rpc('thread/compact/start', { threadId: this.threadId }, 10000);
      return { notice: 'Compacting the conversation...' };
    }
    if (name === 'goal') {
      const goalArgs = args?.trim() ?? '';
      const subcommand = goalArgs.toLowerCase();
      if (!goalArgs) {
        const resp: any = await this.rpc('thread/goal/get', { threadId: this.threadId }, 5000);
        const goal = resp?.goal;
        return {
          notice: goal?.objective
            ? `Goal ${String(goal.status ?? 'active')}: ${compactText(goal.objective)}`
            : 'No goal is set. Use /goal <objective>, /goal pause, /goal resume, or /goal clear.',
        };
      }
      if (subcommand === 'clear') {
        await this.rpc('thread/goal/clear', { threadId: this.threadId }, 10000);
        return { notice: 'Goal cleared.' };
      }
      if (subcommand === 'pause' || subcommand === 'resume') {
        await this.rpc('thread/goal/set', {
          threadId: this.threadId,
          status: subcommand === 'pause' ? 'paused' : 'active',
        }, 10000);
        if (subcommand === 'pause') {
          // Codex `paused` only gates FUTURE auto-turns — the in-flight goal turn (and any subagents
          // it spawned) runs to completion (verified 2026-07-12, see adapters/03-codex.md). A user
          // pausing means "stop working", so the gate is closed first, then the running turn braked.
          const activeTurnId = await this.waitForActiveTurnId(this.goalPauseTurnWaitMs, true);
          if (activeTurnId) {
            await this.rpc('turn/interrupt', { threadId: this.threadId, turnId: activeTurnId }, 10000).catch(() => {});
            return { notice: 'Goal paused; interrupted the running turn.' };
          }
          return { notice: 'Goal paused.' };
        }
        return { notice: 'Goal resumed — Codex continues working toward it autonomously.' };
      }
      const objective = /^set\s+/i.test(goalArgs) ? goalArgs.replace(/^set\s+/i, '').trim() : goalArgs;
      if (!objective) return { notice: 'Add an objective after /goal set.' };
      await this.rpc('thread/goal/set', { threadId: this.threadId, objective, status: 'active' }, 10000);
      return { notice: `Goal set: ${compactText(objective)}` };
    }
    const skill = this.skills.get(name) ?? (await this.refreshSkills(), this.skills.get(name));
    if (skill) {
      const content: any[] = [{ type: 'skill', name: skill.name, path: skill.path }];
      if (args?.trim()) content.push({ type: 'text', text: args.trim(), text_elements: [] });
      await this.enqueueContent(content, input?.model, input?.permissionMode);
      return;
    }
    throw new ControlRefusedError(`Codex has no /${name} command.`, 'command-unsupported');
  }

  async listModels(): Promise<ModelOption[]> {
    const current = this.info.currentModel;
    const providerID = current?.providerID?.trim() || 'openai';
    const profile = current?.variant?.trim()
      || resolveCodexProfile(providerID, current?.modelID, undefined, providerOptions(this.home))?.name;
    const sources = codexModelCatalogSources(providerOptions(this.home)).filter((source) =>
      source.providerID === providerID
      && (profile ? source.profile === profile : !source.profile));
    const configured = sources.flatMap((source) => codexModelOptions(
      source.models,
      source.providerID,
      source.profile,
      source.providerLabel,
    )).slice(0, CODEX_MAX_MODEL_OPTIONS);
    // Only Codex's own OpenAI snapshot goes stale; profile and custom base catalogs are the user's
    // files. This connection already has an app-server, so a stale snapshot costs Codex's fetch, not
    // a spawn. The attempt window keeps a host that cannot refresh from fetching on every attach.
    const refreshSnapshot = configured.length > 0
      && providerID === 'openai'
      && !profile
      && !codexBaseHasCustomModelCatalog(providerOptions(this.home))
      && !codexOfficialModelCacheIsFresh({ ...providerOptions(this.home), installedVersion: codexInstalledVersion() })
      && Date.now() - this.modelCatalogRefreshAt >= CODEX_MODEL_REFRESH_RETRY_MS;
    if (configured.length && !refreshSnapshot) return configured;

    // Scoped to the thread's own provider, so Codex is asked about that provider rather than the
    // default one. Measured on 0.172: a custom gateway still answers with the bundled catalog, so this
    // matters only where Codex has a provider-specific list (Codex before 0.171 has no such field, and
    // its params schema does not refuse unknown ones). Unscoped when the thread names no provider, and
    // when the provider is defined only in a profile overlay: an app-server that loaded the base
    // config alone does not know that name (the resume injected it for this thread only), so asking
    // for it would just be refused. A snapshot refresh is unscoped when OpenAI is the default
    // provider: Codex serves a named provider from a cacheless manager, so only the unscoped list
    // rewrites `models_cache.json` for every other picker.
    const scope = (refreshSnapshot && codexDefaultProvider(providerOptions(this.home)) === 'openai') || !current?.providerID?.trim()
      || resolveCodexModelProvider(providerID, providerOptions(this.home))?.source === 'profile'
      ? {}
      : { modelProvider: providerID };
    if (refreshSnapshot) this.modelCatalogRefreshAt = Date.now();
    try {
      const response = await this.rpc(
        'model/list',
        { limit: CODEX_MAX_MODEL_OPTIONS, includeHidden: false, ...scope },
        refreshSnapshot ? CODEX_STALE_MODEL_REFRESH_DEADLINE_MS : 10000,
      );
      const native = codexModelOptions(
        response,
        providerID,
        profile,
        profile ?? (providerID === 'openai' ? 'Default' : providerID),
      );
      return native.length ? native : configured;
    } catch {
      return configured;
    }
  }

  async listModes(): Promise<ModeOption[]> {
    return CODEX_PERMISSION_MODES;
  }

  private async refreshSkills(): Promise<{ name: string; path: string; description?: string }[]> {
    try {
      const resp = await this.rpc('skills/list', this.cwd ? { cwds: [this.cwd], forceReload: false } : { forceReload: false }, 10000);
      const out: { name: string; path: string; description?: string }[] = [];
      for (const entry of resp?.data ?? []) {
        for (const skill of entry?.skills ?? []) {
          if (!skill?.name || !skill?.path || skill.enabled === false) continue;
          const name = String(skill.name).trim();
          if (!name || /[\r\n]/.test(name)) continue;
          out.push({ name, path: String(skill.path), description: skill.shortDescription ?? skill.description });
        }
      }
      this.skills.clear();
      for (const s of out) this.skills.set(s.name, s);
      return out;
    } catch {
      return [...this.skills.values()];
    }
  }

  async close(): Promise<void> {
    if (this.closeFlight) return this.closeFlight;
    const closing = this.closeResources();
    this.closeFlight = closing;
    return closing;
  }

  private async closeResources(): Promise<void> {
    this.backgroundCommands?.close();
    try {
      if (this.transport === 'stdio' && this.activeTurnId()) this.write({ id: ++this.reqId, method: 'turn/interrupt', params: { threadId: this.threadId, turnId: this.activeTurnId() } });
    } catch {
      /* ignore */
    }
    this.handlers.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    this.asyncQuestions.clear();
    this.activeWaitingPlaceholders.clear();
    this.skills.clear();
    this.published.clear(); // line indices only mean anything to the connection that published them
    this.bootstrapApplying = false;
    this.bootstrapQueue = [];
    this.pendingPromptStarts = 0;
    this.turnStartPending = false;
    this.markIdle();
    for (const p of this.pendingRpc.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex connection closed.'));
    }
    this.pendingRpc.clear();
    const proc = this.proc;
    if (proc) await this.stopSpawnedProcess(proc);
    this.proc = undefined;
    this.daemon?.close();
    this.daemon = undefined;
    // The thread may stay loaded with this directory in its shell environment; removing it makes a
    // late delivery fail at the agent instead of waiting for a later connection.
    this.outbox?.deactivate(this);
    this.outbox = undefined;
  }

  private async stopSpawnedProcess(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    this.diagnostic({
      event: 'child-lifecycle',
      transport: this.transport,
      outcome: 'close-requested',
      pid: proc.pid,
      pendingRpcCount: this.pendingRpc.size,
    });
    try {
      proc.kill();
    } catch {
      /* already exited */
    }
    let exit = await boundedProcessExit(proc, this.processStopTimeoutMs);
    if (!exit.exited) {
      try {
        proc.kill(9);
      } catch {
        /* already exited */
      }
      exit = await boundedProcessExit(proc, this.processStopTimeoutMs);
    }
    this.diagnostic({
      event: 'child-lifecycle',
      transport: this.transport,
      outcome: exit.exited ? `exited:${String(exit.code)}` : 'exit-timeout',
      pid: proc.pid,
      pendingRpcCount: this.pendingRpc.size,
    });
  }
}

// ── rollout mapping (exported for the headless test) ───────────────────────────

/** call_id → the tool name + the canonical rich-detail fields recovered from the matching
 *  function_call / patch_apply_end / exec_command_end lines. */
export interface CodexEnrich {
  name?: string;
  path?: string;
  diff?: string;
  fileChanges?: FileChange[];
  additions?: number;
  deletions?: number;
  exitCode?: number;
  truncated?: boolean;
  title?: string;
  durationMs?: number;
  /** spawn_agent: the child's role (`agent_type`), recovered from the call so the matching
   *  function_call_output (which carries only agent_id + nickname) can label its activity bar. */
  agentType?: string;
  /** Exact command line, recovered from `exec_command_begin` or the call arguments. */
  command?: string;
  /** Working directory the command ran in, when the native event records one. */
  cwd?: string;
  /** Separated native streams; Codex only publishes them on newer exec events. */
  stdout?: string;
  stderr?: string;
  /** Native lifecycle from `exec_command_end`, when it publishes one. */
  aborted?: boolean;
  /** Unified-exec returned a live process handle, rather than a terminal exit. */
  running?: boolean;
}

/** Codex records an exec command as an argv array or a plain string. */
function codexCommandLine(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!Array.isArray(value)) return undefined;
  const parts = value.filter((part): part is string => typeof part === 'string');
  const line = parts.join(' ').trim();
  return line || undefined;
}

/** The exec call's argv/cwd, wherever this Codex build records it. */
function codexExecArgs(args: unknown): { command?: string; cwd?: string } {
  if (!args || typeof args !== 'object') return {};
  const record = args as Record<string, unknown>;
  const command = codexCommandLine(record.command ?? record.cmd ?? record.argv);
  const cwd = record.cwd ?? record.workdir ?? record.working_directory;
  return {
    ...(command ? { command } : {}),
    ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
  };
}

/** Turns Codex exit/abort evidence into the canonical lifecycle. */
function codexCommandState(e: CodexEnrich, hasResult: boolean): ToolCommandState {
  if (e.aborted === true) return 'interrupted';
  if (!hasResult || (e.running === true && e.exitCode === undefined)) return 'running';
  if (e.exitCode === undefined) return 'unknown';
  return e.exitCode === 0 ? 'completed' : 'failed';
}

/** The command semantic for one enriched Codex tool, or undefined for a non-command tool. */
function codexCommandSemantic(e: CodexEnrich, hasResult: boolean): ToolSemantic | undefined {
  if (!e.command) return undefined;
  return boundToolSemantic(commandSemantic({
    command: e.command,
    cwd: e.cwd,
    state: codexCommandState(e, hasResult),
    stdout: boundedStream(e.stdout),
    stderr: boundedStream(e.stderr),
  }));
}

/**
 * The one place Codex decides which normalized family a tool belongs to.
 *
 * Both Codex surfaces (rollout replay and the app-server item stream) route
 * through here, so a family is classified once and every bound is applied once.
 * Native names are read HERE and nowhere downstream — the emitted message
 * carries only the canonical family.
 */
function codexCallSemantic(
  toolName: string,
  e: CodexEnrich | undefined,
  args: unknown,
  result?: { hasResult: boolean; output?: string },
): ToolSemantic | undefined {
  const enrich: CodexEnrich = { ...(e ?? {}) };
  if (!enrich.command) {
    const exec = codexExecArgs(args);
    if (exec.command) enrich.command = exec.command;
    if (exec.cwd && !enrich.cwd) enrich.cwd = exec.cwd;
  }
  const command = codexCommandSemantic(enrich, result?.hasResult === true);
  if (command) return command;
  const name = String(toolName || '').toLowerCase();
  if (name === 'web_search' || name.endsWith('__web_search')) {
    const query = args && typeof args === 'object'
      ? (args as Record<string, unknown>).query
      : undefined;
    return boundToolSemantic(webSemantic({ query }));
  }
  return undefined;
}

/** App-server `commandExecution` item → the same canonical command family. */
function codexItemCommandSemantic(item: any, hasResult: boolean): ToolSemantic | undefined {
  const command = codexCommandLine(item?.command);
  if (!command) return undefined;
  const exitCode = typeof item?.exitCode === 'number' ? item.exitCode : undefined;
  const status = String(item?.status ?? '');
  const state: ToolCommandState = status === 'declined' || status === 'aborted'
    ? 'interrupted'
    : !hasResult || status === 'inProgress' || status === 'running'
      ? 'running'
      : status === 'failed'
        ? 'failed'
        : exitCode === undefined
          ? 'unknown'
          : exitCode === 0
            ? 'completed'
            : 'failed';
  return boundToolSemantic(commandSemantic({
    command,
    cwd: item?.cwd,
    state,
    stdout: boundedStream(item?.stdout),
    stderr: boundedStream(item?.stderr),
  }));
}

/** Fold one rollout line's tool detail into the enrichment map (call_id → CodexEnrich). */
/** Clips a retained identity string to the shared bound it will be presented under. */
function clipEnrichChars(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

export function accumulateEnrich(ln: any, m: Map<string, CodexEnrich>): void {
  const p = ln?.payload;
  if (!p || p.call_id == null) return; // only call-scoped lines enrich a tool-result
  const id = String(p.call_id);
  if (ln.type === 'response_item') {
    if (p.type === 'function_call') {
      const e = m.get(id) ?? {};
      if (p.name) e.name = String(p.name);
      // An exec tool's argv/cwd are the ONLY command evidence when a rollout has no
      // exec_command_begin (older builds, or an app-server-authored history).
      if (codexToolRunsProcess(e.name)) {
        const exec = codexExecArgs(parseArgs(p.arguments));
        if (exec.command && !e.command) e.command = clipEnrichChars(exec.command, COMMAND_MAX_CHARS);
        if (exec.cwd && !e.cwd) e.cwd = clipEnrichChars(exec.cwd, PATH_MAX_CHARS);
      }
      // spawn_agent's role lives in the CALL arguments; the output carries only agent_id+nickname.
      if (p.name === 'spawn_agent') {
        const a = parseArgs(p.arguments);
        const role = a && typeof a === 'object' ? (a as any).agent_type : undefined;
        if (typeof role === 'string' && role) e.agentType = role;
      }
      m.set(id, e);
    } else if (p.type === 'custom_tool_call') {
      // apply_patch — the PRIMARY file-edit tool — is a CUSTOM tool call (not function_call); its patch
      // text is in `input`, and a session may have NO patch_apply_end event to fall back on, so recover
      // the path + diffstat from the patch body here (otherwise the edit renders as opaque text).
      const e = m.get(id) ?? {};
      e.name = String(p.name ?? 'tool');
      if (e.name === 'apply_patch' && typeof p.input === 'string') {
        const pp = parseApplyPatch(p.input);
        if (pp.fileChanges?.length) {
          e.fileChanges = pp.fileChanges;
          e.title = titleForChanges(pp.fileChanges);
        }
        if (pp.path) e.path = pp.path;
        if (pp.diff) {
          e.diff = pp.diff;
          const { additions, deletions } = summarizeDiff(pp.diff);
          e.additions = additions;
          e.deletions = deletions;
        }
      }
      m.set(id, e);
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const e = m.get(id) ?? {};
      if (codexToolRunsProcess(e.name)) {
        const outcome = codexUnifiedExecOutcome(p.output);
        if (outcome) {
          // Rich native exec events remain authoritative when both forms exist.
          e.exitCode ??= outcome.exitCode;
          e.running = outcome.running;
        }
      }
      const durationMs = codexToolOutputDurationMs(p.output);
      if (durationMs !== undefined) e.durationMs ??= durationMs;
      m.set(id, e);
    }
    return;
  }
  if (ln.type !== 'event_msg') return;
  if (p.type === 'exec_command_begin') {
    // The only place Codex records the exact argv and working directory.
    const e = m.get(id) ?? {};
    const command = codexCommandLine(p.command ?? p.cmd);
    if (command) e.command = clipEnrichChars(command, COMMAND_MAX_CHARS);
    if (typeof p.cwd === 'string' && p.cwd) e.cwd = clipEnrichChars(p.cwd, PATH_MAX_CHARS);
    m.set(id, e);
  } else if (p.type === 'exec_command_end') {
    const e = m.get(id) ?? {};
    if (typeof p.exit_code === 'number') e.exitCode = p.exit_code;
    // Newer exec events separate the streams; older ones only carry the merged
    // aggregate, which stays on the canonical `result` and is labeled combined.
    // Clipped to the shared stream bound AT INGEST, not at presentation: a
    // gigabyte of build output would otherwise sit in this map, uncounted by
    // enrichEntryBytes and unreachable by any presentation bound, for the whole
    // life of the connection.
    if (typeof p.stdout === 'string' && p.stdout) e.stdout = clipTailBytes(p.stdout, COMMAND_STREAM_MAX_BYTES);
    if (typeof p.stderr === 'string' && p.stderr) e.stderr = clipTailBytes(p.stderr, COMMAND_STREAM_MAX_BYTES);
    if (p.aborted === true || p.interrupted === true) e.aborted = true;
    const durationMs = nativeDurationMs(p);
    if (durationMs !== undefined) e.durationMs = durationMs;
    m.set(id, e);
  } else if (p.type === 'patch_apply_end') {
    const e = m.get(id) ?? {};
    const changes = p.changes && typeof p.changes === 'object' ? p.changes : {};
    // Fill only what the richer custom_tool_call/apply_patch path (parseApplyPatch) did not
    // already set, so its multi-file git-style diff is never clobbered by this result event.
    // Build EVERY changed file, not just the first (the old code summarized multi-file as one).
    const fileChanges: FileChange[] = [];
    const sections: string[] = [];
    for (const [path, raw] of Object.entries(changes)) {
      const ch = raw && typeof raw === 'object' ? (raw as any) : {};
      const op: ApplyPatchOp = ch.type === 'add' ? 'add' : ch.type === 'delete' ? 'delete' : 'update';
      // Codex change entries are {type, content, diff?}. Prefer a carried unified diff. Only an ADD
      // or DELETE has an honest all-lines body: an add's `content` is the whole new file (all `+`),
      // a delete's is the whole old file (all `-`). An UPDATE's `content` is the new file text, NOT a
      // diff — synthesizing `+content` there would render an edit as a brand-new file (T1b finding 4),
      // so with no carried diff we omit the update's body rather than fabricate one. Never reconstructed
      // from Git or the current file.
      let section = typeof ch.diff === 'string' && ch.diff ? ch.diff : typeof ch.unified_diff === 'string' && ch.unified_diff ? ch.unified_diff : '';
      if (!section && (op === 'add' || op === 'delete') && typeof ch.content === 'string' && ch.content) {
        const body = ch.content.split('\n').map((l: string) => `${op === 'delete' ? '-' : '+'}${l}`).join('\n');
        section =
          op === 'delete'
            ? `diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', path)}\ndeleted file\n--- ${gitDiffPath('a', path)}\n+++ /dev/null\n${body}`
            : `diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', path)}\nnew file\n--- /dev/null\n+++ ${gitDiffPath('b', path)}\n${body}`;
      } else if (!section) {
        section =
          op === 'delete'
            ? `diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', path)}\ndeleted file\n--- ${gitDiffPath('a', path)}\n+++ /dev/null`
            : op === 'add'
              ? `diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', path)}\nnew file\n--- /dev/null\n+++ ${gitDiffPath('b', path)}`
              : `diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', path)}`;
      }
      sections.push(section);
      const { additions, deletions } = summarizeDiff(section);
      fileChanges.push({
        path,
        operation: op === 'add' ? 'create' : op === 'delete' ? 'delete' : 'edit',
        diff: section,
        additions,
        deletions,
      });
    }
    if (fileChanges.length) {
      if (!e.fileChanges) e.fileChanges = fileChanges;
      if (!e.path) e.path = fileChanges[0]!.path;
      if (!e.title) e.title = titleForChanges(e.fileChanges);
      if (!e.diff) {
        e.diff = sections.join('\n');
        const { additions, deletions } = summarizeDiff(e.diff);
        e.additions = additions;
        e.deletions = deletions;
      }
    }
    if (p.success === false && e.exitCode == null) e.exitCode = 1; // surface a failed patch
    m.set(id, e);
  }
}

function nativeDurationMs(value: any): number | undefined {
  const direct = Number(value?.durationMs ?? value?.duration_ms ?? value?.elapsedMs ?? value?.elapsed_ms);
  if (Number.isFinite(direct) && direct >= 0) return direct;
  const duration = value?.duration;
  if (duration && typeof duration === 'object') {
    const seconds = Number(duration.secs ?? duration.seconds ?? 0);
    const nanos = Number(duration.nanos ?? duration.nanoseconds ?? 0);
    const ms = seconds * 1000 + nanos / 1_000_000;
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const startedAt = timestampToMs(value?.startedAt ?? value?.started_at);
  const completedAt = timestampToMs(value?.completedAt ?? value?.completed_at ?? value?.finishedAt ?? value?.finished_at);
  return startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt ? completedAt - startedAt : undefined;
}

/** The duration of a streamed item kind that has no duration field of its own (a file change, a web
 *  search, an image generation): the span between its lifecycle times. Codex 0.171+ stamps every
 *  item with `startedAtMs` and, once complete, `completedAtMs` (epoch ms), and saves the same pair
 *  on the item's rollout record, so a row rebuilt from that record gets the same value. Kinds that
 *  carry `durationMs` keep only that, as their saved rows do. */
function codexItemDurationMs(item: any): number | undefined {
  const native = nativeDurationMs(item);
  if (native !== undefined) return native;
  const startedAt = item?.startedAtMs;
  const completedAt = item?.completedAtMs;
  return typeof startedAt === 'number' && typeof completedAt === 'number' && startedAt > 0 && completedAt >= startedAt
    ? completedAt - startedAt
    : undefined;
}

function codexToolOutputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => codexToolOutputText(item)).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (record.output !== undefined) return codexToolOutputText(record.output);
  if (record.content !== undefined) return codexToolOutputText(record.content);
  return '';
}

/**
 * Codex 0.162.1 unified-exec's measured native header. Parse only its leading
 * metadata, never command stdout that happens to mention an exit or session ID.
 * A completed turn can still leave this command running in the background.
 */
function codexUnifiedExecOutcome(output: unknown): { exitCode?: number; running: boolean } | undefined {
  const header = codexToolOutputText(output).slice(0, 512);
  const match = /^Chunk ID: [^\r\n]+\r?\nWall time: [0-9]+(?:\.[0-9]+)? seconds\r?\n(?:Process exited with code (-?[0-9]+)|Process running with session ID [0-9]+)(?:\r?\n|$)/.exec(header);
  if (!match) return undefined;
  if (match[1] === undefined) return { running: true };
  const exitCode = Number(match[1]);
  return Number.isSafeInteger(exitCode) ? { exitCode, running: false } : undefined;
}

/** New Codex exec tool outputs record `Wall time N seconds`; older rollouts use duration.secs/nanos. */
function codexToolOutputDurationMs(output: unknown): number | undefined {
  const native = nativeDurationMs(output);
  if (native !== undefined) return native;
  const text = codexToolOutputText(output);
  const wall = /\bwall[_ ]time(?:_seconds)?\b[\s:"=]+([0-9]+(?:\.[0-9]+)?)/i.exec(text);
  const ms = wall?.[1] !== undefined ? Number(wall[1]) * 1000 : undefined;
  return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
}

/** Codex owns this native-name mapping; clients consume only the canonical semantic class. */
function codexToolDisplayClass(toolName: string): ToolDisplayClass {
  const name = String(toolName || '').toLowerCase();
  // Code Mode's `exec` runs a script that calls the other tools; each of those has its own row.
  if (name === 'exec') return 'script';
  if (/^(exec_command|shell|shell_command|write_stdin|wait)$/.test(name)) return 'execute';
  if (/^(codex_tui\.send_message_to_thread|send_message|followup_task)$/.test(name)) return 'message';
  if (/(^|__|[_-])(edit|write|patch|create|delete|move|rename)([_-]|$)/.test(name)) return 'edit';
  if (
    /^(view_image|web_search|read_mcp_resource|list_mcp_resources|list_mcp_resource_templates)$/.test(name)
    || /(^|__|[_-])(read|grep|glob|search|fetch|list|query|snapshot|screenshot|console|network)([_-]|$)/.test(name)
    || /directory_tree/.test(name)
  ) return 'lookup';
  return 'other';
}

/** Whether a tool's output reports how a process it ran ended. */
function codexToolRunsProcess(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const displayClass = codexToolDisplayClass(toolName);
  return displayClass === 'execute' || displayClass === 'script';
}

type RunStatus = 'running' | 'done' | 'error' | 'cancelled';
type RunSummaryMessage = Extract<AgentMessage, { type: 'run-summary' }>;

type ActiveRun = {
  turnId: string;
  key: string;
  startedAt?: number;
  userMessageKey?: string;
  assistantMessageKey?: string;
};

type SubagentState = { key: string; agentId: string; nickname: string; agentType?: string; spawnTs?: number };

type SubagentActivity = Extract<AgentMessage, { type: 'agent-activity' }>;

const AUTOMATIC_APPROVAL_DENIAL_THRESHOLD = 2;
const CODEX_INTERRUPTED_NOTICE = 'Conversation interrupted.';
const CODEX_REPEATED_AUTO_APPROVAL_INTERRUPTION_NOTICE =
  'Conversation interrupted because automatic permission approval was denied repeatedly.';

/** True only for Codex's automatic host-approval rejection, never an ordinary user refusal.
 *
 *  The affected rollout records the denial inside the parent turn's tool result. The separate
 *  approval-reviewer session has richer JSON, but correlating two session files would introduce
 *  lifecycle and identity ambiguity. These three signatures are all present in real automatic
 *  denials and deliberately exclude a plain "rejected by user" result. Scanning is bounded because
 *  a denial is a short control-plane result, not command output. */
function isAutomaticApprovalReviewDenial(
  toolName: string | undefined,
  output: unknown,
): boolean {
  if (!codexToolRunsProcess(toolName)) return false;
  const text = (
    typeof output === 'string' ? output : codexToolOutputText(output)
  ).slice(0, 8192).toLowerCase();
  const denied = /\b(?:denied|rejected|forbids?|forbidden)\b/.test(text);
  const automaticReview =
    /automatic approval review|approval policy|unacceptable risk/.test(text);
  const hostExecution =
    /exec_command failed|createprocess|escalat(?:ed|ion)|host execution/.test(text);
  return denied && automaticReview && hostExecution;
}

/** One `spawn_agent`/`wait_agent` child rendered as the canonical subagent activity bar (the same
 *  type Claude's Task subagents use, so the app renders it identically — no per-tool app code). */
function subagentActivity(s: SubagentState, status: SubagentActivity['status'], elapsedMs?: number): SubagentActivity {
  return {
    type: 'agent-activity',
    key: s.key,
    kind: 'subagent',
    title: s.nickname,
    subtitle: s.agentType,
    status,
    elapsedMs,
    startedAtMs: s.spawnTs,
    agentsTotal: 1,
    agentsDone: status === 'done' ? 1 : 0,
  };
}

/** Bounded per-turn user-message bookkeeping retained after a turn finishes. */
const CODEX_TURN_USER_KEY_LIMIT = 64;

/** Per-turn item ids kept for idempotent re-delivery of a live userMessage. */
const CODEX_TURN_RECENT_ITEM_LIMIT = 32;

/** How many recent model-issued call ids a read remembers. A call's `item_completed` record lands
 *  at most 694 other calls after it in local rollouts (p99.9: 66). */
const CODEX_MODEL_CALL_ID_LIMIT = 4_096;

/**
 * Per-turn prompt bookkeeping. One shape of comment covers both maps below.
 *
 * `count` is the turn id's ordinal sequence and is NEVER reset, including across a reused turn id.
 * That is what makes a second generation's prompts distinct from the first's — and, critically,
 * what makes the live connection and a rollout replay agree: the replay counts prompts per turn id
 * across the whole file, so a live path that restarted at zero would hand generation two the
 * generation-one `u0` and merge two prompts into one row.
 *
 * `opening` IS generation-scoped: it names the prompt a run summary may own, and generation two's
 * footer must not point at generation one's prompt. Clearing it to undefined lets the next prompt
 * recorded for the turn claim it.
 */
type TurnUserKeys = {
  /** The prompt that OPENED the current generation of the turn; undefined until one is recorded. */
  opening: string | undefined;
  /** Monotonic count of distinct prompts recorded for the turn id; the next ordinal. */
  count: number;
  /** The key most recently issued, so an immediate re-record is not a second prompt. */
  last: string | undefined;
};

/** Per-turn prompt bookkeeping for a live app-server connection. See {@link TurnUserKeys}. */
type LiveTurnUserKeys = {
  opening: string | undefined;
  count: number;
  /** Bounded recent `itemId → key` lookup, newest last, for idempotent re-delivery. */
  recent: Map<string, string>;
};

/**
 * Open a NEW generation of a turn id that already closed (R0c.4 round 3).
 *
 * Shared by the rollout replay and the live connection so the two cannot drift. Generation-scoped:
 * the opener a run summary may own, and the re-delivery memory — a repeated item id in a NEW
 * generation is a new prompt, not a redelivery of the old one, so answering with the previous
 * generation's key would merge two prompts. The ordinal counter survives, because it is what keeps
 * generation two's prompts distinct from generation one's AND identical between the two paths —
 * resetting it would give generation two the `u0` generation one already published and merge two
 * prompts into a single row, which is strictly worse than the footer bug it would fix.
 */
function beginCodexTurnGeneration(
  entry: { opening: string | undefined; last?: string | undefined; recent?: Map<string, string> } | undefined,
): void {
  if (!entry) return;
  entry.opening = undefined;
  if ('last' in entry) entry.last = undefined;
  entry.recent?.clear();
}

/** Record `itemId → key`, keeping at most {@link CODEX_TURN_RECENT_ITEM_LIMIT} newest entries. */
function rememberRecentLiveItem(recent: Map<string, string>, itemId: string, key: string): void {
  recent.delete(itemId);
  recent.set(itemId, key);
  while (recent.size > CODEX_TURN_RECENT_ITEM_LIMIT) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
}

class CodexRuntimeTracker {
  constructor(
    /** Bounded content-only history settlements; never grants live authority. */
    readonly asyncQuestionHistory = new CodexAsyncQuestionTracker(256),
  ) {}
  asyncQuestionResolutions(text: string, key: string): AgentMessage[] {
    return this.asyncQuestionHistory.resolveFromUserText(text, key, true).map((requestId) => ({
      type: 'question-resolved', requestId, answers: this.asyncQuestionHistory.answersFor(requestId),
    }));
  }
  private readonly active = new Map<string, ActiveRun>();
  private readonly order: string[] = [];
  private lastUserMessageKey: string | undefined;
  /** Legacy Codex writes an assistant event immediately before the response item for the same
   * text. Newer rollouts omit that event and retain only the response item. Remember only the last
   * real record's legacy text so the next response item is suppressed when it is the duplicate
   * half of a dual-emission pair, while a new-only response remains visible. */
  private pendingLegacyAssistantText: string | undefined;
  /** The user prompt most recently mapped from ONE of its two durable forms
   * (`event_msg/user_message` legacy, `item_completed`/`UserMessage` since 0.147), held only while
   * the OTHER form could still arrive as the IMMEDIATELY NEXT record. No local rollout carries
   * both forms (34 new-format + 927 legacy files, zero mixed), so this is purely forward
   * compatibility — and it is scoped exactly like the assistant pair above: the very next real
   * record consumes it, one way or the other. Never a session- or turn-wide text match, which
   * would merge two genuinely identical prompts. */
  private pendingUserDualEmission: { form: 'legacy' | 'item'; text: string; turnId: string | undefined } | undefined;
  /**
   * turnId → user messages seen inside it, oldest first.
   *
   * This replaces `lastUserMessageKey` as the run summary's ownership source. In a real rollout
   * `task_started` is written BEFORE the turn's own `event_msg/user_message`, so binding at
   * `start()` bound the PREVIOUS turn's prompt: measured on a real session, turn `019f8057…`
   * reported `userMessageKey=c13` while its actual prompt was line 142. Recording per turn and
   * reading the turn's FIRST entry has no ordering dependency at all.
   *
   * Bounded by {@link CODEX_TURN_USER_KEY_LIMIT} turns, oldest evicted first; a finished turn's
   * entry is retained only until that bound, because a late `task_complete` for an older turn is
   * the one consumer that still needs it. Each entry is O(1): only the OPENING key and a monotonic
   * count are ever read, so a turn with many steers does not grow the entry.
   */
  private readonly userKeysByTurn = new Map<string, TurnUserKeys>();
  /** Turn ids this read has seen CLOSE. A later opening record for one of them is a second
   *  generation of that id, not a duplicate start. Bounded with the same ceiling as the key map. */
  private readonly retiredTurnIds = new Set<string>();
  /** Generation ordinal per turn id that reopened after its own terminal; absent = generation one.
   *  Mirrors the live connection's map so both paths mint identical {@link codexRunKey}s. */
  private readonly runGeneration = new Map<string, number>();
  /** One prompt mapped before any turn was open, awaiting the turn that opens next. */
  private unclaimedUserKey: string | undefined;
  private totalRuntimeMs = 0;
  private turnCount = 0;
  private updatedAt: number | undefined;
  /** agent_id → live subagent state, so a later wait_agent output resolves it to done/error with elapsed. */
  private readonly subagents = new Map<string, SubagentState>();
  /** agent_ids already given a terminal frame — so a second wait_agent on the same child (Codex polls) does
   *  not re-emit a (misleadingly longer-elapsed) duplicate, and turn-end reaping skips already-resolved ones. */
  private readonly resolvedSubagents = new Set<string>();
  /** Turn currently OPEN, so assistant text — which carries no turn of its own — can be keyed by the
   *  same turn the app-server uses for it (see {@link mapLine}). Undefined between turns: a record
   *  landing outside any turn belongs to no turn, and keying it under the last COMPLETED one would
   *  invent an identity the app-server never delivered. */
  private activeTurnId: string | undefined;
  /** Bounded turn-local evidence for a reason-aware interruption marker. */
  private automaticApprovalDenials = 0;
  /** Call ids of the tool calls the model issued as response items, newest last, so the
   *  `item_completed` record Codex also writes for such a call adds no second row. Bounded by
   *  {@link CODEX_MODEL_CALL_ID_LIMIT}: that record follows its call closely. */
  private readonly modelCallIds = new Set<string>();

  /** Remember one model-issued call id. */
  recordModelCall(callId: string): void {
    if (!callId) return;
    this.modelCallIds.delete(callId);
    this.modelCallIds.add(callId);
    while (this.modelCallIds.size > CODEX_MODEL_CALL_ID_LIMIT) {
      const oldest = this.modelCallIds.values().next().value;
      if (oldest === undefined) break;
      this.modelCallIds.delete(oldest);
    }
  }

  /** Whether this read already mapped a model-issued call with this id. */
  isModelCall(callId: string): boolean {
    return this.modelCallIds.has(callId);
  }

  /** Apply one exact rollout transition. A stale, duplicate, or id-less terminal cannot retire the
   * current turn. The return value lets mapping suppress a second footer/status transition too. */
  noteTurnTransition(transition: RolloutTurnTransition | undefined): 'opened' | 'retired' | 'ignored' | undefined {
    if (!transition) return undefined;
    if (
      transition.opens
      && this.activeTurnId !== transition.turnId
    ) {
      this.automaticApprovalDenials = 0;
    }
    if (transition.opens) {
      // A turn id that ALREADY closed in this read and now opens again is a second generation of
      // that id. Evidence both paths can see: the rollout carries `task_started T … task_complete T
      // … task_started T` in byte order, and a live connection sees a start whose own timestamp
      // postdates the completion it recorded. Duplicate starts BEFORE a terminal are ordinary
      // (R0c.2) and are not this: only a start after the id's own terminal qualifies.
      if (transition.turnId !== undefined && this.retiredTurnIds.has(transition.turnId)) {
        this.retiredTurnIds.delete(transition.turnId);
        beginCodexTurnGeneration(this.userKeysByTurn.get(transition.turnId));
        // Same boundary the live connection fences: the new generation's canonical run identity
        // must be distinct, or the downstream type/key merge collapses its footer into the first's.
        this.runGeneration.set(transition.turnId, (this.runGeneration.get(transition.turnId) ?? 1) + 1);
      }
      this.activeTurnId = transition.turnId;
      return 'opened';
    }
    // Legacy/id-less rollouts have only the synthetic line-key authority. Allow their sole
    // synthetic turn to close, while an id-less terminal remains too weak to retire any exact
    // native turn.
    if (!transition.turnId) {
      if (!this.activeTurnId?.startsWith('line:')) return 'ignored';
      this.activeTurnId = undefined;
      return 'retired';
    }
    if (transition.turnId !== this.activeTurnId) return 'ignored';
    this.activeTurnId = undefined;
    this.retiredTurnIds.delete(transition.turnId);
    this.retiredTurnIds.add(transition.turnId);
    while (this.retiredTurnIds.size > CODEX_TURN_USER_KEY_LIMIT) {
      const oldest = this.retiredTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.retiredTurnIds.delete(oldest);
    }
    return 'retired';
  }

  /**
   * An independent copy, so one boundary's state can seed a live tail while another reader keeps
   * mapping on from the original (see {@link ActiveRolloutContext}). Every field is copied: a field
   * added to this class and left out here would silently reset across that boundary.
   */
  clone(): CodexRuntimeTracker {
    const copy = new CodexRuntimeTracker(this.asyncQuestionHistory.cloneForHistory());
    for (const [turnId, run] of this.active) copy.active.set(turnId, { ...run });
    copy.order.push(...this.order);
    copy.lastUserMessageKey = this.lastUserMessageKey;
    copy.pendingLegacyAssistantText = this.pendingLegacyAssistantText;
    copy.pendingUserDualEmission = this.pendingUserDualEmission ? { ...this.pendingUserDualEmission } : undefined;
    for (const [turnId, keys] of this.userKeysByTurn) copy.userKeysByTurn.set(turnId, { ...keys });
    for (const turnId of this.retiredTurnIds) copy.retiredTurnIds.add(turnId);
    for (const [turnId, generation] of this.runGeneration) copy.runGeneration.set(turnId, generation);
    copy.unclaimedUserKey = this.unclaimedUserKey;
    copy.totalRuntimeMs = this.totalRuntimeMs;
    copy.turnCount = this.turnCount;
    copy.updatedAt = this.updatedAt;
    for (const [agentId, state] of this.subagents) copy.subagents.set(agentId, { ...state });
    for (const agentId of this.resolvedSubagents) copy.resolvedSubagents.add(agentId);
    copy.activeTurnId = this.activeTurnId;
    copy.automaticApprovalDenials = this.automaticApprovalDenials;
    for (const callId of this.modelCallIds) copy.modelCallIds.add(callId);
    return copy;
  }

  get currentTurnId(): string | undefined {
    return this.activeTurnId;
  }

  /** Consume the possible dual-emission pair from the preceding real record.
   *
   * Calling this for every real record deliberately clears the candidate on any intervening
   * record. Blank/malformed slots never call the mapper, matching the rollout pair rules used for
   * identity adoption. */
  consumeLegacyAssistantPair(record: any): boolean {
    const pending = this.pendingLegacyAssistantText;
    this.pendingLegacyAssistantText = undefined;
    if (pending === undefined) return false;
    const payload = record?.payload;
    return record?.type === 'response_item'
      && payload?.type === 'message'
      && payload?.role === 'assistant'
      && responseItemText(payload) === pending;
  }

  expectLegacyAssistantPair(text: string): void {
    this.pendingLegacyAssistantText = text;
  }

  /** Consume the possible OTHER durable form of the user prompt just mapped.
   *
   * Called for every real record, like {@link consumeLegacyAssistantPair}, and consumed by
   * whatever arrives: only the DIRECTLY ADJACENT record can be the pair. A byte-equal
   * `response_item/message` `role: 'user'` disarms it too — that twin precedes its own durable
   * record in both formats, so seeing one after a durable form means a SECOND prompt's
   * representation is opening, and letting the pairing survive it is how two genuinely identical
   * prompts (one legacy, one new) collapsed into one row. Suppression also demands KNOWN, EQUAL
   * turn evidence on both sides — a pending or record whose turn is unknown never suppresses.
   * Same form twice is never a pair either. The residue of this narrowness is fail-safe: a future
   * dual format that interleaves anything between its two durable forms costs a duplicate row,
   * never a lost prompt. */
  consumeUserDualEmission(record: any): boolean {
    const pending = this.pendingUserDualEmission;
    if (pending === undefined) return false;
    this.pendingUserDualEmission = undefined;
    if (pending.turnId === undefined || record?.type !== 'event_msg') return false;
    const payload = record?.payload;
    if (pending.form === 'item' && payload?.type === 'user_message') {
      // The legacy record names no turn of its own, so the enclosing turn must be known AND be
      // the one the completed item declared — otherwise these are prompts of two different turns.
      return String(payload.message ?? '') === pending.text
        && pending.turnId === this.activeTurnId;
    }
    if (
      pending.form === 'legacy'
      && payload?.type === 'item_completed'
      && payload.item?.type === 'UserMessage'
    ) {
      const turnId = payload.turn_id != null ? String(payload.turn_id) : undefined;
      return turnId !== undefined
        && userInputText(payload.item.content) === pending.text
        && pending.turnId === turnId;
    }
    return false;
  }

  expectUserDualEmission(form: 'legacy' | 'item', text: string, turnId: string | undefined): void {
    this.pendingUserDualEmission = { form, text, turnId };
  }

  /** Records one automatic denial only while a turn is open. */
  recordAutomaticApprovalDenial(
    toolName: string | undefined,
    output: unknown,
  ): void {
    if (
      this.activeTurnId === undefined
      || !isAutomaticApprovalReviewDenial(toolName, output)
    ) {
      return;
    }
    this.automaticApprovalDenials = Math.min(
      AUTOMATIC_APPROVAL_DENIAL_THRESHOLD,
      this.automaticApprovalDenials + 1,
    );
  }

  /** Consumes whether this turn crossed the repeated-denial threshold. */
  consumeRepeatedAutomaticApprovalDenial(): boolean {
    const repeated =
      this.automaticApprovalDenials >= AUTOMATIC_APPROVAL_DENIAL_THRESHOLD;
    this.automaticApprovalDenials = 0;
    return repeated;
  }

  /** A normal terminal boundary must not leak denial evidence into the next turn. */
  clearInterruptionEvidence(): void {
    this.automaticApprovalDenials = 0;
  }

  /** A `spawn_agent` output resolved → the child is running. Idempotent on re-emit (same key upserts). */
  spawnSubagent(agentId: string, nickname: string, agentType: string | undefined, spawnTs?: number): AgentMessage {
    const existing = this.subagents.get(agentId);
    const s: SubagentState = existing
      ? { ...existing, nickname: nickname || existing.nickname, agentType: agentType ?? existing.agentType }
      : { key: `agent:${agentId}`, agentId, nickname, agentType, spawnTs };
    this.subagents.set(agentId, s);
    return subagentActivity(s, 'running');
  }

  /** A `wait_agent` output reported this child terminal → a done/error bar (first→last elapsed) AND the child's
   *  returned report as a `subagent` tool-result so its findings aren't lost (the agent-activity bar has no body
   *  field, and Codex folds the report only into the parent's own reasoning). Idempotent: only the FIRST
   *  resolution emits, so a polled re-wait doesn't duplicate the report or emit a longer, misleading elapsed. */
  resolveSubagent(agentId: string, status: 'done' | 'error', report: string | undefined, doneTs?: number): AgentMessage[] {
    if (this.resolvedSubagents.has(agentId)) return [];
    this.resolvedSubagents.add(agentId);
    const s = this.subagents.get(agentId) ?? { key: `agent:${agentId}`, agentId, nickname: agentId.slice(0, 8) };
    this.subagents.set(agentId, s);
    const elapsedMs = s.spawnTs != null && doneTs != null && doneTs >= s.spawnTs ? doneTs - s.spawnTs : undefined;
    const out: AgentMessage[] = [subagentActivity(s, status, elapsedMs)];
    if (report && report.trim()) {
      out.push({
        type: 'tool-result',
        callId: `subagent:${agentId}`, // synthetic — disjoint from real Codex `call_...` ids, so no card collision
        toolName: 'subagent',
        toolClass: 'other',
        title: s.agentType ? `${s.nickname} · ${s.agentType}` : s.nickname,
        result: report,
        isError: status === 'error',
      });
    }
    return out;
  }

  /** Turn end (task_complete / turn_aborted) → settle any subagent still showing 'running'. A `wait_agent` that
   *  times out returns an EMPTY status map ({status:{},timed_out:true}), so without this a never-joined child's
   *  bar would hang 'running' forever on an idle session. Verified safe: spawn↔wait never span turns (248/248). */
  reapSubagents(status: 'done' | 'error', ts?: number): AgentMessage[] {
    const out: AgentMessage[] = [];
    for (const [agentId, s] of this.subagents) {
      if (this.resolvedSubagents.has(agentId)) continue;
      this.resolvedSubagents.add(agentId);
      const elapsedMs = s.spawnTs != null && ts != null && ts >= s.spawnTs ? ts - s.spawnTs : undefined;
      out.push(subagentActivity(s, status, elapsedMs));
    }
    return out;
  }

  /** `turnId` defaults to the open turn; a record that declares its own exact turn (0.147
   *  `item_completed`) books there instead, so its footer ownership never depends on which turn
   *  this read happened to consider active. */
  recordUser(key: string, turnId: string | undefined = this.activeTurnId): void {
    this.lastUserMessageKey = key;
    if (!turnId) {
      // Some rollouts write the prompt BEFORE the turn opens. It belongs to the turn that opens
      // next, and to no other: holding exactly one unclaimed key is what keeps that attribution
      // from ever reaching across an already-open turn.
      this.unclaimedUserKey = key;
      return;
    }
    this.attachUserKey(turnId, key);
  }

  private attachUserKey(turnId: string, key: string): void {
    const entry = this.userKeysByTurn.get(turnId);
    if (entry) {
      // Re-recording the key just issued is the same prompt, not the next one. Ordinals are handed
      // out from `count`, so two records inside one turn can only repeat the key most recently
      // issued for it — which is exactly what this rejects.
      if (entry.last === key) return;
      // A generation that has not claimed an opener yet takes this prompt as its own.
      if (entry.opening === undefined) entry.opening = key;
      entry.last = key;
      entry.count += 1;
      return;
    }
    this.userKeysByTurn.set(turnId, { opening: key, count: 1, last: key });
    while (this.userKeysByTurn.size > CODEX_TURN_USER_KEY_LIMIT) {
      const oldest = this.userKeysByTurn.keys().next().value;
      if (oldest === undefined) break;
      this.userKeysByTurn.delete(oldest);
    }
  }

  /** Next user-message ordinal inside the currently open turn. */
  nextUserOrdinal(turnId: string): number {
    return this.userKeysByTurn.get(turnId)?.count ?? 0;
  }

  /** The prompt that OPENED [turnId], or undefined when this read never saw it. */
  private openingUserKey(turnId: string | undefined): string | undefined {
    if (turnId === undefined) return undefined;
    const known = this.userKeysByTurn.get(turnId)?.opening;
    if (known !== undefined) return known;
    const unclaimed = this.unclaimedUserKey;
    if (unclaimed === undefined) return undefined;
    // Claimed exactly once: a second turn cannot inherit the same prompt.
    this.unclaimedUserKey = undefined;
    this.attachUserKey(turnId, unclaimed);
    return unclaimed;
  }

  recordAssistant(key: string): void {
    const turnId = this.activeTurnId;
    if (turnId) {
      // Observe can attach after task_started. Seed bookkeeping for that exact
      // primed turn when its output arrives; no native turn is started here.
      if (!this.active.has(turnId)) this.start(turnId);
      const run = this.active.get(turnId);
      if (run) run.assistantMessageKey = key;
    }
  }

  start(turnId: string, startedAt?: number): AgentMessage {
    // Legacy task_started records lack a native id, so rolloutTurnTransition cannot open them.
    // Their line-derived id is still exact within this source and may be retired only by an id-less
    // legacy terminal (noteTurnTransition fences that fallback separately from native ids).
    if (this.activeTurnId === undefined) this.activeTurnId = turnId;
    const existing = this.active.get(turnId);
    const run: ActiveRun = existing ?? { turnId, key: codexRunKey(turnId, this.runGeneration.get(turnId)) };
    run.startedAt = startedAt ?? run.startedAt;
    // Deliberately NOT `lastUserMessageKey`: the rollout writes `task_started` before the turn's own
    // prompt line, so that field still holds the previous turn's prompt here. A running summary
    // simply reports no owner until the prompt is mapped; `finish()` fills it in.
    run.userMessageKey = run.userMessageKey ?? this.openingUserKey(turnId);
    this.active.set(turnId, run);
    if (!existing) this.order.push(turnId);
    return this.summary(run, 'running');
  }

  finish(turnId: string | undefined, status: Exclude<RunStatus, 'running'>, completedAt?: number): AgentMessage[] {
    const id = turnId || (this.order.length === 1 ? this.order[0] : this.order.at(-1));
    const run = id ? this.active.get(id) : undefined;
    const fallbackId = id || 'unknown';
    const resolved: ActiveRun = run ?? {
      turnId: fallbackId,
      key: codexRunKey(fallbackId, this.runGeneration.get(fallbackId)),
      userMessageKey: this.openingUserKey(id),
    };
    // The prompt line is written after `task_started`, so this is where a real turn's ownership
    // becomes knowable. Fail closed: a turn whose prompt this read never saw stays unowned rather
    // than borrowing the previous turn's.
    resolved.userMessageKey = resolved.userMessageKey ?? this.openingUserKey(id);
    // Assistant ownership comes only from output recorded while this run was open.
    // A stopped, empty turn must not inherit the preceding turn's answer.
    const msg = this.summary(resolved, status, completedAt);
    if (id) {
      this.active.delete(id);
      const idx = this.order.indexOf(id);
      if (idx >= 0) this.order.splice(idx, 1);
    }
    if (typeof msg.totalRuntimeMs === 'number') {
      this.totalRuntimeMs += msg.totalRuntimeMs;
      this.turnCount += 1;
      this.updatedAt = msg.completedAt;
      return [msg, this.totals()];
    }
    return [msg];
  }

  private summary(run: ActiveRun, status: RunStatus, completedAt?: number): RunSummaryMessage {
    const totalRuntimeMs =
      typeof run.startedAt === 'number' && typeof completedAt === 'number'
        ? Math.max(0, completedAt - run.startedAt)
        : undefined;
    return {
      type: 'run-summary',
      key: run.key,
      turnId: run.turnId,
      userMessageKey: run.userMessageKey,
      assistantMessageKey: run.assistantMessageKey,
      status,
      startedAt: run.startedAt,
      completedAt,
      totalRuntimeMs,
      source: 'codex-rollout',
    };
  }

  private totals(): AgentMessage {
    return {
      type: 'metadata-update',
      key: 'runtimeTotals',
      value: {
        totalRuntimeMs: this.totalRuntimeMs,
        turnCount: this.turnCount,
        updatedAt: this.updatedAt,
        source: 'codex-rollout',
      },
    };
  }
}

function lineTimestampMs(ln: any): number | undefined {
  return timestampToMs(ln?.timestamp ?? ln?.time ?? ln?.createdAt);
}

function rolloutNativeTurnId(p: any): string | undefined {
  const id = p?.turn_id ?? p?.turnId ?? p?.turn?.id ?? p?.id;
  return id == null ? undefined : String(id);
}

function rolloutTurnId(p: any, lineIndex: number): string {
  return rolloutNativeTurnId(p) ?? `line:${lineIndex}`;
}

/** A rollout line's effect on which turn is in flight: opening one, or ending the one that was. */
export type RolloutTurnTransition =
  | { opens: true; turnId: string }
  | { opens: false; turnId?: string };

/** The turn transition a rollout line declares, read ONLY from lines that are about a turn.
 *
 *  Deliberately not {@link rolloutNativeTurnId}, whose `p.id` fallback would read a message's own
 *  `msg_…` id as a turn id on every other line. Assistant text records carry no turn of their own,
 *  so the enclosing turn is tracked from these transitions instead.
 *
 *  `turn_context` opens a turn: it declares the turn in effect and never disagreed with the enclosing
 *  `task_started` across 1,515 real samples. An opener that declares no id opens nothing — an unnamed
 *  turn cannot key anything, and the line-index fallback is the safe direction. A terminal retains
 *  its exact id so only the matching active turn can be retired. */
export function rolloutTurnTransition(ln: any): RolloutTurnTransition | undefined {
  const p = ln?.payload;
  if (!p) return undefined;
  const opensTurn = ln.type === 'turn_context' || (ln.type === 'event_msg' && p.type === 'task_started');
  const endsTurn = ln.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted');
  if (endsTurn) {
    const id = p.turn_id ?? p.turnId;
    return { opens: false, ...(id != null ? { turnId: String(id) } : {}) };
  }
  if (!opensTurn) return undefined;
  const id = p.turn_id ?? p.turnId;
  return id == null ? undefined : { opens: true, turnId: String(id) };
}

/** Concatenated text of a `response_item` content array. */
function responseItemText(p: any): string {
  const content = Array.isArray(p?.content) ? p.content : [];
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('');
}

/** The native id of the `response_item/message` that pairs with an `event_msg/agent_message`, or
 *  undefined when `next` is not that pair.
 *
 *  Measured across 60 real rollouts (4,680 assistant events): when the paired record exists it is
 *  ALWAYS the very next line — never further away — with `role: 'assistant'`, a native `msg_…` id,
 *  and byte-equal text (4,147/4,147 on all three). Requiring all of them keeps a rewritten or
 *  unpaired record on the line-index fallback rather than borrowing an id that belongs to different
 *  text. */
function pairedAssistantItemId(next: any, text: string): string | undefined {
  const p = next?.payload;
  if (next?.type !== 'response_item' || p?.type !== 'message' || p?.role !== 'assistant') return undefined;
  const id = p.id == null ? '' : String(p.id);
  if (!id || responseItemText(p) !== text) return undefined;
  return id;
}

/** The first REAL record at or after `from`, skipping null slots.
 *
 *  A blank or unparseable segment holds an index but is not a record, so it cannot be the answer to
 *  "what followed this line" either way. Scanning past one is not scanning past the pair; scanning
 *  past a real record would be, which is why this stops at the first one. */
function nextRecord(lines: any[], from: number): any {
  for (let i = from; i < lines.length; i++) if (lines[i]) return lines[i];
  return undefined;
}

/** True for the one rollout line whose identity needs the NEXT line to decide (see
 *  {@link pairedAssistantItemId}). The live tail defers exactly these. */
export function isDeferrableAssistantLine(ln: any): boolean {
  return ln?.type === 'event_msg' && ln.payload?.type === 'agent_message' && Boolean(ln.payload?.message);
}

/** Context-window usage from a `token_count` event's `info`, or undefined when it cannot be trusted.
 *
 *  Three traps live in this payload, all verified against ~42k real rollout events:
 *  - `total_token_usage` ACCUMULATES over the session and reaches many multiples of the window
 *    (160406% on one measured session). Only `last_token_usage` is resident in the window.
 *  - `cached_input_tokens` is a SUBSET of `input_tokens` here (`total_tokens === input + output`,
 *    42255/42255 samples), unlike Anthropic's API where the cache buckets are additive. Summing the
 *    cache bucket in would double-count.
 *  - `total_tokens` is occasionally a sentinel equal to the window size while every other bucket is
 *    zero, which would render a false 100%. Summing input+output sidesteps it. */
function codexContextUsage(info: any): AgentMessage | undefined {
  const last = info?.last_token_usage;
  const max = info?.model_context_window;
  if (!last || typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return undefined;
  const input = typeof last.input_tokens === 'number' ? last.input_tokens : 0;
  const output = typeof last.output_tokens === 'number' ? last.output_tokens : 0;
  const used = input + output;
  if (used <= 0) return undefined;
  return { type: 'metadata-update', key: 'contextUsage', value: { used, max } };
}

/** Map ONE rollout line (already parsed) at `lineIndex` to canonical messages, enriching
 *  tool-results from `enrich`.
 *
 *  `next` is the immediately following rollout line when the caller already knows it. Assistant text
 *  needs it: its native identity lives on the paired `response_item/message`, not on the event
 *  record being mapped (see {@link pairedAssistantItemId}). Callers that cannot see the next line
 *  yet either defer the line (the live tail) or accept the line-index fallback. */
export function mapLine(
  ln: any,
  lineIndex: number,
  enrich: Map<string, CodexEnrich>,
  runtime = new CodexRuntimeTracker(),
  next?: any,
  published?: CodexPublishedIdentities,
  senderFor: (clientId: unknown, receiver: unknown) => string | undefined = codexQueuedSender,
): AgentMessage[] {
  const p = ln?.payload;
  if (!p) return [];
  const duplicateLegacyAssistantPair = runtime.consumeLegacyAssistantPair(ln);
  const duplicateUserDualEmission = runtime.consumeUserDualEmission(ln);
  const key = `c${lineIndex}`;
  const ts = lineTimestampMs(ln);
  const transition = runtime.noteTurnTransition(rolloutTurnTransition(ln));
  if (ln.type === 'event_msg') {
    switch (p.type) {
      case 'user_message': {
        if (!p.message) return [];
        // The other durable form of this same prompt already produced its row (see the
        // `item_completed`/`UserMessage` case): a dual-format rollout writes one prompt twice, and
        // the second durable record must not become a second bubble.
        if (duplicateUserDualEmission) return [];
        // The rollout gives this line no native identity at all, but the enclosing turn is already
        // open (`turn_context`/`task_started` precede it and both carry `turn_id`). Rebuilding
        // `codex:<turnId>:u<ordinal>` here is what makes the replayed prompt the SAME row the live
        // app-server echo produced. Turn-less heads and older rollouts keep the line-index key: a
        // fallback costs the duplicate this lane fixes, never a lost or merged prompt.
        const turnId = runtime.currentTurnId;
        const decided = turnId ? codexUserMessageKey(turnId, runtime.nextUserOrdinal(turnId)) : key;
        // An identity this connection already handed a client outranks the one this read would
        // pick, exactly as for assistant text: re-deciding is how one prompt becomes two rows.
        const userKey = published ? published.adopt(lineIndex, decided) : decided;
        runtime.recordUser(userKey);
        runtime.expectUserDualEmission('legacy', String(p.message), turnId);
        return [{ type: 'user-message', text: String(p.message), key: userKey, turnId, sentAt: ts }, ...runtime.asyncQuestionResolutions(String(p.message), userKey)];
      }
      case 'item_completed': {
        // Codex 0.147 stopped writing `event_msg/user_message`: a prompt's only durable event is
        // now `item_completed` whose `item.type` is `UserMessage` (measured locally: 34 rollouts,
        // 275 such items, none beside a legacy record). Every other completed item type stays
        // ignored here exactly as before — assistant text, reasoning and tools keep arriving via
        // their paired `response_item` records, so mapping them too would double each one.
        const item = p.item;
        // One exception to that rule: an async user-input question has NO paired response_item
        // message (measured on 0.154.0 — its text exists only here and in the tool-call
        // arguments), so mapping this item is the only way the question appears in history at
        // all. readOnly because durable history is the past: actionability comes from the live
        // pending replay, which reuses this same requestId and wins the client's keyed upsert.
        if (item?.type === 'AgentMessage') {
          const questions = asyncQuestionsFromAgentItem(item);
          if (questions && typeof item.id === 'string' && item.id) {
            runtime.asyncQuestionHistory.observe(item, String(p.turn_id ?? runtime.currentTurnId ?? ''));
            return [asyncQuestionCard(asyncQuestionRequestId(item.id), questions, true)];
          }
          return [];
        }
        // A second exception: a tool call the MODEL did not issue as a response item — a nested
        // call made inside a code-mode `exec` cell (`exec-<uuid>` ids) or a user shell command
        // (bare uuid ids). This record is its only durable form, while the app-server streams it
        // live as an item like any other, so history rebuilds exactly the rows that live stream
        // produced (see {@link codexRolloutToolItem}). A call the model DID issue already has its
        // rows from `response_item/{function_call,custom_tool_call}`, written before this record
        // (measured locally: 21,999 of 21,999 such pairs, at most 694 other calls apart).
        if (item?.type !== 'UserMessage') {
          const delivery = codexThreadDelivery(item, String(p.turn_id ?? runtime.currentTurnId ?? ''));
          if (delivery) return [delivery];
          const id = typeof item?.id === 'string' ? item.id : '';
          if (!id || runtime.isModelCall(id) || id.startsWith('call_')) return [];
          const converted = codexRolloutToolItem(item, p);
          if (!converted) return [];
          const call = codexToolCallFromItem(converted.started, String(p.turn_id ?? runtime.currentTurnId ?? ''));
          const result = codexToolResultFromItem(converted.completed);
          return [...(call ? [call] : []), ...(result ? [result] : [])];
        }
        const text = userInputText(item.content);
        if (!text) return [];
        // The legacy form of this same prompt already produced its row (dual-format rollout).
        if (duplicateUserDualEmission) return [];
        // Unlike the legacy event, this record names its own turn — and that exact id outranks
        // whichever turn this read currently considers open: booking under `turn_id` keeps the
        // key AND the footer's ownership correct even when this line and the turn's opening
        // records are read on different sides of an attach boundary.
        const turnId = p.turn_id != null ? String(p.turn_id) : runtime.currentTurnId;
        const decided = turnId ? codexUserMessageKey(turnId, runtime.nextUserOrdinal(turnId)) : key;
        const userKey = published ? published.adopt(lineIndex, decided) : decided;
        runtime.recordUser(userKey, turnId);
        runtime.expectUserDualEmission('item', text, turnId);
        const imageCount = imageInputCount(item.content);
        return [codexUserRow({
          type: 'user-message',
          text,
          key: userKey,
          turnId,
          sentAt: ts ?? timestampToMs(p.started_at_ms),
          ...(imageCount ? { imageCount } : {}),
        }, senderFor(item.client_id, p.thread_id)), ...runtime.asyncQuestionResolutions(text, userKey)];
      }
      case 'agent_message': {
        if (!p.message) return [];
        const text = String(p.message);
        // Prefer the identity the app-server also delivers, so a final that has reached the rollout
        // while the live accumulator still holds it stays ONE message. Older rollouts (no paired
        // record, no native id) and turn-less heads keep the line-index key: a mismatch there costs
        // the duplicate this lane fixes, never a lost or merged answer.
        const nativeId = pairedAssistantItemId(next, text);
        const turnId = runtime.currentTurnId;
        const decided = nativeId && turnId ? codexItemTextKey(turnId, nativeId, 't') : key;
        // An identity this connection already handed a client outranks the one this read would pick:
        // the client stored the first, and re-deciding is how one answer becomes two rows.
        const textKey = published ? published.adopt(lineIndex, decided) : decided;
        runtime.recordAssistant(textKey);
        runtime.expectLegacyAssistantPair(text);
        return [{ type: 'model-output', text, final: true, key: textKey }];
      }
      case 'agent_reasoning':
        // One such event is written per summary part of a reasoning item, BEFORE the item's own
        // `response_item/reasoning`, and every part it carries is restated there (measured on
        // 95 local rollouts: 11,832 events, each one's text among the next reasoning item's
        // summary parts, and each item preceded by exactly as many events as it has parts). The
        // item is the one form every rollout writes, and it maps to ONE row per reasoning item,
        // as the live `item/completed` path does; mapping these events too would split one
        // reasoning into several rows and show it twice.
        return [];
      case 'task_started': {
        const turnId = rolloutTurnId(p, lineIndex);
        return [{ type: 'status', status: 'running' }, runtime.start(turnId, ts)];
      }
      case 'task_complete': {
        if (transition !== 'retired') return [];
        const messages: AgentMessage[] = [
          { type: 'status', status: 'idle' },
          ...runtime.finish(rolloutNativeTurnId(p), 'done', ts),
          ...runtime.reapSubagents('done', ts),
        ];
        runtime.clearInterruptionEvidence();
        return messages;
      }
      case 'turn_aborted': {
        if (transition !== 'retired') return [];
        // The rollout contains automatic host-approval denials in this SAME turn's tool results.
        // Two or more give the interruption an actionable reason; one stays generic because a
        // single denied escalation does not itself prove why the turn ended.
        const repeatedAutomaticApprovalDenial =
          runtime.consumeRepeatedAutomaticApprovalDenial();
        const turnId = rolloutNativeTurnId(p);
        return [
          {
            type: 'notice',
            message: p.reason === 'interrupted'
              ? (
                  repeatedAutomaticApprovalDenial
                    ? CODEX_REPEATED_AUTO_APPROVAL_INTERRUPTION_NOTICE
                    : CODEX_INTERRUPTED_NOTICE
                )
              : `Turn aborted${p.reason ? ` (${String(p.reason)})` : ''}.`,
            semantic: {
              kind: 'interruption',
              reason: repeatedAutomaticApprovalDenial
                ? 'automatic-approval-denied-repeatedly'
                : 'generic',
              ...(turnId ? { turnId } : {}),
            },
          },
          { type: 'status', status: 'idle' },
          ...runtime.finish(rolloutNativeTurnId(p), 'cancelled', ts),
          ...runtime.reapSubagents('error', ts),
        ];
      }
      case 'thread_goal_updated': {
        // Same goal payload as the live `thread/goal/updated` notification — without this the app only
        // ever saw goals on live-synced sessions, never in observe/replay ("Goal paused" issues-part2).
        const goal = codexGoalMessage(p.goal);
        return goal ? [goal] : [];
      }
      case 'token_count': {
        const out: AgentMessage[] = [];
        const u = p.info?.total_token_usage;
        if (u) out.push({ type: 'token-count', input: u.input_tokens, output: u.output_tokens, cacheRead: u.cached_input_tokens });
        const ctx = codexContextUsage(p.info);
        if (ctx) out.push(ctx);
        return out;
      }
      case 'context_compacted':
        return [{
          type: 'history-reset',
          notice: 'Compacted the conversation.',
          semantic: { kind: 'compaction' },
        }];
      case 'thread_rolled_back':
        // Out-of-band truncation (the same class as context_compacted) → reload the whole transcript.
        return [{
          type: 'history-reset',
          notice: typeof p.num_turns === 'number'
            ? `Rolled back ${p.num_turns} turn(s).`
            : 'Conversation rolled back.',
          semantic: { kind: 'rollback' },
        }];
      case 'error':
        return [{ type: 'error', message: String(p.message ?? p.error ?? 'error').split('\n')[0]!.slice(0, 200) }];
      default:
        return []; // exec_command_end / patch_apply_end → enrichment only (see accumulateEnrich)
    }
  }
  if (ln.type === 'response_item') {
    if ((p.type === 'function_call' || p.type === 'custom_tool_call') && p.call_id != null) {
      runtime.recordModelCall(String(p.call_id));
    }
    switch (p.type) {
      case 'message': {
        if (p.role !== 'assistant' || duplicateLegacyAssistantPair) return [];
        const text = responseItemText(p);
        if (!text) return [];
        const nativeId = p.id == null ? '' : String(p.id);
        const turnId = runtime.currentTurnId;
        const decided = nativeId && turnId
          ? codexItemTextKey(turnId, nativeId, 't')
          : key;
        const textKey = published ? published.adopt(lineIndex, decided) : decided;
        runtime.recordAssistant(textKey);
        return [{ type: 'model-output', text, final: true, key: textKey }];
      }
      // apply_patch et al. arrive as custom_tool_call (NOT function_call) — both are tool calls.
      case 'function_call': {
        if (p.name === 'update_plan') {
          const taskList = taskListStateFromCodexUpdatePlan(p);
          // Codex `update_plan` is session task state, not a transcript tool card. Suppress malformed
          // plan chatter instead of rendering raw JSON. See docs/architecture/client-ui.md
          return taskList ? [taskList] : [];
        }
        // spawn_agent/wait_agent are subagent control-plane, not user tool cards — their matching
        // function_call_output produces the agent-activity bar (running on spawn, done on wait).
        if (p.name === 'spawn_agent' || p.name === 'wait_agent') return [];
        // The async-question tool call renders as the question card from its paired
        // item_completed event — never as a raw-JSON tool card.
        if (isAsyncQuestionToolCall(p.name)) return [];
        const callId = String(p.call_id ?? '');
        const args = parseArgs(p.arguments);
        const semantic = codexCallSemantic(String(p.name ?? 'tool'), enrich.get(callId), args);
        const title = codexAgentMessageTitle(p.name, args);
        return [{
          type: 'tool-call',
          callId,
          toolName: String(p.name ?? 'tool'),
          toolClass: codexToolDisplayClass(String(p.name ?? 'tool')),
          ...(title ? { title } : {}),
          args: codexAgentMessageArgs(p.name, args),
          ...(semantic ? { semantic } : {}),
        }];
      }
      case 'custom_tool_call':
        return [{
          type: 'tool-call',
          callId: String(p.call_id ?? ''),
          toolName: String(p.name ?? 'tool'),
          toolClass: codexToolDisplayClass(String(p.name ?? 'tool')),
          args: p.type === 'custom_tool_call' ? (p.input ?? undefined) : parseArgs(p.arguments),
        }];
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const callId = String(p.call_id ?? '');
        const text = typeof p.output === 'string' ? p.output : safeStringify(p.output);
        // Another thread's message answers no call; its `item_completed` record makes its row.
        if (!callId && CODEX_DELEGATION.test(text)) return [];
        const e = enrich.get(callId) ?? {};
        runtime.recordAutomaticApprovalDenial(e.name, p.output);
        if (e.name === 'update_plan') return [];
        // The async question's tool output is always {"accepted":true} — delivery receipt, not content.
        if (isAsyncQuestionToolCall(e.name)) return [];
        // Subagent lifecycle → activity bars (see spawn_agent/wait_agent suppression above).
        if (e.name === 'spawn_agent') return spawnAgentActivity(p.output, e, ts, runtime);
        if (e.name === 'wait_agent') return waitAgentActivity(p.output, ts, runtime);
        const semantic = codexCallSemantic(e.name ?? 'tool', e, undefined, { hasResult: true, output: text });
        return [{
          type: 'tool-result',
          callId,
          toolName: e.name ?? 'tool',
          toolClass: codexToolDisplayClass(e.name ?? 'tool'),
          ...(semantic ? { semantic } : {}),
          isError: e.exitCode != null && e.exitCode !== 0,
          result: text,
          path: e.path,
          diff: e.diff,
          fileChanges: e.fileChanges,
          additions: e.additions,
          deletions: e.deletions,
          exitCode: e.exitCode,
          truncated: e.truncated,
          title: e.title,
          durationMs: e.durationMs,
        }];
      }
      case 'reasoning': {
        // The durable form of a reasoning item. Its summary parts (`summary_text`) and raw
        // content parts (`reasoning_text`) are the same strings the live app-server delivers as
        // the completed item's `summary` and `content`, and its `id` and metadata `turn_id` are
        // the item id and turn the live notification carries (measured locally: on 77,004
        // items the rollout's own `item_completed` record of the item matches this one on id,
        // turn and both text arrays). Rebuilding the live key here keeps one reasoning ONE row
        // across live, history, reconnect and paging. An item without an id (older rollouts)
        // keeps the line-index key: a mismatch costs a duplicate, never a lost reasoning.
        // Encrypted-only items carry no text and render nothing, live or here.
        const text = codexReasoningText(p.summary, p.content);
        if (!text) return [];
        const nativeId = typeof p.id === 'string' ? p.id : '';
        const turnId = codexReasoningTurnId(p) ?? runtime.currentTurnId;
        const decided = nativeId && turnId ? codexItemTextKey(turnId, nativeId, 'r') : key;
        const reasoningKey = published ? published.adopt(lineIndex, decided) : decided;
        return [{ type: 'thinking', text, key: reasoningKey }];
      }
      default:
        return [];
    }
  }
  return [];
}

/** The text one reasoning item renders: its summary parts, then its raw content parts, joined by
 *  newlines. The live `item/completed` item carries both as string arrays; the rollout's
 *  `response_item/reasoning` carries the same strings as `{type, text}` parts. One function builds
 *  both, so a live row and its history copy can never differ. */
function codexReasoningText(summary: unknown, content: unknown): string {
  const parts = (value: unknown): string[] => (Array.isArray(value) ? value : [])
    .map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''));
  return [...parts(summary), ...parts(content)].filter(Boolean).join('\n').trim();
}

/** The turn a rollout reasoning item names for itself, when it does. */
function codexReasoningTurnId(p: any): string | undefined {
  const turnId = p?.internal_chat_message_metadata_passthrough?.turn_id ?? p?.metadata?.turn_id;
  return typeof turnId === 'string' && turnId ? turnId : undefined;
}

/** A `spawn_agent` function_call_output → a running subagent bar. Output is `{agent_id, nickname}`
 *  (JSON string); the role (`agent_type`) was folded onto `enrich` from the matching call. */
function spawnAgentActivity(output: unknown, e: CodexEnrich, ts: number | undefined, runtime: CodexRuntimeTracker): AgentMessage[] {
  const o = parseArgs(output);
  if (!o || typeof o !== 'object') return [];
  const raw = (o as any).agent_id ?? (o as any).agentId ?? (o as any).id;
  if (raw == null) return [];
  const agentId = String(raw);
  const nickname = String((o as any).nickname ?? (o as any).name ?? agentId.slice(0, 8));
  return [runtime.spawnSubagent(agentId, nickname, e.agentType, ts)];
}

/** A `wait_agent` function_call_output → done/error bars + the child's report for each child that reached a
 *  terminal state. Output is `{status:{<agent_id>:{completed|failed|...}}}`; children still running are left
 *  as-is (a timed-out wait gives an EMPTY status map — those are reaped at turn end, not here). */
function waitAgentActivity(output: unknown, ts: number | undefined, runtime: CodexRuntimeTracker): AgentMessage[] {
  const o = parseArgs(output);
  const status = o && typeof o === 'object' ? (o as any).status : undefined;
  if (!status || typeof status !== 'object') return [];
  const out: AgentMessage[] = [];
  for (const [agentId, st] of Object.entries(status as Record<string, any>)) {
    const verdict = subagentVerdict(st);
    if (verdict) out.push(...runtime.resolveSubagent(agentId, verdict, subagentReport(st), ts));
  }
  return out;
}

/** The child's returned text from its wait_agent status entry (the report it was spawned to produce). */
function subagentReport(st: any): string | undefined {
  if (!st || typeof st !== 'object') return undefined;
  for (const k of ['completed', 'failed', 'error', 'result', 'output', 'message']) {
    const v = st[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/** Classify one child's wait_agent status entry: a `completed` payload → done; an explicit failure → error;
 *  anything still in flight → undefined (leave the running bar untouched until a later wait resolves it). */
function subagentVerdict(st: any): 'done' | 'error' | undefined {
  if (!st || typeof st !== 'object') return undefined;
  if (st.completed != null) return 'done';
  if (st.failed != null || st.error != null) return 'error';
  const s = typeof st.status === 'string' ? st.status.toLowerCase() : '';
  if (s === 'completed' || s === 'complete' || s === 'done') return 'done';
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'timeout') return 'error';
  return undefined;
}

function taskListStateFromCodexUpdatePlan(p: any): AgentMessage | undefined {
  const args = parseArgs(p?.arguments);
  const plan = Array.isArray((args as any)?.plan) ? (args as any).plan : undefined;
  if (!plan?.length) return undefined;
  const items: Extract<AgentMessage, { type: 'task-list-state' }>['items'] = [];
  for (const [index, item] of plan.entries()) {
    const title = String(item?.step ?? item?.title ?? item?.content ?? '').trim();
    if (!title) continue;
    items.push({
      id: item?.id != null ? String(item.id) : String(index),
      title,
      status: normalizeCodexPlanStatus(item?.status),
    });
  }
  if (!items.length) return undefined;
  const terminal = items.every((item) => item.status === 'done' || item.status === 'cancelled');
  const planKey = 'codex:plan';
  return {
    type: 'task-list-state',
    key: planKey,
    title: 'Plan',
    status: terminal ? 'done' : 'running',
    source: 'tool-call',
    sourceTool: 'update_plan',
    semantic: codexPlanSemantic(planKey, items, terminal),
    items,
  };
}

function taskListStateFromCodexNativePlan(params: any): AgentMessage | undefined {
  const plan = Array.isArray(params?.plan) ? params.plan : undefined;
  if (!plan?.length) return undefined;
  const items: Extract<AgentMessage, { type: 'task-list-state' }>['items'] = [];
  for (const [index, item] of plan.entries()) {
    const title = String(item?.step ?? item?.title ?? item?.content ?? '').trim();
    if (!title) continue;
    items.push({
      id: item?.id != null ? String(item.id) : String(index),
      title,
      status: normalizeCodexPlanStatus(item?.status),
    });
  }
  if (!items.length) return undefined;
  const terminal = items.every((item) => item.status === 'done' || item.status === 'cancelled');
  const turnId = params?.turnId ? String(params.turnId) : undefined;
  const planKey = turnId ? `codex:plan:${turnId}` : 'codex:plan';
  return {
    type: 'task-list-state',
    key: planKey,
    title: params?.explanation ? compactText(params.explanation) || 'Plan' : 'Plan',
    status: terminal ? 'done' : 'running',
    source: 'native',
    sourceTool: 'turn/plan/updated',
    semantic: codexPlanSemantic(planKey, items, terminal),
    items,
  };
}

function codexPlanSemantic(
  planKey: string,
  items: Extract<AgentMessage, { type: 'task-list-state' }>['items'],
  terminal: boolean,
): PlanSemantic {
  const revision = createHash('sha256')
    .update(JSON.stringify(items.map(({ id, title, status }) => ({ id, title, status }))))
    .digest('base64url')
    .slice(0, 32);
  return {
    kind: 'plan',
    planKey,
    revision,
    state: terminal ? 'completed' : 'active',
    // Codex exposes plan state but no native approve/edit/exit RPC for these notifications. Do not
    // turn a display plan into fabricated controls; a future adapter hook may advertise them.
    actions: { approve: false, edit: false, exit: false },
  };
}

function normalizeCodexPlanStatus(status: unknown): 'open' | 'in-progress' | 'done' | 'cancelled' {
  const s = String(status ?? '').toLowerCase().replace(/[_\s-]+/g, '-');
  if (s === 'completed' || s === 'complete' || s === 'done') return 'done';
  if (s === 'in-progress' || s === 'inprogress' || s === 'running' || s === 'active') return 'in-progress';
  if (s === 'cancelled' || s === 'canceled' || s === 'skipped') return 'cancelled';
  return 'open';
}

/**
 * Two-pass map of a full rollout: build the call_id → detail map, then emit double-free messages.
 * `lines` is position-preserving — a blank/malformed line is a `null` slot that STILL consumes its
 * index, so keys here match the live tail (which advances its line counter for every newline segment,
 * parseable or not). That alignment is what makes the history vs live-tail dedupe correct.
 */
export function mapRollout(lines: any[], published?: CodexPublishedIdentities): AgentMessage[] {
  const enrich = new Map<string, CodexEnrich>();
  for (const ln of lines) if (ln) accumulateEnrich(ln, enrich);
  const runtime = new CodexRuntimeTracker();
  const out: AgentMessage[] = [];
  // A whole-file map always knows the next line, so assistant text here resolves to its native
  // identity whenever the rollout recorded one.
  for (let i = 0; i < lines.length; i++) if (lines[i]) out.push(...mapLine(lines[i], i, enrich, runtime, nextRecord(lines, i + 1), published));
  return out;
}

// ── resume live mapping helpers ─────────────────────────────────────────────

function codexRunStatusFromNative(status: unknown): Exclude<RunStatus, 'running'> {
  const s = String(status ?? '').toLowerCase();
  if (s === 'failed' || s === 'error') return 'error';
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled' || s === 'aborted') return 'cancelled';
  return 'done';
}

function finiteMs(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

/** Canonical run key for one GENERATION of a turn id (R0c.4 round 4).
 *
 *  Generation one keeps the base key every consumer already published against. Later generations
 *  carry an explicit qualifier, because canonical identity downstream is exactly `type` + `key`:
 *  the Flutter reducer merges equal pairs (the second footer would REPLACE the first) and Attention
 *  derives its observation/dedupe identity from this key, so one shared key collapses two real
 *  turns into one everywhere it matters. Both the live connection and the rollout replay derive the
 *  generation from the same evidence — a start after the id's own terminal — so the two paths mint
 *  identical keys. */
function codexRunKey(turnId: string, generation: number | undefined): string {
  return generation !== undefined && generation > 1
    ? `codex:run:${turnId}@g${generation}`
    : `codex:run:${turnId}`;
}

function codexNativeRunSummary(params: any, status: RunStatus): RunSummaryMessage | null {
  const turn = params?.turn ?? {};
  const turnId = String(turn.id ?? params?.turnId ?? params?.turn_id ?? '');
  if (!turnId) return null;
  const startedAt = timestampToMs(turn.startedAt ?? turn.started_at ?? turn.createdAt ?? turn.created_at ?? params?.startedAt ?? params?.started_at);
  const completedAt = timestampToMs(turn.completedAt ?? turn.completed_at ?? turn.finishedAt ?? turn.finished_at ?? turn.updatedAt ?? turn.updated_at ?? params?.completedAt ?? params?.completed_at);
  const reportedTotal = finiteMs(turn.totalRuntimeMs, turn.runtimeMs, turn.durationMs, turn.elapsedMs, params?.totalRuntimeMs, params?.runtimeMs, params?.durationMs, params?.elapsedMs);
  const totalRuntimeMs = reportedTotal ?? (
    typeof startedAt === 'number' && typeof completedAt === 'number'
      ? Math.max(0, completedAt - startedAt)
      : undefined
  );
  // App-server turn notifications are allowed to carry only the native turn
  // id and status. The exact id is sufficient to pair running and terminal
  // evidence; timing fields enrich the row but must not gate it. Gating here
  // dropped the observation AttentionPolicy needs and made ordinary native
  // completions disappear from the durable attention ledger.
  return {
    type: 'run-summary',
    key: `codex:run:${turnId}`,
    turnId,
    status,
    startedAt,
    completedAt,
    totalRuntimeMs,
    source: 'codex-app-server',
  };
}

/** The one identity a Codex text item carries on every surface that delivers it.
 *
 *  The app-server streams and completes an item under exactly this string. The rollout persists the
 *  SAME item as an `event_msg/agent_message` immediately followed by a `response_item/message` —
 *  and that response item is the only half of the pair carrying the native id. Rebuilding this
 *  string from the rollout is what keeps one logical answer ONE message when saved history and a
 *  still-live snapshot overlap at the attach boundary (CR4). */
function codexItemTextKey(turnId: string, itemId: string, kind: 't' | 'r'): string {
  return `codex:${turnId}:${itemId}:${kind}`;
}

/**
 * The one identity a Codex USER message carries on every surface (CR4b).
 *
 * Unlike an assistant item, a user prompt has no native id anywhere. Measured on a real 21k-line
 * rollout: `event_msg/user_message` carries only `message`/`images`/`text_elements` — no `turn_id`,
 * no `id` — and the `response_item/message` with `role: 'user'` that precedes it carries no `id`
 * either. The app-server side has the opposite problem: its `item/started` echo has an id, but it is
 * one this broker invented (`clientId`) or one the rollout never records.
 *
 * What BOTH surfaces do know is the enclosing turn and the order of user messages inside it:
 * the rollout opens a turn with `task_started`/`turn_context` (both carry `turn_id`) before the
 * prompt line, and the app-server delivers the same `turnId` on `item/started`. `(turnId, ordinal)`
 * is therefore the only identity that live, tail, history, reconnect, paging and restart can all
 * rebuild — and it is structural, never textual, so two byte-identical prompts stay two messages.
 *
 * The ordinal distinguishes a mid-turn steer from the prompt that opened the turn.
 */
function codexUserMessageKey(turnId: string, ordinal: number): string {
  return `codex:${turnId}:u${ordinal}`;
}

function codexTextKey(params: any, kind: 't' | 'r'): string {
  return codexItemTextKey(String(params?.turnId ?? ''), String(params?.itemId ?? 'unknown'), kind);
}

/** What Codex wraps a message in when one thread sends it to another (`send_message_to_thread`), or
 *  creates another with it (`create_thread`). `&`, `<` and `>` are escaped inside. */
const CODEX_DELEGATION =
  /^\s*<codex_delegation>\s*<source_thread_id>([^<]*)<\/source_thread_id>\s*<input>([^<]*)<\/input>\s*<\/codex_delegation>\s*$/;

/**
 * The message another thread sent to this one, from the item Codex delivers it as: a tool output
 * that answers no call. `item` is the app-server's or the rollout's form. It opened its turn unless
 * Codex marks it as a steer, delivered into a turn that was already running.
 */
function codexThreadDelivery(item: any, turnId: string): AgentMessage | undefined {
  if (item?.type !== 'functionCallOutput' && item?.type !== 'FunctionCallOutput') return undefined;
  const [, source, input] = (typeof item.output === 'string' && CODEX_DELEGATION.exec(item.output)) || [];
  const text = input?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  if (!text?.trim()) return undefined;
  const from = codexThreadName(source);
  const steer = item.isSteer === true || item.is_steer === true;
  const payload: PeerMessagePayload = {
    senderKind: 'session',
    ...boundContextBody(text, PEER_MESSAGE_BODY_MAX_UNITS),
    ...(from ? { from } : {}),
    ...(item.id ? { key: String(item.id) } : {}),
    ...(turnId && !steer ? { turnId } : {}),
  };
  return { type: 'event', name: PEER_MESSAGE_EVENT, payload };
}

/**
 * The row for a user message: the user's own, or another thread's when `codex queue` delivered it.
 *
 * Codex hands over a queued message as an ordinary user message that names no sender. The sender's
 * log does (see {@link codexQueuedSender}). Without that proof the row stays the user's: they can run
 * `codex queue` themselves. The key and the turn's bookkeeping are the same either way.
 */
function codexUserRow(row: UserMessageRow, sender: string | undefined): AgentMessage {
  if (!sender) return row;
  const from = codexThreadName(sender);
  const payload: PeerMessagePayload = {
    senderKind: 'session',
    ...boundContextBody(row.text, PEER_MESSAGE_BODY_MAX_UNITS),
    ...(from ? { from } : {}),
    ...(row.key ? { key: row.key } : {}),
    ...(row.turnId && row.key === codexUserMessageKey(row.turnId, 0) ? { turnId: row.turnId } : {}),
  };
  return { type: 'event', name: PEER_MESSAGE_EVENT, payload };
}

type UserMessageRow = Extract<AgentMessage, { type: 'user-message' }>;

/** A queued message can reach its thread a moment before the sender's log names the sender. For one
 *  that just went out as the user's, look again, and have the clients reload once there is a sender. */
function recheckQueuedMessage(
  sent: AgentMessage[],
  clientId: unknown,
  receiver: unknown,
  emit: (message: AgentMessage) => void,
  delays = [1000, 5000],
): void {
  const queuedAt = uuidV7Ms(clientId);
  const [delay, ...later] = delays;
  if (queuedAt === undefined || delay === undefined || Date.now() - queuedAt > 10_000) return;
  if (!sent.some((message) => message.type === 'user-message')) return;
  setTimeout(() => {
    if (codexQueuedSender(clientId, receiver)) emit({ type: 'history-reset' });
    else recheckQueuedMessage(sent, clientId, receiver, emit, later);
  }, delay).unref?.();
}

/** Name the thread a message goes to, where the row would otherwise show the tool's own name. */
function codexMcpToolTitle(item: any): { title?: string } {
  if (item.server !== 'codex_tui' || item.tool !== 'send_message_to_thread') return {};
  return { title: `Message to ${codexThreadName(item.arguments?.threadId) ?? 'another session'}` };
}

const CODEX_COMMAND_TITLE_MAX = 160;

/**
 * What a command did, when Codex recognized every part of it as a read, a search or a listing.
 *
 * Codex writes no description for a command, but it parses each one into actions. A command with a
 * part it did not recognize did something else as well, so it keeps its command line. `path` is
 * the file of a command that only read that one.
 */
function codexCommandLookup(item: any): { title: string; path?: string } | undefined {
  const actions: any[] = Array.isArray(item.commandActions) ? item.commandActions : [];
  const paths = new Set<string>();
  const names = new Set<string>();
  const others = new Set<string>();
  const nameOf = (path: unknown) => (typeof path === 'string' && path ? basename(path) || path : '');
  for (const action of actions) {
    const folder = nameOf(action?.path);
    switch (action?.type) {
      case 'read': {
        const name = nameOf(action.path) || String(action.name ?? '');
        if (!name) return undefined;
        names.add(name);
        if (action.path) paths.add(String(action.path));
        break;
      }
      case 'search':
        others.add(`${action.query ? `search for "${String(action.query)}"` : 'search files'}${folder ? ` in ${folder}` : ''}`);
        break;
      case 'listFiles':
        others.add(`list files${folder ? ` in ${folder}` : ''}`);
        break;
      default:
        return undefined;
    }
  }
  const read = names.size > 3 ? `read ${names.size} files` : names.size ? `read ${[...names].join(', ')}` : '';
  const words = [read, ...others].filter(Boolean).join(', ').replace(/\s+/g, ' ');
  if (!words) return undefined;
  return {
    title: clipEnrichChars(words[0]!.toUpperCase() + words.slice(1), CODEX_COMMAND_TITLE_MAX),
    ...(paths.size === 1 && names.size === 1 && !others.size ? { path: [...paths][0]! } : {}),
  };
}

/**
 * The arguments of a message to one of the thread's own agents. Codex saves the text between its agents encrypted (a Fernet token),
 * which says nothing to a reader; the row says that instead.
 */
function codexAgentMessageArgs(toolName: string | undefined, args: any): any {
  if (toolName !== 'send_message' && toolName !== 'followup_task') return args;
  if (typeof args?.message !== 'string' || !/^gAAAA[\w-]{40,}={0,2}$/.test(args.message)) return args;
  return { ...args, message: 'Encrypted by Codex' };
}

/** Name the thread's own agent a message or task goes to, given by its name or path. */
function codexAgentMessageTitle(toolName: string | undefined, args: any): string | undefined {
  if (toolName !== 'send_message' && toolName !== 'followup_task') return undefined;
  const target = typeof args?.target === 'string' ? args.target.trim() : '';
  if (!target) return undefined;
  const name = target === '/root' ? 'the main agent' : target.slice(target.lastIndexOf('/') + 1) || target;
  return `Message to ${clipEnrichChars(name, CODEX_COMMAND_TITLE_MAX)}`;
}

function codexToolCallFromItem(item: any, turnId: string): AgentMessage | null {
  switch (item.type) {
    case 'commandExecution': {
      const semantic = codexItemCommandSemantic(item, false);
      const lookup = codexCommandLookup(item);
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: 'exec_command',
        toolClass: lookup ? 'lookup' : 'execute',
        title: lookup?.title ?? (item.command ? String(item.command) : 'Run command'),
        args: { cmd: item.command, cwd: item.cwd },
        ...(semantic ? { semantic } : {}),
      };
    }
    case 'fileChange':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: 'apply_patch',
        toolClass: 'edit',
        title: fileChangeTitle(item) ?? 'Apply patch',
        args: item.changes,
      };
    case 'mcpToolCall':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: [item.server, item.tool].filter(Boolean).join('.') || 'mcp_tool',
        toolClass: codexToolDisplayClass([item.server, item.tool].filter(Boolean).join('.') || 'mcp_tool'),
        ...codexMcpToolTitle(item),
        args: item.arguments,
      };
    case 'dynamicToolCall':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: [item.namespace, item.tool].filter(Boolean).join('.') || 'tool',
        toolClass: codexToolDisplayClass([item.namespace, item.tool].filter(Boolean).join('.') || 'tool'),
        args: item.arguments,
      };
    case 'webSearch':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: 'web_search',
        toolClass: 'lookup',
        args: { query: item.query },
        semantic: boundToolSemantic(webSemantic({ query: item.query }))!,
      };
    case 'imageView':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: 'view_image',
        toolClass: 'lookup',
        args: { path: item.path },
      };
    case 'imageGeneration':
      return {
        type: 'tool-call',
        callId: String(item.id ?? ''),
        toolName: 'image_generation',
        toolClass: 'other',
        args: { revisedPrompt: item.revisedPrompt },
      };
    default:
      void turnId;
      return null;
  }
}

function codexToolResultFromItem(item: any): AgentMessage | null {
  switch (item.type) {
    case 'commandExecution': {
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined;
      const semantic = codexItemCommandSemantic(item, true);
      const lookup = codexCommandLookup(item);
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: 'exec_command',
        toolClass: lookup ? 'lookup' : 'execute',
        ...(semantic ? { semantic } : {}),
        title: lookup?.title ?? (item.command ? String(item.command) : 'Run command'),
        ...(lookup?.path ? { path: lookup.path } : {}),
        isError: item.status === 'failed' || item.status === 'declined' || (exitCode != null && exitCode !== 0),
        result: item.aggregatedOutput ?? '',
        exitCode,
        durationMs: nativeDurationMs(item),
      };
    }
    case 'fileChange': {
      const diff = (item.changes ?? []).map((c: any) => c?.diff).filter((d: any) => typeof d === 'string' && d).join('\n');
      // Per-file change set: split each carried diff, backfilling a path/operation from the change
      // entry when its diff lacks headers. Event-time only — never reconstructed from Git.
      const fileChanges: FileChange[] = [];
      for (const c of item.changes ?? []) {
        if (!c || typeof c.diff !== 'string' || !c.diff) continue;
        const parts = splitUnifiedDiffFiles(c.diff);
        const cp = c.path ? String(c.path) : undefined;
        const op: FileOperation | undefined = c.kind === 'add' || c.type === 'add' ? 'create' : c.kind === 'delete' || c.type === 'delete' ? 'delete' : undefined;
        if (parts.length) {
          for (const part of parts) fileChanges.push({ ...part, path: part.path || cp || '', operation: part.operation === 'edit' && op ? op : part.operation });
        } else if (cp) {
          fileChanges.push({ path: cp, operation: op ?? 'edit', diff: c.diff, ...summarizeDiff(c.diff) });
        }
      }
      const path = fileChanges[0]?.path ?? (item.changes?.[0]?.path ? String(item.changes[0].path) : undefined);
      const stats: { additions?: number; deletions?: number } = diff ? summarizeDiff(diff) : {};
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: 'apply_patch',
        toolClass: 'edit',
        title: (fileChanges.length ? titleForChanges(fileChanges) : undefined) ?? fileChangeTitle(item),
        isError: item.status === 'failed' || item.status === 'declined',
        result: item.status ?? 'completed',
        path,
        diff: diff || undefined,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        additions: stats.additions,
        deletions: stats.deletions,
        exitCode: item.status === 'failed' || item.status === 'declined' ? 1 : undefined,
        durationMs: codexItemDurationMs(item),
      };
    }
    case 'mcpToolCall':
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: [item.server, item.tool].filter(Boolean).join('.') || 'mcp_tool',
        toolClass: codexToolDisplayClass([item.server, item.tool].filter(Boolean).join('.') || 'mcp_tool'),
        ...codexMcpToolTitle(item),
        isError: item.status === 'failed' || !!item.error,
        result: item.error ?? item.result ?? '',
        durationMs: nativeDurationMs(item),
      };
    case 'dynamicToolCall':
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: [item.namespace, item.tool].filter(Boolean).join('.') || 'tool',
        toolClass: codexToolDisplayClass([item.namespace, item.tool].filter(Boolean).join('.') || 'tool'),
        isError: item.success === false || item.status === 'failed',
        result: item.contentItems ?? '',
        durationMs: nativeDurationMs(item),
      };
    case 'webSearch':
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: 'web_search',
        toolClass: 'lookup',
        semantic: boundToolSemantic(webSemantic({
          query: item.query,
          results: Array.isArray(item.results) ? item.results : undefined,
        }))!,
        result: item.action ?? item.query ?? '',
        durationMs: codexItemDurationMs(item),
      };
    case 'imageView':
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: 'view_image',
        toolClass: 'lookup',
        path: item.path ? String(item.path) : undefined,
        result: item.path ?? '',
        // Not its lifecycle span: a view the model asked for is saved as a call and its output,
        // which carry no time, so a history row could never match a live one that had it.
        durationMs: nativeDurationMs(item),
      };
    case 'imageGeneration':
      return {
        type: 'tool-result',
        callId: String(item.id ?? ''),
        toolName: 'image_generation',
        toolClass: 'other',
        path: item.savedPath ? String(item.savedPath) : undefined,
        result: item.result ?? item.status ?? '',
        isError: /fail|error/i.test(String(item.status ?? '')),
        durationMs: codexItemDurationMs(item),
      };
    default:
      return null;
  }
}

function fileChangeTitle(item: any): string | undefined {
  const path = item?.changes?.[0]?.path;
  return path ? `Edited ${basename(String(path))}` : undefined;
}

/**
 * The item the app-server streams for one rollout `item_completed` tool record, in the two states
 * the live connection maps: as `item/started` delivers it (its tool-call row) and as
 * `item/completed` delivers it (its tool-result row).
 *
 * The rollout keeps Codex's internal form of the item, and the app-server converts that same item
 * to its wire form before streaming it. Each rule below was read off the real app-server (0.157.1)
 * streaming items whose rollout records were then compared field by field:
 * - the argv becomes one shell-quoted string (see {@link codexShellJoin});
 * - `file://` locations become paths;
 * - snake_case enum values become camelCase;
 * - a `read` action's path is resolved against the command's working directory;
 * - durations truncate to whole milliseconds, and an empty command output becomes none;
 * - file changes are sorted by path, and a move's destination is appended to its diff;
 * - an MCP result drops `isError`.
 * Mapping the rows from this item with the live mappers is what makes a saved row the same row the
 * client already holds. A web search item keeps the protocol's pass-through shape; a nested web
 * search needs a hosted provider, so it was not streamed during that comparison. Returns undefined
 * for items the live connection renders nothing for.
 *
 * Since 0.171 the streamed item also carries its lifecycle times, `startedAtMs` and, once complete,
 * `completedAtMs`; the record keeps the same pair beside the item as `started_at_ms` and
 * `completed_at_ms`. Passing the record restores them, so a duration read from them agrees.
 */
export function codexRolloutToolItem(
  item: any,
  record?: { started_at_ms?: unknown; completed_at_ms?: unknown },
): { started: any; completed: any } | undefined {
  const converted = codexRolloutWireItem(item);
  const started = record?.started_at_ms;
  const completed = record?.completed_at_ms;
  if (!converted || typeof started !== 'number') return converted;
  return {
    started: { ...converted.started, startedAtMs: started, completedAtMs: null },
    completed: { ...converted.completed, startedAtMs: started, completedAtMs: typeof completed === 'number' ? completed : null },
  };
}

/** {@link codexRolloutToolItem} without the lifecycle times. */
function codexRolloutWireItem(item: any): { started: any; completed: any } | undefined {
  const id = String(item?.id ?? '');
  switch (item?.type) {
    case 'CommandExecution': {
      const cwd = codexRolloutPath(item.cwd);
      const completed = {
        type: 'commandExecution',
        id,
        pluginId: item.plugin_id ?? null,
        scriptPath: item.script_path == null ? null : codexRolloutPath(item.script_path),
        command: Array.isArray(item.command)
          ? codexShellJoin(item.command.map((word: unknown) => String(word)))
          : String(item.command ?? ''),
        cwd,
        processId: item.process_id == null ? null : String(item.process_id),
        source: codexCamelCase(item.source),
        status: codexCamelCase(item.status),
        commandActions: (Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [])
          .map((action: any) => codexCommandAction(action, cwd)),
        // An empty output is streamed as no output at all.
        aggregatedOutput: typeof item.aggregated_output === 'string' && item.aggregated_output
          ? item.aggregated_output
          : null,
        exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
        durationMs: codexRolloutDurationMs(item.duration),
      };
      return {
        started: { ...completed, status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null },
        completed,
      };
    }
    case 'FileChange': {
      const source = item.changes && typeof item.changes === 'object' ? item.changes : {};
      const changes = Object.entries(source)
        .map(([path, change]: [string, any]) => {
          const livePath = codexRolloutPath(path);
          if (change?.type !== 'update') {
            return { path: livePath, kind: { type: String(change?.type ?? '') }, diff: String(change?.content ?? '') };
          }
          const movePath = change.move_path == null ? null : codexRolloutPath(change.move_path);
          return {
            path: livePath,
            kind: { type: 'update', move_path: movePath },
            diff: `${String(change.unified_diff ?? '')}${movePath ? `\n\nMoved to: ${movePath}` : ''}`,
          };
        })
        // Byte order of the UTF-8 path, which is the order the app-server streams them in.
        .sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
      const completed = { type: 'fileChange', id, changes, status: codexCamelCase(item.status) };
      return { started: { ...completed, status: 'inProgress' }, completed };
    }
    case 'ImageView': {
      const completed = { type: 'imageView', id, path: codexRolloutPath(item.path) };
      return { started: completed, completed };
    }
    case 'McpToolCall': {
      const result = item.result && typeof item.result === 'object'
        ? {
            content: Array.isArray(item.result.content) ? item.result.content : [],
            structuredContent: item.result.structuredContent ?? null,
            _meta: item.result._meta ?? null,
          }
        : null;
      const completed = {
        type: 'mcpToolCall',
        id,
        server: String(item.server ?? ''),
        tool: String(item.tool ?? ''),
        status: codexCamelCase(item.status),
        arguments: item.arguments ?? null,
        appContext: typeof item.connectorId === 'string'
          ? {
              connectorId: item.connectorId,
              linkId: item.linkId ?? null,
              resourceUri: item.resourceUri ?? null,
              appName: item.appName ?? null,
              actionName: item.actionName ?? null,
            }
          : null,
        mcpAppUi: null,
        pluginId: item.plugin_id ?? null,
        readOnlyHint: typeof item.readOnlyHint === 'boolean' ? item.readOnlyHint : null,
        result,
        error: item.error ?? null,
        durationMs: codexRolloutDurationMs(item.duration),
      };
      return {
        started: { ...completed, status: 'inProgress', result: null, error: null, durationMs: null },
        completed,
      };
    }
    case 'Extension': {
      // `web.search` is streamed as a web search item; `clock.sleep` as a sleep item, which the
      // live connection renders nothing for.
      if (item.kind !== 'web.search') return undefined;
      const completed = {
        type: 'webSearch',
        id,
        query: String(item.query ?? ''),
        action: item.action ?? null,
        results: Array.isArray(item.results) ? item.results : null,
      };
      return { started: { ...completed, action: null, results: null }, completed };
    }
    default:
      return undefined;
  }
}

/** One rollout `parsed_cmd` entry as the wire's command action. Only a read's path is resolved. */
function codexCommandAction(action: any, cwd: string): Record<string, unknown> {
  const command = String(action?.cmd ?? '');
  switch (action?.type) {
    case 'read': {
      const path = action.path == null ? '' : String(action.path);
      return { type: 'read', command, name: String(action.name ?? ''), path: cwd && path ? resolve(cwd, path) : path };
    }
    case 'list_files':
      return { type: 'listFiles', command, path: action.path ?? null };
    case 'search':
      return { type: 'search', command, query: action.query ?? null, path: action.path ?? null };
    default:
      return { type: 'unknown', command };
  }
}

/** A rollout location: `file://` URLs become the platform path, anything else is kept. */
function codexRolloutPath(value: unknown): string {
  const text = String(value ?? '');
  if (!text.startsWith('file:')) return text;
  try {
    return fileURLToPath(text);
  } catch {
    return text;
  }
}

/** A rollout `{secs, nanos}` duration in whole milliseconds, truncated as the wire does. */
function codexRolloutDurationMs(duration: any): number | null {
  if (!duration || typeof duration !== 'object') return null;
  const secs = Number(duration.secs ?? 0);
  const nanos = Number(duration.nanos ?? 0);
  if (!Number.isFinite(secs) || !Number.isFinite(nanos) || secs < 0 || nanos < 0) return null;
  return secs * 1000 + Math.floor(nanos / 1_000_000);
}

/** `unified_exec_startup` → `unifiedExecStartup`. */
function codexCamelCase(value: unknown): string {
  return String(value ?? '').replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

const SHELL_UNQUOTED = 1;
const SHELL_SINGLE = 2;
const SHELL_DOUBLE = 4;

/**
 * Join an argv into the one command string the app-server streams: each word quoted by the rules
 * of the `shlex` crate Codex uses, joined by spaces. A word is split into chunks that are each left
 * bare, single-quoted or double-quoted, whichever the chunk's characters allow. A word containing
 * NUL cannot be quoted, and is joined unquoted.
 */
function codexShellJoin(words: readonly string[]): string {
  if (words.some((word) => word.includes('\0'))) return words.join(' ');
  return words.map(codexShellQuote).join(' ');
}

function codexShellQuote(word: string): string {
  if (word === '') return "''";
  let out = '';
  let rest = word;
  while (rest.length > 0) {
    const [prefix, strategy] = codexShellQuotingStrategy(rest);
    // Every chunk carries at least one character, so the loop always ends.
    const length = Math.max(1, prefix);
    const chunk = rest.slice(0, length);
    rest = rest.slice(length);
    if (strategy === SHELL_UNQUOTED) out += chunk;
    else if (strategy === SHELL_SINGLE) out += `'${chunk}'`;
    else out += `"${chunk.replace(/["\\]/g, '\\$&')}"`;
  }
  return out;
}

/** The longest prefix one quoting style can carry, and the best style for it. */
function codexShellQuotingStrategy(text: string): [number, number] {
  let allowed = SHELL_UNQUOTED | SHELL_SINGLE | SHELL_DOUBLE;
  let index = 0;
  // `^` may only follow an opening single quote (a Bash history-expansion workaround).
  if (text.charCodeAt(0) === 0x5e) {
    allowed = SHELL_SINGLE;
    index = 1;
  }
  for (; index < text.length; index += 1) {
    const c = text.charCodeAt(index);
    let next = allowed;
    if (c >= 0x80) {
      next &= ~SHELL_UNQUOTED;
    } else {
      if (!codexShellBareOk(c)) next &= ~SHELL_UNQUOTED;
      // ' ^ \ cannot sit inside single quotes; ` $ ! ^ cannot sit inside double quotes.
      if (c === 0x27 || c === 0x5e || c === 0x5c) next &= ~SHELL_SINGLE;
      if (c === 0x60 || c === 0x24 || c === 0x21 || c === 0x5e) next &= ~SHELL_DOUBLE;
    }
    if (next === 0) break;
    allowed = next;
  }
  const strategy = allowed & SHELL_UNQUOTED
    ? SHELL_UNQUOTED
    : allowed & SHELL_SINGLE
      ? SHELL_SINGLE
      : SHELL_DOUBLE;
  return [index, strategy];
}

/** ASCII characters a shell word may carry bare: letters, digits and `+ - . / : @ ] _`. */
function codexShellBareOk(c: number): boolean {
  return (c >= 0x30 && c <= 0x39)
    || (c >= 0x41 && c <= 0x5a)
    || (c >= 0x61 && c <= 0x7a)
    || c === 0x2b || c === 0x2d || c === 0x2e || c === 0x2f
    || c === 0x3a || c === 0x40 || c === 0x5d || c === 0x5f;
}

function userInputText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c: any) => {
      if (c?.type === 'text') return c.text ?? '';
      // `localImage` on the app-server wire, `local_image` in the 0.147 rollout's completed item.
      if (c?.type === 'image' || c?.type === 'localImage' || c?.type === 'local_image') return '[image]';
      if (c?.type === 'mention') return c.path ? `@${c.path}` : c.name ? `@${c.name}` : '';
      if (c?.type === 'skill') return c.name ? `/${c.name}` : '';
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function imageInputCount(content: unknown): number | undefined {
  if (!Array.isArray(content)) return undefined;
  const n = content.filter((c: any) => c?.type === 'image' || c?.type === 'localImage' || c?.type === 'local_image').length;
  return n || undefined;
}

export const CODEX_MAX_MODEL_OPTIONS = 256;
/** A stale-snapshot refresh is ~1.3 s at the median (spawn ~0.1 s, Codex's own fetch ~1.1 s); past
 *  this the picker serves the snapshot instead of waiting. */
const CODEX_STALE_MODEL_REFRESH_DEADLINE_MS = 5000;
/** After a refresh attempt the snapshot serves for this long, so a host where Codex cannot refresh
 *  (offline, signed out) pays for one attempt, not one per picker open. */
const CODEX_MODEL_REFRESH_RETRY_MS = 5 * 60 * 1000;
export const CODEX_MAX_REASONING_EFFORTS = 16;
const CODEX_MAX_SERVICE_TIERS = 8;

/** The faster speeds a catalog row offers, in Codex's order and words. */
function codexServiceTiers(model: any): Pick<ModelOption, 'serviceTiers' | 'defaultServiceTier'> {
  const rows = model.serviceTiers ?? model.service_tiers;
  const serviceTiers = (Array.isArray(rows) ? rows.slice(0, CODEX_MAX_SERVICE_TIERS) : []).flatMap((tier: any) => {
    const id = firstMetadataString([tier], ['id']);
    // `default` is Codex's word for standard speed, never a catalog tier.
    if (!id || id === 'default') return [];
    const description = firstMetadataString([tier], ['description']);
    return [{ id, label: firstMetadataString([tier], ['name']) ?? id, ...(description ? { description } : {}) }];
  });
  if (!serviceTiers.length) return {};
  const defaultServiceTier = firstMetadataString([model], ['defaultServiceTier', 'default_service_tier']);
  return { serviceTiers, ...(defaultServiceTier ? { defaultServiceTier } : {}) };
}

function codexModelOptions(
  response: any,
  defaultProvider: string,
  profile?: string,
  providerLabel?: string,
): ModelOption[] {
  const rows = Array.isArray(response) ? response : response?.data;
  const models: any[] = Array.isArray(rows)
    ? rows.slice(0, CODEX_MAX_MODEL_OPTIONS)
    : [];
  const unique = new Map<string, ModelOption>();
  for (const model of models) {
    if ((!model?.id && !model?.model && !model?.slug) || model?.hidden === true) {
      continue;
    }
    if (String(model?.visibility ?? '').toLowerCase() === 'hide') continue;
    const modelID = String(model.model ?? model.id ?? model.slug);
    const displayName = String(
      model.displayName ?? model.display_name ?? modelID,
    );
    const supportedEfforts =
      model.supportedReasoningEfforts ?? model.supported_reasoning_levels;
    const option: ModelOption = {
      providerID: String(
        model.providerID ??
          model.providerId ??
          model.provider ??
          model.modelProvider ??
          defaultProvider,
      ),
      ...(providerLabel ? { providerLabel } : {}),
      modelID,
      ...(profile ? { variant: profile } : {}),
      label: profile ? `${displayName} · ${profile}` : displayName,
      description: model.description
        ? String(model.description)
        : undefined,
      reasoningEfforts: (Array.isArray(supportedEfforts)
        ? supportedEfforts.slice(
            0,
            CODEX_MAX_REASONING_EFFORTS,
          )
        : []
      )
        .map((effortValue: any) => {
          const effort =
            effortValue?.reasoningEffort ??
            effortValue?.effort ??
            effortValue;
          return effort
            ? {
                effort: String(effort),
                label: String(
                  effortValue?.displayName ??
                    effortValue?.label ??
                    reasoningEffortLabel(String(effort)),
                ),
                description: effortValue?.description
                  ? String(effortValue.description)
                  : undefined,
              }
            : null;
        })
        .filter(Boolean) as ModelOption['reasoningEfforts'],
      defaultReasoningEffort: (model.defaultReasoningEffort ??
        model.default_reasoning_level)
        ? String(
            model.defaultReasoningEffort ?? model.default_reasoning_level,
          )
        : undefined,
      ...codexServiceTiers(model),
    };
    const key = `${option.providerID}\0${option.modelID}\0${option.variant ?? ''}`;
    if (!unique.has(key)) unique.set(key, option);
  }
  return [...unique.values()];
}

function codexConfiguredModelOptions(
  nativeResponse: any,
  defaultProvider: string,
): ModelOption[] {
  const unique = new Map<string, ModelOption>();
  const add = (option: ModelOption): void => {
    const key = `${option.providerID}\0${option.modelID}\0${option.variant ?? ''}`;
    if (!unique.has(key) && unique.size < CODEX_MAX_MODEL_OPTIONS) {
      unique.set(key, option);
    }
  };
  if (!codexBaseHasCustomModelCatalog()) {
    for (const option of codexModelOptions(
      nativeResponse,
      defaultProvider,
      undefined,
      defaultProvider === 'openai' ? 'Default' : defaultProvider,
    )) add(option);
  }
  for (const source of codexModelCatalogSources()) {
    for (const option of codexModelOptions(
      source.models,
      source.providerID,
      source.profile,
      source.providerLabel,
    )) {
      add(option);
    }
  }
  return [...unique.values()];
}

function reasoningEffortLabel(effort: string): string {
  return effort
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((s) => s[0]!.toUpperCase() + s.slice(1))
    .join(' ');
}

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
]);

function isApprovalMethod(method: string): boolean {
  return APPROVAL_METHODS.has(method);
}

function codexWaitingRequestId(threadId: string, kind: 'approval' | 'question', occurrence: string): string {
  return `codex:waiting:${kind}:${threadId}:${occurrence}`;
}

type CodexPermissionModeSettings = {
  value: string;
  approvalPolicy: unknown;
  approvalsReviewer: 'user' | 'auto_review';
  sandboxPolicy?: unknown;
};

function codexPermissionMode(value: string | undefined, baselineSandboxPolicy?: unknown): CodexPermissionModeSettings {
  switch (value) {
    case 'approve-for-me':
      return { value: 'approve-for-me', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: baselineSandboxPolicy };
    case 'full-access':
      return { value: 'full-access', approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } };
    case 'ask-permission':
    default:
      return { value: CODEX_DEFAULT_PERMISSION_MODE, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: baselineSandboxPolicy };
  }
}

/** Rollout turn_context records sandbox_policy in snake_case; the wire API takes camelCase.
 *  Returns undefined for shapes that should not be blindly restored (e.g. externalSandbox). */
function wireSandboxPolicyFromRollout(value: any): unknown | undefined {
  if (!value || typeof value !== 'object' || !('type' in value)) return undefined;
  const t = String(value.type);
  if (t === 'dangerFullAccess' || t === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (t === 'readOnly' || t === 'read-only') return { type: 'readOnly', networkAccess: !!(value.networkAccess ?? value.network_access) };
  if (t === 'workspaceWrite' || t === 'workspace-write') {
    return {
      type: 'workspaceWrite',
      writableRoots: value.writableRoots ?? value.writable_roots ?? [],
      networkAccess: !!(value.networkAccess ?? value.network_access),
      excludeTmpdirEnvVar: !!(value.excludeTmpdirEnvVar ?? value.exclude_tmpdir_env_var),
      excludeSlashTmp: !!(value.excludeSlashTmp ?? value.exclude_slash_tmp),
    };
  }
  return undefined;
}

function safeCodexSandboxPolicy(value: unknown, cwd?: string): unknown {
  if (value && typeof value === 'object' && 'type' in value && String((value as any).type) !== 'dangerFullAccess') return value;
  return {
    type: 'workspaceWrite',
    writableRoots: cwd ? [cwd] : [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function codexModeFromSettings(approvalPolicy: unknown, approvalsReviewer: unknown, sandboxPolicy: unknown): string {
  const approval = typeof approvalPolicy === 'string' ? approvalPolicy : approvalPolicy && typeof approvalPolicy === 'object' ? 'granular' : '';
  const reviewer = typeof approvalsReviewer === 'string' ? approvalsReviewer : '';
  const sandbox =
    typeof sandboxPolicy === 'string'
      ? sandboxPolicy
      : sandboxPolicy && typeof sandboxPolicy === 'object' && 'type' in sandboxPolicy
        ? String((sandboxPolicy as any).type)
        : '';
  // An unsandboxed thread must never be presented as a safe mode, even if another client left a
  // mixed approval/reviewer tuple behind. Sandbox danger takes precedence over reviewer policy.
  if (sandbox === 'dangerFullAccess' || sandbox === 'danger-full-access') return 'full-access';
  // An untrusted workspace can inherit this legacy policy alongside auto_review. Its command
  // prompts still go to the user; the reviewer alone cannot establish automatic approval.
  if (approval === 'untrusted') return CODEX_DEFAULT_PERMISSION_MODE;
  if (reviewer === 'auto_review' || reviewer === 'guardian_subagent') return 'approve-for-me';
  // Compatibility for rollouts written before Codex exposed approvals_reviewer separately.
  if (approval === 'never') return 'approve-for-me';
  return CODEX_DEFAULT_PERMISSION_MODE;
}

/**
 * The session-scoped decision each approval method answers "don't ask again this session" with.
 * `undefined` = the method carries the scope as a field rather than a decision value
 * (`item/permissions/requestApproval` takes `scope: 'session'`), so it is always available.
 *
 * ONE table drives both the advertisement ({@link codexApprovalOptions}) and the wire answer
 * ({@link approvalResponse}); they cannot drift into a button with no working decision behind it.
 * Measured against Codex's generated schema. A newer server may advertise a narrower decision
 * vocabulary for one request; {@link codexApprovalOptions} honors that request-local capability.
 */
const CODEX_SESSION_DECISIONS: Record<string, string | undefined> = {
  'item/commandExecution/requestApproval': 'acceptForSession',
  'item/fileChange/requestApproval': 'acceptForSession',
  'item/permissions/requestApproval': undefined,
  execCommandApproval: 'approved_for_session',
  applyPatchApproval: 'approved_for_session',
};

/**
 * Options this request can ACTUALLY be answered with.
 *
 * Codex 0.149.1 can advertise a structured execpolicy amendment instead of `acceptForSession`.
 * That is a persistent command-prefix rule, so it has its own canonical `approve-rule` answer. It
 * must never be presented as session scope. When the server supplies `availableDecisions`, the
 * exact structured decision is the authority. Older servers that only supply
 * `proposedExecpolicyAmendment` remain answerable with the same exact proposal.
 */
function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0
      || value.some((part) => typeof part !== 'string')) {
    return undefined;
  }
  return [...value];
}

function codexExecpolicyAmendment(params: any): string[] | undefined {
  const advertised = params?.availableDecisions;
  if (Array.isArray(advertised) && advertised.length > 0) {
    for (const decision of advertised) {
      const amendment = stringArray(
        decision?.acceptWithExecpolicyAmendment?.execpolicy_amendment,
      );
      if (amendment) return amendment;
    }
    return undefined;
  }
  return stringArray(params?.proposedExecpolicyAmendment);
}

function codexApprovalOptions(method: string, params: any): string[] {
  const sessionDecision = CODEX_SESSION_DECISIONS[method];
  const advertised = params?.availableDecisions;
  const sessionScoped =
    sessionDecision === undefined || !Array.isArray(advertised) || advertised.length === 0
      ? true
      : advertised.includes(sessionDecision);
  return [
    'approve',
    ...(sessionScoped ? ['approve-session'] : []),
    ...(method === 'item/commandExecution/requestApproval' && codexExecpolicyAmendment(params)
      ? ['approve-rule']
      : []),
    'reject',
  ];
}

/** A question decision for an id this connection holds no open card for. */
function codexQuestionNotPending(requestId: string): ControlRefusedError {
  return new ControlRefusedError(`Codex question ${requestId} is not pending.`, 'request-not-pending');
}

function approvalMessage(method: string, requestId: string, params: any): AgentMessage {
  const options = codexApprovalOptions(method, params);
  if (method === 'item/commandExecution/requestApproval') {
    const detail = [params?.command, params?.cwd ? `cwd: ${params.cwd}` : '', params?.reason].filter(Boolean).join('\n');
    return { type: 'permission-request', requestId, title: 'Approve command', toolName: 'exec_command', detail, options };
  }
  if (method === 'execCommandApproval') {
    const cmd = Array.isArray(params?.command) ? params.command.join(' ') : params?.command;
    const detail = [cmd, params?.cwd ? `cwd: ${params.cwd}` : '', params?.reason].filter(Boolean).join('\n');
    return { type: 'permission-request', requestId, title: 'Approve command', toolName: 'exec_command', detail, options };
  }
  if (method === 'item/fileChange/requestApproval') {
    const detail = [params?.grantRoot ? `root: ${params.grantRoot}` : '', params?.reason].filter(Boolean).join('\n');
    return { type: 'permission-request', requestId, title: 'Approve file change', toolName: 'apply_patch', detail, options };
  }
  if (method === 'applyPatchApproval') {
    const paths = Object.keys(params?.fileChanges ?? {});
    const detail = [paths.join('\n'), params?.grantRoot ? `root: ${params.grantRoot}` : '', params?.reason].filter(Boolean).join('\n');
    return { type: 'permission-request', requestId, title: 'Approve file change', toolName: 'apply_patch', detail, options };
  }
  const detail = [params?.cwd ? `cwd: ${params.cwd}` : '', params?.reason, safeStringify(params?.permissions)].filter(Boolean).join('\n');
  return { type: 'permission-request', requestId, title: 'Approve permissions', toolName: 'permissions', detail, options };
}

function approvalResponse(method: string, params: any, decision: PermissionDecision): unknown {
  const sessionScoped = decision === 'approve-session' && codexApprovalOptions(method, params).includes('approve-session');
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    if (decision === 'reject') return { decision: 'decline' };
    if (decision === 'approve-rule') {
      const amendment = method === 'item/commandExecution/requestApproval'
        ? codexExecpolicyAmendment(params)
        : undefined;
      if (!amendment) throw new Error('Codex did not offer an execpolicy amendment for this request');
      return {
        decision: {
          acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment },
        },
      };
    }
    return { decision: sessionScoped ? 'acceptForSession' : 'accept' };
  }
  if (decision === 'approve-rule') {
    const amendment = method === 'execCommandApproval'
      ? codexExecpolicyAmendment(params)
      : undefined;
    if (!amendment) throw new Error('Codex did not offer an execpolicy amendment for this request');
    return {
      decision: {
        approved_execpolicy_amendment: {
          proposed_execpolicy_amendment: amendment,
        },
      },
    };
  }
  if (method === 'item/permissions/requestApproval') {
    const req = decision === 'reject' ? {} : {
      network: params?.permissions?.network ?? undefined,
      fileSystem: params?.permissions?.fileSystem ?? undefined,
    };
    return { permissions: req, scope: sessionScoped ? 'session' : 'turn', strictAutoReview: decision === 'reject' };
  }
  return { decision: decision === 'reject' ? 'denied' : sessionScoped ? 'approved_for_session' : 'approved' };
}

function codexQuestionMessage(method: string, requestId: string, params: any): Extract<AgentMessage, { type: 'question-request' }> {
  if (method === 'mcpServer/elicitation/request') {
    return {
      type: 'question-request',
      requestId,
      questions: mcpElicitationQuestions(params),
    };
  }
  return {
    type: 'question-request',
    requestId,
    // Codex 0.154 marks every native request with isBlocking. Only a present-false is meaningful
    // here (a question the agent is NOT waiting on); absent/true keeps the default blocking card.
    // The answer still goes back as THIS request's RPC response — isBlocking:false alone never
    // turns an RPC-backed question into a steered prompt.
    ...(params?.isBlocking === false ? { blocking: false as const } : {}),
    questions: (params?.questions ?? []).map((q: any) => ({
      question: String(q?.question ?? ''),
      header: q?.header ? String(q.header) : undefined,
      options: (q?.options ?? []).map((o: any) => ({
        label: String(o?.label ?? o?.value ?? o),
        description: o?.description ? String(o.description) : undefined,
      })),
      multiple: Boolean(q?.multiple ?? q?.isMultiple),
    })),
  };
}

function mcpElicitationQuestions(params: any): { question: string; header?: string; options: { label: string; description?: string }[]; multiple?: boolean }[] {
  const header = params?.serverName ? `MCP: ${params.serverName}` : 'MCP request';
  if (params?.mode === 'url') {
    return [{
      header,
      question: [params?.message, params?.url].filter(Boolean).join('\n'),
      options: [{ label: 'Accept' }, { label: 'Decline' }],
    }];
  }
  const props = params?.requestedSchema?.properties;
  if (!props || typeof props !== 'object') {
    return [{ header, question: String(params?.message ?? 'Input requested'), options: [] }];
  }
  return Object.entries(props).map(([key, schema]: [string, any]) => ({
    header,
    question: [schema?.title ?? key, schema?.description].filter(Boolean).join('\n'),
    options: mcpOptions(schema),
    multiple: schema?.type === 'array',
  }));
}

function mcpOptions(schema: any): { label: string; description?: string }[] {
  if (Array.isArray(schema?.oneOf)) {
    return schema.oneOf
      .map((o: any) => ({ label: String(o?.const ?? o?.title ?? ''), description: o?.title ? String(o.title) : undefined }))
      .filter((o: { label: string }) => o.label);
  }
  if (Array.isArray(schema?.enum)) return schema.enum.map((v: any) => ({ label: String(v) }));
  if (Array.isArray(schema?.items?.enum)) return schema.items.enum.map((v: any) => ({ label: String(v) }));
  if (schema?.type === 'boolean') return [{ label: 'true' }, { label: 'false' }];
  return [];
}

function mcpElicitationResponse(params: any, answers: string[][]): unknown {
  if (params?.mode === 'url') {
    const answer = String(answers?.[0]?.[0] ?? '').toLowerCase();
    return { action: answer.startsWith('decline') ? 'decline' : 'accept', content: null, _meta: null };
  }
  const props = params?.requestedSchema?.properties;
  if (!props || typeof props !== 'object') return { action: 'accept', content: {}, _meta: null };
  const content: Record<string, unknown> = {};
  let i = 0;
  for (const [key, schema] of Object.entries(props) as [string, any][]) {
    const vals = answers?.[i++] ?? [];
    content[key] = mcpValue(schema, vals);
  }
  return { action: 'accept', content, _meta: null };
}

function mcpValue(schema: any, vals: string[]): unknown {
  if (schema?.type === 'array') return vals;
  const raw = vals[0] ?? schema?.default ?? '';
  if (schema?.type === 'boolean') return /^(true|yes|y|1|accept)$/i.test(String(raw));
  if (schema?.type === 'number' || schema?.type === 'integer') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return raw;
}

function compactText(v: unknown): string {
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').slice(0, 220);
  if (v && typeof v === 'object') {
    const msg = (v as any).message ?? (v as any).description ?? (v as any).error;
    if (msg) return String(msg).replace(/\s+/g, ' ').slice(0, 220);
  }
  return safeStringify(v).replace(/\s+/g, ' ').slice(0, 220);
}

function codexGoalMessage(goal: any): AgentMessage | null {
  if (!goal || typeof goal !== 'object') return null;
  const status = codexGoalStatus(goal.status);
  if (!status) return null;
  const threadId = goal.threadId ? String(goal.threadId) : undefined;
  const title = compactText(goal.objective ?? '');
  return {
    type: 'goal-state',
    key: threadId,
    title: title || undefined,
    status,
    startedAt: timestampToMs(goal.createdAt),
    elapsedMs: typeof goal.timeUsedSeconds === 'number' ? Math.max(0, goal.timeUsedSeconds * 1000) : undefined,
    detail: codexGoalDetail(goal),
  };
}

function codexGoalStatus(status: unknown): Extract<AgentMessage, { type: 'goal-state' }>['status'] | null {
  switch (status) {
    case 'active':
      return 'active';
    case 'complete':
    case 'completed': // rollout event_msg spells it "completed"; live notifications use "complete"
      return 'done';
    case 'blocked':
      return 'blocked';
    case 'paused':
      return 'paused';
    case 'usageLimited':
    case 'budgetLimited':
      return 'blocked';
    default:
      return null;
  }
}

function codexGoalDetail(goal: any): string | undefined {
  const parts: string[] = [];
  if (goal?.status === 'usageLimited') parts.push('Usage limited');
  if (goal?.status === 'budgetLimited') parts.push('Budget limited');
  if (typeof goal?.tokensUsed === 'number' && typeof goal?.tokenBudget === 'number') {
    parts.push(`${goal.tokensUsed}/${goal.tokenBudget} tokens`);
  } else if (typeof goal?.tokensUsed === 'number' && goal.tokensUsed > 0) {
    parts.push(`${goal.tokensUsed} tokens`);
  }
  return parts.join(' · ') || undefined;
}

function timestampToMs(v: unknown): number | undefined {
  if (typeof v === 'string' && v.trim()) {
    const numeric = Number(v);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return v < 1_000_000_000_000 ? v * 1000 : v;
}

// ── small helpers ───────────────────────────────────────────────────────────

function parseArgs(args: unknown): unknown {
  if (typeof args !== 'string') return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function safeStringify(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v ?? '');
  } catch {
    return String(v ?? '');
  }
}

/** Recursively find rollout-*.jsonl files under the date-nested sessions tree. */
function findRollouts(root: string): string[] {
  try {
    return rolloutPaths(root, readdirSync(root, { recursive: true }) as string[]);
  } catch {
    return []; /* unreadable */
  }
}

/** {@link findRollouts} for a timer, which must not hold the event loop on a slow disk. */
async function findRolloutsAsync(root: string): Promise<string[]> {
  try {
    return rolloutPaths(root, await readdir(root, { recursive: true }));
  } catch {
    return [];
  }
}

function rolloutPaths(root: string, entries: string[]): string[] {
  return entries.filter((entry) => ROLLOUT_FILE_NAME.test(basename(entry))).map((entry) => join(root, entry));
}

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT_IDS = new RegExp(`^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${UUID_PATTERN})(?:_(${UUID_PATTERN}))?\\.jsonl$`, 'i');

type CodexRolloutName = { path: string; time: string; threadId: string; rolloutId: string };

/** What a rollout's name says: `rollout-<time>-<threadId>.jsonl`, or, for a file a rewind continued
 *  the thread in, `rollout-<time>-<threadId>_<rolloutId>.jsonl`. */
function codexRolloutName(path: string): CodexRolloutName | undefined {
  const match = ROLLOUT_IDS.exec(basename(path));
  if (!match) return undefined;
  const threadId = match[2]!.toLowerCase();
  return { path, time: match[1]!, threadId, rolloutId: match[3]?.toLowerCase() ?? threadId };
}

/**
 * The files that hold one thread's history.
 *
 * Nearly always one. Rewinding a thread (`thread/revert`, an earlier message edited in the terminal)
 * keeps its id but continues it in a new file, whose `history_base` names the file before it and the
 * byte its kept history ends at. The history is then a prefix of each earlier file followed by the
 * whole of the newest. Sizes, offsets and record numbers run through that joined text, which for a
 * single file is simply its own.
 */
class CodexThreadRollout {
  constructor(
    /** The file that names the session. A rewind does not change it. */
    readonly idPath: string,
    /** The file Codex writes. */
    readonly path: string = idPath,
    /** The kept prefix of every file before {@link path}, oldest first. */
    readonly earlier: readonly { path: string; end: number }[] = [],
    readonly rewound = false,
  ) {}

  /** Where {@link path} begins in the joined text. */
  get start(): number {
    return this.earlier.reduce((sum, part) => sum + part.end, 0);
  }

  /** The written file's stat, with the size of the joined text. */
  stat(): CodexRolloutStat | undefined {
    const st = statSafe(this.path);
    return st && joinedRolloutStat(st, this.start);
  }
}

type CodexRolloutStat = { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number };

function joinedRolloutStat(st: CodexRolloutStat, start: number): CodexRolloutStat {
  return { dev: st.dev, ino: st.ino, size: start + st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

/** An open {@link CodexThreadRollout}, read as one file. */
class CodexRolloutSource {
  private readonly parts: { fd: number; start: number; length: number }[] = [];

  static open(rollout: CodexThreadRollout): CodexRolloutSource {
    const source = new CodexRolloutSource();
    try {
      let start = 0;
      for (const { path, end } of rollout.earlier) {
        source.parts.push({ fd: openRegularFileSync(path), start, length: end });
        start += end;
      }
      source.parts.push({ fd: openRegularFileSync(rollout.path), start, length: Infinity });
      return source;
    } catch (error) {
      source.close();
      throw error;
    }
  }

  stat(): CodexRolloutStat {
    const written = this.parts.at(-1)!;
    return joinedRolloutStat(fstatSync(written.fd), written.start);
  }

  /** A rewind keeps prefixes of other files. Any change to their identity,
   * retained length or timestamps must invalidate the folded turn state too. */
  baselineRevision(written: CodexRolloutStat): string {
    return JSON.stringify([written, ...this.parts.slice(0, -1).map(({ fd, length }) => {
      const st = fstatSync(fd);
      return [length, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs];
    })]);
  }

  /** `readSync` over the joined text: fewer than `length` bytes only at its end. */
  read(buffer: Buffer, offset: number, length: number, position: number): number {
    let done = 0;
    for (const part of this.parts) {
      while (done < length && position + done < part.start + part.length) {
        const at = position + done - part.start;
        const n = readSync(part.fd, buffer, offset + done, Math.min(length - done, part.length - at), at);
        if (n <= 0) return done;
        done += n;
      }
    }
    return done;
  }

  close(): void {
    for (const { fd } of this.parts) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Every thread stored under [root], from its rollout [files]. */
function codexThreadRollouts(root: string, files: string[] = findRollouts(root)): CodexThreadRollout[] {
  const names = files.map(codexRolloutName);
  const rewound = new Map<string, CodexRolloutName[]>();
  for (const name of names) if (name && name.rolloutId !== name.threadId) rewound.set(name.threadId, []);
  const out: CodexThreadRollout[] = [];
  for (const [index, path] of files.entries()) {
    const name = names[index];
    const group = name && rewound.get(name.threadId);
    if (!name || !group) out.push(new CodexThreadRollout(path));
    // The callers check a thread's written file themselves; its other files are checked here.
    else if (statSafe(path)?.isFile() && containedStorePath([root], path)) group.push(name);
  }
  for (const group of rewound.values()) if (group.length > 0) out.push(joinCodexRollouts(group));
  return out;
}

/** The thread one of whose files is [path]. */
function codexThreadRolloutOf(path: string, root: string): CodexThreadRollout {
  const threadId = codexRolloutName(path)?.threadId;
  const files = threadId ? findRollouts(root).filter((file) => codexRolloutName(file)?.threadId === threadId) : [];
  return codexThreadRollouts(root, files).find((rollout) => rollout.rewound) ?? new CodexThreadRollout(path);
}

/** Codex's own order of one thread's files: the time in the name, then the id within one second. */
const rolloutOrder = (file: CodexRolloutName | undefined): string => (file ? `${file.time} ${file.rolloutId}` : '');

/** Whether [next] is the thread after a rewind [now] does not know of. A listing read just before a
 *  rewind arrives after it, and must not take an open session back to the old file. */
function rewoundSince(now: CodexThreadRollout, next: CodexThreadRollout): boolean {
  return rolloutOrder(codexRolloutName(next.path)) > rolloutOrder(codexRolloutName(now.path));
}

/** Join one rewound thread's files the way Codex does: it writes the newest by name, and each names
 *  the one its history continues. Two files can continue the same one, so being continued by none
 *  does not make a file the current one. */
function joinCodexRollouts(files: CodexRolloutName[]): CodexThreadRollout {
  const ordered = [...files].sort((a, b) => (rolloutOrder(a) < rolloutOrder(b) ? -1 : 1));
  const newest = ordered.at(-1)!;
  const original = ordered.find((file) => file.rolloutId === file.threadId) ?? ordered[0]!;
  const earlier: { path: string; end: number }[] = [];
  const joined = new Set([newest.rolloutId]);
  for (let file = newest; ;) {
    const base = readSessionMeta(file.path)?.history_base;
    const before = ordered.find((other) => other.rolloutId === String(base?.thread_id ?? '').toLowerCase());
    // A fork's base is its parent's file, which is not this thread's history. A file that is gone or
    // cut short ends the join too: what remains is still true, only shorter.
    if (!before || joined.has(before.rolloutId) || !endsRolloutRecord(before.path, base.end_byte_offset)) break;
    joined.add(before.rolloutId);
    earlier.unshift({ path: before.path, end: base.end_byte_offset });
    file = before;
  }
  return new CodexThreadRollout(original.path, newest.path, earlier, newest.rolloutId !== newest.threadId);
}

/** Whether the first [end] bytes of a rollout are whole records. */
function endsRolloutRecord(path: string, end: unknown): boolean {
  if (!Number.isSafeInteger(end) || (end as number) < 0) return false;
  try {
    return end === 0 || readBytesFrom(path, (end as number) - 1, 1)[0] === 0x0a;
  } catch {
    return false;
  }
}

/** When the thread was created: a rewind's new file carries its own time. */
function codexThreadCreatedAtMs(rollout: CodexThreadRollout, meta: any): number | undefined {
  return timestampToMs((rollout.rewound ? readSessionMeta(rollout.idPath) : meta)?.timestamp);
}

/** The model and mode a thread runs with. A rewind's new file records none until its first turn. */
function codexThreadSurface(rollout: CodexThreadRollout, surface: CodexSessionSurface, home: string, files?: CodexConfigFiles): CodexSessionSurface {
  if (surface.currentModel) return surface;
  for (const { path } of [...rollout.earlier].reverse()) {
    const before = codexSessionSurface(path, readSessionMeta(path), home, files);
    if (before.currentModel) return before;
  }
  return surface;
}

/** When a UUIDv7 was made, in ms. */
function uuidV7Ms(id: unknown): number | undefined {
  return typeof id === 'string' && UUID_V7.test(id) ? parseInt(id.slice(0, 8) + id.slice(9, 13), 16) : undefined;
}
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What `codex queue` prints, and so what the log of the thread that ran it holds. */
const CODEX_QUEUED = new RegExp(`Queued message (${UUID_PATTERN}) for thread (${UUID_PATTERN})`, 'gi');

/** The sender found for a queued message, by the message's id, or null for none. */
const codexQueuedSenders = new Map<string, string | null>();

/**
 * The thread that sent a message with `codex queue`, or undefined when no log proves one.
 *
 * Only a queued message carries a UUIDv7 as its client id, made when it was queued: a prompt typed in
 * the terminal carries another kind and the app's own sends carry its prefix. The command's output
 * names the receiver and an id made within milliseconds of that one (measured on 0.180.0: 29 of 30
 * messages had exactly one such log, 0 to 6 ms apart; the last had none).
 */
function codexQueuedSender(
  clientId: unknown,
  receiver: unknown,
  listingAtStart = codexRolloutSpans,
): string | undefined {
  const queuedAt = uuidV7Ms(clientId);
  // Without a known home there is no log to read, which proves nothing about the message.
  if (queuedAt === undefined || !receiver || codexThreadNames.size === 0) return undefined;
  const known = codexQueuedSenders.get(String(clientId));
  if (known !== undefined) return known ?? undefined;
  // Reuse one search window across all candidate files. Only a matching
  // window needs decoding, which avoids copying megabytes of unrelated text.
  const buffer = Buffer.allocUnsafe(2 * 1024 * 1024);
  const search = (): Set<string> => new Set(codexRolloutsWrittenAcross(queuedAt)
    .filter((file) => logsQueuedMessage(file.path, String(receiver), queuedAt, buffer))
    .map((file) => file.threadId));
  const listing = codexRolloutSpans;
  let senders = search();
  // A miss needs a listing made during this read. For settled messages
  // one fresh listing covers an entire capture. Live deliveries and logs
  // that could still arrive continue to probe independently.
  const needsRefresh = listing === listingAtStart || Date.now() - queuedAt <= CODEX_QUEUE_LOG_MS;
  if (senders.size === 0 && codexRolloutSpans === listing && needsRefresh) {
    codexRolloutSpans = { at: 0, files: [] };
    senders = search();
  }
  const sender = senders.size === 1 ? [...senders][0] : undefined;
  // A sender's log can still be on its way; once it cannot, the answer is final.
  if (sender || Date.now() - queuedAt > CODEX_QUEUE_LOG_MS) {
    codexQueuedSenders.set(String(clientId), sender ?? null);
    if (codexQueuedSenders.size > 4096) codexQueuedSenders.delete(codexQueuedSenders.keys().next().value!);
  }
  return sender;
}

/** How far apart the two ids of one queued message can be made. Wider would name the sender of a
 *  message queued just before or after this one. */
const CODEX_QUEUE_ID_MS = 100;

/** How long after queueing a message the record of the command that queued it is looked for. */
const CODEX_QUEUE_LOG_MS = 60_000;

type CodexRolloutSpan = { path: string; threadId: string; bornAt: number; writtenAt: number };
let codexRolloutSpans: { at: number; files: CodexRolloutSpan[] } = { at: 0, files: [] };

/** The rollouts that existed at [time] and were written since, in the homes read so far. */
function codexRolloutsWrittenAcross(time: number): CodexRolloutSpan[] {
  const now = Date.now();
  // One history can hold many queued messages. A listing made well after them serves them all.
  if (codexRolloutSpans.at < time + 1000 || now - codexRolloutSpans.at > 5000) {
    const files: CodexRolloutSpan[] = [];
    for (const home of codexThreadNames.keys()) {
      for (const path of findRollouts(join(home, 'sessions'))) {
        const name = codexRolloutName(path);
        const written = statSafe(path);
        if (name && written) {
          files.push({ path, threadId: name.threadId, bornAt: uuidV7Ms(name.rolloutId) ?? 0, writtenAt: written.mtimeMs });
        }
      }
    }
    codexRolloutSpans = { at: now, files };
  }
  // A file's time comes from a coarser clock, which can be some ms behind.
  return codexRolloutSpans.files.filter((file) => file.bornAt <= time && file.writtenAt >= time - 1000);
}

/** Whether a rollout records `codex queue` queueing a message for [receiver] at [queuedAt]. */
function logsQueuedMessage(path: string, receiver: string, queuedAt: number, buffer: Buffer): boolean {
  let fd: number | undefined;
  try {
    fd = openRegularFileSync(path);
    const from = rolloutOffsetBefore(fd, queuedAt - 1000);
    const bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from));
    if (!bytes.includes(`for thread ${receiver}`)) return false;
    return bytes.toString('utf8').split('\n').some((raw) => {
      if (!raw.includes(`for thread ${receiver}`)) return false;
      const record = parseLineOrNull(raw);
      const item = record?.type === 'event_msg' && record.payload?.type === 'item_completed' ? record.payload.item : undefined;
      if (item?.type !== 'CommandExecution' || !((lineTimestampMs(record) ?? Infinity) <= queuedAt + CODEX_QUEUE_LOG_MS)) return false;
      return [...String(item.aggregated_output ?? '').matchAll(CODEX_QUEUED)].some(([, id, thread]) =>
        thread === receiver && Math.abs((uuidV7Ms(id) ?? Infinity) - queuedAt) <= CODEX_QUEUE_ID_MS);
    });
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** The start of a record written before [time], with little more than 64 KiB between it and the
 *  first one written after. Records are in time order and each begins with its timestamp. */
function rolloutOffsetBefore(fd: number, time: number): number {
  let before = 0;
  let after = fstatSync(fd).size;
  while (after - before > 64 * 1024) {
    const middle = Math.floor((before + after) / 2);
    let start = middle;
    for (let end = -1; end < 0 && start < after;) {
      const chunk = readFdBytes(fd, start, 16 * 1024);
      end = chunk.indexOf(0x0a);
      start += end < 0 ? chunk.length || after : end + 1;
    }
    const stamp = start < after ? /^\{"timestamp":"([^"]+)"/.exec(readFdBytes(fd, start, 64).toString('latin1')) : undefined;
    if (stamp && Date.parse(stamp[1]!) < time) before = start;
    else after = middle;
  }
  return before;
}

function readFdBytes(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  return buffer.subarray(0, readSync(fd, buffer, 0, length, offset));
}

/** What an open session tells its clients when its thread is rewound. */
const CODEX_REWOUND: AgentMessage = {
  type: 'history-reset',
  notice: 'Conversation rolled back.',
  semantic: { kind: 'rollback' },
};

/** The session_meta object (rollout line 1) — has the authoritative cwd + id. Bounded read so a
 *  large `base_instructions` field doesn't force reading the whole file per session at discovery. */
function readSessionMeta(path: string): any | undefined {
  const first = readFirstLine(path, 512 * 1024);
  if (!first) return undefined;
  try {
    const obj = JSON.parse(first);
    return obj?.type === 'session_meta' ? obj.payload ?? obj : undefined;
  } catch {
    return undefined;
  }
}

/** Known agent-driven/probe originators observed on this machine's rollouts — sessions a PROGRAM
 *  started, so they fall under the hide-auto default even though their thread_source says 'user'
 *  or 'vscode' ('Claude Code' = MCP-spawned codex runs; cosyncing-* and cosyncing-* = our probe harnesses). */
const AUTO_ORIGINATORS = new Set(['Claude Code']);

/** Classify how a rollout came to exist (issues-part3 subagent-display D2: hide AUTO sessions by
 *  default, show human-initiated ones). Discovery TAGS sessions with this instead of dropping them —
 *  the app filters by origin (subagent+exec hidden by default, vscode shown, toggles in Settings).
 *  Hiding requires POSITIVE evidence of automation — an UNKNOWN originator (say a Cursor-style
 *  codex front-end we have never seen) fails OPEN to displayed, because silently hiding a human's
 *  sessions is worse than showing an automated one (maintainer, 2026-07-15).
 *  Shapes verified on maintainer's 646 real rollouts (2026-07-15):
 *   - subagent: `thread_source:'subagent'` + top-level `parent_thread_id` (current), or the old
 *     `source.subagent.thread_spawn.parent_thread_id` object shape (2026-03 era);
 *   - exec:     `originator:'codex_exec'`, `thread_source:'exec'`, or a KNOWN agent/probe
 *     originator ({@link AUTO_ORIGINATORS} + our 'cosyncing-*' / 'cosyncing-*' harnesses);
 *   - vscode:   `originator:'codex_vscode'`;
 *   - undefined (displayed): human surfaces (codex-tui / codex_cli_rs / the app's 'cosyncing')
 *     AND any unrecognized front-end.
 *
 *  A side chat is the one other child: Codex persists it as a fork with `attached_thread: true` and
 *  `forked_from_id` naming the thread it belongs to (captured on 0.172.0 from the TUI's `/side` and
 *  from `thread/fork {attachToSource}`). It gets that parent link so the roster nests it under its
 *  thread, and keeps the origin its originator gives: the user drives it, so it is not agent-owned.
 *  An ordinary fork carries `forked_from_id` too, but without the flag it stays a session of its own. */
export function codexSessionOrigin(meta: any): { origin?: 'subagent' | 'exec' | 'vscode'; parentThreadId?: string } {
  if (!meta || typeof meta !== 'object') return {};
  if (meta.thread_source === 'subagent' || meta.source?.subagent) {
    const parent = meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id;
    return { origin: 'subagent', ...(parent ? { parentThreadId: String(parent) } : {}) };
  }
  const attachedTo = meta.attached_thread === true && meta.forked_from_id != null && String(meta.forked_from_id)
    ? { parentThreadId: String(meta.forked_from_id) }
    : {};
  const originator = typeof meta.originator === 'string' ? meta.originator : '';
  if (originator === 'codex_exec' || meta.thread_source === 'exec') return { origin: 'exec', ...attachedTo };
  if (originator === 'codex_vscode') return { origin: 'vscode', ...attachedTo };
  if (AUTO_ORIGINATORS.has(originator) || originator.startsWith('cosyncing-') || originator.startsWith('cosyncing-')) return { origin: 'exec', ...attachedTo };
  return attachedTo;
}

/** Drive reason for a child thread the parent agent owns. Single-sourced: the roster/attach control
 *  state advertises it and {@link CodexAdapter.attach} refuses with it. */
const CODEX_AGENT_OWNED_DRIVE_REASON =
  'This Codex thread is owned by the agent that spawned it; its parent session is where work happens.';

/** Terminal-sync reason for the same ownership fact — a JOIN is not a read-only affordance: it loads
 *  the child thread into the managed app-server daemon, i.e. the very live surface Drive is refused
 *  for. Composed from {@link CODEX_AGENT_OWNED_DRIVE_REASON} so the ownership sentence stays single-
 *  sourced (one string to change, and the roster/attach/refusal copy can never drift apart). */
const CODEX_AGENT_OWNED_SYNC_REASON =
  `Terminal sync is unavailable here: joining would load the thread into the shared Codex daemon. ${CODEX_AGENT_OWNED_DRIVE_REASON}`;

/** A subagent rollout is a CHILD thread whose only writer is the parent agent's run — there is no
 *  owner for a second driver to talk to, so Drive is a capability the session does not have (not a
 *  contended-ownership fact that could clear later). Tag-not-drop is unchanged: these stay listed and
 *  readable in Observe, including the orphan rows the roster surfaces past the origin filter. */
function codexAgentOwned(origin: ReturnType<typeof codexSessionOrigin>['origin']): boolean {
  return origin === 'subagent';
}

/** id → thread_name from ~/.codex/session_index.jsonl (best-effort; the index lacks cwd). */
const codexIndexTitles = new SessionTitleCache<{ names: Map<string, string> }>(
  () => ({ names: new Map() }), (row, facts) => {
    // Empty names are authoritative clears. Malformed/partial rows are isolated by the reader.
    if (typeof row?.id === 'string' && typeof row.thread_name === 'string') facts.names.set(row.id, row.thread_name);
  },
);
async function readSessionIndexTitles(home: string, signal?: AbortSignal): Promise<CodexTitleIndex> {
  const index = join(home, 'session_index.jsonl');
  const result = await codexIndexTitles.readResult(index, signal);
  const names = new Map(result.facts.names);
  if (!codexThreadNames.has(home)) codexRolloutSpans = { at: 0, files: [] };
  codexThreadNames.set(home, names);
  return Object.assign(names, { complete: result.complete || !existsSync(index) });
}

/** Thread names as last read from each home's index, by home. Every discovery and attach reads the
 *  index, so a message to or from another thread can name it without a read of its own. */
const codexThreadNames = new Map<string, ReadonlyMap<string, string>>();

function codexThreadName(threadId: unknown): string | undefined {
  for (const names of codexThreadNames.values()) {
    const name = names.get(String(threadId))?.trim();
    if (name) return name;
  }
  return undefined;
}

const codexTitleCache = new SessionTitleCache<{ firstPrompt?: string }>(() => ({}), (row, facts) => {
  if (facts.firstPrompt) return;
  let text: string | undefined;
  const payload = row.payload;
  if (row.type === 'event_msg' && payload?.type === 'user_message' && typeof payload.message === 'string') text = payload.message;
  if (row.type === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'UserMessage') {
    text = payload.item.content?.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).filter((text: string) => !isSessionInstruction(text)).join('\n');
  }
  if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
    text = payload.content?.filter((part: any) => (part?.type === 'input_text' || part?.type === 'text') && typeof part.text === 'string').map((part: any) => part.text).filter((text: string) => !isSessionInstruction(text)).join('\n');
  }
  if (text && !isSessionInstruction(text)) facts.firstPrompt = sessionPromptPreview(text);
}, undefined, { stopWhen: (facts) => !!facts.firstPrompt });
/** [known] is the record's first line when the caller has it: it can be hundreds of KB long. */
async function readCodexTitle(path: string, id: string, names: CodexTitleIndex, signal?: AbortSignal, known?: any): Promise<CodexTitle> {
  const indexed = names.get(id);
  if (indexed) return { title: indexed, titlePending: names.complete === false || undefined };
  const meta = known ?? readSessionMeta(path);
  const nativeLabel = codexAgentOwned(codexSessionOrigin(meta).origin)
    ? firstMetadataString([meta], ['agent_nickname', 'agentNickname']) : undefined;
  if (nativeLabel) return { title: nativeLabel, titlePending: names.complete === false || undefined };
  const prompt = await codexTitleCache.readResult(path, signal);
  return { title: prompt.facts.firstPrompt ?? '', titlePending: !prompt.complete || names.complete === false || undefined };
}

const rolloutUuid = (path: string): string =>
  codexRolloutName(path)?.threadId ?? basename(path).replace(/^rollout-.*?-([0-9a-f-]+)\.jsonl$/i, '$1');

export type RolloutStatusFallbackReason =
  | 'source-limit'
  | 'time-limit'
  | 'record-limit'
  | 'source-changed';

/** Maximum distinct terminal turn ids retained while a cold reverse scan searches for the newest
 * unmatched start. Exceeding it is a typed bounded fallback, never an unbounded identity set. */
export const ROLLOUT_STATUS_TERMINAL_ID_LIMIT = 4096;

export type RolloutStatusInference =
  | { kind: 'authority'; status: 'working' | 'idle'; scannedBytes: number }
  | {
      kind: 'fallback';
      status: 'working' | 'idle';
      reason: RolloutStatusFallbackReason;
      scannedBytes: number;
    };

/** Test-only seams for deterministic admission and source-race coverage. */
export interface RolloutStatusScanOptions {
  maxSourceBytes?: number;
  maxElapsedMs?: number;
  /** The clock {@link maxElapsedMs} is measured on (default `Date.now`). */
  now?: () => number;
  beforeValidation?: () => void;
}

export async function inferRolloutStatus(path: string, st = statSafe(path)): Promise<SessionInfo['status']> {
  return (await inferRolloutRawStatus(path, st)).status;
}

export async function inferRolloutStatusResult(
  path: string,
  options?: RolloutStatusScanOptions,
): Promise<RolloutStatusInference> {
  return inferRolloutRawStatus(path, statSafe(path), options);
}

/**
 * Prove that the newest rollout lifecycle closes one exact turn.
 *
 * This deliberately bypasses the warm status cache: the caller is repairing a live owner whose
 * latched state already contradicts the point-in-time daemon status, and a missed incremental edge
 * can be the reason that cache is stale. The cold reverse scan is bounded and source-validated, so
 * an unreadable, moving, oversized, or over-budget rollout returns false rather than guessing.
 */
export async function rolloutHasExactTerminalTurn(path: string, turnId: string): Promise<boolean> {
  const st = statSafe(path);
  if (!st || !turnId) return false;
  const recovered = await scanRolloutColdStatus(path, st);
  return recovered.kind === 'authority'
    && recovered.status === 'idle'
    && recovered.terminalTurnId === turnId;
}

type RolloutAuthorityStat = {
  size: number;
  mtimeMs: number;
  dev?: number | bigint;
  ino?: number | bigint;
};

interface RolloutTaskAuthorityEntry {
  sourceKey: string;
  /** Validated source EOF used for append/replacement fencing. */
  size: number;
  /** Forward cursor through that source; may lag `size` after a bounded scan. */
  processedSize: number;
  prefixLength: number;
  prefixHash: string;
  boundaryLength: number;
  boundaryHash: string;
  status: 'working' | 'idle';
  /** Exact unmatched native task_started retained across incremental scans. */
  activeTurnId?: string;
  resolution: 'authority' | 'fallback';
  fallbackReason?: RolloutStatusFallbackReason;
  tail: RolloutAuthorityTail;
  /** Latest exact marker in the processed prefix, published only after catch-up reaches EOF. */
  candidateStatus: 'working' | 'idle';
  candidateActiveTurnId?: string;
  candidateAuthoritative: boolean;
}

type RolloutAuthorityTail =
  | { kind: 'complete' }
  | { kind: 'partial'; start: number }
  | { kind: 'opaque' };

const rolloutTaskAuthorityCache = new Map<string, RolloutTaskAuthorityEntry>();

/** The rollout's persistent exact task authority.
 *
 * A cooperative reverse scan recovers the latest marker on cold discovery. Once observed, the
 * cache advances to the observed EOF with bounded framing state and retains an unmatched
 * task_started across arbitrarily many appended progress records. Cold and incremental work yield
 * after every 128 KiB and admit at most 64 MiB/250 ms per call; exceeding a source, time, or record
 * bound returns a typed fallback. A source change racing an admitted incremental scan rejects the
 * candidate but keeps the published status until a settled pass. Truncation, atomic replacement,
 * or sampled-prefix/boundary mismatch resets authority before re-seeding. */
async function inferRolloutRawStatus(
  path: string,
  st: RolloutAuthorityStat | undefined = statSafe(path),
  options?: RolloutStatusScanOptions,
): Promise<RolloutStatusInference> {
  if (!st || st.size <= 0) {
    rolloutTaskAuthorityCache.delete(path);
    return { kind: 'authority', status: 'idle', scannedBytes: 0 };
  }
  const cached = rolloutTaskAuthorityCache.get(path);
  if (cached && rolloutAuthorityAppendCompatible(path, st, cached)) {
    if (st.size > cached.size || cached.processedSize < st.size) {
      const advanced = await scanRolloutAuthorityRange(path, st, cached, options);
      if (advanced.reason === 'source-changed') {
        // The admitted prefix was still valid when this scan started, so only the racing
        // candidate is rejected; the published authority stands until the settled follow-up
        // re-validates the source or append incompatibility forces a reseed.
        return {
          kind: 'fallback',
          status: cached.status,
          reason: advanced.reason,
          scannedBytes: advanced.scannedBytes,
        };
      }
      cached.status = advanced.status;
      cached.activeTurnId = advanced.activeTurnId;
      cached.size = st.size;
      cached.processedSize = advanced.processedThrough;
      cached.tail = advanced.tail;
      cached.candidateStatus = advanced.candidateStatus;
      cached.candidateActiveTurnId = advanced.candidateActiveTurnId;
      cached.candidateAuthoritative = advanced.candidateAuthoritative;
      cached.resolution = advanced.kind;
      cached.fallbackReason = advanced.kind === 'fallback' ? advanced.reason : undefined;
      refreshRolloutAuthoritySamples(path, st, cached);
      rememberRolloutTaskAuthority(path, cached);
      return advanced.kind === 'authority'
        ? { kind: 'authority', status: advanced.status, scannedBytes: advanced.scannedBytes }
        : {
            kind: 'fallback',
            status: advanced.status,
            reason: advanced.reason,
            scannedBytes: advanced.scannedBytes,
          };
    }
    rememberRolloutTaskAuthority(path, cached);
    return cached.resolution === 'authority'
      ? { kind: 'authority', status: cached.status, scannedBytes: 0 }
      : {
          kind: 'fallback',
          status: cached.status,
          reason: cached.fallbackReason ?? 'source-limit',
          scannedBytes: 0,
        };
  }

  const recovered = await scanRolloutColdStatus(path, st, options);
  if (recovered.reason === 'source-changed') {
    return {
      kind: 'fallback',
      status: 'idle',
      reason: recovered.reason,
      scannedBytes: recovered.scannedBytes,
    };
  }
  const entry: RolloutTaskAuthorityEntry = {
    sourceKey: rolloutAuthoritySourceKey(st),
    size: st.size,
    processedSize: st.size,
    prefixLength: 0,
    prefixHash: '',
    boundaryLength: 0,
    boundaryHash: '',
    status: recovered.status,
    activeTurnId: recovered.activeTurnId,
    resolution: recovered.kind,
    ...(recovered.kind === 'fallback' ? { fallbackReason: recovered.reason } : {}),
    tail: recovered.tail ?? (recovered.kind === 'authority'
      ? recovered.scannedThrough === st.size
        ? { kind: 'complete' }
        : { kind: 'partial', start: recovered.scannedThrough }
      : { kind: 'opaque' }),
    candidateStatus: recovered.status,
    candidateActiveTurnId: recovered.activeTurnId,
    candidateAuthoritative: recovered.kind === 'authority',
  };
  refreshRolloutAuthoritySamples(path, st, entry);
  rememberRolloutTaskAuthority(path, entry);
  return recovered;
}

/** Exact active task retained by the bounded rollout authority. `turn_context` deliberately does
 * not participate: it can persist settings for an idle thread. A typed catch-up fallback may keep
 * a previously validated active id, but can never invent one. */
async function exactActiveRolloutTurnId(path: string): Promise<string | undefined> {
  const inferred = await inferRolloutRawStatus(path);
  if (inferred.status !== 'working') return undefined;
  return rolloutTaskAuthorityCache.get(path)?.activeTurnId;
}

type RolloutColdScan =
  | {
      kind: 'authority';
      status: 'working' | 'idle';
      scannedThrough: number;
      scannedBytes: number;
      activeTurnId?: string;
      terminalTurnId?: string;
      tail?: RolloutAuthorityTail;
      reason?: undefined;
    }
  | {
      kind: 'fallback';
      status: 'idle';
      reason: RolloutStatusFallbackReason;
      scannedThrough: number;
      scannedBytes: number;
      activeTurnId?: string;
      tail?: RolloutAuthorityTail;
    };

async function scanRolloutColdStatus(
  path: string,
  st: RolloutAuthorityStat,
  options: RolloutStatusScanOptions = {},
): Promise<RolloutColdScan> {
  const maxSourceBytes = Math.max(
    ROLLOUT_STATUS_CHUNK_BYTES,
    options.maxSourceBytes ?? ROLLOUT_STATUS_MAX_SOURCE_BYTES,
  );
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(1, options.maxElapsedMs ?? ROLLOUT_STATUS_MAX_ELAPSED_MS);
  let fd: number | undefined;
  let scannedBytes = 0;
  let scannedThrough: number | undefined;
  let result: RolloutColdScan | undefined;
  const terminalTurnIds = new Set<string>();
  const applyMarker = (marker: RolloutTaskMarker | undefined): 'resolved' | 'continue' | 'overflow' => {
    if (!marker) return 'continue';
    if (marker.kind === 'terminal') {
      terminalTurnIds.add(marker.turnId);
      return terminalTurnIds.size > ROLLOUT_STATUS_TERMINAL_ID_LIMIT ? 'overflow' : 'continue';
    }
    // Turns are serial within one rollout. The first start reached while scanning backwards is the
    // newest lifecycle boundary: if a later matching terminal was already seen, that newest turn is
    // closed and no older orphaned start may resurrect Working. A later terminal for some OTHER turn
    // remains stale evidence, so the newest unmatched start still owns Working.
    if (terminalTurnIds.has(marker.turnId)) {
      result = {
        kind: 'authority',
        status: 'idle',
        terminalTurnId: marker.turnId,
        scannedThrough: scannedThrough ?? 0,
        scannedBytes,
      };
      return 'resolved';
    }
    result = {
      kind: 'authority',
      status: 'working',
      activeTurnId: marker.turnId,
      scannedThrough: scannedThrough ?? 0,
      scannedBytes,
    };
    return 'resolved';
  };
  try {
    fd = openRegularFileSync(path);
    const opened = fstatSync(fd);
    if (!rolloutAuthorityStatMatches(st, opened)) {
      return { kind: 'fallback', status: 'idle', reason: 'source-changed', scannedThrough: st.size, scannedBytes };
    }
    const guard = rolloutAuthorityGuardFromFd(fd, opened);
    const last = Buffer.alloc(1);
    if (readSync(fd, last, 0, 1, st.size - 1) !== 1) {
      return { kind: 'fallback', status: 'idle', reason: 'source-changed', scannedThrough: st.size, scannedBytes };
    }
    if (last[0] === 0x0a) scannedThrough = st.size;

    let pos = st.size;
    let suffix: Buffer = Buffer.alloc(0);
    scan: while (pos > 0) {
      if (scannedBytes >= maxSourceBytes) {
        result = { kind: 'fallback', status: 'idle', reason: 'source-limit', scannedThrough: st.size, scannedBytes };
        break;
      }
      if (now() > deadline) {
        result = { kind: 'fallback', status: 'idle', reason: 'time-limit', scannedThrough: st.size, scannedBytes };
        break;
      }
      const len = Math.min(ROLLOUT_STATUS_CHUNK_BYTES, pos, maxSourceBytes - scannedBytes);
      pos -= len;
      const chunk = Buffer.alloc(len);
      if (readSync(fd, chunk, 0, len, pos) !== len) {
        result = { kind: 'fallback', status: 'idle', reason: 'source-changed', scannedThrough: st.size, scannedBytes };
        break;
      }
      scannedBytes += len;
      const newlineOffsets: number[] = [];
      for (let offset = chunk.indexOf(0x0a); offset >= 0; offset = chunk.indexOf(0x0a, offset + 1)) {
        newlineOffsets.push(offset);
      }
      if (scannedThrough === undefined && newlineOffsets.length > 0) {
        scannedThrough = pos + newlineOffsets.at(-1)! + 1;
      }
      if (newlineOffsets.length === 0) {
        if (chunk.length + suffix.length > ROLLOUT_STATUS_MAX_RECORD_BYTES) {
          result = { kind: 'fallback', status: 'idle', reason: 'record-limit', scannedThrough: st.size, scannedBytes };
          break;
        }
        suffix = Buffer.concat([chunk, suffix], chunk.length + suffix.length);
        await yieldToEventLoop();
        continue;
      }

      let right = chunk.length;
      for (let i = newlineOffsets.length - 1; i >= 0; i--) {
        const left = newlineOffsets[i]! + 1;
        const fragment = chunk.subarray(left, right);
        const recordLength = fragment.length + suffix.length;
        if (recordLength > ROLLOUT_STATUS_MAX_RECORD_BYTES) {
          result = { kind: 'fallback', status: 'idle', reason: 'record-limit', scannedThrough: st.size, scannedBytes };
          break scan;
        }
        const record = suffix.length > 0
          ? Buffer.concat([fragment, suffix], recordLength)
          : fragment;
        const markerResult = applyMarker(rolloutTaskMarker(record.toString('utf8')));
        if (markerResult === 'resolved') break scan;
        if (markerResult === 'overflow') {
          result = { kind: 'fallback', status: 'idle', reason: 'record-limit', scannedThrough: st.size, scannedBytes };
          break scan;
        }
        suffix = Buffer.alloc(0);
        right = newlineOffsets[i]!;
      }
      suffix = chunk.subarray(0, right);
      if (suffix.length > ROLLOUT_STATUS_MAX_RECORD_BYTES) {
        result = { kind: 'fallback', status: 'idle', reason: 'record-limit', scannedThrough: st.size, scannedBytes };
        break;
      }
      await yieldToEventLoop();
    }
    if (!result) {
      const markerResult = applyMarker(rolloutTaskMarker(suffix.toString('utf8')));
      if (markerResult === 'overflow') {
        result = { kind: 'fallback', status: 'idle', reason: 'record-limit', scannedThrough: st.size, scannedBytes };
      }
    }
    if (!result) {
      result = {
        kind: 'authority',
        status: 'idle',
        scannedThrough: scannedThrough ?? 0,
        scannedBytes,
      };
    }
    options.beforeValidation?.();
    if (!rolloutAuthorityGuardStillMatches(path, fd, guard)) {
      return { kind: 'fallback', status: 'idle', reason: 'source-changed', scannedThrough: st.size, scannedBytes };
    }
    return {
      ...result,
      tail: last[0] === 0x0a
        ? { kind: 'complete' }
        : result.kind === 'authority'
          ? { kind: 'partial', start: result.scannedThrough }
          : { kind: 'opaque' },
    };
  } catch {
    return { kind: 'fallback', status: 'idle', reason: 'source-changed', scannedThrough: st.size, scannedBytes };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

type RolloutRangeScan =
  | {
      kind: 'authority';
      status: 'working' | 'idle';
      tail: RolloutAuthorityTail;
      scannedBytes: number;
      processedThrough: number;
      candidateStatus: 'working' | 'idle';
      activeTurnId?: string;
      candidateActiveTurnId?: string;
      candidateAuthoritative: boolean;
      reason?: undefined;
    }
  | {
      kind: 'fallback';
      status: 'working' | 'idle';
      reason: RolloutStatusFallbackReason;
      tail: RolloutAuthorityTail;
      scannedBytes: number;
      processedThrough: number;
      candidateStatus: 'working' | 'idle';
      activeTurnId?: string;
      candidateActiveTurnId?: string;
      candidateAuthoritative: boolean;
    };

/** Cooperatively advance an admitted source without ever revisiting an unbounded suffix.
 *
 * Observed EOF and processed position advance independently. A bounded partial record is represented
 * by its start offset and may be reread once; an oversized tail stays opaque across calls until a
 * newline. Exact candidates are retained while catching up but published only at validated EOF. */
async function scanRolloutAuthorityRange(
  path: string,
  st: RolloutAuthorityStat,
  cached: RolloutTaskAuthorityEntry,
  options: RolloutStatusScanOptions = {},
): Promise<RolloutRangeScan> {
  const maxSourceBytes = Math.max(
    ROLLOUT_STATUS_CHUNK_BYTES,
    options.maxSourceBytes ?? ROLLOUT_STATUS_MAX_SOURCE_BYTES,
  );
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(1, options.maxElapsedMs ?? ROLLOUT_STATUS_MAX_ELAPSED_MS);
  const initialStatus = cached.status;
  let candidateStatus = cached.candidateStatus;
  let candidateActiveTurnId = cached.candidateActiveTurnId;
  let candidateAuthoritative = cached.candidateAuthoritative;
  let fallbackReason = cached.fallbackReason;
  let scannedBytes = 0;
  let fd: number | undefined;
  try {
    fd = openRegularFileSync(path);
    const opened = fstatSync(fd);
    if (!rolloutAuthorityStatMatches(st, opened)) {
      return {
        kind: 'fallback', status: cached.status, activeTurnId: cached.activeTurnId,
        reason: 'source-changed', tail: cached.tail, scannedBytes,
        processedThrough: cached.processedSize, candidateStatus,
        candidateActiveTurnId, candidateAuthoritative,
      };
    }
    const guard = rolloutAuthorityGuardFromFd(fd, opened);
    const start = cached.tail.kind === 'partial' ? cached.tail.start : cached.processedSize;
    let pos = start;
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;
    let skippingOversized = cached.tail.kind === 'opaque';
    let boundedReason: RolloutStatusFallbackReason | undefined;

    while (pos < st.size) {
      if (scannedBytes >= maxSourceBytes) {
        boundedReason = 'source-limit';
        break;
      }
      if (now() > deadline) {
        boundedReason = 'time-limit';
        break;
      }
      const len = Math.min(
        ROLLOUT_STATUS_CHUNK_BYTES,
        st.size - pos,
        maxSourceBytes - scannedBytes,
      );
      const chunk = Buffer.alloc(len);
      if (readSync(fd, chunk, 0, len, pos) !== len) {
        boundedReason = 'source-changed';
        break;
      }
      scannedBytes += len;
      let segmentStart = 0;
      for (let newline = chunk.indexOf(0x0a); newline >= 0; newline = chunk.indexOf(0x0a, newline + 1)) {
        const fragment = chunk.subarray(segmentStart, newline);
        if (skippingOversized) {
          skippingOversized = false;
        } else if (fragmentBytes + fragment.length <= ROLLOUT_STATUS_MAX_RECORD_BYTES) {
          const recordLength = fragmentBytes + fragment.length;
          const record = fragments.length > 0
            ? Buffer.concat([...fragments, fragment], recordLength)
            : fragment;
          const marker = rolloutTaskMarker(record.toString('utf8'));
          if (marker?.kind === 'start') {
            candidateStatus = 'working';
            candidateActiveTurnId = marker.turnId;
            candidateAuthoritative = true;
          } else if (
            marker?.kind === 'terminal'
            && candidateActiveTurnId === marker.turnId
          ) {
            candidateStatus = 'idle';
            candidateActiveTurnId = undefined;
            candidateAuthoritative = true;
          }
        }
        fragments = [];
        fragmentBytes = 0;
        segmentStart = newline + 1;
      }
      const trailing = chunk.subarray(segmentStart);
      if (!skippingOversized && trailing.length > 0) {
        if (fragmentBytes + trailing.length > ROLLOUT_STATUS_MAX_RECORD_BYTES) {
          fragments = [];
          fragmentBytes = 0;
          skippingOversized = true;
          fallbackReason = 'record-limit';
          // Nothing before an opaque record is necessarily the latest marker.
          candidateStatus = initialStatus;
          candidateActiveTurnId = cached.activeTurnId;
          candidateAuthoritative = false;
        } else {
          fragments.push(trailing);
          fragmentBytes += trailing.length;
        }
      }
      pos += len;
      await yieldToEventLoop();
    }

    if (!boundedReason && !skippingOversized && fragmentBytes > 0) {
      const trailing = rolloutTaskMarker(Buffer.concat(fragments, fragmentBytes).toString('utf8'));
      if (trailing?.kind === 'start') {
        candidateStatus = 'working';
        candidateActiveTurnId = trailing.turnId;
        candidateAuthoritative = true;
      } else if (
        trailing?.kind === 'terminal'
        && candidateActiveTurnId === trailing.turnId
      ) {
        candidateStatus = 'idle';
        candidateActiveTurnId = undefined;
        candidateAuthoritative = true;
      }
    }

    let tail: RolloutAuthorityTail;
    if (skippingOversized) tail = { kind: 'opaque' };
    else if (fragmentBytes > 0) tail = { kind: 'partial', start: pos - fragmentBytes };
    else tail = { kind: 'complete' };
    if (boundedReason) fallbackReason = boundedReason;
    else if (skippingOversized) fallbackReason = 'record-limit';

    options.beforeValidation?.();
    if (!rolloutAuthorityGuardStillMatches(path, fd, guard)) {
      return {
        kind: 'fallback', status: cached.status, activeTurnId: cached.activeTurnId,
        reason: 'source-changed', tail: cached.tail, scannedBytes,
        processedThrough: cached.processedSize, candidateStatus: cached.candidateStatus,
        candidateActiveTurnId: cached.candidateActiveTurnId,
        candidateAuthoritative: cached.candidateAuthoritative,
      };
    }
    const caughtUp = !boundedReason && pos === st.size;
    if (caughtUp && candidateAuthoritative && !skippingOversized) {
      return {
        kind: 'authority',
        status: candidateStatus,
        activeTurnId: candidateActiveTurnId,
        tail,
        scannedBytes,
        processedThrough: pos,
        candidateStatus,
        candidateActiveTurnId,
        candidateAuthoritative,
      };
    }
    return {
      kind: 'fallback',
      status: initialStatus,
      activeTurnId: cached.activeTurnId,
      reason: fallbackReason ?? 'record-limit',
      tail,
      scannedBytes,
      processedThrough: pos,
      candidateStatus,
      candidateActiveTurnId,
      candidateAuthoritative,
    };
  } catch {
    return {
      kind: 'fallback', status: cached.status, activeTurnId: cached.activeTurnId,
      reason: 'source-changed', tail: cached.tail, scannedBytes,
      processedThrough: cached.processedSize, candidateStatus: cached.candidateStatus,
      candidateActiveTurnId: cached.candidateActiveTurnId,
      candidateAuthoritative: cached.candidateAuthoritative,
    };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function rolloutAuthoritySourceKey(st: RolloutAuthorityStat): string {
  return `${String(st.dev ?? 'unknown')}:${String(st.ino ?? 'unknown')}`;
}

interface RolloutAuthorityGuard {
  sourceKey: string;
  size: number;
  mtimeMs: number;
  prefixLength: number;
  prefixHash: string;
  boundaryLength: number;
  boundaryHash: string;
}

function rolloutAuthorityFdRangeHash(fd: number, offset: number, length: number): string {
  if (length <= 0) return '';
  const bytes = Buffer.alloc(length);
  const read = readSync(fd, bytes, 0, length, offset);
  return createHash('sha256').update(bytes.subarray(0, read)).digest('hex');
}

function rolloutAuthorityStatMatches(expected: RolloutAuthorityStat, actual: RolloutAuthorityStat): boolean {
  return expected.size === actual.size
    && expected.mtimeMs === actual.mtimeMs
    && rolloutAuthoritySourceKey(expected) === rolloutAuthoritySourceKey(actual);
}

function rolloutAuthorityGuardFromFd(fd: number, st: RolloutAuthorityStat): RolloutAuthorityGuard {
  const prefixLength = Math.min(ROLLOUT_AUTHORITY_SAMPLE_BYTES, st.size);
  const boundaryLength = Math.min(ROLLOUT_AUTHORITY_SAMPLE_BYTES, st.size);
  return {
    sourceKey: rolloutAuthoritySourceKey(st),
    size: st.size,
    mtimeMs: st.mtimeMs,
    prefixLength,
    prefixHash: rolloutAuthorityFdRangeHash(fd, 0, prefixLength),
    boundaryLength,
    boundaryHash: rolloutAuthorityFdRangeHash(fd, st.size - boundaryLength, boundaryLength),
  };
}

function rolloutAuthorityGuardStillMatches(
  path: string,
  fd: number,
  guard: RolloutAuthorityGuard,
): boolean {
  const opened = fstatSync(fd);
  const current = statSafe(path);
  const matchesGuard = (candidate: RolloutAuthorityStat): boolean =>
    candidate.size === guard.size
    && candidate.mtimeMs === guard.mtimeMs
    && rolloutAuthoritySourceKey(candidate) === guard.sourceKey;
  if (!current || !matchesGuard(opened) || !matchesGuard(current)) {
    return false;
  }
  return rolloutAuthorityFdRangeHash(fd, 0, guard.prefixLength) === guard.prefixHash
    && rolloutAuthorityFdRangeHash(
      fd,
      guard.size - guard.boundaryLength,
      guard.boundaryLength,
    ) === guard.boundaryHash
    && rolloutAuthorityRangeHash(path, 0, guard.prefixLength) === guard.prefixHash
    && rolloutAuthorityRangeHash(
      path,
      guard.size - guard.boundaryLength,
      guard.boundaryLength,
    ) === guard.boundaryHash;
}

function rolloutAuthorityRangeHash(path: string, offset: number, length: number): string {
  if (length <= 0) return '';
  try {
    return createHash('sha256').update(readBytesFrom(path, offset, length)).digest('hex');
  } catch {
    return '';
  }
}

function rolloutAuthorityAppendCompatible(
  path: string,
  st: RolloutAuthorityStat,
  entry: RolloutTaskAuthorityEntry,
): boolean {
  if (st.size < entry.size || rolloutAuthoritySourceKey(st) !== entry.sourceKey) return false;
  if (
    entry.prefixLength > 0 &&
    rolloutAuthorityRangeHash(path, 0, entry.prefixLength) !== entry.prefixHash
  ) return false;
  if (
    entry.boundaryLength > 0 &&
    rolloutAuthorityRangeHash(path, entry.size - entry.boundaryLength, entry.boundaryLength) !== entry.boundaryHash
  ) return false;
  return true;
}

function refreshRolloutAuthoritySamples(
  path: string,
  st: RolloutAuthorityStat,
  entry: RolloutTaskAuthorityEntry,
): void {
  entry.sourceKey = rolloutAuthoritySourceKey(st);
  entry.prefixLength = Math.min(ROLLOUT_AUTHORITY_SAMPLE_BYTES, st.size);
  entry.prefixHash = rolloutAuthorityRangeHash(path, 0, entry.prefixLength);
  entry.boundaryLength = Math.min(ROLLOUT_AUTHORITY_SAMPLE_BYTES, entry.size);
  entry.boundaryHash = rolloutAuthorityRangeHash(path, entry.size - entry.boundaryLength, entry.boundaryLength);
}

function rememberRolloutTaskAuthority(path: string, entry: RolloutTaskAuthorityEntry): void {
  rolloutTaskAuthorityCache.delete(path);
  if (rolloutTaskAuthorityCache.size >= ROLLOUT_AUTHORITY_CACHE_MAX) {
    const idle = [...rolloutTaskAuthorityCache].find(([, candidate]) => candidate.status === 'idle');
    const evict = idle?.[0] ?? rolloutTaskAuthorityCache.keys().next().value;
    if (typeof evict === 'string') rolloutTaskAuthorityCache.delete(evict);
  }
  rolloutTaskAuthorityCache.set(path, entry);
}

/** Stat-validated per-rollout discovery memo (2026-07-03 perf must-fix): meta + surface + raw status
 * only change when the file does. Cold status recovery is cooperative and admission-bounded; an
 * unchanged rollout costs one stat. The cache is dropped wholesale past a soft cap so deleted
 * sessions cannot accumulate forever. */
interface RolloutFacts {
  size: number;
  mtimeMs: number;
  meta: any | undefined;
  surface: CodexSessionSurface;
  launchSurface: SessionLaunchSurface;
  rawStatus: 'working' | 'idle';
}
const ROLLOUT_FACTS_MAX = 8192;
const rolloutFactsCache = new Map<string, RolloutFacts>();
async function rolloutFacts(home: string, path: string, st: { size: number; mtimeMs: number }, files?: CodexConfigFiles): Promise<RolloutFacts> {
  const hit = rolloutFactsCache.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit;
  if (rolloutFactsCache.size >= ROLLOUT_FACTS_MAX) rolloutFactsCache.clear();
  const meta = readSessionMeta(path);
  const facts: RolloutFacts = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    meta,
    surface: codexSessionSurface(path, meta, home, files),
    launchSurface: codexRolloutLaunchSurface(meta),
    rawStatus: (await inferRolloutRawStatus(path, st)).status,
  };
  rolloutFactsCache.set(path, facts);
  return facts;
}

type RolloutTaskMarker =
  | { kind: 'start'; turnId: string }
  | { kind: 'terminal'; turnId: string };

function rolloutTaskMarker(line: string): RolloutTaskMarker | undefined {
  if (!/"(?:task_started|task_complete|turn_aborted)"/.test(line)) return undefined;
  try {
    const record = JSON.parse(line);
    if (record?.type !== 'event_msg') return undefined;
    const type = record.payload?.type;
    const rawTurnId = record.payload?.turn_id ?? record.payload?.turnId;
    if (rawTurnId === undefined || rawTurnId === null || String(rawTurnId) === '') return undefined;
    const turnId = String(rawTurnId);
    if (type === 'task_started') return { kind: 'start', turnId };
    if (type === 'task_complete' || type === 'turn_aborted') return { kind: 'terminal', turnId };
  } catch {
    // A partially appended JSONL record is not authoritative yet.
  }
  return undefined;
}

// ── filesystem primitives (bounded reads; no whole-file slurp at discovery) ────

function readFirstLine(path: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openRegularFileSync(path);
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    const s = buf.toString('utf8', 0, n);
    const nl = s.indexOf('\n');
    return nl === -1 ? (n < maxBytes ? s : undefined) : s.slice(0, nl);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function readBytesFrom(path: string, offset: number, length: number): Buffer {
  let fd: number | undefined;
  try {
    fd = openRegularFileSync(path);
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, n);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function readRolloutText(rollout: CodexThreadRollout): string {
  const source = CodexRolloutSource.open(rollout);
  try {
    const size = source.stat().size;
    const buf = Buffer.alloc(size);
    return buf.toString('utf8', 0, source.read(buf, 0, size, 0));
  } finally {
    source.close();
  }
}

/** Split a rollout into raw line segments, dropping ONLY the trailing empty segment left by a final
 *  newline. The segment count is the line-index space shared by getHistory and the live tail. */
function splitRolloutLines(text: string): string[] {
  const segs = text.split('\n');
  if (segs.length && segs[segs.length - 1] === '') segs.pop();
  return segs;
}

/** Parse one rollout line; blank or malformed → null (a position-preserving slot — see mapRollout). */
function parseLineOrNull(s: string): any | null {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** Parse Codex's apply_patch `input` (`*** Begin Patch … *** End Patch`) into the first file path and a
 *  diff body (the `*** … File:` control lines stripped) for the canonical path/title/diffstat chips. */
type ApplyPatchOp = 'add' | 'update' | 'delete';

/** Human title for a single-file change by canonical operation. */
function changeTitle(op: FileOperation, base: string): string {
  switch (op) {
    case 'create':
      return `Created ${base}`;
    case 'delete':
      return `Deleted ${base}`;
    case 'rename':
      return `Renamed ${base}`;
    default:
      return `Edited ${base}`;
  }
}

/** Collapsed one-line title for a set of file changes: single-file uses the file's operation
 *  verb; multi-file uses a count ("Edited 3 files", "Changed 3 files" when operations differ). */
function titleForChanges(changes: FileChange[]): string | undefined {
  if (changes.length === 0) return undefined;
  if (changes.length === 1) return changeTitle(changes[0]!.operation, basename(changes[0]!.path));
  const op = fileChangesOperation(changes);
  const verb =
    op === 'create' ? 'Created' : op === 'delete' ? 'Deleted' : op === 'rename' ? 'Renamed' : op === 'edit' ? 'Edited' : 'Changed';
  return `${verb} ${changes.length} files`;
}

/**
 * Parse a codex apply_patch envelope (V4A) into a git-style unified diff.
 *
 * V4A marks sections with `*** Add|Update|Delete File: <path>` (and an optional
 * `*** Move to: <path>` rename) wrapping `@@ <context>` hints and ` `/`+`/`-`
 * body lines — but no line-number ranges. We rewrite each section into
 * `diff --git`/`--- `/`+++ ` headers so the client keeps per-file boundaries for
 * a multi-file patch and renders create/delete/rename honestly, instead of the
 * old behaviour that dropped every `*** ` line and merged files into one blob.
 * This is the event-time diff carried in the tool call — never rebuilt from
 * later Git state.
 */
function parseApplyPatch(input: string): {
  path?: string;
  diff?: string;
  op?: ApplyPatchOp;
  fileChanges?: FileChange[];
} {
  const lines = input.split('\n');
  const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
  const out: string[] = [];
  const changes: FileChange[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const m = header.exec(line);
    if (!m?.[1] || !m[2]) {
      i++;
      continue;
    }
    const op = m[1].toLowerCase() as ApplyPatchOp;
    const path = m[2].trim();
    i++;
    let newPath = path;
    const move = /^\*\*\* Move to: (.+)$/.exec(lines[i] ?? '');
    if (move?.[1]) {
      newPath = move[1].trim();
      i++;
    }
    const body: string[] = [];
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (header.test(next) || /^\*\*\* (?:End|Begin) Patch/.test(next)) break;
      if (!next.startsWith('*** ')) body.push(next);
      i++;
    }
    const renamed = op !== 'delete' && newPath !== path;
    // Per-file git-style header. Absolute paths keep their leading slash without doubling it.
    const section: string[] = [`diff --git ${gitDiffPath('a', path)} ${gitDiffPath('b', newPath)}`];
    if (op === 'add') {
      section.push('new file', '--- /dev/null', `+++ ${gitDiffPath('b', newPath)}`);
    } else if (op === 'delete') {
      section.push('deleted file', `--- ${gitDiffPath('a', path)}`, '+++ /dev/null');
    } else {
      if (renamed) section.push(`rename from ${path}`, `rename to ${newPath}`);
      section.push(`--- ${gitDiffPath('a', path)}`, `+++ ${gitDiffPath('b', newPath)}`);
    }
    for (const b of body) section.push(b);
    out.push(...section);
    const { additions, deletions } = summarizeDiff(section.join('\n'));
    const change: FileChange = {
      path: op === 'delete' ? path : newPath,
      operation: op === 'add' ? 'create' : op === 'delete' ? 'delete' : renamed ? 'rename' : 'edit',
      diff: section.join('\n'),
      additions,
      deletions,
    };
    if (renamed) change.previousPath = path;
    changes.push(change);
  }
  const result: { path?: string; diff?: string; op?: ApplyPatchOp; fileChanges?: FileChange[] } = {};
  const first = changes[0];
  if (first) {
    result.path = first.path;
    result.op = first.operation === 'create' ? 'add' : first.operation === 'delete' ? 'delete' : 'update';
    result.fileChanges = changes;
  }
  const diff = out.join('\n').trim();
  if (diff) result.diff = diff;
  return result;
}

function sanitizeFileName(name: string): string {
  let base = basename(String(name)).replace(/[^\w.\- ]+/g, '_').trim();
  if (!base || base === '.' || base === '..') base = 'file';
  if (base.length > 200) {
    const ext = extname(base).slice(0, 20);
    base = base.slice(0, 200 - ext.length) + ext;
  }
  return base;
}

function statSafe(p: string) {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}

const HISTORY_SOURCE_REWRITE_PREFIX_BYTES = 1024;

/** Bytes read per capture chunk. Peak resident bytes are one chunk plus the held partial record
 *  (itself bounded by {@link HISTORY_SNAPSHOT_MAX_RECORD_BYTES}) — never the whole rollout, its
 *  UTF-8 string, and the array `String.split` builds from it. */
const HISTORY_SNAPSHOT_CHUNK_BYTES = 1 << 20;

// Keep eager Observe baselines and sinks that can retain whole messages at
// 256 MiB. Native paging and the rolling tail both stream a joined rollout
// under the same time, record and memory guards, up to 1 GiB in total.
const HISTORY_SNAPSHOT_MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const HISTORY_STREAM_MAX_SOURCE_BYTES = 1024 * 1024 * 1024;

/** Substring every line that can enrich a tool result must contain.
 *
 *  {@link accumulateEnrich} ignores any line whose `payload.call_id` is absent, so a line without
 *  this substring cannot contribute — and skipping its `JSON.parse` keeps the enrichment pass a
 *  string scan over the ~90% of a rollout that is message/reasoning text. The rollout is written by
 *  serde_json, which never escapes ASCII key characters, so the key is always literal here. */
const CODEX_ENRICH_LINE_MARKER = 'call_id';

/** Hard ceiling on one newline-delimited record, in UTF-8 BYTES.
 *
 *  Aligned with the broker's per-entry encoded budget, which is itself a byte budget: a single
 *  record larger than the whole paging-cache entry cannot produce a servable snapshot, so refusing
 *  it here is not a new policy — it is the same budget applied before a record without a newline
 *  could otherwise hold the entire source resident as the held remainder. Bytes, not UTF-16 code
 *  units: a CJK-heavy record is three bytes per code unit, and a code-unit ceiling would have
 *  admitted ~96 MiB of source under a "32 MiB" claim. */
const HISTORY_SNAPSHOT_MAX_RECORD_BYTES = 32 * 1024 * 1024;

// Bound distinct enriched calls independently of the normalized row count.
const HISTORY_SNAPSHOT_MAX_ENRICH_ENTRIES = 50_000;

/** Hard ceiling on UTF-8 bytes the enrichment map RETAINS (names, paths, titles, diff bodies).
 *
 *  Measured on what {@link accumulateEnrich} keeps, not on the size of the lines it read: tool
 *  OUTPUT lines carry a `call_id` but retain only a duration, and must not count against the
 *  snapshot. Aligned with the per-entry encoded budget — retained diffs are embedded into mapped
 *  messages, so more retained bytes than the cache entry can hold cannot produce a snapshot.
 *  UTF-8 bytes on purpose, matching how the broker's budget counts: a code-unit measure undercounts
 *  CJK-heavy diffs threefold. */
const HISTORY_SNAPSHOT_MAX_ENRICH_BYTES = 32 * 1024 * 1024;

/** Live-tail ceilings on the same retained enrichment, measured with the same
 *  {@link enrichEntryBytes}.
 *
 *  A history read is a bounded pass over one file and can refuse; an observe
 *  connection runs for as long as the session is open, so it evicts instead.
 *  Both ceilings apply — entries alone would not bound a few very large diffs,
 *  and bytes alone would not bound very many tiny calls. */
const CODEX_LIVE_ENRICH_MAX_ENTRIES = 4_096;
const CODEX_LIVE_ENRICH_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The enrichment map plus its byte accounting, in one place.
 *
 * Both readers measure retention identically — with {@link enrichEntryBytes} and
 * nothing else. They differ only in what they do at the ceiling: a bounded
 * history pass refuses the snapshot, while a connection that stays open for the
 * life of a session evicts its oldest calls instead.
 *
 * The per-key tally is what keeps this incremental: accumulating one record
 * re-measures exactly the entry that record touched, never the whole map.
 */
export class CodexEnrichStore {
  /** The map itself, for the mappers that consume it. */
  readonly entries = new Map<string, CodexEnrich>();
  private readonly entryBytes = new Map<string, number>();
  private total = 0;

  /** UTF-8 bytes currently retained across every entry. */
  get retainedBytes(): number {
    return this.total;
  }

  /** Number of retained calls. */
  get size(): number {
    return this.entries.size;
  }

  /** Forgets one call's detail, with its bytes. */
  delete(key: string): void {
    if (!this.entries.delete(key)) return;
    this.total -= this.entryBytes.get(key) ?? 0;
    this.entryBytes.delete(key);
  }

  /** An independent copy: entries are copied (accumulation mutates them in place), in the same
   *  order, which is the eviction order. */
  clone(): CodexEnrichStore {
    const copy = new CodexEnrichStore();
    for (const [key, entry] of this.entries) {
      copy.entries.set(key, { ...entry, ...(entry.fileChanges ? { fileChanges: [...entry.fileChanges] } : {}) });
      copy.entryBytes.set(key, this.entryBytes.get(key) ?? enrichEntryBytes(entry));
    }
    copy.total = this.total;
    return copy;
  }

  /** Accumulates one record, re-measuring only the entry it touched. */
  accumulate(ln: unknown): void {
    const rawId = (ln as { payload?: { call_id?: unknown } })?.payload?.call_id;
    accumulateEnrich(ln, this.entries);
    if (rawId == null) return; // not call-scoped; accumulateEnrich retained nothing
    const key = String(rawId);
    const measured = enrichEntryBytes(this.entries.get(key));
    this.total += measured - (this.entryBytes.get(key) ?? 0);
    this.entryBytes.set(key, measured);
  }

  /**
   * Evicts oldest-call-first until both ceilings hold.
   *
   * `keep` is the call just enriched: its own output is still to come, so
   * evicting it would drop detail that was about to be used. Eviction costs
   * only enrichment — an output whose call was evicted still renders from its
   * own canonical fields.
   *
   * `keep` is SKIPPED, never a stopping condition. Returning the moment the
   * oldest key happened to be the protected one left every newer entry retained
   * and both ceilings broken — with `maxEntries: 1, maxBytes: 100` and the
   * oldest key protected, the store kept two entries and 8,264 bytes and called
   * itself bounded (H1c round 3, finding 2). This method is the only thing
   * bounding enrichment on the bounded-tail capture path, so a bound it does not
   * actually reach is the whole of that path's memory guarantee.
   *
   * Skipping is O(1): the iterator is restarted per eviction and can pass over
   * at most the one protected key before reaching an evictable one.
   */
  evictUntilWithin(maxEntries: number, maxBytes: number, keep?: string): void {
    while (this.entries.size > maxEntries || this.total > maxBytes) {
      let evicted: string | undefined;
      for (const key of this.entries.keys()) {
        if (key === keep) continue;
        evicted = key;
        break;
      }
      if (evicted === undefined) break; // only the protected entry is left
      this.entries.delete(evicted);
      this.total -= this.entryBytes.get(evicted) ?? 0;
      this.entryBytes.delete(evicted);
    }
    // The protected entry may outlive `maxEntries` — that is the documented
    // exception, and dropping the record this pass just read would defeat the
    // point of protecting it. It may not simply outlive `maxBytes` either:
    // `retainedBytes` is a fact the capture path reports, so when the survivor
    // alone is over the byte ceiling its retained strings are shortened until
    // the ceiling holds.
    if (this.total > maxBytes && keep !== undefined) this.clipEntryWithin(keep, maxBytes);
  }

  /**
   * Shortens one entry's retained strings until it honours [maxBytes].
   *
   * Re-measured through {@link enrichEntryBytes} — the same function both
   * ceilings are stated in — so the accounting stays exact rather than
   * approximately exact. The entry object is mutated in place, never re-`set`,
   * so its Map insertion position (which is the eviction order) is preserved.
   *
   * An entry that cannot fit even with every string gone is kept in that
   * irreducible form rather than deleted. Two rules meet here and neither is
   * negotiable: the call currently being enriched must survive any ceiling (its
   * own output has not been read yet), and retention must be bounded. Both hold,
   * because what is left is {@link enrichEntryBytes}'s fixed-field allowance —
   * a CONSTANT, with no retained string behind it and nothing further to give
   * up. `retainedBytes` still reports it exactly, so a caller comparing against
   * its ceiling sees the truth rather than a rounded-down claim.
   */
  private clipEntryWithin(key: string, maxBytes: number): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    const remeasure = (): number => {
      const measured = enrichEntryBytes(entry);
      this.total += measured - (this.entryBytes.get(key) ?? 0);
      this.entryBytes.set(key, measured);
      return measured;
    };
    if (remeasure() <= maxBytes) return;
    // Structured file changes cannot be honestly halved; the flat strings can.
    if (entry.fileChanges?.length) {
      delete entry.fileChanges;
      if (remeasure() <= maxBytes) return;
    }
    const ordered = [...CLIPPABLE_ENRICH_FIELDS].sort(
      (left, right) => utf8Length(entry[right]) - utf8Length(entry[left]),
    );
    for (const field of ordered) {
      const value = entry[field];
      if (typeof value !== 'string' || value.length === 0) continue;
      const excess = remeasure() - maxBytes;
      if (excess <= 0) return;
      // Every character removed frees at least one UTF-8 byte.
      const keepChars = Math.max(0, value.length - excess);
      if (keepChars === 0) delete entry[field];
      else entry[field] = clipEnrichChars(value, keepChars);
    }
    // Nothing retained is left to give up. The irreducible entry stays, and
    // `remeasure` has already made `retainedBytes` report exactly what it costs.
    remeasure();
  }
}

/** Retained {@link CodexEnrich} strings, shortest-lived detail first when clipped. */
const CLIPPABLE_ENRICH_FIELDS = [
  'diff',
  'stdout',
  'stderr',
  'command',
  'title',
  'path',
  'cwd',
  'name',
  'agentType',
] as const;

const utf8Length = (value: string | undefined | null): number =>
  value == null ? 0 : Buffer.byteLength(value);

/** Approximate retained size of one enrichment entry, in UTF-8 bytes.
 *
 *  Must charge EVERY string the entry retains. A field that is kept but not
 *  counted here is a hole straight through {@link HISTORY_SNAPSHOT_MAX_ENRICH_BYTES}
 *  and through the live map's own ceiling, both of which measure with this
 *  function and nothing else. */
export function enrichEntryBytes(entry: CodexEnrich | undefined): number {
  if (!entry) return 0;
  let bytes = 32; // fixed fields (numbers, flags)
  bytes += utf8Length(entry.name) + utf8Length(entry.path)
    + utf8Length(entry.title) + utf8Length(entry.diff) + utf8Length(entry.agentType)
    + utf8Length(entry.command) + utf8Length(entry.cwd)
    + utf8Length(entry.stdout) + utf8Length(entry.stderr);
  for (const change of entry.fileChanges ?? []) {
    bytes += utf8Length(change.path) + utf8Length(change.previousPath) + utf8Length(change.diff) + 16;
  }
  return bytes;
}

type ScanOutcome = {
  /** End position of the scan in the file — equals the requested size on a complete pass. */
  bytes: number;
  /** SHA-256 over exactly the bytes read this pass (from `startOffset` to `bytes`). */
  digest: Buffer;
  /** A record exceeded {@link HISTORY_SNAPSHOT_MAX_RECORD_BYTES}. Terminal. */
  recordOverflow: boolean;
  /** Oversized records passed over instead, when the caller allowed skipping. */
  skippedRecords: number;
  /** Record index the next appended record would take — the scan's line-count watermark. */
  nextRecordIndex: number;
  /** True when the scan ended exactly at a newline, so a later pass may resume at `bytes`.
   *  A final record with no trailing newline (or a discarded oversized tail) is a torn
   *  boundary: resuming there would read the rest of that line as a new record and shift
   *  every later index. */
  endedAtRecordBoundary: boolean;
};

// The broker also charges its cursor metadata against this same 32 MiB.
// Keep the independent record, enrichment and per-page ceilings in force.
const CODEX_HISTORY_READER_MAX_BYTES = 32 * 1024 * 1024;
const CODEX_HISTORY_READER_MAX_RECORDS = 250_000;
const CODEX_HISTORY_READER_MAX_CALL_IDS = 50_000;
const CODEX_HISTORY_READER_MAX_CALL_REFS = 250_000;
const CODEX_HISTORY_READER_MAX_CALL_REFS_PER_ID = 64;

/** One requested page may decode at most this much native/normalized content. */
const CODEX_HISTORY_PAGE_MAX_BYTES = 16 * 1024 * 1024;
const CODEX_HISTORY_PAGE_MAX_RECORDS = 4_096;

type CodexHistoryDescriptor =
  | { kind: 'inline'; json: string }
  | {
      kind: 'native';
      record: number;
      type: AgentMessage['type'];
      typeOrdinal: number;
      templateJson: string;
    };

// These rows are completely determined by a record and its captured call
// references. Store just (record, type) in one array slot. In particular,
// command lines can appear four times across two titles and two semantics.
const CODEX_REPLAY_TYPES = ['tool-call', 'tool-result', 'token-count', 'metadata-update'] as const;
type CodexHistoryLocation = CodexHistoryDescriptor | number;
type CodexHistoryRecord = { type?: string; payload?: { type?: string; item?: { type?: string } } };

function codexHistoryLocation(
  message: AgentMessage,
  record: number,
  typeOrdinal: number,
  source: CodexHistoryRecord,
  recordBytes: number,
): CodexHistoryLocation {
  if (typeOrdinal === 0) {
    const payload = source.payload;
    if ((message.type === 'tool-call' || message.type === 'tool-result')
      && (source.type === 'response_item' || payload?.item?.type === 'CommandExecution')) {
      return record * CODEX_REPLAY_TYPES.length + CODEX_REPLAY_TYPES.indexOf(message.type);
    }
    // A usage reading is small even if the surrounding native event is
    // huge. Keep those outliers inline so a page cannot exhaust its read
    // budget just retrieving usage.
    if ((message.type === 'token-count' || message.type === 'metadata-update')
      && payload?.type === 'token_count' && recordBytes <= 8 * 1024) {
      return record * CODEX_REPLAY_TYPES.length + CODEX_REPLAY_TYPES.indexOf(message.type);
    }
  }
  // Retain the captured key and turn for text, and the full state for rows
  // whose value depends on earlier records or live published identities.
  return CODEX_HISTORY_NATIVE_TYPES.has(message.type)
    ? { kind: 'native', record, type: message.type, typeOrdinal, templateJson: codexHistoryMessageTemplate(message) }
    : { kind: 'inline', json: JSON.stringify(message) };
}

const CODEX_HISTORY_NATIVE_TYPES = new Set<AgentMessage['type']>([
  'model-output',
  'thinking',
  'user-message',
  'tool-call',
  'tool-result',
]);

/** Remove source-backed bodies while retaining exact identity/state metadata. */
function codexHistoryMessageTemplate(message: AgentMessage): string {
  const copy = { ...message } as Record<string, unknown>;
  delete copy.text;
  delete copy.result;
  delete copy.diff;
  delete copy.fileChanges;
  delete copy.args;
  return JSON.stringify(copy);
}

class CodexHistoryPageReaderBuilder {
  private readonly descriptors: CodexHistoryLocation[] = [];
  private readonly nativeIndexBytes: number;
  private descriptorBytes = 0;
  private overflowed = false;

  constructor(
    private readonly rollout: CodexThreadRollout,
    private readonly size: number,
    private readonly dev: number,
    private readonly ino: number,
    private readonly mtimeMs: number,
    private readonly ctimeMs: number,
    private readonly prefix: Buffer,
    private readonly recordStarts: readonly number[],
    private readonly recordEnds: readonly number[],
    private readonly callRecords: ReadonlyMap<string, readonly number[]>,
    private readonly beforePageRecordReads?: () => void,
  ) {
    let callBytes = 0;
    for (const [id, records] of callRecords) {
      callBytes += Buffer.byteLength(id, 'utf8') + 64 + records.length * 4;
    }
    // Two Uint32 offset arrays, compact call references, the rewrite prefix,
    // and fixed path/identity/collection overhead. This intentionally
    // overcounts the retained native reader rather than treating JS objects as
    // free.
    this.nativeIndexBytes =
      recordStarts.length * 8
      + callBytes
      + prefix.byteLength
      + [rollout, ...rollout.earlier].reduce((sum, { path }) => sum + Buffer.byteLength(path, 'utf8'), 0)
      + 512;
  }

  get exceededBudget(): boolean {
    return this.overflowed;
  }

  register(
    message: AgentMessage,
    record: number,
    typeOrdinal: number,
    source: CodexHistoryRecord,
  ): number | undefined {
    if (this.overflowed) return undefined;
    const descriptor = codexHistoryLocation(
      message, record, typeOrdinal, source, this.recordEnds[record]! - this.recordStarts[record]!,
    );
    // Include array growth as well as the numeric slot.
    this.descriptorBytes += typeof descriptor === 'number'
      ? 16
      : descriptor.kind === 'inline'
        ? Buffer.byteLength(descriptor.json, 'utf8') + 64
        : Buffer.byteLength(descriptor.templateJson, 'utf8') + 96;
    if (
      this.descriptors.length >= CODEX_HISTORY_READER_MAX_RECORDS
      || this.retainedBytesEstimate() > CODEX_HISTORY_READER_MAX_BYTES
    ) {
      this.overflowed = true;
      return undefined;
    }
    const location = this.descriptors.length;
    this.descriptors.push(descriptor);
    return location;
  }

  private retainedBytesEstimate(): number {
    return this.descriptorBytes + this.nativeIndexBytes;
  }

  finish(identity: HistorySourceIdentity): HistorySnapshotPageReader | undefined {
    if (this.overflowed) return undefined;
    const retainedBytes = this.retainedBytesEstimate();
    if (retainedBytes > CODEX_HISTORY_READER_MAX_BYTES) return undefined;
    const compactCallRecords = new Map<string, Uint32Array>();
    for (const [id, records] of this.callRecords) {
      compactCallRecords.set(id, Uint32Array.from(records));
    }
    return new CodexHistoryPageReader({
      rollout: this.rollout,
      size: this.size,
      dev: this.dev,
      ino: this.ino,
      mtimeMs: this.mtimeMs,
      ctimeMs: this.ctimeMs,
      prefix: Buffer.from(this.prefix),
      identity: Object.freeze({ ...identity }),
      recordStarts: Uint32Array.from(this.recordStarts),
      recordEnds: Uint32Array.from(this.recordEnds),
      callRecords: compactCallRecords,
      descriptors: this.descriptors,
      retainedBytes,
      beforePageRecordReads: this.beforePageRecordReads,
    });
  }
}

type CodexHistoryRecordRead =
  | { kind: 'record'; raw: string }
  | { kind: 'resource-limit' }
  | { kind: 'source-changed' };

class CodexHistoryPageReader implements HistorySnapshotPageReader {
  readonly retainedBytes: number;
  private readonly rollout: CodexThreadRollout;
  private readonly size: number;
  private readonly dev: number;
  private readonly ino: number;
  private readonly mtimeMs: number;
  private readonly ctimeMs: number;
  private readonly prefix: Buffer;
  private readonly identity: Readonly<HistorySourceIdentity>;
  private readonly recordStarts: Uint32Array;
  private readonly recordEnds: Uint32Array;
  private readonly callRecords: ReadonlyMap<string, Uint32Array>;
  private readonly descriptors: readonly CodexHistoryLocation[];
  private readonly beforePageRecordReads?: () => void;

  constructor(parts: {
    rollout: CodexThreadRollout;
    size: number;
    dev: number;
    ino: number;
    mtimeMs: number;
    ctimeMs: number;
    prefix: Buffer;
    identity: Readonly<HistorySourceIdentity>;
    recordStarts: Uint32Array;
    recordEnds: Uint32Array;
    callRecords: ReadonlyMap<string, Uint32Array>;
    descriptors: readonly CodexHistoryLocation[];
    retainedBytes: number;
    beforePageRecordReads?: () => void;
  }) {
    this.rollout = parts.rollout;
    this.size = parts.size;
    this.dev = parts.dev;
    this.ino = parts.ino;
    this.mtimeMs = parts.mtimeMs;
    this.ctimeMs = parts.ctimeMs;
    this.prefix = parts.prefix;
    this.identity = parts.identity;
    this.recordStarts = parts.recordStarts;
    this.recordEnds = parts.recordEnds;
    this.callRecords = parts.callRecords;
    this.descriptors = parts.descriptors;
    this.retainedBytes = parts.retainedBytes;
    this.beforePageRecordReads = parts.beforePageRecordReads;
  }

  read(
    locations: readonly number[],
  ): HistorySnapshotPageRead | HistorySnapshotRefusal | undefined {
    if (locations.length > CODEX_HISTORY_PAGE_MAX_RECORDS) {
      return { refusal: 'resource-limit' };
    }
    let source: CodexRolloutSource | undefined;
    try {
      source = CodexRolloutSource.open(this.rollout);
      const opened = source;
      const before = source.stat();
      if (
        before.dev !== this.dev
        || before.ino !== this.ino
        || before.size < this.size
        || (
          before.size === this.size
          && (
            before.mtimeMs !== this.mtimeMs
            || before.ctimeMs !== this.ctimeMs
          )
        )
      ) return undefined;
      const prefixNow = Buffer.alloc(this.prefix.length);
      const prefixBytes = this.prefix.length > 0
        ? source.read(prefixNow, 0, prefixNow.length, 0)
        : 0;
      if (
        prefixBytes !== this.prefix.length
        || !prefixNow.equals(this.prefix)
      ) return undefined;

      const rawByRecord = new Map<number, string>();
      let bytesRead = prefixBytes;
      let recordsRead = 0;
      const readRecord = (record: number): CodexHistoryRecordRead => {
        const cached = rawByRecord.get(record);
        if (cached !== undefined) return { kind: 'record', raw: cached };
        const start = this.recordStarts[record];
        const end = this.recordEnds[record];
        if (start === undefined || end === undefined || end < start) {
          return { kind: 'source-changed' };
        }
        const length = end - start;
        if (
          length > HISTORY_SNAPSHOT_MAX_RECORD_BYTES
          || bytesRead + length > CODEX_HISTORY_PAGE_MAX_BYTES
          || recordsRead >= CODEX_HISTORY_PAGE_MAX_RECORDS
        ) return { kind: 'resource-limit' };
        const buf = Buffer.alloc(length);
        if (length > 0 && opened.read(buf, 0, length, start) !== length) {
          return { kind: 'source-changed' };
        }
        const raw = buf.toString('utf8');
        rawByRecord.set(record, raw);
        bytesRead += length;
        recordsRead += 1;
        return { kind: 'record', raw };
      };

      const requested = locations.map((location): CodexHistoryDescriptor | undefined => {
        if (!Number.isSafeInteger(location) || location < 0) return undefined;
        const saved = this.descriptors[location];
        if (typeof saved !== 'number') return saved;
        return {
          kind: 'native',
          record: Math.floor(saved / CODEX_REPLAY_TYPES.length),
          type: CODEX_REPLAY_TYPES[saved % CODEX_REPLAY_TYPES.length]!,
          typeOrdinal: 0,
          templateJson: '{}',
        };
      });
      if (requested.some((descriptor) => descriptor === undefined)) {
        return undefined;
      }

      const targetRecords = new Set<number>();
      for (const descriptor of requested) {
        if (descriptor?.kind === 'native') {
          targetRecords.add(descriptor.record);
          // Only assistant text uses lookahead to recover its native identity.
          if (descriptor.type === 'model-output' && descriptor.record + 1 < this.recordStarts.length) {
            targetRecords.add(descriptor.record + 1);
          }
        }
      }
      this.beforePageRecordReads?.();
      for (const record of targetRecords) {
        const result = readRecord(record);
        if (result.kind === 'resource-limit') return { refusal: 'resource-limit' };
        if (result.kind === 'source-changed') return undefined;
      }

      const neededCalls = new Set<string>();
      for (const descriptor of requested) {
        if (descriptor?.kind !== 'native') continue;
        const record = parseLineOrNull(rawByRecord.get(descriptor.record) ?? '');
        const callId = record?.payload?.call_id;
        if (callId != null) neededCalls.add(String(callId));
      }
      const enrich = new Map<string, CodexEnrich>();
      for (const callId of neededCalls) {
        for (const record of this.callRecords.get(callId) ?? []) {
          const result = readRecord(record);
          if (result.kind === 'resource-limit') return { refusal: 'resource-limit' };
          if (result.kind === 'source-changed') return undefined;
          const parsed = parseLineOrNull(result.raw);
          if (parsed) accumulateEnrich(parsed, enrich);
        }
      }

      const mappedByRecord = new Map<number, AgentMessage[]>();
      const resolveNative = (
        descriptor: Extract<CodexHistoryDescriptor, { kind: 'native' }>,
      ): AgentMessage | undefined => {
        let mapped = mappedByRecord.get(descriptor.record);
        if (!mapped) {
          const record = parseLineOrNull(rawByRecord.get(descriptor.record) ?? '');
          if (!record) return undefined;
          const next = parseLineOrNull(
            rawByRecord.get(descriptor.record + 1) ?? '',
          );
          mapped = mapLine(
            record,
            descriptor.record,
            enrich,
            new CodexRuntimeTracker(),
            next,
          );
          mappedByRecord.set(descriptor.record, mapped);
        }
        const candidate = mapped
          .filter((message) => message.type === descriptor.type)
          [descriptor.typeOrdinal];
        if (!candidate) return undefined;
        return {
          ...candidate,
          ...JSON.parse(descriptor.templateJson),
        } as AgentMessage;
      };

      const messages: AgentMessage[] = [];
      let encodedBytes = 0;
      for (const descriptor of requested) {
        const message = descriptor!.kind === 'inline'
          ? JSON.parse(descriptor!.json) as AgentMessage
          : resolveNative(descriptor!);
        if (!message) return undefined;
        encodedBytes += Buffer.byteLength(JSON.stringify(message), 'utf8');
        if (encodedBytes > CODEX_HISTORY_PAGE_MAX_BYTES) {
          return { refusal: 'resource-limit' };
        }
        messages.push(message);
      }

      const after = source.stat();
      if (
        after.dev !== this.dev
        || after.ino !== this.ino
        || after.size < this.size
        || (
          after.size === this.size
          && (
            after.mtimeMs !== this.mtimeMs
            || after.ctimeMs !== this.ctimeMs
          )
        )
      ) return undefined;
      return {
        identity: { ...this.identity },
        messages,
        work: { recordsRead, bytesRead },
      };
    } catch (error) {
      return error instanceof RangeError
        ? { refusal: 'resource-limit' }
        : undefined;
    } finally {
      source?.close();
    }
  }
}

/**
 * Read every newline-delimited record inside a captured byte boundary, in order.
 *
 * Chunked by construction: at most one chunk plus one bounded partial record is resident,
 * whatever the file size. Record boundaries are found in the BYTE domain — `0x0A` never occurs
 * inside a UTF-8 multibyte sequence — and the per-record ceiling is enforced on raw bytes BEFORE
 * a record is copied or decoded, so an oversized record aborts the scan without ever being
 * materialized, and the ceiling means exactly what the broker's byte budget means regardless of
 * how many bytes each character encodes to. Every byte consumed is folded into the returned
 * digest, so a caller running two passes can prove they observed the same content, not merely the
 * same length. `onLine` returning false stops the scan early (sink budget exhausted).
 *
 * `skipOversizedRecords` turns that abort into a skip, for a caller that retains only a bounded
 * newest window. Such a record could never fit that window anyway, so refusing the whole source
 * over it costs the client every OTHER message for no benefit. The skip is decided purely from
 * byte lengths, so both passes skip exactly the same records and their record indices, digests and
 * boundaries stay aligned.
 *
 * Written as a generator so the scan can suspend after each chunk without the chunking, skip
 * decisions, digest folding or record indexing living anywhere but here. {@link scanFileLinesAsync}
 * resumes it from the event loop; a second copy of this logic would be a second place for the two
 * capture passes to disagree about which records they skipped.
 */
function* scanFileLineChunks(
  source: CodexRolloutSource,
  size: number,
  onLine: (
    raw: string,
    start: number,
    end: number,
    index: number,
  ) => boolean,
  options: {
    skipOversizedRecords?: boolean;
    /** Resume a prior complete pass: read from this byte (a record boundary), not from 0. */
    startOffset?: number;
    /** Record index of the first record at `startOffset`, so indices stay file-absolute. */
    startRecordIndex?: number;
  } = {},
): Generator<void, ScanOutcome, void> {
  const skipOversized = options.skipOversizedRecords === true;
  const startOffset = options.startOffset ?? 0;
  const chunk = Buffer.alloc(
    Math.min(HISTORY_SNAPSHOT_CHUNK_BYTES, Math.max(size - startOffset, 1)),
  );
  const digest = createHash('sha256');
  /** Byte segments of the current partial record, copied out of the reused chunk buffer. */
  let heldParts: Buffer[] = [];
  let heldBytes = 0;
  let read = startOffset;
  let recordStart = startOffset;
  let recordIndex = options.startRecordIndex ?? 0;
  let skipped = 0;
  /** Inside an oversized record: consume to its newline without retaining it. */
  let discarding = false;
  const outcome = (recordOverflow: boolean): ScanOutcome => ({
    bytes: read,
    digest: digest.digest(),
    recordOverflow,
    skippedRecords: skipped,
    nextRecordIndex: recordIndex,
    endedAtRecordBoundary: heldBytes === 0 && !discarding,
  });
  let firstChunk = true;
  while (read < size) {
    // Suspend BEFORE every chunk after the first. One chunk is 1 MiB of reading, newline scanning
    // and per-record work — low tens of milliseconds — so the longest slice this scan imposes on
    // the event loop is one chunk plus the unavoidable parse of one bounded record, whatever the
    // source size (H1c round 3, finding 4).
    if (!firstChunk) yield;
    firstChunk = false;
    const n = source.read(chunk, 0, Math.min(chunk.length, size - read), read);
    if (n <= 0) break;
    read += n;
    const view = chunk.subarray(0, n);
    digest.update(view);
    let cursor = 0;
    let nl: number;
    while ((nl = view.indexOf(0x0a, cursor)) !== -1) {
      const segment = view.subarray(cursor, nl);
      cursor = nl + 1;
      const recordEnd = read - n + nl;
      if (discarding) {
        discarding = false;
        heldParts = [];
        heldBytes = 0;
        recordIndex += 1;
        recordStart = recordEnd + 1;
        continue;
      }
      if (heldBytes + segment.length > HISTORY_SNAPSHOT_MAX_RECORD_BYTES) {
        if (!skipOversized) return outcome(true);
        heldParts = [];
        heldBytes = 0;
        skipped += 1;
        recordIndex += 1;
        recordStart = recordEnd + 1;
        continue;
      }
      // Decoded from the record's exact byte range, so a multibyte sequence split across chunk
      // reads reassembles correctly; record boundaries are always sequence boundaries.
      const raw = heldParts.length === 0
        ? segment.toString('utf8')
        : Buffer.concat([...heldParts, segment]).toString('utf8');
      heldParts = [];
      heldBytes = 0;
      if (!onLine(raw, recordStart, recordEnd, recordIndex++)) {
        return outcome(false);
      }
      recordStart = recordEnd + 1;
    }
    const remainder = view.subarray(cursor);
    if (remainder.length > 0 && !discarding) {
      if (heldBytes + remainder.length > HISTORY_SNAPSHOT_MAX_RECORD_BYTES) {
        if (!skipOversized) return outcome(true);
        discarding = true;
        skipped += 1;
        heldParts = [];
        heldBytes = 0;
      } else {
        heldParts.push(Buffer.from(remainder));
        heldBytes += remainder.length;
      }
    }
  }
  // A final record with no trailing newline is still a record, exactly as `splitRolloutLines`
  // treated it — and a trailing empty segment still is not.
  if (heldBytes > 0 && !discarding) {
    onLine(
      Buffer.concat(heldParts).toString('utf8'),
      recordStart,
      size,
      recordIndex,
    );
  }
  return outcome(false);
}

/** One turn of the event loop, so pending I/O and other sockets are serviced between chunks. */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

/**
 * Drive {@link scanFileLineChunks} from the event loop.
 *
 * The two capture passes were a fully synchronous `readSync` loop over a source admitted up to
 * 1 GiB, run TWICE. At realistic throughput that is tens of seconds in which the broker services
 * nothing — one client's attach froze every other client's session (H1c round 3, finding 4).
 * Resuming the scan through `setImmediate` costs microseconds per chunk and makes the wall clock,
 * not the event loop, the thing a large source spends.
 *
 * KNOWN RESIDUAL (round 4, not fixed here). The slice between yields is bounded by CHUNK BYTES, not
 * by CPU work, and the two are not proportional. Review measured 118 ms heartbeat gaps on a 16 MiB
 * fixture of very small records (per-record overhead dominates, ~2,000 parses per chunk) and 94 ms
 * on a single 24 MiB record (one unavoidable parse). Both are inside the 250 ms regression limit and
 * far below the pre-fix whole-file stall, but well above the ~16 ms typical slice. A future
 * hardening should yield on elapsed slice time or record count as well as chunk boundaries, so a
 * pathological record-size distribution cannot stretch one slice.
 */
async function scanFileLinesAsync(
  source: CodexRolloutSource,
  size: number,
  onLine: (raw: string, start: number, end: number, index: number) => boolean,
  options: {
    skipOversizedRecords?: boolean;
    deadline?: number;
    startOffset?: number;
    startRecordIndex?: number;
  } = {},
): Promise<ScanOutcome | 'timed-out'> {
  const scan = scanFileLineChunks(source, size, onLine, options);
  for (;;) {
    const step = scan.next();
    if (step.done) return step.value;
    if (options.deadline !== undefined && Date.now() > options.deadline) {
      scan.return(undefined as never);
      return 'timed-out';
    }
    await yieldToEventLoop();
  }
}

/**
 * Wall-clock budget for one capture across both passes.
 *
 * With the scan yielding, {@link HISTORY_STREAM_MAX_SOURCE_BYTES} no longer bounds anything a
 * user feels: a 1 GiB source no longer stalls the broker, it just takes a while for the one client
 * that asked. The cost that remains is an open descriptor and a CPU held for an unbounded time, so
 * the bound moves from bytes to seconds — which is what the byte ceiling was always a proxy for,
 * and a far better proxy on a fast disk than on a slow one. The byte ceiling is deliberately kept
 * as the cheap `fstat`-time pre-filter that refuses an absurd source before opening a single chunk.
 *
 * 30 seconds is several times the ~6 s a 200 MiB dense rollout measures at here, so no realistic
 * source reaches it. Exceeding it is a terminal `resource-limit`, not a retriable miss: the same
 * source will exceed it again, and a terminal answer keeps whatever window the client already holds
 * instead of retrying forever against a file that cannot be read in time.
 */
const HISTORY_TAIL_READ_MAX_ELAPSED_MS = 30_000;

/** Test-only seams for {@link captureFileHistoryInto}. Production passes nothing. */
export interface CaptureFileHistoryHooks {
  /** Runs after the identity stat and prefix are captured, before the enrichment pass. */
  beforeFirstPass?: () => void;
  /** Runs between the enrichment pass and the mapping pass. */
  betweenPasses?: () => void;
  /** Runs after page identity/prefix validation but before native records are read. */
  beforePageRecordReads?: () => void;
  /** Overrides {@link HISTORY_TAIL_READ_MAX_ELAPSED_MS} so the abort is deterministically testable. */
  maxElapsedMs?: number;
  /** Reports the byte range each capture pass actually read — O(delta) evidence for tests. */
  onScanRange?: (startOffset: number, endOffset: number) => void;
}

/**
 * Where a completed bounded-tail capture stopped, plus the mapping state frozen at that byte.
 *
 * Keyed by the sink instance the rows were streamed into: the state below is only meaningful
 * for continuing THAT sink, because the sink holds the corresponding retained window and
 * latest-wins projections. A different sink must pay a full scan, and a collected sink lets
 * this state be collected with it — the WeakMap is the lifecycle contract.
 */
type CodexTailCaptureResume = {
  /** `${dev}:${ino}` of the captured source. */
  sourceDevIno: string;
  /** Hash of the first {@link HISTORY_SOURCE_REWRITE_PREFIX_BYTES} (or fewer) bytes at capture. */
  rewriteToken: string;
  /** How many bytes that token covered, so a grown file recomputes over the same window. */
  prefixLength: number;
  /** Byte position the capture consumed to — always a record boundary. */
  size: number;
  /** Post-capture stat, so a same-size rewrite (mtime/ctime moved) invalidates the resume. */
  mtimeMs: number;
  ctimeMs: number;
  /** Record index the next appended record takes. */
  recordIndex: number;
  /** Cumulative oversized records skipped across the original capture and every resume. */
  skippedRecords: number;
  enrichStore: CodexEnrichStore;
  runtime: CodexRuntimeTracker;
  /** Calls still waiting for their result at `size`, folded alongside the mapping pass for the
   *  observe watermark (see {@link ActiveRolloutContext}). */
  pendingCalls: CodexEnrichStore;
  openTaskTurnId?: string;
};

const codexTailCaptureResumes = new WeakMap<HistorySnapshotSink, CodexTailCaptureResume>();

/**
 * Sinks this function has streamed any prefix into.
 *
 * A tail sink without usable resume state (a torn final record, a failed pass) must never be
 * scanned into from byte zero again — every retained row would be fed twice. Membership here
 * with no resume entry is answered with the retriable `undefined`, and the caller retries on
 * a fresh sink.
 */
const codexTailFedSinks = new WeakSet<HistorySnapshotSink>();

/**
 * Byte/record watermark of the newest completed bounded-tail capture per source.
 *
 * Sink-independent on purpose: {@link readObserveTailBaseline} consults it so an
 * over-ceiling observe tail can fix its boundary at the TRUE record count (and inherit
 * the enclosing turn) by scanning only the bytes appended since the last capture,
 * instead of falling back to the synthetic byte-based line base that keys the same
 * message differently live than a history read does.
 */
type CodexTailPosition = {
  rewriteToken: string;
  prefixLength: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  recordIndex: number;
  context: ActiveRolloutContext;
  openTaskTurnId?: string;
};

const CODEX_TAIL_POSITION_LIMIT = 8;
const codexTailPositions = new Map<string, CodexTailPosition>();

function storeCodexTailPosition(devIno: string, position: CodexTailPosition): void {
  codexTailPositions.delete(devIno);
  codexTailPositions.set(devIno, position);
  while (codexTailPositions.size > CODEX_TAIL_POSITION_LIMIT) {
    const oldest = codexTailPositions.keys().next().value;
    if (oldest === undefined) break;
    codexTailPositions.delete(oldest);
  }
}

function cloneActiveRolloutContext(context: ActiveRolloutContext): ActiveRolloutContext {
  return { runtime: context.runtime.clone(), pendingCalls: context.pendingCalls.clone() };
}

/** Hash the same prefix window a stored token covered, so growth cannot fake a rewrite. */
function prefixTokenOver(prefix: Buffer, prefixBytes: number, length: number): string {
  return createHash('sha256')
    .update(prefix.subarray(0, Math.min(prefixBytes, length)))
    .digest('base64url');
}

/** Whether a stored watermark still describes a pure append of the statted source. */
function codexTailWatermarkValid(
  stored: { size: number; mtimeMs: number; ctimeMs: number },
  stat: { size: number; mtimeMs: number; ctimeMs: number },
): boolean {
  if (stat.size < stored.size) return false;
  // A write that did not grow the file is a rewrite hazard, exactly as the capture's own
  // post-scan revalidation treats it.
  if (stat.size === stored.size && (stat.mtimeMs !== stored.mtimeMs || stat.ctimeMs !== stored.ctimeMs)) {
    return false;
  }
  return true;
}

/**
 * Stream one rollout prefix into [sink], and return the identity of exactly those bytes (H1b).
 *
 * ONE `fstat` on ONE open descriptor decides both halves: `appendPosition` is the size that was
 * read, and the messages are exactly the ones inside those bytes. A rollout the agent is still
 * appending to therefore yields a snapshot the broker can keep serving — the later bytes simply are
 * not in it — while a rewrite, compaction or truncation changes the prefix hash or shrinks the size
 * and still fails closed.
 *
 * Nothing whole-file is ever built, and nothing unbounded is retained before the sink's budget can
 * run: the held partial record, the enrichment entry count, and the bytes enrichment retains are
 * each capped, and exceeding any of them is the same typed resource refusal the sink's own budget
 * produces. `mapRollout` needs two things beyond the current line — the call-scoped enrichment map
 * and the NEXT record (assistant text resolves its native identity from the line that follows it) —
 * so this makes two chunked passes and holds exactly one record plus that one-line lookahead.
 *
 * An open descriptor does not freeze file CONTENT: the two passes can observe different bytes even
 * at one size. Three checks close the rewrite windows, each reported as retriable so the next
 * capture reads the settled content. Each pass digests exactly what it read and the digests must
 * match (a rewrite BETWEEN the passes pairs enrichment with the wrong messages otherwise); the
 * first {@link HISTORY_SOURCE_REWRITE_PREFIX_BYTES} are re-read afterwards and must still match the
 * prefix captured up front; and a write that moved mtime/ctime without growing the file is retried,
 * because a same-size rewrite BEFORE the first pass leaves both passes agreeing on rewritten bytes
 * under the pre-rewrite revision. A prefix-preserving append remains invisible throughout: both
 * passes stop at the captured boundary, and growth explains the metadata movement.
 */
export async function captureFileHistoryInto(
  from: string | CodexThreadRollout,
  sink: HistorySnapshotSink,
  published?: CodexPublishedIdentities,
  hooks?: CaptureFileHistoryHooks,
): Promise<HistorySnapshotCapture | HistorySnapshotRefusal | undefined> {
  const rollout = typeof from === 'string' ? new CodexThreadRollout(from) : from;
  let source: CodexRolloutSource | undefined;
  try {
    source = CodexRolloutSource.open(rollout);
    const stat = source.stat();
    const size = stat.size;
    const tailOnly = sink.readsBoundedTailOnly === true;
    // Decided from the stat, before a single byte is read.
    const wantsLocations = sink.acceptsLocations === true;
    const sourceCeiling = tailOnly || wantsLocations
      ? HISTORY_STREAM_MAX_SOURCE_BYTES
      : HISTORY_SNAPSHOT_MAX_SOURCE_BYTES;
    if (size > sourceCeiling) return { refusal: 'resource-limit' };
    // Both passes share ONE budget: the pair is what an attach waits on.
    const deadline = Date.now()
      + (hooks?.maxElapsedMs ?? HISTORY_TAIL_READ_MAX_ELAPSED_MS);

    const prefix = Buffer.alloc(Math.min(HISTORY_SOURCE_REWRITE_PREFIX_BYTES, size));
    const prefixBytes = prefix.length > 0 ? source.read(prefix, 0, prefix.length, 0) : 0;

    // Append-only continuation (H1d). A sink this function already streamed a prefix into may
    // come back for the bytes appended since: the resume state frozen for exactly that sink
    // proves where the prior pass stopped and what the mapper knew there, so both passes read
    // only [resume.size, size). Anything short of proof — a different file, a shrink, a prefix
    // rewrite, a same-size metadata move — is answered with the ordinary retriable `undefined`:
    // this sink already holds rows, so a full re-scan into it would double every one of them.
    const devIno = `${stat.dev}:${stat.ino}`;
    const resume = tailOnly ? codexTailCaptureResumes.get(sink) : undefined;
    if (resume) codexTailCaptureResumes.delete(sink);
    if (tailOnly && !resume && codexTailFedSinks.has(sink)) return undefined;
    if (tailOnly) codexTailFedSinks.add(sink);
    let startOffset = 0;
    let startRecordIndex = 0;
    let carriedSkips = 0;
    if (resume) {
      const appendOnly = resume.sourceDevIno === devIno
        && codexTailWatermarkValid(resume, stat)
        && prefixTokenOver(prefix, prefixBytes, resume.prefixLength) === resume.rewriteToken;
      if (!appendOnly) return undefined;
      startOffset = resume.size;
      startRecordIndex = resume.recordIndex;
      carriedSkips = resume.skippedRecords;
    }

    hooks?.beforeFirstPass?.();

    // Pass 1 — tool enrichment, under its own count and retained-byte ceilings.
    const recordStarts: number[] = [];
    const recordEnds: number[] = [];
    const callRecords = new Map<string, number[]>();
    let callRefCount = 0;
    let nativeIndexOverflow = false;
    const enrichStore = resume?.enrichStore ?? new CodexEnrichStore();
    const enrich = enrichStore.entries;
    let enrichOverflow = false;
    const enrichScan = await scanFileLinesAsync(source, size, (
      raw,
      start,
      end,
      recordIndex,
    ) => {
      if (wantsLocations) {
        if (
          recordIndex >= CODEX_HISTORY_READER_MAX_RECORDS
          || start > 0xffff_ffff
          || end > 0xffff_ffff
        ) {
          nativeIndexOverflow = true;
          return false;
        }
        recordStarts.push(start);
        recordEnds.push(end);
      }
      if (!raw.includes(CODEX_ENRICH_LINE_MARKER)) return true;
      const record = parseLineOrNull(raw);
      const id = record?.payload?.call_id;
      if (record == null || id == null) return true;
      if (wantsLocations) {
        const key = String(id);
        const refs = callRecords.get(key) ?? [];
        if (!callRecords.has(key)) callRecords.set(key, refs);
        refs.push(recordIndex);
        callRefCount += 1;
        if (
          callRecords.size > CODEX_HISTORY_READER_MAX_CALL_IDS
          || callRefCount > CODEX_HISTORY_READER_MAX_CALL_REFS
          || refs.length > CODEX_HISTORY_READER_MAX_CALL_REFS_PER_ID
        ) {
          nativeIndexOverflow = true;
          return false;
        }
      }
      enrichStore.accumulate(record);
      if (tailOnly) {
        // Bounded-window read: evict oldest-call-first exactly as the live tail
        // does, instead of refusing the whole source. Eviction is oldest-first
        // and the retained window is the NEWEST messages, so what survives is
        // precisely the enrichment those messages need.
        enrichStore.evictUntilWithin(
          CODEX_LIVE_ENRICH_MAX_ENTRIES,
          CODEX_LIVE_ENRICH_MAX_BYTES,
          String(id),
        );
        return true;
      }
      if (enrichStore.size > HISTORY_SNAPSHOT_MAX_ENRICH_ENTRIES
        || enrichStore.retainedBytes > HISTORY_SNAPSHOT_MAX_ENRICH_BYTES) {
        enrichOverflow = true;
        return false;
      }
      return true;
    }, { skipOversizedRecords: tailOnly, deadline, startOffset, startRecordIndex });
    if (enrichScan === 'timed-out') return { refusal: 'resource-limit' };
    hooks?.onScanRange?.(startOffset, enrichScan.bytes);
    if (
      enrichScan.recordOverflow
      || enrichOverflow
      || nativeIndexOverflow
    ) return { refusal: 'resource-limit' };

    const readerBuilder = wantsLocations
      ? new CodexHistoryPageReaderBuilder(
          rollout,
          size,
          stat.dev,
          stat.ino,
          stat.mtimeMs,
          stat.ctimeMs,
          prefix.subarray(0, prefixBytes),
          recordStarts,
          recordEnds,
          callRecords,
          hooks?.beforePageRecordReads,
        )
      : undefined;

    hooks?.betweenPasses?.();

    // Pass 2 — map and emit. Resident: one record, its lookahead, and the run tracker.
    const runtime = resume?.runtime ?? new CodexRuntimeTracker();
    // Like the bounded tail, a large indexed capture must hand Observe the
    // exact line base and pending calls when its eager scan hit the smaller cap.
    const trackTail = tailOnly || size > HISTORY_SNAPSHOT_MAX_SOURCE_BYTES;
    const pendingCalls = resume ? resume.pendingCalls.clone() : new CodexEnrichStore();
    let tailOpenTaskTurnId = resume?.openTaskTurnId;
    let pending: { record: any; index: number } | undefined;
    let refused = false;
    const listingAtStart = codexRolloutSpans;
    const senderFor = (id: unknown, receiver: unknown) => codexQueuedSender(id, receiver, listingAtStart);
    const emit = (record: any, at: number, next: any): boolean => {
      const typeOrdinals = new Map<AgentMessage['type'], number>();
      for (const message of mapLine(
        record,
        at,
        enrich,
        runtime,
        next,
        published,
        senderFor,
      )) {
        const typeOrdinal = typeOrdinals.get(message.type) ?? 0;
        typeOrdinals.set(message.type, typeOrdinal + 1);
        const location = readerBuilder?.register(
          message,
          at,
          typeOrdinal,
          record,
        );
        if (
          (readerBuilder && location === undefined)
          || !sink.accept(message, location)
        ) {
          refused = true;
          return false;
        }
      }
      return true;
    };
    const mapScan = await scanFileLinesAsync(source, size, (raw, _start, _end, at) => {
      if (trackTail) {
        const marker = rolloutTaskMarker(raw);
        if (marker?.kind === 'start') tailOpenTaskTurnId = marker.turnId;
        else if (
          marker?.kind === 'terminal'
          && (tailOpenTaskTurnId === undefined || tailOpenTaskTurnId === marker.turnId)
        ) {
          tailOpenTaskTurnId = undefined;
        }
      }
      const record = parseLineOrNull(raw);
      if (!record) return true;
      if (trackTail) {
        notePendingCall(pendingCalls, record);
        settlePendingCall(pendingCalls, record);
      }
      if (pending && !emit(pending.record, pending.index, record)) return false;
      pending = { record, index: at };
      return true;
    }, { skipOversizedRecords: tailOnly, deadline, startOffset, startRecordIndex });
    if (mapScan === 'timed-out') return { refusal: 'resource-limit' };
    if (mapScan.recordOverflow) return { refusal: 'resource-limit' };
    hooks?.onScanRange?.(startOffset, mapScan.bytes);
    // Both passes decide skips from byte lengths alone, so a disagreement means
    // the file moved between them — retriable, never a silently different prefix.
    if (enrichScan.skippedRecords !== mapScan.skippedRecords) return undefined;
    if (refused) return { refusal: 'resource-limit' };
    if (pending && !emit(pending.record, pending.index, undefined)) return { refusal: 'resource-limit' };
    if (readerBuilder?.exceededBudget) return { refusal: 'resource-limit' };
    const totalSkippedRecords = carriedSkips + mapScan.skippedRecords;
    // The skip count is trustworthy from here, and every pending accepted
    // message has now reached the sink. Suppress only after that final flush:
    // when the skipped record is last, suppressing first lets the preceding old
    // state be accepted afterwards and resurrected as CURRENT. The party that
    // skipped must report the loss on every successful path, including direct
    // capture callers that bypass the broker's fallback wiring.
    if (mapScan.skippedRecords > 0) sink.suppressStateAuthority?.();
    // Both passes must have observed the SAME prefix — same byte count AND same content — or the
    // enrichment belongs to one revision and the messages to another under the original identity.
    // A short read or a content change means the file moved under the capture: retriable.
    if (enrichScan.bytes !== size || mapScan.bytes !== size) return undefined;
    if (!enrichScan.digest.equals(mapScan.digest)) return undefined;
    // Revalidate the source itself after the passes: still the same file, not shrunk, prefix
    // intact. An append beyond the captured boundary passes all three.
    const after = source.stat();
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size < size) return undefined;
    // The pass digests only prove the two passes agreed with EACH OTHER. A same-size rewrite
    // in the window between the identity stat above and the first pass leaves both passes
    // observing the rewritten bytes — internally consistent, but stamped with the pre-rewrite
    // revision, which would let two captures racing such a write serve DIFFERENT content under
    // ONE identity. Any write that did not grow the file within the open-descriptor window
    // (mtime or ctime moved at an unchanged size; ctime also catches an mtime restored with
    // utimes) is therefore retried. A genuine append grows the size and stays admissible.
    if (after.size === size && (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)) {
      return undefined;
    }
    const prefixAfter = Buffer.alloc(prefix.length);
    const prefixAfterBytes = prefix.length > 0 ? source.read(prefixAfter, 0, prefixAfter.length, 0) : 0;
    if (prefixAfterBytes !== prefixBytes || !prefixAfter.subarray(0, prefixAfterBytes).equals(prefix.subarray(0, prefixBytes))) {
      return undefined;
    }

    const identity = Object.freeze({
      sourceId: `${rollout.path}:${stat.dev}:${stat.ino}`,
      revision: `${size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      appendPosition: size,
      rewriteToken: createHash('sha256')
        .update(prefix.subarray(0, prefixBytes))
        .digest('base64url'),
    });
    const reader = readerBuilder?.finish(identity);
    if (wantsLocations && !reader) return { refusal: 'resource-limit' };
    // Freeze the watermark for later Observe baselines and tail resumes only at a clean
    // record boundary. A torn final line would make a resumed pass read the rest of that line
    // as a new record and shift every later index; leaving no resume entry makes the next
    // capture on this sink answer `undefined`, and the caller retries on a fresh sink.
    if (trackTail && mapScan.endedAtRecordBoundary) {
      const watermark = {
        rewriteToken: identity.rewriteToken,
        prefixLength: prefixBytes,
        size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        recordIndex: mapScan.nextRecordIndex,
      };
      if (tailOnly) codexTailCaptureResumes.set(sink, {
        sourceDevIno: devIno,
        ...watermark,
        skippedRecords: totalSkippedRecords,
        enrichStore,
        runtime,
        pendingCalls,
        ...(tailOpenTaskTurnId !== undefined ? { openTaskTurnId: tailOpenTaskTurnId } : {}),
      });
      // A copy: this sink's resume keeps mapping on with the originals.
      storeCodexTailPosition(devIno, {
        ...watermark,
        context: cloneActiveRolloutContext({ runtime, pendingCalls }),
        ...(tailOpenTaskTurnId !== undefined ? { openTaskTurnId: tailOpenTaskTurnId } : {}),
      });
    }
    return {
      identity,
      ...(reader ? { reader } : {}),
      // Both passes agreed on this count above, so it describes the captured prefix across the
      // original pass and every resume of it. Carried outward so the frame can admit that some
      // records inside the window were never read (H1c round 3, finding 5).
      ...(totalSkippedRecords > 0 ? { skippedRecords: totalSkippedRecords } : {}),
    };
  } catch (error) {
    // An allocation or string-length failure is a bound this source cannot satisfy, not a source
    // that moved: reporting it as transient made the client retry it indefinitely.
    if (error instanceof RangeError) return { refusal: 'resource-limit' };
    return undefined;
  } finally {
    source?.close();
  }
}

function fileHistorySourceIdentity(rollout: CodexThreadRollout): HistorySourceIdentity | undefined {
  const stat = rollout.stat();
  if (!stat) return undefined;
  const prefix = Buffer.alloc(
    Math.min(HISTORY_SOURCE_REWRITE_PREFIX_BYTES, stat.size),
  );
  let prefixBytes = 0;
  try {
    const source = CodexRolloutSource.open(rollout);
    try {
      prefixBytes = source.read(prefix, 0, prefix.length, 0);
    } finally {
      source.close();
    }
  } catch {
    return undefined;
  }
  const rewriteToken = createHash('sha256')
    .update(prefix.subarray(0, prefixBytes))
    .digest('base64url');
  return {
    sourceId: `${rollout.path}:${stat.dev}:${stat.ino}`,
    revision: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
    appendPosition: stat.size,
    rewriteToken,
  };
}

function resolveBin(bin: string): string | null {
  try {
    const override = bin === 'codex' ? process.env.COSYNCING_CODEX_BIN : undefined;
    if (override?.trim()) return existsSync(override) ? override : null;
    return Bun.which(bin);
  } catch {
    return null;
  }
}

function spawnCodex<
  const In extends Bun.SpawnOptions.Writable,
  const Out extends Bun.SpawnOptions.Readable,
  const Err extends Bun.SpawnOptions.Readable,
>(
  executable: string,
  args: readonly string[],
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
): Bun.Subprocess<In, Out, Err> {
  const env = (options.env ?? process.env) as Readonly<Record<string, string | undefined>>;
  const invocation = resolveInvocation(executable, { env, platform: process.platform });
  if (!invocation) throw new Error(`Codex executable is unavailable: ${executable}`);
  return bunSpawnResolvedInvocation(invocation, args, options);
}
