/**
 * Broker-arbitrated Drive over one Kimi session THIS process created.
 *
 * Everything the observe connection does, this connection does too — the
 * bounded pull refresh, the cursor discipline, the transport generations, the
 * telemetry sidecar — and on top of it a narrow, enumerated set of writes.
 * Extending rather than forking is the point: a drive connection that read its
 * transcript differently from an observe connection would be a second Kimi
 * reader to keep correct.
 *
 * Three properties earn the right to write at all:
 *
 *  1. OWNERSHIP. Only sessions created through `KimiAdapter.createSession` in
 *     this process reach this class. Everything else — terminal-created, from
 *     a previous broker run, from another tool — is foreign and stays observe,
 *     because a session whose live owner is unknown must never gain a second
 *     writer.
 *  2. AN ALLOWLISTED DOOR. Writes go through {@link KimiDriveHttp}, which has
 *     eleven methods and no generic post.
 *  3. DIVERGENCE DETECTION. Ownership is an in-memory belief, and a terminal
 *     `kimi -S <id>` can silently falsify it at any moment: the CLI runs its
 *     own in-process event bus and journal (verified upstream), so its turns
 *     reach this connection through the REST re-fold and produce ZERO WS
 *     frames. When a user-role message appears that neither we nor the server
 *     can account for, this connection stops writing and says so — see
 *     {@link KimiDriveConnection.onWalkedRows}.
 *
 * Demotion is one-way and removes the session from the adapter's owned set, so
 * a diverged session cannot regain Drive by reattaching.
 */
import type {
  AgentMessage,
  CommandInput,
  CommandResult,
  FileInput,
  ModeOption,
  ModelOption,
  PermissionDecision,
  PromptInput,
  SessionInfo,
  SlashCommand,
} from '@cosyncing/adapter-api';
import { PRODUCT_IDENTITY } from '@cosyncing/adapter-api';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  KimiObserveConnection,
  type KimiObserveOptions,
  type KimiPendingSnapshot,
  type KimiTurnEnding,
  type KimiWalkKind,
} from './observe.ts';
import { KimiReadOnlyHttp } from './server.ts';
import {
  KIMI_SESSION_LOCKED_CODE,
  isKimiIdempotentWriteCode,
  isKimiWriteError,
  type KimiDriveHttp,
  type KimiPromptContentPart,
  type KimiPromptSubmissionBody,
  type KimiUploadedFileMeta,
} from './drive-http.ts';
import {
  KIMI_FOREIGN_WRITER_REASON,
  KIMI_PLAN_MODE,
  kimiDemotedControlState,
  mapKimiQuestionAnswers,
  type KimiMappedRow,
} from './mapping.ts';

// ── Constants ───────────────────────────────────────────────────────────────

/**
 * Prompts, echo ids, and correlation tokens this connection remembers.
 *
 * Each entry is one prompt the app sent through this connection. A user does
 * not send 256 prompts in a session without the older ones having long since
 * been echoed, fenced, and forgotten, so this is a leak bound, not a working
 * set. Oldest-first eviction is right for the same reason: the entry most
 * likely to be stale is the one submitted longest ago.
 */
export const KIMI_PROMPT_MEMORY_LIMIT = 256;

/**
 * User-message ids the divergence detector treats as accounted for.
 *
 * Sized well above the ids one attach's bounded history read can produce
 * (`KIMI_HISTORY_MAX_PAGES × KIMI_HISTORY_PAGE_SIZE` = 1000 native messages, of
 * which only the user-role ones land here), so a normal baseline never evicts
 * itself. An evicted id can at worst be re-suspected, which the confirmation
 * rule then has to prove all over again.
 */
export const KIMI_DIVERGENCE_ID_LIMIT = 1_024;

/**
 * Unexplained user messages tracked at once, in EITHER collection.
 *
 * One foreign writer produces one suspect per foreign prompt, and two or three
 * are already conclusive; a session generating dozens of unexplained prompts
 * has diverged whatever the exact count. Bounding this keeps a pathological
 * source from turning the detector into the leak it exists to prevent.
 *
 * ONE overflow rule for both collections, and it is DEMOTE rather than evict or
 * stop: the row that does not fit is the 65th prompt nobody can account for,
 * which is not a race. A bounded memory must never forgive what it cannot hold.
 */
export const KIMI_DIVERGENCE_SUSPECT_LIMIT = 64;

/**
 * Completed polls a suspect must survive before it is proof.
 *
 * Two, because ONE poll cannot distinguish a foreign write from REST simply
 * running ahead of the WS: the REST fold reads the journal from disk on every
 * request, while the server's own frames for the same turn are dispatched from
 * an in-process bus that may not have reached us yet. Surviving a second poll
 * with the stream demonstrably healthy and demonstrably silent is what turns
 * "we have not heard about this yet" into "the server never knew about this".
 */
export const KIMI_DIVERGENCE_CONFIRM_POLLS = 2;

/**
 * Interaction-reconciliation passes one invocation will spend.
 *
 * Coalescing alone does not end an incident whose stream keeps flapping: every
 * break landing during a pass buys another one, and two reads apiece against a
 * server that is already unwell is a loop this connection must not enter. Three
 * covers the case this exists for — a break, and one more during the reads it
 * triggered — with a pass to spare, and a stream that outruns it still has its
 * NEXT discontinuity to reconcile from.
 *
 * The ceiling and the reasoning mirror `KIMI_RESYNC_RECOVERY_PASS_MAX`
 * (`observe.ts`); it is a separate constant because it bounds a different
 * incident — two cheap card reads, not a deep force-loading walk.
 */
export const KIMI_INTERACTION_RECONCILE_PASS_MAX = 3;

/**
 * How long a CONTENT write waits for a stream that is down before refusing.
 *
 * Every write here depends on the socket for something the write itself cannot
 * carry: an approval card comes back over it, a foreign writer is detected
 * against it, and a turn's completion arrives on it. So a write with no stream
 * is not a write that merely runs unobserved — it is one whose consequences the
 * user cannot answer and this connection cannot police.
 *
 * Two seconds because this is a LOOPBACK handshake to a server the identity gate
 * has already spoken to, and because the cost of waiting longer lands on a user
 * who pressed send: a refusal they can retry beats a send button that hangs.
 * Shorter than `KIMI_LIVE_ATTACH_SOCKET_MS` (`implementation.ts`) for the same
 * reason — an attach is a background step, a prompt is not.
 */
export const KIMI_WRITE_STREAM_WAIT_MS = 2_000;

/** Said once, when driving stops. States the hazard, not the mechanism. */
export const KIMI_DIVERGENCE_MESSAGE =
  'Another program wrote to this Kimi session — most likely a terminal running `kimi -S`. '
  + 'cosyncing has stopped driving it and is now observing only: two writers on one Kimi session '
  + 'silently fork its history. Quit the other program and reopen this session to drive it again.';

/** Refusal text for every write attempted after demotion. */
export const KIMI_DEMOTED_REFUSAL =
  'this Kimi session is being written by another program, so cosyncing is observing it only';

/**
 * Refusal for every write attempted while a takeover is still PROVISIONAL —
 * after the adapter's barrier proved this connection may drive, and before the
 * broker admitted it as the session's owner.
 *
 * The two-phase promotion exists so that a refused admission leaves no trace,
 * and a write sent in this window is exactly the trace it was meant to prevent:
 * the connection would have prompted, answered a card or stopped a turn in a
 * session it then turns out it never owned, and no rollback can unsend that.
 * Ownership is not yet a fact here, so neither is authority.
 */
export const KIMI_UNCOMMITTED_PROMOTION_REFUSAL =
  'cosyncing has not finished taking over this Kimi session yet, so it will not write to it. '
  + 'Try again in a moment.';

/**
 * Refusal for a content write attempted with the safety stream down.
 *
 * Names the DEPENDENCY rather than the mechanism: the live stream is how an
 * approval request reaches the user and how a second writer is noticed, so a
 * write sent without it is a turn the user may not be able to answer and a
 * session this connection can no longer prove it owns alone. See
 * {@link KIMI_WRITE_STREAM_WAIT_MS}.
 */
export const KIMI_NO_STREAM_REFUSAL =
  'cosyncing is not connected to this Kimi session\'s live stream right now, so it will not send: '
  + 'approval requests arrive on that stream and it is also how cosyncing notices another program '
  + 'writing the same session. Try again in a moment.';

/**
 * Refusal while ANY prompt in this session is still unattributed.
 *
 * Deliberately silent about WHY the row is unattributed. A row first seen with
 * the stream down and a row first seen under a healthy stream are the same claim
 * from the user's side — cosyncing cannot yet prove it is the only writer — and
 * naming the outage would be plainly false for the healthy case, where the
 * stream is up and the row is simply unexplained.
 *
 * The connection is not claiming a foreign writer — it is claiming it cannot yet
 * rule one out, which is the state in which a second writer does its damage.
 */
export const KIMI_OPEN_PROVENANCE_REFUSAL =
  'cosyncing saw a prompt in this Kimi session that it cannot account for, and is re-verifying that '
  + 'nothing else is writing the session. It will not send until that settles, because two writers on '
  + 'one Kimi session silently fork its history.';

/** Notices the stop command returns to its requester. */
export const KIMI_STOP_NOTICE = 'Stopped the running turn.';
export const KIMI_STOP_ALREADY_DONE_NOTICE = 'The turn had already finished.';

/**
 * Envelope code for `GOAL_NOT_FOUND` (`protocol/error-codes.ts:104`): the goal
 * control asked about a goal that does not exist. A notice, not a failure —
 * the session is already in the state the command asked for.
 */
const KIMI_GOAL_NOT_FOUND_CODE = 40_914;

/**
 * Envelope code the profile route answers a goal create with when the session
 * already has a goal ("A goal already exists; use replace to start a new one",
 * captured on 0.43.1 and 2.9.1).
 */
const KIMI_GOAL_EXISTS_CODE = 40_913;

export const KIMI_GOAL_EXISTS_NOTICE = 'A goal is already set, so this one was not started. '
  + 'Use /goal clear first, then set the new goal.';

/**
 * The permission modes this server accepts, verbatim
 * (`promptPermissionModeSchema` — defined at
 * `agent-core-v2/src/app/sessionLegacy/sessionProtocol.ts:29`, re-exported
 * through `kap-server/src/protocol/rest-prompt.ts:29`).
 *
 * The broker validates a requested mode against {@link KimiDriveConnection.listModes}
 * before it reaches us; this list is the second gate, because a value that
 * slipped through would be rejected by the server as a schema violation and
 * cost the user their whole prompt rather than one ignored option.
 */
const KIMI_PERMISSION_MODES = Object.freeze(['manual', 'yolo', 'auto'] as const);

/**
 * The mode picker's options: the server's three approval modes, then plan mode.
 *
 * Static because the server's enum is closed and carries no labels on the
 * wire. The order, the labels and the categories follow Kimi's own permission
 * picker, which lists `manual`, `yolo`, `auto` from most to least asking
 * (`PERMISSION_OPTIONS` in the TUI; "Always Ask", "Ask When Needed", "Never
 * Ask" from 0.43 on). `yolo` runs tool actions without asking but still asks
 * questions (and, from 0.43, before risky actions), so it approves for the
 * user; `auto` asks nothing at all ("Fully autonomous" in 0.35.0, "Never Ask"
 * since), so it is the full-access one. `category` is the protocol's universal
 * grouping, so the client can describe each posture without knowing what Kimi
 * calls it.
 *
 * Plan mode is not an approval posture, so it is filed as `custom`, as the
 * Claude and Antigravity pickers file theirs. Kimi keeps it as a separate
 * switch beside the approval mode; the picker holds one choice, so choosing
 * Plan keeps the approval mode the session already has, and choosing an
 * approval mode also takes the session out of plan mode
 * ({@link KimiDriveConnection.applyModeChoice}).
 */
const KIMI_MODE_OPTIONS: readonly ModeOption[] = Object.freeze([
  { value: 'manual', label: 'Always ask', description: 'Kimi asks before every action except reading.', category: 'ask-permission' },
  { value: 'yolo', label: 'Ask when needed', description: 'Routine tool actions run without asking; Kimi still asks when it needs you.', category: 'approve-for-me' },
  { value: 'auto', label: 'Never ask', description: 'Everything runs and is decided without asking you.', category: 'full-access' },
  { value: KIMI_PLAN_MODE, label: 'Plan', description: 'Read-only planning: Kimi writes a plan for your review before it edits files.', category: 'custom' },
] as const);

/**
 * The builtin commands this connection offers.
 *
 * `kind: 'action'` for both rather than `'prompt'`: each hits an endpoint
 * rather than being handed to the model as template text. A goal SET does
 * start a turn — the objective is its own kickoff prompt — but the command
 * itself is a lifecycle action, the same contract codex's `goal` uses (and
 * the client's goal chip gates on `kind: 'action'`).
 *
 * Compact, undo, and fork all exist upstream as sibling action suffixes on the
 * session route and are deliberately NOT here — each rewrites transcript
 * history, and an action that silently rewrote history would be worse than an
 * absent one. Goal and skill activation do NOT rewrite history, which is why
 * they are the commands that made it across that line.
 */
const KIMI_STOP_COMMAND: SlashCommand = {
  name: 'stop',
  description: 'Stop the running turn',
  kind: 'action',
};

const KIMI_GOAL_COMMAND: SlashCommand = {
  name: 'goal',
  description: 'Set a goal, or use pause, resume, or clear',
  kind: 'action',
};

export interface KimiDriveOptions extends KimiObserveOptions {
  /**
   * A model the create request asked for, applied to the FIRST prompt.
   *
   * The server ignores `agent_config` on create (verified: the handler never
   * reads it), so a session's model can only be set per prompt. Carrying the
   * request forward here is what makes "create with model X" mean anything at
   * all; it is cleared once spent, so later prompts use whatever the session
   * settled on rather than pinning the create-time choice forever.
   */
  pendingModel?: PromptInput['model'];
  /**
   * Told when this connection stops driving, so the adapter can drop the
   * session from its owned set.
   *
   * Injected rather than reached for: the connection must not hold the adapter,
   * or a connection could revive, re-own, or re-attach a session behind the
   * adapter's back.
   */
  onDemoted?: (sessionId: string, reason: string) => void;
  /**
   * Settles ownership a PROMOTING attach minted provisionally: `true` commits
   * it, `false` discards it.
   *
   * Present only for a takeover of a session the adapter did not already own.
   * The adapter proves this connection may drive before returning it, but the
   * broker can still refuse to admit it, and closing a connection cannot undo
   * eligibility already recorded — so the record waits for admission. Injected
   * as a callback for the same reason {@link onDemoted} is: the connection must
   * never hold the adapter.
   */
  settlePromotion?: (commit: boolean) => boolean;
  /**
   * Told when the create-time model request has actually been SPENT — on the
   * first successful prompt — so the adapter can forget it.
   *
   * Same injection discipline as {@link onDemoted}, and for the same reason: the
   * connection must not hold the adapter. It exists because handing a connection
   * out is not spending anything. A connection that closed before its first
   * prompt (a client that opened the session and backed out, a socket that died
   * during attach) took the user's create-time choice with it, and the next
   * attach then ran the first turn on the session default with no way to know
   * a model had ever been asked for.
   */
  onModelConsumed?: (sessionId: string) => void;
  /** Injected only by tests: the write gate's stream ceiling. See {@link KIMI_WRITE_STREAM_WAIT_MS}. */
  writeStreamWaitMs?: number;
}

/** One suspected foreign write, and the stream conditions it was observed under. */
interface KimiDivergenceSuspect {
  /** The continuity mark at observation. A different one later means the stream had a hole. */
  mark: number;
  /** The server-liveness counter at observation. A different one later means the server was busy. */
  activity: number;
  /** Completed polls this suspect has survived. */
  polls: number;
  /**
   * Was this row first seen while the stream was NOT healthy, or interrupted by
   * a break since?
   *
   * Provenance changes what counts as an explanation. For a row observed under a
   * healthy, silent stream, "the view had a hole" is genuinely exculpatory — the
   * frame that would have accounted for it may have been in the hole. For a row
   * whose whole problem IS that the view had a hole, the same fact explains
   * nothing and must not forgive it.
   */
  unresolved?: boolean;
}

export class KimiDriveConnection extends KimiObserveConnection {
  private demoted = false;
  private readonly onDemoted?: (sessionId: string, reason: string) => void;

  /**
   * Settles provisional ownership from a promoting takeover, once.
   *
   * Cleared as soon as it runs, so commit and abandon are each idempotent and
   * cannot race each other: whichever of admission or close happens first is
   * the one that decides, and the second is a no-op.
   */
  private settlePromotion?: (commit: boolean) => boolean;

  /** `prompt_id`s submitted here that have not seen their terminal event. */
  private readonly pendingPrompts = new Set<string>();
  /**
   * EVERY `prompt_id` this connection submitted, with the stream it was
   * submitted on and the run ref it was paired to, if any. Bounded at
   * {@link KIMI_PROMPT_MEMORY_LIMIT} like the other prompt memories.
   *
   * The proof behind a `running` run-summary (see {@link pairDrivenRun}). Kept
   * apart from {@link pendingPrompts} because that fence is cleared by an idle
   * edge, and a real host sends the idle edge BEFORE the prompt's own terminal:
   * the pairing needs the prompt after its fence is gone.
   */
  private readonly drivenPrompts = new Map<string, { mark: number; ref?: string }>();
  /** `user_message_id`s this connection caused, so their echoes are never suspects. */
  private readonly sentUserMessageIds = new Set<string>();
  /**
   * Texts of prompts this connection submitted whose response carried NO
   * `user_message_id`, in submission order. Without the id the echo cannot be
   * correlated by identity, so the text is the only evidence left; each entry
   * adopts exactly one walked row ({@link adoptUncorrelatedEcho}) and is then
   * spent. Bounded at {@link KIMI_PROMPT_MEMORY_LIMIT} like the id memories.
   */
  private readonly uncorrelatedPromptTexts: string[] = [];
  /**
   * Echo evidence for ATTACHMENT-ONLY prompts this connection submitted whose
   * response carried no `user_message_id` — one entry per submission, the
   * attachment half of {@link uncorrelatedPromptTexts}.
   *
   * The submission's text part is EMPTY and folds to no row of its own, so
   * the echo is whatever the server made of the attachments:
   *
   *  - an uploaded FILE is materialized server-side and its content part is
   *    REPLACED by a plain text notice — `Attached file "<name>"
   *    (<media_type>, <size> bytes): <path> — open it with the Read tool`
   *    (upstream `promptMedia.ts` `buildAttachedFileNotice`) — which walks in
   *    as an ordinary `user-message` row. Everything up to the path is
   *    reconstructible from the upload answer's own meta, so that PREFIX is
   *    recorded and a walked row whose text starts with it is adopted.
   *  - an INLINE IMAGE echoes as a `file-artifact` row named from the
   *    rehydrated data URL's mime — `image.<ext>` — so that derived name is
   *    recorded and matched against the row's name. That echo also carries the
   *    EMPTY user row the artifact is linked to (`mapping.ts`,
   *    `userMessageKey`), which arrives first and is adopted by the same entry.
   *
   * Each entry adopts exactly one walked row and is then spent WHOLE ({@link
   * adoptUncorrelatedEcho}): every row of one prompt's echo shares one native
   * message id, which the adoption records, so the sibling rows are accounted
   * for by id — leaving the leftover evidence behind would let a later
   * FOREIGN attachment that happens to match be forgiven. Bounded at {@link
   * KIMI_PROMPT_MEMORY_LIMIT} like the id memories.
   */
  private readonly uncorrelatedEchoEvidence: Array<{ noticePrefixes: string[]; imageNames: string[] }> = [];
  /** `user_message_id` → the send's `clientMessageId`, stamped onto the echo row. */
  private readonly clientKeys = new Map<string, string>();
  private pendingModel?: PromptInput['model'];
  private readonly onModelConsumed?: (sessionId: string) => void;

  /** User-message ids that are accounted for: baselined by history, or already evaluated. */
  private readonly knownUserMessageIds = new Set<string>();
  private readonly suspects = new Map<string, KimiDivergenceSuspect>();
  /**
   * User rows this connection cannot attribute BECAUSE the stream was down,
   * each with the earliest {@link liveActivity} baseline it was held with.
   *
   * Held apart from {@link suspects} because they are a different claim. A
   * suspect is a row observed under a healthy, silent stream and is on its way
   * to a verdict; these are rows the detector never got to watch at all, and
   * nothing about them has been decided. They are not `known` — recording them
   * as accounted for is precisely the bug this set exists to undo — and they
   * leave here only for a verdict or for evidence, never for a timeout.
   *
   * The activity reading is the row's share of the explanation window. The
   * first healthy walk after a break ARMS these rows with the counter as it
   * stands at walk's end, and a frame that crossed that walk is already
   * counted in it — arming would make the suspect carry its own answer as its
   * baseline and confirm against it. Against the hold-time reading instead,
   * any server activity since the row was held is the server answering for
   * the row, whenever in the recovery it landed.
   *
   * Bounded at {@link KIMI_DIVERGENCE_SUSPECT_LIMIT}, and the overflow rule is
   * DEMOTE rather than evict: 64 prompts nobody can account for is not a race,
   * and a bounded memory must never forgive what it cannot hold.
   */
  private readonly unresolvedSuspects = new Map<string, number>();

  /** One interaction reconciliation at a time; see {@link reconcileInteractions}. */
  private reconciling = false;
  /**
   * A reconciliation asked for while one was already running.
   *
   * Held rather than dropped, exactly like {@link heldRefresh}: the request is
   * evidence that something changed after the running pass took its snapshot,
   * and the pass in flight cannot answer for it. See
   * {@link reconcileInteractions}.
   */
  private reconcileRequested = false;
  /**
   * Waiters for the NEXT socket `open`, drained by {@link onStreamRestored}.
   *
   * A list rather than a one-shot promise because the waits are not all
   * first-open waits: the attach waits for the first stream, and every later
   * content write waits for whichever stream is current. A first-open-only
   * promise resolves once and then answers instantly forever, which is the same
   * class of mistake as reading `socket !== undefined` for liveness.
   */
  private readonly streamOpenWaiters = new Set<(opened: boolean) => void>();
  private readonly writeStreamWaitMs: number;

  /** Submit POSTs whose response has not landed yet. See {@link refresh}. */
  private inFlightSubmits = 0;
  /** A refresh the fence above held. Exactly one runs when the fence lifts. */
  private heldRefresh = false;

  constructor(
    info: SessionInfo,
    http: KimiReadOnlyHttp,
    wsUrl: string,
    token: string | undefined,
    options: KimiDriveOptions = {},
  ) {
    super(info, http, wsUrl, token, options);
    if (options.pendingModel) this.pendingModel = options.pendingModel;
    if (options.onDemoted) this.onDemoted = options.onDemoted;
    if (options.settlePromotion) this.settlePromotion = options.settlePromotion;
    if (options.onModelConsumed) this.onModelConsumed = options.onModelConsumed;
    this.writeStreamWaitMs = options.writeStreamWaitMs && options.writeStreamWaitMs > 0
      ? options.writeStreamWaitMs
      : KIMI_WRITE_STREAM_WAIT_MS;
  }

  /**
   * Posture, not authority — and TRUE across an uncommitted promotion.
   *
   * A promoting connection has to behave like a driver during admission even
   * though it may not write: the foreign-writer detector must stay armed (a
   * competing writer appearing in this window is what makes the commit refuse),
   * and an approval card arriving in it must be captured answerable, because the
   * promotion it belongs to usually succeeds. Authority is gated at the write
   * door instead — see {@link assertWritable}, which refuses every mutation
   * until the broker commits.
   */
  protected override get driving(): boolean {
    return !this.demoted && !this.closed;
  }

  /** True once a foreign writer was proven. Exposed for deterministic tests, never for the broker. */
  get demotedToObserve(): boolean {
    return this.demoted;
  }

  /**
   * The user rows the detector currently counts as accounted for.
   *
   * Exposed for deterministic tests, never for the broker — same rule as
   * {@link demotedToObserve} and for a sharper reason: FORGIVENESS IS INVISIBLE
   * from the outside. A row wrongly recorded here can never be suspected again,
   * and nothing a caller can do afterwards distinguishes that from a row that
   * was correctly cleared, so the only way to prove the overflow rows were not
   * forgiven is to look at the set itself.
   */
  get accountedUserMessageIds(): ReadonlySet<string> {
    return this.knownUserMessageIds;
  }

  // ── Cold attach ───────────────────────────────────────────────────────────

  /**
   * Start the stream and wait, BOUNDED, for a socket to actually OPEN.
   *
   * The answer is the attach's verdict, not a status line: a live attach whose
   * socket never opened has no way to deliver an approval card and no way to
   * see a second writer, and the caller REFUSES the attach on `false` (see
   * `implementation.ts`). Returning such a connection is what let a client be
   * handed mutation authority over a session it could neither monitor nor
   * answer — poll-only is an honest posture for OBSERVE, where nothing can be
   * written, and a dishonest one for Drive.
   *
   * Still bounded, and still never a bare await: a server that accepts the TCP
   * connection and then says nothing must cost the attach a ceiling, not the
   * attach itself.
   */
  async waitForStream(timeoutMs: number): Promise<boolean> {
    this.start();
    return this.awaitStreamOpen(timeoutMs);
  }

  /**
   * Resolve once the stream is up, or `false` at the ceiling. Registers a
   * waiter that {@link onStreamRestored} drains and {@link close} settles, so a
   * caller cannot be left waiting on a connection that will never open one.
   */
  private awaitStreamOpen(timeoutMs: number): Promise<boolean> {
    if (this.socketLive) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = (opened: boolean): void => {
        if (settled) return;
        settled = true;
        this.streamOpenWaiters.delete(waiter);
        if (timer) clearTimeout(timer);
        resolve(opened);
      };
      timer = setTimeout(() => waiter(false), timeoutMs);
      this.streamOpenWaiters.add(waiter);
    });
  }

  /** Tell every waiter how it ended. Called on `open` (true) and on `close` (false). */
  private settleStreamWaiters(opened: boolean): void {
    for (const waiter of [...this.streamOpenWaiters]) waiter(opened);
  }

  // ── Writes ────────────────────────────────────────────────────────────────

  override async sendPrompt(input: PromptInput): Promise<void> {
    this.assertWritable();
    // Assembled BEFORE the submission body is built, so an attachment that
    // cannot be read refuses the prompt with zero session HTTP issued —
    // half-sending an attachment-bearing prompt as text-only would silently
    // drop the attachment the user was told about. An upload that then fails
    // leaves at most an orphaned, self-expiring blob in the server-global file
    // store; it touches no session's journal.
    const content = await this.assembleContent(input);
    // An explicit per-prompt model wins over the create-time request: the user
    // picked it just now, and the pending one is a default from earlier.
    const model = input.model ?? this.pendingModel;
    const permissionMode = await this.applyModeChoice(input.permissionMode);
    await this.submitBody({
      content,
      ...(model?.modelID ? { model: model.modelID } : {}),
      // Upstream `thinking` is a free string, not an enum, so the canonical
      // reasoning effort passes through as itself.
      ...(model?.reasoningEffort ? { thinking: model.reasoningEffort } : {}),
      ...(permissionMode ? { permission_mode: permissionMode } : {}),
      // A message sent while a turn runs steers that turn, as on the other
      // agents, rather than waiting for it to end (KAP servers only; see
      // `KimiDriveHttp.submitPrompt`).
    }, { text: input.text, ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}), steer: true });
  }

  /** Legacy standalone attachment: the same pipeline, with no text of its own. */
  async sendFile(file: FileInput): Promise<void> {
    await this.sendPrompt({ text: '', files: [file] });
  }

  /**
   * Text, image, and file parts for one prompt, in that order.
   *
   * Images go INLINE as base64 content parts (`imageContentSchema`); files are
   * too large for that contract, so each is uploaded to the server's file store
   * first and rides the prompt as a `file` part naming the returned `file_id`
   * (`fileContentSchema`).
   *
   * An image-mime entry in `files` goes inline too. The Flutter client has no
   * `images` wire field, so an image attached in the app ARRIVES as a file
   * entry — and whether the server presents an image-mime `file` part to the
   * model as vision input is unverified, while the `image` part is the
   * contract upstream's own vision path uses. The bytes are already in hand
   * from the staging read, so the detour through the file store buys nothing.
   */
  private async assembleContent(input: PromptInput): Promise<KimiPromptContentPart[]> {
    const parts: KimiPromptContentPart[] = [{ type: 'text', text: input.text }];
    for (const image of input.images ?? []) {
      parts.push({
        type: 'image',
        source: { kind: 'base64', media_type: image.mimeType, data: image.data },
      });
    }
    for (const file of input.files ?? []) {
      parts.push(file.mimeType.trim().toLowerCase().startsWith('image/')
        ? inlineImageAttachment(this.info.cwd, file)
        : await this.uploadAttachment(file));
    }
    return parts;
  }

  /**
   * Upload one attachment's bytes and turn the answer into a `file` part.
   *
   * The bytes are read and validated BEFORE any HTTP, so a refused attachment
   * costs the transport nothing. The upload itself IS a content write — it is
   * half of sending this prompt, and a prompt this connection may not send is
   * an upload it may not make either.
   */
  private async uploadAttachment(file: FileInput): Promise<KimiPromptContentPart> {
    const bytes = readAttachmentBytes(this.info.cwd, file);
    const outcome = await this.withContentWrite((drive) =>
      drive.uploadFile({ name: file.name, mediaType: file.mimeType, bytes }));
    const meta = outcome.data as Partial<KimiUploadedFileMeta> | undefined;
    // An upload without a usable id is no upload at all: referencing it would
    // send a file part the server resolves to FILE_NOT_FOUND mid-prompt.
    if (typeof meta?.id !== 'string' || !meta.id) {
      throw new Error('the Kimi server accepted the upload but returned no file id');
    }
    return {
      type: 'file',
      file_id: meta.id,
      name: typeof meta.name === 'string' && meta.name ? meta.name : file.name,
      media_type: typeof meta.media_type === 'string' && meta.media_type ? meta.media_type : file.mimeType,
      size: typeof meta.size === 'number' && meta.size >= 0 ? meta.size : bytes.length,
    };
  }

  /**
   * Submit an assembled prompt body: the submission fence, the content-write
   * door, and the echo-correlation bookkeeping, shared by {@link sendPrompt}
   * and a goal-setting command — both enqueue a user row this connection must
   * be able to correlate.
   *
   * `echo.text` is the text the server will fold into the user row; it is the
   * fallback correlation evidence when the submit response carries no
   * `user_message_id` ({@link adoptUncorrelatedEcho}). For an attachment-only
   * prompt the text is empty and folds to no row of its own, so the evidence
   * derivable from the attachments in `body` is remembered instead ({@link
   * uncorrelatedEchoEvidence}).
   *
   * `echo.steer` asks a KAP server to move the prompt into a running turn
   * ({@link KimiDriveHttp.submitPrompt}). Only a typed message asks: a goal
   * kickoff waits for its own turn.
   */
  private async submitBody(
    body: KimiPromptSubmissionBody,
    echo: { text: string; clientMessageId?: string; steer?: boolean },
  ): Promise<void> {
    // THE SUBMISSION FENCE opens INSIDE the write's own frame, one statement
    // before the POST leaves. Upstream can publish `prompt.completed` for a turn
    // it blocked or failed BEFORE this request's response is written
    // (`promptService.ts:141-148` races the launch against the completion, and
    // `:274-278` completes a hook-blocked prompt inside that race, all before
    // `routes/prompts.ts:285` sends the reply). That event is a refresh trigger,
    // and a refresh landing here would walk the user row this very call is about
    // to learn the id of — delivering it with no `clientKey`, so the client's
    // optimistic bubble never converges and the row shows twice, and briefly
    // showing our own echo to the detector as a prompt nobody sent.
    //
    // Raised in the callback rather than before the door because a REFUSED write
    // never runs the callback: a door that turned the prompt away would otherwise
    // leave the fence standing over a POST that never happened, holding every
    // transcript walk on this connection until another submit closed it.
    let fenced = false;
    // The stream this POST leaves on, read in the POST's own frame: the only
    // frames that can prove the resulting turn ran LIVE arrive on it, with no
    // break between (see {@link pairDrivenRun}).
    let dispatchMark = 0;
    let outcome;
    try {
      outcome = await this.withContentWrite((drive) => {
        this.inFlightSubmits += 1;
        fenced = true;
        dispatchMark = this.streamMark;
        return drive.submitPrompt(this.info.id, body, { steer: echo.steer === true });
      });
    } catch (error) {
      if (fenced) this.endSubmission();
      throw error;
    }
    // Cleared only on SUCCESS: a submit that threw never applied the model, and
    // dropping it there would silently lose the create-time choice.
    //
    // The adapter's copy is dropped HERE too, at the moment the request is
    // actually spent, rather than when this connection was handed out. Both
    // halves move together on purpose: a session whose connection still holds
    // the request while the adapter has forgotten it (or the reverse) is a
    // create-time model that applies to one attach and not the next. This fires
    // for a prompt that carried an EXPLICIT model as well — the user chose
    // something else for the session's first turn, so the create-time default
    // has been answered and pinning it onto turn two is the bug the clearing
    // exists to prevent.
    this.pendingModel = undefined;
    this.onModelConsumed?.(this.info.id);
    const data = (outcome.data ?? {}) as { prompt_id?: unknown; user_message_id?: unknown };
    if (typeof data.prompt_id === 'string' && data.prompt_id) {
      boundedAdd(this.pendingPrompts, data.prompt_id, KIMI_PROMPT_MEMORY_LIMIT);
      this.noteDrivenPrompt(data.prompt_id, dispatchMark);
    }
    if (typeof data.user_message_id === 'string' && data.user_message_id) {
      boundedAdd(this.sentUserMessageIds, data.user_message_id, KIMI_PROMPT_MEMORY_LIMIT);
      // Accounted for by construction, so the echo can never look foreign.
      boundedAdd(this.knownUserMessageIds, data.user_message_id, KIMI_DIVERGENCE_ID_LIMIT);
      // ...including retroactively. A submit whose response was slower than the
      // refresh that walked its row leaves that row sitting in the unresolved
      // set (or as a promoted suspect); the id arriving here is the evidence
      // that resolves it, and it resolves it at whatever point it lands.
      this.exonerate(data.user_message_id);
      if (echo.clientMessageId) {
        boundedSet(this.clientKeys, data.user_message_id, echo.clientMessageId, KIMI_PROMPT_MEMORY_LIMIT);
      }
    } else if (echo.text) {
      // DEFENSIVE ACCOUNTING. A response can come back without the id — the
      // prompt persisted server-side while the correlation was lost — and the
      // echo then walks in as a row nobody owns, which is exactly the false
      // "another program wrote here" this connection exists to prevent. The
      // TEXT is the only evidence left, so it is remembered and a walked user
      // row matching it is adopted as ours, one-for-one
      // ({@link adoptUncorrelatedEcho}).
      if (this.uncorrelatedPromptTexts.length >= KIMI_PROMPT_MEMORY_LIMIT) {
        this.uncorrelatedPromptTexts.shift();
      }
      this.uncorrelatedPromptTexts.push(echo.text);
    } else {
      // The ATTACHMENT-ONLY variant of the same accounting (`sendFile`
      // submits an empty text part). Exact text cannot adopt this echo — the
      // submitted text is empty, and the only row it folds to is an empty one
      // that no remembered text could match — but the server REWRITES each file
      // part into a text notice whose prefix up to the path is fully
      // reconstructible from the part itself (`buildAttachedFileNotice`,
      // upstream `promptMedia.ts`), and an inline image echoes as a
      // `file-artifact` row named from its mime. That evidence is remembered,
      // one entry per submission; see {@link uncorrelatedEchoEvidence} for
      // why an entry is spent whole. An empty text with NO attachments
      // records nothing: it echoes no row at all, so there is nothing to
      // adopt.
      const evidence = { noticePrefixes: [] as string[], imageNames: [] as string[] };
      for (const part of body.content) {
        if (part.type === 'file') {
          evidence.noticePrefixes.push(
            `Attached file "${part.name}" (${part.media_type}, ${part.size} bytes): `);
        } else if (part.type === 'image') {
          // The echo row is named from the rehydrated data URL's mime, which
          // is the media type sent here (`mapping.ts`): `image.png`, …
          evidence.imageNames.push(`image.${part.source.media_type.split('/')[1] ?? 'png'}`);
        }
      }
      if (evidence.noticePrefixes.length > 0 || evidence.imageNames.length > 0) {
        if (this.uncorrelatedEchoEvidence.length >= KIMI_PROMPT_MEMORY_LIMIT) {
          this.uncorrelatedEchoEvidence.shift();
        }
        this.uncorrelatedEchoEvidence.push(evidence);
      }
    }
    // Nothing synthetic is emitted here. The server writes the user-message row
    // itself and the refresh delivers it; a locally invented echo would be a
    // second row for one prompt the moment the real one arrived.
    //
    // The fence closes LAST, with the correlation recorded: the held refresh
    // that runs from here can no longer mistake this connection's own echo for
    // an uncorrelated row, which is the whole point of holding it.
    this.endSubmission();
  }

  override async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    if (decision === 'approve-rule') {
      throw new Error('Kimi does not support persistent approval rules through this connection');
    }
    // Built BEFORE the door, like every other content write's body: a refusal
    // must cost zero HTTP, and nothing may sit between the door's last check and
    // the POST.
    const body = decision === 'reject'
      ? { decision: 'rejected' as const }
      : decision === 'approve-session'
        // `'session'` is the only scope the schema accepts; it is what makes an
        // approval apply to later calls of the same tool in this session.
        ? { decision: 'approved' as const, scope: 'session' as const }
        : { decision: 'approved' as const };
    let claimed = false;
    let outcome;
    try {
      // 40902 means another client answered first. The card is already settled,
      // so this is the outcome the caller asked for, not a failure to report.
      outcome = await this.withContentWrite((drive) => {
        // Recorded IN THE WRITE'S OWN FRAME, one statement before the POST: the
        // resolution event can arrive while the request is still in flight, and
        // a resolution we caused must never be reported to the client as
        // somebody else's. A door refusal never runs this, so it leaves no claim
        // behind for a card this connection did not answer.
        this.selfResolvedRequests.add(requestId);
        claimed = true;
        return drive.resolveApproval(this.info.id, requestId, body);
      });
    } catch (error) {
      if (claimed) this.selfResolvedRequests.delete(requestId);
      throw error;
    }
    // ...but the claim above is then FALSE: the decision the server broadcasts
    // is the other client's, not ours. Releasing the claim is what makes the
    // resolution report as `'external'`, which is exactly what it was. Keeping
    // it would attribute a terminal user's reject to this user's approve — the
    // right outcome shown under the wrong hand.
    if (isKimiIdempotentWriteCode(outcome.code)) this.selfResolvedRequests.delete(requestId);
    // Settled either way — by us, or by whoever won the 40902 race — so the card
    // is no longer something a reconciliation could find missing and retract.
    this.openInteractions.delete(requestId);
  }

  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    this.assertWritable();
    const record = this.questionRecords.get(requestId);
    // Refused BEFORE any HTTP: without the native item and option ids there is
    // nothing to send but invented ones, and an invented option id is a wrong
    // answer delivered confidently.
    if (!record) {
      throw new Error(`kimi cannot answer question ${requestId}: its options are no longer known to this connection`);
    }
    // Translated BEFORE the transport is touched, and deliberately not inside
    // the call closure below. `mapKimiQuestionAnswers` is the fail-closed gate
    // for an unkeyable question and for a selection the native union cannot
    // express, and a refusal that had already resolved a write client would have
    // spent an identity round-trip on a call it was never going to make — so
    // "zero HTTP" would stop being literally true.
    const body = { answers: mapKimiQuestionAnswers(record, answers) };
    let claimed = false;
    try {
      await this.withContentWrite((drive) => {
        this.selfResolvedRequests.add(requestId);
        claimed = true;
        return drive.answerQuestion(this.info.id, requestId, body);
      });
    } catch (error) {
      if (claimed) this.selfResolvedRequests.delete(requestId);
      throw error;
    }
    this.questionRecords.delete(requestId);
    this.openInteractions.delete(requestId);
  }

  async rejectQuestion(requestId: string): Promise<void> {
    let claimed = false;
    try {
      // Dismiss reports success as envelope code 40909, which the write client
      // already classifies as an outcome rather than an error.
      await this.withContentWrite((drive) => {
        this.selfResolvedRequests.add(requestId);
        claimed = true;
        return drive.dismissQuestion(this.info.id, requestId);
      });
    } catch (error) {
      if (claimed) this.selfResolvedRequests.delete(requestId);
      throw error;
    }
    this.questionRecords.delete(requestId);
    this.openInteractions.delete(requestId);
  }

  async listCommands(): Promise<SlashCommand[]> {
    const builtins: SlashCommand[] = [KIMI_STOP_COMMAND, KIMI_GOAL_COMMAND];
    const skills = await this.listServerSkills();
    // A skill named like a builtin keeps the builtin: the builtin's behavior is
    // the one the client's affordances are wired to.
    const used = new Set(builtins.map((command) => command.name));
    return [...builtins, ...skills.filter((skill) => !used.has(skill.name))];
  }

  /**
   * The session's skill catalog as prompt-kind commands — the claude/codex
   * pattern: a skill IS a prompt template, and running one starts a turn.
   *
   * Degrades to nothing on any read failure: an older server has no skills
   * route, and a failed read must not cost the composer its whole slash menu —
   * the builtins still stand.
   */
  private async listServerSkills(): Promise<SlashCommand[]> {
    if (this.transportInvalid && !(await this.ensureTransport())) return [];
    const result = await this.transport.http.getJson<unknown>(
      `/api/v1/sessions/${encodeURIComponent(this.info.id)}/skills`,
    );
    if (!result.ok) {
      this.noteUnauthorized(result.reason);
      return [];
    }
    const items = (result.data as { skills?: unknown } | undefined)?.skills;
    if (!Array.isArray(items)) return [];
    const commands: SlashCommand[] = [];
    for (const item of items) {
      const name = (item as { name?: unknown } | undefined)?.name;
      if (typeof name !== 'string' || !name) continue;
      const description = (item as { description?: unknown }).description;
      commands.push({
        name,
        description: typeof description === 'string' && description ? description : `Use the Kimi skill ${name}`,
        kind: 'prompt',
      });
    }
    return commands;
  }

  async runCommand(name: string, args?: string, input?: CommandInput): Promise<CommandResult> {
    // `abort` is accepted as an alias for the same reason OpenCode accepts it:
    // it is what the stop affordance is called on several surfaces, and a
    // command that exists under one name and not the other is a broken button.
    if (name === 'stop' || name === 'abort') return this.runStopCommand();
    if (name === 'goal') return this.runGoalCommand(args, input);
    // Anything else advertised must be a server skill; activating one starts a
    // turn with a `skill_activation` origin row, which rewrites no history.
    const skills = await this.listServerSkills();
    if (skills.some((skill) => skill.name === name)) return this.runSkillActivation(name, args);
    throw new Error(`kimi has no '${name}' command`);
  }

  private async runStopCommand(): Promise<CommandResult> {
    this.assertWritable();
    // EXEMPT from the content-write gate, uniquely and deliberately. Every other
    // write ADDS something a user then has to be able to answer; this one takes
    // something back — it is the defensive write, the way out of a turn that is
    // running away. Refusing it because the safety stream is down would leave a
    // runaway turn running for exactly as long as the outage lasts, which is the
    // opposite of what the gate is protecting. `closed` and `demoted` still
    // refuse it (see `assertWritable`): a session with a proven second writer
    // must receive nothing at all, including an abort.
    const drive = await this.writeClient();
    const outcome = await this.write(() => drive.abortSession(this.info.id));
    if (isKimiIdempotentWriteCode(outcome.code)) return { notice: KIMI_STOP_ALREADY_DONE_NOTICE };
    // The session-level abort answers `{aborted:true}` unconditionally in
    // 0.35.0 — even when idle, where it is a no-op — so a `false` can only come
    // from a server that reports honestly. Reading the field rather than
    // assuming it keeps the notice correct if that ever changes.
    const aborted = (outcome.data as { aborted?: unknown } | undefined)?.aborted;
    return { notice: aborted === false ? KIMI_STOP_ALREADY_DONE_NOTICE : KIMI_STOP_NOTICE };
  }

  /**
   * The goal lifecycle, mirroring codex's argument contract:
   * `/goal <objective>` sets and starts, `pause`/`resume`/`clear` control.
   *
   * SET is what the TUI does as `createGoal` + `sendNormalUserInput`: the goal
   * is created through the profile route's `agent_config` dispatch, behind the
   * content gate, and the objective then goes out as an ordinary kickoff prompt
   * through the full content gate and submission fence. A prompt-body
   * `goal_objective` is not used: the server runs that prompt and creates no
   * goal. CONTROL goes through the same profile dispatch instead of a
   * prompt-body `goal_control`: the schema requires a content part, and a
   * pause or clear that enqueued a stray user message and started a turn would
   * be the opposite of braking.
   */
  private async runGoalCommand(args: string | undefined, input?: CommandInput): Promise<CommandResult> {
    this.assertWritable();
    const goalArgs = args?.trim() ?? '';
    if (!goalArgs) {
      // A bare /goal is a READ of the server's own snapshot, null when none.
      if (this.transportInvalid && !(await this.ensureTransport())) {
        throw new Error('the Kimi server could not be re-verified, so cosyncing will not read its goal');
      }
      const result = await this.transport.http.getJson<unknown>(
        `/api/v1/sessions/${encodeURIComponent(this.info.id)}/goal`,
      );
      if (!result.ok) {
        this.noteUnauthorized(result.reason);
        throw new Error('the Kimi server would not report this session\'s goal');
      }
      const goal = result.data as { objective?: unknown; status?: unknown } | null | undefined;
      return {
        notice: goal && typeof goal.objective === 'string'
          ? `Goal ${typeof goal.status === 'string' && goal.status ? goal.status : 'active'}: ${goal.objective}`
          : 'No goal is set. Use /goal <objective>, /goal pause, /goal resume, or /goal clear.',
      };
    }
    const subcommand = goalArgs.toLowerCase();
    if (subcommand === 'pause' || subcommand === 'resume' || subcommand === 'clear' || subcommand === 'cancel') {
      const control = subcommand === 'pause' ? 'pause' : subcommand === 'resume' ? 'resume' : 'cancel';
      const outcome = await this.writeGoalControl(control);
      if (outcome) return outcome;
      // Mirror the TUI (`tui/commands/goal.ts`): pausing or cancelling brakes
      // the in-flight turn too — upstream `pause` gates only FUTURE goal turns,
      // and the user who pauses means "stop working".
      if (control !== 'resume' && (this.info.status === 'working' || this.info.status === 'needs-input')) {
        const drive = await this.writeClient();
        await this.write(() => drive.abortSession(this.info.id));
      }
      return {
        notice: control === 'pause'
          ? 'Goal paused. Use /goal resume to continue.'
          : control === 'resume'
            ? 'Goal resumed — Kimi continues working toward it.'
            : 'Goal cleared.',
      };
    }
    const objective = /^set\s+/i.test(goalArgs) ? goalArgs.replace(/^set\s+/i, '').trim() : goalArgs;
    if (!objective) return { notice: 'Add an objective after /goal set.' };
    const model = input?.model ?? this.pendingModel;
    const permissionMode = await this.applyModeChoice(input?.permissionMode);
    try {
      await this.withContentWrite((drive) =>
        drive.controlGoal(this.info.id, { agent_config: { goal_objective: objective } }));
    } catch (error) {
      // The kickoff would run under the goal already set, so none is sent.
      if (isKimiWriteError(error) && error.code === KIMI_GOAL_EXISTS_CODE) return { notice: KIMI_GOAL_EXISTS_NOTICE };
      throw error;
    }
    await this.submitBody({
      content: [{ type: 'text', text: objective }],
      ...(model?.modelID ? { model: model.modelID } : {}),
      ...(model?.reasoningEffort ? { thinking: model.reasoningEffort } : {}),
      ...(permissionMode ? { permission_mode: permissionMode } : {}),
    }, { text: objective });
    return { notice: `Goal set: ${objective}` };
  }

  /**
   * One goal control write. Returns the NOTICE to short-circuit with when the
   * server reports there was no goal to control — the session is already in
   * the state asked for, which is not a failure.
   *
   * Gated like `stop` (write client + {@link assertWritable}, no content gate):
   * pause and cancel take work AWAY, the same defensive class as abort. Resume
   * is the odd one out — it restarts work — but the work it restarts is the
   * goal loop the user already started, and refusing it on a stream blip would
   * leave a paused goal unreachable for the outage's length.
   */
  private async writeGoalControl(control: 'pause' | 'resume' | 'cancel'): Promise<CommandResult | undefined> {
    const drive = await this.writeClient();
    try {
      await this.write(() => drive.controlGoal(this.info.id, { agent_config: { goal_control: control } }));
    } catch (error) {
      if (isKimiWriteError(error) && error.code === KIMI_GOAL_NOT_FOUND_CODE) {
        return { notice: 'No goal is set. Use /goal <objective> to start one.' };
      }
      throw error;
    }
    return undefined;
  }

  /**
   * Activate a server skill — a CONTENT write: the activation starts a turn
   * whose approvals arrive on the safety stream, and whose `skill_activation`
   * user row lands in the transcript this connection must still own. The
   * response carries no `user_message_id` (`activateSkillResultSchema` is
   * `{activated, skill_name}`) and none is needed: the row's origin kind keeps
   * the divergence detector from ever suspecting it.
   */
  private async runSkillActivation(name: string, args?: string): Promise<CommandResult> {
    this.assertWritable();
    await this.withContentWrite((drive) =>
      drive.activateSkill(this.info.id, name, args ? { args } : {}));
    return {};
  }

  /** The picker's options — the same read the status overlay's label join uses. */
  async listModels(): Promise<ModelOption[]> {
    return this.readModelCatalogRows();
  }

  async listModes(): Promise<ModeOption[]> {
    return [...KIMI_MODE_OPTIONS];
  }

  /**
   * Apply the mode the picker sent with a prompt, and return the approval mode
   * the prompt body is to carry.
   *
   * The approval mode rides the prompt (`permission_mode`, applied by the
   * server as the prompt is taken). Plan mode cannot: the prompt routes accept
   * `plan_mode` and ignore it, so it is switched through the profile route
   * FIRST, as its own write, and the prompt that follows runs under it. That
   * write starts no turn and appends no user row.
   *
   *  - `plan` turns plan mode on and sends no approval mode, so the session
   *    keeps the one it has.
   *  - An approval mode also turns plan mode off, because the picker holds one
   *    choice and the user just chose something other than Plan. That costs
   *    the extra write only when the last reading did not already say plan mode
   *    is off; with no reading yet, the session is taken out of plan mode
   *    rather than left in a mode the user did not pick (the server changes
   *    nothing when it already is).
   *  - Anything else is not advertised and is dropped, as before: the server
   *    would refuse the whole prompt over it.
   *
   * Content-gated like the prompt itself, so a session this connection cannot
   * currently write to is refused before its mode changes, not after.
   */
  private async applyModeChoice(
    mode: string | undefined,
  ): Promise<KimiPromptSubmissionBody['permission_mode'] | undefined> {
    if (mode === KIMI_PLAN_MODE) {
      await this.writePlanMode(true);
      return undefined;
    }
    const permissionMode = (KIMI_PERMISSION_MODES as readonly string[]).includes(mode ?? '')
      ? mode as KimiPromptSubmissionBody['permission_mode']
      : undefined;
    if (permissionMode && this.planModeReading !== false) await this.writePlanMode(false);
    return permissionMode;
  }

  /** One plan-mode switch through the write door; the reading follows what the server just accepted. */
  private async writePlanMode(on: boolean): Promise<void> {
    await this.withContentWrite((drive) => drive.setPlanMode(this.info.id, { agent_config: { plan_mode: on } }));
    this.planModeReading = on;
  }

  // ── The submission fence ──────────────────────────────────────────────────

  /**
   * Hold the transcript walk while a submit POST is in flight.
   *
   * Every path that could deliver this connection's own user row funnels through
   * {@link KimiObserveConnection.refresh} — the poll tick, the WS refresh
   * triggers, the socket-close recovery, the idle settle — so holding it here
   * holds all of them with one gate rather than one guard per trigger.
   *
   * Held, never dropped: the flag records that something asked, and exactly ONE
   * walk runs when the fence lifts (see {@link endSubmission}). Dropping the
   * request instead would lose the very refresh the `prompt.completed` asked
   * for, and an immediately-blocked turn would then sit unshown until the next
   * tick. Counted rather than boolean because a client may submit again while
   * the first POST is still out.
   *
   * NOT held: {@link KimiObserveConnection.getHistory} (the client attach flow
   * reads an authoritative page and seeds its own dedupe — it is not the live
   * tail and cannot deliver an uncorrelated echo twice) and the run-state repair
   * (a session-row read, no rows in it).
   */
  override async refresh(kind: KimiWalkKind = 'event'): Promise<void> {
    // THE RECONCILE RETRY RIDES HERE, and deliberately ahead of the fence: a
    // reconciliation is two cheap card reads that have nothing to do with the
    // transcript walk the fence holds, and a fenced refresh returning early
    // would otherwise strand the retry for as long as a submit is in flight.
    //
    // Every poll tick and every lifecycle trigger funnels through this method,
    // so the pacing is already the poll interval and the bound is already the
    // pass ceiling — no new timer, and at most ONE start per call, because
    // `reconcileInteractions` takes its `reconciling` flag synchronously. A
    // closed or demoted connection starts nothing: `driving` answers false for
    // both, which is also what cancels a retry that was pending when either
    // happened.
    if (this.reconcileRequested && !this.reconciling && this.driving && this.primed) {
      void this.reconcileInteractions();
    }
    if (this.inFlightSubmits > 0) {
      this.heldRefresh = true;
      return;
    }
    await super.refresh(kind);
  }

  /** Close one submission, and release the held walk when the last one closes. */
  private endSubmission(): void {
    this.inFlightSubmits -= 1;
    if (this.inFlightSubmits > 0 || !this.heldRefresh) return;
    this.heldRefresh = false;
    void this.refresh();
  }

  // ── Run-start pairing ─────────────────────────────────────────────────────
  //
  // The broker notifies "turn finished" only when a live `running` run-summary
  // is followed by a terminal one under the same key. This connection may
  // announce `running` for exactly the turns it can PROVE it started and saw
  // run live: the turn must name a prompt this connection submitted, and the
  // evidence must have arrived on the stream that prompt was submitted on with
  // no break in between. Attach priming, the subscribe-time replay, history, a
  // reconnect's backfill and an epoch change all fail one of the two: none of
  // them can name a prompt submitted here, or all of them arrive after a
  // stream break. A catch-up terminal with no live start stays silent.

  /** Record a prompt this connection submitted, and pair a `turn.started` that outran its POST. */
  private noteDrivenPrompt(promptId: string, dispatchMark: number): void {
    this.drivenPrompts.delete(promptId);
    this.drivenPrompts.set(promptId, { mark: dispatchMark });
    while (this.drivenPrompts.size > KIMI_PROMPT_MEMORY_LIMIT) {
      const oldest = this.drivenPrompts.keys().next();
      if (oldest.done) break;
      this.drivenPrompts.delete(oldest.value);
    }
    // A real host starts the turn before it answers the POST, so its
    // `turn.started` usually arrives while the id is still unknown.
    const started = this.turnStartNaming(promptId);
    if (started) this.pairDrivenRun(promptId, started.ref, [started.mark], started.at);
  }

  /**
   * Announce a driven prompt's run under `ref`, once per prompt.
   *
   * `marks` are the stream marks of the evidence in hand; one must equal the
   * prompt's dispatch mark, which means the frame arrived on the stream the
   * prompt was submitted on with nothing lost since, so the turn ran in view.
   * A prompt pairs with ONE ref: a turn announced under its turn number is not
   * announced again under its prompt id when a prompt terminal closes it too.
   * {@link announceRunStart} refuses once the ref's terminal is out, so
   * evidence that arrives after the ending pairs nothing.
   */
  private pairDrivenRun(
    promptId: string,
    ref: string,
    marks: ReadonlyArray<number | undefined>,
    startedAt: number | undefined,
  ): void {
    const prompt = this.drivenPrompts.get(promptId);
    if (!prompt || prompt.ref !== undefined) return;
    if (!marks.includes(prompt.mark)) return;
    if (this.announceRunStart(ref, startedAt)) prompt.ref = ref;
  }

  /**
   * Newer hosts name the prompt on `turn.started`, so the run is announced at
   * its start, under the turn number its `turn.ended` will close.
   */
  protected override onTurnStarted(turnRef: string, promptId: string | undefined, at: number): void {
    if (promptId) this.pairDrivenRun(promptId, turnRef, [this.streamMark], at);
  }

  /**
   * The fallback, immediately before the terminal: an older host names the
   * prompt only on the terminal frames, and a turn that ended before its POST
   * answered could not be announced at its start. Live here means the turn's
   * start or its ending arrived on the unbroken submission stream.
   */
  protected override beforeRunEnding(ending: KimiTurnEnding): void {
    if (!ending.promptId) return;
    this.pairDrivenRun(ending.promptId, ending.ref, [ending.startedMark, ending.closedMark], ending.startedAt);
  }

  // ── Completion fencing and run-state repair ───────────────────────────────

  protected override onPromptSettled(promptId: string, aborted: boolean): void {
    const fenced = this.pendingPrompts.delete(promptId);
    if (!aborted || !fenced) return;
    // A stop the user asked for is a TURN INTERRUPTION, and the protocol proves
    // that with `semantic`, never with English text. Keyed by prompt id so a
    // `turn.ended reason:'cancelled'` for the same incident dedupes against it
    // rather than producing a second notice for one stop.
    this.emit(
      { type: 'notice', message: KIMI_STOP_NOTICE, semantic: { kind: 'interruption', reason: 'user' } },
      `notice:kimi-interrupted:${promptId}`,
    );
  }

  /**
   * Idle is the fence the client renders against, so it must arrive AFTER the
   * turn's last rows.
   *
   * The server orders `work_changed{busy:false}` after `turn.ended` with an
   * explicit microtask defer, which makes it a safe idle signal — but the rows
   * themselves come from REST, and the walk carrying them may still be running.
   * Settling the content first is what keeps "idle" from meaning "idle, and the
   * last thing the model said is still on its way".
   */
  protected override applyRunState(status: SessionInfo['status']): void {
    if (status !== 'idle' || this.closed) {
      super.applyRunState(status);
      return;
    }
    void this.settleContent().then(
      () => super.applyRunState('idle'),
      // A failed settle is a stale transcript, not a reason to withhold the
      // status: the fence still has to land or the client stays "working"
      // forever.
      () => super.applyRunState('idle'),
    );
  }

  protected override beforeRunState(status: SessionInfo['status']): void {
    // The server says nothing is running. Any fence still standing belongs to a
    // prompt whose terminal event we will never see.
    if (status === 'idle') this.pendingPrompts.clear();
  }

  /**
   * Reconcile after a discontinuity — a replacement socket, a new journal
   * epoch, or a conceded resync gap.
   *
   * A Kimi restart kills the in-flight turn AND loses the event journal, so the
   * `prompt.completed` that would have cleared a fence is never sent by anyone.
   * Without this the connection would hold that fence forever and the session
   * would read as permanently working. ONE read of the session row answers it,
   * and only when a fence is actually outstanding: a healthy reconnect costs
   * nothing.
   */
  protected override onStreamRestored(): void {
    // Everyone waiting on a stream — the attach, and every content write that
    // found it down — learns here that there is one.
    this.settleStreamWaiters(true);
    // Interactions the outage swallowed are re-read now, whether or not a
    // completion fence is standing: the two repairs answer different questions
    // (what is the turn doing / what is it waiting for) and a session can be
    // blocked on an approval with no prompt of ours outstanding at all.
    void this.reconcileInteractions();
    // The RUN-STATE repair now lives on the observe base, where the hazard
    // actually lives: `working` has one clearing signal on this transport and a
    // discontinuity is where it is lost, which is as true of a foreign session
    // this connection only watches as of one it drives. This override adds the
    // drive layer's own reason to re-read — a standing completion fence, which
    // is outstanding work the base cannot see — and the base's own rule (repair
    // whenever the badge is not idle) still applies. `repairRunState` coalesces,
    // so both asking costs one read.
    super.onStreamRestored();
    if (this.pendingPrompts.size > 0) void this.repairRunState();
  }

  /**
   * Re-read the OPEN interaction cards after a discontinuity, once.
   *
   * The events that carry an approval or a question exist only on the stream —
   * unlike transcript rows, which the REST re-fold recovers on the next tick,
   * an `event.approval.requested` that landed in a hole is simply gone. A
   * driving connection that missed one leaves the user looking at a session
   * that has stopped for no visible reason, with the answer it is waiting for
   * unreachable.
   *
   * Delivered through {@link KimiObserveConnection.emit} under the SAME
   * identities the socket path uses, so a card recovered here and then replayed
   * by the cursor is one card: the dedupe is the identity, not a timing
   * assumption. The reading itself comes from
   * {@link KimiObserveConnection.readPendingSnapshot}, the same reader
   * `getPending` uses — one reader, one mapping, one registry of native ids to
   * answer against.
   *
   * IT ALSO RETRACTS. A card this connection SHOWED and that the snapshot no
   * longer lists was settled while the view was down — another client of the
   * shared owner answered it, or the turn holding it ended — and the resolution
   * event that would have closed it is exactly what the outage swallowed.
   * Emitting nothing leaves an actionable card on screen forever, waiting for an
   * answer the server will refuse. See {@link applyPendingSnapshot}.
   *
   * COALESCED, NOT DROPPED, and bounded: one pass in flight, two reads per pass,
   * and only for a driving primed connection — at entry AND between passes, so a
   * demotion proven while a read was out ends the loop instead of buying another
   * pair of force-loading reads for a connection that can answer nothing. The
   * pass in flight when that happens still applies its reading; see
   * {@link applyPendingSnapshot}. A request arriving mid-pass sets
   * {@link reconcileRequested} and the pass runs again when it lands. Returning
   * instead — which is what this did — silently discarded the second stream
   * break: the reads already in flight were issued for the PREVIOUS generation
   * and describe the session as it was before it, so a card opened after their
   * snapshot stayed undiscovered until some later discontinuity happened to
   * reconcile it, and the user sat in front of a session stopped for no visible
   * reason.
   *
   * The generation is watched by OBJECT IDENTITY, because that is exactly how it
   * changes: {@link KimiObserveConnection.ensureTransport} replaces
   * `this.transport` wholesale, so a snapshot taken before the reads and
   * compared after them answers "was this pass reading the server we are now
   * talking to" without any bookkeeping of its own. It is the second trigger for
   * a rerun, alongside the flag.
   *
   * Run-state is NOT touched here; the fence repair owns that and duplicating it
   * would cost a third read to learn what it already knows.
   */
  private async reconcileInteractions(): Promise<void> {
    if (this.closed || !this.driving || !this.primed) return;
    // THE ZERO-SUBSCRIBER GUARD, the same rule {@link KimiObserveConnection.refresh}
    // applies and for the same reason: both pending reads FORCE-LOAD the session
    // into the Kimi server, making it a second live owner alongside any terminal
    // holding the session. A ceiling retry or a reconnect that lands after the
    // last client left would otherwise pay that coexistence cost for a session
    // nobody is watching — and it buys nothing, because there is no handler for
    // the card it would recover.
    //
    // The demand is HELD rather than dropped: the discontinuity happened, the
    // cards it swallowed are still missing, and the first refresh after a
    // subscriber returns runs the work. `getPending` is deliberately NOT guarded
    // this way — that is the broker explicitly asking on a client's behalf, not
    // a background read.
    if (!this.hasSubscribers) {
      this.reconcileRequested = true;
      return;
    }
    if (this.reconciling) {
      this.reconcileRequested = true;
      return;
    }
    this.reconciling = true;
    let passes = 0;
    try {
      let rerun = true;
      while (rerun && passes < KIMI_INTERACTION_RECONCILE_PASS_MAX) {
        // Consumed BEFORE the reads, so a request that arrives during them buys
        // the next pass rather than being cleared by the one it interrupted.
        this.reconcileRequested = false;
        passes += 1;
        const generation = this.transport;
        // Captured BEFORE the reads begin, and it is HALF of the retraction
        // rule. A card requested DURING the reads is legitimately absent from a
        // snapshot taken before it existed, so retracting on the snapshot alone
        // would cancel a live card the user is looking at right now. Only an id
        // open at BOTH points — before the reads and at apply time — and absent
        // from the snapshot has been proven settled.
        const openAtStart = new Map(this.openInteractions);
        try {
          const snapshot = await this.readPendingSnapshot();
          if (this.closed) return;
          // DISCARDED BEFORE ANYTHING IS EMITTED, if the generation behind this
          // read was replaced while it was in flight. The cards describe a
          // server this connection has stopped talking to, and a card that no
          // longer exists on the current one — an approval another client
          // resolved, or one belonging to a server process that is gone — would
          // be delivered as ACTIONABLE with nothing left that could ever retract
          // it: the resolution event that would have closed it was the old
          // server's to send. The rerun below re-reads the same question against
          // the generation that can answer it. A discarded read likewise
          // retracts NOTHING: its silence about a card is the old server's
          // silence, which is not evidence about this one.
          //
          // Only a GENERATION change discards. A rerun demanded by
          // {@link reconcileRequested} alone is an in-place break — same server,
          // same process — and those results are still true.
          //
          // An `undefined` snapshot is a read that failed, refused, or came back
          // half: no additions, no retractions, no registry changes at all.
          if (snapshot && this.transport === generation) {
            this.applyPendingSnapshot(snapshot, openAtStart);
          }
        } catch {
          // A failed reconciliation is a card still missing, not a dead
          // connection. A pending rerun still runs; otherwise the next
          // discontinuity reads again.
        }
        // A DEMOTION LANDS HERE THE SAME WAY A CLOSE DOES: the pass that crossed
        // it has applied its reading read-only, and there the incident ends. A
        // further pass would force-load the session into the Kimi server for a
        // connection the entry gate above would refuse outright — the same
        // force-load rationale, mid-loop rather than at entry — to recover cards
        // nobody here can answer. The rerun demand is left standing and is inert:
        // {@link refresh} consults `driving` before acting on it.
        if (this.closed || !this.driving) return;
        // Emission identities are unchanged across passes, so a card two passes
        // both see is still one card: the dedupe is the identity, never a count.
        rerun = this.reconcileRequested || this.transport !== generation;
      }
      // THE CEILING MUST NOT SWALLOW THE WORK. Exiting here with a rerun still
      // demanded — a request that landed during the last pass, or a generation
      // replaced under it — used to clear `reconciling` and drop the demand, so
      // without ANOTHER discontinuity the card nobody had read for was never
      // read for at all. The flag is left standing instead, and {@link refresh}
      // starts a FRESH invocation (fresh pass budget) on the next poll tick.
      if (rerun) this.reconcileRequested = true;
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Apply one validated snapshot: register, emit, then RETRACT — in ONE
   * synchronous block, so nothing can open or settle a card part way through it.
   *
   * The retraction is the half a pending read cannot perform on its own. A card
   * missing from the snapshot is either a card that was never shown — the
   * overwhelming majority, and nothing to do about them — or one THIS connection
   * put in front of the user and that has since been settled by another client
   * of the shared owner. {@link KimiObserveConnection.openInteractions} is what
   * separates the two, and the TWO-POINT MEMBERSHIP RULE is what keeps a card
   * that arrived mid-read out of it: an id must have been open before the reads
   * began AND still be open now.
   *
   * THE SAME RULE GATES THE REGISTRATION, in the other direction. An id that was
   * open before the reads and is gone now SETTLED while they were out — the
   * frame handler deleted it and emitted the resolution — so the snapshot listing
   * it is a reading the server took before that happened. Re-registering it
   * would put the card back in the open set and, for a question, restore the
   * record a late answer would then be sent against. It is skipped entirely: no
   * `present` entry, no emission, no record, no tracking. The retraction loop
   * needs nothing for it either — `!this.openInteractions.has(requestId)` already
   * reads it as settled-between-the-points and leaves the one resolution that
   * was already emitted standing alone. See
   * {@link KimiObserveConnection.settledDuringRead}, including the eviction edge
   * it accepts.
   *
   * The resolutions are the socket path's own, verbatim and under ITS
   * identities: an approval settles as `decision: 'external'` — the value the
   * protocol reserves for "settled by another client of the shared owner", which
   * is exactly what happened (see `mapKimiApprovalResolved`) — and a question
   * settles as a bare `question-resolved`. Same shape, same identity, so a WS
   * replay of the real resolution afterwards is the same resolution and not a
   * second one.
   *
   * A PASS THAT CROSSED A DEMOTION still applies, in READ-ONLY form. The reads
   * are awaited and {@link demoteToObserve} runs in place, so the posture can
   * flip between the reading and this block. The cards are still EMITTED — the
   * user should see what the session is blocked on, and the demotion has already
   * flipped the sessionInfo control state, so a read-only box is the consistent
   * story rather than a silence — but nothing is REGISTERED: no open-set entry,
   * no answering record. The retraction loop needs no guard of its own; the
   * demotion cleared {@link KimiObserveConnection.openInteractions}, so the
   * already-settled test short-circuits every entry it walks.
   */
  private applyPendingSnapshot(
    snapshot: KimiPendingSnapshot,
    openAtStart: ReadonlyMap<string, 'approval' | 'question'>,
  ): void {
    // THE POSTURE AT APPLY TIME, read once for the whole block. A pass that
    // CROSSED a demotion — the transcript walk proved a foreign writer while the
    // two card reads were out — still lands here, and its cards were mapped
    // against the posture the pass started with. Emitting them as they were read
    // would put actionable-looking boxes in front of the user on a connection
    // that now refuses every answer before it reaches the wire, and re-populate
    // the open set `demoteToObserve` had just cleared.
    //
    // HARDENING ONLY: it may ADD `readOnly`, never remove it. The question mapper
    // already marks an unanswerable card read-only for a driving connection, so
    // recomputing the flag from posture would strip that. Posture is monotone the
    // other way too — `driving` only ever flips false — so captured-driving,
    // applied-demoted is the only stale combination this can meet.
    const driving = this.driving;
    const present = new Set<string>();
    for (const card of snapshot.approvals) {
      // SETTLED WHILE THE READS WERE OUT, so the reading that still lists it was
      // taken before the resolution existed. Registering it would reopen a card
      // this connection has already closed, and nothing could close it again:
      // the resolution's emission identity is in the seen-set, so a later
      // retraction dedupes to silence.
      if (this.settledDuringRead(openAtStart, card.requestId)) continue;
      present.add(card.requestId);
      this.emit(driving ? card : { ...card, readOnly: true }, `permission-request:${card.requestId}`);
      // Tracked whether or not the emission deduped: a card this connection
      // already showed is still one it is answerable for, and a card recovered
      // here is one it is showing now. NOT on a pass that crossed a demotion:
      // this connection answers nothing more, so an entry here would only
      // re-fill the set the demotion cleared and re-arm a retraction rule for a
      // card it can never settle.
      if (driving) this.trackInteraction(card.requestId, 'approval');
    }
    for (const question of snapshot.questions) {
      // ...and for a question the damage is worse than a reopened card: the
      // record below is the ANSWERING surface, so restoring it would let a late
      // answer be sent confidently to a question the server has already settled.
      if (this.settledDuringRead(openAtStart, question.message.requestId)) continue;
      present.add(question.message.requestId);
      // The record is what makes the card ANSWERABLE — without the native item
      // and option ids there is nothing to send but invented ones. A pass that
      // crossed a demotion adds NONE: a demoted connection answers nothing, so a
      // fresh answering surface built from a stale reading buys the user nothing
      // and the registry an entry no path can spend. Records that were already
      // standing are left alone — the demotion does not retract them, and this is
      // only about not ADDING from a reading taken under the old posture.
      if (driving) this.rememberQuestion(question.record);
      this.emit(
        driving ? question.message : { ...question.message, readOnly: true },
        `question-request:${question.message.requestId}`,
      );
      if (driving) this.trackInteraction(question.message.requestId, 'question');
    }
    for (const [requestId, kind] of openAtStart) {
      if (present.has(requestId)) continue;
      // Settled between the two points — a WS resolution that landed during the
      // reads, or this connection's own answer — so it is already retracted and
      // this would be a second resolution for one card.
      if (!this.openInteractions.has(requestId)) continue;
      this.openInteractions.delete(requestId);
      // The claim goes with it: there is no resolution of ours left in flight to
      // attribute, and a stale claim would make the NEXT card with this id
      // report as ours.
      this.selfResolvedRequests.delete(requestId);
      if (kind === 'approval') {
        this.emit(
          { type: 'permission-resolved', requestId, decision: 'external' },
          `permission-resolved:${requestId}`,
        );
        continue;
      }
      // The registry entry is the answering surface, and answering a question
      // that no longer exists on the server is a wrong answer sent confidently.
      // Dropping it makes a late answer refuse as unknown, which is the truth.
      this.questionRecords.delete(requestId);
      this.emit({ type: 'question-resolved', requestId }, `question-resolved:${requestId}`);
    }
  }

  // ── Divergence detection ──────────────────────────────────────────────────

  protected override noteStreamBreak(): void {
    // Every suspect was recorded on the claim that the stream was healthy and
    // silent, and a break falsifies that claim for all of them at once. It does
    // NOT falsify the row: a prompt nobody can account for is still a prompt
    // nobody can account for, and the outage is the reason the question is open
    // rather than an answer to it. So the suspicion is MOVED, not dropped —
    // dropping it is what let an unexplained user row be quietly recorded as
    // known and then never be suspectable again, which is a foreign writer this
    // connection has agreed in advance never to notice.
    // The move carries each suspect's ORIGINAL activity baseline with it: a
    // frame observed after the row was first questioned is evidence the break
    // must not re-baseline away, or the reconnect would arm the row with its
    // own answer as the starting point and confirm against it.
    for (const [id, suspect] of this.suspects) this.addUnresolved(id, suspect.activity);
    this.suspects.clear();
    super.noteStreamBreak();
    // A break that happened IN PLACE — the socket is still open, so no `open`
    // event is coming — has no other moment to reconcile from. The oversized
    // frame this connection refused to parse may have been the approval card
    // itself.
    if (this.socketLive) void this.reconcileInteractions();
  }

  protected override onHistoryRows(rows: KimiMappedRow[]): void {
    // The authoritative read is the baseline: everything in it predates this
    // connection's watch and can never be evidence of a foreign write.
    for (const row of rows) {
      if (row.nativeRole !== 'user') continue;
      // ...with one exception, and it is the whole point of the unresolved set.
      // A re-read is not evidence about WHO wrote a row — it is the same REST
      // fold that produced the row in the first place — so baselining an
      // unattributed prompt here would forgive it for having been read twice.
      // A client reattaching (which is what runs this) must not be able to clear
      // a divergence suspicion.
      if (this.unresolvedSuspects.has(row.nativeMessageId)) continue;
      boundedAdd(this.knownUserMessageIds, row.nativeMessageId, KIMI_DIVERGENCE_ID_LIMIT);
    }
  }

  /**
   * Hold one row as unattributed, or DEMOTE if there is no room left to hold it.
   *
   * The cap is not a working set — one foreign writer produces one row per
   * foreign prompt, and two are already conclusive. Reaching 64 means the
   * session is producing prompts this connection cannot account for faster than
   * it can resolve them, which is the thing being watched for. Evicting the
   * oldest instead would silently forgive exactly the evidence the bound was
   * supposed to preserve.
   *
   * The {@link liveActivity} reading is taken NOW so the walk that later arms
   * the row can tell "the server has said nothing since the row was held"
   * from "the answer arrived before the watch could be armed". A row moved in
   * from {@link suspects} brings the baseline it was armed with instead — the
   * break that moved it is not a reason to forget activity already observed —
   * and a row that already HAS a baseline keeps it: the earliest reading is
   * the one that separates "nothing since the row was first questioned" from
   * later evidence.
   */
  private addUnresolved(id: string, activity = this.liveActivity): void {
    if (this.unresolvedSuspects.has(id) || this.sentUserMessageIds.has(id)) return;
    if (this.unresolvedSuspects.size >= KIMI_DIVERGENCE_SUSPECT_LIMIT) {
      this.demoteToObserve(KIMI_FOREIGN_WRITER_REASON);
      return;
    }
    this.unresolvedSuspects.set(id, activity);
  }

  /** Evidence arrived for one row: it was ours after all. Clears it from both sets. */
  private exonerate(id: string): void {
    this.unresolvedSuspects.delete(id);
    this.suspects.delete(id);
  }

  /**
   * Adopt a walked row as this connection's own echo when the submit response
   * carried no `user_message_id` to correlate by: a `user-message` row is
   * recognized by its exact TEXT, or — for an attachment-only prompt, whose
   * echo IS the server's `Attached file "…"` notice — by the recorded notice
   * PREFIX; an inline image's `file-artifact` row is recognized by the
   * derived echo name ({@link uncorrelatedEchoEvidence}).
   *
   * Recorded in BOTH sets, exactly like the id-carrying path in
   * {@link sendPrompt}: `sent`, because the suspect loop checks that set alone
   * — a row already in `suspects` is not protected by `known` — and `known`,
   * so the walk's own tail keeps it accounted for. Each remembered text adopts
   * exactly one row: two identical prompts leave two entries, and a match
   * forgives one of them, never a class of rows. An evidence entry is likewise
   * spent WHOLE on its first match — the prompt's other echo rows share the
   * adopted row's native message id and are covered by it, so keeping the
   * leftover prefixes or names would only ever forgive a FOREIGN attachment.
   */
  private adoptUncorrelatedEcho(row: KimiMappedRow): boolean {
    const message = row.message;
    if (message.type === 'user-message') {
      const textIndex = this.uncorrelatedPromptTexts.indexOf(message.text);
      if (textIndex >= 0) {
        this.uncorrelatedPromptTexts.splice(textIndex, 1);
      } else {
        const evidenceIndex = this.uncorrelatedEchoEvidence.findIndex((entry) =>
          entry.noticePrefixes.some((prefix) => message.text.startsWith(prefix))
          // ...or the EMPTY row an inline image's echo now carries. An
          // image-only prompt folds to a user row with no text plus the
          // artifact (`mapping.ts`), and the empty row comes FIRST — so it is
          // the row the detector meets, and an entry that could only be spent
          // by the artifact would leave this connection's own echo standing as
          // the walk's unexplained user row. Suspicion is keyed by native
          // message id, so whichever of the pair adopts covers the other.
          || (message.text === '' && entry.imageNames.length > 0));
        if (evidenceIndex < 0) return false;
        this.uncorrelatedEchoEvidence.splice(evidenceIndex, 1);
      }
    } else if (message.type === 'file-artifact') {
      const index = this.uncorrelatedEchoEvidence.findIndex((entry) => entry.imageNames.includes(message.name));
      if (index < 0) return false;
      this.uncorrelatedEchoEvidence.splice(index, 1);
    } else {
      return false;
    }
    boundedAdd(this.sentUserMessageIds, row.nativeMessageId, KIMI_PROMPT_MEMORY_LIMIT);
    boundedAdd(this.knownUserMessageIds, row.nativeMessageId, KIMI_DIVERGENCE_ID_LIMIT);
    return true;
  }

  /**
   * The detector proper, run once per completed bounded walk.
   *
   * Restricted to USER-role rows on purpose. Every foreign turn begins with a
   * user prompt the server never saw, while assistant and tool rows arrive as
   * fragments whose absence from the stream proves nothing. It is also safe in
   * the other direction: `GET .../messages` folds the MAIN agent alone
   * (`services/messages/messageHistory.ts:125-136`, `ensureMainAgent`), so a
   * subagent's work cannot appear here as a REST-only row at all, and subagent
   * turns never carry a user origin regardless (`runAgentTurn.ts:31-34`).
   *
   * Within user rows, narrowed further by Kimi's own provenance — see
   * {@link isForeignPromptCandidate}: only `origin.kind === 'user'` or an
   * ABSENT origin can be a foreign prompt, so a harness row (an injection, a
   * skill activation, a cron firing) written during WS silence never demotes.
   *
   * DISARMED until history has primed the connection: before the baseline
   * exists, every pre-existing user message in the transcript looks new.
   */
  protected override onWalkedRows(rows: KimiMappedRow[], kind: KimiWalkKind): void {
    if (!this.driving || !this.primed) {
      // Still record what was seen, so arming the detector later does not
      // suspect rows that were already on screen.
      for (const row of rows) {
        if (row.nativeRole === 'user') boundedAdd(this.knownUserMessageIds, row.nativeMessageId, KIMI_DIVERGENCE_ID_LIMIT);
      }
      return;
    }
    const mark = this.streamMark;
    const activity = this.liveActivity;
    // A poll taken while the stream is down proves nothing in either direction:
    // poll-only rows are EXPECTED there, and the interval cannot be called
    // silent when nothing could have spoken.
    const healthy = this.socketLive;

    if (healthy) {
      for (const [id, suspect] of [...this.suspects]) {
        if (this.sentUserMessageIds.has(id)) {
          this.suspects.delete(id);
          continue;
        }
        // The server reported activity for this session in the interval, so it
        // ran something that can account for the row — REST simply arrived
        // ahead of the WS. Exonerating, whatever the row's provenance: this is
        // the server itself answering for it.
        if (suspect.activity !== activity) {
          this.suspects.delete(id);
          // Recorded KNOWN, not merely un-suspected — symmetric with the
          // unresolved-set path below. Deleting alone left a suspect promoted
          // out of an outage (which the tail never saw, the row having aged
          // out of the page) re-suspectable by a later deep resync walk.
          boundedAdd(this.knownUserMessageIds, id, KIMI_DIVERGENCE_ID_LIMIT);
          continue;
        }
        // The view had a hole. For a suspect first seen under a healthy stream
        // that is exculpatory — the frame accounting for it may have been in
        // the hole — but for one whose provenance is ALREADY a hole it explains
        // nothing, so it goes back to being unattributed rather than forgiven.
        //
        // In practice `noteStreamBreak` has moved the suspect out before a walk
        // can observe a stale mark; this is the same fact checked at the point
        // where it decides a verdict, in the same spirit as `answerQuestion`
        // re-proving an item id it was already told it had.
        if (suspect.mark !== mark) {
          this.suspects.delete(id);
          // Same rule as the move in `noteStreamBreak`: the hole does not
          // re-baseline the row, so the activity reading it was armed with
          // goes back into the hold with it.
          if (suspect.unresolved) this.addUnresolved(id, suspect.activity);
          continue;
        }
        // WHAT COUNTS AS EVIDENCE, and the whole of the fix for a demotion that
        // could be reached without any time passing at all.
        //
        // The counter is named `polls` because the evidence it wants is SILENCE
        // ACROSS POLLS, and only a POLL is one. A reconnect fires several
        // unawaited refreshes in close succession — the tick, the
        // re-verification finishing, a restored stream adopting its cursor, a
        // frame saying the transcript moved — and when each of them spent a
        // confirmation, two landing back to back exhausted the budget inside a
        // single interval. A row the server was about to account for was judged
        // foreign in the same millisecond it was first suspected, and the
        // session dropped to observe with its explanation already on the wire.
        //
        // Event walks still exonerate above, and still record what they saw.
        // They simply do not accumulate suspicion: being seen twice in no time
        // at all is one silence counted twice, not two silences.
        if (kind !== 'poll') continue;
        suspect.polls += 1;
        if (suspect.polls >= KIMI_DIVERGENCE_CONFIRM_POLLS) {
          this.demoteToObserve(KIMI_FOREIGN_WRITER_REASON);
          return;
        }
      }

      // The stream is back. Rows the outage left unattributed now get what the
      // outage denied them: a real watch, under a stream that is demonstrably
      // up, starting from this interval. They carry their provenance with them
      // so a SECOND outage re-arms them rather than clearing them.
      for (const [id, heldActivity] of [...this.unresolvedSuspects]) {
        this.unresolvedSuspects.delete(id);
        if (this.sentUserMessageIds.has(id)) continue;
        // The explanation may already BE here: a frame that crossed THIS walk
        // is counted in `activity`, and a suspect armed with that reading as
        // its baseline would count the answer as part of the silence — it
        // would then confirm against the very frame that accounted for the
        // row. The row's open question is whether the server answered for
        // this session at any point since the row was held, and a moved
        // counter is that answer — the same REST-leads-WS exoneration the
        // suspects above get, measured from the hold instead of from the
        // arming. The row is accounted for, not armed.
        if (activity !== heldActivity) {
          boundedAdd(this.knownUserMessageIds, id, KIMI_DIVERGENCE_ID_LIMIT);
          continue;
        }
        this.suspects.set(id, { mark, activity, polls: 1, unresolved: true });
      }

      for (const row of rows) {
        if (!isForeignPromptCandidate(row)) continue;
        const id = row.nativeMessageId;
        if (this.knownUserMessageIds.has(id) || this.sentUserMessageIds.has(id)) continue;
        if (this.suspects.has(id)) continue;
        // Our own echo, recognized by text when the submit response carried no
        // id to correlate by — adopted, never suspected.
        if (this.adoptUncorrelatedEcho(row)) continue;
        // AT THE CAP, DEMOTE — the same rule `addUnresolved` follows, for the
        // same reason, and the 65th unexplained row is the trigger on both
        // sides. Stopping the loop instead let the tail below record the
        // overflow rows as KNOWN, which forgave them permanently: a burst large
        // enough to fill this map was the one shape of foreign write the
        // detector agreed in advance never to see. Returning here is what keeps
        // the tail from running at all, so no row of this walk is recorded.
        if (this.suspects.size >= KIMI_DIVERGENCE_SUSPECT_LIMIT) {
          this.demoteToObserve(KIMI_FOREIGN_WRITER_REASON);
          return;
        }
        this.suspects.set(id, { mark, activity, polls: 1 });
      }
    }

    // AFTER evaluation, never before: an id marked known first could never
    // become a suspect at all.
    for (const row of rows) {
      // Harness-origin rows are never suspects (see isForeignPromptCandidate),
      // so they are never RECORDED either: not held during an outage, and not
      // spending the known-set's bound on rows that can never need it.
      if (!isForeignPromptCandidate(row)) continue;
      const id = row.nativeMessageId;
      const accounted = this.knownUserMessageIds.has(id) || this.sentUserMessageIds.has(id);
      // While the stream is DOWN, an unexplained row must not be recorded as
      // accounted for. Nothing has accounted for it — the detector was blind for
      // this interval, which is exactly why the row is being held instead. Rows
      // that are ours, or that were already known, register as they always did.
      if (!healthy) {
        if (!accounted && !this.adoptUncorrelatedEcho(row)) this.addUnresolved(id);
        else boundedAdd(this.knownUserMessageIds, id, KIMI_DIVERGENCE_ID_LIMIT);
        continue;
      }
      // ...and while it is UP, only a row that is accounted for or TRACKED may
      // be recorded. A tracked row — one in `suspects` — is on its way to a
      // verdict, and marking it known is what makes a later exoneration
      // permanent. An unexplained, untracked row is neither: with the cap above
      // demoting rather than breaking, this walk cannot produce one, and this
      // condition is the proof rather than a second policy.
      if (!accounted && !this.suspects.has(id)) continue;
      boundedAdd(this.knownUserMessageIds, id, KIMI_DIVERGENCE_ID_LIMIT);
    }
  }

  /**
   * Stop driving, in place, and say why.
   *
   * The connection stays OPEN and keeps observing: the user still wants to see
   * the session, and closing it would look like a crash. It sends NOTHING more
   * — no abort, no "cosyncing is leaving" prompt — because a write to a session
   * that already has two writers is the exact hazard this is avoiding.
   */
  private demoteToObserve(reason: string): void {
    if (this.demoted) return;
    this.demoted = true;
    this.suspects.clear();
    // Both sets: the verdict is in, and nothing after it turns on whether a
    // particular row was ever attributed. Leaving the unresolved set standing
    // would also keep the content-write gate refusing with the WRONG reason —
    // "still re-verifying" instead of "this session has another writer".
    this.unresolvedSuspects.clear();
    this.pendingPrompts.clear();
    // This connection answers nothing more, so it has nothing left to retract:
    // the cards it showed belong to whoever is still writing the session, and no
    // reconciliation pass STARTS on a demoted connection. A pass already in
    // flight is the one exception, and it is why the set stays empty rather than
    // merely being emptied here: it applies its reading read-only and registers
    // nothing (see {@link applyPendingSnapshot}), then stops the loop.
    this.openInteractions.clear();
    // The adapter's owned set is the single source of drive eligibility, so a
    // demoted session must leave it or the next attach would drive it again.
    this.onDemoted?.(this.info.id, reason);
    this.info.attachMode = 'observe';
    this.info.control = kimiDemotedControlState(
      this.info.control?.terminalSync
        ?? { supported: false, syncAvailable: false, active: false, reason },
    );
    this.emit(
      {
        type: 'metadata-update',
        key: 'sessionInfo',
        value: { status: this.info.status, attachMode: this.info.attachMode, control: this.info.control },
      },
      'metadata:kimi-demoted',
    );
    this.emit({ type: 'error', message: KIMI_DIVERGENCE_MESSAGE }, 'error:kimi-demoted');
  }

  // ── Echo correlation ──────────────────────────────────────────────────────

  protected override decorateRow(row: KimiMappedRow): AgentMessage {
    if (row.message.type !== 'user-message') return row.message;
    const clientKey = this.clientKeys.get(row.nativeMessageId);
    if (!clientKey) return row.message;
    // Consumed: the correlation exists to converge ONE optimistic bubble, and
    // the row it belongs to is delivered exactly once.
    this.clientKeys.delete(row.nativeMessageId);
    return { ...row.message, clientKey };
  }

  // ── Plumbing ──────────────────────────────────────────────────────────────

  /**
   * Every mutating entry point starts here. A demoted, closed, or NOT-YET-
   * ADMITTED connection writes nothing.
   *
   * The third condition is what makes the two-phase promotion a real boundary
   * rather than a bookkeeping convention. Between the adapter's barrier and the
   * broker's admission this connection is live, streaming, and holds only
   * PROVISIONAL ownership — the broker can still refuse it, and the rollback
   * that follows can un-record eligibility but cannot un-send a prompt. So the
   * window has to be write-free by construction: refuse here, and a refused
   * promotion is guaranteed to have written nothing at all.
   *
   * Deliberately NOT enforced through {@link driving}, which stays true across
   * this window. `driving` arms the foreign-writer detector and decides whether
   * an arriving permission card is answerable; false there would disarm the
   * detector for the whole window — recording any competing writer's rows as
   * already-known, so it could never be suspected afterwards — and that
   * detection is precisely what lets the commit refuse. It would also capture
   * cards as read-only for a promotion that then succeeds, against a posture
   * the code elsewhere relies on being monotone.
   */
  private assertWritable(): void {
    if (this.settlePromotion) throw new Error(KIMI_UNCOMMITTED_PROMOTION_REFUSAL);
    if (this.demoted) throw new Error(KIMI_DEMOTED_REFUSAL);
    if (this.closed) throw new Error('this Kimi connection is closed');
  }

  /**
   * The second gate, for CONTENT writes only — everything that adds to the
   * session rather than stopping it.
   *
   * Two conditions, in cost order:
   *
   *  1. PROVENANCE. A prompt this connection cannot account for — under an
   *     outage or under a healthy stream, it makes no difference — means it
   *     cannot currently prove it is the session's only writer. Writing anyway
   *     is how a fork becomes two forks. The check is in-memory and instant, so
   *     it goes first.
   *  2. THE STREAM. A content write needs the socket that carries its approvals
   *     back and its foreign writers in. If it is down, ONE reconnect is
   *     attempted right here — waiting out a whole poll interval for the tick to
   *     do it would turn a one-second blip into a refused prompt — and the write
   *     proceeds if it comes up inside {@link KIMI_WRITE_STREAM_WAIT_MS}.
   *
   * NOT the first thing {@link withContentWrite} runs any more: the write client
   * is resolved ahead of this, so that a flagged invalidation is repaired before
   * the wait below waits on a socket that would then be retired with the
   * generation it belongs to. The zero-cost-refusal property is preserved by
   * that door's own in-memory provenance fast-check, which runs before it
   * touches the transport; the provenance check HERE is the one that catches a
   * suspect appearing during the stream wait.
   *
   * `runCommand('stop')` takes neither; see the comment at that call site.
   */
  private async assertContentWritable(): Promise<void> {
    if (this.provenancePending) throw new Error(KIMI_OPEN_PROVENANCE_REFUSAL);
    if (this.socketLive) return;
    // The waiter is registered BEFORE the reconnect is asked for: restoreSocket
    // yields, and a socket that opened while it did would otherwise resolve
    // against nobody and leave this write waiting out its whole ceiling.
    const opened = this.awaitStreamOpen(this.writeStreamWaitMs);
    void this.restoreSocket();
    if (await opened) {
      // Re-taken after the wait: the connection can have been demoted or closed
      // while it ran, and a write must not slip through on a gate it passed
      // before either happened.
      this.assertWritable();
      if (this.provenancePending) throw new Error(KIMI_OPEN_PROVENANCE_REFUSAL);
      return;
    }
    throw new Error(KIMI_NO_STREAM_REFUSAL);
  }

  /**
   * Is there a user row whose provenance is still open?
   *
   * EITHER collection non-empty answers yes, and the {@link
   * KimiDivergenceSuspect.unresolved} flag has no say here. A row held in
   * {@link unresolvedSuspects} and an ordinary suspect working through the
   * verdict machinery are the same sentence — "cosyncing has not yet
   * re-established that it is the only writer" — and where the doubt came from
   * changes nothing about what may be written during it. The flag still decides
   * the mark-movement asymmetry in {@link onWalkedRows}, which is a question
   * about EVIDENCE; this is a question about WRITES.
   *
   * The cost is that the transient REST-leads-WS race — the server's own turn
   * whose frames are behind the disk re-fold — suspends content writes for the
   * one poll it takes `activity` to move. That is accepted: the confirmation
   * window is precisely the interval in which a foreign write is plausible and
   * unrefuted, and it is not a state to send a prompt into. Writes resume the
   * moment the verdict machinery empties the collections — server activity
   * exonerates, our own late POST exonerates — and a demotion refuses through
   * {@link assertWritable} instead, with the stronger message.
   */
  private get provenancePending(): boolean {
    return this.unresolvedSuspects.size > 0 || this.suspects.size > 0;
  }

  /**
   * THE CONTENT-WRITE DOOR: both gates, the write client, and — in ONE
   * SYNCHRONOUS FRAME with the dispatch — the final re-checks.
   *
   * The operation is passed IN rather than the client handed OUT, and that is
   * the whole correctness argument. A door that returns a client leaves its
   * caller to dispatch after an await resumption, and an await resumption is a
   * separate microtask: a concurrent read's `ensureTransport` continuation can
   * run in that gap, replace `this.transport`, and retire the socket the gate
   * had just passed (`observe.ts`, `retireSocket`) — while the caller still
   * holds, and then invokes, the RETIRED client. The write then lands on a
   * server whose approvals come back somewhere nobody is listening and whose
   * foreign writers nothing is watching for.
   *
   * So the last five checks and the dispatch share one frame, with no `await`
   * between them. JS run-to-completion is what makes that airtight:
   * {@link write} invokes its callback synchronously, and
   * {@link KimiDriveHttp} dispatches `fetchImpl` before its own first await, so
   * nothing can be interleaved between the checks and the request leaving.
   *
   * ONE OF THOSE FIVE IS `transportInvalid`, and it is not redundant with the
   * identity check beside it. {@link KimiObserveConnection.noteUnauthorized}
   * only SETS the flag — the replacement and the socket retirement happen later,
   * whenever some caller runs `ensureTransport` — so a concurrent read's 401
   * continuation landing in the microtask gaps below leaves the transport object
   * unchanged and the socket still open. Identity and stream would both pass on
   * a generation the server has already refused.
   *
   * WHAT IT GUARANTEES, stated exactly: CHECK-TO-DISPATCH atomicity, never
   * check-to-response. A generation replaced after the request is on the wire is
   * a write this connection can no longer recall — bytes already sent cannot be
   * unsent — and the response path (`write` → `noteUnauthorized`) is what handles
   * that case, not this gate.
   *
   * TWO attempts, never a loop, and each attempt RESOLVES BEFORE IT WAITS: the
   * write client is acquired first — which is where a flagged invalidation is
   * repaired — and only then does the stream gate wait, so it waits for the
   * socket of the generation this write will dispatch through. That ordering is
   * what makes two attempts sufficient. Where the flag was already standing at
   * entry, attempt 1 re-verifies and dispatches; where it lands in the final
   * microtask gaps of attempt 1, the frame catches it and attempt 2 re-verifies
   * first, waits for the replacement socket, and dispatches; where the transport
   * is replaced during the wait itself (a dead socket that `restoreSocket`
   * repairs mid-wait, or a concurrent replacement), the stale `drive` fails the
   * identity check and attempt 2 re-gates. The accepted cost is that the
   * dead-socket path now spends one more gate pass than it did before, which is
   * still inside the two. A generation (or a socket) that will not settle across
   * both is a connection whose identity is not settling, so it refuses with the
   * stream refusal rather than chasing it — and a re-verification that FAILS
   * refuses earlier still, with {@link writeClient}'s own message.
   *
   * `runCommand('stop')` does not come through here; see the comment at that
   * call site for why the defensive write keeps its exemption.
   */
  private async withContentWrite<T>(operation: (drive: KimiDriveHttp) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      this.assertWritable();
      // CHEAP, IN-MEMORY, AND FIRST, so that a provenance refusal still costs
      // zero transport work now that the write client is resolved ahead of the
      // stream gate. `assertContentWritable` re-checks it after its wait, which
      // is the check that catches a suspect appearing DURING the wait.
      if (this.provenancePending) throw new Error(KIMI_OPEN_PROVENANCE_REFUSAL);
      // RESOLVES A FLAGGED INVALIDATION NOW, before anything waits on a socket.
      // `noteUnauthorized` only SETS `transportInvalid`; the replacement, the
      // socket retirement, and the immediate reopen all happen inside
      // `ensureTransport`, which is what this call runs. Doing it here — rather
      // than after the stream gate — is what makes the wait below wait for the
      // socket of the generation this write will actually dispatch through.
      const drive = await this.writeClient();
      await this.assertContentWritable();
      // ── NO AWAIT BEYOND THIS POINT. Everything below runs to completion. ──
      // The generation was refused while the gates above ran, and the swap has
      // NOT happened yet: `noteUnauthorized` sets the flag and returns, leaving
      // the same transport object in place with its socket still open. So the
      // identity check below would pass and the stream check would pass, on a
      // generation the server has already told this connection it will not
      // accept. The next attempt re-verifies first.
      if (this.transportInvalid) continue;
      // BY OBJECT IDENTITY, the same way `reconcileInteractions` watches it —
      // but anchored on the door being DISPATCHED THROUGH rather than on the
      // transport that held it, because that is the object the operation closes
      // over. `driveHttp` is a plain field assigned at transport construction,
      // never a getter, so the comparison is an identity test and nothing else;
      // it also catches a replacement to a generation with no write door at all.
      if (drive !== this.transport.driveHttp) continue;
      // Re-taken because both awaits above yield: the connection can have been
      // demoted or closed, and a prompt this connection cannot account for can
      // have appeared, since either gate passed.
      this.assertWritable();
      if (this.provenancePending) throw new Error(KIMI_OPEN_PROVENANCE_REFUSAL);
      // ...and the SOCKET can have died in the same gap, without the generation
      // changing at all. A content write with no live stream is exactly what the
      // stream gate refuses, so it is refused here too rather than sent into an
      // outage the gate happened to miss.
      if (!this.socketLive) continue;
      return this.write(() => operation(drive));
    }
    throw new Error(KIMI_NO_STREAM_REFUSAL);
  }

  /**
   * The CURRENT generation's write door, re-resolved first when the previous
   * one was refused.
   *
   * The same gate the reads use, for the same reason: a write sent with a
   * credential the server has already rejected is a write that did not happen,
   * reported as one that did.
   */
  private async writeClient(): Promise<KimiDriveHttp> {
    if (this.transportInvalid && !(await this.ensureTransport())) {
      throw new Error('the Kimi server could not be re-verified, so cosyncing will not write to it');
    }
    const drive = this.transport.driveHttp;
    if (!drive) throw new Error('this Kimi connection has no write client');
    return drive;
  }

  /**
   * Close, and tell every stream waiter it is over.
   *
   * A closed connection opens no further socket, so an attach or a write still
   * waiting on one would otherwise sit out its whole ceiling to learn what this
   * call already knows.
   */
  /**
   * See {@link SessionConnection.commitPromotion}. Called by the broker once it
   * has decided to ADMIT this connection as the session's owner, before the
   * connection is registered or exposed.
   *
   * May still refuse: the adapter re-checks, at this exact moment, that nothing
   * disqualified the session while the broker was admitting it. Until it
   * returns true, {@link assertWritable} refuses every mutation.
   */
  commitPromotion(): boolean {
    const settle = this.settlePromotion;
    if (!settle) return true; // not a promotion; ownership was never provisional
    this.settlePromotion = undefined;
    return settle(true);
  }

  override async close(): Promise<void> {
    // ROLLBACK. A promoting attach that is closed without ever being admitted
    // never earned durable eligibility — the broker refused it, or nothing ever
    // served from it. Discarding here rather than leaving it recorded is what
    // stops a rejected promotion from making the session drivable by a later
    // ORDINARY live attach that carries no user confirmation.
    const settle = this.settlePromotion;
    if (settle) {
      this.settlePromotion = undefined;
      settle(false);
    }
    await super.close();
    this.settleStreamWaiters(false);
  }

  /**
   * Route an unauthorized write into the SAME transport invalidation the reads
   * use, and a LOCKED session into the same demotion a foreign prompt causes.
   *
   * A KAP server (2.7.0+) refuses a write to a session another Kimi Code
   * process holds — a terminal `kimi`, or Kimi Desktop — with
   * {@link KIMI_SESSION_LOCKED_CODE}. That is the server PROVING a second
   * writer, which the divergence detector otherwise has to infer from rows: so
   * the connection stops driving, says why once, and refuses this write with
   * the demoted refusal every later write gets.
   */
  private async write<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (isKimiWriteError(error) && error.reason === 'unauthorized') this.noteUnauthorized('unauthorized');
      if (isKimiWriteError(error) && error.code === KIMI_SESSION_LOCKED_CODE) {
        this.demoteToObserve(KIMI_FOREIGN_WRITER_REASON);
        throw new Error(KIMI_DEMOTED_REFUSAL);
      }
      throw error;
    }
  }
}

/**
 * Whether a walked row can be evidence of a FOREIGN prompt at all.
 *
 * The INVERTED rule: suspect only a `user`-role row Kimi itself labels a user
 * prompt (`origin.kind === 'user'` — what a terminal `kimi -S` turn carries,
 * `USER_PROMPT_ORIGIN` upstream) or one whose origin is ABSENT, because an
 * older server sends none and absent must stay suspect or the detector goes
 * blind against exactly the servers that need it. Every harness kind —
 * `injection`, `skill_activation`, `cron_job`, and the rest of the twelve
 * upstream defines — is the server writing to its OWN session; a skip-list of
 * those kinds would drift the day upstream adds a thirteenth, so the rule
 * names what IS suspect rather than what is not.
 */
function isForeignPromptCandidate(row: KimiMappedRow): boolean {
  return row.nativeRole === 'user'
    && (row.originKind === undefined || row.originKind === 'user');
}

/**
 * Turn an image-mime attachment into an inline base64 image part.
 *
 * The bytes come from the same staging-validated read an upload would make
 * ({@link readAttachmentBytes}), still BEFORE any HTTP, so a refused image
 * costs the transport nothing. No size bound is applied here because none
 * exists to apply: the inline `input.images` path this mirrors receives its
 * bytes already decoded, and EVERY staged attachment — inline or uploaded —
 * has already been bounded by the broker's per-file upload limit before this
 * adapter is handed the path (`broker/src/artifacts/upload-staging.ts`).
 */
function inlineImageAttachment(cwd: string | undefined, file: FileInput): KimiPromptContentPart {
  const bytes = readAttachmentBytes(cwd, file);
  return {
    type: 'image',
    source: { kind: 'base64', media_type: file.mimeType, data: Buffer.from(bytes).toString('base64') },
  };
}

/**
 * Resolve one attachment to its bytes, BEFORE any HTTP is issued for it.
 *
 * The broker stages uploads into `<cwd>/.cosyncing/inbox` and hands the adapter
 * the path as `brokerPath` (`broker/src/artifacts/upload-staging.ts`,
 * `FileInput` in the protocol). That inbox is the ONLY directory an attachment
 * path may name — anything else is a client-supplied path, which the contract
 * forbids accepting — so the check is the same one claude and codex apply.
 * Inline `data` is the protocol's other form; the broker normally resolves it
 * to `brokerPath` before this adapter ever sees it, and decoding it here is the
 * fallback, not the design.
 */
function readAttachmentBytes(cwd: string | undefined, file: FileInput): Uint8Array {
  if (file.brokerPath) {
    if (!cwd) throw new Error('Kimi attachment delivery requires a workspace.');
    const inbox = resolve(cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox');
    const brokerPath = resolve(file.brokerPath);
    if (dirname(brokerPath) !== inbox || !existsSync(brokerPath)) {
      throw new Error('Kimi rejected an untrusted broker attachment path.');
    }
    return new Uint8Array(readFileSync(brokerPath));
  }
  if (typeof file.data === 'string') return new Uint8Array(Buffer.from(file.data, 'base64'));
  throw new Error(`Kimi attachment ${file.name} has no bytes to send.`);
}

/** Insertion-ordered add with an oldest-first ceiling. Sets iterate in insertion order. */
function boundedAdd(set: Set<string>, value: string, limit: number): void {
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

function boundedSet(map: Map<string, string>, key: string, value: string, limit: number): void {
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}
