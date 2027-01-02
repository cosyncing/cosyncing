/**
 * @cosyncing/protocol — the shared contract every tool adapter implements and the
 * broker/UI consume. The broker and UI must NEVER special-case a tool by name;
 * they branch only on {@link AgentCapabilities}. Adding a tool = a new adapter
 * module that implements {@link AgentBackend} + one `registry.register(...)` call.
 *
 * Aligned with docs/architecture/monorepo.md
 */
import { PRODUCT_IDENTITY } from './product.ts';

export { PRODUCT_IDENTITY, type ProductIdentity } from './product.ts';

// ── Taxonomy ────────────────────────────────────────────────────────────────

/** How an adapter talks to its underlying tool. Drives nothing by name; informational + UI hints. */
export type IntegrationKind =
  | 'http-sse' // OpenCode: opencode serve HTTP + SSE
  | 'jsonrpc-stdio' // Codex app-server, Pi --mode rpc
  | 'acp-stdio' // ACP (Zed) agents
  | 'sdk-callback' // Claude Agent SDK
  | 'http-websocket' // Kimi Code: kimi web HTTP + WebSocket
  | 'pty-floor'; // raw PTY wrap (agentapi-style)

/** How a client connects to a session. See docs/architecture/monorepo.md */
export type AttachMode =
  | 'live' // many clients on one live session via a single owner (server/daemon/plugin)
  | 'resume' // continue a saved session as a broker-owned process
  | 'observe'; // read-only transcript tail; always available, zero-config

/** Why an authenticated client is asking for a drive attach.
 *
 * The reason/mode matrix is not "any reason on any drive mode". The first four
 * all describe reopening a Drive connection this app previously owned, which is
 * the `mode=resume` path; on `mode=live` they would name a provenance the live
 * path cannot have. `takeover` means "seize the running session", which is what
 * a live attach does, so it is the ONLY reason valid on `mode=live` — and it is
 * valid on `resume` too, where it takes over a terminal-created session. */
export const DRIVE_ATTACH_REASONS = [
  'create', // resume only: first attach of a session the app just created (broker-issued one-shot intent)
  'app-restore', // resume only: reopen from the durable app-created control preference (no TTL)
  'lease-restore', // resume only: reopen a terminal-created session inside the 30-minute takeover lease
  'join-existing', // resume only: join the exact app-owned Drive connection named by an owner revision
  'takeover', // resume OR live: an explicit, user-confirmed Take over
] as const;

export type DriveAttachReason = (typeof DRIVE_ATTACH_REASONS)[number];

/** Restore-class reasons must fail closed on competing-ownership evidence; the
 *  explicit-user reasons keep the adapter's established takeover policy. */
export function isRestoreDriveAttachReason(reason: DriveAttachReason): boolean {
  return reason === 'app-restore' || reason === 'lease-restore';
}

export type AgentStatus = 'starting' | 'running' | 'idle' | 'stopped' | 'error';

export type PermissionDecision =
  | 'approve'
  | 'approve-session'
  | 'approve-rule'
  | 'reject';

export type PermissionGranularity = 'none' | 'per-tool' | 'per-session' | 'yolo';

/**
 * A tool's own permission mode, spelled the way the tool spells it.
 *
 * The app names the mode an approval was decided in, and a translated guess is worse than the
 * vendor's word. `unknown` is a real reading, not a gap: the mode row had not been written yet.
 */
export type PermissionModeName =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'dontAsk'
  | 'bypassPermissions'
  | 'unknown';

/** Who settled a request that two seats could both answer: a tap in the app, the band in the
 *  terminal, or nobody, which is how a deadline reads. */
export type PermissionDecidedBy = 'app' | 'band' | 'expired';

/**
 * Why a held call was let through to the terminal instead of being answered.
 *
 * Additive and optional by design. An older client that ignores it closes the card and shows
 * nothing, which is exactly what it does today; a client that reads it can say why nothing was
 * answered, which is the difference between a stuck-looking app and a rule the user can see.
 *
 * The `mode:*` members name the mode, one per mode, because the mode IS the reason, and a
 * shared "not held" value would put one mode's sentence on the card of somebody sitting in
 * another. cosyncing holds a call only where Claude puts it to a person. Where it does not --
 * auto mode's classifier, `dontAsk`'s refusal -- there is no card at all, so those modes have no
 * reason here; `mode:bypassPermissions` is the one mode that still shows one. `plan:terminal-only`
 * is a plan put to the person for approval: approving it also chooses how Claude carries on, which
 * only Claude's own dialog offers, so the app shows the plan and the terminal answers it.
 */
export type PermissionReleaseReason =
  | 'mode:bypassPermissions'
  | 'mode:unknown'
  | 'plan:terminal-only'
  | 'viewer:none'
  | 'killSwitch'
  | 'band'
  | 'expired';

/** How a session reached the app-visible surface.
 *  Additive + optional for backward compatibility with existing adapters/clients. */
export type SessionLaunchSurface = 'app' | 'terminal' | 'ide' | 'unknown';

/** Additive presence model for terminal-backed ownership decisions. */
export type SessionTerminalPresence = 'shared' | 'private' | 'absent' | 'unknown';

/** Action hint for terminal/app ownership transition semantics. */
export type SessionTerminalAction = 'join' | 'handoff';

// ── Broker attention feed ───────────────────────────────────────────────────

/** Kinds implemented by this broker version. The open string tail lets an older client preserve
 *  and generically render a kind written by a newer broker instead of rejecting the whole page. */
export type KnownAttentionEventKind =
  | 'permission-required'
  | 'question-required'
  | 'goal-finished'
  | 'run-finished'
  | 'run-failed'
  | 'runtime-update-ready'
  | 'sync-degraded'
  | 'device-paired'
  | 'security-alert'
  | 'usage-threshold'
  | 'usage-milestone'
  | 'broker-health'
  | 'scheduled-send'
  | 'scheduled-send-failed';

export type AttentionEventKind = KnownAttentionEventKind | (string & {});
export type AttentionEventState = 'active' | 'resolved';
export type AttentionSeverity = 'action-required' | 'informational' | 'maintenance';

export type AttentionAction =
  | { kind: 'open-session'; tool: string; sessionId: string }
  | { kind: 'open-runtime-settings'; agent: string }
  | { kind: 'open-attention-inbox' }
  | { kind: 'open-quota-settings' }
  | { kind: 'open-usage-report' }
  | { kind: 'open-broker-health' };

/** Durable broker-owned notification meaning. Push transports carry no fields from this record. */
export interface AttentionEvent {
  id: string;
  cursor: number;
  revision: number;
  presentationRevision: number;
  presentationStage?: string;
  kind: AttentionEventKind;
  state: AttentionEventState;
  severity: AttentionSeverity;
  dedupeKey: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
  agent?: string;
  sessionId?: string;
  /** Display-only session name captured when the broker creates the event. */
  sessionTitle?: string;
  requestId?: string;
  turnId?: string;
  goalKey?: string;
  title: string;
  summary?: string;
  action: AttentionAction;
  /**
   * The notification type a client presents this event as (`turn_finished`, `permission_request`,
   * …), stamped by the broker when the event is served. Absent when the event is never an OS
   * notification. Revision 27 adds it; an older broker omits it and the client maps the kind
   * itself.
   */
  notificationType?: string;
  /**
   * The notification slot the event occupies: `session-outcome:<tool>:<sessionId>` for a session's
   * turn and goal outcomes, else the dedupe key. A notification shown into an occupied slot replaces
   * the one there. Served with {@link notificationType}; revision 27.
   */
  collapseKey?: string;
  /**
   * When any client first read or dismissed the event. Set once and never cleared. Setting it moves
   * the event's cursor but not its revision, so every other client's next page carries it without
   * reopening a dismissal. A client clears its own notification for the event when it sees this.
   * Revision 27.
   */
  seenAt?: number;
}

/** Input to the broker store. Identity, revisions, cursor, and update time are store-owned. */
export type AttentionEventUpsert = Omit<
  AttentionEvent,
  'id' | 'cursor' | 'revision' | 'createdAt' | 'updatedAt' | 'resolvedAt' | 'presentationRevision'
  | 'notificationType' | 'collapseKey' | 'seenAt'
> & {
  id?: string;
  createdAt?: number;
  resolvedAt?: number;
  presentationRevision?: number;
};

export interface AttentionEventView extends AttentionEvent {
  readAt?: number;
  dismissedAt?: number;
}

export interface AttentionEventsPage {
  ok: true;
  events: AttentionEventView[];
  cursor: number;
  baselineThroughCursor: number;
  reset: boolean;
  hasMore: boolean;
}

/** Hard cap for one exact-snapshot attention dismissal request. */
export const ATTENTION_BULK_DISMISS_MAX = 2_000;

/** One exact event revision captured from a successfully loaded inbox snapshot. */
export interface AttentionBulkDismissItem {
  eventId: string;
  revision: number;
}

/** One profile-scoped bulk dismissal request. */
export interface AttentionBulkDismissRequest {
  clientId: string;
  events: AttentionBulkDismissItem[];
}

/** An exact event revision accepted by the broker. */
export interface AttentionBulkDismissAccepted extends AttentionBulkDismissItem {
  dismissedAt: number;
}

/** An event that still exists but moved past the requested revision. */
export interface AttentionBulkDismissStale extends AttentionBulkDismissItem {
  currentRevision: number;
}

/** Structured, idempotent result for an exact-snapshot bulk dismissal. */
export interface AttentionBulkDismissResponse {
  ok: true;
  accepted: AttentionBulkDismissAccepted[];
  stale: AttentionBulkDismissStale[];
  notFound: AttentionBulkDismissItem[];
}

// ── Scheduled sends ────────────────────────────────────────────────────────

/** Public `/api/schedules` wire types. See docs/architecture/client-ui.md */
export type ScheduleKind = 'message' | 'new-session';
export type ScheduleRepeat = 'daily' | 'weekdays';
export type ScheduleOutcome = 'delivered' | 'failed' | 'missed';
/** Repeating schedules remain `scheduled`; one-shot schedules move to a terminal state. */
export type ScheduleState = 'scheduled' | 'paused' | ScheduleOutcome | 'canceled';
export type ScheduleFailureKind = 'delivery' | 'quota';

/** Standard five-field numeric cron (`minute hour day-of-month month day-of-week`) in an IANA zone. */
export interface ScheduleCron {
  expression: string;
  timeZone: string;
}

export interface ScheduleRetryPolicy {
  /** Retry count after the initial attempt (0..10). */
  maxRetries: number;
  /** Delay before the first retry (1 second..24 hours). */
  delayMs: number;
  backoff: 'fixed' | 'exponential';
  /** Failure classes eligible for retry. */
  retryOn: ScheduleFailureKind[];
}

export interface ScheduleRecord {
  id: string;
  /** Monotonic durable revision used by optimistic schedule mutations. */
  revision: number;
  kind: ScheduleKind;
  tool: string;
  /** `message` only: target existing session. */
  sessionId?: string;
  /** Display snapshot; the target session may be renamed after scheduling. */
  sessionTitle?: string;
  /** `new-session` only: same meaning as POST `/api/sessions/:tool`. */
  directory?: string;
  title?: string;
  /** `new-session` only: exact optional model selected when the schedule was created. */
  model?: ModelSelection;
  /** Full prompt text. Treat schedule-list responses as sensitive. */
  text: string;
  /** Next fire time in epoch milliseconds. */
  at: number;
  repeat?: ScheduleRepeat;
  /** Arbitrary recurrence. Mutually exclusive with legacy `repeat`. */
  cron?: ScheduleCron;
  retryPolicy?: ScheduleRetryPolicy;
  /** IANA zone whose local wall clock owns a repeating schedule. */
  timeZone?: string;
  /** Broker-owned stable local time anchor. Clients display or ignore it; they do not edit it. */
  recurrenceTime?: string;
  state: ScheduleState;
  createdAt: number;
  updatedAt: number;
  lastFiredAt?: number;
  lastOutcome?: ScheduleOutcome;
  lastError?: string;
  lastFailureKind?: ScheduleFailureKind;
  retryAttempt?: number;
  nextRetryAt?: number;
  /** Original recurrence occurrence while `at` temporarily points at a retry. */
  occurrenceAt?: number;
  /** `new-session` only: durable target created for the occurrence currently being delivered. */
  pendingSessionId?: string;
  /** `new-session` only: target from the most recent exhausted occurrence, reusable by run-now/recovery. */
  lastFailedSessionId?: string;
  /** `new-session` only: session created by the most recent successful occurrence. */
  createdSessionId?: string;
}

export interface ScheduleCreateBase {
  tool: string;
  text: string;
  retryPolicy?: ScheduleRetryPolicy;
}

/** POST `/api/schedules` body. Existing-session messages remain deliberately one-shot. */
export type ScheduleCreate =
  | (ScheduleCreateBase & {
      kind: 'message';
      sessionId: string;
      sessionTitle?: string;
      at: number;
      repeat?: never;
      cron?: never;
      timeZone?: never;
    })
  | (ScheduleCreateBase & {
      kind: 'new-session';
      directory?: string;
      title?: string;
      model?: ModelSelection;
    } & (
      | { at: number; repeat?: ScheduleRepeat; cron?: never; timeZone?: string }
      | { cron: ScheduleCron; at?: never; repeat?: never; timeZone?: never }
    ));

export interface ScheduleListResponse {
  ok: true;
  schedules: ScheduleRecord[];
}

export interface ScheduleCreateResponse {
  ok: true;
  schedule: ScheduleRecord;
}

/** PATCH `/api/schedules/{id}`. Target kind/tool/session are immutable. */
export interface ScheduleUpdate {
  expectedRevision: number;
  text?: string;
  at?: number;
  repeat?: ScheduleRepeat | null;
  cron?: ScheduleCron | null;
  retryPolicy?: ScheduleRetryPolicy | null;
  timeZone?: string | null;
  sessionTitle?: string | null;
  directory?: string | null;
  title?: string | null;
}

export type ScheduleAction = 'pause' | 'resume' | 'run-now' | 'recover-quota';

export interface ScheduleActionRequest {
  action: ScheduleAction;
  expectedRevision: number;
}

/** Response to a schedule PATCH/action mutation (identical shape to the legacy ScheduleUpdateResponse). */
export interface ScheduleMutationResponse {
  ok: true;
  schedule: ScheduleRecord;
}

/** Legacy one-shot-edit response, retained for contract compatibility. */
export interface ScheduleUpdateResponse {
  ok: true;
  schedule: ScheduleRecord;
}

export type ScheduleErrorCode =
  | 'SCHEDULE_CRON_INVALID'
  | 'SCHEDULE_INVALID'
  | 'SCHEDULE_INVALID_STATE'
  | 'SCHEDULE_NOT_FOUND'
  | 'SCHEDULE_QUOTA_RECOVERY_UNAVAILABLE'
  | 'SCHEDULE_STALE';

/** Stable error body returned by a failed schedule mutation. */
export interface ScheduleConflictResponse {
  ok: false;
  code: ScheduleErrorCode;
  error: string;
  /** Present when the row still exists, so clients can reconcile without another request. */
  schedule?: ScheduleRecord;
}

/** DELETE cancels a live row on the first call and removes a terminal row on a later call. */
export type ScheduleDeleteResponse =
  | { ok: true; schedule: ScheduleRecord }
  | { ok: true; removed: true };

// ── Canonical message union (everything an adapter emits, normalized) ─────────

export interface ImageInput {
  /** base64-encoded bytes (no data: prefix) */
  data: string;
  mimeType: string;
  name?: string;
}

/**
 * Bounded prompt-attachment policy shared by the broker, first-party client,
 * adapters, and contract tests.
 *
 * Inline payloads ride only on the prompt WebSocket frame. Larger payloads use
 * the chunked-upload routes and an opaque staged reference. Neither staged
 * filesystem paths nor inline base64 belong in a durable client draft/outbox.
 */
export const PROMPT_ATTACHMENT_LIMITS = {
  maxFiles: 8,
  maxFileBytes: 64 * 1024 * 1024,
  maxPromptBytes: 64 * 1024 * 1024,
  maxInlineFileBytes: 256 * 1024,
  maxInlineDecodedBytes: 1024 * 1024,
  maxInlineEncodedBytes: 1536 * 1024,
  maxStagedRecordsPerScope: 16,
  maxStagedBytesPerScope: 128 * 1024 * 1024,
  stagingTtlMs: 24 * 60 * 60 * 1000,
  cleanupBatchRecords: 64,
  maxRetainedClientFiles: 8,
  maxRetainedClientBytes: 64 * 1024 * 1024,
  /**
   * How long a delivered attachment stays in `<cwd>/.cosyncing/inbox`.
   *
   * Fourteen times `stagingTtlMs`, so an in-flight or just-referenced
   * attachment is never in scope, and short enough that a screenshot does not
   * sit in a git working tree for a quarter.
   */
  inboxRetentionMs: 14 * 24 * 60 * 60 * 1000,
  /** Per-inbox ceilings. Over either, the oldest files are collected first. */
  maxInboxBytes: 256 * 1024 * 1024,
  maxInboxFiles: 200,
} as const;

/**
 * A file attached to a prompt.
 *
 * Client prompt frames supply exactly one of `data` (base64 inline bytes) or
 * `stagedRef` (an opaque broker-issued reference). The broker resolves either
 * form to `brokerPath` before calling an adapter. Adapters must never accept a
 * client-supplied path.
 */
export interface FileInput {
  name: string;
  mimeType: string;
  /** Base64-encoded inline bytes. Client-to-broker only. */
  data?: string;
  /** Opaque chunked-upload completion reference. Client-to-broker only. */
  stagedRef?: string;
  /** Decoded byte size asserted by the client and verified by the broker. */
  size?: number;
  /** Broker-owned absolute path. Broker-to-adapter only; rejected on the wire. */
  brokerPath?: string;
}

export interface PromptInput {
  text: string;
  images?: ImageInput[];
  /** Files attached to THIS prompt — written to the workspace inbox and referenced inline so the
   *  agent receives them in the SAME turn as the user's text (multi-file + file+prompt). */
  files?: FileInput[];
  /** Optional per-prompt model override (provider + model id). */
  model?: ModelSelection;
  /** Optional per-prompt agent/mode override (e.g. 'build' | 'plan'). */
  agent?: string;
  /** Optional per-prompt permission/approval mode (capability-driven; Claude:
   *  default|acceptEdits|plan|bypassPermissions). Distinct from {@link agent}. Only values an adapter
   *  advertised via {@link SessionConnection.listModes} are valid. */
  permissionMode?: string;
  /** Opaque broker-relayed correlation token for an app-sent prompt. An adapter stamps it as
   *  `clientKey` on the user-message echo ONLY when the native layer correlates this exact send
   *  (an id round-trip like Codex `clientId` / OpenCode `messageID`, or an echo the adapter writes
   *  itself). Equal text is never identity: a path whose native tool writes the echo with no id
   *  handle (Claude JSONL, the Pi bridge relay) leaves it unstamped, and the client applies its
   *  narrow legacy reconcile instead. */
  clientMessageId?: string;
}

/** Exact model selection token. Aliases and resolved concrete ids remain distinct identities. */
export interface ModelSelection {
  providerID: string;
  modelID: string;
  reasoningEffort?: string;
  variant?: string;
  /** A speed the catalog entry lists in {@link ModelOption.serviceTiers}, or `default` for standard
   *  speed. Omitted keeps the session's speed. Sent only when the entry lists speeds, so a broker
   *  that predates the field never receives it. */
  serviceTier?: string;
}

/**
 * Adapter-owned semantic class for a tool call. Clients use this generic value for display policy
 * (icon, folding of finished calls) and never branch on an agent or native tool name.
 * `message` sends text to another session or agent. `script` runs code whose work is the calls it
 * makes: each of those is a call of its own between the script's call and its result, so a client may
 * leave the script's row out once one has a row. An adapter uses it only when every call in between
 * is the script's. A client that predates either treats it as `other`.
 */
export type ToolDisplayClass = 'execute' | 'edit' | 'lookup' | 'message' | 'script' | 'other';

/**
 * Normalized semantic family for one tool invocation.
 *
 * `toolClass` answers "how expanded should this row be"; a `ToolSemantic`
 * answers "what exact structured fields does this invocation carry". Presence of
 * an exact `kind` — never a native tool name — selects a dedicated client
 * presentation. Adapters own every provider-specific translation; a family with
 * no adapter mapping simply omits the semantic and renders through the bounded
 * structured fallback.
 *
 * `edit` deliberately has no member: file edits stay on the existing
 * `diff`/`fileChanges`/`diffRef` fields and their dedicated diff renderer.
 */
export type ToolSemanticKind = 'command' | 'file-read' | 'search' | 'web';

/** Authoritative lifecycle of a command execution. */
export type ToolCommandState =
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  /** The native source published no lifecycle; the UI says so instead of guessing. */
  | 'unknown';

/**
 * One separately identifiable output stream, retained tail-first.
 *
 * `text` is already bounded by the adapter (see the adapter-api retention
 * bounds); `truncated` proves leading bytes were dropped so the UI can never
 * present a clipped tail as complete output.
 */
export interface ToolOutputStream {
  text: string;
  /** Leading bytes were dropped to honor the retained-bytes bound. */
  truncated?: boolean;
  /** Total bytes the native source produced, when it reports one. */
  totalBytes?: number;
}

/** A command execution: the exact command line, where it ran, and how it ended. */
export interface ToolCommandSemantic {
  kind: 'command';
  /** Exact command line as the agent ran it. */
  command: string;
  /** Working directory when the native event records one. */
  cwd?: string;
  state: ToolCommandState;
  /** Present only when the native source distinguishes the streams. A source
   *  that only reports one merged blob leaves both absent and keeps it on the
   *  canonical `result`, which the UI labels honestly as combined output. */
  stdout?: ToolOutputStream;
  stderr?: ToolOutputStream;
}

/** Why a file preview is absent or partial. */
export type ToolReadUnavailableReason =
  | 'missing'
  | 'unreadable'
  | 'binary'
  | 'empty';

/** A file read: the path plus a bounded, line-numbered preview. */
export interface ToolFileReadSemantic {
  kind: 'file-read';
  path: string;
  /** 1-based line number of `preview`'s first line. Absent means unknown — the
   *  UI then renders no gutter numbers rather than counting from a guess. */
  startLine?: number;
  /** Bounded newline-separated preview body. */
  preview?: string;
  /** Total lines in the source file, when the native source reports it. */
  totalLines?: number;
  /** The preview omits part of the read range. */
  previewTruncated?: boolean;
  /** Honest unavailability; `preview` is then absent. */
  unavailable?: ToolReadUnavailableReason;
}

/** One match inside a search group. */
export interface ToolSearchMatch {
  /** 1-based line number when the native source reports one. */
  line?: number;
  text: string;
  /** The snippet was clipped to the per-snippet bound. */
  truncated?: boolean;
}

/** Matches grouped under one file. */
export interface ToolSearchGroup {
  path: string;
  /** Authoritative match count for this file, which may exceed `matches.length`. */
  matchCount?: number;
  matches?: ToolSearchMatch[];
  /** Matches were dropped from this group to honor the per-group bound. */
  truncated?: boolean;
}

/** A search / lookup over the workspace. */
export interface ToolSearchSemantic {
  kind: 'search';
  /** The literal pattern or glob the agent searched for. */
  query?: string;
  /** Directory, glob, or other scope the search ran against. */
  scope?: string;
  /** Authoritative total match count when the native source reports one. */
  matchCount?: number;
  /** Authoritative count of files with at least one match. */
  fileCount?: number;
  groups?: ToolSearchGroup[];
  /** Groups were dropped to honor the group bound. */
  truncated?: boolean;
}

/** One web result. `url` is presented as selectable text, never a live link. */
export interface ToolWebResult {
  url: string;
  title?: string;
  snippet?: string;
  /** Text on this result (title, url, or snippet) was clipped to honor a bound.
   *  Set whenever ANY of the three was shortened, so a clipped result can never
   *  be presented as the complete one the source published. */
  truncated?: boolean;
}

/** A web search or single-page fetch. */
export interface ToolWebSemantic {
  kind: 'web';
  query?: string;
  /** The fetched page for a single-URL lookup. */
  url?: string;
  results?: ToolWebResult[];
  /** Results were dropped to honor the result bound. */
  truncated?: boolean;
}

/**
 * Adapter-normalized structured detail for one tool invocation.
 *
 * Optional and additive: a broker that omits it stays fully renderable, and the
 * client degrades to presenting the canonical `toolClass` fields honestly.
 */
export type ToolSemantic =
  | ToolCommandSemantic
  | ToolFileReadSemantic
  | ToolSearchSemantic
  | ToolWebSemantic;

export type PlanAction = 'approve' | 'edit' | 'exit';

/** Adapter-authored semantics for one exact native plan. Presence, never titles or tool names,
 * identifies a task list as a plan. Actions are explicit because plan control differs by native
 * source and by plan state. */
export interface PlanSemantic {
  kind: 'plan';
  planKey: string;
  revision: string;
  state: 'proposed' | 'active' | 'completed' | 'exited';
  actions: Record<PlanAction, boolean>;
}

/** Why a structurally identified transcript interruption occurred. */
export type TranscriptInterruptionReason =
  | 'generic'
  | 'user'
  | 'automatic-approval-denied-repeatedly';

/** A structurally identified turn interruption. */
export interface TranscriptInterruptionSemantic {
  kind: 'interruption';
  reason: TranscriptInterruptionReason;
  /** Exact native turn when the adapter can attribute it. */
  turnId?: string;
}

/** Why native system activity opened a continuation turn without a user prompt. */
export type TranscriptContinuationReason = 'task-notification';

/** A structurally identified continuation boundary. */
export interface TranscriptContinuationSemantic {
  kind: 'continuation';
  reason: TranscriptContinuationReason;
  /** Exact native continuation turn when the adapter can attribute it. */
  turnId?: string;
}

/**
 * Optional semantics for a canonical `notice`.
 *
 * Generic notices omit this field. The discriminant, never adapter-authored
 * display text, identifies an interruption or a system-opened continuation.
 */
export type TranscriptNoticeSemantic =
  | TranscriptInterruptionSemantic
  | TranscriptContinuationSemantic;

/**
 * Optional semantics for a canonical `history-reset`.
 *
 * Reset remains a control signal regardless of this field. The semantic only
 * identifies user-facing copy; a reset is not implicitly a turn interruption.
 */
export interface HistoryResetSemantic {
  kind: 'compaction' | 'rollback';
}

export interface PlanActionInput {
  action: PlanAction;
  planKey?: string;
  revision?: string;
  title?: string;
  text?: string;
  items?: { id?: string; title: string; status?: string; detail?: string }[];
  /** Prompt-like overrides used by the broker fallback and by adapters whose native plan action supports them. */
  model?: PromptInput['model'];
  agent?: string;
  permissionMode?: string;
}

/** A selectable model for this session, with a human label. */
export interface ModelOption {
  providerID: string;
  /** Human-facing provider/profile name; providerID remains the exact wire identity. */
  providerLabel?: string;
  modelID: string;
  /**
   * The concrete model id this entry runs today, when `modelID` is an alias the agent resolves
   * (Claude's `opus`). A running session reports the concrete id, so a client uses this to mark the
   * session's model in the picker. Identity only: a selection still sends `modelID`. Optional and
   * additive.
   */
  resolvedModelID?: string;
  variant?: string;
  label: string;
  description?: string;
  reasoningEfforts?: { effort: string; label: string; description?: string }[];
  defaultReasoningEffort?: string;
  /** Faster speeds the agent's own catalog offers for this model, in its order. Standard speed is
   *  not listed: it is always available as `default`. Absent when the model offers none. */
  serviceTiers?: { id: string; label: string; description?: string }[];
  /** The speed the catalog gives this model when a session states none; absent means standard. */
  defaultServiceTier?: string;
  /**
   * The model's context window in tokens, exactly as the agent's own catalog or runtime states it
   * for this provider/model pair. Absent whenever the agent states none: it is never filled from a
   * model name, a family or a default, and the client keeps no model-to-window table of its own.
   *
   * It is the context meter's denominator for a session whose adapter reports how much context is
   * in use (`metadata-update` key `contextUsage` with `used`) but no `max` of its own. A `max` in
   * that reading always wins. Optional and additive: an older client ignores it and an older broker
   * omits it, and both keep the meter they had (shown only for a complete `{used, max}` pair).
   */
  contextWindow?: number;
}

/** Pre-session model catalog from the selected adapter. */
export interface ModelCatalogResponse {
  tool: string;
  models: ModelOption[];
  /** Broker observation time in epoch milliseconds. */
  refreshedAt: number;
}

/** POST `/api/sessions/:tool` body. Omitted model means use the tool default. */
export interface CreateSessionRequest {
  directory?: string;
  title?: string;
  model?: ModelSelection;
  /** Exact adapter-advertised approval mode used to seed the created Drive. */
  permissionMode?: string;
}

/** A selectable agent/mode (e.g. 'build', 'plan'). */
export interface AgentOption {
  name: string;
  description?: string;
}

/** A selectable permission/approval mode (e.g. ask-permission|approve-for-me|full-access),
 *  for the mode picker. `value` rides on {@link PromptInput.permissionMode}. */
export interface ModeOption {
  value: string;
  label: string;
  description?: string;
  /** Universal grouping for UI copy and setup docs; adapters still own the native `value`. */
  category?: 'ask-permission' | 'approve-for-me' | 'full-access' | 'custom';
}

/** Pre-session permission-mode catalog from the selected adapter. */
export interface ModeCatalogResponse {
  tool: string;
  modes: ModeOption[];
  refreshedAt: number;
}

/** How a file was changed by an edit/write tool. */
export type FileOperation = 'create' | 'edit' | 'delete' | 'rename';

/**
 * One file changed by an edit/write tool result. This is the optional,
 * backward-compatible multi-file shape: the legacy singular `path`/`diff` on
 * `tool-result` remain the fallback for single-file results and older clients.
 * Event-time data only — adapters never reconstruct a `diff` from later Git
 * state or the current file (both may have changed after the recorded event,
 * and a remote client may have no filesystem access).
 */
export interface FileChange {
  /** Acted-on path (the rename target when `operation` is `rename`). */
  path: string;
  /** Rename source; present only when `operation` is `rename`. */
  previousPath?: string;
  operation: FileOperation;
  /** Per-file unified diff. Absent when the aggregate body moved behind {@link DiffBodyRef}. */
  diff?: string;
  additions?: number;
  deletions?: number;
  /** The adapter/tool truncated this file's diff. */
  truncated?: boolean;
  /** Binary change with no textual diff to render. */
  binary?: boolean;
}

/**
 * Reference to an oversized aggregate diff body the broker moved behind an
 * authenticated, content-hashed fetch. When present on a `tool-result`, the
 * inline `diff` (and every `fileChanges[].diff`) is stripped; the client fetches
 * the body from `fetchUrl` on expansion and caches it by `contentHash`. The URL
 * is signed bearer material (mirrors `file-artifact` fetch), so the client
 * attaches no auth header.
 */
export interface DiffBodyRef {
  fetchUrl: string;
  /** sha256 hex of the diff body; the client's cache key. */
  contentHash: string;
  byteSize: number;
  /** Line count of the stashed body, for the collapsed/loading affordance. */
  lineCount?: number;
  /**
   * The broker clipped the body at a line boundary because the aggregate diff
   * exceeded the end-to-end fetch bound (a phone can never download an unbounded
   * diff). The client shows an honest "diff truncated" note.
   */
  truncated?: boolean;
}

/** The native message beside which a delivered file belongs. */
export type ArtifactTranscriptAnchor =
  | { type: 'tool-call' | 'tool-result' | 'model-output' | 'thinking' | 'user-message'; key: string }
  /** Older cached writes have no call identity. Recover only within a fully
   * loaded turn whose timestamp bounds contain the original cache write. */
  | { type: 'workspace-write'; path: string; createdAt: number }
  /** The original position cannot be recovered. Keep the file in Files,
   * rather than presenting a replay as a new delivery in the transcript. */
  | { type: 'unavailable' };

/**
 * The canonical normalized message. Adapters translate each tool's native event
 * stream into this union; the broker forwards it; the UI renders it.
 */
export type AgentMessage =
  | {
      type: 'model-output';
      text?: string;
      delta?: string;
      final?: boolean;
      key?: string;
      /** Broker shortened this body to fit a bounded history replay (H1c).
       *  Additive and optional: an older client that ignores it renders the
       *  shortened text with no indicator, which is degraded but correct. The
       *  client that understands it renders its OWN localized note — the broker
       *  never puts prose inside message content. */
      bodyTruncated?: boolean;
    }
  | {
      type: 'thinking';
      text?: string;
      delta?: string;
      key?: string;
      /** Broker shortened this body to fit a bounded history replay (H1c).
       *  Additive and optional: an older client that ignores it renders the
       *  shortened text with no indicator, which is degraded but correct. The
       *  client that understands it renders its OWN localized note — the broker
       *  never puts prose inside message content. */
      bodyTruncated?: boolean;
    }
  | { type: 'status'; status: AgentStatus; detail?: string }
  | {
      type: 'tool-call';
      callId: string;
      toolName: string;
      /** Native mutable part with a reserved result row. Cursor identity is the slot identity;
       * changes to its payload arrive as keyed updates without inserting history rows. */
      historySlot?: boolean;
      title?: string;
      args?: unknown;
      /** Adapter-derived display policy; absent keeps the conservative collapsed/ungrouped fallback. */
      toolClass?: ToolDisplayClass;
      /** Adapter-normalized structured detail. Absent = present through the bounded fallback. */
      semantic?: ToolSemantic;
    }
  | {
      type: 'tool-result';
      callId: string;
      toolName: string;
      /** Paired with a historySlot call; present from the moment the native part exists. */
      historySlot?: boolean;
      /** A reserved result position, not a completed result. Revision-28 clients retain it for
       * paging but do not render it. Older clients receive only actual results. */
      pending?: boolean;
      /** Backward-page cursor immediately after a reserved result. A revision-28 client can
       * reload this single row after reconnect to learn a completion it missed while offline. */
      reloadCursor?: string;
      /** Same adapter-derived semantic class as the matching tool-call. */
      toolClass?: ToolDisplayClass;
      /** Same normalized family as the matching tool-call, now carrying result
       *  fields (exit state, separated streams, previews, matches, results). */
      semantic?: ToolSemantic;
      isError?: boolean;
      result?: unknown;
      /** Friendly one-line summary the UI shows collapsed, e.g. "Edited foo.ts" (adapter-derived). */
      title?: string;
      /** File path the tool acted on (edit/write/read). */
      path?: string;
      /** Unified-diff patch string for file edits — the UI renders +/- lines.
       *  For a multi-file result this is the aggregate of {@link fileChanges}.
       *  Absent when the body moved behind {@link diffRef}. */
      diff?: string;
      /** Optional multi-file change set (create/edit/delete/rename). Backward-compatible:
       *  when present the UI renders per-file diffs; `path`/`diff` remain the single-file fallback. */
      fileChanges?: FileChange[];
      /** Present when the broker moved an oversized aggregate diff behind a signed fetch; `diff` is then absent. */
      diffRef?: DiffBodyRef;
      /** Change magnitude for the summary chip. */
      additions?: number;
      deletions?: number;
      /** Process exit code (bash/shell): 0 = ok, non-zero shows a red chip. */
      exitCode?: number;
      /** The tool/agent truncated the output. */
      truncated?: boolean;
      /** Authoritative native execution duration. Omit when the tool does not record one. */
      durationMs?: number;
    }
  | { type: 'fs-edit'; path: string; description?: string; diff?: string }
  | {
      type: 'file-artifact';
      /** Durable retirement of this exact version; no fetch/open action remains. */
      removedAt?: number;
      path: string;
      name: string;
      mimeType: string;
      size?: number;
      /** broker-served URL the client can open (e.g. /artifacts/<id>) */
      url?: string;
      /** Stable broker/app upsert key for this exact artifact version. Never derive identity from
       *  path alone because a report can be regenerated at the same path. */
      artifactKey?: string;
      /** Content hash when the broker/adapter has bytes available; used for cache identity. */
      contentHash?: string;
      /** Future lazy-artifact endpoint. Optional until artifact references are negotiated. */
      fetchUrl?: string;
      /** The agent SENT this file to the user: the broker channel `send_file`, or a Claude
       *  `SendUserFile` attachment. Absent on a file the broker surfaced from a workspace write,
       *  and absent on a user attachment. The flag used to be stamped on every broker-synthesised
       *  artifact, which made it unreadable — a `.md` the agent merely wrote looked identical to
       *  one it handed over. */
      proactive?: boolean;
      /** Original transcript position of a broker-delivered file. Replay
       * transport order is not conversation order. A missing source row is
       * outside the loaded history; keep the card out of Chat until it loads. */
      transcriptAnchor?: ArtifactTranscriptAnchor;
      /** The `key` of the user-message this artifact was SENT WITH. Present only on a user
       *  attachment (an image or file the user put on a prompt), never on something the agent
       *  produced. Clients render such an artifact inside the right-aligned user surface, grouped
       *  under the user-message whose `key` matches; when that row is not (yet) in view the
       *  artifact still renders user-side rather than as an agent deliverable. Identity stays
       *  {@link artifactKey}/`path` — this is an ownership link, not a dedupe key. A prompt that was
       *  only an attachment still gets a user-message row (empty `text`) so the link has a target. */
      userMessageKey?: string;
      /** Delivery class. Absent/`interactive` = existing inline sandboxed-HTML path. `export-attachment`
       *  = an R2 transcript export: download-only, never inline-rendered, short retention. */
      deliveryClass?: 'interactive' | 'export-attachment';
      /** Export format label for the card (e.g. `json`, `html`). */
      format?: string;
      /** Human-readable redaction summary for the export-attachment card (no secret content). */
      redactionSummary?: string;
      /** Absolute expiry (ms epoch) after which the export-attachment is deleted and unfetchable. */
      expiresAt?: number;
      /** Broker-owned interaction policy. Absent means an older broker and MUST be treated as
       * display-only. The signed reference is deliberately kept in the parent client and is never
       * injected into artifact JavaScript. */
      interactionPolicy?: {
        mode: 'display-only' | 'structured';
        bridgeVersion: 1;
        schemaVersion: 1;
        allowedActions: Array<'form-submit' | 'action'>;
        interactionRef?: string;
        expiresAt?: number;
      };
    }
  | {
      type: 'permission-request';
      requestId: string;
      title: string;
      toolName?: string;
      detail?: string;
      /** choice labels; defaults to approve/reject in the UI when absent */
      options?: string[];
      /** Observe-mode block surfacing: a non-actionable notice (no approve/deny buttons) — the
       *  session is blocked in its own terminal and can't be answered from here (e.g. a Claude
       *  observe row whose `claude agents --json` says it's waiting on a permission prompt). */
      readOnly?: boolean;
      /**
       * Whether the agent is BLOCKED waiting on this card. Same knob as `question-request`
       * (revision 24), and the same reason for it: a card the broker raised to explain a decision
       * it did NOT make — "this fell through to your terminal, here is why" — is worth showing and
       * worth replaying to a late socket, but the agent is not waiting on the person reading it.
       * Without `false` here, that read-only card pinned the row at `needs-input` for the rest of
       * the session, was replayed to every new socket, and turned every later prompt into a steer.
       * Omitted or true reproduces today's behaviour: a pending permission forces `needs-input`.
       */
      blocking?: boolean;
      /** The permission mode the session was in when this card was raised, read from the source
       *  that owns it rather than guessed from the tool. Additive: an older client renders the
       *  card with no mode line, which is what it renders today. */
      permissionMode?: PermissionModeName;
      /** Why this was NOT answered here, on the read-only card the broker raises when it lets a
       *  prompt fall back to the terminal. Paired with {@link readOnly}. */
      releaseReason?: PermissionReleaseReason;
      /**
       * What is actually being approved, as a short bounded preview: the command, the path, the
       * URL. The broker takes it from the tool call the prompt is about and caps it at 240
       * characters, so a card can be decided by reading it.
       *
       * This is the field the approval card was missing. Without it the card named the tool and
       * nothing else, so "Allow" on `Bash` meant agreeing to a command the user could not see --
       * and the only prose beside it was the broker's own English sentence, which is not a thing
       * a German or Chinese build can print. Additive: an older client ignores it and draws the
       * card it draws today.
       *
       * A Claude mod card also puts the whole call in `detail`, every argument as `key: value`
       * on its own line and bounded to 8,000 characters, which every client keeps behind its
       * details toggle: the preview recognises a call, the detail is enough to decide it, and a
       * client that predates this field still shows what it approves. A client that draws this
       * field leaves a `detail` out only when it says nothing the preview does not.
       */
      inputPreview?: string;
    }
  | {
      type: 'permission-resolved';
      requestId: string;
      /** 'external' = native state says this request is no longer open, without reporting a
       *  decision or decider. Also used for synthetic waiting cards; it does not prove that
       *  another client answered. */
      decision: PermissionDecision | 'external';
      /** Who settled it, when the broker can say. Additive; an older client ignores it and the
       *  card still closes. */
      decidedBy?: PermissionDecidedBy;
      /** Why the broker let the call go without answering it, where that is the resolution.
       *  Additive, and the reason text stays the client's to write. */
      releaseReason?: PermissionReleaseReason;
    }
  | {
      /** Agent asked the user a structured question (distinct from a permission). Answer via
       *  {@link SessionConnection.answerQuestion} — NOT by sending a new prompt. */
      type: 'question-request';
      requestId: string;
      /** Read-only observe surfacing: show the question, but do not render answer controls. */
      readOnly?: boolean;
      /**
       * Whether the agent is BLOCKED waiting for this answer. Omitted or true reproduces the
       * pre-revision-24 behavior: a pending question forces the session status to `needs-input`.
       * `false` marks an asynchronous question (for example a Codex `delivery: "async"` agent
       * message): the agent keeps working, so the card must stay visible and answerable WITHOUT
       * overriding the native working/idle status. A `false` entry never masks a blocking one —
       * any pending blocking question or permission still wins the status.
       */
      blocking?: boolean;
      /**
       * The question is open in the agent's own terminal and can only be answered there: the app
       * cannot send the answer it needs (a number, say, or a multi-select whose labels would not
       * survive being joined). Comes with `readOnly: true`; the card says where to answer it.
       * Additive: an older client draws the read-only card it draws today.
       */
      answerInTerminal?: boolean;
      questions: {
        question: string;
        header?: string;
        options: { label: string; description?: string }[];
        /** true = multiple labels may be selected for this question */
        multiple?: boolean;
        /**
         * false = only the listed labels are accepted, so no free-text answer is offered. Absent
         * means free text is accepted. Additive: an older client offers the field, and a typed
         * answer to such a question is refused with a notice before anything is sent.
         */
        freeText?: boolean;
        /**
         * How the question is answered when it is not by picking a label: `text` is typed free
         * text, `number` is one number from `min` to `max`, written plainly ("12", "-0.5"). Absent
         * means a choice. Additive: an older client draws a text field for either, and an answer
         * outside the range is refused with a notice before anything is sent.
         */
        kind?: 'text' | 'number';
        /** `number` only: the lowest and the highest value taken, both inclusive. */
        min?: number;
        max?: number;
        /** `number` only: the increment the agent's own control moves in. */
        step?: number;
        /** `number` only: a short unit to show beside the value, as the agent wrote it ("slides"). */
        unit?: string;
      }[];
    }
  | {
      type: 'question-resolved';
      requestId: string;
      /**
       * The answer the question closed with, when the adapter knows it: one row per question, in
       * the card's order, in the shape the app's `answer` frame sends. A value is an option's label,
       * or text the person typed; a value that matches none of the question's labels is typed text.
       * An empty row is a question that got no answer. Absent when the question was dismissed or
       * its answer is not known.
       */
      answers?: string[][];
      /** Who settled it, when the broker can say, in `permission-resolved`'s words: `app` for an
       *  answer sent from the app, which is how the seat that sent it can still say so after it
       *  reloads. Additive; an older client ignores it and the card still closes. */
      decidedBy?: PermissionDecidedBy;
      /** Why it ended without an answer from the app, where that is the resolution: `band` for the
       *  terminal's own cancel, `expired` when cosyncing stopped waiting. Additive, and the
       *  sentence stays the client's to write. */
      releaseReason?: PermissionReleaseReason;
    }
  | { type: 'terminal-output'; data: string }
  | {
      type: 'notice';
      message: string;
      /** Present only for a proven interruption/continuation boundary; generic notices omit it. */
      semantic?: TranscriptNoticeSemantic;
    }
  | { type: 'metadata-update'; key: string; value: unknown }
  | {
      /**
       * Token usage for one reading.
       *
       * WARNING: `cacheRead`/`cacheWrite` do NOT have uniform semantics across adapters, and the
       * field names give no hint of it. Do not sum these buckets blindly.
       *
       * - Claude: cache buckets are DISJOINT from `input`. Tokens resident in the context window
       *   are `input + cacheRead + cacheWrite`.
       * - Codex: the native `cached_input_tokens` is a SUBSET of `input_tokens`. Resident tokens
       *   are `input + output`; adding the cache buckets double-counts. Verified against 42255 of
       *   42255 real `token_count` events, with zero counterexamples.
       * - OpenCode: `input` excludes both cache buckets and `output` excludes reasoning (which this
       *   frame does not carry); all are disjoint. The adapter's `contextUsage {used}` is input +
       *   output + reasoning + cache read + cache write of the latest step (captured on 1.19.6).
       *
       * A consumer needing resident context must therefore branch on the adapter, or read a
       * derived value the adapter computed itself. Prefer the latter: adapters emit context usage
       * as `metadata-update` with key `contextUsage` and value `{used, max}`, already reconciled.
       * An adapter whose native session stream reports resident tokens but no window sends
       * `{used}` alone; the client then takes the denominator from the current model's
       * {@link ModelOption.contextWindow}, and shows no meter when that is absent too.
       *
       * Separately, these are per-reading figures. An adapter whose native tool reports cumulative
       * session totals must not forward them here — cumulative totals measured against a context
       * window produced a reading of 160406% before this was caught.
       */
      type: 'token-count';
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: number;
    }
  | {
      /**
       * Completed or in-progress turn timing. Adapters only fill fields their native tool reports
       * authoritatively; missing timing fields stay absent instead of becoming fake zeroes.
       * Governing contract: docs/architecture/client-ui.md
       */
      type: 'run-summary';
      key: string;
      turnId: string;
      userMessageKey?: string;
      assistantMessageKey?: string;
      status: 'running' | 'done' | 'error' | 'cancelled';
      /**
       * Who opened the run. `user` (the default when absent) is a turn someone prompted;
       * `background` is one the tool opened itself, such as Claude continuing after a background
       * task reported. Only `user` runs raise "turn finished" or "turn failed". Revision 27.
       */
      origin?: 'user' | 'background';
      /**
       * Set on a `done` terminal that ends one step of a turn which goes on: a tool-calling step
       * after which the agent keeps working in a new run. The broker closes the run without raising
       * "turn finished"; the turn's last step raises it. Revision 27.
       */
      turnContinues?: true;
      startedAt?: number;
      completedAt?: number;
      agentRuntimeMs?: number;
      executionRuntimeMs?: number;
      totalRuntimeMs?: number;
      tokens?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        cost?: number;
      };
      children?: {
        id: string;
        title?: string;
        kind?: 'subagent' | 'workflow' | 'job';
        model?: string;
        status?: 'running' | 'done' | 'error' | 'cancelled';
        startedAt?: number;
        completedAt?: number;
        runtimeMs?: number;
        tokens?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          cost?: number;
        };
      }[];
      source?: string;
    }
  | {
      type: 'user-message';
      text: string;
      imageCount?: number;
      key?: string;
      /** Broker shortened this body to fit a bounded history replay (H1c).
       *  Additive and optional: an older client that ignores it renders the
       *  shortened text with no indicator, which is degraded but correct. The
       *  client that understands it renders its OWN localized note — the broker
       *  never puts prose inside message content. */
      bodyTruncated?: boolean;
      /** Echo correlation for a broker-controlled app send: the {@link PromptInput.clientMessageId}
       *  of the exact send this echo delivers. NOT identity for dedupe/merge (that stays {@link key});
       *  clients use it to converge their optimistic bubble and keep one stable display identity
       *  across the optimistic → queued → delivered transitions. Absent on terminal-typed messages
       *  and on echoes an adapter cannot attribute exactly. */
      clientKey?: string;
      /** Typed while a turn was running and still waiting to be delivered (render dimmed with a
       *  "queued" badge). A later user-message with the SAME key and no queued flag means the agent
       *  actually received it — clients clear the queued styling in place. */
      queued?: boolean;
      /** Native identity of a message delivered inside a running turn. Its key may also
       * identify a provisional queue row. Replace that row at the delivery position
       * and keep the original turn open. */
      steeringId?: string;
      /** Stable id for the native/user turn this message starts or belongs to. */
      turnId?: string;
      /** Authoritative user send time, ms since Unix epoch. Prefer the native transcript timestamp. */
      sentAt?: number;
      /** Back-compat alias only if a native source calls it createdAt. Prefer sentAt in new code. */
      createdAt?: number;
    }
  /**
   * A named thing that happened. `name` is adapter-chosen and is NOT a display
   * string — see {@link CONTEXT_INJECTION_EVENT} for the one name the client
   * gives a presentation of its own.
   */
  | { type: 'event'; name: string; payload?: unknown }
  | {
      /**
       * Current high-level goal/task state from tools that expose one (for example Codex "Pursuing
       * goal"). The UI renders active goals as a persistent session bar and removes the bar on a
       * terminal status so completed goals do not pile up.
       */
      type: 'goal-state';
      /** Stable upsert key for multi-goal tools; defaults to the session's current goal. */
      key?: string;
      /** User-facing goal title. */
      title?: string;
      /** Active keeps the persistent bar visible; other states remove it; cleared is usually silent. */
      status: 'active' | 'done' | 'blocked' | 'error' | 'paused' | 'cleared';
      /** Epoch milliseconds if native data has it; otherwise adapters may send elapsedMs. */
      startedAt?: number;
      /** Wall-clock so far (ms); the UI formats it "2m 22s". */
      elapsedMs?: number;
      /** Optional short detail, phase, or blocker text. */
      detail?: string;
    }
  | {
      /**
       * A native todo/task ledger, surfaced as one upserted session-state panel rather than a stack
       * of raw TodoWrite/todowrite tool cards. Adapters own native parsing and correlation; the UI
       * renders the structured list generically.
       */
      type: 'task-list-state';
      /** Stable upsert key, usually one per session or parent turn. */
      key: string;
      /** Display label; the UI defaults to "Tasks". */
      title?: string;
      /** running/done keep the panel visible; cleared removes it. */
      status: 'running' | 'done' | 'cleared';
      /** Broad native source category for diagnostics; never for renderer branching. */
      source?: 'native' | 'tool-call' | 'transcript';
      /** Native tool/source label, e.g. "TodoWrite" or "todowrite". */
      sourceTool?: string;
      /** Explicit plan meaning and exact action availability. Generic task ledgers omit this. */
      semantic?: PlanSemantic;
      /** Epoch milliseconds if native data has it. */
      updatedAt?: number;
      items: {
        id?: string;
        title: string;
        status: 'open' | 'in-progress' | 'done' | 'cancelled';
        detail?: string;
        priority?: 'low' | 'normal' | 'high';
      }[];
    }
  | {
      /**
       * A subagent (Task), a workflow run, or a long-running background command, surfaced as live
       * progress the UI upserts by {@link key} (NOT a durable chat bubble). The adapter does ALL
       * tool-specific correlation (e.g. Claude: Task `tool_use_id` ↔ `subagents/agent-*.meta.json`;
       * `workflows/wf_*.json` + `journal.jsonl`; a background command's ack + task notification);
       * the UI renders these structured fields tool-agnostically and never branches on a tool name.
       *
       * Lifetime: a running frame is visible, and a terminal (done/error) frame PERSISTS until the
       * reader dismisses it — the result is what the card exists to deliver, so it is not retired
       * automatically. A canonical idle status additionally retires anything still `running`, which
       * bounds a card whose terminal frame was never observed. `command` is exempt from that sweep
       * alone: it outlives the turn that launched it, which is the whole reason it is surfaced, so
       * the session going idle says nothing about whether it is still running.
       */
      type: 'agent-activity';
      /** Upsert handle, stable across re-emits so progress replaces in place. Convention:
       *  'agent:'+toolUseId (subagent), 'wf:'+runId (workflow), 'cmd:'+toolUseId (background
       *  command). Distinct from a tool card's 'tool-'+callId so a card and its originating tool
       *  row never collide. */
      key: string;
      /** `command` is a shell command the agent launched in the background, including
       *  Claude background tasks and Codex managed terminals. Slash commands use their own surface. */
      kind: 'subagent' | 'workflow' | 'command';
      /** Primary label: subagent description||agentType, or workflowName. */
      title: string;
      /** Muted secondary label (e.g. the subagent's agentType, or the workflow's current phase). */
      subtitle?: string;
      /** `retired` is not a lifecycle outcome — it is a REMOVAL: the adapter can no longer vouch
       *  for this card and the client drops it. Every other frame is an upsert, so omitting a card
       *  from a later snapshot does not take it off screen; a background command that goes silent
       *  past its evidence horizon needs this to say so, rather than sitting at `running` forever
       *  on an attached client. A client that predates the value maps it to `unknown`, which also
       *  removes the row, so it is safe in both directions. */
      status: 'running' | 'done' | 'error' | 'retired';
      /** Wall-clock so far (ms); the UI formats it "2m 22s". */
      elapsedMs?: number;
      /** Epoch ms the work started — lets the UI keep ticking a running card's elapsed between
       *  frames (a quiet agent inside a long tool call emits nothing for minutes). Sent with the
       *  outcome as well: with `elapsedMs` it says when the work ended. */
      startedAtMs?: number;
      /** Token totals for the card chip (reuses {@link token-count}'s field names for formatter reuse). */
      tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
      /** Roster progress for the "2/8 agents done" chip (workflow agentCount; 1/1 for a lone subagent). */
      agentsDone?: number;
      agentsTotal?: number;
      /** Tool-call count chip (workflow totalToolCalls). */
      toolCalls?: number;
      /** Bounded tail of a `command`'s live output, newest-last. Carries `truncated` when leading
       *  bytes were dropped. Re-sent only when these visible bytes change, because the broker fans
       *  each frame out to every client rather than collapsing it by {@link key}. */
      output?: ToolOutputStream;
      /** A `command`'s exit code, present ONLY when the tool actually reported one. Absent means
       *  absent — never a synthesized 0, and never inferred from a terminal status. */
      exitCode?: number;
      /** Optional rows shown when the card is expanded — per-agent (workflow) or phases. */
      children?: {
        key: string;
        title: string;
        status: 'pending' | 'running' | 'done' | 'error';
        phase?: string;
        elapsedMs?: number;
        tokens?: { input?: number; output?: number };
      }[];
    }
  /**
   * Control signal: the transcript changed out-of-band (e.g. an undo/redo revert) and clients
   * should reload it wholesale. The broker re-fetches {@link SessionConnection.getHistory} and
   * re-pushes a fresh history snapshot rather than forwarding this as a chat message. An optional
   * `notice` is shown to all clients as a system line.
   */
  | { type: 'history-reset'; notice?: string; semantic?: HistoryResetSemantic }
  | { type: 'error'; message: string };

/**
 * Agent-visible material the user never typed: a system reminder, a runtime
 * snapshot, a skill catalogue, a host's context injection.
 *
 * PROVIDER-NEUTRAL BY CONSTRUCTION. Every tool grows some version of this, and
 * each arrived shaped like its own host — DeepSeek Harness as a notice reading
 * "Context added by @deepseek-ai/dsh-system-prompt: …", Kimi as a bare
 * `system`-role row whose text was a raw `<system-reminder>` block. Rendered
 * literally, both spill wire syntax and internal plugin ids into the
 * transcript, and neither can be collapsed because a notice is not collapsible.
 *
 * Adapters map that material to `{ type: 'event', name: CONTEXT_INJECTION_EVENT,
 * payload: { source, body } }` so the client can give it ONE presentation — a
 * compact, collapsible block labelled for a human — without the generic event
 * widget growing a branch per provider. `source` names the origin for the quiet
 * secondary label; `body` is the material itself, kept intact for the expanded
 * view.
 *
 * A plain string constant rather than a new canonical message type: event names
 * are already free-form, so this changes no registry, no wire shape and no
 * contract revision, and an older client simply renders it as the ordinary
 * event it is.
 */
export const CONTEXT_INJECTION_EVENT = 'context.injection';

/** Payload carried by a {@link CONTEXT_INJECTION_EVENT} event. */
export interface ContextInjectionPayload {
  /** Where the material came from, named for the reader (shown once expanded). */
  source: string;
  /** The material itself, wrapper syntax already unwrapped by the adapter. */
  body: string;
  /**
   * Set when `body` is only a PREFIX of the material, clipped at
   * {@link CONTEXT_INJECTION_BODY_MAX_UNITS}. Absent means the body is whole.
   *
   * Silent truncation is the failure this flag exists to prevent: a reader who
   * opens a context block is asking to see what the agent was handed, and a
   * body that simply stops looks identical to one that ended. The client says
   * so in words instead.
   */
  truncated?: boolean;
}

/**
 * Ceiling on a context body, in UTF-16 CODE UNITS — the unit JavaScript string
 * indices are actually in, which is not the same as characters.
 *
 * Named for the real unit rather than for "characters", because the difference
 * is observable: an emoji is two units, so a body of 8000 emoji is 4000 of
 * them, and a bound documented in characters would be quietly wrong by up to a
 * factor of two for non-Latin text. Code units are also the unit that matches
 * what this bound is FOR — keeping a pathological injection from inflating
 * every turn's payload — since they track serialized size directly.
 *
 * Far larger than a notice bound, because the two are different objects: a
 * notice is a one-line banner that has to stay readable inline, while a context
 * body is collapsed by default and read only on demand. Sized to keep real
 * injected material — reminders, project instructions, a file the agent was
 * handed — intact, and to bound only the pathological case.
 */
export const CONTEXT_INJECTION_BODY_MAX_UNITS = 8_000;

/**
 * A transcript record the adapter did not recognize.
 *
 * Adapters map what they know and skip what they do not, which is the right failure mode and a
 * quiet one: when a tool changes the shape of its own history, the app does not error, it just
 * shows less. Adapters that can tell the difference emit this name so the difference becomes
 * something the user can be told about rather than something only a re-audit would find.
 *
 * Provider-neutral, because every transcript-shaped tool grows new record types, and one name
 * keeps the client from learning a branch per host.
 */
export const UNKNOWN_TRANSCRIPT_TYPE_EVENT = 'transcript.unknown-type';

/** Payload carried by an {@link UNKNOWN_TRANSCRIPT_TYPE_EVENT} event. */
export interface UnknownTranscriptTypePayload {
  /** The unrecognized record type, verbatim. */
  lineType: string;
}

/**
 * A message the user sent from the app INTO a turn that was already running.
 *
 * The tool's own transcript is where this lands, and it lands marked: the row is
 * `isMeta` (the human did not type it at that keyboard) and carries the inserting
 * plugin's provenance. Adapters that can tell those two facts apart map the row to
 * this one name so the transcript can show it as what it was — steering, not a
 * prompt the agent never received — without the client learning a shape per host.
 *
 * The same shape as {@link CONTEXT_INJECTION_EVENT} for the same reason: event
 * names are free-form on the wire, so this registers nothing, moves no surface
 * hash, and leaves an older client rendering an ordinary event instead of lying
 * about a message the human wrote.
 */
export const STEERING_MESSAGE_EVENT = 'steering.message';

/** A provenance-stamped delivery from another session or subagent. */
export const PEER_MESSAGE_EVENT = 'peer.message';
export const PEER_MESSAGE_BODY_MAX_UNITS = 64_000;

/** Payload carried by a {@link PEER_MESSAGE_EVENT} event. */
export interface PeerMessagePayload {
  senderKind: 'session' | 'agent';
  /** Readable sender name, never a socket path. */
  from?: string;
  /** Unwrapped material, with recognized harness framing removed. An empty
   * hand-back remains a report delivery and retains its turn boundary. */
  body: string;
  truncated?: boolean;
  handback?: boolean;
  /** Native delivery uuid for replay deduplication. */
  key?: string;
  /** Present only when this delivery opened a turn. */
  turnId?: string;
}

/** Payload carried by a {@link STEERING_MESSAGE_EVENT} event. */
export interface SteeringMessagePayload {
  /** App send bound to this exact row by the terminal's append receipt. */
  clientKey?: string;
  /** What the user sent. */
  text: string;
  /** Who inserted it, named for the reader. */
  source: string;
  /** The native row's key, when the host has one, so the row dedupes across replays. */
  key?: string;
}

/**
 * Apply {@link CONTEXT_INJECTION_BODY_MAX_UNITS}, reporting whether it bit.
 *
 * Shared so both adapters bound identically. No ellipsis is appended: the body
 * stays literal material, and the `truncated` flag is what the client renders a
 * localized note from. An adapter-invented "…" would be indistinguishable from
 * one the provider actually sent.
 *
 * The result is always well-formed UTF-16 — see the surrogate backoff below —
 * so a bound measured in code units never produces a broken character.
 */
export function boundContextBody(text: string, max = CONTEXT_INJECTION_BODY_MAX_UNITS): { body: string; truncated?: boolean } {
  if (text.length <= max) return { body: text };
  let end = max;
  // Never cut BETWEEN the halves of a surrogate pair. JavaScript string indices
  // are UTF-16 code units, so an emoji occupies two of them, and a slice that
  // lands in the middle keeps a lone high surrogate — not a character at all,
  // but a broken code unit that renders as a replacement glyph and is ill-formed
  // anywhere the payload is re-encoded. Backing off one unit costs at most one
  // character and always ends on a whole one.
  const lastUnit = text.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
  return { body: text.slice(0, end), truncated: true };
}

/**
 * Recognize a whole message that is nothing but ONE wrapped context block.
 *
 * Shared so every adapter agrees on what counts, and deliberately strict: the
 * text must open with a tag and close with its match, with nothing outside.
 * A message that merely CONTAINS a reminder somewhere in the middle is a real
 * message with an aside in it — folding that away would hide content the user
 * was meant to read, which is a far worse failure than leaving one block
 * uncollapsed.
 *
 * The tag name becomes the block's source label, so the reader sees
 * "system-reminder" rather than a line of angle brackets.
 */
export function unwrapContextBlock(
  text: string,
): { source: string; body: string } | undefined {
  const trimmed = text.trim();
  const match = /^<([a-z][a-z0-9-]*)>\s*([\s\S]*?)\s*<\/\1>$/i.exec(trimmed);
  if (!match) return undefined;
  const [, tag, body] = match;
  if (!tag || !body) return undefined;
  return { source: tag, body };
}

/**
 * The exhaustive list of canonical message `type` values — the single source of truth the
 * conformance harness diffs against the app's render() cases (a canonical type with no render case
 * is exactly how `token-count` was silently dropped). The two asserts below make this list
 * impossible to drift from the {@link AgentMessage} union: add a variant without listing it here
 * (or list one that isn't a real variant) and `bun run typecheck` fails with a pointed message.
 */
export const CANONICAL_MESSAGE_TYPES = [
  'model-output',
  'thinking',
  'status',
  'tool-call',
  'tool-result',
  'fs-edit',
  'file-artifact',
  'permission-request',
  'permission-resolved',
  'question-request',
  'question-resolved',
  'terminal-output',
  'notice',
  'metadata-update',
  'token-count',
  'run-summary',
  'user-message',
  'event',
  'goal-state',
  'task-list-state',
  'agent-activity',
  'history-reset',
  'error',
] as const;

/**
 * Machine-readable broker route surface, normalized for machine sync.
 *
 * Dynamic path segments are represented with `{id}` placeholders so contract diffing can stay
 * route-focused instead of path-value-focused. The placeholder format intentionally loses exact
 * segment semantics (for example whether an id is `tool` vs `sessionId`) but keeps the shape stable
 * and parseable for clients.
 */
export const BROKER_ROUTES = [
  '/api/connection/identity-proof',
  '/api/connection/check',
  '/api/connection/check/ws',
  '/api/connection/configuration',
  '/api/storage',
  '/api/storage/scans',
  '/api/storage/scans/{id}',
  '/api/storage/items',
  '/api/storage/cleanup-plans',
  '/api/storage/cleanup-jobs',
  '/api/storage/cleanup-jobs/{id}',
  '/api/storage/cleanup-jobs/{id}/cancel',
  '/api/agents',
  '/api/agents/{id}/models',
  '/api/agents/{id}/modes',
  '/api/agents/codex/sync',
  '/api/agent-runtime-updates',
  '/api/agent-runtime-update-policy',
  '/api/agent-runtime-updates/{id}/restart',
  '/api/attention-events',
  '/api/attention-events/dismiss-batch',
  '/api/attention-events/{id}/ack',
  '/api/attention-events/{id}/dismiss',
  '/api/broker/health',
  '/api/broker/features/workspace-browsing',
  '/api/broker/restart',
  '/api/broker/restart-all',
  '/api/broker/update',
  '/api/broker/update-grants',
  '/api/broker/update-grants/request',
  '/api/broker/update-grants/{id}',
  '/api/broker/updates',
  '/api/broker/updates/check',
  '/api/broker/updates/history',
  '/api/broker/updates/jobs',
  '/api/broker/updates/jobs/{id}',
  '/api/broker/updates/jobs/{id}/apply',
  '/api/broker/updates/jobs/{id}/cancel',
  '/api/broker/updates/plans',
  '/api/folders',
  '/api/health',
  '/api/machines',
  '/api/machines/resolve',
  '/api/pins',
  '/api/projects/rename',
  '/api/push/wake',
  '/api/push/wake-tokens',
  '/api/push/wake-tokens/{id}',
  '/api/push/web-push-key',
  '/api/schedules',
  '/api/schedules/{id}',
  '/api/schedules/{id}/actions',
  '/api/claude/hooks',
  '/api/session-roster-deltas',
  '/api/sessions',
  '/api/sessions/{id}', // POST /api/sessions/:tool
  '/api/sessions/{id}/{id}/artifact/{id}',
  '/api/sessions/{id}/{id}/artifact/{id}/ticket',
  '/api/sessions/{id}/{id}/fs',
  '/api/sessions/{id}/{id}/fs/read',
  '/api/sessions/{id}/{id}/fs/search',
  '/api/sessions/{id}/{id}/fs/download',
  '/api/sessions/{id}/{id}/uploads',
  '/api/sessions/{id}/{id}/uploads/{id}',
  '/api/sessions/{id}/{id}/uploads/{id}/complete',
  '/api/sessions/{id}/{id}/cache',
  '/api/sessions/{id}/{id}/clone',
  '/api/sessions/{id}/{id}/export',
  '/api/sessions/{id}/{id}/export/preflight',
  '/api/sessions/{id}/{id}/fork',
  '/api/sessions/{id}/{id}/rename',
  '/api/sessions/{id}/{id}/visibility',
  '/api/sessions/{id}/{id}/stream',
  '/api/tokdash/usage',
  '/api/tokdash/quota',
  '/api/tokdash/quota-preference',
  '/api/tokdash/report',
  '/api/tool/send_file',
  '/api/transport/envelopes',
  '/api/transport/peers',
  '/api/transport/peers/{id}',
  '/api/transport/pairings',
  '/api/transport/pairings/{id}',
  '/api/transport/pairings/{id}/accept',
  '/api/transport/session-control',
  '/api/ws-auth-tickets',
  '/api/media-preview-tickets',
  '/api/media-previews/{id}',
] as const;

/** Agent-owned local integration routes. These are not client API routes and must not appear in a
 * client adoption manifest, but they remain a machine-readable broker security surface. */
export const BROKER_INTEGRATION_ROUTES = [
  '/claude/hook/bye',
  '/claude/hook/hello',
  '/claude/hook/request',
  '/claude/hook/status',
  '/omp/bridge/bye',
  '/omp/bridge/commands',
  '/omp/bridge/events',
  '/omp/bridge/hello',
  '/omp/bridge/send-file',
  '/omp/bridge/status',
  '/pi/bridge/bye',
  '/pi/bridge/commands',
  '/pi/bridge/events',
  '/pi/bridge/hello',
  '/pi/bridge/send-file',
  '/pi/bridge/status',
] as const;

/**
 * Stable broker error codes returned in API payloads.
 */
export const BROKER_ERROR_CODES = [
  'NO_INVENTORY',
  'STORAGE_UNAVAILABLE',
  'AUTH_REQUIRED',
  'BAD_PARAM',
  'ACK_UNKNOWN_TARGET',
  'ACK_CONFLICT',
  'ACK_INVALID',
  'BAD_CLIENT_MESSAGE_ID',
  'AGENT_UNSUPPORTED',
  'ARTIFACT_INTERACTION_EXPIRED',
  'ARTIFACT_INTERACTION_INVALID',
  'ARTIFACT_INTERACTION_NOT_FOUND',
  'ARTIFACT_INTERACTION_REF_INVALID',
  'ARTIFACT_INTERACTION_TOO_LARGE',
  'ARTIFACT_INTERACTION_UNSUPPORTED',
  'CONFIRMATION_STALE',
  'R2_DISABLED',
  'EXPORT_EMPTY',
  'EXPORT_FAILED',
  'EXPORT_FORMAT',
  'EXPORT_MISSING',
  'EXPORT_TOO_LARGE',
  'HIDDEN_ANCESTOR',
  'HISTORY_CURSOR_DIVERGED',
  'HISTORY_CURSOR_GONE',
  'HISTORY_CURSOR_INVALID',
  'HISTORY_PAGE_RESOURCE_LIMIT',
  'HISTORY_PAGE_SOURCE_CHANGED',
  'HISTORY_PAGE_SOURCE_UNVERSIONED',
  'FS_DOWNLOAD_TOO_LARGE',
  'FS_REMOTE_DISABLED',
  'INGEST_REFUSED',
  'CLIENT_MESSAGE_FAILED',
  'PERSISTENCE_FAILED',
  'SCHEDULE_STALE',
  'CLIENT_MESSAGE_ID_CONFLICT',
  'CLIENT_MESSAGE_JOURNAL_FULL',
  'CLIENT_MESSAGE_OUTCOME_UNKNOWN',
  'ATTACHMENT_DELIVERY_FAILED',
  'ATTACHMENT_INVALID',
  'ATTACHMENT_LIMIT_EXCEEDED',
  'ATTACHMENT_UNSUPPORTED',
  'STAGED_ATTACHMENT_EXPIRED',
  'STAGED_ATTACHMENT_NOT_FOUND',
  'STAGED_ATTACHMENT_SCOPE_MISMATCH',
  'MACHINE_PEER_BAD_CONFIG',
  'MACHINE_PEER_BAD_RESPONSE',
  'MACHINE_PEER_DUPLICATE_MACHINE',
  'MACHINE_PEER_DUPLICATE_SESSION',
  'MACHINE_PEER_PARTIAL',
  'MACHINE_PEER_STALE',
  'MACHINE_PEER_TIMEOUT',
  'MACHINE_PEER_UNREACHABLE',
  'MACHINE_OWNER_UNREACHABLE',
  'MACHINE_ROUTE_AMBIGUOUS',
  'MACHINE_ROUTE_NOT_FOUND',
  'MACHINE_ROUTE_STALE',
  'MODEL_SELECTION_UNSUPPORTED',
  'MODEL_UNSUPPORTED',
  'MODEL_CATALOG_UNAVAILABLE',
  'MODE_CATALOG_UNAVAILABLE',
  'NOT_SUPPORTED',
  'NOT_FOUND',
  'NOT_REGULAR_FILE',
  'NOT_DIRECTORY',
  'PERMISSION_MODE_UNSUPPORTED',
  'PAIRING_ALREADY_ACCEPTED',
  'PAIRING_EXPIRED',
  'PAIRING_INVALID_INPUT',
  'PAIRING_NOT_FOUND',
  'PAIRING_RATE_LIMITED',
  'NO_CWD',
  'PATH_SYMLINK',
  'PUSH_DELIVERY_FAILED',
  'PUSH_NOT_CONFIGURED',
  'PUSH_TOKEN_NOT_FOUND',
  'PI_INTEGRATION_AUTH_REQUIRED',
  'OMP_BRIDGE_NATIVE_VERSION_UNVERIFIED',
  'PLAN_ACTION_INVALID',
  'PLAN_ACTION_STALE',
  'PLAN_ACTION_UNSUPPORTED',
  'PLAN_NOT_FOUND',
  'PATH_ESCAPE',
  'PATH_EXT',
  'REDACTION_REFUSED',
  'TEMP_ROOT_MISSING',
  'RATE_LIMITED',
  'UPLOAD_NOT_FOUND',
  'UPLOAD_EXPIRED',
  'UPLOAD_OFFSET_MISMATCH',
  'UPLOAD_SIZE_MISMATCH',
  'UPLOAD_TOO_LARGE',
  'UPLOAD_SCOPE_MISMATCH',
  'UPLOAD_CAPACITY',
  'RESUME_AUTH_REQUIRED',
  'SESSION_AGENT_OWNED',
  'SESSION_CREATE_TEMPORARILY_UNAVAILABLE',
  'DRIVE_OWNERSHIP_CONFLICT',
  'DRIVE_OWNERSHIP_UNKNOWN',
  'DRIVE_NATIVE_SESSION_UNRESUMABLE',
  'DRIVE_RESTORE_FAILED',
  'JOIN_OWNER_NOT_FOUND',
  'JOIN_OWNER_STALE',
  'JOIN_NOT_SUPPORTED',
  'SCHEDULE_CRON_INVALID',
  'SCHEDULE_INVALID',
  'SCHEDULE_INVALID_STATE',
  'SCHEDULE_NOT_FOUND',
  'SCHEDULE_QUOTA_RECOVERY_UNAVAILABLE',
] as const;

export type BrokerErrorCode = (typeof BROKER_ERROR_CODES)[number];

/** Registry of websocket protocol frame kinds (client->broker and broker->client).
 *  W1 requires these to be machine-readable so new protocol frames cannot land in
 *  a client silently. */
export const BROKER_WIRE_FRAME_KINDS = [
  'hello',
  'session',
  'history',
  'history-page',
  'message',
  'commands',
  'options',
  'notice',
  'draft',
  'ended',
  'error',
  'ack',
  'nack',
  'attach-conflict',
] as const;

export type WireFrameKind = (typeof BROKER_WIRE_FRAME_KINDS)[number];

/** Client message kinds expected on the WS stream (input side).
 *  Used to keep idempotency and ack/nack protocol handling stable as the
 *  protocol surface evolves. */
export const BROKER_CLIENT_MESSAGE_KINDS = [
  'prompt',
  'draft',
  'history-page',
  'history-refresh',
  'plan-action',
  'artifact-interaction',
  'file',
  'approve',
  'answer',
  'reject-question',
  'command',
  'set-agent',
  'handoff',
  'ack',
  'nack',
] as const;

export type ClientMessageKind = (typeof BROKER_CLIENT_MESSAGE_KINDS)[number];

export type RosterPin =
  | { kind: 'session'; tool: string; id: string }
  | { kind: 'project'; path: string };

export interface RosterPins {
  revision: number;
  items: RosterPin[];
}

export interface ReplaceRosterPins {
  baseRevision: number;
  items: RosterPin[];
}

/**
 * Monotonic broker/client contract revision. Revision 0 is the overlap baseline for clients built
 * before negotiation shipped; revision 1 is the first explicit handshake. Revision 2 adds
 * reason-tagged Drive arbitration and structured attach conflicts. Revision 3 adds durable,
 * versioned shared composer drafts. Revision 4 adds the optional Attention session-title
 * snapshot and exact-revision bulk dismissal route. Revision 5 adds bounded
 * backward transcript paging errors plus an optional append-aware native
 * history source identity. Revision 6 separates transient native-source churn
 * from terminal paging limits with HISTORY_PAGE_SOURCE_CHANGED and adds
 * optional structured interruption/history-reset semantics. Revision 7 adds
 * bounded inline prompt files plus credential/tool/session-bound staged
 * attachment references and honest attachment ACK/NACK behavior. Revision 8 adds
 * pre-session model catalogs and exact optional model selection for immediate
 * and scheduled creation. Revision 9 adds the optional normalized
 * {@link ToolSemantic} envelope on `tool-call`/`tool-result` so command,
 * file-read, search, and web families present structurally instead of by native
 * tool name. Revision 10 adds four optional structural additions for bounded
 * large-history replay (H1c): `bodyTruncated` on `model-output`/`thinking`/
 * `user-message`, marking a body the broker shortened so an over-contract
 * history could still be replayed; {@link HistorySnapshotSink.readsBoundedTailOnly},
 * letting a sink declare that it retains only a bounded newest window so an
 * adapter may relax the ceilings that existed solely to bound retention; and
 * {@link HistorySnapshotCapture.skippedRecords}, reporting records an adapter
 * passed over because no bounded window could hold them; and
 * {@link HistorySnapshotSink.suppressStateAuthority}, which an adapter calls
 * after settling accepted messages when it skipped a native record, so the
 * sink stops asserting latest-wins state it can no longer prove is current.
 * Revision 11 adds `SESSION_CREATE_TEMPORARILY_UNAVAILABLE` to the stable error
 * registry so clients can distinguish bounded agent-startup unavailability
 * from an untyped broker failure and retry deliberately.
 * Revision 12 adds `DRIVE_OWNERSHIP_UNKNOWN` and
 * `DRIVE_NATIVE_SESSION_UNRESUMABLE` so reason-tagged Drive refusals preserve
 * their distinct ownership and native-capability meanings end to end.
 * Revision 13 separates session-level owner truth from connection-local
 * mutation authority, adds revision-conditional existing-Drive joins, and
 * gives terminal handoff an acknowledged client message.
 * Revision 14 adds the `http-websocket` {@link IntegrationKind} member for Kimi
 * Code's `kimi web` HTTP + WebSocket integration. A new member of an enumerated
 * DTO field is a BREAKING read for any client that decodes it strictly, so the
 * same revision gives the first-party client an `unknown` fallback member: an
 * unrecognized future kind must degrade one roster row, never abort the whole
 * roster decode. That tolerance is what makes the kind safe to publish at all,
 * so it is also the revision from which a client may be SHOWN an agent that
 * carries it — see {@link CLIENT_REVISION_WITH_TOLERANT_INTEGRATION_KIND_DECODE}
 * and the per-client `/api/agents` filter that applies it.
 * Revision 15 adds three additive {@link SessionDriveControl} fields that
 * describe control availability as DATA rather than leaving the client to infer
 * it: `handoffAvailable`, `takeoverAvailable`, and `takeoverMode`. Each is
 * optional and each absent value reproduces today's behavior exactly, so a
 * pre-15 broker and a post-15 client agree without negotiation.
 * The reason the first is needed at all: the client offers terminal handoff for
 * any driving session that declares no terminal action, which is wrong for an
 * adapter with no read-only surface to fall back to — handoff would close its
 * only owner and then fail to replace it. The other two exist because a foreign
 * or demoted session is not drivable NOW (so `supported` must stay false) while
 * a user-confirmed takeover is still legitimate, and because takeover does not
 * universally mean `resume`. The same revision gives the first-party client an
 * `unknown` {@link AttachMode} member: an unrecognized future mode must degrade
 * to read-only, never abort the decode, and must never be echoed back into a
 * reconnect the client cannot reason about.
 * Because `takeoverMode` can name `live`, revision 15 also widens where a
 * {@link DriveAttachReason} is accepted — by exactly one entry, not by mode.
 * The matrix is: `create`, `app-restore`, `lease-restore` and `join-existing`
 * remain valid ONLY with `mode=resume`, because each describes reopening a
 * Drive connection this app previously owned and `join-existing` further
 * resolves an exact owner revision, which only the resume path can do;
 * `takeover` is valid with `resume` or `live`, because it means seize the
 * running session, which is what a live attach does. Any other pairing is
 * rejected at the route before the upgrade. The reason carries through to the
 * adapter for both drive modes.
 *
 * This is additive — an omitted reason behaves exactly as before on either
 * mode — and it does NOT widen the credential boundary: a reason-tagged live
 * attach must cross the same authenticated-credential check as a resume, so
 * takeover is not the one drive attach that reaches an adapter uncredentialed.
 * Revision 15 also adds ONE optional stream-query parameter, `readOnly=1`, with
 * which a client declares that this socket must not be granted mutation
 * authority. It exists because degrading the decode is not by itself read-only
 * behavior: a bare attach is read-only for one adapter, refused by another, and
 * full-authority for a third, so only the broker can make "I cannot interpret
 * this mode" mean the same thing everywhere. It is compatible in both
 * directions without negotiation — an older client simply never sends it, and
 * an older broker never receives it, because a revision-15 client sends it only
 * on encountering an attach mode that no pre-15 broker can emit.
 * The registry-derived {@link BROKER_CONTRACT_SURFACE_HASH} does not move for
 * the revision-10, revision-14 or revision-15 additions: none adds a route,
 * frame kind, message type or error code, which is
 * exactly why the revision must: a structural DTO change is reviewable only if
 * it is numbered. Revision 16 adds the authenticated WebSocket-ticket route.
 * Revision 17 makes artifact downloads credentialed and adds their refresh
 * route. Revision-16 clients do not send credentials for artifact URLs, so the
 * broker's minimum client revision moves with that security boundary. Revision
 * 18 adds the owner-controlled workspace-browsing exposure route,
 * provider/profile display labels, and a distinct persistent-rule permission
 * decision. Older clients ignore the unknown optional answer and retain the
 * safe approve-once/reject floor. Revision 19 identifies the first-party client
 * generation that renders omp as a distinct agent, including its label, color,
 * and New Session surface. The wire shape is unchanged; the revision is the
 * broker-visible feature floor used to keep omp hidden from revision-18 clients.
 * Revision 20 adds the read-only aggregated usage-report route, which moves the
 * surface hash because it adds a route — the first tokdash addition since the
 * namespace landed. It is purely additive: a client that never calls it is
 * unaffected, and an older client simply does not get the report, so the
 * minimum client revision does NOT move with it. Only the security revisions 16
 * and 17 have ever raised that floor, and this route widens no credential
 * boundary. Note what the overlap window does mean here: 18 is the revision
 * shipped clients advertise, and 20 puts them outside it, so a revision-19-or-
 * later client has to ship before a revision-20 broker does.
 *
 * Revision 21 adds one block to the usage report's DTO: the version of the
 * Tokdash that produced it and whether that build clears the floor the report is
 * written against. It moves no route, so the surface hash holds; it is numbered
 * because a client reads it to tell "your Tokdash is too old to publish a window
 * verdict" apart from "Tokdash refused this period", and those two states are
 * indistinguishable without it. A revision-20 client simply does not receive the
 * block and keeps its earlier reading, which is wrong in exactly the way this
 * fixes and safe in every other way.
 *
 * Revision 22 adds the adapter-advertised creation permission mode, the
 * pre-session mode catalog route, the display-versus-native rename distinction
 * on roster rows, strict decoding of adapter-authored SessionInfo snapshots,
 * and a typed error code for OMP native-version attestation failure. Additive
 * on the same terms: every new field is optional, the new route is one an older
 * client never calls, and no credential boundary moves, so the minimum client
 * revision stays at 17. The overlap arithmetic moves with the number — 21 is
 * now the newest revision inside the window, so a revision-21-or-later client
 * has to ship before a revision-22 broker does.
 *
 * Revision 23 adds `complete` to the `/api/sessions` roster. The broker now
 * bounds how long a caller waits for a slow discovery leg and answers with the
 * legs that have landed, so for the first time a roster can be served that is
 * not the whole roster -- and a client that reads every roster as an
 * authoritative replacement would render the shortfall as sessions that do not
 * exist. The field is what lets it tell the difference. Adding no route, frame
 * kind, message type or error code, it leaves the surface hash where revision 22
 * left it; the number moves because the DTO did, which is the rule this comment
 * opens with.
 *
 * The minimum client revision stays at 17, and that is a claim about behaviour
 * rather than a hope about it. "An older client ignores the field" is only safe
 * if the broker never creates the condition the field exists to explain, so the
 * EARLY answer is gated on the caller: a roster that is short because the sweep
 * is still running is served only to a caller declaring revision 23 or later
 * (see {@link CLIENT_REVISION_WITH_ROSTER_COMPLETENESS}). An older client waits
 * for the sweep, exactly as it did against a revision-22 broker.
 *
 * What an older client can still receive is `complete: false` on a sweep that
 * FINISHED having lost a leg -- an adapter abandoned at its budget, or throwing.
 * Whether such a leg returned rows does not enter into it: what it returns is
 * the carry of the last sweep that did read the adapter, which cannot mention
 * anything that appeared since. That condition predates this revision and is
 * not gated:
 * it persists for as long as the adapter stays down, so withholding the roster
 * would mean not answering such a client at all. It reads that roster as it
 * always has; revision 23 does not worsen its position, it gives a revision-23
 * client the words to describe it. Removal deltas are withheld for the lost
 * adapter for every client alike, since deltas carry no completeness of their
 * own.
 *
 * The overlap arithmetic moves with the number -- 22 is now the newest revision
 * inside the window, so a revision-22-or-later client has to ship before a
 * revision-23 broker does.
 *
 * Revision 24 adds the optional `blocking` flag on `question-request`. Until now
 * every pending question forced the session into `needs-input`, which is false
 * for an asynchronous question (Codex `delivery: "async"` agent items): the agent
 * keeps working and consumes the answer at a later input boundary. An adapter
 * sets `blocking: false` on such a card; the broker keeps it visible and retained
 * without letting it override the native working/idle status. Omission reproduces
 * the pre-24 behavior exactly, so an older client ignores the field and loses
 * nothing — the card renders the same, and only the broker reads the flag. Adding
 * no route, frame kind, message type or error code, it leaves the surface hash
 * where revision 23 left it; the number moves because the DTO did, which is the
 * rule this comment opens with.
 *
 * The overlap arithmetic moves with the number -- 23 is now the newest revision
 * inside the window, so a revision-23-or-later client has to ship before a
 * revision-24 broker does.
 *
 * Revision 27 is the notification contract. A served attention event carries
 * `notificationType` and `collapseKey`, derived when the event is served and
 * never stored, so every client presents one event as one type in one slot; and
 * `seenAt`, set when any client first reads or dismisses it, which moves the
 * event's cursor but not its revision, so every other client clears its
 * notification without reopening a dismissal. `run-summary` gains `origin`, so a
 * run the tool opened itself never notifies, and `turnContinues` marks a
 * step that does not end its turn, so a tool-calling step never notifies
 * "turn finished" while the agent works on. Wake registration gains the
 * `webpush` platform (a browser subscription, the presented types and an opaque
 * context), and `GET /api/push/web-push-key` serves the broker's VAPID key, so a
 * browser with no tab open receives an end-to-end encrypted notification. The
 * route moves the surface hash. Every field is optional and an older client never
 * calls the route: it maps the kind itself, ignores what it does not read and
 * presents as it did, so the minimum client revision stays at 17.
 *
 * The overlap arithmetic moves with the number -- 26 is now the newest revision
 * inside the window, so a revision-26-or-later client has to ship before a
 * revision-27 broker does.
 *
 * Revision 28 lets a client that bounds its in-memory transcript release rows
 * and get them back through the broker's own boundaries instead of asking the
 * reader to reconnect. A `history` frame gains the optional `endCursor`: the
 * backward paging cursor at the boundary after the frame's newest row, in the
 * same canonical encoding every `olderCursor` and page cursor uses, so a
 * released frame reloads exactly through ordinary backward paging and closes
 * its gap by cursor equality. The frame's reconnect `cursor` already names the
 * same boundary, but in an encoding the paging route rejects, and a client
 * must never translate one opaque cursor into another.
 *
 * It also adds the `history-refresh` client message: from the reconnect
 * `cursor` of the client's last frame, the broker answers with one incremental
 * `history` frame (`reset` false) holding a bounded prefix of the durable rows
 * persisted since, with the `cursor` and `endCursor` after them and the
 * request's `clientMessageId`, or with a nack carrying that id. The prefix
 * never replaces what the client holds, and it is never sent across a history
 * reset or resync that happened while it was read.
 *
 * Every boundary a frame or page names counts transcript rows only, so it
 * survives the history growing. The rows that end a history while they
 * describe its current pending or running state (a queued prompt, an open
 * request, the summary of a run not yet finished, a token reading, a session
 * metadata value) are outside every boundary until a transcript row follows
 * them; they arrive after the frame, like the activity overlays. A run summary
 * counts by its identity alone, so rewriting it in place as its run goes on or
 * finishes moves no boundary. While a turn runs, every attach, reconnect,
 * resync and refresh frame, and every newer page that reaches the end of the
 * history, stops before the newest row of streamed text, the tool calls just
 * before it, which the turn may still rewrite; those rows follow the frame.
 * OpenCode and Kilo reserve a result row beside each call from its first write.
 * These `historySlot` rows count by tool identity; completion updates the same
 * position. A reserved result has `pending: true` and is hidden by the client.
 * Its opaque `reloadCursor` reloads that single position through ordinary older
 * paging after reconnect, recovering completion missed while disconnected.
 * Completed outputs stay within the ordinary frame budget. A
 * session that has streamed a live row keyed differently from the same row in
 * its history refuses a refresh with the existing `NOT_SUPPORTED` code, since a
 * restated row would show twice; its paging is unaffected.
 *
 * A `history-page`
 * request gains an optional `direction` (`older`, the default, or `newer`)
 * and, for a newer page, an optional `until` cursor: a newer page walks
 * forward over the same rows a backward page does, and its `cursor` names the
 * boundary after them (`until` verbatim when the walk reached it). The reply
 * echoes `direction: "newer"`, because a broker that ignores the field answers
 * with an older page. A `history` frame carries `newerHistory: true` exactly
 * where it carries `endCursor`.
 *
 * Presence is the capability for both: the broker emits them only where
 * paging can serve them (an authoritative native history frame of a session
 * whose history has a source identity and can be paged, to a connection
 * paging has not refused), never on a bounded-tail fallback or an
 * unavailable-history frame. Attach and resync frames are also bounded by the
 * client's decoded-size estimate, measured on the frame as the connection
 * receives it; backward pages stay bounded by count only, and the bounded-tail
 * fallback keeps its own 4 MiB bound. The new client message kind moves the
 * surface hash; no route, frame kind, message type or error code changes. The
 * minimum client revision stays at 17: an older client sends neither request,
 * ignores both fields and keeps its earlier retention behavior.
 *
 * The overlap arithmetic moves with the number -- 27 is now the newest revision
 * inside the window, so a revision-27-or-later client has to ship before a
 * revision-28 broker does. The window binds both ways: a revision-28 client is
 * read-only against a revision-26 broker exactly as a revision-26 client is
 * against a revision-28 broker. The newest published peers are at revision 26,
 * so revision 27 has to ship first, or in the same release as revision 28;
 * revisions 27 and 28 ship together, with the overlap left at one, and a
 * revision-26 peer is read-only against a revision-28 one until it updates.
 *
 * Revision 29 lets an approval or question card say what happened to it when
 * two seats can answer it. A synced Claude Code session is answered by
 * whichever of the app and the terminal answers first. `permission-request`
 * gains four fields: `permissionMode`, the mode the tool was in, in the tool's
 * own spelling; `releaseReason`, on the read-only card raised when a prompt is
 * left to the terminal; `inputPreview`, what the call would do, bounded to 240
 * characters; and `blocking`, the knob `question-request` took in revision 24,
 * since a read-only card that explains a prompt left to the terminal is shown
 * and replayed, but no agent waits on the reader. The existing `detail` carries
 * the whole call, every argument as `key: value` on its own line and bounded to
 * 8,000 characters, behind each client's details toggle, so an older client
 * still shows what it approves; a client that draws `inputPreview` leaves
 * `detail` out only when it says nothing the preview does not.
 *
 * `permission-resolved` gains `decidedBy` (`app`, `band` for the terminal's own
 * prompt, or `expired`) and `releaseReason`. `question-request` gains
 * `answerInTerminal`, for a question whose answer the app cannot send, and each
 * question gains `freeText`, false where only the listed labels are accepted,
 * and `kind`: `text` for a question answered in words, or `number` for one
 * answered with a plain number, which also carries the range `min` to `max` and
 * may carry `step` and `unit`; a question without `kind` is a choice.
 * `PermissionModeName` is `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`,
 * `bypassPermissions` or `unknown`. `PermissionDecidedBy` is `app`, `band` or
 * `expired`. `PermissionReleaseReason` is `mode:bypassPermissions`,
 * `mode:unknown`, `plan:terminal-only` (Claude's plan, approved only in the
 * terminal), `viewer:none`, `killSwitch`, `band` or `expired`.
 *
 * Two event names gain constants and typed payloads: `transcript.unknown-type`
 * (`{ lineType }`, a transcript record type the adapter did not recognize) and
 * `steering.message` (`{ text, source, key? }`, a message the app sent into a
 * running turn). Event names are free-form on the wire, so neither registers a
 * frame kind. No route, frame kind, client message kind, message type or error
 * code is added, so the surface hash is where revision 28 left it; the number
 * moves because the DTOs did. The minimum client revision stays at 17: an older
 * client ignores every new field, draws the card it draws today, and draws the
 * two events as ordinary event rows. Revision 34 follows the same free-form
 * event convention for `peer.message`; its DTO and compatibility note are below.
 *
 * `question-resolved` gains `answers`: the answer the question closed with,
 * one row per question in the card's order, in the shape the app's `answer`
 * frame sends, so every seat can show what was picked or typed, including the
 * seat that sent it. It also gains `decidedBy` and `releaseReason`, the
 * attribution `permission-resolved` already carries, so a settled question
 * card can say who closed it: answered in the app, in the terminal, or left
 * when cosyncing stopped waiting. An older client ignores all three and draws
 * the settled card it draws today.
 *
 * The overlap arithmetic moves with the number -- 28 is now the newest revision
 * inside the window, so a revision-28-or-later client has to ship before a
 * revision-29 broker does.
 */
/** Revision 33 adds broker-persisted session visibility and its mutation route.
 * The optional metadata and route preserve the existing compatibility window. */
/** Revision 34 adds the peer.message constant and payload DTO only. Event names
 * remain free-form: the surface hash and minimum client (17) are unchanged.
 * A compatible revision-33 client renders an ordinary event card. Revision 32
 * and earlier clients are read-only under the one-revision overlap window. */
/** Revision 35 adds owner storage and verified multi-address readiness. */
/** Revision 36 adds ordered project and session pins behind features.pins. */
/** Revision 37 adds the folders of a folder on the broker's computer. */
export const BROKER_CONTRACT_REVISION = 37 as const;
// Revision 17 removes public artifact bearer capabilities. The client-first
// release sequence must complete before this broker ships; older clients do not
// authenticate artifact downloads and therefore must fail closed as read-only.
export const BROKER_MINIMUM_CLIENT_CONTRACT_REVISION = 17 as const;
export const BROKER_CONTRACT_OVERLAP_REVISIONS = 1 as const;

/**
 * Oldest broker contract the generated first-party client identity will drive. Revision 16 is the
 * one-revision client-first overlap for revision 17: the updated client can authenticate both the
 * old public artifact route and the new credential-bound route while it is staged. Older brokers
 * are outside that overlap. Compatibility is deliberately asymmetric: older clients are refused
 * by this broker through BROKER_MINIMUM_CLIENT_CONTRACT_REVISION and the overlap window above.
 */
export const CLIENT_MINIMUM_BROKER_CONTRACT_REVISION = 16 as const;

/**
 * The client revisions that survive an agent value they have never heard of.
 *
 * `/api/agents` decodes as ONE list, so a client whose enum decode throws on an
 * unrecognized value does not merely lose that row — it loses the WHOLE roster
 * and reports having no agents at all, whether or not the unfamiliar agent was
 * one it wanted. These constants say from which revision each tolerance exists,
 * and an adapter's {@link AgentBackend.minimumClientRevision} is the highest one
 * its OWN declared values actually need.
 *
 * They are deliberately two numbers rather than one "tolerant enough" floor.
 * The two fallbacks shipped one revision apart, so collapsing them to the later
 * number hides every agent built from long-existing attach modes from an entire
 * released client generation that could have decoded it perfectly.
 *
 * BROKER-SIDE filtering inputs, never wire fields. Which agents a given client
 * can decode is the broker's question to settle, and publishing each agent's
 * minimum would ask every client to re-derive an answer it has already been
 * given. Neither adds a route, frame kind, message type or error code, so the
 * contract revision does not move with them.
 */
export const CLIENT_REVISION_WITH_TOLERANT_INTEGRATION_KIND_DECODE = 14 as const;
/** @see CLIENT_REVISION_WITH_TOLERANT_INTEGRATION_KIND_DECODE */
export const CLIENT_REVISION_WITH_TOLERANT_ATTACH_MODE_DECODE = 15 as const;

/** First first-party client revision with complete omp roster and creation UI identity. */
export const CLIENT_REVISION_WITH_OMP_ROSTER_IDENTITY = 19 as const;

/**
 * First client revision that can read {@link LocalRosterResponse.complete}.
 *
 * A BROKER-SIDE gate, not a wire field. Revision 23 introduced the completeness
 * flag and, in the same change, the early answer that makes it necessary: the
 * broker bounds how long a caller waits for a slow discovery leg and replies
 * with the legs that have landed. A client from before the flag reads every
 * roster as an authoritative replacement, so an early answer would show it the
 * sessions nobody has looked for yet as sessions that have been deleted.
 *
 * So it is not served one. It waits for the whole sweep, which is exactly what
 * it did before early answers existed -- older behaviour for older clients,
 * rather than a new failure mode they have no way to see coming.
 *
 * This is why the flag is additive rather than a compatibility break, and why
 * {@link BROKER_MINIMUM_CLIENT_CONTRACT_REVISION} does not move with it.
 */
export const CLIENT_REVISION_WITH_ROSTER_COMPLETENESS = 23 as const;

/**
 * The {@link AttachMode} members every supported client has always decoded.
 *
 * An agent built only from these needs no attach-mode tolerance, so its floor is
 * whatever its {@link IntegrationKind} requires and nothing more. Adding a mode
 * to this set is a claim about shipped clients, not about this codebase.
 */
export const ATTACH_MODES_KNOWN_BEFORE_TOLERANT_DECODE: readonly AttachMode[] =
  Object.freeze(['live', 'resume', 'observe']);

/**
 * `/api/agents` as the broker's OWN processes must request it.
 *
 * Doctor and the lifecycle summary read this route to report what is
 * registered, and an unqualified request is treated as the oldest possible
 * client — so they would be handed the legacy-safe view and report a newer
 * agent as missing, which is the opposite of their job. They are by definition
 * current with the broker, so they say so.
 */
export const INTERNAL_AGENT_ROSTER_PATH =
  `/api/agents?contractRevision=${BROKER_CONTRACT_REVISION}` as const;

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Deterministic identity for the enumerated route, frame, message, and error registries.
 * Structural DTO changes still require an explicit revision change and snapshot review. */
export const BROKER_CONTRACT_SURFACE_HASH = `fnv1a32:${fnv1a32(JSON.stringify({
  product: PRODUCT_IDENTITY,
  routes: BROKER_ROUTES,
  errorCodes: BROKER_ERROR_CODES,
  wireFrameKinds: BROKER_WIRE_FRAME_KINDS,
  clientMessageKinds: BROKER_CLIENT_MESSAGE_KINDS,
  messageTypes: CANONICAL_MESSAGE_TYPES,
  compatibility: { overlapRevisions: BROKER_CONTRACT_OVERLAP_REVISIONS },
}))}` as const;

export interface BrokerContractIdentity {
  revision: number;
  minimumClientRevision: number;
  surfaceHash: string;
}

export interface ClientContractIdentity {
  revision: number;
  /** Oldest broker contract this client can safely use. */
  minimumBrokerRevision: number;
  /** Optional until every client build exports the deterministic registry hash. */
  surfaceHash?: string;
}

export type BrokerClientCompatibilityStatus =
  | 'compatible'
  | 'client-behind'
  | 'broker-behind'
  | 'hard-incompatible'
  | 'unknown';

export interface BrokerClientCompatibility {
  status: BrokerClientCompatibilityStatus;
  readOnly: boolean;
  reason: string;
  broker: BrokerContractIdentity;
  client?: ClientContractIdentity;
}

export const BROKER_CONTRACT: Readonly<BrokerContractIdentity> = Object.freeze({
  revision: BROKER_CONTRACT_REVISION,
  minimumClientRevision: BROKER_MINIMUM_CLIENT_CONTRACT_REVISION,
  surfaceHash: BROKER_CONTRACT_SURFACE_HASH,
});

/** Pure compatibility matrix shared by broker tests and generated client contract snapshots. */
export function evaluateBrokerClientCompatibility(
  client?: Readonly<ClientContractIdentity>,
  broker: Readonly<BrokerContractIdentity> = BROKER_CONTRACT,
): BrokerClientCompatibility {
  if (!client) {
    return {
      status: 'unknown',
      readOnly: false,
      reason: 'client did not advertise a contract revision',
      broker: { ...broker },
    };
  }
  const valid = [client.revision, client.minimumBrokerRevision, broker.revision, broker.minimumClientRevision]
    .every((value) => Number.isSafeInteger(value) && value >= 0);
  if (!valid || client.minimumBrokerRevision > client.revision
      || broker.minimumClientRevision > broker.revision) {
    return {
      status: 'hard-incompatible',
      readOnly: true,
      reason: 'contract revision metadata is invalid',
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (client.revision < broker.minimumClientRevision) {
    return {
      status: 'hard-incompatible',
      readOnly: true,
      reason: `client contract ${client.revision} is older than broker minimum ${broker.minimumClientRevision}`,
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (broker.revision < client.minimumBrokerRevision) {
    return {
      status: 'hard-incompatible',
      readOnly: true,
      reason: `broker contract ${broker.revision} is older than client minimum ${client.minimumBrokerRevision}`,
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (client.revision === broker.revision
      && client.surfaceHash && client.surfaceHash !== broker.surfaceHash) {
    return {
      status: 'hard-incompatible',
      readOnly: true,
      reason: 'equal contract revisions advertise different public surfaces',
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (Math.abs(client.revision - broker.revision) > BROKER_CONTRACT_OVERLAP_REVISIONS) {
    return {
      status: 'hard-incompatible',
      readOnly: true,
      reason: `contract revisions differ by more than the ${BROKER_CONTRACT_OVERLAP_REVISIONS}-revision overlap window`,
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (client.revision < broker.revision) {
    return {
      status: 'client-behind',
      readOnly: false,
      reason: `client contract ${client.revision} is behind broker contract ${broker.revision}`,
      broker: { ...broker },
      client: { ...client },
    };
  }
  if (client.revision > broker.revision) {
    return {
      status: 'broker-behind',
      readOnly: false,
      reason: `broker contract ${broker.revision} is behind client contract ${client.revision}`,
      broker: { ...broker },
      client: { ...client },
    };
  }
  return {
    status: 'compatible',
    readOnly: false,
    reason: 'broker and client contract revisions match',
    broker: { ...broker },
    client: { ...client },
  };
}

export type FsRejectCode =
  | 'BAD_PARAM'
  | 'PATH_EXT'
  | 'PATH_ESCAPE'
  | 'PATH_SYMLINK'
  | 'NOT_FOUND'
  | 'NOT_REGULAR_FILE'
  | 'NOT_DIRECTORY'
  | 'NO_CWD'
  | 'FS_DOWNLOAD_TOO_LARGE';

export interface FsNodeInfo {
  /** Workspace-relative, or absolute for a file outside the workspace. */
  path: string;
  type: 'file' | 'directory' | 'other';
  size: number;
  mtimeMs: number;
  isDirectory: boolean;
  isRegularFile: boolean;
  isSymbolicLink: boolean;
}

export interface FsDirEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'other' | 'symlink';
  size: number;
  mtimeMs: number;
}

export interface FsDirectoryResult {
  path: string;
  stat: FsNodeInfo;
  entries: FsDirEntry[];
}

/** The folders in a folder of the broker's computer, for choosing where a session starts. */
export interface FolderListing {
  /** What the requested path means there, whole and in the host's own spelling. */
  path: string;
  /** Absent for the topmost folder. */
  parent?: string;
  exists: boolean;
  /** Names, sorted. Links to folders are included, files are not. */
  folders: string[];
  /** The folder has more than are listed. */
  truncated?: true;
}

/** Result of a bounded workspace filename/path-suffix search. */
export interface FsSearchResult {
  query: string;
  /** Set when `partial=1` was honored: part of a name matches, or of a path when the query has a slash. */
  partial?: true;
  matches: FsNodeInfo[];
  /** More matches may exist beyond the time, entry, depth or result budget. */
  truncated: boolean;
}

export interface FsReadResult {
  /** Path of the file: workspace-relative, or absolute outside the workspace. */
  path: string;
  size: number;
  /** Effective byte cap from `maxBytes` or COSYNCING_FS_READ_MAX_BYTES. */
  limit: number;
  truncated: boolean;
  encoding: 'utf8' | 'base64';
  data: string;
  mimeType?: string;
}

export type UploadErrorCode =
  | 'BAD_PARAM'
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_EXPIRED'
  | 'UPLOAD_OFFSET_MISMATCH'
  | 'UPLOAD_SIZE_MISMATCH'
  | 'UPLOAD_TOO_LARGE'
  | 'UPLOAD_SCOPE_MISMATCH'
  | 'UPLOAD_CAPACITY';

export interface UploadInitRequest {
  tool: string;
  sessionId: string;
  name: string;
  mimeType: string;
  expectedSize?: number;
  /** Canonical `sha256:<lowercase hex>` digest verified at completion. */
  contentHash?: string;
}

export interface UploadInitResult {
  uploadId: string;
  offset: number;
  size: number;
  expiresAt: number;
}

export interface UploadStatus {
  uploadId: string;
  /** Next byte offset. PATCH must send this as `x-cosyncing-upload-offset`. */
  offset: number;
  size: number;
  name: string;
  mimeType: string;
  expiresAt: number;
  ready?: boolean;
}

export interface UploadPatchResult {
  uploadId: string;
  offset: number;
  size: number;
  progress: number;
}

export interface UploadCompleteResult {
  uploadId: string;
  /** Opaque reference accepted only by a prompt in the same credential/tool/session scope. */
  stagedRef: string;
  name: string;
  mimeType: string;
  size: number;
  expiresAt: number;
}

/** `webpush` is revision 27: a browser Push API subscription the broker sends to directly. */
export type WakePlatform = 'apns' | 'fcm' | 'webpush';

/** A browser `PushSubscription` as `toJSON()` gives it. Keys are base64url. */
export interface WebPushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** How one notification type is shown by a Web Push: its localized title, whether the body is left
 *  empty (`typeOnly`), and whether it plays no sound (`silent`). */
export interface WebPushTypePresentation {
  title: string;
  typeOnly?: boolean;
  silent?: boolean;
}

export interface WakeRegistrationInput {
  deviceId?: string;
  platform: WakePlatform;
  /** The provider token for `apns` and `fcm`. Unused for `webpush`, whose subscription is the
   *  credential. */
  token?: string;
  label?: string;
  /** Required for `webpush`. The endpoint must be an `https:` URL on a known push service. */
  subscription?: WebPushSubscriptionInput;
  /** `webpush` only: the enabled notification types by id, with their localized titles. A type
   *  missing here is never pushed. Revision 27. */
  presentation?: Record<string, WebPushTypePresentation>;
  /** `webpush` only: opaque client-local routing data (at most 512 characters) that every push to
   *  this registration echoes verbatim as `context`. Never listed back. Revision 27. */
  context?: string;
}

export interface WakeRegistrationPublic {
  deviceId: string;
  platform: WakePlatform;
  /** A redacted token, or for `webpush` the endpoint's origin (never its path, which is a
   *  capability). */
  tokenPreview: string;
  label?: string;
  /** `webpush` only: the type ids the registration presents, without their titles. Revision 27. */
  presentationTypes?: string[];
  createdAt: string;
  updatedAt: string;
}

/** The JSON a Web Push carries, end-to-end encrypted to the browser (RFC 8291). Revision 27. */
export interface WebPushNotificationPayload {
  v: 1;
  eventId: string;
  /** The event's `presentationRevision`. With {@link eventId} and {@link stage} it names one alert, so
   *  a repeat of the same alert replaces silently and a re-alert sounds. */
  revision: number;
  /** The notification type id. */
  type: string;
  /** The registration's localized title for {@link type}. */
  title: string;
  /** The session title (or, for an event outside a session, the event title), cut to 48 grapheme
   *  clusters; empty for a `typeOnly` type or an untitled session. */
  body: string;
  /** The event's collapse key, used as the notification tag. */
  tag: string;
  /** The delivery stage: `immediate`, or the delayed or escalated alert being sent. Each stage alerts once. */
  stage: string;
  action: { kind: string; tool?: string; sessionId?: string };
  /** Present, and true, only when the registration's type is `silent`. */
  silent?: true;
  /** The registration's `context`, verbatim. */
  context?: string;
}

/** `GET /api/push/web-push-key`: the broker's VAPID public key, a base64url uncompressed P-256
 *  point, which a browser passes to `pushManager.subscribe` as `applicationServerKey`. Revision 27. */
export interface WebPushKeyResponse {
  ok: true;
  publicKey: string;
}

export type WakePushErrorCode = 'BAD_PARAM' | 'PUSH_TOKEN_NOT_FOUND' | 'PUSH_NOT_CONFIGURED' | 'PUSH_DELIVERY_FAILED';

export interface WakePushDispatchResult {
  ok: true;
  deviceId: string;
  platform: WakePlatform;
  provider: 'webhook';
}

/**
 * `GET /api/sessions` — this machine's roster.
 *
 * Revision 23 adds {@link complete}.
 */
export interface LocalRosterResponse {
  machine: string;
  machineId: string;
  /** When these rows were generated, in epoch milliseconds. */
  generatedAt: number;
  /** Monotonic roster content revision this snapshot was built at. */
  revision: number;
  sessions: SessionInfo[];
  /**
   * Whether these rows are the WHOLE roster this broker can see.
   *
   * False in two situations, and a client must not treat either as authoritative
   * for absence:
   *
   * - A sweep is still running and this is what has landed so far. The broker
   *   bounds how long a caller waits for a slow adapter before answering with
   *   the rest, so an ordinary client would otherwise render an incomplete list
   *   as if it were the roster. The complete answer follows within one sweep, as
   *   a moved {@link revision}.
   * - A sweep finished without reading every adapter — a leg abandoned at its
   *   budget, or one that threw. Such a leg returns the rows of the last sweep
   *   that DID read it, so what it contributes is a restatement rather than a
   *   reading and cannot mention anything that appeared since; a leg with no
   *   earlier sweep to restate returns nothing at all. Measured on a real
   *   installation: an agent that was registered and creatable was absent from
   *   its own roster because its discovery leg overran a 15-second budget.
   *
   * Absent from a pre-revision-23 broker, which a client reads as true: those
   * brokers never answered ahead of a sweep, so every roster they sent was the
   * whole one.
   */
  complete: boolean;
}

export type MachinePeerErrorCode =
  | 'MACHINE_PEER_BAD_CONFIG'
  | 'MACHINE_PEER_BAD_RESPONSE'
  | 'MACHINE_PEER_DUPLICATE_MACHINE'
  | 'MACHINE_PEER_DUPLICATE_SESSION'
  | 'MACHINE_PEER_PARTIAL'
  | 'MACHINE_PEER_STALE'
  | 'MACHINE_PEER_TIMEOUT'
  | 'MACHINE_PEER_UNREACHABLE';

export interface MachineSessionIdentity {
  machineId: string;
  tool: string;
  sessionId: string;
  /** Stable composite key. Clients treat its formatting as opaque. */
  key: string;
}

export type MachineSessionRouteState = 'local' | 'direct' | 'stale' | 'ambiguous';

export interface MachineSessionOwner {
  machineId: string;
  machine: string;
  role: 'local' | 'peer';
  route: MachineSessionRouteState;
  authoritative: boolean;
  /** Sanitized owning broker origin. No credential/query/fragment is included. */
  baseUrl?: string;
  /** Direct owner WebSocket URL. Authentication must be supplied independently. */
  streamUrl?: string;
  requiresIndependentAuthentication: boolean;
}

export interface MachineSessionInfo extends SessionInfo {
  machine: string;
  identity: MachineSessionIdentity;
  owner: MachineSessionOwner;
}

export interface MachineRoster {
  /** Configured routing identity. Unlike legacy display `machine`, this is authoritative. */
  machineId: string;
  machine: string;
  role: 'local' | 'peer';
  status: 'ok' | 'degraded';
  sessions: MachineSessionInfo[];
  sessionCount: number;
  baseUrl?: string;
  checkedAt: number;
  generatedAt?: number;
  freshness: 'fresh' | 'stale' | 'unknown';
  invalidSessionCount?: number;
  code?: MachinePeerErrorCode;
  error?: string;
}

export interface AggregatedMachines {
  version: 1;
  machine: string;
  machineId: string;
  generatedAt: number;
  machines: MachineRoster[];
}

export type MachineRouteErrorCode =
  | 'MACHINE_OWNER_UNREACHABLE'
  | 'MACHINE_ROUTE_AMBIGUOUS'
  | 'MACHINE_ROUTE_NOT_FOUND'
  | 'MACHINE_ROUTE_STALE';

export interface MachineSessionResolution {
  ok: boolean;
  identity: MachineSessionIdentity;
  status: 'resolved' | 'owner-unreachable' | 'ambiguous' | 'not-found' | 'stale';
  session?: MachineSessionInfo;
  owner?: MachineSessionOwner;
  code?: MachineRouteErrorCode;
  message?: string;
}

export type PairingErrorCode =
  | 'PAIRING_NOT_FOUND'
  | 'PAIRING_ALREADY_ACCEPTED'
  | 'PAIRING_EXPIRED'
  | 'PAIRING_RATE_LIMITED'
  | 'PAIRING_INVALID_INPUT';

type _MsgType = AgentMessage['type'];
type _Listed = (typeof CANONICAL_MESSAGE_TYPES)[number];
// If a union member is missing from the list, this type is a tuple literal and `true` won't assign.
const _coversUnion: [_MsgType] extends [_Listed] ? true : ['MISSING from CANONICAL_MESSAGE_TYPES', Exclude<_MsgType, _Listed>] = true;
// If the list has an entry that isn't a real union member (typo/removed variant), same failure.
const _noExtra: [_Listed] extends [_MsgType] ? true : ['EXTRA in CANONICAL_MESSAGE_TYPES', Exclude<_Listed, _MsgType>] = true;
void _coversUnion;
void _noExtra;

export type AgentMessageHandler = (message: AgentMessage) => void;

/** A slash command the UI can offer. `action` = a quick tool operation; `prompt` = starts a turn. */
export interface SlashCommand {
  name: string;
  description?: string;
  kind: 'action' | 'prompt';
}

/** Per-command turn overrides. Prompt-like slash commands (templates/skills) must honor the same
 *  model and permission-mode selectors as ordinary prompts; action commands may ignore them. */
export type CommandInput = Pick<PromptInput, 'model' | 'agent' | 'permissionMode'>;

/**
 * Result of running a slash command. A `notice` is short, requester-facing feedback
 * (e.g. "Reverted the last message") that the UI shows as a system line — distinct from
 * an error, so a successful action never looks like a failure. Returning nothing is fine
 * for commands whose effect streams back as normal session messages.
 */
export interface CommandResult {
  notice?: string;
}

/** Unsubscribe a handler registered with {@link SessionConnection.subscribe}. */
export type Unsubscribe = () => void;

/** Optional history replay request. Adapters may ignore this until they implement native deltas. */
export interface HistoryQuery {
  /** Adapter/broker-issued cursor. When supported, return only durable messages after this point. */
  since?: string;
  /** New clients can request artifact metadata references instead of inline bytes. */
  artifactMode?: 'inline' | 'reference';
  /** Stop an attach-owned history read when its client socket is no longer alive. */
  signal?: AbortSignal;
}

// ── Capabilities ─────────────────────────────────────────────────────────────

export interface AgentCapabilities {
  integrationKind: IntegrationKind;
  /** Supported attach modes, best-first. */
  attachModes: AttachMode[];
  supportsObserve: boolean;
  supportsResume: boolean;
  supportsLiveAttach: boolean;
  /** An authenticated foreground client may reuse an existing broker-owned Drive connection.
   *  Optional and false by default so older/third-party adapters never gain sharing implicitly. */
  supportsCrossClientDriveSharing?: boolean;
  /** Agent has a native "send file to user" signal (vs filesystem-detect only). */
  supportsNativeArtifact: boolean;
  /** Accepts native binary/image input (vs path-reference fallback only). */
  supportsNativeFileInput: boolean;
  supportsModelSwitch: boolean;
  permissionGranularity: PermissionGranularity;
}

/** Freshness state for a broker-managed long-lived agent runtime (daemon/serve).
 * Version drift is non-outage: automatic restart is allowed only when `autoRestartReady` is true;
 * otherwise clients surface the pending update and an explicitly-confirmed manual action. */
export interface AgentRuntimeUpdateStatus {
  agent: string;
  displayName: string;
  runtimeKind?: string;
  /** Provider-supplied consequence shown before a maintainer forces a restart. */
  restartWarning?: string;
  managed: boolean;
  state: 'current' | 'pending' | 'unavailable' | 'error';
  updateAvailable: boolean;
  autoRestartReady: boolean;
  /** Native freshness causes that require the managed runtime to restart. Additive for forwards
   * compatibility; absent older payloads mean binary drift when versions differ. */
  pendingChanges?: Array<'binary-version' | 'configuration'>;
  installedVersion?: string;
  runningVersion?: string;
  blockers?: number;
  blockerComposition?: {
    idle: number;
    working: number;
    needsInput: number;
    unknown: number;
  };
  blockerDetails?: Array<{
    id: string;
    status: 'idle' | 'working' | 'needs-input' | 'unknown';
    detail?: string;
  }>;
  detail?: string;
  checkedAt: number;
}

export type CodexRuntimeUpdatePolicy = 'when-detached' | 'when-idle';

export type DriveState = 'observing' | 'driving' | 'unavailable' | 'unknown';

export interface SessionDriveControl {
  state: DriveState;
  supported: boolean;
  reason?: string;
  /** Can Drive be RELEASED to a terminal for this session? Absent keeps the established behavior —
   *  a driving session offers handoff — so every adapter that predates this field is unchanged.
   *
   *  `false` is for an adapter that has no read-only surface to fall back to: dsh serves one
   *  undifferentiated client contract and refuses a non-`live` attach outright, so handing off would
   *  close its only owner and then fail to build the observer that replaces it. The broker refuses
   *  such a request on its own capabilities; this field exists so the client never OFFERS it. */
  handoffAvailable?: boolean;
  /** Can a user-confirmed takeover be offered even though `supported` is false? Absent falls back to
   *  the established rule (`supported && state === 'observing'`).
   *
   *  Needed because a foreign or demoted session is genuinely not drivable NOW — `supported` must stay
   *  false and the row must stay read-only — while a takeover is still a legitimate user action. One
   *  flag cannot carry both meanings without lying about the current posture. */
  takeoverAvailable?: boolean;
  /** Which attach mode a takeover must use. Absent means `resume`, which is what every existing
   *  takeover adapter uses. Declared as DATA so neither the client nor the hub branches on tool name:
   *  kimi drives through `live` because there is one shared server rather than a broker-owned process
   *  per session, and an unrecognized value must fail closed rather than be guessed at. */
  takeoverMode?: AttachMode;
}

export interface SessionTerminalSync {
  /** Sync infra exists for this tool/session at all (vs structurally impossible — e.g. a 3rd-party
   *  Claude wrapper). Feeds {@link canMutateSession} together with {@link active}; kept additively
   *  alongside {@link syncAvailable} (D8) so the broker can still distinguish can-never-sync sessions
   *  (→ Take-over fallback) from sync-available-but-not-active ones. */
  supported: boolean;
  /**
   * Explicit, per-adapter, roster-time signal: this session COULD be synced now or via one in-app
   * setup step (OpenCode `serve` reachable, Codex daemon enabled, Pi bridge extension installed). It is
   * **set by the adapter from real reachability** — NOT derived in the UI and NOT inferred from
   * {@link supported} or the tool name (D6/D7). Invariant: `active ⟹ syncAvailable ⟹ supported`. The UI
   * shows the "sync available" affordance only when `syncAvailable && !active`; `active` shows "Synced".
   * Governing contract: docs/architecture/client-ui.md
   */
  syncAvailable: boolean;
  /** OUR channel/daemon/bridge socket is connected for THIS session right now — the only fact that
   *  flips the mutation gate. Requires per-session proof (a socket file, a daemon-loaded thread, a
   *  bridge `hello`), never a mere capability. */
  active: boolean;
  label?: string;
  command?: string;
  note?: string;
  reason?: string;
  /** What an actively-synced session accepts FROM the app. 'full' (default): prompts AND answers — the
   *  bridge can inject a live turn (e.g. Pi). 'answer-only': permission/question answers ONLY, no new-prompt
   *  inject (e.g. Claude hooks — there is no live-inject path, so the composer stays read-only while the
   *  permission/question cards remain actionable). Absent ⇒ 'full'. */
  input?: 'full' | 'answer-only';
  /**
   * Additive presence/ownership signals:
   *  If present and `active === true`, then `presence` must be `shared`.
   */
  presence?: SessionTerminalPresence;
  /**
   * Ownership hint:
   *  - `join`: a shared terminal is added while the app remains connected;
   *  - `handoff`: terminal ownership is handed off and app ownership is relinquished.
   */
  action?: SessionTerminalAction;
  /** `behind` means a proven private terminal missed an accepted app-side mutation. */
  behind?: boolean;
}

export interface SessionControlState {
  drive: SessionDriveControl;
  terminalSync: SessionTerminalSync;
}

/** One broker-process owner-projection revision. Sequence values compare only within one epoch. */
export interface SessionOwnerRevision {
  epoch: string;
  seq: number;
}

/** Session-level mutable-owner truth. This is display/discovery state, never socket authority. */
export interface SessionOwnerProjection {
  revision: SessionOwnerRevision;
  state: 'none' | 'drive' | 'terminal-sync';
}

/** Mutation authority of one authenticated Session Detail socket. */
export interface SessionConnectionAuthority {
  canMutate: boolean;
  prompt: 'none' | 'answer-only' | 'full';
}

/** Foreground action metadata for reusing the exact Drive owner the client observed. */
export interface SessionJoinExistingAction {
  ownerRevision: SessionOwnerRevision;
}

/**
 * Foreground action metadata: no Drive owner is running for a session this broker durably records
 * as app-created, so an authenticated foreground client may reopen Drive itself with
 * `mode=resume&reason=app-restore` — the attach the creating client's own stored preference
 * issues. The record lives on the broker, so every paired device sees the same answer; terminal
 * handoff revokes it. Socket-local and advisory: it grants no authority, and the attach it invites
 * is arbitrated like any other restore.
 */
export interface SessionRestoreDriveAction {
  reason: 'app-restore';
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export interface SessionInfo {
  /** Stable session id within the tool. */
  id: string;
  /** Stable conversation lineage id across native forks/continues when an adapter can provide one. */
  lineageId?: string;
  /** The uuid the LIVE driven conversation currently writes under when it differs from `id` (a
   *  single-owner-safety fork). Terminal-resume hints must cite THIS uuid or they point at a
   *  transcript missing the driven turns. */
  liveUuid?: string;
  /** Backend id, e.g. 'opencode' | 'pi'. */
  tool: string;
  /** Set by the broker (machine/tailnet name); undefined locally. */
  machine?: string;
  title: string;
  /** Metadata recovery is incomplete; retain a previously resolved display title. */
  titlePending?: boolean;
  slug?: string;
  cwd?: string;
  /** Native workspace name or broker project alias for this cwd group. Does not rename or move the real directory. */
  projectName?: string;
  /**
   * How this session came to exist, when it was NOT directly human-initiated (omitted = a normal
   * user-started session). `'subagent'` = spawned by a parent session (see {@link parentThreadId});
   * `'exec'` = automated/non-interactive runs (`codex exec`, agent-driven spawns, probe harnesses);
   * `'vscode'` = an IDE-extension session (human, but surfaced separately so clients can filter).
   * Clients hide `subagent`/`exec` by default — "hide auto sessions, show human-initiated ones".
   */
  origin?: 'subagent' | 'exec' | 'vscode';
  /** For origin 'subagent': the native id of the session that spawned this one (roster linkage). */
  parentThreadId?: string;
  /** The tool's OWN session/thread id when {@link id} is an encoded handle (e.g. codex ids are the
   *  base64url rollout path). Lets clients resolve {@link parentThreadId} → the parent's roster row. */
  nativeId?: string;
  /**
   * What the agent is doing right now (activity), independent of how you connect (that's
   * {@link attachMode}). `working` = a turn is actively running; `needs-input` = blocked on the
   * user (a pending permission/approval or interactive question — surface as a to-do);
   * `idle` = available, nothing running (merges the old idle + historical).
   */
  status: 'working' | 'needs-input' | 'idle';
  /**
   * Provenance of how this session was launched/created (e.g. app, terminal, IDE), separate from
   * capabilities that arrive only for active terminal sync sessions.
   */
  launchSurface?: SessionLaunchSurface;
  /** Best attach mode available for THIS session right now. */
  attachMode: AttachMode;
  model?: string;
  /** Current model (provider + id), for preselecting the model picker. */
  currentModel?: { providerID: string; modelID: string; label?: string; reasoningEffort?: string; variant?: string };
  /** Current agent/mode (e.g. 'build'), for preselecting the agent picker. */
  currentAgent?: string;
  /** Current permission mode, for preselecting the mode picker. */
  currentMode?: string;
  /** Speed the session runs at: an id from {@link ModelOption.serviceTiers}, or `default` for
   *  standard. Absent when the agent reports none. */
  currentServiceTier?: string;
  createdAt?: number;
  updatedAt?: number;
  /**
   * Optional adapter-provided instruction for mirroring this session live in the tool's own
   * terminal UI (the single-owner sync model). The UI renders it generically when present —
   * no per-tool conditionals. e.g. OpenCode supplies an `opencode attach …` command.
   */
  terminalSyncHint?: { label: string; command: string; note?: string };
  /** Explicit Observe+Drive and True Sync state. New UI should prefer this over attachMode. */
  control?: SessionControlState;
  /** Broker-derived session owner truth. Absence means unsupported/unknown; `none` is authoritative. */
  sessionOwner?: SessionOwnerProjection;
  /** Cosyncing-only visibility; absence means this broker does not support hiding. */
  appHidden?: boolean;
  /** An owning subagent ancestor is hidden; unhide that ancestor first. */
  appHiddenByAncestor?: boolean;
  /** Monotonic broker visibility revision, independent of native activity. */
  appVisibilityRevision?: number;
}

const SESSION_INFO_KEYS = new Set([
  'titlePending',
  'id', 'lineageId', 'liveUuid', 'tool', 'machine', 'title', 'slug', 'cwd',
  'projectName', 'origin', 'parentThreadId', 'nativeId', 'status', 'launchSurface',
  'attachMode', 'model', 'currentModel', 'currentAgent', 'currentMode', 'currentServiceTier', 'createdAt',
  'updatedAt', 'terminalSyncHint', 'control', 'sessionOwner',
  'appHidden', 'appHiddenByAncestor', 'appVisibilityRevision',
]);

function sessionRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalSessionString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function finiteOptionalSessionNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function validSessionCurrentModel(value: unknown): boolean {
  return value === undefined || (sessionRecord(value)
    && Object.keys(value).every((key) => [
      'providerID', 'modelID', 'label', 'reasoningEffort', 'variant',
    ].includes(key))
    && typeof value.providerID === 'string' && value.providerID.length > 0
    && typeof value.modelID === 'string' && value.modelID.length > 0
    && optionalSessionString(value.label)
    && optionalSessionString(value.reasoningEffort)
    && optionalSessionString(value.variant));
}

function validSessionTerminalSyncHint(value: unknown): boolean {
  return value === undefined || (sessionRecord(value)
    && Object.keys(value).every((key) => ['label', 'command', 'note'].includes(key))
    && typeof value.label === 'string'
    && typeof value.command === 'string'
    && optionalSessionString(value.note));
}

function validSessionControl(value: unknown): boolean {
  if (value === undefined) return true;
  if (!sessionRecord(value)
    || !Object.keys(value).every((key) => ['drive', 'terminalSync'].includes(key))) return false;
  const drive = value.drive;
  const sync = value.terminalSync;
  if (!sessionRecord(drive)
    || !Object.keys(drive).every((key) => [
      'state', 'supported', 'reason', 'handoffAvailable', 'takeoverAvailable', 'takeoverMode',
    ].includes(key))
    || !['observing', 'driving', 'unavailable', 'unknown'].includes(String(drive.state))
    || typeof drive.supported !== 'boolean'
    || !optionalSessionString(drive.reason)
    || (drive.handoffAvailable !== undefined && typeof drive.handoffAvailable !== 'boolean')
    || (drive.takeoverAvailable !== undefined && typeof drive.takeoverAvailable !== 'boolean')
    || (drive.takeoverMode !== undefined && !['live', 'resume', 'observe'].includes(String(drive.takeoverMode)))) return false;
  return sessionRecord(sync)
    && Object.keys(sync).every((key) => [
      'supported', 'syncAvailable', 'active', 'label', 'command', 'note', 'reason',
      'input', 'presence', 'action', 'behind',
    ].includes(key))
    && typeof sync.supported === 'boolean'
    && typeof sync.syncAvailable === 'boolean'
    && typeof sync.active === 'boolean'
    && optionalSessionString(sync.label)
    && optionalSessionString(sync.command)
    && optionalSessionString(sync.note)
    && optionalSessionString(sync.reason)
    && (sync.input === undefined || ['full', 'answer-only'].includes(String(sync.input)))
    && (sync.presence === undefined || ['shared', 'private', 'absent', 'unknown'].includes(String(sync.presence)))
    && (sync.action === undefined || ['join', 'handoff'].includes(String(sync.action)))
    && (sync.behind === undefined || typeof sync.behind === 'boolean')
    && (!sync.syncAvailable || sync.supported)
    && (!sync.active || (sync.supported && sync.syncAvailable && sync.presence === 'shared'));
}

function validSessionOwner(value: unknown): boolean {
  if (value === undefined) return true;
  if (!sessionRecord(value)
    || !Object.keys(value).every((key) => ['revision', 'state'].includes(key))
    || !['none', 'drive', 'terminal-sync'].includes(String(value.state))) return false;
  const revision = value.revision;
  return sessionRecord(revision)
    && Object.keys(revision).every((key) => ['epoch', 'seq'].includes(key))
    && typeof revision.epoch === 'string' && revision.epoch.length > 0
    && typeof revision.seq === 'number' && Number.isSafeInteger(revision.seq) && revision.seq >= 0;
}

/** Strict full-snapshot decoder for adapter-authored SessionInfo values.
 * Unknown or malformed fields reject the entire row instead of reaching a strict client frame. */
export function decodeSessionInfo(value: unknown): SessionInfo | undefined {
  if (!sessionRecord(value) || !Object.keys(value).every((key) => SESSION_INFO_KEYS.has(key))) return undefined;
  if (typeof value.id !== 'string' || value.id.length === 0
    || typeof value.tool !== 'string' || value.tool.length === 0
    || typeof value.title !== 'string'
    || !['working', 'needs-input', 'idle'].includes(String(value.status))
    || !['live', 'resume', 'observe'].includes(String(value.attachMode))) return undefined;
  if (value.titlePending !== undefined && typeof value.titlePending !== 'boolean') return undefined;
  for (const key of [
    'lineageId', 'liveUuid', 'machine', 'slug', 'cwd', 'projectName', 'parentThreadId',
    'nativeId', 'model', 'currentAgent', 'currentMode', 'currentServiceTier',
  ]) if (!optionalSessionString(value[key])) return undefined;
  if (value.origin !== undefined && !['subagent', 'exec', 'vscode'].includes(String(value.origin))) return undefined;
  if (value.launchSurface !== undefined && !['app', 'terminal', 'ide', 'unknown'].includes(String(value.launchSurface))) return undefined;
  if ((value.appHidden !== undefined && typeof value.appHidden !== 'boolean')
    || (value.appHiddenByAncestor !== undefined && typeof value.appHiddenByAncestor !== 'boolean')
    || (value.appVisibilityRevision !== undefined && (!Number.isSafeInteger(value.appVisibilityRevision) || Number(value.appVisibilityRevision) < 0))) return undefined;
  if (!finiteOptionalSessionNumber(value.createdAt) || !finiteOptionalSessionNumber(value.updatedAt)
    || !validSessionCurrentModel(value.currentModel)
    || !validSessionTerminalSyncHint(value.terminalSyncHint)
    || !validSessionControl(value.control)
    || !validSessionOwner(value.sessionOwner)) return undefined;
  return { ...value } as unknown as SessionInfo;
}

/**
 * An open connection to one session. The broker holds at most one of these per
 * (tool, session) — it is the single owner — and fans messages out to N clients.
 */
export interface SessionConnection {
  readonly info: SessionInfo;
  /** History reserves mutable tool result positions. Clients before revision 28 cannot
   *  reload missed completions in those positions and need a fresh attach snapshot. */
  readonly historyUsesToolSlots?: boolean;
  /** Native offsets back the paging index without retaining a copy of each message.
   * The broker can admit more positions within the same total byte budget. */
  readonly historyUsesNativeOffsets?: boolean;
  /** Attached product clients, independent of the broker's persistent message subscription.
   * Optional adapter lifecycle hook; zero suspends client-only observation work. */
  setClientCount?(count: number): void;
  /** True while the agent process this connection owns is running background work that ends
   * with that process, such as Claude background shell commands and agents. The broker keeps a
   * clientless owner open while it is true and disposes it normally once it turns false.
   * Omitted means the connection never holds such work. */
  hasLiveBackgroundWork?(): boolean;
  /** Register the broker's listener for changes to {@link hasLiveBackgroundWork}. */
  watchBackgroundWork?(listener: () => void): Unsubscribe;
  /** Replay prior conversation (history) as normalized messages. */
  getHistory(query?: HistoryQuery): Promise<AgentMessage[]>;
  /**
   * Read bounded current-state overlays that are not part of the native
   * transcript cursor (for example, Codex's live goal state).
   *
   * Compact history attach calls this separately so current state remains
   * authoritative without materializing the complete transcript.
   */
  getHistoryOverlays?(query?: HistoryQuery): Promise<AgentMessage[]>;
  /**
   * Cheap revision for the native source read by {@link getHistory}.
   *
   * `sourceId` changes when the backing source is replaced. `revision` changes
   * for every content change. Adapters may expose a monotone `appendPosition`
   * and stable `rewriteToken`; the broker can then keep serving an immutable
   * paging snapshot while the same source only appends. A shrink, replacement,
   * rewrite-token change, or non-monotone position fails closed.
   *
   * When unavailable, truncated backward paging fails closed instead of
   * repeatedly rereading an unbounded source or reusing a stale index.
   */
  getHistorySourceIdentity?():
    | Promise<HistorySourceIdentity | undefined>
    | HistorySourceIdentity
    | undefined;
  /**
   * Stream one history read into [sink], and return the identity of the SAME immutable prefix.
   *
   * {@link getHistory} and {@link getHistorySourceIdentity} are two separate observations of a
   * source that may be growing between them, so pairing their results is only ever a guess: an
   * ordinary append during the read makes the identity describe bytes the messages do not contain.
   * The broker cannot tell that apart from a rewrite, so it used to fail the page closed and mark
   * the connection unpageable — a normal Codex append could poison paging for the whole socket.
   *
   * An adapter that can capture a byte/row boundary once reads exactly through that boundary and
   * emits what is inside it, so later appends stay compatible with the snapshot while a rewrite,
   * compaction, or shrink still fails closed.
   *
   * The messages go to [sink] rather than into a returned array so the receiver's budget applies
   * DURING the read: `accept` returning false means stop reading and return a refusal. Adapters
   * that cannot capture a boundary omit the method; the broker then falls back to the two-probe
   * read and treats a source change as retriable rather than terminal.
   */
  captureHistorySnapshot?(sink: HistorySnapshotSink, query?: HistoryQuery):
    | Promise<HistorySnapshotCapture | HistorySnapshotRefusal | undefined>
    | HistorySnapshotCapture
    | HistorySnapshotRefusal
    | undefined;
  /** A rebuildable disk-backed snapshot. Opening an unchanged source must not
   * replay its transcript. Locations are normalized row ordinals, and only the
   * requested rows are decoded. This is an internal adapter capability; wire
   * paging and its opaque cursors are unchanged. */
  openHistorySnapshot?(): Promise<StoredHistorySnapshot | undefined>;
  /**
   * True when a row this connection streams live is keyed differently from the same row in
   * {@link getHistory} (for example streamed text keyed by a live turn counter, while history keys
   * it by the native entry id). A client merges rows by key, so an incremental history frame that
   * restates such a row shows it twice. The broker therefore refuses a `history-refresh` on this
   * connection with `NOT_SUPPORTED`; attach, reconnect and paging are unchanged. Omitted means a
   * live row and its history row share one key. The broker reads it for every request, so a
   * connection that can key most rows as history does may turn it on once it streams one it cannot.
   */
  readonly liveRowsRekeyedInHistory?: boolean;
  /** Subscribe to live messages; returns an unsubscribe fn. */
  subscribe(handler: AgentMessageHandler): Unsubscribe;
  /** Mutating input. The broker may call this only when `info.control` proves Drive ownership or
   *  active True Sync; Observe connections must reject or ignore it. */
  sendPrompt(input: PromptInput): Promise<void>;
  /** Mutating approval response; same ownership precondition as {@link sendPrompt}. */
  respondPermission(requestId: string, decision: PermissionDecision): Promise<void>;
  /** Answer a `question-request`. `answers` is one array of selected labels per question
   *  (custom free-text answers are passed as a label). The adapter owns the native transport:
   *  an RPC response or, for async questions, user input. Mutating; same ownership precondition
   *  as {@link sendPrompt}. */
  answerQuestion?(requestId: string, answers: string[][]): Promise<void>;
  /** Dismiss a `question-request` without answering. Mutating; same ownership precondition. */
  rejectQuestion?(requestId: string): Promise<void>;
  /** Deliver a user-uploaded file to the agent (native input or path-reference). Mutating. */
  sendFile?(file: FileInput): Promise<void>;
  /** Slash commands available for this session (built-in actions + tool/template commands). */
  listCommands?(): Promise<SlashCommand[]>;
  /** Models selectable for this session (for the model picker). */
  listModels?(): Promise<ModelOption[]>;
  /** Agents/modes selectable for this session, e.g. build/plan (for the agent picker). */
  listAgents?(): Promise<AgentOption[]>;
  /** Switch the session's active agent/mode (e.g. build → plan) so SUBSEQUENT turns run under it,
   *  without starting a turn. Only names the adapter advertised via {@link listAgents} are valid —
   *  the broker validates before calling. Mutating; same ownership precondition as
   *  {@link sendPrompt}. Adapters that can observe a native switch (e.g. from the tool's own TUI)
   *  reflect it back via a `metadata-update` with key `sessionInfo` and value `{currentAgent}`. */
  setAgent?(agent: string): Promise<void>;
  /** Permission/approval modes selectable for this session (for the mode picker). */
  listModes?(): Promise<ModeOption[]>;
  /** Currently-pending permission/question requests, replayed AFTER history on attach so a client
   *  joining an already-blocked session sees the box (not just the needs-input badge). The UI dedupes
   *  by requestId, so this is idempotent across reattach/resync. */
  getPending?(): Promise<AgentMessage[]> | AgentMessage[];
  /** True when a successful {@link getPending} can leave out a request that is still open, for
   *  example by answering an empty list for a read it could not complete. The broker still rebuilds
   *  its cards from the list, but never takes an omission as the request having been answered, so
   *  the request's attention event stays active. Leave it unset when every open request this
   *  connection surfaced is in the list until it is answered or withdrawn. */
  readonly pendingListMayOmitOpenRequests?: boolean;
  /** Run a slash command (built-in action → its endpoint; otherwise a turn-starting command). Mutating.
   *  May return a {@link CommandResult} with a `notice` for requester-facing feedback. */
  runCommand?(name: string, args?: string, input?: CommandInput): Promise<CommandResult | void>;
  /** Semantic plan lifecycle action from the app. Adapters may map this to a native plan-control
   *  channel; the broker has an explicit prompt fallback for adapters that only support text steering. */
  respondPlan?(input: PlanActionInput): Promise<void>;
  /**
   * Commit ownership a PROMOTING attach minted provisionally.
   *
   * Present only on a connection produced by a user-confirmed takeover of a
   * session the adapter did not already own. Such an attach proves it may drive
   * (the adapter's own barrier) but must not record durable Drive eligibility
   * until the broker has actually ADMITTED the connection as the session's
   * owner: the broker can still reject it — a superseded generation, an
   * incumbent that changed underneath, a hub shutting down — and closing a
   * connection does not undo eligibility the adapter already recorded. Were the
   * record made EAGERLY at attach, a rejected admission would therefore leave
   * the session marked drivable, and a later ORDINARY live attach would drive it
   * with no second confirmation anywhere in its path — precisely the state the
   * confirmation exists to prevent. So the record waits for admission.
   *
   * The broker calls this exactly once, after it has decided to admit the
   * connection and BEFORE it registers or exposes it, with no await between that
   * decision and this call. The order is load-bearing in both directions:
   * committing earlier would record ownership the broker may still refuse, and
   * committing after exposure would mean reading the answer too late — on the
   * replacement path the incumbent would already be retired, leaving the wrapper
   * now serving the session owning nothing.
   *
   * Returning false REFUSES the promotion; the adapter may do so if it learned
   * between the barrier and admission that it must not own the session after
   * all. The broker then closes the connection, leaves the incumbent (if any) in
   * place, and reports a conflict. Not calling it at all — because admission
   * failed — and closing the connection instead is the same rollback: the
   * adapter discards the provisional ownership. Idempotent.
   *
   * Until this returns true the connection is live but has NO write authority:
   * an adapter implementing this hook must refuse every mutation while ownership
   * is provisional, so that a refused promotion is guaranteed to have written
   * nothing. A rollback can un-record eligibility; it cannot unsend a prompt.
   */
  commitPromotion?(): boolean;
  close(): Promise<void>;
}

/** Bounded source probe used to validate one immutable history-page snapshot. */
export interface HistorySourceIdentity {
  /** Stable identity of the backing file/database/live history owner. */
  sourceId: string;
  /** Exact current source revision. */
  revision: string;
  /** Optional monotone append boundary (bytes, rows, or adapter generation). */
  appendPosition?: number;
  /** Optional token that changes on compaction, revert, or prefix rewrite. */
  rewriteToken?: string;
}

/**
 * The consumer a capture writes into, one message at a time.
 *
 * The receiver — the broker's paging cache — owns the only budget that matters, so it is the one
 * that decides when a capture has produced enough. Handing back a complete `AgentMessage[]` instead
 * meant the adapter had to build the whole transcript (and, file-backed, every parsed record behind
 * it) before any limit could run: the limits bounded what was retained, not what was constructed.
 */
export interface HistorySnapshotSink {
  /**
   * Opt in to compact native locations.
   *
   * A sink that sets this flag does not retain complete encoded messages. The
   * adapter must pass a non-negative safe-integer location for every accepted
   * message and return a matching {@link HistorySnapshotPageReader} with the
   * capture. Sinks without this flag keep the revision-6 streaming contract.
   */
  readonly acceptsLocations?: boolean;
  /**
   * Declare that this sink retains only a bounded newest window.
   *
   * Such a sink cannot overflow — it evicts — and that changes which of the
   * adapter's own ceilings still mean anything. A whole-source byte cap, a
   * per-record cap, and an enrichment cap exist so that INDEXING a source
   * cannot become unbounded work. A sink that keeps a fixed window makes the
   * read O(window) in memory whatever the source size, so refusing it outright
   * leaves a client with no history at all where a degraded one was available.
   *
   * An adapter honouring this flag must still bound the read; it may relax
   * exactly those ceilings whose only justification was bounding retention, and
   * should skip or evict rather than refuse wherever it can. Everything else —
   * one immutable prefix, identity, rewrite and compaction detection — is
   * unchanged, so the cursors such a read issues remain genuine.
   */
  readonly readsBoundedTailOnly?: boolean;
  /**
   * Take the next message of the captured prefix, in native order.
   *
   * Returns false when the receiver's budget is exhausted. The adapter must then stop reading and
   * return a {@link HistorySnapshotRefusal}; nothing already accepted is usable.
   */
  accept(message: AgentMessage, location?: number): boolean;
  /**
   * Give up every latest-wins state claim, because part of the source was not read.
   *
   * An adapter that skipped a record (see {@link HistorySnapshotCapture.skippedRecords}) MUST call
   * this after its final accepted message and before the capture returns. A skipped record never
   * reaches {@link accept}, so a newer
   * `task-list-state` / `goal-state` / `metadata-update` inside it cannot supersede the older value
   * the sink already holds — and that older value would then be replayed as CURRENT. The sink
   * cannot know which keys the unread bytes touched, so it fails closed on all of them.
   *
   * Only latest-wins STATE is affected. Transcript rows are positional and their absence is already
   * reported honestly by the skip count. Optional so a sink that retains no state can omit it;
   * calling it more than once is idempotent.
   */
  suppressStateAuthority?(): void;
}

/** Result of resolving compact native locations from one immutable prefix. */
export interface HistorySnapshotPageRead {
  /** Identity of the prefix the locations belong to. */
  identity: HistorySourceIdentity;
  /** Exactly one normalized message per requested location, in request order. */
  messages: AgentMessage[];
  /** Optional bounded-work evidence for deterministic adapter tests. */
  work?: {
    recordsRead: number;
    bytesRead: number;
  };
}

/**
 * Adapter-owned random-access reader paired with a compact history index.
 *
 * `retainedBytes` includes every offset, descriptor, and enrichment lookup the
 * reader keeps after construction. It excludes the native source itself.
 */
export interface HistorySnapshotPageReader {
  readonly retainedBytes: number;
  read(
    locations: readonly number[],
    query?: HistoryQuery,
  ):
    | Promise<HistorySnapshotPageRead | HistorySnapshotRefusal | undefined>
    | HistorySnapshotPageRead
    | HistorySnapshotRefusal
    | undefined;
}

/** Immutable view of an adapter's persisted normalized history. A successor
 * may reuse exactly `unchangedPrefix` rows of `previousVersion`; all other
 * version transitions require rebuilding the derived cursor index. */
export interface StoredHistorySnapshot {
  identity: HistorySourceIdentity;
  version: string;
  previousVersion?: string;
  unchangedPrefix: number;
  /** Persisted rows before mutable overlays; overlays replay even within the same version. */
  stableCount: number;
  count: number;
  reader: HistorySnapshotPageReader;
}

/** Identity of the exact prefix a capture wrote into the sink. */
export interface HistorySnapshotCapture {
  /** Identity of the captured prefix — never of a later state of the source. */
  identity: HistorySourceIdentity;
  /** Present only when the sink opted into compact native locations. */
  reader?: HistorySnapshotPageReader;
  /**
   * Records inside the captured prefix that were passed over unread.
   *
   * Only a {@link HistorySnapshotSink.readsBoundedTailOnly} sink can produce a non-zero count: an
   * adapter may skip a record too large for a bounded window rather than refuse the whole source.
   * Reported so the broker's gap notice can say the window is the newest READABLE messages instead
   * of implying it is the newest messages — the skip is silent otherwise, and a silently incomplete
   * window is exactly the kind of claim this path exists to avoid. Absent means nothing was skipped.
   */
  skippedRecords?: number;
}

/**
 * An adapter's typed refusal to capture, distinct from "the source moved".
 *
 * A source that overflows a stated bound will overflow it again on the next request, so the broker
 * must report it as a resource limit rather than as something a retry can fix. Returning
 * `undefined` still means "could not read it this time" and stays retriable.
 */
export interface HistorySnapshotRefusal {
  refusal: 'resource-limit';
}

/** Whether an adapter answered a capture request with a typed refusal. */
export function isHistorySnapshotRefusal(
  value: HistorySnapshotCapture | HistorySnapshotRefusal | undefined,
): value is HistorySnapshotRefusal {
  return !!value && 'refusal' in value;
}

/* --------------------------------------------------------------------------
 * In-app updates
 *
 * One Updates screen drives two independent facts: this client installation and
 * each saved server. They are never one version, and an unequal pair is only a
 * problem when the shared contract policy says it is. Everything below keeps
 * three identities apart:
 *
 *   1. product/build identity  -- what is installed and what is running
 *   2. session contract identity -- revision, minima, surface, overlap window
 *   3. updater formats        -- management contract, helper, job schema
 *
 * Nothing here may branch on a particular product version. Release examples in
 * the specification (R0/R1/R2) are illustrative; the planner consumes typed
 * identities and the accepted signed release metadata instead.
 * -------------------------------------------------------------------------- */

/**
 * Version of the update-management surface, deliberately separate from
 * {@link BROKER_CONTRACT_REVISION}.
 *
 * The recovery surface has to stay reachable when ordinary session drive is
 * incompatible -- that is the whole point of being able to fix a server you can
 * no longer drive -- so its shapes may not move with the session overlap window.
 * A server that predates this number entirely reports
 * {@link UpdateCapabilityState.unsupported}, never a permission or connectivity
 * failure the user would waste time retrying.
 */
export const UPDATE_MANAGEMENT_CONTRACT_VERSION = 1 as const;

/** Default lifetime of a reviewed plan. Apply revalidates inside it as well. */
export const UPDATE_PLAN_DEFAULT_TTL_MS = 15 * 60 * 1000;

/** Bounded default for concurrent saved-server discovery probes. */
export const UPDATE_DISCOVERY_DEFAULT_CONCURRENCY = 3;

/** Components a coordinated operation can commit. Kept tiny on purpose. */
export const UPDATE_COMPONENTS = ['client', 'broker'] as const;
export type UpdateComponent = (typeof UPDATE_COMPONENTS)[number];

/**
 * Who owns the files a component is installed from.
 *
 * Acquisition, not location: an npm broker and an installer broker can sit in the
 * same home directory and mean completely different things. Replacing files a
 * package manager owns makes that manager's record of the machine permanently
 * false, so `package-manager` gets guidance and never an in-app commit. `unknown`
 * is the honest default when ownership cannot be proven, and it blocks the
 * component rather than the whole operation.
 */
export const UPDATE_INSTALL_OWNERSHIPS = [
  'cosyncing-installer',
  'package-manager',
  'source',
  'store-managed',
  'unknown',
] as const;
export type UpdateInstallOwnership = (typeof UPDATE_INSTALL_OWNERSHIPS)[number];

/** Job schema and runner/helper formats evolve apart from product semver. */
export const UPDATE_JOB_SCHEMA_VERSION = 1 as const;

/** Durable host job state machine. `partial` is an aggregate result, never a host phase. */
export const UPDATE_JOB_PHASES = [
  'accepted',
  'preparing',
  'ready',
  'applying',
  'verifying',
  'succeeded',
  'failed',
  'rolled_back',
  'needs_attention',
  'cancelled',
] as const;
export type UpdateJobPhase = (typeof UPDATE_JOB_PHASES)[number];

/** Terminal phases. A job in one of these is never resumed, only reported. */
export const UPDATE_JOB_TERMINAL_PHASES: readonly UpdateJobPhase[] = Object.freeze([
  'succeeded',
  'failed',
  'rolled_back',
  'needs_attention',
  'cancelled',
]);

export function isUpdateJobTerminal(phase: UpdateJobPhase): boolean {
  return UPDATE_JOB_TERMINAL_PHASES.includes(phase);
}

/** What a component went through, reported per component rather than as one percentage. */
export const UPDATE_COMPONENT_OUTCOMES = [
  'pending',
  'prepared',
  'committed',
  'verified',
  'current',
  'skipped',
  'failed',
  'cancelled',
  'needs_attention',
] as const;
export type UpdateComponentOutcome = (typeof UPDATE_COMPONENT_OUTCOMES)[number];

/** Progress stages the coordinator may show. No stage implies a percentage. */
export const UPDATE_STAGES = [
  'discovering',
  'downloading',
  'verifying',
  'waiting-for-exit',
  'replacing',
  'restarting',
  'reconnecting',
  'opening-app',
] as const;
export type UpdateStage = (typeof UPDATE_STAGES)[number];

/** Why a component cannot be checked, planned, or applied. Distinct on purpose. */
export const UPDATE_BLOCKER_CODES = [
  'unsupported-platform',
  'ownership-unproven',
  'package-manager-owned',
  'source-build',
  'store-managed',
  'helper-missing',
  'helper-too-old',
  'management-contract-too-old',
  'runtime-below-floor',
  'insufficient-space',
  'permission-required',
  'grant-revoked',
  'identity-mismatch',
  'target-moved',
  'release-metadata-absent',
  'contract-metadata-absent',
  'no-safe-intermediate',
  'bridge-release-required',
  'compatibility-unconfirmed',
  'in-progress',
  'plan-stale',
  'busy-state-unknown',
  'desktop-out-of-scope',
  'unknown-future-schema',
] as const;
export type UpdateBlockerCode = (typeof UPDATE_BLOCKER_CODES)[number];

/** Extra acknowledgement a plan needs before it may run. Never inferred silently. */
export const UPDATE_ACKNOWLEDGEMENTS = [
  'app-will-close',
  'server-will-disconnect',
  'unselected-servers-unusable',
  'compatibility-unconfirmed',
  'other-clients-will-be-excluded',
  'interruption-during-work',
] as const;
export type UpdateAcknowledgement = (typeof UPDATE_ACKNOWLEDGEMENTS)[number];

/** A build identity as observed, with installed and running kept apart. */
export interface UpdateBuildIdentity {
  /** Product version, e.g. the release stamp. Absent when the build is unstamped. */
  version?: string;
  /** Release/build identity from build metadata; distinguishes two same-version builds. */
  buildId?: string;
  /** Release/tag identity this build came from, when it can prove one. */
  releaseId?: string;
}

export interface UpdateContractAdvert {
  revision: number;
  /** Client advert: oldest broker it may drive. Broker advert: newest client minimum. */
  minimumPeerRevision: number;
  surfaceHash?: string;
}

/** Sanitized per-component inventory row. Safe to show a remote peer. */
export interface UpdateComponentInventory {
  component: UpdateComponent;
  platform: string;
  arch: string;
  ownership: UpdateInstallOwnership;
  running: UpdateBuildIdentity;
  /** Present only when the on-disk build differs from the running one. */
  installed?: UpdateBuildIdentity;
  contract?: UpdateContractAdvert;
  /** Absent on a server that predates the management surface entirely. */
  updateManagementVersion?: number;
  /** Signed candidate already cached from the last channel check, if any. */
  available?: UpdateBuildIdentity;
  /** When this host last completed a successful channel check. */
  lastChannelCheckAt?: string;
  requiresRestart: boolean;
  canCheck: boolean;
  canPlan: boolean;
  canApply: boolean;
  canCancel: boolean;
  /** Typed reasons for every false flag above; never a bare boolean mystery. */
  blockers: UpdateBlocker[];
  /** Job currently owning this component, when there is one. */
  activeJobId?: string;
}

export interface UpdateBlocker {
  code: UpdateBlockerCode;
  /** Stable, user-presentable detail naming the affected component. */
  detail: string;
  component?: UpdateComponent;
  /** Guidance text for the specific supported manual path. */
  guidance?: string;
}

/** Sanitized host inventory as served by `GET /api/broker/updates`. */
export interface UpdateInventory {
  schemaVersion: typeof UPDATE_JOB_SCHEMA_VERSION;
  installationId: string;
  /** Monotonic installation generation; a plan bound to an older one is stale. */
  installationGeneration: number;
  updateManagementVersion?: number;
  components: UpdateComponentInventory[];
  /** Running agent turns, launches and approvals the caller must weigh. */
  busy: UpdateBusyState;
  checkedAt: string;
}

/** Narrow maintenance readiness. Unknown defaults to keeping work running. */
export interface UpdateBusyState {
  state: 'idle' | 'busy' | 'unknown';
  activeTurns: number;
  activeLaunches: number;
  pendingApprovals: number;
  observedAt: string;
}

export interface UpdateCheckResponse {
  schemaVersion: typeof UPDATE_JOB_SCHEMA_VERSION;
  status: 'current' | 'update-available' | 'unknown';
  detailCode: string;
  components: Array<{
    component: UpdateComponent;
    running: UpdateBuildIdentity;
    available?: UpdateBuildIdentity;
    /** Channel check time. A fresh feed never makes an old server observation current. */
    releaseCheckedAt: string;
    /** When this host's own running version was last proven, if ever. */
    versionObservedAt?: string;
  }>;
}

/** Explicit component selection. A request names components, never a path, URL or command. */
export interface UpdatePlanRequest {
  /** Immutable release the caller discovered; the broker resolves and validates its own. */
  releaseId: string;
  components: UpdateComponent[];
  /** Expected broker build identity, so a moved target is a conflict rather than a surprise. */
  expected: UpdateBuildIdentity;
  /** Compatibility identity of the client that is asking, when it is one of the components. */
  clientContract?: UpdateContractAdvert;
  /** Acknowledgements the user has already given in this review. */
  acknowledgements?: UpdateAcknowledgement[];
}

export interface UpdatePlannedComponent {
  component: UpdateComponent;
  from: UpdateBuildIdentity;
  to: UpdateBuildIdentity;
  /** Position in the commit order. Lower runs first. */
  order: number;
  impacts: UpdateAcknowledgement[];
  /** Bytes the prepared download needs, when the release metadata states it. */
  downloadBytes?: number;
  /** Set when this component will not change; it is reported, not hidden. */
  noOp?: boolean;
}

export interface UpdatePlan {
  schemaVersion: typeof UPDATE_JOB_SCHEMA_VERSION;
  planId: string;
  /** Immutable release every artifact identity in this plan was taken from. */
  releaseId: string;
  installationId: string;
  installationGeneration: number;
  expiresAt: string;
  components: UpdatePlannedComponent[];
  /** Commit order. The coordinator may not reorder it. */
  order: UpdateComponent[];
  requiredAcknowledgements: UpdateAcknowledgement[];
  /** Acknowledgements still missing for this plan to be executable. */
  outstandingAcknowledgements: UpdateAcknowledgement[];
  blockers: UpdateBlocker[];
  /** Components the caller selected that will not change, with the reason. */
  excluded: Array<{ component: UpdateComponent; reason: UpdateBlocker }>;
  /** Pairwise contract verdicts behind the ordering decision. Null when no
   * actionable component carried enough contract identity to evaluate a pair. */
  compatibility: UpdateCompatibilityReport | null;
  updateManagementVersion: number;
}

/** One evaluated pair from the shared policy, kept as data so the UI can explain itself. */
export interface UpdateCompatibilityPair {
  client: UpdateContractAdvert;
  broker: UpdateContractAdvert;
  status: BrokerClientCompatibilityStatus;
  readOnly: boolean;
  reason: string;
}

export interface UpdateCompatibilityReport {
  /** The pair the operation ends on. Must be usable or nothing may commit. */
  final: UpdateCompatibilityPair;
  /** Client updated against the still-current broker. Null when the client is not in scope. */
  clientFirst: UpdateCompatibilityPair | null;
  /** Current client against the updated broker. Null when the broker is not in scope. */
  brokerFirst: UpdateCompatibilityPair | null;
  /** Saved servers the user did not select, checked against the candidate client. */
  unselectedServers: Array<{
    installationId: string;
    label: string;
    status: BrokerClientCompatibilityStatus | 'unknown';
    lastSeenAt?: string;
  }>;
}

export interface UpdateJobSubmission {
  planId: string;
  /** Scoped to the authenticated principal and installation; reuse with other content conflicts. */
  idempotencyKey: string;
}

export interface UpdateJobComponentState {
  component: UpdateComponent;
  outcome: UpdateComponentOutcome;
  stage?: UpdateStage;
  detailCode: string;
  /** Independently true per component: an updated broker stays updated after a client failure. */
  actual: UpdateBuildIdentity;
}

/** Durable host job. Readable after the broker restarted, from journal plus real state. */
export interface UpdateJob {
  schemaVersion: typeof UPDATE_JOB_SCHEMA_VERSION;
  jobId: string;
  planId: string;
  releaseId: string;
  installationId: string;
  installationGeneration: number;
  phase: UpdateJobPhase;
  /** Monotonic per job; a client may detect a gap it has to re-read around. */
  sequence: number;
  createdAt: string;
  updatedAt: string;
  /** Accepted apply, recorded durably and independently idempotent. */
  applyAcceptedAt?: string;
  runner?: { identity: string; leaseExpiresAt?: string };
  components: UpdateJobComponentState[];
  /** Aggregate result: `partial` when components ended differently. */
  result?: 'complete' | 'partial' | 'failed' | 'cancelled' | 'needs-attention';
  events: Array<{ at: string; phase: UpdateJobPhase; detailCode: string }>;
}

export interface UpdateHistoryEntry {
  jobId: string;
  releaseId: string;
  finishedAt: string;
  result: NonNullable<UpdateJob['result']>;
  components: Array<{ component: UpdateComponent; outcome: UpdateComponentOutcome; version?: string }>;
  /** Sanitized detail codes only. No credentials, paths, or command lines. */
  detailCodes: string[];
}

/** Apply-phase request. Idempotent, and bound to the same reviewed effects as the plan. */
export interface UpdateApplyRequest {
  idempotencyKey: string;
}

/** Typed failures every surface must be able to distinguish from one another. */
export const UPDATE_ERROR_CODES = [
  'UPDATE_PERMISSION_REQUIRED',
  'UPDATE_GRANT_REVOKED',
  'UPDATE_CAPABILITY_UNSUPPORTED',
  'UPDATE_PLAN_INVALID',
  'UPDATE_PLAN_STALE',
  'UPDATE_PLAN_EXPIRED',
  'UPDATE_TARGET_MOVED',
  'UPDATE_IN_PROGRESS',
  'UPDATE_JOB_NOT_FOUND',
  'UPDATE_IDEMPOTENCY_CONFLICT',
  'UPDATE_ACKNOWLEDGEMENT_REQUIRED',
  'UPDATE_BRIDGE_REQUIRED',
  'UPDATE_RUNTIME_PREREQUISITE_UNMET',
  'UPDATE_UNKNOWN_JOB_SCHEMA',
] as const;
export type UpdateErrorCode = (typeof UPDATE_ERROR_CODES)[number];

/** server-routes-v1: a credential-free, origin-bound Ed25519 challenge. */
export interface ServerRouteIdentityProof {
  version: 1;
  nonce: string;
  origin: string;
  identityPublicKey: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

/** Side-effect-free authenticated HTTP/WS readiness. No session is attached. */
export interface ServerRouteConnectionCheck {
  capability: 'server-routes-v1';
  identityPublicKey: string;
  principalId: string;
  authGeneration: number;
  contract: typeof BROKER_CONTRACT;
}

/** storage-v1 wire types. Bytes are null whenever measurement is unavailable. */
export type StorageCategoryId = 'rebuildable' | 'staging' | 'stored-files' | 'protected';
export interface StorageCategoryMeasurement {
  id: StorageCategoryId;
  bytes: number | null;
  itemCount: number;
  eligibleCount: number;
  eligibleBytes: number | null;
  quality: 'measured' | 'logical-estimate' | 'partial' | 'unavailable';
}
export interface StorageInventory {
  capability: 'storage-v1';
  inventoryId: string;
  serverIdentity: string;
  measuredAt: number;
  status: 'complete' | 'partial';
  categories: StorageCategoryMeasurement[];
  actions: Array<'cache' | 'stored-files'>;
}
export interface StorageReviewItem {
  id: string;
  version: string;
  category: StorageCategoryId;
  label: string;
  size: number | null;
  createdAt: number;
  tool?: string;
  sessionId?: string;
  eligible: boolean;
  reason?: string;
}
export interface StorageCleanupPlan {
  planId: string;
  inventoryId: string;
  expiresAt: number;
  itemCount: number;
  affectedSessions: number;
  logicalBytes: number | null;
  reclaimableBytes: number | null;
  skippedCount: number;
}
export type StorageCleanupOutcome = 'REMOVED' | 'REFERENCE_REMOVED' | 'ALREADY_MISSING' | 'OBJECT_CHANGED' | 'IN_USE' | 'PERMISSION_CHANGED' | 'FAILED';
export const STORAGE_ERROR_CODES = [
  'INVENTORY_EXPIRED', 'PLAN_EXPIRED', 'PLAN_CONSUMED', 'IDEMPOTENCY_CONFLICT',
  'BUSY', 'STORAGE_UNAVAILABLE',
] as const;
export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];
export interface StorageCleanupItemResult {
  id: string;
  outcome: StorageCleanupOutcome;
  reclaimedBytes: number | null;
}
export interface StorageCleanupJob {
  jobId: string;
  planId: string;
  state: 'pending' | 'running' | 'completed' | 'partial' | 'canceled' | 'interrupted';
  total: number;
  processed: number;
  removed: number;
  missing: number;
  skipped: number;
  failed: number;
  reclaimedBytes: number | null;
  retainedUntil: number;
}
