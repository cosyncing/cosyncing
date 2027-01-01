/**
 * The single-owner connection hub. For each (tool, session) the broker holds at
 * most ONE underlying SessionConnection and fans its messages out to N clients —
 * this is what lets the phone + web (and later a terminal client) all drive the
 * same live session without the "single-owner" conflict (see
 * docs/architecture/monorepo.md).
 */
import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { basename, extname, relative, dirname, resolve, isAbsolute } from 'node:path';
import type {
  AgentMessage,
  AgentOption,
  AgentRegistry,
  ArtifactTranscriptAnchor,
  AttachMode,
  BrokerClientCompatibility,
  BrokerContractIdentity,
  DriveAttachReason,
  ModeOption,
  ModelOption,
  SessionConnection,
  SessionConnectionAuthority,
  SessionInfo,
  SessionJoinExistingAction,
  SessionOwnerProjection,
  SessionOwnerRevision,
  SessionRestoreDriveAction,
  SlashCommand,
  Unsubscribe,
} from '@cosyncing/adapter-api';
import {
  decodeSessionInfo,
  nativeDriveAttachMode,
  nativeNotInstalledReason,
  OwnershipConflictError,
} from '@cosyncing/adapter-api';
import {
  artifactKeyFor,
  DEFAULT_SESSION_ARTIFACT_REPLAY_LIMIT,
  type ArtifactStore,
} from '../artifacts/artifact-store.ts';
import { validateResolvedWorkspacePath } from '../artifacts/fs-browse.ts';
import type { SharedDraftStore } from './draft-store.ts';
import { planSemanticFromMessage } from './client-message-policy.ts';
import {
  capHistoryDelta,
  estimatedClientDecodedBytes,
  HISTORY_FRAME_MAX_DECODED_BYTES,
  historyDelta,
  isBackwardPageMessage,
  cursorDurableHistory,
  holdRunningTurn,
  isCursorDurableMessage,
} from './history-delta.ts';
import {
  historyFitsEncodedPageCache,
  validHistorySourceIdentity,
} from './history-page-cache.ts';
import { storedHistoryIndex } from './stored-history-index.ts';
import type { SessionControlTransition } from '../attention/attention-policy.ts';
import type { LiveOverlayEntry } from '../roster/roster-overlay.ts';
import {
  activeOwnerState,
  ActiveSessionOwnerRegistry,
  JoinExistingError,
  sessionConnectionAuthority,
  sameOwnerRevision,
} from './session-owner.ts';

interface RunStateRepairableConnection {
  requestRunStateRepair(): void | Promise<void>;
}

function runStateRepairable(conn: unknown): RunStateRepairableConnection | undefined {
  const candidate = conn as Partial<RunStateRepairableConnection> | null | undefined;
  return typeof candidate?.requestRunStateRepair === 'function'
    ? (candidate as RunStateRepairableConnection)
    : undefined;
}

/** External inferred state can request repair, but the live owner still derives the answer. */
function contradictsOwnerRunState(
  external: SessionInfo['status'] | undefined,
  owner: SessionInfo['status'] | undefined,
): boolean {
  if (external === undefined || owner === undefined) return false;
  const inFlight = (status: SessionInfo['status']): boolean => status !== 'idle';
  return inFlight(external) !== inFlight(owner);
}

export type WireEvent =
  | {
      kind: 'hello';
      broker: { version: string; contract: BrokerContractIdentity };
      clientVersion?: string;
      compatibility: BrokerClientCompatibility;
    }
  | {
      kind: 'session';
      info: SessionInfo;
      authority?: SessionConnectionAuthority;
      joinExisting?: SessionJoinExistingAction;
      restoreDrive?: SessionRestoreDriveAction;
    }
  | {
      kind: 'history';
      messages: AgentMessage[];
      reset?: boolean;
      cursor?: string;
      attachTicket?: string;
      gap?: { code: string; reason?: string; message: string };
      truncated?: { shown: number; total: number };
      /** Opaque cursor for the page immediately before this capped attach tail. */
      olderCursor?: string;
      /** Revision 28: opaque backward-page cursor for the boundary immediately after this frame's
       *  newest durable message — the same boundary as `cursor`, in the encoding `history-page`
       *  accepts. Present only when the frame is an authoritative, pageable read. */
      endCursor?: string;
      /** Revision 28: this broker serves `history-refresh` and newer `history-page` requests for
       *  this session. Sent exactly where `endCursor` is, so its presence is the capability. */
      newerHistory?: true;
      /** Revision 28: the `history-refresh` request this incremental frame answers. */
      clientMessageId?: string;
      hasEarlier?: boolean;
    }
  | {
      kind: 'history-page';
      messages: AgentMessage[];
      cursor?: string;
      hasMore: boolean;
      endOfHistory: boolean;
      /** Revision 28: present on a page newer than its request cursor. */
      direction?: 'newer';
      clientMessageId?: string;
    }
  | { kind: 'message'; seq: number; message: AgentMessage }
  | { kind: 'commands'; commands: SlashCommand[] }
  /** Model + agent + mode pickers for this session (sent on attach, alongside commands). `modes` =
   *  permission/approval modes (e.g. Claude default|acceptEdits|plan|bypassPermissions). */
  | { kind: 'options'; models: ModelOption[]; agents: AgentOption[]; modes?: ModeOption[] }
  /** Short requester-facing feedback for a completed action (e.g. "Reverted last message"). */
  | { kind: 'notice'; message: string }
  /** Multi-client composer sync (issues-part2): the session's shared unsent draft. Broadcast to every
   *  attached client on change and replayed to late joiners, so phone/desktop/web composers agree.
   *  DR1: `revision` is the broker-assigned per-session monotone version (from the durable shared
   *  draft store); `updateId` echoes the accepted mutation's idempotency token so the writer can
   *  recognize its own update. Legacy clients ignore both. */
  | { kind: 'draft'; text: string; at: number; revision: number; updateId?: string }
  /** The live session this socket attached to ended/was-replaced in the terminal (quit/new/resume/
   *  fork). A clean teardown signal so the app shows "session ended" instead of a silently-dead
   *  socket — the bridge reload/fork orphan fix. `reason` is Pi's SessionShutdownEvent.reason. */
  | { kind: 'ended'; reason?: string }
  /** `draftCleared` appears only as `false`, on an accepted prompt whose shared-draft clear could
   *  not be durably stored (DR1). The prompt itself succeeded; the sender must keep its associated
   *  local draft row and retry the clear instead of completing the handoff. `draftRevision` rides
   *  with it and names the revision the shared record was left at, so the sender's retry stays
   *  conditional on the exact record its prompt sent. Both are part of the terminal result the
   *  idempotency journal replays, so they must survive a duplicate send and a broker restart. */
  | { kind: 'ack'; ack: 'ack' | 'nack' | 'client-message'; attachTicket?: string; clientMessageId?: string; duplicate?: boolean; pending?: boolean; draftCleared?: boolean; draftRevision?: number }
  | { kind: 'nack'; code: string; message: string; attachTicket?: string; clientMessageId?: string; duplicate?: boolean }
  | { kind: 'error'; message: string }
  /** Structured ownership arbitration result for a reason-tagged drive attach the broker
   *  DENIED: the socket stays open and continues as an Observe-class attach, and this frame tells
   *  the client the machine reason so it can keep (or surface) its local provenance honestly.
   *  Never sent for a mode-only attach — those keep the legacy error+close behavior. */
  | { kind: 'attach-conflict'; requestedMode: string; reason: string; code: string; message: string };

/** Resync history bound — same knob as the attach-path cap in main.ts (0 disables).
 *
 *  The default is the client's page size, not the 500-message attach default for clients that name
 *  no `initialHistory`: a resync replaces every attached client's window, and a first-party client
 *  retains one bounded window whose newest frame must leave room for live growth. A larger reset
 *  would either be trimmed by the client with no boundary inside it or crowd out everything else,
 *  while the frame's `olderCursor` keeps every omitted row one page request away. */
const RESYNC_DEFAULT_MAX_MESSAGES = 100;
const RESYNC_MAX_MESSAGES = (() => {
  const raw = process.env.COSYNCING_HISTORY_MAX_MESSAGES?.trim();
  if (!raw) return RESYNC_DEFAULT_MAX_MESSAGES;
  const n = Number(raw);
  return Number.isFinite(n) ? n : RESYNC_DEFAULT_MAX_MESSAGES;
})();
/** Decoded-byte bound on the same frame, measured with the client's estimator (0 disables). */
const RESYNC_MAX_DECODED_BYTES = (() => {
  const raw = process.env.COSYNCING_HISTORY_MAX_DECODED_BYTES?.trim();
  if (!raw) return HISTORY_FRAME_MAX_DECODED_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) ? n : HISTORY_FRAME_MAX_DECODED_BYTES;
})();

/** Attach-time live text is a convenience replay window, not durable history. Bound it independently
 *  of per-frame transport limits because a child may emit an unlimited number of small deltas. */
const MAX_LIVE_TEXT_KEYS = 128;
const MAX_LIVE_TEXT_PER_KEY_BYTES = 256 * 1024;
const MAX_LIVE_TEXT_TOTAL_BYTES = 1024 * 1024;
const MAX_LIVE_REPLAY_MESSAGES = 3_000;
const MAX_LIVE_REPLAY_BYTES = 16 * 1024 * 1024;

function retainedMessageBytes(message: AgentMessage): number {
  try {
    return Buffer.byteLength(JSON.stringify(message), 'utf8') + 32;
  } catch {
    return MAX_LIVE_REPLAY_BYTES + 1;
  }
}

function utf8Prefix(value: string, maxBytes: number): string {
  const encoded = Buffer.from(value, 'utf8');
  if (encoded.byteLength <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  while (end > 0) {
    try {
      return decoder.decode(encoded.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return '';
}

/**
 * Whether one pending-input card BLOCKS the agent on the user.
 *
 * Both `permission-request` and `question-request` carry a `blocking` flag (contract revision 24
 * for the question, 29 for the permission), and both mean the same thing: `false` is an
 * explanation, not a wait. A Codex `delivery: "async"` question is the oldest case; the newest is
 * the read-only card the Claude mod raises to say a prompt fell through to the terminal, which the
 * person can read, or ignore, without the agent going anywhere. Such a card stays pending —
 * visible, retained, replayed to late joiners — but it never forces `needs-input`, and it never
 * masks a genuinely blocking entry.
 */
function isBlockingPendingInput(message: AgentMessage): boolean {
  if (message.type === 'permission-request') return message.blocking !== false;
  if (message.type === 'question-request') return message.blocking !== false;
  return false;
}

function anyBlockingPendingInput(pendingInput: ReadonlyMap<string, AgentMessage>): boolean {
  for (const message of pendingInput.values()) {
    if (isBlockingPendingInput(message)) return true;
  }
  return false;
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.html': 'text/html', '.htm': 'text/html',
  '.pdf': 'application/pdf', '.json': 'application/json', '.csv': 'text/csv', '.txt': 'text/plain',
  '.md': 'text/markdown', '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const mimeFromName = (name: string): string => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';
const artifactIdentity = (message: AgentMessage & { type: 'file-artifact' }): string =>
  message.artifactKey || [message.path, message.contentHash || message.url || message.size || ''].join('\0');

/** Extensions the agent can "send" just by writing them — auto-surfaced as a file-artifact.
 *  Deliverables, not source churn, so a coding turn that writes .ts/.py stays quiet. `.md` is on
 *  by default (a future per-session toggle can suppress it); the explicit send_file tool can
 *  deliver ANY type regardless of this set. */
const DELIVERABLE = new Set([
  '.html', '.htm', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.csv', '.json', '.zip', '.txt', '.md',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
]);

/** True if `target` resolves to inside `base` — the trust boundary for any surfaced artifact. */
function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export type Client = ((event: WireEvent) => void) & {
  /** Atomically retarget the runtime socket when this subscriber moves to a
   *  surviving wrapper. Callback-only fixture clients may omit it. */
  onManagedConnChanged?: (managed: ManagedConn) => void;
  /** The shape a history row takes on egress to this subscriber (its artifact
   *  mode's transform), built without side effects: it is called only to
   *  MEASURE a history frame bound for this subscriber, over rows the bound may
   *  then trim away. A subscriber that omits it receives rows unchanged. */
  historyEgress?: (message: AgentMessage) => AgentMessage;
  /** Whether this subscriber already knows the paging route refuses its source. It then receives
   *  no page boundary (`endCursor`), which it would treat as permission to release rows. */
  historyPagingRefused?: () => boolean;
};

export interface ManagedConnAttentionHooks {
  /** Live canonical frames only; history snapshots and initial roster discovery never enter here. */
  onMessage?: (info: SessionInfo, message: AgentMessage) => void;
  onRetentionChanged?: (info: SessionInfo, required: boolean) => void;
  onClientCountChanged?: (info: SessionInfo, count: number) => void;
  /** Owning live evidence vanished without proving the native session ended. */
  onObservationLost?: (info: SessionInfo) => void;
  /** Requests this connection surfaced that its refreshed pending list no longer holds. */
  onPendingWithdrawn?: (info: SessionInfo, requestIds: string[]) => void;
  /** Transcript-free live roster metadata/status projection. */
  onSessionInfo?: (info: SessionInfo) => void;
  /** The row discovery last published for this exact session, when the broker still holds it. */
  discoveredSession?: (tool: string, id: string) => SessionInfo | undefined;
}

export interface HubAttentionHooks {
  /** Capture metadata ordering before an adapter read; qualify at admission. */
  beginSessionInfoRead?: () => (info: SessionInfo) => SessionInfo;
  /** Runtime metadata decoration used by Session Detail, for visible-change comparison. */
  decorateSessionInfo?: (info: SessionInfo) => SessionInfo;
  onMessage?: (info: SessionInfo, message: AgentMessage) => void;
  onSessionEnded?: (info: SessionInfo, reason?: string) => void;
  onLeaseDenied?: (info: SessionInfo) => void;
  onControlTransition?: (transition: SessionControlTransition) => void;
  onObservationLost?: (info: SessionInfo) => void;
  onPendingWithdrawn?: (info: SessionInfo, requestIds: string[]) => void;
  /** Transcript-free live roster metadata/status projection. */
  onSessionInfo?: (info: SessionInfo) => void;
  /** The row discovery last published for this exact session (see {@link ManagedConn.adoptLineage}). */
  discoveredSession?: (tool: string, id: string) => SessionInfo | undefined;
  /** Whether the broker's durable app-created record still authorizes any foreground client to
   *  reopen Drive for this session ({@link Hub.sessionDetailFrame}'s `restoreDrive`). Absent or
   *  throwing = never offered. */
  driveRestoreEligible?: (info: SessionInfo) => boolean;
  /** A terminal handoff just closed this session's Drive owner, for an adapter that keeps no
   *  eligibility of its own: revoke the durable record {@link driveRestoreEligible} reads. */
  onDriveHandedOff?: (info: SessionInfo) => void;
  maxZeroClientLeases?: number;
}

function controlPathState(
  info: SessionInfo,
  path: SessionControlTransition['path'],
): SessionControlTransition['from'] {
  if (path === 'drive') {
    const state = info.control?.drive.state;
    if (state === 'driving') return 'active';
    if (state === 'observing') return 'available';
    if (state === 'unavailable') return 'unavailable';
    return 'unknown';
  }
  const sync = info.control?.terminalSync;
  if (sync?.active) return 'active';
  if (sync?.supported && sync.syncAvailable) return 'available';
  if (sync?.supported && !sync.syncAvailable) return 'unavailable';
  return 'unknown';
}

const SESSION_OPTIONAL_KEYS = [
  'titlePending',
  'lineageId',
  'liveUuid',
  'machine',
  'slug',
  'cwd',
  'projectName',
  'origin',
  'parentThreadId',
  'nativeId',
  'launchSurface',
  'model',
  'currentModel',
  'currentAgent',
  'currentMode',
  'currentServiceTier',
  'createdAt',
  'updatedAt',
  'terminalSyncHint',
  'control',
  'sessionOwner',
  'appHidden',
  'appHiddenByAncestor',
  'appVisibilityRevision',
] as const;

/**
 * What a discovery snapshot may change on an open connection.
 *
 * Discovery describes the session's BEST available owner; an open connection is one specific owner.
 * A daemon-held Codex thread reads `live` and `driving` in discovery, and an Observe tail opened
 * beside that owner is still a read-only tail. Copying the snapshot whole handed that tail the
 * live owner's class and Drive state: its socket published `driving`, the owner registry counted it
 * as a writer, and a later mode-less or Drive attach joined it instead of the real owner.
 *
 * The connection's class (`attachMode`) changes only by reattach, and its run state only through
 * its own frames (`status` is the managed one the caller passes). When discovery describes the SAME
 * class, its control describes this connection and is adopted as before (OpenCode's serve gaining
 * or losing a terminal, a Codex daemon conn's Drive giving way to an attached terminal). When it
 * describes a different class, its Drive state is another owner's authority: the connection keeps
 * its own, and takes only what discovery observes about terminals (presence, the join offer).
 * Everything else discovery owns (title, model, timestamps, hints) flows in as before.
 */
function discoveryRefresh(current: SessionInfo, discovered: SessionInfo, status: SessionInfo['status']): SessionInfo {
  const next: SessionInfo = { ...discovered, status, attachMode: current.attachMode,
    title: discovered.titlePending ? current.title : discovered.title,
    updatedAt: discovered.updatedAt ?? current.updatedAt };
  if (discovered.attachMode === current.attachMode) return next;
  if (current.control) {
    next.control = {
      drive: current.control.drive,
      terminalSync: discovered.control?.terminalSync ?? current.control.terminalSync,
    };
  } else {
    delete next.control;
  }
  return next;
}

/** The roster lineage identity: what a child's `parentThreadId` joins on, and what makes a row a child. */
const LINEAGE_KEYS = ['nativeId', 'origin', 'parentThreadId'] as const;
type LineageKey = (typeof LINEAGE_KEYS)[number];

/** Two SessionInfos that would put the same `session` frame on the wire. */
function sameWireInfo(a: SessionInfo, b: SessionInfo): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

function replaceInfo(target: SessionInfo, source: SessionInfo): boolean {
  const decoded = decodeSessionInfo(source);
  if (!decoded) return false;
  target.id = decoded.id;
  target.tool = decoded.tool;
  target.title = decoded.title;
  target.status = decoded.status;
  target.attachMode = decoded.attachMode;
  for (const key of SESSION_OPTIONAL_KEYS) {
    if (key in decoded) (target as any)[key] = (decoded as any)[key];
    else delete (target as any)[key];
  }
  return true;
}

const SESSION_INFO_PATCH_KEYS = new Set([
  'titlePending',
  'title',
  'status',
  'attachMode',
  'liveUuid',
  'model',
  'currentModel',
  'currentAgent',
  'currentMode',
  'currentServiceTier',
  'updatedAt',
  'terminalSyncHint',
  'control',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function validCurrentModel(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => [
    'providerID', 'modelID', 'label', 'reasoningEffort', 'variant',
  ].includes(key))) return false;
  return typeof value.providerID === 'string'
    && value.providerID.length > 0
    && typeof value.modelID === 'string'
    && value.modelID.length > 0
    && optionalString(value.label)
    && optionalString(value.reasoningEffort)
    && optionalString(value.variant);
}

function validTerminalSyncHint(value: unknown): boolean {
  if (value === undefined) return true;
  return isRecord(value)
    && Object.keys(value).every((key) => ['label', 'command', 'note'].includes(key))
    && typeof value.label === 'string'
    && typeof value.command === 'string'
    && optionalString(value.note);
}

function validDriveControl(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => [
    'state', 'supported', 'reason', 'handoffAvailable', 'takeoverAvailable', 'takeoverMode',
  ].includes(key))) return false;
  return ['observing', 'driving', 'unavailable', 'unknown'].includes(String(value.state))
    && typeof value.supported === 'boolean'
    && optionalString(value.reason)
    && (value.handoffAvailable === undefined || typeof value.handoffAvailable === 'boolean')
    && (value.takeoverAvailable === undefined || typeof value.takeoverAvailable === 'boolean')
    && (value.takeoverMode === undefined || ['live', 'resume', 'observe'].includes(String(value.takeoverMode)));
}

function validTerminalSync(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => [
    'supported', 'syncAvailable', 'active', 'label', 'command', 'note', 'reason',
    'input', 'presence', 'action', 'behind',
  ].includes(key))) return false;
  return typeof value.supported === 'boolean'
    && typeof value.syncAvailable === 'boolean'
    && typeof value.active === 'boolean'
    && optionalString(value.label)
    && optionalString(value.command)
    && optionalString(value.note)
    && optionalString(value.reason)
    && (value.input === undefined || ['full', 'answer-only'].includes(String(value.input)))
    && (value.presence === undefined || ['shared', 'private', 'absent', 'unknown'].includes(String(value.presence)))
    && (value.action === undefined || ['join', 'handoff'].includes(String(value.action)))
    && (value.behind === undefined || typeof value.behind === 'boolean')
    && (!value.syncAvailable || value.supported)
    && (!value.active || (value.supported && value.syncAvailable && value.presence === 'shared'));
}

function validControl(value: unknown): boolean {
  return isRecord(value)
    && Object.keys(value).every((key) => ['drive', 'terminalSync'].includes(key))
    && validDriveControl(value.drive)
    && validTerminalSync(value.terminalSync);
}

/** Decode the adapter-owned mutable SessionInfo projection. Identity, provenance, and broker-owned
 * authority are intentionally absent: a malformed native event must not overwrite them. `undefined`
 * is an explicit clear for optional fields, matching full-snapshot replacement semantics. */
export function applySessionInfoPatch(target: SessionInfo, value: unknown): boolean {
  if (!isRecord(value) || !Object.keys(value).every((key) => SESSION_INFO_PATCH_KEYS.has(key))) return false;
  for (const [key, inner] of Object.entries(value)) {
    const valid = key === 'title'
      ? typeof inner === 'string'
      : key === 'titlePending'
        ? inner === undefined || typeof inner === 'boolean'
      : key === 'status'
        ? ['working', 'needs-input', 'idle'].includes(String(inner))
        : key === 'attachMode'
          ? ['live', 'resume', 'observe'].includes(String(inner))
          : ['liveUuid', 'model', 'currentAgent', 'currentMode', 'currentServiceTier'].includes(key)
            ? optionalString(inner)
            : key === 'updatedAt'
              ? inner === undefined || (typeof inner === 'number' && Number.isFinite(inner))
              : key === 'currentModel'
                ? validCurrentModel(inner)
                : key === 'terminalSyncHint'
                  ? validTerminalSyncHint(inner)
                : key === 'control' && (inner === undefined || validControl(inner));
    if (!valid) return false;
  }
  for (const [key, inner] of Object.entries(value)) {
    if (inner === undefined) delete (target as unknown as Record<string, unknown>)[key];
    else (target as unknown as Record<string, unknown>)[key] = inner;
  }
  return true;
}

export interface DraftSetResult {
  /** False when the write was rejected as stale-base or could not be durably stored; either way the
   *  shared record was left untouched. */
  applied: boolean;
  /** True when the write was an idempotent replay of the last accepted `updateId`. */
  duplicate: boolean;
  /** True when the durable store could not persist the mutation. The write is NOT applied, NOT
   *  broadcast, and must not be acknowledged to the writer: its local row stays dirty and retries,
   *  because a broker restart would otherwise lose text every client believes is shared. */
  unavailable: boolean;
  /** The current shared record after arbitration (the untouched record on rejection). */
  record: { text: string; at: number; revision: number; updateId?: string };
}

/** Identity used to reconcile a captured live snapshot against the history just delivered.
 *  Only model-output/thinking accumulate in the live text buffer, so only they can overlap. */
export function liveOverlapKey(message: AgentMessage): string | undefined {
  if (message.type !== 'model-output' && message.type !== 'thinking') return undefined;
  return message.key ? `${message.type}:${message.key}` : undefined;
}

/** How much text a keyed message carries, so the more complete copy of one identity wins. */
export function liveOverlapTextLength(message: AgentMessage): number {
  const text = (message as { text?: unknown }).text;
  return typeof text === 'string' ? text.length : 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const inner = (value as Record<string, unknown>)[key];
      if (inner !== undefined) out[key] = canonicalize(inner);
    }
    return out;
  }
  return value;
}

/** Key-order-independent structural identity, for snapshot-containment checks on rows that have
 *  no stable transcript key to dedup on (errors, events, terminal output). */
function canonicalMessageJson(message: AgentMessage): string {
  return JSON.stringify(canonicalize(message));
}

function artifactTranscriptAnchor(message: AgentMessage): ArtifactTranscriptAnchor | undefined {
  switch (message.type) {
    case 'tool-call':
    case 'tool-result':
      return message.callId ? { type: message.type, key: message.callId } : undefined;
    case 'model-output':
    case 'thinking':
      return message.key ? { type: message.type, key: message.key } : undefined;
    case 'user-message':
      return message.key && !message.queued ? { type: message.type, key: message.key } : undefined;
    default:
      return undefined;
  }
}

export class ManagedConn {
  private readonly ring: Array<{ seq: number; message: AgentMessage; bytes: number }> = [];
  private ringBytes = 0;
  private seq = 0;
  private readonly clients = new Set<Client>();
  private unsub: Unsubscribe;
  /** Broker-INJECTED file-artifacts (session-owned writes and send_file) — kept so they
   *  survive a reattach AND a history-reset. They are NOT in conn.getHistory() (that's the agent's own
   *  message parts), so without this they'd vanish whenever the thread is rebuilt from history. The
   *  cache is count-bounded because every entry becomes a replay frame on attach/reset. */
  private readonly artifacts: AgentMessage[] = [];
  private readonly artifactReplayLimit: number;
  /** Store-less large-artifact versions still need distinct identities at the same path. */
  private artifactEmissionSequence = 0;
  private lastArtifactAnchor?: ArtifactTranscriptAnchor;
  private liveArtifactAnchorObserved = false;
  /** The session working dir: the trust boundary for artifacts (must stay within it). */
  private readonly cwd?: string;
  /** Per-key accumulated in-flight text (model-output/thinking), so a client attaching mid-stream
   *  gets what was streamed BEFORE it joined (history's in-flight part is empty). Cleared each turn. */
  private readonly liveText = new Map<string, { type: string; text: string; bytes: number }>();
  private liveTextBytes = 0;
  private liveTextTruncated = false;
  /** Whether a turn is currently running, so a mid-turn joiner gets a `running` status (not idle). */
  private liveRunning = false;
  /** Why the running turn is waiting, such as a provider retry. Output ends it. */
  private runningDetail?: string;
  private liveNeedsInput = false;
  /** The adapter-owned `conn.info.status` this wrapper has already folded (R0c.4).
   *
   *  An adapter may correct its own run state without emitting a status frame — the Codex
   *  `markRunning`/`markIdle` transitions mutate `info.status` directly, and native reconciliation
   *  runs them long after attach. Those writes land on the SAME object this wrapper publishes from,
   *  so without observing them the adapter can believe Working while the live-owner overlay still
   *  publishes the latched Idle, with no frame anywhere to reconcile the two. Comparing against the
   *  last value this wrapper itself wrote makes an adapter-side change detectable; every broker-side
   *  write below records itself here so only a foreign write is a transition. Capability-driven: no
   *  adapter names or per-tool branches. */
  private observedConnStatus: SessionInfo['status'];
  private foldingAdapterStatus = false;
  /** Pending user action cards that are not part of transcript history. Replayed to late joiners. */
  private readonly pendingInput = new Map<string, AgentMessage>();
  /** Accepted user rows awaiting their durable native echo. */
  private readonly pendingQueuedUserKeys = new Set<string>();
  private pendingQueuedRevision = 0;
  /** Generic live source evidence used to keep long work observable after the last UI disconnects. */
  private readonly activeRunKeys = new Set<string>();
  private readonly activeGoalKeys = new Set<string>();
  /** The connection's own report that its agent process runs background work which would end
   *  with that process (a Claude background command). Cached so a change can be compared. */
  private backgroundWorkLive = false;
  private unwatchBackgroundWork?: Unsubscribe;
  /** The session's shared UNSENT composer draft (multi-client sync, issues-part2). Written through
   *  to the durable {@link SharedDraftStore} when one is configured, so owner eviction and broker
   *  restart cannot lose it; the in-memory value is only the low-latency fan-out cache. `revision`
   *  is the store-assigned monotone version; without a store a local counter keeps the wire shape. */
  private draft: { text: string; at: number; revision: number; updateId?: string } = { text: '', at: 0, revision: 0 };
  /** Current adapter-authored plan states, keyed by the semantic planKey. Generic task ledgers never
   * enter this map. It is seeded from attach/resync history and refreshed by live frames. */
  private readonly currentPlans = new Map<string, Extract<AgentMessage, { type: 'task-list-state' }>>();
  /** Live frames that raced a resync snapshot read, re-broadcast after the snapshot frame so a
   *  client never ENDS UP holding content newer than the "fresh" snapshot that replaced its window.
   *  They still fan out immediately (holding them would stall live delivery across the read and its
   *  1.5s empty retry). Null outside a resync cycle. */
  private resyncReplay: AgentMessage[] | null = null;
  private resyncReplayBytes = 0;
  private resyncReplayOverflow = false;
  private resyncResetPending = false;
  private resyncResetNotice?: string;
  private pendingResyncRetry?: ReturnType<typeof setTimeout>;
  /** Serializes overlapping resyncs: one read/broadcast cycle records raced frames at a time. */
  private resyncChain: Promise<void> = Promise.resolve();
  /** Full durable cursor for the last history projection accepted by a client. Unlike either read
   *  inside resyncNow(), this boundary is known to precede the next replay window. */
  private resyncBaselineCursor: string | undefined;
  /** Structurally keyed durable live rows delivered before a resync starts. They must be subtracted
   *  from the cursor suffix: they are older than the replay window even if their native persistence
   *  happened later. Recording starts before the first attach cursor exists, conservatively covering
   *  live delivery that raced that attach. Bounded like the live ring; overflow fails safe. */
  private readonly resyncBaselineLiveRows = new Map<string, number>();
  private resyncBaselineLiveRowCount = 0;
  private resyncBaselineLiveRowBytes = 0;
  private resyncBaselineLiveRowsUsable = true;
  /** Moves whenever every client's window is about to be, or has been, replaced (a history reset
   *  or a resync broadcast). A `history-refresh` computed across a move describes history the
   *  clients no longer hold, so it is not sent (contract revision 28). */
  private historyEpoch = 0;
  /** Lineage fields this wrapper filled from discovery rather than the adapter's connection. */
  private readonly adoptedLineage = new Set<LineageKey>();

  constructor(
    public conn: SessionConnection,
    private readonly artifactStore?: ArtifactStore,
    private readonly attentionHooks: ManagedConnAttentionHooks = {},
    private readonly draftStore?: SharedDraftStore,
  ) {
    this.cwd = conn.info.cwd;
    this.artifactReplayLimit = artifactStore?.replayLimit ?? DEFAULT_SESSION_ARTIFACT_REPLAY_LIMIT;
    // Attach/reconnect can already carry an exact active-turn projection before this wrapper has a
    // subscription. Seed the live-owner overlay from that authoritative SessionInfo so replacing an
    // owner or replaying history cannot manufacture an Idle gap while the same turn is active.
    this.liveRunning = conn.info.status !== 'idle';
    this.liveNeedsInput = conn.info.status === 'needs-input';
    this.observedConnStatus = conn.info.status;
    this.adoptDiscoveredLineage();
    // Hydrate the fan-out cache from the durable shared draft so a reconstructed
    // owner (zero-client eviction) and a restarted broker both keep the draft.
    const persisted = this.draftStore?.get(conn.info.tool, conn.info.id);
    if (persisted) {
      this.draft = {
        text: persisted.text,
        at: persisted.updatedAt,
        revision: persisted.revision,
        ...(persisted.lastUpdateId ? { updateId: persisted.lastUpdateId } : {}),
      };
    }
    // Only records created by an exact session-qualified producer route are
    // eligible. Pre-fix cwd-outbox records carry no marker and fail closed.
    this.artifacts.push(...(this.artifactStore?.sessionQualifiedArtifacts(this.sessionRef()) ?? []));
    this.unsub = conn.subscribe((m) => this.push(m));
    this.watchBackgroundWork(conn);
    void this.refreshPendingQueuedUsers();
  }

  /** Follow the connection's background-work report. Only the current connection may move it, so
   *  a listener left behind by a replaced connection is inert. */
  private watchBackgroundWork(conn: SessionConnection): void {
    this.unwatchBackgroundWork?.();
    this.backgroundWorkLive = conn.hasLiveBackgroundWork?.() === true;
    this.unwatchBackgroundWork = conn.watchBackgroundWork?.(() => {
      if (this.conn !== conn) return;
      const retainedBefore = this.requiresAttentionRetention;
      this.backgroundWorkLive = conn.hasLiveBackgroundWork?.() === true;
      const retainedAfter = this.requiresAttentionRetention;
      if (retainedBefore === retainedAfter) return;
      try {
        this.attentionHooks.onRetentionChanged?.(this.conn.info, retainedAfter);
      } catch (error) {
        console.warn('[hub] attention retention observer failed:', error instanceof Error ? error.message : String(error));
      }
    });
  }

  /** Push the latest SessionInfo to attached clients. This is the low-latency control-state path:
   *  adapters can report an external terminal-sync bridge appearing/disappearing, and the app updates
   *  without waiting for the roster poll. */
  broadcastSession(info: SessionInfo = this.conn.info): void {
    try {
      this.attentionHooks.onSessionInfo?.(info);
    } catch {
      /* roster observation never changes the session stream */
    }
    this.broadcastSessionProjection(info);
  }

  /**
   * Take the roster lineage identity discovery published for this session. Identity only: run
   * state, control and attach class are untouched.
   *
   * Every frame this connection publishes journals its SessionInfo whole, so an attach-time info
   * without the identity discovery publishes would un-nest the session's children on each frame,
   * until the next sweep restored it. Claude and Kimi give a parent its `nativeId` only once it has
   * children, which an attached connection never learns of by itself. Discovery fills a field the
   * adapter's connection left unset and keeps what it filled current; a value the adapter set is
   * never overwritten, and nothing is removed. Returns whether anything changed.
   */
  adoptLineage(discovered: SessionInfo): boolean {
    const info = this.conn.info as Partial<Record<LineageKey, unknown>>;
    let changed = false;
    for (const key of LINEAGE_KEYS) {
      const value = discovered[key];
      if (value === undefined || value === info[key]) continue;
      if (info[key] !== undefined && !this.adoptedLineage.has(key)) continue;
      info[key] = value;
      this.adoptedLineage.add(key);
      changed = true;
    }
    return changed;
  }

  /** {@link adoptLineage} from the last discovered row, without publishing: callers broadcast next. */
  private adoptDiscoveredLineage(): void {
    const discovered = this.attentionHooks.discoveredSession?.(this.conn.info.tool, this.conn.info.id);
    if (discovered) this.adoptLineage(discovered);
  }

  /** Re-publish session-level projection changes without feeding them back as adapter evidence. */
  broadcastSessionProjection(info: SessionInfo = this.conn.info): void {
    for (const c of this.clients) c({ kind: 'session', info });
  }

  /** Update the shared draft and fan it out (including back to the writer — clients recognize their
   *  own update by `updateId`). DR1: the write goes through the durable store first, which assigns
   *  the monotone `revision` and arbitrates:
   *  - `applied`: broadcast to every attached client;
   *  - `duplicate` (same `updateId` as the last accepted update): no mutation and no fan-out — the
   *    caller unicasts the current record to the retrying writer;
   *  - `stale-base` (`baseRevision` behind the current revision with different text): REJECTED, the
   *    shared record is untouched, `applied` is false, and the caller unicasts the current record so
   *    the writer can present a conflict instead of silently overwriting a newer shared draft. */
  setDraft(text: string, options: { updateId?: string; baseRevision?: number } = {}): DraftSetResult {
    if (this.draftStore) {
      const result = this.draftStore.write(this.conn.info.tool, this.conn.info.id, String(text ?? ''), options);
      if (result.status === 'unavailable') {
        // Durability failed: the store kept its previous record, so the fan-out cache must not move
        // either. Nothing is broadcast and the caller does not acknowledge — the writer stays dirty.
        return { applied: false, duplicate: false, unavailable: true, record: { ...this.draft } };
      }
      this.draft = {
        text: result.record.text,
        at: result.record.updatedAt,
        revision: result.record.revision,
        ...(result.record.lastUpdateId ? { updateId: result.record.lastUpdateId } : {}),
      };
      if (result.status === 'applied') {
        for (const c of this.clients) c({ kind: 'draft', ...this.draft });
      }
      return {
        applied: result.status !== 'stale-base',
        duplicate: result.status === 'duplicate',
        unavailable: false,
        record: { ...this.draft },
      };
    }
    // Store-less fallback (unit tests): keep the versioned wire shape with a local counter.
    this.draft = {
      text: String(text ?? ''),
      at: Date.now(),
      revision: this.draft.revision + 1,
      ...(options.updateId ? { updateId: options.updateId } : {}),
    };
    for (const c of this.clients) c({ kind: 'draft', ...this.draft });
    return { applied: true, duplicate: false, unavailable: false, record: { ...this.draft } };
  }

  /**
   * Clear the shared draft after a prompt was accepted — but only the draft the sender was actually
   * looking at.
   *
   * `observedRevision` is the shared revision the sending client had adopted. A versioned client
   * always sends one (0 when it holds no shared draft). If the shared record has moved past it,
   * ANOTHER device typed a newer draft that this send never contained, so clearing would silently
   * erase that device's unsent text; the clear is skipped instead. A legacy client sends nothing and
   * keeps the historical unconditional clear.
   */
  clearDraftAfterPrompt(
    observedRevision?: number,
    observedUpdateId?: string,
    sentText?: string,
  ): DraftSetResult | undefined {
    if (observedRevision === undefined) return this.setDraft('');
    const record = this.draftStore?.get(this.conn.info.tool, this.conn.info.id);
    const current = this.draftStore ? (record?.revision ?? 0) : this.draft.revision;
    const lastUpdateId = this.draftStore ? record?.lastUpdateId : this.draft.updateId;
    const currentText = this.draftStore ? (record?.text ?? '') : this.draft.text;
    // Revision alone is not enough. A client that presses Send while its own draft write is still
    // unacknowledged reports the PRE-write revision — the draft and the prompt travel the same
    // socket, so the broker applies the draft first and moves past it. That draft is this prompt's
    // own text, so its acceptance still makes the clear ours: an updateId match is equally valid
    // proof of ownership. Without it the just-sent text would survive as the shared unsent draft.
    //
    // Neither bookkeeping proof is complete. Measured on the installed broker: dozens of stored
    // drafts across reasonix and cline sessions held the exact prompt that had already been sent
    // and answered, and reload put it back in the composer — one Enter from re-running an
    // `rm -f && touch`. Both proofs had missed, so this returned `undefined`, which the caller
    // reads as "nothing of this sender's to clear", so the sender deleted its local row and never
    // retried. TEXT EQUALITY is the ground truth the revision counters only approximate: if the
    // shared draft still IS the text this prompt carried, it is this prompt's to clear however the
    // revision got there. When another device has genuinely typed something else, the text differs,
    // this stays `undefined`, and that device's unsent work is left alone exactly as before.
    const owned =
      current === observedRevision ||
      (observedUpdateId !== undefined && lastUpdateId !== undefined && lastUpdateId === observedUpdateId) ||
      (sentText !== undefined && sentText.length > 0 && currentText === sentText);
    if (!owned) return undefined;
    if (current === 0 && !this.draft.text) return undefined; // nothing shared to clear
    // Base the clear on the CURRENT revision, not the stale one the sender reported, so an
    // updateId-proven clear is not then rejected as stale-base by the store.
    return this.setDraft('', { baseRevision: current });
  }

  /**
   * Current draft for late-joiner replay, including a CLEAR TOMBSTONE (empty text with its
   * revision).
   *
   * A device that was offline when another client cleared or sent the draft holds a clean local row
   * at an older revision. Without the tombstone it sees no record at all, keeps that row, and
   * redisplays a draft the session no longer has. Replaying the empty revision lets it adopt the
   * clear. Only versioned clients may receive it — a legacy client has no revision to compare and
   * would just have its composer wiped, so {@link draftSnapshot} keeps the old contract for them.
   */
  draftSnapshot(options: { includeTombstone?: boolean } = {}): { text: string; at: number; revision: number } | null {
    if (this.draft.text) {
      return { text: this.draft.text, at: this.draft.at, revision: this.draft.revision };
    }
    if (!options.includeTombstone || this.draft.revision <= 0) return null;
    // Only a RETAINED empty record is replayed, because only that is evidence
    // of an explicit clear. A session with no record at all is not the same
    // thing: retention removes evicted and expired NON-EMPTY drafts by exactly
    // the same route, and a device's clean local row is then the last copy of
    // that text anywhere. Synthesizing an authoritative empty revision would
    // delete it — the broker forgetting its cached copy would destroy the
    // user's. Silence leaves the device showing a draft the others cannot see,
    // which is recoverable; deletion is not. Tombstone retention is what covers
    // a real clear: it matches the device-local draft TTL, so a device cannot
    // outlive the tombstone that would have informed it.
    return { text: '', at: this.draft.at, revision: this.draft.revision };
  }

  observeHistory(messages: AgentMessage[]): void {
    const latest = new Map<string, Extract<AgentMessage, { type: 'task-list-state' }>>();
    for (const message of messages) {
      const anchor = artifactTranscriptAnchor(message);
      if (anchor && !this.liveArtifactAnchorObserved) this.lastArtifactAnchor = anchor;
      const semantic = planSemanticFromMessage(message);
      if (semantic && message.type === 'task-list-state') latest.set(semantic.planKey, message);
    }
    for (const [planKey, message] of latest) {
      // Live evidence already observed on this owner is newer than an attach snapshot. This also
      // closes the getHistory race: a plan emitted while history is loading must not be overwritten.
      if (!this.currentPlans.has(planKey) && message.status !== 'cleared') this.currentPlans.set(planKey, message);
    }
  }

  /** Seed the pre-resync boundary from an attach frame the client accepted. Later attaches must not
   *  move an owned connection backwards; successful resyncs advance this cursor internally. */
  acceptResyncHistoryCursor(cursor: string | undefined): void {
    if (!cursor || this.resyncBaselineCursor !== undefined) return;
    this.resyncBaselineCursor = cursor;
  }

  currentPlan(planKey: unknown): Extract<AgentMessage, { type: 'task-list-state' }> | undefined {
    return typeof planKey === 'string' ? this.currentPlans.get(planKey) : undefined;
  }

  private observePlan(message: AgentMessage): void {
    const semantic = planSemanticFromMessage(message);
    if (!semantic || message.type !== 'task-list-state') return;
    if (message.status === 'cleared') this.currentPlans.delete(semantic.planKey);
    else this.currentPlans.set(semantic.planKey, message);
  }

  updateInfo(info: SessionInfo): void {
    if (!replaceInfo(this.conn.info, info)) {
      console.warn(`[broker] rejected malformed SessionInfo update for ${this.conn.info.tool}/${this.conn.info.id}`);
      return;
    }
    // A broker write, not an adapter one: record it so the next fold does not read it back as an
    // adapter-side transition. Callers that must not weaken this owner already pass `mc.status`.
    this.observedConnStatus = this.conn.info.status;
    this.broadcastSession(this.conn.info);
  }

  /** Swap the underlying connection while preserving websocket clients. Used when an Observe attach
   *  becomes True Sync because an external terminal bridge appeared after the app was already open. */
  replaceConnection(conn: SessionConnection): void {
    if (conn === this.conn) {
      this.broadcastSession(conn.info);
      return;
    }
    const retainedBefore = this.requiresAttentionRetention;
    const old = this.conn;
    old.setClientCount?.(0);
    try {
      this.unsub();
    } catch {
      /* ignore */
    }
    this.conn = conn;
    this.unsub = conn.subscribe((m) => this.push(m));
    this.watchBackgroundWork(conn);
    conn.setClientCount?.(this.clients.size);
    this.clearLiveText();
    this.noteHistoryWrite();
    this.liveRunning = conn.info.status !== 'idle';
    this.liveNeedsInput = conn.info.status === 'needs-input';
    this.observedConnStatus = conn.info.status;
    this.pendingInput.clear();
    this.pendingQueuedUserKeys.clear();
    this.pendingQueuedRevision += 1;
    this.currentPlans.clear();
    this.clearLiveAttentionEvidence();
    this.adoptedLineage.clear();
    this.adoptDiscoveredLineage();
    this.updateInfo(conn.info);
    void this.refreshPendingQueuedUsers();
    // A transport swap can hide turns that went through the OTHER owner before the swap: the new
    // conn's subscription only carries FUTURE events. Concretely: a terminal joins the codex daemon
    // and the user types within the sync-watch window (~2.5s poll + fold) — that message reached the
    // thread but the old stdio rival never relayed it, and without a resync it stays invisible on
    // every attached socket forever (issues-part2 item-15 re-flag: "message not shown in the app").
    // Same window exists for the pi-bridge adopt path (typed between TUI start and bridge hello).
    if (this.clients.size > 0) void this.resync().catch(() => {});
    if (retainedBefore !== this.requiresAttentionRetention) {
      this.attentionHooks.onRetentionChanged?.(this.conn.info, this.requiresAttentionRetention);
    }
    void old.close().catch(() => {});
  }

  /** Read a workspace file and push it to clients as a file-artifact: inline (data URL) when small,
   *  metadata-only when too big. HTML is bundled (local images/css/js inlined as data-URIs) so it
   *  renders standalone in the app's sandboxed iframe — there are no sibling files on the phone. */
  private emitArtifact(
    full: string,
    name: string,
    size: number,
    opts?: { proactive?: boolean; transcriptAnchor?: ArtifactTranscriptAnchor },
  ): boolean {
    const emissionVersion = ++this.artifactEmissionSequence;
    const mime = mimeFromName(name);
    const rel = this.cwd && isWithin(this.cwd, full) ? relative(this.cwd, full) : basename(name);
    const base: AgentMessage & { type: 'file-artifact' } = {
      type: 'file-artifact',
      name: basename(name),
      mimeType: mime,
      path: rel,
      size,
      proactive: opts?.proactive,
      transcriptAnchor: opts?.transcriptAnchor ?? this.lastArtifactAnchor ?? { type: 'unavailable' },
    };
    if (size > 5_000_000) {
      // Too big to inline. With the artifact store enabled, copy bytes into durable
      // content-addressed storage and surface a lazy ref; otherwise fall back to metadata only.
      const fallback: AgentMessage & { type: 'file-artifact' } = {
        ...base,
        artifactKey: artifactKeyFor(rel, `emission:${emissionVersion}`),
      };
      if (!this.artifactStore) {
        this.pushArtifact(fallback);
        return true;
      }
      try {
        this.pushArtifact(this.artifactStore.copyFile(
          this.sessionRef(),
          base,
          full,
          undefined,
          { sessionQualified: true },
        ));
        return true;
      } catch {
        return false;
      }
    }
    try {
      let buf = readFileSync(full);
      if (mime.includes('html')) buf = Buffer.from(this.bundleHtml(full, buf.toString('utf8')), 'utf8');
      if (this.artifactStore) {
        this.pushArtifact(this.artifactStore.putBytes(
          this.sessionRef(),
          base,
          buf,
          mime,
          undefined,
          { sessionQualified: true },
        ));
      } else {
        this.pushArtifact({ ...base, url: `data:${mime};base64,${buf.toString('base64')}` });
      }
      return true;
    } catch {
      return false;
    }
  }

  private sessionRef(): { tool: string; id: string } {
    return { tool: this.conn.info.tool, id: this.conn.info.id };
  }

  /** Fan a broker-injected artifact out live AND remember it (deduped by artifact identity, never
   *  path alone) so it survives a reattach or a history-reset — neither of which replays the agent's
   *  history would include it. */
  /** Owner cleanup updates the existing artifact placement without agent input. */
  publishArtifactRetirement(message: AgentMessage & { type: 'file-artifact' }): void {
    if (message.removedAt === undefined) throw new Error('Artifact retirement required');
    this.pushArtifact(message);
  }

  private pushArtifact(message: AgentMessage & { type: 'file-artifact' }): void {
    // Replace exact repeats, but keep distinct versions at the same path as durable session record.
    const key = artifactIdentity(message);
    const i = this.artifacts.findIndex((a) => a.type === 'file-artifact' && artifactIdentity(a) === key);
    if (i >= 0) this.artifacts.splice(i, 1, message);
    else this.artifacts.push(message);
    if (this.artifacts.length > this.artifactReplayLimit) {
      this.artifacts.splice(0, this.artifacts.length - this.artifactReplayLimit);
    }
    this.push(message);
  }

  /** Broker-injected artifacts to replay AFTER history on attach / resync (atomic snapshot, like
   *  {@link liveSnapshot}). A copy so a concurrent surface can't mutate it mid-iteration. */
  artifactSnapshot(): AgentMessage[] {
    return [...this.artifacts];
  }

  /** If this message is a successful native `write` of a deliverable-type file inside cwd, surface
   *  it as an artifact — so "make an html/pdf and send it to me" works with zero extra agent context.
   *  Source-code churn (.ts/.py/…) is excluded by {@link DELIVERABLE}; edits aren't 'write'. */
  private maybeSurfaceWrite(message: AgentMessage): void {
    if (message.type !== 'tool-result' || message.isError || message.pending) return;
    // Case-INSENSITIVE. Each adapter chooses the string it normalises its
    // native write tool to, and the comparison here used to be exact: OpenCode
    // emits 'write' and matched, while Claude and Kimi both emit 'Write' and
    // were excluded from a working feature by a capital letter. Auto-surface
    // was OpenCode-only by accident, not by design. Every other guard is
    // unchanged — isError above, DELIVERABLE, containment, and the symlink and
    // regular-file checks below — because ownership comes from the ManagedConn
    // that received the tool-result, not from the name on it.
    if (message.toolName?.toLowerCase() !== 'write') return;
    const p = message.path;
    if (!p || !this.cwd) return;
    if (!DELIVERABLE.has(extname(p).toLowerCase())) return;
    const abs = resolve(this.cwd, p); // p is usually absolute; resolve tolerates relative too
    if (!isWithin(this.cwd, abs)) return; // never surface a write that escaped the workspace
    try {
      validateResolvedWorkspacePath(this.cwd, abs);
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return;
      // The exact session's native write result is the ownership proof. The
      // artifact store content-addresses repeats and versions changed bytes.
      // NO `proactive`: the agent wrote this file, it did not send it. Stamping
      // it here is what made the flag unreadable — a `.md` the agent merely
      // wrote looked identical to one it handed over. The card carries the same
      // open and download actions either way.
      this.emitArtifact(abs, basename(abs), st.size, {
        transcriptAnchor: artifactTranscriptAnchor(message),
      });
    } catch {
      /* gone/unreadable */
    }
  }

  /** Deliver an explicit file (the agent's send_file tool, any type) from inside cwd. Returns a
   *  short status the tool relays back to the model. Bypasses the DELIVERABLE filter on purpose. */
  async surfaceExplicit(rawPath: string): Promise<{ ok: boolean; detail: string }> {
    if (!this.cwd) return { ok: false, detail: 'no workspace dir for this session' };
    const abs = resolve(this.cwd, rawPath);
    if (!isWithin(this.cwd, abs)) return { ok: false, detail: 'path is outside the workspace' };
    await this.seedArtifactAnchor();
    try {
      validateResolvedWorkspacePath(this.cwd, abs);
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, detail: 'not a regular file' };
      if (!this.emitArtifact(abs, basename(abs), st.size, { proactive: true })) {
        return { ok: false, detail: 'artifact could not be stored within broker limits' };
      }
      return { ok: true, detail: `sent ${basename(abs)} (${st.size} bytes) to the user` };
    } catch {
      return { ok: false, detail: 'file not found' };
    }
  }

  /** Store a file the session-outbox dispatcher accepted from this connection's own capability
   *  directory. The bytes were already read without following links; the artifact path is the bare
   *  name, never the capability directory. Delivered as sent, like {@link surfaceExplicit}. */
  async surfaceSessionOutboxFile(file: { name: string; bytes: Buffer }): Promise<boolean> {
    if (!this.artifactStore) return false;
    const conn = this.conn;
    await this.seedArtifactAnchor();
    if (this.conn !== conn) return false;
    const name = basename(file.name);
    const mime = mimeFromName(name);
    try {
      this.pushArtifact(this.artifactStore.putBytes(
        this.sessionRef(),
        {
          type: 'file-artifact',
          name,
          mimeType: mime,
          path: name,
          size: file.bytes.byteLength,
          proactive: true,
          transcriptAnchor: this.lastArtifactAnchor ?? { type: 'unavailable' },
        },
        file.bytes,
        mime,
        undefined,
        { sessionQualified: true },
      ));
      return true;
    } catch {
      return false;
    }
  }

  /** A send can precede the first app attach. Find its native position without
   * retaining a whole transcript, and never overwrite live evidence that raced
   * the read. Workspace validation stays AFTER this await. */
  private async seedArtifactAnchor(): Promise<void> {
    if (this.lastArtifactAnchor) return;
    const conn = this.conn;
    let candidate: ArtifactTranscriptAnchor | undefined;
    const observe = (message: AgentMessage): boolean => {
      candidate = artifactTranscriptAnchor(message) ?? candidate;
      return true;
    };
    try {
      if (conn.openHistorySnapshot) {
        const snapshot = await conn.openHistorySnapshot();
        if (snapshot) {
          const start = Math.max(0, snapshot.count - 32);
          const page = await snapshot.reader.read(Array.from({ length: snapshot.count - start }, (_, i) => start + i));
          if (page && 'messages' in page) for (const message of page.messages) observe(message);
        }
      } else if (conn.captureHistorySnapshot) {
        const captured = await conn.captureHistorySnapshot({
          readsBoundedTailOnly: true,
          accept: observe,
          suppressStateAuthority() { /* only transcript identity is observed */ },
        });
        if (!captured || 'refusal' in captured) candidate = undefined;
      } else {
        for (const message of await conn.getHistory()) observe(message);
      }
      if (this.conn === conn && !this.lastArtifactAnchor) this.lastArtifactAnchor = candidate;
    } catch {
      // The file still reaches Files when its original position is unavailable.
    }
  }

  /** Inline an HTML file's LOCAL asset references (img/script src, link href) as data-URIs so the
   *  artifact is self-contained. Remote (http/data/protocol-relative) refs are left untouched; only
   *  files inside cwd are inlined (no path escape). */
  private bundleHtml(htmlPath: string, html: string): string {
    const baseDir = dirname(htmlPath);
    const inline = (u: string): string | null => {
      if (!u || /^(https?:|data:|blob:|#|mailto:|tel:|\/\/)/i.test(u)) return null;
      const clean = u.split(/[#?]/)[0] ?? '';
      if (!clean) return null;
      const abs = resolve(baseDir, clean);
      if (!this.cwd || !isWithin(this.cwd, abs)) return null;
      try {
        validateResolvedWorkspacePath(this.cwd, abs);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 5_000_000) return null;
        return `data:${mimeFromName(abs)};base64,${readFileSync(abs).toString('base64')}`;
      } catch {
        return null;
      }
    };
    html = html.replace(/(<(?:img|script)\b[^>]*?\bsrc\s*=\s*)(["'])(.*?)\2/gi, (m, pre, q, u) => {
      const d = inline(u);
      return d ? `${pre}${q}${d}${q}` : m;
    });
    html = html.replace(/(<link\b[^>]*?\bhref\s*=\s*)(["'])(.*?)\2/gi, (m, pre, q, u) => {
      const d = inline(u);
      return d ? `${pre}${q}${d}${q}` : m;
    });
    return html;
  }

  private push(message: AgentMessage): void {
    if (
      message.type === 'metadata-update' &&
      (message.key === 'sessionInfo' || message.key === 'session-info')
    ) {
      if (applySessionInfoPatch(this.conn.info, message.value)) {
        this.broadcastSession(this.conn.info);
      } else {
        console.warn('[hub] rejected invalid sessionInfo metadata update');
      }
      return;
    }
    // Out-of-band transcript change (undo/redo): re-pull the revert-filtered history and re-push
    // it wholesale instead of forwarding a chat message — the only way bubbles can *disappear*.
    if (message.type === 'history-reset') {
      this.historyEpoch += 1;
      this.clearLiveText();
      this.lastArtifactAnchor = undefined;
      this.liveArtifactAnchorObserved = false;
      void this.refreshPendingQueuedUsers();
      this.currentPlans.clear();
      this.resyncResetPending = true;
      this.resyncResetNotice = message.notice;
      void this.resync(message.notice);
      return;
    }
    if (isCursorDurableMessage(message) && message.type !== 'status' && message.type !== 'metadata-update') {
      this.noteHistoryWrite();
    }
    this.observePlan(message);
    const artifactAnchor = artifactTranscriptAnchor(message);
    if (artifactAnchor) {
      this.lastArtifactAnchor = artifactAnchor;
      this.liveArtifactAnchorObserved = true;
    }
    this.accumulateLive(message);
    try {
      this.attentionHooks.onMessage?.(this.conn.info, message);
    } catch (error) {
      console.warn('[hub] attention message observer failed:', error instanceof Error ? error.message : String(error));
    }
    // A resync snapshot read is in flight: record the frame for post-snapshot replay so the wire
    // ENDS as [snapshot][newer live frames] without stalling live delivery — see resyncNow().
    if (this.resyncReplay !== null && !this.resyncReplayOverflow) {
      const bytes = retainedMessageBytes(message);
      if (
        this.resyncReplay.length >= MAX_LIVE_REPLAY_MESSAGES
        || this.resyncReplayBytes + bytes > MAX_LIVE_REPLAY_BYTES
      ) {
        this.resyncReplayOverflow = true;
      } else {
        this.resyncReplay.push(message);
        this.resyncReplayBytes += bytes;
      }
    }
    this.broadcastLive(message);
    if (this.resyncResetPending && this.resyncReplay === null) this.scheduleResyncRetry();
    // After the tool-result is delivered, auto-surface a deliverable file the agent just wrote,
    // so "make an html/pdf and send it to me" works with no extra agent context.
    this.maybeSurfaceWrite(message);
  }

  private broadcastLive(message: AgentMessage): void {
    this.recordLiveBeyondResyncBaseline(message);
    const seq = ++this.seq;
    const bytes = retainedMessageBytes(message);
    if (bytes <= MAX_LIVE_REPLAY_BYTES) {
      while (
        this.ring.length > 0
        && (this.ring.length >= MAX_LIVE_REPLAY_MESSAGES || this.ringBytes + bytes > MAX_LIVE_REPLAY_BYTES)
      ) {
        const removed = this.ring.shift();
        if (removed) this.ringBytes -= removed.bytes;
      }
      this.ring.push({ seq, message, bytes });
      this.ringBytes += bytes;
    } else {
      this.ring.length = 0;
      this.ringBytes = 0;
    }
    for (const c of this.clients) c({ kind: 'message', seq, message });
  }

  private recordLiveBeyondResyncBaseline(message: AgentMessage): void {
    if (
      this.resyncReplay === null &&
      this.resyncBaselineLiveRowsUsable &&
      liveOverlapKey(message) === undefined &&
      isCursorDurableMessage(message)
    ) {
      this.resyncBaselineLiveRowCount += 1;
      if (this.resyncBaselineLiveRowCount > 3000) {
        // We can no longer prove which suffix occurrences predate the next replay window. Keep no
        // partial budget: conservative replay may duplicate, whereas a partial budget can lose data.
        this.resyncBaselineLiveRowsUsable = false;
        this.resyncBaselineLiveRows.clear();
        this.resyncBaselineLiveRowBytes = 0;
      } else {
        const json = canonicalMessageJson(message);
        const previous = this.resyncBaselineLiveRows.get(json) ?? 0;
        const bytes = previous === 0 ? Buffer.byteLength(json, 'utf8') : 0;
        if (bytes > MAX_LIVE_REPLAY_BYTES
          || this.resyncBaselineLiveRowBytes + bytes > MAX_LIVE_REPLAY_BYTES) {
          this.resyncBaselineLiveRowsUsable = false;
          this.resyncBaselineLiveRows.clear();
          this.resyncBaselineLiveRowBytes = 0;
        } else {
          this.resyncBaselineLiveRows.set(json, previous + 1);
          this.resyncBaselineLiveRowBytes += bytes;
        }
      }
    }
  }

  /** Write this wrapper's own projection onto the adapter-owned SessionInfo, recording it so the
   *  adapter-transition fold below cannot read the broker's own write back as adapter evidence. */
  private applyManagedStatus(status: SessionInfo['status']): void {
    this.conn.info.status = status;
    this.observedConnStatus = status;
  }

  /**
   * Adopt a run-state transition the ADAPTER made on `conn.info` without emitting a frame (R0c.4).
   *
   * This is the one repair path for the edge-latch: the frame stream is the normal channel, and an
   * adapter that corrects itself out-of-band (Codex `markRunning`/`markIdle` from native
   * reconciliation) would otherwise diverge from this wrapper forever. It is deliberately NOT a
   * freshness rule and not an inferred-state channel — the value adopted is the owned connection's
   * own projection, the same authority `status` already publishes. A pending permission/question
   * still outranks it, exactly as in {@link status}.
   */
  private foldAdapterStatusTransition(): void {
    const current = this.conn.info.status;
    if (current === this.observedConnStatus || this.foldingAdapterStatus) return;
    this.observedConnStatus = current;
    this.liveNeedsInput = current === 'needs-input';
    if (this.liveRunning && current === 'idle') this.noteHistoryWrite();
    this.liveRunning = current !== 'idle';
    // One run-state representation: write the managed projection back, so `conn.info.status` and the
    // published owner status cannot disagree even for one frame. Only pendingInput can differ from
    // the adopted value — a real BLOCKING permission/question outranks a bare `working`, exactly as
    // in {@link status}.
    const projected = this.liveNeedsInput || anyBlockingPendingInput(this.pendingInput)
      ? 'needs-input'
      : this.liveRunning ? 'working' : 'idle';
    if (projected !== current) {
      this.conn.info.status = projected;
      this.observedConnStatus = projected;
    }
    // A silent adapter correction is still a run-state transition: an attached client must not have
    // to wait for the roster poll. Re-entrant by construction (the broadcast observer re-reads
    // `status`), but bounded — the observed value is updated FIRST, so the nested fold is a no-op.
    this.foldingAdapterStatus = true;
    try {
      this.broadcastSession(this.conn.info);
    } finally {
      this.foldingAdapterStatus = false;
    }
  }

  /** Track in-flight streamed text so a late joiner can be caught up (see {@link liveSnapshot}). */
  private accumulateLive(message: AgentMessage): void {
    const retainedBefore = this.requiresAttentionRetention;
    const statusBefore = this.conn.info.status;
    const updatedAtBefore = this.conn.info.updatedAt;
    if (message.type === 'user-message' && message.key) {
      const before = this.pendingQueuedUserKeys.size;
      if (message.queued === true) this.pendingQueuedUserKeys.add(message.key);
      else this.pendingQueuedUserKeys.delete(message.key);
      if (this.pendingQueuedUserKeys.size !== before) this.pendingQueuedRevision += 1;
    }
    if (message.type === 'status') this.runningDetail = message.status === 'running' ? message.detail : undefined;
    else if (['model-output', 'thinking', 'tool-call', 'tool-result'].includes(message.type)) this.runningDetail = undefined;
    if ((message.type === 'model-output' || message.type === 'thinking') && message.key) {
      const cur = this.liveText.get(message.key);
      if (!cur && this.liveText.size >= MAX_LIVE_TEXT_KEYS) {
        this.liveTextTruncated = true;
      } else {
        const candidate = message.text != null ? message.text : (cur?.text ?? '') + (message.delta ?? '');
        const oldBytes = cur?.bytes ?? 0;
        const allowedBytes = Math.min(
          MAX_LIVE_TEXT_PER_KEY_BYTES,
          MAX_LIVE_TEXT_TOTAL_BYTES - (this.liveTextBytes - oldBytes),
        );
        const text = utf8Prefix(candidate, Math.max(0, allowedBytes));
        const bytes = Buffer.byteLength(text, 'utf8');
        this.liveTextBytes += bytes - oldBytes;
        this.liveText.set(message.key, { type: message.type, text, bytes });
        if (bytes < Buffer.byteLength(candidate, 'utf8')) this.liveTextTruncated = true;
      }
    } else if (message.type === 'permission-request' || message.type === 'question-request') {
      this.pendingQueuedRevision += 1;
      if (isBlockingPendingInput(message)) this.liveNeedsInput = false;
      this.pendingInput.set(message.requestId, message);
      // A nonblocking question never forces needs-input — but a blocking sibling already in the
      // map still does, which `this.status` recomputes correctly.
      this.applyManagedStatus(isBlockingPendingInput(message) ? 'needs-input' : this.status);
    } else if (message.type === 'permission-resolved' || message.type === 'question-resolved') {
      this.pendingQueuedRevision += 1;
      // A duplicate or orphan resolution is not a state transition. In
      // particular, do not let an old cached resolution recompute/broadcast
      // status for an unrelated live request.
      if (this.pendingInput.delete(message.requestId)) {
        this.applyManagedStatus(this.status);
      }
    } else if (message.type === 'status') {
      // A replacement's needs-input seed is provisional until this owner emits its first exact
      // status frame. A real permission/question remains authoritative in pendingInput below.
      this.liveNeedsInput = false;
      if (message.status === 'idle') {
        if (this.liveRunning) this.noteHistoryWrite();
        this.liveRunning = false;
        this.clearLiveText(); // turn finished → those parts are now in history; reset the accumulator
      } else if (message.status === 'running') {
        this.liveRunning = true;
      }
      this.applyManagedStatus(this.status);
    } else if (message.type === 'run-summary') {
      if (message.status === 'running') this.activeRunKeys.add(message.key);
      else {
        this.activeRunKeys.delete(message.key);
        // A connection's SessionInfo starts at attach time. Advance recency from
        // the native completion evidence so Idle enters the settled roster band
        // at the time the run finished, without waiting for another disk sweep.
        const completedAt = message.completedAt;
        if (typeof completedAt === 'number' && Number.isFinite(completedAt) &&
            completedAt >= 0 && (this.conn.info.updatedAt === undefined || completedAt > this.conn.info.updatedAt)) {
          this.conn.info.updatedAt = completedAt;
        }
      }
    } else if (message.type === 'goal-state') {
      const key = message.key ?? 'current';
      if (message.status === 'active') this.activeGoalKeys.add(key);
      else this.activeGoalKeys.delete(key);
    }
    const retainedAfter = this.requiresAttentionRetention;
    if (retainedBefore !== retainedAfter) {
      try {
        this.attentionHooks.onRetentionChanged?.(this.conn.info, retainedAfter);
      } catch (error) {
        console.warn('[hub] attention retention observer failed:', error instanceof Error ? error.message : String(error));
      }
    }
    // Publish both state transitions and completion recency. Idle may precede
    // its final run-summary, so a timestamp-only change still needs a frame.
    if (this.conn.info.status !== statusBefore || this.conn.info.updatedAt !== updatedAtBefore) this.broadcastSession(this.conn.info);
  }

  /** Whether a turn is running now. The newest durable text row can then still be growing in the
   *  live stream, so a `history-refresh` leaves it for a later frame. */
  turnInFlight(): boolean {
    return this.liveRunning;
  }

  private historyWriteCount = 0;

  /**
   * Moves whenever a history snapshot read before now may be behind this session: a transcript row
   * arrived live, a turn ended (the rows it wrote are final only now), or the connection was
   * replaced. An adapter's source revision does not always move with every write (OpenCode's moves
   * only every few), so a pooled snapshot is trusted as current only while this count is where it
   * was when the snapshot was read.
   */
  get liveHistoryWrites(): number {
    return this.historyWriteCount;
  }

  private noteHistoryWrite(): void {
    this.historyWriteCount += 1;
  }

  /** Why this session refuses a `history-refresh`, or undefined when it serves one. A connection
   *  that keys live rows differently from their history rows would have every restated row shown
   *  twice (see `SessionConnection.liveRowsRekeyedInHistory`). */
  historyRefreshRefusal(): string | undefined {
    return this.conn.liveRowsRekeyedInHistory === true
      ? 'This session keys its live rows differently from its saved history, so refreshing would show them twice.'
      : undefined;
  }

  /** See {@link historyEpoch}. */
  get historyReplacementEpoch(): number {
    return this.historyEpoch;
  }

  /**
   * Sends one `history-refresh` answer (contract revision 28) to [client], read while the
   * replacement epoch was [epoch]. A reset or resync since then replaced every window, so the frame
   * would describe history the client no longer holds: it is not sent, and the caller answers with
   * a retryable refusal. Returns whether the frame was sent.
   */
  deliverHistoryRefresh(
    client: Client,
    epoch: number,
    frame: Extract<WireEvent, { kind: 'history' }>,
  ): boolean {
    if (epoch !== this.historyEpoch || !this.clients.has(client)) return false;
    client(frame);
    return true;
  }

  /** Accumulated in-flight text as replayable messages — sent to a client right after history so
   *  it sees text streamed before it attached. Captured atomically with addClient (no await between).
   *  Leads with a `running` status if a turn is in flight, so a mid-turn joiner doesn't show idle. */
  liveSnapshot(): AgentMessage[] {
    const out: AgentMessage[] = [...this.liveText].map(([key, v]) => ({ type: v.type, key, text: v.text }) as AgentMessage);
    if (this.liveRunning) out.unshift({ type: 'status', status: 'running' });
    if (this.liveTextTruncated) {
      out.push({
        type: 'notice',
        message: 'Earlier in-flight output exceeded the broker replay window; reconnect after the turn completes to load durable history.',
      });
    }
    // After the text, because a client takes later output as the end of the wait.
    if (this.liveRunning && this.runningDetail) out.push({ type: 'status', status: 'running', detail: this.runningDetail });
    out.push(...this.pendingInput.values());
    return out;
  }

  private clearLiveText(): void {
    this.liveText.clear();
    this.liveTextBytes = 0;
    this.liveTextTruncated = false;
  }

  private async refreshPendingQueuedUsers(): Promise<void> {
    const conn = this.conn;
    const revision = this.pendingQueuedRevision;
    if (!conn.getPending) {
      // Queued-user keys are re-derived from the refreshed history, so dropping them is safe.
      // `pendingInput` is NOT: without `getPending` there is no authoritative pending list to
      // rebuild it from, and the live `permission-request`/`question-request` map is the only
      // record that this session is blocked on the user. Clearing it here made a blocked OpenCode
      // or Antigravity session publish idle/working, hid its approval card with no way to answer,
      // and dropped attention retention so the session became evictable while still waiting. A
      // stale card the user can still act on is strictly better than a live one that vanishes.
      this.pendingQueuedUserKeys.clear();
      this.pendingQueuedRevision += 1;
      return;
    }
    const retainedBefore = this.requiresAttentionRetention;
    let pending: AgentMessage[];
    try {
      pending = await conn.getPending();
    } catch {
      return;
    }
    if (this.conn !== conn || this.pendingQueuedRevision !== revision) return;
    this.pendingQueuedUserKeys.clear();
    // The blocking set BEFORE this refresh replaces it. Every other site that
    // mutates `pendingInput` recomputes status from it — the `permission-resolved`
    // branch calls `applyManagedStatus(this.status)` exactly when a delete lands.
    // This one did not, so a request answered in the tool's OWN terminal (which
    // reaches us as a history-reset, not a resolution frame) emptied the map and
    // left `needs-input` standing: the card disappears and the badge does not,
    // with no later transition able to repair it because the folded status and
    // the observed status already agree.
    const blockingBefore = anyBlockingPendingInput(this.pendingInput);
    const surfacedBefore = [...this.pendingInput.keys()];
    this.pendingInput.clear();
    for (const message of pending) {
      if (message.type === 'user-message' && message.queued === true && message.key) {
        this.pendingQueuedUserKeys.add(message.key);
      } else if (message.type === 'permission-request' || message.type === 'question-request') {
        this.pendingInput.set(message.requestId, message);
      }
    }
    this.pendingQueuedRevision += 1;
    // A request answered in the tool's own terminal leaves no resolution frame, only this shorter
    // list. `pendingInput` is emptied on every connection swap, so everything in it before this
    // refresh was surfaced by THIS connection, and an omission is this connection withdrawing it:
    // a fresh connection's partial view of an older owner's requests can never reach here.
    const withdrawn = surfacedBefore.filter((requestId) => !this.pendingInput.has(requestId));
    if (withdrawn.length > 0 && conn.pendingListMayOmitOpenRequests !== true) {
      try {
        this.attentionHooks.onPendingWithdrawn?.(conn.info, withdrawn);
      } catch (error) {
        console.warn('[hub] attention pending observer failed:', error instanceof Error ? error.message : String(error));
      }
    }
    // Request ids can stay the same while blocking changes. Only a changed blocking
    // projection needs a status write; pending retention is reconciled separately below.
    if (anyBlockingPendingInput(this.pendingInput) !== blockingBefore) {
      this.applyManagedStatus(this.status);
    }
    const retainedAfter = this.requiresAttentionRetention;
    if (retainedBefore !== retainedAfter) {
      try {
        this.attentionHooks.onRetentionChanged?.(this.conn.info, retainedAfter);
      } catch (error) {
        console.warn('[hub] attention retention observer failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Re-fetch history and broadcast a fresh snapshot (+ optional system note) to all clients.
   *  Overlapping calls are chained so only one read/broadcast cycle records raced live frames
   *  at a time (see {@link resyncReplay}). */
  private resync(notice?: string): Promise<void> {
    const run = this.resyncChain.then(() => this.resyncNow(notice));
    this.resyncChain = run.catch(() => {});
    return run;
  }

  private async resyncNow(notice?: string): Promise<void> {
    // The history read races live delivery: a frame broadcast while getHistory() is pending can
    // carry content the snapshot has not persisted yet, so the snapshot that then REPLACES the
    // client's window would silently drop it (2026-08-28 stale-resync review). Record every frame
    // that races the cycle and reconcile it after the snapshot: live delivery never stalls, and
    // every client converges on [authoritative snapshot][everything newer].
    this.resyncReplay = [];
    this.resyncReplayBytes = 0;
    this.resyncReplayOverflow = false;
    const acceptedCursor = this.resyncBaselineCursor;
    const preWindowLiveRows = this.resyncBaselineLiveRowsUsable
      ? new Map(this.resyncBaselineLiveRows)
      : null;
    let sent: {
      frame: AgentMessage[];
      derived: AgentMessage[];
      persistedAfterBaseline: AgentMessage[];
      reachableBehindFrame: AgentMessage[];
      pagedText: ReadonlyMap<string, number>;
    } | null = null;
    try {
      if (this.conn.openHistorySnapshot) {
        const snapshot = await this.conn.openHistorySnapshot().catch(() => undefined);
        if (!snapshot || snapshot.count === 0) return;
        const cache = await storedHistoryIndex(snapshot).catch(() => undefined);
        if (!cache) return;
        const egresses = [...this.clients].map((client) => client.historyEgress);
        const measure = (message: AgentMessage): number => Math.max(estimatedClientDecodedBytes(message),
          ...egresses.map((egress) => estimatedClientDecodedBytes(egress ? egress(message) : message)));
        const attached = await cache.loadAttach(undefined, RESYNC_MAX_MESSAGES, undefined, RESYNC_MAX_DECODED_BYTES, measure, this.liveRunning).catch(() => undefined);
        if (!attached || !('messages' in attached)) return;
        // A keyless occurrence racing the scan cannot be identified from a
        // bounded tail alone. Keep the already-delivered view and retry from
        // the completed index instead of replaying/deduplicating by guesswork.
        if (this.resyncReplayOverflow || this.resyncReplay.some((message) => liveOverlapKey(message) === undefined)) {
          this.resyncResetPending = true;
          this.resyncResetNotice = notice;
          this.scheduleResyncRetry();
          return;
        }
        this.observeHistory([...attached.messages, ...attached.derivedMessages]);
        this.ring.length = 0; this.ringBytes = 0; this.historyEpoch += 1;
        sent = { frame: attached.messages, derived: attached.derivedMessages, persistedAfterBaseline: [], reachableBehindFrame: [],
          pagedText: attached.olderCursor && [...this.clients].every((client) => client.historyPagingRefused?.() !== true)
            ? attached.deliveredText : new Map() };
        for (const client of this.clients) {
          client({ kind: 'history', messages: attached.messages, reset: true, cursor: attached.cursor,
            ...(attached.truncated ? { truncated: attached.truncated } : {}),
            ...(attached.olderCursor ? { olderCursor: attached.olderCursor } : {}),
            ...(attached.hasEarlier ? { hasEarlier: true } : {}),
            ...(client.historyPagingRefused?.() !== true ? { endCursor: attached.endCursor, newerHistory: true as const } : {}),
          });
          for (const message of attached.derivedMessages) client({ kind: 'message', seq: ++this.seq, message });
          for (const artifact of this.artifacts) client({ kind: 'message', seq: ++this.seq, message: artifact });
          if (notice) client({ kind: 'notice', message: notice });
        }
        this.resyncBaselineCursor = attached.cursor;
        this.resyncBaselineLiveRows.clear(); this.resyncBaselineLiveRowCount = 0; this.resyncBaselineLiveRowBytes = 0;
        this.resyncBaselineLiveRowsUsable = true; this.resyncResetPending = false; this.resyncResetNotice = undefined;
        if (this.pendingResyncRetry) clearTimeout(this.pendingResyncRetry);
        this.pendingResyncRetry = undefined;
        return;
      }
      let full = await this.conn.getHistory().catch(() => null);
      // An EMPTY snapshot here is almost always a transient read (the CLI mid-rewrite at a compaction
      // boundary, or a fork transcript not flushed yet) — pushing it would WIPE every client's thread
      // until a manual refresh (issues-part2 "/compact removes/cleared the displayed messages"). Retry
      // once, then keep the current view rather than destroy it; the next reset/turn will resync.
      if (!full || full.length === 0) {
        await new Promise((r) => setTimeout(r, 1500));
        full = await this.conn.getHistory().catch(() => null);
      }
      if (!full || full.length === 0) return;
      // A second read can catch a keyless row that persisted late, but it is NOT the baseline: the
      // first read may already contain the raced occurrence. The accepted cursor captured above is
      // the only boundary known to precede this replay window.
      if (this.resyncReplay.some((message) => liveOverlapKey(message) === undefined)) {
        const refreshed = await this.conn.getHistory().catch(() => null);
        if (refreshed && refreshed.length > 0) {
          full = refreshed;
        }
      }
      // The paging route refuses every page of a source without an identity, so the frame may name
      // a page boundary only when there is one (probed after the read it describes).
      const source = validHistorySourceIdentity(
        await (async () => this.conn.getHistorySourceIdentity?.())().catch(() => undefined),
      );
      // The reset would erase live frames we deliberately stopped retaining. Abort this resync;
      // clients already received those frames live and can retry from durable history later.
      if (this.resyncReplayOverflow) return;
      this.observeHistory(full);
      // Same shape as initial attach: durable rows travel in ONE authoritative frame — explicit
      // `reset` (the client replaces its window instead of inferring how to merge an unlabeled
      // snapshot) with a full-prefix cursor (the next reattach is an incremental delta) — and the
      // derived overlays replay after it. The cap is the same state-aware projection as attach:
      // a raw slice loses durable panels/goal state that may not recur in the transcript tail.
      // Governing doc: docs/architecture/client-ui.md
      // The trailing pending/running projections replay with the overlays: they are not history
      // yet, and a cursor over them would diverge on the next read (see cursorDurableHistory).
      const split = cursorDurableHistory(full);
      // While a turn runs the frame ends at the running-turn hold, and the rows the turn may still
      // rewrite replay after it with the overlays (see holdRunningTurn).
      const { framed: durable, held } = this.liveRunning
        ? holdRunningTurn(split.durable)
        : { framed: split.durable, held: [] as AgentMessage[] };
      const derived = held.length > 0 ? [...held, ...split.derived] : split.derived;
      // One frame goes to every subscriber, so it is measured on the LARGEST shape any of them
      // receives (each subscriber's own egress, e.g. a reference-mode socket's `diffRef`): every
      // subscriber's delivered frame then stays within the bound.
      const egresses = [...this.clients].map((client) => client.historyEgress);
      const measure = (message: AgentMessage): number => {
        if (egresses.length === 0) return estimatedClientDecodedBytes(message);
        let bytes = 0;
        for (const egress of egresses) {
          const size = estimatedClientDecodedBytes(egress ? egress(message) : message);
          if (size > bytes) bytes = size;
        }
        return bytes;
      };
      const delta = capHistoryDelta(
        historyDelta(durable),
        RESYNC_MAX_MESSAGES,
        durable.length,
        RESYNC_MAX_DECODED_BYTES,
        { history: durable, measure },
      );
      // A page boundary is permission for a client to release the frame's rows, so it is named only
      // where a page request can serve it: a versioned source whose history fits the paging cache
      // (a native random-access capture pages without that cache), and never to a subscriber that
      // already knows paging is refused for its source.
      const endCursorServable = source !== undefined
        && (typeof this.conn.captureHistorySnapshot === 'function'
          || historyFitsEncodedPageCache(source, split.durable, delta.cursor));
      let persistedAfterBaseline: AgentMessage[] = [];
      // Rows the snapshot holds behind a capped frame's tail start are not in the frame, but its
      // older boundary pages them back: they are delivered as far as a raced copy is concerned —
      // only where that boundary pages for EVERY subscriber, since the replay is shared.
      let reachableBehindFrame: AgentMessage[] = [];
      const olderBoundaryPagesForAll = endCursorServable
        && [...this.clients].every((client) => client.historyPagingRefused?.() !== true);
      if (acceptedCursor !== undefined && preWindowLiveRows !== null) {
        const advance = historyDelta(durable, acceptedCursor);
        if (!advance.reset) {
          const acceptedBoundary = durable.length - advance.messages.length;
          if (
            olderBoundaryPagesForAll
            && delta.olderBoundary !== undefined
            && delta.olderBoundary > acceptedBoundary
          ) {
            reachableBehindFrame = durable
              .slice(acceptedBoundary, delta.olderBoundary)
              .filter(isBackwardPageMessage);
          }
          // Rows delivered live before resync are in the cursor suffix when they later persist, but
          // they cannot cover a raced occurrence. Subtract them occurrence-for-occurrence. Missing
          // or ambiguous persistence only shrinks the budget, preserving the lossless direction.
          persistedAfterBaseline = advance.messages.filter((message) => {
            if (liveOverlapKey(message) !== undefined) return false;
            const json = canonicalMessageJson(message);
            const before = preWindowLiveRows.get(json) ?? 0;
            if (before === 0) return true;
            preWindowLiveRows.set(json, before - 1);
            return false;
          });
        }
      }
      // A capped reset replaces the client's window, so without the backward cursor the older
      // history would become unreachable after every undo/compaction — same construction as the
      // attach path (the paging handler rebuilds its cache on demand; no seeding is needed here).
      const olderCursor = delta.truncated ? delta.olderCursor : undefined;
      this.ring.length = 0; // fresh baseline so a late joiner doesn't replay pre-revert live frames
      this.ringBytes = 0;
      this.historyEpoch += 1;
      const pagedText = new Map<string, number>();
      if (olderBoundaryPagesForAll && delta.olderBoundary !== undefined) {
        for (const message of durable.slice(0, delta.olderBoundary)) {
          const key = liveOverlapKey(message);
          if (key) pagedText.set(key, Math.max(pagedText.get(key) ?? 0, liveOverlapTextLength(message)));
        }
      }
      sent = { frame: delta.messages, derived, persistedAfterBaseline, reachableBehindFrame, pagedText };
      for (const c of this.clients) {
        c({
          kind: 'history',
          messages: delta.messages,
          reset: true,
          ...(delta.cursor !== undefined ? { cursor: delta.cursor } : {}),
          ...(delta.truncated ? { truncated: delta.truncated } : {}),
          ...(olderCursor ? { olderCursor } : {}),
          ...(endCursorServable && c.historyPagingRefused?.() !== true
            ? { endCursor: delta.endCursor, newerHistory: true as const }
            : {}),
          ...(delta.truncated ? { hasEarlier: true } : {}),
        });
        for (const m of derived) c({ kind: 'message', seq: ++this.seq, message: m });
        // Re-attach the received files AFTER history — the app clears the thread on a history frame, and
        // these broker-injected artifacts aren't in getHistory(), so without this they'd vanish on every
        // undo/redo/compaction. (This was the "received files disappeared" bug.)
        for (const a of this.artifacts) c({ kind: 'message', seq: ++this.seq, message: a });
        if (notice) c({ kind: 'notice', message: notice });
      }
      // The snapshot is now the accepted durable boundary. Clear pre-window evidence before finally
      // replays missing rows: broadcastLive() records those replays beyond this new cursor.
      this.resyncBaselineCursor = delta.cursor;
      this.resyncBaselineLiveRows.clear();
      this.resyncBaselineLiveRowCount = 0;
      this.resyncBaselineLiveRowBytes = 0;
      this.resyncBaselineLiveRowsUsable = true;
      this.resyncResetPending = false;
      this.resyncResetNotice = undefined;
      if (this.pendingResyncRetry) clearTimeout(this.pendingResyncRetry);
      this.pendingResyncRetry = undefined;
    } finally {
      const raced = this.resyncReplay;
      const replayOverflow = this.resyncReplayOverflow;
      this.resyncReplay = null;
      this.resyncReplayBytes = 0;
      this.resyncReplayOverflow = false;
      // An aborted resync sent no snapshot: the raced frames were already delivered live and
      // nothing got ahead of them — no replay. They are now pre-window live evidence for the next
      // resync, however, so fold them into the accepted-cursor suffix accounting.
      if (sent) {
        this.replayAfterResync(
          raced ?? [],
          sent.frame,
          sent.derived,
          sent.persistedAfterBaseline,
          sent.reachableBehindFrame,
          sent.pagedText,
        );
      } else {
        for (const message of raced ?? []) this.recordLiveBeyondResyncBaseline(message);
        if (replayOverflow) {
          this.resyncBaselineLiveRowsUsable = false;
          this.resyncBaselineLiveRows.clear();
          this.resyncBaselineLiveRowBytes = 0;
          this.scheduleResyncRetry();
        }
      }
    }
  }

  /** Retry an overflow-aborted authoritative reset once live delivery goes quiet. */
  private scheduleResyncRetry(): void {
    if (!this.resyncResetPending) return;
    if (this.pendingResyncRetry) clearTimeout(this.pendingResyncRetry);
    this.pendingResyncRetry = setTimeout(() => {
      this.pendingResyncRetry = undefined;
      if (this.resyncResetPending && this.resyncReplay === null && this.clients.size > 0) {
        void this.resync(this.resyncResetNotice).catch(() => {});
      }
    }, 100);
    this.pendingResyncRetry.unref?.();
  }

  /** The authoritative reset frame just REPLACED every client's window. Re-deliver, with fresh
   *  seqs, exactly what that snapshot does not carry: raced frames the pending read missed, and
   *  the in-flight live buffer only the accumulator holds (persisted parts are in getHistory; the
   *  streaming tail is not). This is the attach path's CR4 text-overlap reconciliation applied to
   *  resync — replaying unconditionally instead would duplicate content the snapshot already
   *  delivered: keyless rows (errors, events, terminal output) have no client-side identity to
   *  dedup on, and a raw streamed delta chunk is APPENDED to text the client already holds. */
  private replayAfterResync(
    raced: AgentMessage[],
    frame: AgentMessage[],
    derived: AgentMessage[],
    persistedAfterBaseline: AgentMessage[],
    reachableBehindFrame: AgentMessage[] = [],
    /** Saved text lengths an older page serves: repeating one would put it behind newer rows. */
    pagedText: ReadonlyMap<string, number> = new Map(),
  ): void {
    const deliveredText = new Map<string, string>();
    const deliveredFinal = new Set<string>();
    const deliveredRowBudget = new Map<string, number>();
    const coveredRowBudget = new Map<string, number>();
    // A row behind a capped frame's start is reachable by paging, so an identical raced copy is
    // already represented; replaying it would append it after the frame and show it twice.
    for (const m of reachableBehindFrame) {
      const json = canonicalMessageJson(m);
      deliveredRowBudget.set(json, (deliveredRowBudget.get(json) ?? 0) + 1);
    }
    for (const m of [...frame, ...derived]) {
      const key = liveOverlapKey(m);
      if (key) {
        const text = (m as { text?: unknown }).text;
        if (typeof text === 'string' && text.length >= (deliveredText.get(key)?.length ?? 0)) {
          deliveredText.set(key, text);
        }
        if ((m as { final?: unknown }).final === true) deliveredFinal.add(key);
      }
      const json = canonicalMessageJson(m);
      deliveredRowBudget.set(json, (deliveredRowBudget.get(json) ?? 0) + 1);
    }
    // Occurrence BUDGET, not a set: keyless rows (terminal output, errors, events) can repeat
    // legitimately, so each NEW snapshot occurrence covers at most one raced occurrence. Crucially,
    // the budget comes only from the prefix-validated suffix after the pre-resync baseline; an older
    // identical snapshot row is not evidence that the new live occurrence persisted.
    for (const message of persistedAfterBaseline) {
      if (liveOverlapKey(message) !== undefined) continue;
      const json = canonicalMessageJson(message);
      const delivered = deliveredRowBudget.get(json) ?? 0;
      if (delivered === 0) continue;
      coveredRowBudget.set(json, Math.min(delivered, (coveredRowBudget.get(json) ?? 0) + 1));
    }
    // Streamed text reconciles per key over the raced frames' ACCUMULATED result, never per raw
    // frame: re-broadcasting a delta chunk to a client that already holds its text through the
    // snapshot would append it twice. A history-reset clears the live accumulator before resync
    // (reverted content must not resurrect), so a chunk racing THIS cycle may be a fragment with
    // no full-text baseline — those align against the delivered text by suffix overlap.
    const racedStream = new Map<
      string,
      { type: string; key: string; text: string; sawFullText: boolean; sawFinal: boolean }
    >();
    for (const message of raced) {
      const overlapKey = liveOverlapKey(message);
      if (overlapKey) {
        const entry = racedStream.get(overlapKey) ?? {
          type: message.type,
          key: (message as { key?: string }).key ?? '',
          text: '',
          sawFullText: false,
          sawFinal: false,
        };
        const text = (message as { text?: unknown }).text;
        const delta = (message as { delta?: unknown }).delta;
        if (typeof text === 'string') {
          entry.text = text;
          entry.sawFullText = true;
        } else if (typeof delta === 'string') {
          entry.text += delta;
        }
        if ((message as { final?: unknown }).final === true) entry.sawFinal = true;
        racedStream.set(overlapKey, entry);
        continue;
      }
      const json = canonicalMessageJson(message);
      const budget = coveredRowBudget.get(json) ?? 0;
      if (budget > 0) {
        coveredRowBudget.set(json, budget - 1);
        continue;
      }
      this.broadcastLive(message);
    }
    const handledStream = new Set<string>();
    for (const [overlapKey, entry] of racedStream) {
      handledStream.add(overlapKey);
      const finality = entry.sawFinal ? { final: true } : {};
      const delivered = deliveredText.get(overlapKey);
      // A raced completion must survive even when the snapshot delivered every character: its copy
      // may lack the `final` marker, and the reset wiped the final-bearing live frame — losing it
      // takes the answer out of read-aloud/copy aggregation and the completed-turn projection.
      // Re-finalize on the most complete text (replace-semantics, exact).
      const refinalize = (): void => {
        if (!entry.sawFinal || deliveredFinal.has(overlapKey)) return;
        const text = (delivered?.length ?? 0) >= entry.text.length ? delivered! : entry.text;
        if (text.length === 0) return;
        this.broadcastLive({ type: entry.type, key: entry.key, text, final: true } as AgentMessage);
      };
      if (entry.sawFullText) {
        // The raced stream carried complete text: replace-semantics are exact. Skip when the
        // snapshot already delivered at least as much (attach's CR4 length rule).
        if (delivered !== undefined && entry.text.length <= delivered.length) {
          refinalize();
          continue;
        }
        if (entry.text.length === 0) continue;
        this.broadcastLive({ type: entry.type, key: entry.key, text: entry.text, ...finality } as AgentMessage);
        continue;
      }
      if (delivered === undefined || delivered.length === 0) {
        // The snapshot never mentions this key; the fragment is everything anyone knows.
        if (entry.text.length === 0) continue;
        this.broadcastLive({ type: entry.type, key: entry.key, text: entry.text, ...finality } as AgentMessage);
        continue;
      }
      // Fragment: the largest k where the delivered text ends with the fragment's first k
      // characters is exactly the already-delivered overlap; append only the rest.
      let overlap = Math.min(entry.text.length, delivered.length);
      while (overlap > 0 && !delivered.endsWith(entry.text.slice(0, overlap))) overlap--;
      const tail = entry.text.slice(overlap);
      if (!tail) {
        refinalize();
        continue;
      }
      this.broadcastLive({ type: entry.type, key: entry.key, delta: tail, ...finality } as AgentMessage);
    }
    // Restore what the reset wiped and history cannot restate: un-raced in-flight streamed text
    // beyond the delivered prefix, the running status, and pending request cards (idempotent
    // client-side).
    for (const m of this.liveSnapshot()) {
      const key = liveOverlapKey(m);
      if (key !== undefined) {
        if (handledStream.has(key)) continue;
        const delivered = deliveredText.get(key)?.length ?? pagedText.get(key);
        if (delivered !== undefined && liveOverlapTextLength(m) <= delivered) continue;
      }
      this.broadcastLive(m);
    }
  }

  addClient(c: Client): void {
    this.clients.add(c);
    this.conn.setClientCount?.(this.clients.size);
    this.attentionHooks.onClientCountChanged?.(this.conn.info, this.clients.size);
  }

  removeClient(c: Client): void {
    this.clients.delete(c);
    this.conn.setClientCount?.(this.clients.size);
    this.attentionHooks.onClientCountChanged?.(this.conn.info, this.clients.size);
  }

  /** Move every subscriber to a surviving wrapper without closing its socket.
   *  The callback retargets runtime mutation/release authority in the same JS
   *  turn as fan-out membership, so no open socket retains this discarded
   *  ManagedConn. */
  moveClientsTo(target: ManagedConn): number {
    if (target === this || this.clients.size === 0) return 0;
    const moving = [...this.clients];
    for (const client of moving) {
      this.clients.delete(client);
      target.clients.add(client);
      client.onManagedConnChanged?.(target);
    }
    this.attentionHooks.onClientCountChanged?.(this.conn.info, this.clients.size);
    target.attentionHooks.onClientCountChanged?.(target.conn.info, target.clients.size);
    this.conn.setClientCount?.(this.clients.size);
    target.conn.setClientCount?.(target.clients.size);
    return moving.length;
  }

  /** Rebuild attached clients after their owner transport changed outside
   *  replaceConnection(). */
  refreshAttachedClients(): void {
    if (this.clients.size > 0) void this.resync().catch(() => {});
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** True only for live conditions observed on this owned connection. It never infers from history.
   *  Background work the connection reports counts too: disposing the owner ends its agent process,
   *  and that process takes its background commands with it. */
  get requiresAttentionRetention(): boolean {
    return this.liveRunning
      || this.pendingInput.size > 0
      || this.pendingQueuedUserKeys.size > 0
      || this.activeRunKeys.size > 0
      || this.activeGoalKeys.size > 0
      || this.backgroundWorkLive;
  }

  /** Is a turn currently running on this live connection? Drives the roster's working/idle overlay
   *  for a session the broker owns (attached or a pinned bridge), so a session being driven live
   *  doesn't show as idle. Derived from the status stream, identically for every adapter. */
  get isRunning(): boolean {
    this.foldAdapterStatusTransition();
    return this.liveRunning;
  }

  /** Roster-facing live state for this owned connection. */
  get status(): SessionInfo['status'] {
    this.foldAdapterStatusTransition();
    if (this.liveNeedsInput || anyBlockingPendingInput(this.pendingInput)) return 'needs-input';
    return this.liveRunning ? 'working' : 'idle';
  }

  /** Tell every attached client the live session ended/was-replaced in the terminal — a clean signal
   *  sent RIGHT BEFORE {@link dispose} clears the client set, so a phone on a bridged session that the
   *  user quit/forked sees an "ended" frame instead of a socket that silently goes quiet forever
   *  (the bridge reload/fork orphan bug). Only the bridge-teardown path ({@link Hub.evict}) calls
   *  this; a plain zero-client {@link Hub.release} has no one to notify. */
  notifyEnded(reason?: string): void {
    for (const c of this.clients) {
      try {
        c({ kind: 'ended', reason });
      } catch {
        /* isolate one bad client */
      }
    }
  }

  /** Release this wrapper's LOCAL resources — the conn subscription, fan-out clients, and buffers —
   *  WITHOUT closing the underlying connection. Used by rekey()'s merge path,
   *  where `old.conn` has been transferred to another ManagedConn: closing it would kill the live connection
   *  the surviving wrapper now owns. A merged-away wrapper must still release its native subscription
   *  so it cannot ring-buffer every later message forever. */
  detachLocal(): void {
    try {
      this.unsub();
    } catch {
      /* subscription already torn down */
    }
    this.unwatchBackgroundWork?.();
    this.unwatchBackgroundWork = undefined;
    this.backgroundWorkLive = false;
    this.clients.clear(); // never fan out to a stale client after teardown
    this.conn.setClientCount?.(0);
    this.ring.length = 0;
    this.ringBytes = 0;
    if (this.pendingResyncRetry) clearTimeout(this.pendingResyncRetry);
    this.pendingResyncRetry = undefined;
    this.resyncResetPending = false;
    this.resyncResetNotice = undefined;
    this.resyncBaselineLiveRows.clear();
    this.resyncBaselineLiveRowCount = 0;
    this.resyncBaselineLiveRowBytes = 0;
    this.clearLiveText();
    this.pendingInput.clear();
    this.currentPlans.clear();
    this.clearLiveAttentionEvidence();
    this.artifacts.length = 0;
  }

  async dispose(): Promise<void> {
    this.detachLocal();
    await this.conn.close();
  }

  private clearLiveAttentionEvidence(): void {
    const hadIncompleteTransition = this.activeRunKeys.size > 0 || this.activeGoalKeys.size > 0;
    this.activeRunKeys.clear();
    this.activeGoalKeys.clear();
    if (!hadIncompleteTransition) return;
    try {
      this.attentionHooks.onObservationLost?.(this.conn.info);
    } catch {
      /* observer-only */
    }
  }
}

/** An attach still in flight, tagged with the generation it began under. */
interface PendingAttach {
  generation: number;
  promise: Promise<ManagedConn>;
}

/** An attach that began before this session's ownership changed and was
 *  therefore refused at admission. Distinct from an adapter failure: the attach
 *  itself succeeded, and re-attaching returns current state. */
export class SupersededAttachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupersededAttachError';
  }
}

export class Hub {
  private readonly conns = new Map<string, ManagedConn>();
  private readonly pending = new Map<string, PendingAttach>();

  /** In-flight takeover REPLACEMENTS, keyed like `conns`. Separate from
   *  {@link pending} because those coalesce onto an attach that has no wrapper
   *  yet, while these run against a key that is already registered — the whole
   *  point is that the incumbent stays serving until the replacement exists. */
  private readonly takeovers = new Map<string, Promise<ManagedConn>>();

  /** Drive-keyed wrappers whose connection was a writer when it was admitted
   *  (`live` or `resume`). Only such a wrapper can END: one that later reports
   *  Observe has given up writing (see {@link ensure}). A wrapper the adapter
   *  answered as Observe from the start never was a writer, and replacing it on
   *  every attach would only churn connections the adapter keeps refusing. */
  private readonly admittedWriters = new WeakSet<ManagedConn>();

  /** Monotone per-key attach generation, bumped whenever this session's
   *  ownership changes under attaches that are already in flight — terminal
   *  handoff retiring the mutable keys, or an adapter's Drive eligibility being
   *  revoked on the bare one.
   *
   *  An attach that STARTED before the bump snapshotted an answer that no longer
   *  holds, so it may not be admitted afterwards — not as a registered wrapper,
   *  and not by another caller coalescing onto its in-flight promise. A registry
   *  lookup cannot enforce that: `pending` is the state `conns` does not show. */
  private readonly attachGeneration = new Map<string, number>();
  private disposed = false;
  /** Pending disposals: a connection with zero clients is torn down after a grace period. */
  private readonly evictTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Keys whose connection is owned EXTERNALLY (a live Pi bridge) — never evicted on zero clients;
   *  they live as long as the terminal session does, and are removed only on an explicit bye. */
  private readonly pinned = new Set<string>();
  /** Zero-client connections retained only because the broker observed an active attention source. */
  private readonly attentionLeases = new Set<ManagedConn>();
  private readonly attentionLeaseDenied = new Set<ManagedConn>();
  private readonly maxZeroClientLeases: number;
  /** One revision domain for session-level owner truth across every mode-scoped wrapper. */
  private readonly sessionOwners = new ActiveSessionOwnerRegistry<ManagedConn>();
  /** Session keys whose sole Drive owner is being closed for terminal handoff. */
  private readonly terminalHandoffs = new Set<string>();

  constructor(
    private readonly registry: AgentRegistry,
    /** Grace window before disposing an idle (zero-client) connection. */
    private readonly graceMs = 15000,
    private readonly artifactStore?: ArtifactStore,
    private readonly attentionHooks: HubAttentionHooks = {},
    /** Durable shared-draft store (DR1). When present, every ManagedConn writes drafts through it. */
    private readonly draftStore?: SharedDraftStore,
  ) {
    const configured = attentionHooks.maxZeroClientLeases ?? Number(process.env.COSYNCING_ATTENTION_MAX_LEASES ?? 32);
    this.maxZeroClientLeases = Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 32;
  }

  private key(tool: string, id: string, mode?: string): string {
    // observe and resume of the SAME session are DISTINCT owners (one read-only tail, one drivable
    // process), so they must not collapse onto one ManagedConn. Default (observe/bridge) keeps the
    // bare `tool:id` key, preserving every existing adopt/evict/getConn caller.
    return mode && mode !== 'observe' ? `${tool}:${id}#${mode}` : `${tool}:${id}`;
  }

  /** The mutable owner terminal handoff is allowed to end, with the key it is registered under.
   *
   *  Deliberately NOT {@link getConn}. That one resolves `#resume ?? #live ?? bare` because a file
   *  delivery just needs whichever connection is live, and its bare fallback is load-bearing: an
   *  OpenCode bare conn can report `drive: 'driving'` and a Codex bare conn at `attachMode: 'live'`
   *  IS the mutable path. Handoff must not inherit that fallback. The bare key is also where the
   *  shared read-only observer lives, and the only thing standing between it and the close path
   *  would be the drive-state assertion at the call site — one predicate away from ending the very
   *  connection handoff is supposed to leave behind.
   *
   *  Ambiguity REFUSES rather than picking. If both `#resume` and `#live` exist, the session has two
   *  mutable owners and no ordering between them is defensible: preferring either silently ends one
   *  writer while the other keeps writing, which is the exact failure handoff exists to prevent.
   *  Returning undefined lets the caller refuse before anything is mutated. */
  private handoffOwner(tool: string, id: string): { key: string; managed: ManagedConn } | undefined {
    const candidates = (['resume', 'live'] as const)
      .map((mode) => ({ key: this.key(tool, id, mode) }))
      .map(({ key }) => ({ key, managed: this.conns.get(key) }))
      .filter((entry): entry is { key: string; managed: ManagedConn } => entry.managed !== undefined);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private reportEnsureBranch(branch: 'create' | 'reuse' | 'join', managed: ManagedConn, inflight = false): void {
    if (!/^(1|true|yes|on)$/i.test(String(process.env.COSYNCING_CODEX_ATTACH_DIAGNOSTICS ?? '').trim())) return;
    const attachMode = managed.conn.info.attachMode;
    const transport = attachMode === 'live' ? 'daemon-proxy' : attachMode === 'resume' ? 'stdio' : 'observe';
    try {
      console.error(`[codex-attach] ${JSON.stringify({
        event: 'hub.ensure',
        branch,
        transport,
        ...(managed.conn.info.nativeId ? { threadId: managed.conn.info.nativeId } : {}),
        ...(inflight ? { inflight: true } : {}),
      })}`);
    } catch {
      /* diagnostics never change ownership */
    }
  }

  private cancelEvict(key: string): void {
    const t = this.evictTimers.get(key);
    if (t) {
      clearTimeout(t);
      this.evictTimers.delete(key);
    }
  }

  /** Drop every hub-side record of the wrapper at `key` — eviction timer,
   *  attention leases, registry row — with no await in between, so nothing can
   *  observe a half-unregistered wrapper.
   *
   *  Deliberately does NOT touch `pinned`: a pinned key means a live terminal
   *  bridge holds it, and whether that is the caller's to take down is the
   *  caller's decision, never this helper's. */
  private unregisterWrapper(key: string, managed: ManagedConn): void {
    this.cancelEvict(key);
    this.attentionLeases.delete(managed);
    this.attentionLeaseDenied.delete(managed);
    this.conns.delete(key);
  }

  private generationOf(key: string): number {
    return this.attachGeneration.get(key) ?? 0;
  }

  /** Retire every attach begun before this moment for `key`: none of them may
   *  register, and no later caller may coalesce onto one. */
  private invalidateInFlightAttaches(key: string): void {
    this.attachGeneration.set(key, this.generationOf(key) + 1);
  }

  /** Drop an in-flight record only while it is still the current one — a newer
   *  attach may already have replaced it under the same key. */
  private clearPending(key: string, entry: PendingAttach): void {
    if (this.pending.get(key) === entry) this.pending.delete(key);
  }

  /** Settle a wrapper a failed handoff has already taken authority away from:
   *  tell its clients the session ended, drop local fan-out, close best-effort.
   *  Never throws — it runs on the failure path, where a second failure would
   *  only hide the first. */
  private settleHandoffCasualty(managed: ManagedConn): void {
    managed.notifyEnded('terminal-handoff-failed');
    managed.detachLocal();
    void managed.conn.close().catch(() => { /* settling a failed handoff */ });
  }

  /**
   * Replace a non-driving registered wrapper with a freshly promoted one, for a
   * user-confirmed takeover — or with a fresh connection, for any attach that
   * finds the registered drive wrapper has ended (see {@link ensure}).
   *
   * TRANSACTIONAL, and in this order for one reason: the incumbent is the
   * clients' current connection, so it may not be retired until a replacement
   * actually exists. The adapter attach runs FIRST and may throw — a refused
   * promotion, a safety stream that never opened, a demotion that crossed the
   * attempt — and every one of those paths leaves the registry, the clients and
   * the incumbent exactly as they were. The caller then sees the refusal it
   * would have seen anyway, on a session that still works read-only.
   *
   * Provider-neutral: no adapter is named, and an adapter with no promotion
   * concept simply returns a connection here like any other attach.
   */
  private async replaceForTakeover(
    tool: string,
    id: string,
    key: string,
    mode: string | undefined,
    reason: DriveAttachReason | undefined,
    stale: ManagedConn,
  ): Promise<ManagedConn> {
    // Concurrent takeovers of one key coalesce onto the first. Without this the
    // second would see the still-registered incumbent and start a second
    // promotion against the same session.
    const inflight = this.takeovers.get(key);
    if (inflight) return await inflight;

    const startedGeneration = this.generationOf(key);
    const attempt = (async (): Promise<ManagedConn> => {
      const backend = this.registry.get(tool);
      if (!backend) throw new Error(`unknown tool: ${tool}`);
      await this.requireNativeForWriter(tool, mode);
      const qualifyAttached = this.attentionHooks.beginSessionInfoRead?.();
      const conn = await backend.attach(id, mode as AttachMode | undefined, reason ? { reason } : undefined);
      // ADMISSION, as a real compare-and-swap. The generation alone is not
      // enough: it moves only when ownership is deliberately RETIRED, while an
      // eviction, a fold, another replacement, or an incumbent that BECAME
      // driving all change what is registered under this key without touching
      // it. Swapping on a stale premise would overwrite a newer wrapper, or
      // depose an owner that started driving while this promotion was opening.
      //
      // All four must hold: the hub is alive, the incumbent is still the exact
      // wrapper this promotion set out to replace, it is still not driving, and
      // ownership has not been retired underneath.
      const admissible = !this.disposed
        && this.conns.get(key) === stale
        && stale.conn.info.control?.drive?.state !== 'driving'
        && this.generationOf(key) === startedGeneration;
      if (!admissible) {
        // Closed WITHOUT committing, which is the rollback: the adapter
        // discards the ownership this promotion minted provisionally. Were it
        // committed, a refused admission would leave the session drivable by
        // the next ORDINARY live attach — one that carries no confirmation
        // anywhere in its path.
        await conn.close().catch(() => { /* nothing was ever served from it */ });
        throw new SupersededAttachError(
          'This attach began before session ownership changed; attach again for current state.',
        );
      }
      // Built BEFORE the incumbent is touched, and guarded: `createManaged`
      // subscribes to the connection, and an adapter that throws there would
      // otherwise strand a live connection whose promotion latch is still held,
      // leaving that session permanently un-promotable.
      //
      // Inline rather than a shared helper, because the helper would have to be
      // async to await the close — and awaiting it on the SUCCESS path would
      // open an event-loop turn between the admission check above and the commit
      // below, which is the exact gap both were written to close. The only await
      // here is on the failing path, where there is no longer anything to race.
      let replacement: ManagedConn;
      try {
        if (qualifyAttached) Object.assign(conn.info, qualifyAttached(conn.info));
        replacement = this.createManaged(conn);
      } catch (error) {
        // AWAITED, not fired and forgotten. The close is what settles the
        // provisional ownership and releases the promotion latch, so a caller
        // that sees this attach reject must not be able to start the next one
        // while the adapter still believes this promotion is in flight.
        await conn.close().catch(() => { /* already failing; do not mask it */ });
        throw error;
      }
      // COMMIT BEFORE REPLACING. The adapter may still refuse — a demotion can
      // cross admission — and it answers by returning false. Committing after
      // the swap would mean acting on that answer too late: the incumbent would
      // already be gone, and the wrapper now serving the session would own
      // nothing, so every mutation on it would fail while the read-only
      // connection the clients had was already discarded.
      const committed = conn.commitPromotion?.() ?? true;
      if (!committed) {
        await replacement.dispose().catch(() => { /* never served */ });
        throw new OwnershipConflictError(
          reason === 'takeover'
            ? 'This session gained another writer while the takeover was opening, so control was not transferred.'
            : 'This session gained another writer while Drive was reopening, so control was not transferred.',
          'driver-changed',
        );
      }
      // No await from here to the end: the swap, the client migration and the
      // retirement are one step, so no caller can observe a key with the stale
      // wrapper gone and the replacement not yet in place.
      this.unregisterWrapper(key, stale);
      this.conns.set(key, replacement);
      this.noteAdmittedWriter(replacement);
      const moved = stale.moveClientsTo(replacement);
      // `detachLocal`, NOT `notifyEnded`: the session did not end, its owner was
      // replaced. Clients that just migrated must not be told otherwise.
      stale.detachLocal();
      void stale.conn.close().catch(() => { /* the replaced generation */ });
      const resolution = this.reconcileSessionOwner(tool, id, replacement.conn.info);
      if (moved > 0) {
        replacement.broadcastSessionProjection(
          this.withOwnerProjection(replacement.conn.info, resolution.projection),
        );
        replacement.refreshAttachedClients();
      }
      this.reportEnsureBranch('create', replacement);
      return replacement;
    })();
    this.takeovers.set(key, attempt);
    try {
      return await attempt;
    } finally {
      if (this.takeovers.get(key) === attempt) this.takeovers.delete(key);
    }
  }

  private noteAdmittedWriter(managed: ManagedConn): void {
    const attachMode = managed.conn.info.attachMode;
    if (attachMode === 'live' || attachMode === 'resume') this.admittedWriters.add(managed);
  }

  private keyForManaged(target: ManagedConn): string | undefined {
    for (const [key, managed] of this.conns) if (managed === target) return key;
    return undefined;
  }

  private createManaged(conn: SessionConnection): ManagedConn {
    const decoded = decodeSessionInfo(conn.info);
    if (!decoded) throw new Error('Adapter returned malformed SessionInfo while attaching');
    replaceInfo(conn.info, decoded);
    let managed!: ManagedConn;
    managed = new ManagedConn(conn, this.artifactStore, {
      onMessage: (info, message) => this.attentionHooks.onMessage?.(info, message),
      onRetentionChanged: () => this.handleRetentionChanged(managed),
      onClientCountChanged: (_info, count) => {
        if (count > 0) {
          this.attentionLeases.delete(managed);
          this.attentionLeaseDenied.delete(managed);
          const key = this.keyForManaged(managed);
          if (key) this.cancelEvict(key);
        }
      },
      onObservationLost: (info) => this.attentionHooks.onObservationLost?.(info),
      onPendingWithdrawn: (info, requestIds) => this.attentionHooks.onPendingWithdrawn?.(info, requestIds),
      onSessionInfo: (info) => this.handleSessionInfo(managed, info),
      discoveredSession: (tool, id) => this.attentionHooks.discoveredSession?.(tool, id),
    }, this.draftStore);
    return managed;
  }

  /**
   * Bring every live connection's lineage identity up to the rows a discovery sweep is about to
   * journal ({@link ManagedConn.adoptLineage}). A connection that changes publishes once, so its
   * sockets and the roster journal read the same identity as the sweep. A lookup per connection and
   * no I/O: a frame is sent only when a session first gains its lineage.
   */
  adoptDiscoveredLineage(discovered: (tool: string, id: string) => SessionInfo | undefined): void {
    for (const managed of this.conns.values()) {
      const row = discovered(managed.conn.info.tool, managed.conn.info.id);
      if (row && managed.adoptLineage(row)) managed.broadcastSession(managed.conn.info);
    }
  }

  /** Native metadata owns the title even while an attached owner owns run/control state. */
  adoptDiscoveredTitles(discovered: (tool: string, id: string) => SessionInfo | undefined): void {
    for (const managed of this.conns.values()) {
      const row = discovered(managed.conn.info.tool, managed.conn.info.id);
      if (row && !row.titlePending && (managed.conn.info.title !== row.title || managed.conn.info.titlePending)) {
        managed.conn.info.title = row.title;
        delete managed.conn.info.titlePending;
        managed.broadcastSession(managed.conn.info);
      }
    }
  }

  private matchingConnections(
    tool: string,
    id: string,
  ): Array<{ key: string; identity: ManagedConn; generation: SessionConnection; info: SessionInfo }> {
    const matches: Array<{
      key: string;
      identity: ManagedConn;
      generation: SessionConnection;
      info: SessionInfo;
    }> = [];
    for (const [key, managed] of this.conns) {
      if (managed.conn.info.tool === tool && managed.conn.info.id === id) {
        matches.push({
          key,
          identity: managed,
          generation: managed.conn,
          info: managed.conn.info,
        });
      }
    }
    return matches;
  }

  private reconcileSessionOwner(
    tool: string,
    id: string,
    fallbackInfo?: SessionInfo,
    sourceManaged?: ManagedConn,
  ): { projection: SessionOwnerProjection; owner?: { key: string; identity: ManagedConn; info: SessionInfo } } {
    const { resolution, changed, previouslyKnown } = this.sessionOwners.reconcile(
      tool,
      id,
      this.matchingConnections(tool, id),
    );
    if (changed) {
      for (const candidate of this.matchingConnections(tool, id)) {
        // The source ManagedConn's broadcast continues immediately after its
        // hook returns. Publish only to siblings here so each socket receives
        // one frame for this transition.
        if (candidate.identity === sourceManaged) continue;
        candidate.identity.broadcastSessionProjection(
          this.withOwnerProjection(candidate.info, resolution.projection),
        );
      }
      const source = resolution.owner?.info ?? fallbackInfo;
      // Preserve native-incarnation publication ordering: the first managed
      // connection for a never-seen adapter id is not itself a roster
      // publication. Discovery/owner frames publish it after predecessor
      // retirement. A previously projected session still publishes owner
      // transitions immediately.
      if (source && sourceManaged == null && previouslyKnown) {
        try {
          this.attentionHooks.onSessionInfo?.(
            this.withOwnerProjection(source, resolution.projection),
          );
        } catch {
          /* owner publication never changes connection lifecycle */
        }
      }
    }
    return resolution;
  }

  private handleSessionInfo(managed: ManagedConn, info: SessionInfo): void {
    const resolution = this.reconcileSessionOwner(
      info.tool,
      info.id,
      info,
      managed,
    );
    try {
      this.attentionHooks.onSessionInfo?.(
        this.withOwnerProjection(info, resolution.projection),
      );
    } catch {
      /* roster observation never changes the session stream */
    }
  }

  private withOwnerProjection(info: SessionInfo, owner: SessionOwnerProjection): SessionInfo {
    return {
      ...info,
      sessionOwner: {
        revision: { ...owner.revision },
        state: owner.state,
      },
    };
  }

  /** Current session-level owner truth for roster and Session Detail publication. */
  projectSessionInfo(info: SessionInfo): SessionInfo {
    const resolution = this.reconcileSessionOwner(info.tool, info.id, info);
    // After owner resolution, which reads the adapter's own control: an agent whose native CLI is
    // missing keeps every row listed and readable, Observe-only (AgentBackend.isInstalled). Every
    // outbound row passes here -- roster sweeps, watcher publication and Session Detail frames --
    // so this one projection is the whole policy, after any live owner was overlaid.
    return this.withOwnerProjection(this.registry.projectNativeInstallation(info), resolution.projection);
  }

  /**
   * A NEW native Drive writer needs the agent's CLI. Refused before the adapter is asked, with the
   * row's own reason: a reason-tagged attach gets its `attach-conflict` and stays Observe. Only the
   * mode that starts a writer (see `nativeDriveAttachMode`); joining a writer that already runs never
   * reaches this, and a `live` join of a terminal-synced session needs no local binary.
   *
   * A plain error, so the conflict code is the generic `DRIVE_RESTORE_FAILED`: nothing native
   * declined the session (`DRIVE_NATIVE_SESSION_UNRESUMABLE`), there is no native side to ask.
   */
  private async requireNativeForWriter(tool: string, mode: string | undefined): Promise<void> {
    const backend = this.registry.get(tool);
    if (!backend?.isInstalled || mode === undefined || mode !== nativeDriveAttachMode(backend.capabilities)) return;
    if (await this.registry.probeNativeInstalled(tool) !== false) return;
    throw new Error(nativeNotInstalledReason(backend.displayName));
  }

  /** Socket-local Session Detail envelope. Owner truth never grants this socket authority. */
  sessionDetailFrame(
    managed: ManagedConn,
    allowJoinAction: boolean,
    sourceInfo: SessionInfo = managed.conn.info,
    readOnly = false,
  ): Extract<WireEvent, { kind: 'session' }> {
    const info = this.projectSessionInfo(sourceInfo);
    // `readOnly` is the SOCKET's own declaration, so it overrides what the
    // connection would otherwise grant. The connection can legitimately be a
    // driving one — an opencode shared-serve attach is mutable however it was
    // opened — and publishing its authority to a socket that asked not to have
    // any is precisely the fail-open: the client would render a live composer
    // for a session it told the broker it could not reason about.
    const authority = readOnly
      ? { canMutate: false, prompt: 'none' } as const
      : sessionConnectionAuthority(managed.conn.info);
    const resolution = this.reconcileSessionOwner(info.tool, info.id, info);
    const backend = this.registry.get(info.tool);
    const joinable =
      allowJoinAction
      && !authority.canMutate
      && resolution.projection.state === 'drive'
      && resolution.owner?.identity !== managed
      && backend?.capabilities.supportsCrossClientDriveSharing === true;
    // Nobody drives, and the broker's own record says the app created this session: any of the
    // owner's foreground clients may reopen Drive the way the creating client's local preference
    // would. Without this the preference was a fact about ONE device, and every other device read
    // a session nobody was driving as a terminal-owned Observe until the creator came back.
    const restorable =
      allowJoinAction
      && !readOnly
      && !authority.canMutate
      && resolution.projection.state === 'none'
      && this.driveRestorable(info);
    return {
      kind: 'session',
      info,
      authority,
      ...(joinable
        ? { joinExisting: { ownerRevision: { ...resolution.projection.revision } } }
        : {}),
      ...(restorable ? { restoreDrive: { reason: 'app-restore' } } : {}),
    };
  }

  /** Whether `info` describes a session a broker-offered `app-restore` may reopen right now.
   *
   *  Every clause is a reason the restore would be wrong rather than merely refused: a connection
   *  that cannot drive, a terminal already sharing the session, a subagent, a handoff mid-flight
   *  (its fence also covers the owner=none publication inside it), or an adapter whose writer is
   *  `live` — those reacquire through their own eligibility and the row's attach mode. The durable
   *  record is asked last, and a throwing hook offers nothing. */
  private driveRestorable(info: SessionInfo): boolean {
    const drive = info.control?.drive;
    if (!drive?.supported || drive.state !== 'observing') return false;
    if (info.control?.terminalSync?.active === true) return false;
    if (info.origin === 'subagent') return false;
    if (this.terminalHandoffs.has(this.key(info.tool, info.id))) return false;
    const backend = this.registry.get(info.tool);
    if (!backend || nativeDriveAttachMode(backend.capabilities) !== 'resume') return false;
    try {
      return this.attentionHooks.driveRestoreEligible?.(info) === true;
    } catch {
      return false;
    }
  }

  /** Atomically reuse the exact shareable Drive owner the client observed. Never calls attach. */
  joinExisting(tool: string, id: string, expected: SessionOwnerRevision): ManagedConn {
    if (this.disposed) throw new Error('hub is shutting down');
    if (this.terminalHandoffs.has(this.key(tool, id))) {
      throw new JoinExistingError('JOIN_OWNER_NOT_FOUND', 'The observed Drive owner is handing control to the terminal.');
    }
    const resolution = this.reconcileSessionOwner(tool, id);
    const owner = resolution.owner;
    if (!owner || resolution.projection.state !== 'drive') {
      throw new JoinExistingError('JOIN_OWNER_NOT_FOUND', 'The observed Drive owner is no longer active.');
    }
    if (!sameOwnerRevision(resolution.projection.revision, expected)) {
      throw new JoinExistingError('JOIN_OWNER_STALE', 'The session owner changed before this client joined it.');
    }
    const backend = this.registry.get(tool);
    if (backend?.capabilities.supportsCrossClientDriveSharing !== true) {
      throw new JoinExistingError('JOIN_NOT_SUPPORTED', 'This agent does not share Drive across clients.');
    }
    this.cancelEvict(owner.key);
    this.attentionLeases.delete(owner.identity);
    this.attentionLeaseDenied.delete(owner.identity);
    this.reportEnsureBranch('join', owner.identity);
    return owner.identity;
  }

  /** End the requesting socket's broker-owned mutable owner only when it is
   *  the last attached driver. Peer drivers make the operation refuse; the
   *  UI must never report terminal handoff while another foreground client
   *  still holds the shared owner.
   *
   *  Resolves the owner across `#resume` AND `#live` (see {@link handoffOwner}).
   *  It used to look only under `#resume`, so a live-mode driver — kimi, dsh —
   *  was never found and the call threw `driver-changed` unconditionally.
   *
   *  ORDER, and why every step sits where it does:
   *
   *    close → unregister + owner=none → revoke eligibility → build Observe → migrate
   *
   *  Building Observe first (the previous order) asks the adapter for a fresh
   *  row while it still believes it owns the session, so an adapter with its own
   *  eligibility record publishes a DRIVABLE observer — handoff would appear to
   *  succeed and the next open would take Drive back with no user action.
   *  Unregistering immediately after the close is what keeps a failure honest:
   *  every later step can throw, and none of them may leave a closed wrapper
   *  still registered as the Drive owner. */
  async handoffToTerminal(
    tool: string,
    id: string,
    requester: ManagedConn,
  ): Promise<ManagedConn> {
    if (this.disposed) throw new Error('hub is shutting down');
    const sessionKey = this.key(tool, id);
    const owner = this.handoffOwner(tool, id);
    if (!owner || owner.managed !== requester || activeOwnerState(owner.managed.conn.info) !== 'drive') {
      // Ambiguity lands here too: two mutable owners resolve to `undefined`, and
      // refusing before any mutation is the only safe answer — see handoffOwner.
      throw new OwnershipConflictError(
        'This socket no longer owns the active Drive session.',
        'driver-changed',
      );
    }
    const { key: driveKey, managed: driver } = owner;
    if (driver.clientCount > 1) {
      throw new OwnershipConflictError(
        'Another foreground client is still driving this session. Close or hand off that client first.',
        'peer-driver-active',
      );
    }
    if (this.terminalHandoffs.has(sessionKey)) {
      throw new OwnershipConflictError(
        'Terminal handoff is already in progress for this session.',
        'driver-changed',
      );
    }
    // The observer this ends with has to be constructible BEFORE the native owner
    // is closed. An adapter with no read-only surface — dsh serves one
    // undifferentiated client contract and refuses every non-`live` attach —
    // would otherwise lose its only owner to a handoff that then cannot build the
    // connection meant to replace it. Read from the registered backend, never
    // from client-supplied state: a stale or hostile client must not be able to
    // talk the broker into stranding a session.
    const backend = this.registry.get(tool);
    if (!backend?.capabilities?.attachModes?.includes('observe')) {
      throw new OwnershipConflictError(
        'This agent has no read-only session to hand back to; handing off would leave nothing attached.',
        'driver-changed',
      );
    }

    this.terminalHandoffs.add(sessionKey);
    // Raising the fence is not enough on its own. `ensure` consults
    // `terminalHandoffs` when the request STARTS, so a mutable attach that was
    // already parked inside `backend.attach()` when the fence went up sails
    // straight past it and registers a brand-new Drive owner — during the
    // handoff, or after `finally` has cleared the fence. The bare-key
    // invalidation below does not reach it: it began under a different key.
    //
    // So both mutable keys are retired here, at the same moment the fence goes
    // up, and the admission check does the enforcing — which is what keeps it
    // honest after the fence is gone. This is deliberately NOT scoped to
    // adapters with adapter-owned eligibility: the fence protects every adapter,
    // in whichever direction the alternate attach runs (registered `#live` with
    // a parked `#resume`, or the reverse).
    this.invalidateInFlightAttaches(this.key(tool, id, 'resume'));
    this.invalidateInFlightAttaches(this.key(tool, id, 'live'));
    try {
      // Owner truth and the requester stay on Drive until the native owner has
      // actually closed. A close failure changes nothing and the caller gets a
      // refusal instead of a fabricated owner=none transition.
      await driver.conn.close();

      // The broker's durable restore record goes with the authority, and BEFORE owner=none is
      // published below: that publication reaches every sibling socket, and a frame built while
      // the record still stood would offer those clients the Drive this handoff just gave the
      // terminal. Adapters that own their eligibility revoke it through `releaseDriveEligibility`.
      if (!backend.releaseDriveEligibility) {
        try {
          this.attentionHooks.onDriveHandedOff?.(driver.conn.info);
        } catch {
          /* persistence failures are the hook's to log; authority is already gone, so never fail here */
        }
      }

      // From here authority is GONE, so it is published as gone immediately —
      // synchronously, with no await in between. Anything that throws after this
      // point settles through the catch below; nothing restores Drive.
      this.pinned.delete(driveKey);
      this.unregisterWrapper(driveKey, driver);
      this.reconcileSessionOwner(tool, id);

      let stale: ManagedConn | undefined;
      try {
        // Before the observer is built, not after: the adapter must not answer an
        // observe attach while it still thinks it may drive this session.
        //
        // Fenced on BOTH sides, because an attach can be in flight rather than
        // registered, and `stale` below only sees what finished registering. An
        // attach parked mid-flight snapshotted the adapter's answer when it
        // STARTED, so:
        //   - the bump before covers one begun earlier — and, being outside the
        //     try, it stands even if the hook mutates and then throws;
        //   - the bump after covers one begun WHILE the hook ran, whose snapshot
        //     is just as pre-revocation.
        // Only an attach begun strictly after the hook settles may be admitted,
        // which is also what stops our own replacement `ensure` from coalescing
        // onto a promise that predates the revocation.
        if (backend.releaseDriveEligibility) {
          this.invalidateInFlightAttaches(sessionKey);
          try {
            await backend.releaseDriveEligibility(id);
          } finally {
            this.invalidateInFlightAttaches(sessionKey);
          }
        }

        // A bare observer may ALREADY exist — a resident/background client on the
        // same session is an ordinary topology. It was built while the session was
        // still owned, so the control it captured says Drive is supported, and
        // revocation changes the adapter's future answers rather than info already
        // sitting on a live connection. Reusing it would hand control to the
        // terminal and simultaneously tell the app it may take Drive back.
        //
        // So it is REPLACED, not reused, and its clients come along. The hub does
        // not rewrite the control state itself: only the adapter knows what the
        // post-revocation posture is, and a fresh attach is how it says so.
        //
        // Scoped to adapters that actually REVOKE. Without adapter-owned
        // eligibility nothing about the adapter's answer changed, so an existing
        // observer is not stale and replacing it would be churn — and would break
        // the established identity guarantee that handoff returns the session's
        // existing Observe wrapper for Codex, OpenCode and Pi.
        //
        // A PINNED wrapper is left alone — that is a live terminal bridge, which
        // is already the authoritative terminal-owned answer.
        stale = backend.releaseDriveEligibility && !this.pinned.has(sessionKey)
          ? this.conns.get(sessionKey)
          : undefined;
        if (stale) this.unregisterWrapper(sessionKey, stale);

        const observer = await this.ensure(tool, id);
        const moved = driver.moveClientsTo(observer) + (stale?.moveClientsTo(observer) ?? 0);
        driver.detachLocal();
        const resolution = this.reconcileSessionOwner(tool, id, observer.conn.info);
        if (moved > 0) {
          // Publish the post-handoff owner truth to the clients that just moved,
          // UNCONDITIONALLY. reconcileSessionOwner only broadcasts on a change,
          // and the drive→none change was already published above — synchronously,
          // at a moment when this session had no registered wrapper and therefore
          // no audience. Without this the requester is acked and never told, and
          // its UI keeps offering the Drive it just gave away.
          //
          // The same applies to a client carried over from a replaced observer:
          // it changed wrappers without changing owner state, so `changed` is
          // false for it too, and it would otherwise keep the pre-revocation row.
          observer.broadcastSessionProjection(
            this.withOwnerProjection(observer.conn.info, resolution.projection),
          );
          observer.refreshAttachedClients();
        }
        if (stale) {
          // Best-effort, and deliberately last: the handoff has already succeeded
          // by here — authority released, fresh truth published, clients migrated
          // — so a stubborn native close must not turn that into a failure. The
          // local teardown is what actually matters, and it cannot throw.
          stale.detachLocal();
          void stale.conn.close().catch(() => { /* replaced wrapper; nothing left to serve */ });
        }
        return observer;
      } catch (error) {
        // Authority was released and cannot be handed back. Tell the attached
        // clients the session ended, drop local resources, and rethrow so the
        // request is nacked. Never leave a socket fanning out from a ManagedConn
        // whose connection is already closed. The driver's native conn already
        // closed successfully above, so it is settled without a second close.
        driver.notifyEnded('terminal-handoff-failed');
        driver.detachLocal();

        // Then the UNION of every observer wrapper this handoff disturbed,
        // because the failure can land on either side of the swap:
        //
        //   - revocation itself mutated and THEN threw. `stale` was never
        //     captured, so the pre-existing observer is still registered — and
        //     still publishing the Drive the adapter has just taken away.
        //   - or the replacement was already built and registered, and the
        //     migration threw partway, leaving a fresh wrapper holding some of
        //     the clients.
        //
        // Reading the registry HERE, instead of trusting a variable captured
        // before the failure, is what makes those the same case. The pinned
        // exclusion is the same one the success path applies: a live terminal
        // bridge is not this handoff's to tear down.
        const casualties = new Set<ManagedConn>();
        if (stale) casualties.add(stale);
        const registered = this.pinned.has(sessionKey) ? undefined : this.conns.get(sessionKey);
        if (registered) {
          this.unregisterWrapper(sessionKey, registered);
          casualties.add(registered);
        }
        for (const casualty of casualties) this.settleHandoffCasualty(casualty);

        // Republished once nothing is left registered: whatever the failure
        // stranded, no wrapper may survive it still claiming Drive.
        this.reconcileSessionOwner(tool, id);
        throw error;
      }
    } finally {
      this.terminalHandoffs.delete(sessionKey);
    }
  }

  private handleRetentionChanged(managed: ManagedConn): void {
    const key = this.keyForManaged(managed);
    if (!key || this.pinned.has(key) || managed.clientCount > 0) return;
    if (this.requiresForegroundSubscribers(managed)) {
      // Release starts the normal reconnect grace. Subsequent live frames may
      // not turn it into an indefinite lease or keep extending that deadline.
      this.attentionLeases.delete(managed);
      this.attentionLeaseDenied.delete(managed);
      return;
    }
    if (managed.requiresAttentionRetention) {
      this.acquireAttentionLease(key, managed);
      return;
    }
    this.attentionLeaseDenied.delete(managed);
    if (this.attentionLeases.delete(managed)) this.scheduleEvict(key, managed);
  }

  private acquireAttentionLease(key: string, managed: ManagedConn): boolean {
    if (this.requiresForegroundSubscribers(managed)) return false;
    if (this.attentionLeases.has(managed)) {
      this.cancelEvict(key);
      return true;
    }
    if (this.attentionLeases.size >= this.maxZeroClientLeases) {
      if (this.attentionLeaseDenied.has(managed)) return false;
      this.attentionLeaseDenied.add(managed);
      console.warn(
        `[hub] zero-client attention lease cap ${this.maxZeroClientLeases} reached; ${managed.conn.info.tool}:${managed.conn.info.id} will use normal disposal`,
      );
      try {
        this.attentionHooks.onLeaseDenied?.(managed.conn.info);
      } catch {
        /* diagnostics must not break connection lifecycle */
      }
      return false;
    }
    this.attentionLeases.add(managed);
    this.attentionLeaseDenied.delete(managed);
    this.cancelEvict(key);
    return true;
  }

  private requiresForegroundSubscribers(managed: ManagedConn): boolean {
    return this.registry.get(managed.conn.info.tool)?.integration?.sessionRetention === 'foreground';
  }

  private scheduleEvict(key: string, managed: ManagedConn): void {
    if (this.disposed) return;
    this.cancelEvict(key);
    const timer = setTimeout(() => {
      this.evictTimers.delete(key);
      const current = this.conns.get(key);
      if (
        current === managed &&
        managed.clientCount === 0 &&
        !this.pinned.has(key) &&
        !this.attentionLeases.has(managed)
      ) {
        const fallbackInfo = structuredClone(managed.conn.info);
        this.conns.delete(key);
        this.attentionLeaseDenied.delete(managed);
        this.reconcileSessionOwner(fallbackInfo.tool, fallbackInfo.id, fallbackInfo);
        managed.dispose().catch((error) => console.error('[hub] dispose failed', key, error));
      }
    }, this.graceMs);
    this.evictTimers.set(key, timer);
  }

  private emitControlTransitions(
    before: SessionInfo,
    after: SessionInfo,
    cause: SessionControlTransition['cause'],
    intentional = false,
  ): void {
    for (const path of ['drive', 'terminal-sync'] as const) {
      const from = controlPathState(before, path);
      const to = controlPathState(after, path);
      if (from === to) continue;
      try {
        this.attentionHooks.onControlTransition?.({
          tool: after.tool,
          sessionId: after.id,
          sessionTitle: after.title,
          path,
          from,
          to,
          cause,
          intentional,
          observedAt: Date.now(),
        });
      } catch {
        /* attention observation never changes control lifecycle */
      }
    }
  }

  /** The live owning connection for a session if one is currently attached (else undefined).
   *  Used by the agent's send_file tool endpoint to deliver a file into the right session's stream.
   *  Prefer a mutating/active owner (#resume/#live) because Drive uses a distinct Hub key from
   *  read-only observe. Fallback to observe so plain observed shared-server sessions still work. */
  getConn(tool: string, id: string): ManagedConn | undefined {
    return (
      this.conns.get(this.key(tool, id, 'resume')) ??
      this.conns.get(this.key(tool, id, 'live')) ??
      this.conns.get(this.key(tool, id))
    );
  }

  /** Hand a session-outbox file to the wrapper publishing exactly `owner`, the connection object its
   *  capability was activated for. Never a lookup by session id or cwd: a connection this Hub does
   *  not (or no longer) publish owns nothing here, and its file waits or is retired with it. */
  async deliverSessionOutboxFile(
    owner: object,
    file: { name: string; bytes: Buffer },
  ): Promise<'delivered' | 'refused' | 'unowned'> {
    if (this.disposed) return 'unowned';
    for (const managed of this.conns.values()) {
      if (managed.conn !== owner) continue;
      return (await managed.surfaceSessionOutboxFile(file)) ? 'delivered' : 'refused';
    }
    return 'unowned';
  }

  /** Every connection this Hub holds for one session, in {@link getConn}'s order. A fact about the
   *  session itself, such as its turn ending in the terminal, is news to each of them. */
  getConns(tool: string, id: string): ManagedConn[] {
    return [this.key(tool, id, 'resume'), this.key(tool, id, 'live'), this.key(tool, id)]
      .map((key) => this.conns.get(key))
      .filter((managed): managed is ManagedConn => managed !== undefined);
  }

  /** Snapshot of every broker-owned live connection (attached sessions + pinned bridges) with its
   *  current run-state, for the roster to OVERLAY onto disk-discovered sessions — so a session being
   *  driven live shows its true attach mode (e.g. a Pi bridge as 'live') and floats up as 'working'
   *  instead of appearing idle/resume. Capability-driven: it reflects ANY owned connection's
   *  {@link SessionInfo}, never a per-tool branch.
   *
   *  The owning Hub key travels with each entry: one session id can have several owners, and the
   *  roster must pick exactly one of them deterministically rather than by iteration order (see
   *  `authoritativeLiveOwners`). */
  liveSnapshot(): LiveOverlayEntry[] {
    return [...this.conns.entries()].map(([key, mc]) => ({ key, info: mc.conn.info, status: mc.status }));
  }

  /** Push a broker-decorated SessionInfo frame to every matching open connection. This is used for
   *  display-only metadata changes (session/project rename) without mutating the adapter-owned
   *  SessionConnection info. */
  broadcastSessionWhere(predicate: (info: SessionInfo) => boolean, decorate: (info: SessionInfo) => SessionInfo): void {
    for (const mc of this.conns.values()) {
      if (predicate(mc.conn.info)) mc.broadcastSession(decorate(mc.conn.info));
    }
  }

  /** Patch the IN-MEMORY info of every matching open connection. A native rename updates the agent's
   *  own store and clears the broker alias — but an attached session's `mc.conn.info` still carried
   *  the attach-time title, so every later broadcast built from it (status flips etc.) resurrected
   *  the OLD name until the next roster poll re-corrected it, over and over (issues-part2 item 15:
   *  "renamed opencode session shows its original name, then the new one, and repeats"). */
  patchSessionInfoWhere(predicate: (info: SessionInfo) => boolean, patch: Partial<SessionInfo>): void {
    for (const mc of this.conns.values()) {
      if (predicate(mc.conn.info)) Object.assign(mc.conn.info, patch);
    }
  }

  /** Adopt an externally-owned connection (a live Pi bridge) into the Hub: it becomes the single
   *  owner for that session (so a WS client attach reuses it, never spawns a second `pi`), and is
   *  PINNED — `release()` won't dispose it on zero clients; only {@link evict} removes it. Idempotent. */
  /** Fold `#mode` sibling wrappers into the canonical `key` identity. A `?mode=resume` Drive attach
   *  owns a DISTINCT wrapper by design (see key()), but once a terminal becomes the true owner a
   *  surviving Drive wrapper would keep routing prompts to its broker-owned rival process while the
   *  terminal writes the same session, forking the conversation (issues-part2 items 3 and the codex
   *  app-created re-flag). A client-bearing sibling remains the preferred
   *  wrapper, but every client on the losing wrapper is migrated with its
   *  runtime authority target before that wrapper is disposed. The caller
   *  then swaps the survivor's transport via replaceConnection, which closes
   *  the rival process. */
  private foldModeScopedSiblings(key: string): void {
    let changedInfo: SessionInfo | undefined;
    const sibPrefix = `${key}#`;
    for (const k of [...this.conns.keys()]) {
      if (!k.startsWith(sibPrefix)) continue;
      const sibling = this.conns.get(k)!;
      changedInfo ??= structuredClone(sibling.conn.info);
      this.cancelEvict(k);
      this.conns.delete(k);
      this.pinned.delete(k);
      this.attentionLeases.delete(sibling);
      this.attentionLeaseDenied.delete(sibling);
      const base = this.conns.get(key);
      if (!base) {
        this.conns.set(key, sibling); // the Drive wrapper becomes the canonical identity
      } else if (sibling.clientCount > 0) {
        // A client-bearing Drive wrapper survives. Move canonical Observe
        // clients too; disposing their wrapper must not strand open sockets.
        this.cancelEvict(key);
        this.attentionLeases.delete(base);
        this.attentionLeaseDenied.delete(base);
        base.moveClientsTo(sibling);
        void base.dispose().catch(() => {});
        this.conns.set(key, sibling);
      } else {
        void sibling.dispose().catch(() => {}); // no clients worth preserving → close the rival process
      }
    }
    if (changedInfo) {
      this.reconcileSessionOwner(changedInfo.tool, changedInfo.id, changedInfo);
    }
  }

  adopt(tool: string, id: string, conn: SessionConnection): ManagedConn {
    if (this.disposed) throw new Error('hub is shutting down');
    const key = this.key(tool, id);
    this.foldModeScopedSiblings(key); // a terminal bridge hello makes the terminal the sole owner
    const existing = this.conns.get(key);
    if (existing) {
      // Cancel any pending eviction BEFORE pinning: if the Observe socket had just lost its last client,
      // release() armed a grace-window dispose timer; without cancelling it, that timer would fire and tear
      // down the bridge we are adopting right now (the sibling of the refreshExternalSession teardown).
      this.cancelEvict(key);
      existing.replaceConnection(conn); // upgrade an already-attached Observe socket to the live bridge
      this.attentionLeases.delete(existing);
      this.attentionLeaseDenied.delete(existing);
      this.pinned.add(key);
      this.reconcileSessionOwner(tool, id, existing.conn.info);
      return existing;
    }
    this.cancelEvict(key);
    let mc: ManagedConn;
    try {
      mc = this.createManaged(conn);
    } catch (error) {
      // `attach` closes on this path and AWAITS it; this one cannot, because
      // `adopt` is synchronous for three callers. Not awaiting is acceptable
      // here for the reason attach's await is not: a bridge hello has no
      // provisional ownership to settle and no promotion latch to release, so
      // nothing is admitted while this close is in flight. Leaving the
      // connection open is not acceptable — it stays registered on the bridge
      // and every re-hello repeats the failure against a socket nobody owns.
      void conn.close().catch(() => { /* already failing; do not mask it */ });
      throw error;
    }
    this.conns.set(key, mc);
    this.pinned.add(key);
    this.reconcileSessionOwner(tool, id, mc.conn.info);
    return mc;
  }

  /** Move a default/adopted connection to a new session id without dropping attached clients.
   *  Used when an early Pi bridge hello used a symlink spelling before the JSONL existed, then the
   *  file materialized and canonical realpath identity became available. */
  rekey(tool: string, oldId: string, newId: string): ManagedConn | undefined {
    const oldKey = this.key(tool, oldId);
    const newKey = this.key(tool, newId);
    if (oldKey === newKey) return this.conns.get(oldKey);
    const old = this.conns.get(oldKey);
    if (!old) return this.conns.get(newKey);
    const existing = this.conns.get(newKey);
    if (existing && existing !== old) {
      existing.replaceConnection(old.conn);
      // `old.conn` now belongs to `existing`; free `old`'s wrapper-local resources (watcher/sweep/subscription)
      // WITHOUT closing that conn — old is removed from this.conns next and would otherwise leak forever.
      old.detachLocal();
      this.conns.delete(oldKey);
      this.attentionLeases.delete(old);
      this.attentionLeaseDenied.delete(old);
      if (this.pinned.delete(oldKey)) this.pinned.add(newKey);
      this.cancelEvict(oldKey);
      this.reconcileSessionOwner(tool, oldId, old.conn.info);
      this.reconcileSessionOwner(tool, newId, existing.conn.info);
      return existing;
    }
    this.conns.delete(oldKey);
    this.conns.set(newKey, old);
    if (this.pinned.delete(oldKey)) this.pinned.add(newKey);
    this.cancelEvict(oldKey);
    old.updateInfo({ ...old.conn.info, id: newId });
    this.reconcileSessionOwner(tool, oldId);
    this.reconcileSessionOwner(tool, newId, old.conn.info);
    return old;
  }

  /**
   * Re-attach a session's seats through the adapter when a fresh attach would give them more, and
   * keep their sockets.
   *
   * An adapter decides at attach time what a seat may do, and a seat opened a moment too early keeps
   * that answer: a tab opened before a terminal's sync registered -- a new session, or every tab after
   * a broker restart, which reconnects before the terminals do -- stays a read-only mirror of a
   * session that is in fact shared. The bare seat and the `#live` seat are each attached again in
   * their own mode, and the new connection replaces the old one only when `upgraded` says it is the
   * better seat and the old one was not. A Drive (`#resume`) owner is never touched, and neither is
   * a pinned bridge. Returns how many seats were replaced.
   */
  async reattachUpgradedSeats(tool: string, id: string, upgraded: (conn: SessionConnection) => boolean): Promise<number> {
    if (this.disposed) return 0;
    const backend = this.registry.get(tool);
    if (!backend) return 0;
    let replaced = 0;
    for (const mode of [undefined, 'live'] as const) {
      const key = this.key(tool, id, mode);
      const mc = this.conns.get(key);
      if (!mc || this.pinned.has(key) || upgraded(mc.conn)) continue;
      // The same fence a mutable attach has: nothing re-acquires authority while handoff is closing
      // the native owner.
      if (this.terminalHandoffs.has(this.key(tool, id))) continue;
      const generation = this.generationOf(key);
      const before: SessionInfo = structuredClone(mc.conn.info);
      let conn: SessionConnection;
      const qualifyAttached = this.attentionHooks.beginSessionInfoRead?.();
      try {
        conn = await backend.attach(id, mode);
      } catch {
        // The seat keeps the connection it has; an attach that cannot be made now changes nothing.
        continue;
      }
      // Generation fence, as in refreshExternalSession: the owner may have been replaced, retired,
      // or adopted as a pinned bridge while the attach was in flight.
      if (this.disposed || this.conns.get(key) !== mc || this.pinned.has(key)
        || this.generationOf(key) !== generation || upgraded(mc.conn) || !upgraded(conn)) {
        void conn.close().catch(() => {});
        continue;
      }
      if (qualifyAttached) Object.assign(conn.info, qualifyAttached(conn.info));
      mc.replaceConnection(conn);
      this.emitControlTransitions(before, mc.conn.info, 'unknown');
      this.reconcileSessionOwner(tool, id, mc.conn.info);
      replaced += 1;
    }
    return replaced;
  }

  /** Adapter-reported metadata/control change for an externally-owned session. If a bare Observe
   *  connection is open and the adapter now says terminal sync is active, reattach the bare owner
   *  through the adapter's default path so the same websocket becomes mutable. If sync disappears,
   *  the same path downgrades back to Observe. Resume/Drive owners are keyed separately and are not
   *  rewritten by terminal-side changes. */
  async refreshExternalSession(info: SessionInfo, qualifyMetadata: (info: SessionInfo) => SessionInfo = (value) => value): Promise<void> {
    const key = this.key(info.tool, info.id);
    // A pinned connection is a broker-OWNED live bridge (Pi extension / Claude hooks overlay): its control
    // state is authoritative and flows from its own hello/hook endpoints, NOT from adapter discovery. An
    // adapter that reports the same session as observe-only — the Claude adapter ALWAYS returns
    // terminalSync.supported:false because Claude sync lives in the hook overlay, not the adapter — must
    // never tear the bridge down or rewrite it here. Only `evict` removes a pinned bridge. (Without this,
    // the Claude adapter's watchSessionInfo → refreshExternalSession downgrade branch would replace the
    // live hooks connection with a bare Observe one, killing sync and orphaning the in-flight permission /
    // question the hook is still blocking on.)
    if (this.pinned.has(key)) return;
    const incomingSynced = info.control?.terminalSync.supported === true && info.control.terminalSync.active === true;
    // A session being DRIVEN lives under a mode-scoped key (`tool:id#resume`) — the bare-key lookup
    // below misses it entirely, so a terminal joining an app-created session never upgraded the open
    // socket: the app kept prompting its rival broker-owned process while the terminal wrote the same
    // thread (issues-part2 re-flag: codex app-created true-sync broken both ways). When the adapter
    // reports the terminal as the true owner, fold the Drive rival into the canonical identity first;
    // the upgrade branch below then reattaches it through the adapter's default (live) path, which
    // closes the rival process while keeping every attached socket valid.
    if (incomingSynced) this.foldModeScopedSiblings(key);
    const mc = this.conns.get(key);
    if (!mc) return;
    const cur = mc.conn.info;
    const before: SessionInfo = structuredClone(cur);
    // Downgrade-reattach only when the sync loss changes the CONNECTION CLASS: codex reports
    // attachMode 'observe' once the daemon-live owner is gone (the live conn must be torn down), but
    // opencode still reports 'live' — its serve conn is identical with or without an attached TUI, and
    // a teardown+reattach there would risk dropping mid-run SSE deltas just to flip a badge off;
    // updateInfo below handles that losslessly. (The upgrade branch already discriminates by
    // `cur.attachMode !== 'live'` — an observe conn always reattaches to become mutable.)
    // NOT gated on the badge still being lit: presence-based active can flip off seconds BEFORE the
    // daemon unloads the thread (TUI exit → badge-off, then loaded-drop). Requiring currentSynced
    // here left an observe-class info sitting on a live daemon-proxy conn — a stale transport the
    // prompt gate then rejected confusingly.
    if ((incomingSynced && cur.attachMode !== 'live') || (!incomingSynced && cur.attachMode === 'live' && info.attachMode !== 'live')) {
      const backend = this.registry.get(info.tool);
      if (!backend) return;
      const qualifyAttached = this.attentionHooks.beginSessionInfoRead?.();
      const conn = await backend.attach(info.id);
      // Generation fence: this refresh was derived from a snapshot that predates the attach await.
      // If the owner was replaced, retired, or adopted as a pinned bridge while attach was in
      // flight, the newer owner is the authority and this result is stale watcher work — swapping
      // it in would overwrite the replacement's exact projection with an older inferred one.
      if (this.conns.get(key) !== mc || this.pinned.has(key)) {
        void conn.close().catch(() => {});
        return;
      }
      if (qualifyAttached) Object.assign(conn.info, qualifyAttached(conn.info));
      const qualified = qualifyMetadata({ ...info, title: conn.info.title, titlePending: conn.info.titlePending });
      conn.info.title = qualified.title;
      conn.info.titlePending = qualified.titlePending;
      mc.replaceConnection(conn);
      this.emitControlTransitions(before, mc.conn.info, 'runtime-unreachable');
      return;
    }
    // R0c.4 repair hand-off. A snapshot that CONTRADICTS the owner's definite run state used to be
    // discarded here, which is what made one missed edge permanent: every other source is
    // subordinated, so nothing could ever tell the owner it was wrong. The contradiction is handed
    // to the owner instead — it re-derives from its OWN exact native evidence and decides. The
    // snapshot's status is still never adopted (the line below is unchanged), so this cannot become
    // the inferred-state reversal path R0c.1 closed. An adapter without an exact native channel has
    // no capability here and the call does not exist.
    const repairable = runStateRepairable(mc.conn);
    if (repairable && contradictsOwnerRunState(info.status, mc.status)) {
      try {
        await repairable.requestRunStateRepair();
      } catch {
        /* an unavailable probe is unknown evidence; it never moves run state */
      }
      // Same generation fence as the reattach branch: the repair is an await, and the owner may
      // have been replaced, retired, or pinned while it ran.
      if (this.conns.get(key) !== mc || this.pinned.has(key)) return;
    }
    // Metadata/control refresh must not weaken this owner's exact managed run status: the live
    // connection observes the turn boundary itself, while the incoming snapshot only infers it from
    // a scan that may still be catching up. Same rule as the roster overlay: the managed status
    // owns ALL run states — an inferred needs-input is not adopted either; real permission/question
    // frames on the owned connection are the route to exact Needs input. Evaluated here — after
    // every await — so it cannot go stale against a newer owner frame. The connection's own class
    // and Drive state are not discovery's either ({@link discoveryRefresh}), and a pass that changes
    // nothing about this connection sends no frame: discovery re-derives a row on every input edge,
    // and re-sending an identical session frame each time is noise every client has to absorb.
    const next = discoveryRefresh(mc.conn.info, qualifyMetadata(info), mc.status);
    if (sameWireInfo(mc.conn.info, next)) return;
    // A title can arrive before discovery fills the broker's default visibility/machine fields.
    // Compare the same decoration Session Detail renders before publishing another frame.
    const decorate = this.attentionHooks.decorateSessionInfo;
    if (decorate && sameWireInfo(
      decorate(structuredClone(mc.conn.info)),
      decorate(structuredClone(next)),
    )) return;
    mc.updateInfo(next);
    this.emitControlTransitions(before, mc.conn.info, 'runtime-unreachable');
  }

  /** Remove + dispose an adopted bridge (on the extension's bye / session shutdown). Fans a clean
   *  `ended` frame to any attached client FIRST (so a phone isn't left on a silently-dead socket when
   *  the terminal session is quit/replaced), THEN tears the connection down. `reason` is Pi's
   *  SessionShutdownEvent.reason, surfaced to the app for a precise message. */
  async evict(tool: string, id: string, reason?: string): Promise<void> {
    const key = this.key(tool, id);
    const mc = this.conns.get(key);
    if (!mc) return;
    await this.retireManaged(key, mc, reason);
  }

  /** Retire owners superseded by a discovered incarnation of the same exact native session.
   *
   * Adapter ids may change when a native runtime replaces its transcript/process generation. The
   * native id is the only cross-incarnation join. Callers must pass only the canonical rows selected
   * by complete, generation-aware discovery; watcher frames are not replacement authority.
   * Ambiguous discovery (two replacement ids for one native id) retires nothing. Every mode-scoped
   * owner is removed before this resolves, so callers can remove the old roster row first. */
  async retireSupersededOwners(replacements: readonly SessionInfo[], reason = 'Native session incarnation replaced.'): Promise<SessionInfo[]> {
    const replacementIdByNative = new Map<string, string | null>();
    for (const info of replacements) {
      if (!info.nativeId) continue;
      const key = `${info.tool}\0${info.nativeId}`;
      const current = replacementIdByNative.get(key);
      replacementIdByNative.set(key, current === undefined || current === info.id ? info.id : null);
    }
    const targets = new Map<ManagedConn, string>();
    for (const [key, managed] of this.conns) {
      const info = managed.conn.info;
      if (!info.nativeId) continue;
      const replacementId = replacementIdByNative.get(`${info.tool}\0${info.nativeId}`);
      if (!replacementId || replacementId === info.id) continue;
      targets.set(managed, key);
    }
    const retired: SessionInfo[] = [];
    for (const [managed, key] of targets) {
      retired.push(structuredClone(managed.conn.info));
      await this.retireManaged(key, managed, reason);
    }
    return retired;
  }

  private async retireManaged(key: string, mc: ManagedConn, reason?: string): Promise<void> {
    if (this.conns.get(key) !== mc) return;
    this.pinned.delete(key);
    this.conns.delete(key);
    this.cancelEvict(key);
    this.attentionLeases.delete(mc);
    this.attentionLeaseDenied.delete(mc);
    const endedInfo = structuredClone(mc.conn.info);
    this.reconcileSessionOwner(endedInfo.tool, endedInfo.id, endedInfo);
    for (const path of ['drive', 'terminal-sync'] as const) {
      const from = controlPathState(endedInfo, path);
      if (from !== 'active' && from !== 'available') continue;
      try {
        this.attentionHooks.onControlTransition?.({
          tool: endedInfo.tool,
          sessionId: endedInfo.id,
          sessionTitle: endedInfo.title,
          path,
          from,
          to: 'unavailable',
          cause: 'peer-ended',
          observedAt: Date.now(),
        });
      } catch {
        /* attention observation never changes teardown */
      }
    }
    mc.notifyEnded(reason); // clean teardown signal BEFORE dispose() clears the client set
    try {
      this.attentionHooks.onSessionEnded?.(mc.conn.info, reason);
    } catch {
      /* attention failures never block native teardown */
    }
    await mc.dispose().catch(() => {});
  }

  /** Get-or-create the single owning connection for a session (de-duped). `mode` (e.g. 'resume')
   *  selects a DRIVABLE owner distinct from the read-only observe owner of the same session.
   *  `reason` (additive) is the authenticated drive-attach intent forwarded to the adapter so
   *  restore-vs-takeover arbitration happens atomically inside the single owner-creating call —
   *  it never changes the connection key, so concurrent restores still converge on one owner.
   *  `join-existing` uses a dedicated operation and never reaches this path. */
  async ensure(tool: string, id: string, mode?: string, reason?: DriveAttachReason): Promise<ManagedConn> {
    if (this.disposed) throw new Error('hub is shutting down');
    if (reason === 'join-existing') {
      throw new Error('join-existing must use Hub.joinExisting with an owner revision');
    }
    const key = this.key(tool, id, mode);
    // BOTH mutable modes are fenced, not just resume. The fence exists so nothing
    // re-acquires authority in the window where handoff has closed the native
    // owner and is still building the observer; a `live` attach acquires exactly
    // the same authority, so fencing only `resume` left the window open for every
    // live-mode adapter.
    if ((mode === 'resume' || mode === 'live') && this.terminalHandoffs.has(this.key(tool, id))) {
      throw new OwnershipConflictError(
        'This session is handing control to the terminal.',
        'driver-changed',
      );
    }
    // The adapter decides whether mutable modes alias one live native writer.
    // Reuse that owner even when the caller selected the other mode key.
    const sharedModes = this.registry.get(tool)?.sharedMutableAttachModes;
    if (sharedModes?.length && (mode === undefined || sharedModes.includes(mode))) {
      for (const candidateMode of [undefined, ...sharedModes]) {
        const candidateKey = this.key(tool, id, candidateMode);
        const candidate = this.conns.get(candidateKey);
        if (!candidate || candidate.conn.info.attachMode !== 'live') continue;
        this.cancelEvict(candidateKey);
        this.attentionLeases.delete(candidate);
        this.attentionLeaseDenied.delete(candidate);
        this.reportEnsureBranch('join', candidate);
        return candidate;
      }
    }
    // A mode-scoped attach (?mode=resume) must JOIN an existing canonical connection that is already
    // the drivable owner, instead of spawning a rival broker-owned process on the same session:
    //  - a PINNED conn is a live terminal bridge — the terminal is the sole owner (issues-part2 item 3:
    //    driven pi session + TUI = two writers on one JSONL);
    //  - a bare conn reporting drive:'driving' is a broker-owned driving path already (opencode shared
    //    serve) — a `#resume` twin would be an `opencode run` rival that shares NO live frames with the
    //    bare tab (issues-part2 item 14: two app tabs on one session, drafts/messages not mirrored);
    //  - a bare conn at attachMode 'live' is a true-sync owner (codex daemon-proxy) — it IS the mutable
    //    path (its drive state reads 'unavailable' because Drive-as-takeover makes no sense there), and
    //    a `#resume` twin would either throw or fork the thread.
    // Genuine resume flows are unaffected: there the bare conn (if any) is an OBSERVE conn
    // (drive:'observing'), which still warrants its own resume owner.
    const baseKey = this.key(tool, id);
    if (key !== baseKey) {
      const base = this.conns.get(baseKey);
      if (base && (this.pinned.has(baseKey) || base.conn.info.control?.drive?.state === 'driving' || base.conn.info.attachMode === 'live')) {
        this.cancelEvict(baseKey);
        this.attentionLeases.delete(base);
        this.attentionLeaseDenied.delete(base);
        this.reportEnsureBranch('join', base);
        return base;
      }
    }
    this.cancelEvict(key); // a fresh attach cancels any pending disposal
    const existing = this.conns.get(key);
    if (existing) {
      // A TAKEOVER IS NOT A JOIN. Every other reason asks to reach the owner of
      // this session; takeover asks for a NEW one, because the user said the
      // current arrangement is wrong. Returning the registered wrapper here
      // would hand back the exact connection that lost the session — a demoted
      // Kimi generation stays registered under `#live` and can never mutate
      // again — and, worse, would skip the adapter entirely, so the promotion
      // transaction that makes takeover safe would never run. The client would
      // see a successful attach and a connection that refuses every write.
      //
      // Scoped to a NON-DRIVING wrapper: a driving owner is a real owner, and
      // taking that over is ownership arbitration, which belongs to the adapter
      // and the conflict frame, not to a silent replacement here.
      if (reason === 'takeover'
        && (mode === 'live' || mode === 'resume')
        && existing.conn.info.control?.drive?.state !== 'driving') {
        return await this.replaceForTakeover(tool, id, key, mode, reason, existing);
      }
      // AN ENDED OWNER IS NOT AN OWNER either. A drive wrapper admitted as a
      // writer whose connection has since given up writing (it reports Observe
      // under the drive key: demoted, revoked, or its native side went away)
      // stays registered until its last client leaves and the grace eviction
      // runs. Handing it to a fresh attach meant a user who reopened Drive got
      // that dead, read-only connection back — and kept getting it for as long
      // as any tab stayed open — while the adapter itself would have opened a
      // new writer. The next attach replaces it instead, through the same
      // transaction a takeover uses: the adapter decides afresh (and may
      // refuse, leaving the ended wrapper as it was), and the clients still on
      // the ended wrapper move to the new one.
      // A wrapper that is only withheld (still reporting its drive mode) is a
      // live owner waiting to prove itself again, and is joined as before.
      if ((mode === 'live' || mode === 'resume')
        && this.admittedWriters.has(existing)
        && existing.conn.info.attachMode === 'observe'
        && existing.conn.info.control?.drive?.state !== 'driving') {
        return await this.replaceForTakeover(tool, id, key, mode, reason, existing);
      }
      this.attentionLeases.delete(existing);
      this.attentionLeaseDenied.delete(existing);
      this.reportEnsureBranch('reuse', existing);
      return existing;
    }
    // Coalescing is generation-scoped. An in-flight attach from an earlier
    // generation began before this session's ownership changed, so joining it
    // would inherit exactly the answer that change exists to retract — which
    // includes the handoff's own replacement attach joining a stale observer.
    const startedGeneration = this.generationOf(key);
    const inflight = this.pending.get(key);
    if (inflight && inflight.generation === startedGeneration) {
      const managed = await inflight.promise;
      this.reportEnsureBranch('reuse', managed, true);
      return managed;
    }

    const entry: PendingAttach = { generation: startedGeneration, promise: undefined as never };
    entry.promise = (async () => {
      const backend = this.registry.get(tool);
      if (!backend) throw new Error(`unknown tool: ${tool}`);
      await this.requireNativeForWriter(tool, mode);
      const qualifyAttached = this.attentionHooks.beginSessionInfoRead?.();
      const conn = await backend.attach(id, mode as AttachMode | undefined, reason ? { reason } : undefined);
      // Checked at ADMISSION, not at call time: the adapter snapshots what it
      // may do when the attach starts, and the whole window between that
      // snapshot and this line is the race. A connection from a retired
      // generation is closed rather than registered — publishing it would
      // reinstate authority the session has since given up.
      // An INITIAL takeover admits here rather than through the replacement
      // path, because there was no incumbent to replace — and it needs the same
      // compare-and-swap. The generation alone does not cover it: the hub can
      // shut down, or another operation can populate this previously empty key,
      // without ever moving the generation. Overwriting that owner would depose
      // it AND commit provisional ownership on top.
      //
      // Scoped to a promotion. Widening this to every attach would change
      // unrelated admission behavior in a round that has no finding about it;
      // what is new here is the ownership commit, so what is guarded is that.
      const promoting = reason === 'takeover';
      const admissible = this.generationOf(key) === startedGeneration
        && (!promoting || (!this.disposed && !this.conns.has(key)));
      if (!admissible) {
        this.clearPending(key, entry);
        await conn.close().catch(() => { /* nothing was ever served from it */ });
        throw new SupersededAttachError(
          'This attach began before session ownership changed; attach again for current state.',
        );
      }
      // Guarded, and inline, for the reasons given at the replacement path: a
      // throwing `subscribe` must not strand a live connection holding an
      // unsettled promotion latch, and the close that settles it is awaited
      // before the rejection propagates.
      let mc: ManagedConn;
      try {
        if (qualifyAttached) Object.assign(conn.info, qualifyAttached(conn.info));
        mc = this.createManaged(conn);
      } catch (error) {
        this.clearPending(key, entry);
        await conn.close().catch(() => { /* already failing; do not mask it */ });
        throw error;
      }
      // COMMIT BEFORE EXPOSING. The adapter may refuse — a demotion can cross
      // admission — and it says so by returning false. Registering first and
      // reading the answer afterwards would publish a wrapper that owns
      // nothing, whose every mutation then fails.
      const committed = conn.commitPromotion?.() ?? true;
      if (!committed) {
        this.clearPending(key, entry);
        await mc.dispose().catch(() => { /* never served */ });
        throw new OwnershipConflictError(
          'This session gained another writer while the takeover was opening, so control was not transferred.',
          'driver-changed',
        );
      }
      this.conns.set(key, mc);
      if (mode === 'live' || mode === 'resume') this.noteAdmittedWriter(mc);
      this.clearPending(key, entry);
      this.reconcileSessionOwner(tool, id, mc.conn.info);
      this.reportEnsureBranch('create', mc);
      return mc;
    })();
    this.pending.set(key, entry);
    try {
      return await entry.promise;
    } catch (err) {
      this.clearPending(key, entry);
      throw err;
    }
  }

  /**
   * Called when a client disconnects. If no client remains, dispose the owning
   * connection after a grace period (lets a refresh re-attach without respawning)
   * — this is what prevents the per-session process/connection leak (B1).
   */
  release(tool: string, id: string, mode?: string): void {
    const key = this.key(tool, id, mode);
    if (this.pinned.has(key)) return; // a live bridge outlives its clients — only `evict` removes it
    const mc = this.conns.get(key);
    if (!mc || mc.clientCount > 0) return;
    if (mc.requiresAttentionRetention && this.acquireAttentionLease(key, mc)) return;
    this.scheduleEvict(key, mc);
  }

  /** Release the connection an attach actually joined.
   *
   * A `mode=resume` ensure may fold onto an already-mutable bare/live owner, and
   * a {@link joinExisting} socket carries `mode=resume` while the Kimi/dsh owner
   * it joined lives under `#live`. In both cases releasing the requested
   * `#resume` key is a no-op and leaks the clientless owner until dispose.
   * Resolve the real key by identity across every mode this session can be
   * registered under before delegating to the normal zero-client grace path. */
  releaseAttached(tool: string, id: string, requestedMode: string | undefined, mc: ManagedConn): void {
    for (const mode of [requestedMode, undefined, 'live', 'resume']) {
      if (this.conns.get(this.key(tool, id, mode)) === mc) {
        this.release(tool, id, mode);
        return;
      }
    }
  }

  /** Close every broker-owned adapter connection and cancel all deferred eviction work. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.evictTimers.values()) clearTimeout(timer);
    this.evictTimers.clear();

    // An attach that started before shutdown may still create and register a ManagedConn. Wait for
    // those constructors to settle before taking the final connection snapshot.
    // Takeover replacements are awaited for the same reason and one more: a
    // parked promotion holds a live adapter connection, and its admission check
    // refuses once `disposed` is set — so waiting here is what lets it close
    // that connection (and discard its provisional ownership) before shutdown
    // reports itself finished.
    await Promise.allSettled([
      ...[...this.pending.values()].map((entry) => entry.promise),
      ...this.takeovers.values(),
    ]);
    this.pending.clear();
    this.takeovers.clear();

    const managed = [...new Set(this.conns.values())];
    this.conns.clear();
    this.pinned.clear();
    this.attentionLeases.clear();
    this.attentionLeaseDenied.clear();
    this.terminalHandoffs.clear();
    await Promise.allSettled(managed.map((connection) => connection.dispose()));
  }
}
