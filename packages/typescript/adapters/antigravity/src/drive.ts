/**
 * Drive: a long-lived `agy` child reading NDJSON on stdin, writing NDJSON on stdout.
 *
 * Extends {@link AgyObserveConnection} rather than reimplementing it, so the
 * transcript replay and the transcript tail are literally the same code on both
 * postures — which is what makes a demotion to observe a change of AUTHORITY
 * rather than a change of machinery.
 *
 * ── The child (MEASURED, agy 1.1.17 and re-pinned on 1.1.20, 2026-08-25) ─────
 *
 *   agy --conversation <id> --output-format=stream-json --input-format=stream-json
 *       [--model <id>] <mode>
 *
 * `<mode>` is never empty (AG-4, MEASURED 1.5.16 and 1.5.18): from 1.5.7 it is
 * `--settings {"agentMode":"auto"}` for Auto, else `--settings {"agentMode":""}`
 * plus `--mode <m>` for accept-edits and plan; before 1.5.7 it is `--mode <m>`.
 * See `agyModeLaunchArgs` in `store.ts`. The
 * stream-json child is agy's print mode (`printmode.go` in its log).
 *
 * `--print` is NEVER passed. On ≤1.1.17 `--print` takes the prompt as its VALUE,
 * so `agy --print --model X` makes `--model` the prompt: the run succeeds, answers
 * a question nobody asked, and records `--model` as the user request. On 1.1.18+
 * it is an outright error. Either way it must be omitted in stream-json mode, and
 * {@link agyDriveArgs} is a pure function so a test can assert that byte for byte.
 *
 * Input is one NDJSON line per turn: `{"event":"user","message":{"role":"user",
 * "content":"…"}}` — `event`, not claude's `type`.
 *
 * ── The output envelope (RE-MEASURED 2026-08-25 on 1.1.20, 76 events) ────────
 * Every envelope NESTS its payload under a key equal to its own `event` tag. The
 * round-1 note recorded this as a flat shape, and the handlers were written that
 * way — so on real output they matched nothing at all. See {@link agyStreamBody}.
 *
 *   {"event":"init","conversation_id":…,"init":{model,cwd,permission_mode,tools[]}}
 *   {"event":"step_update","step_update":{conversation_id,step_index,state,
 *      step_type,text_delta?,duration_seconds?,tool_name?,tool_info?,
 *      subagent_info?,usage?}}
 *   {"event":"result","result":{status,response,duration_seconds,num_turns,usage}}
 *
 * `conversation_id` is a SIBLING on `init` and NESTED on the other two, so the
 * nesting is per-envelope rather than uniform.
 *
 * MEASURED vocabularies: `state` ∈ {ACTIVE, DONE, ERROR} — no cancel state has
 * ever been observed; `step_type` ∈ {user_input, checkpoint, system_message,
 * agent_response, tool, subagent}; `status` ∈ {SUCCESS}. Usage buckets are
 * `input_tokens`, `output_tokens`, `cache_read_tokens`, `thinking_tokens`,
 * `total_tokens` — NOT the bare `input`/`output`/`cache_read` first recorded.
 *
 * `init.permission_mode` is `"request-review"` under `--mode=plan`,
 * `--mode=accept-edits` AND no `--mode` at all: it does NOT echo the launch flag,
 * so it can never be the source of `currentMode` (C2, settled 2026-08-25).
 *
 * A second invocation with `--conversation` resumes in place: `step_index`
 * continues, `num_turns` increments, and the pre-response system step is
 * `system_message` rather than `checkpoint`.
 *
 * ── EXIT CODES ARE DIAGNOSTIC ONLY ──────────────────────────────────────────
 * 1.1.18 and 1.1.20 both changed print-mode exit semantics: benign tool errors and
 * permission denials no longer produce a non-zero status, while a dropped
 * agent-state stream now does. So turn outcome is read from the `result` event and
 * from nothing else. The exit code is recorded in a trace and never interpreted.
 *
 * ── THE SILENT-FAILURE TRAP ─────────────────────────────────────────────────
 * An unrecognized input `event` makes agy exit 0 after emitting only `init`, with
 * a warning on stderr and NO `result` at all (MEASURED, unchanged on 1.1.20). An
 * adapter that simply waits for `result` therefore hangs forever with nothing to
 * show. "The stream closed while a submitted turn was outstanding" is treated as a
 * FAILURE with a visible error and a structured trace (reflection §8).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type {
  AgentMessage,
  PermissionDecision,
  PromptInput,
  SessionControlState,
  SessionInfo,
} from '@cosyncing/adapter-api';
import { AgyObserveConnection, type AgyObserveOptions } from './observe.ts';
import {
  AGY_CANCELED_STATUS,
  AGY_PENDING_SEND_LIMIT,
  agyStepKey,
  agyTurnSummaryKey,
  agySourceForStepType,
  createAgyMapState,
  createAgyQueuedSends,
  mapAgyStep,
  agyStreamStepTypeFor,
  pushAgyQueuedSend,
  retireAgyQueuedSend,
  type AgyMapState,
  type AgyQueuedSends,
  type AgyStep,
} from './mapping.ts';
import { AGY_MAX_LINE_BYTES, AgyLineFramer, truncateToUtf8Bytes } from './safe-read.ts';
import { agyCliVersion, cachedAgyCliCatalog } from './cli-catalog.ts';
import {
  AGY_MODES,
  AGY_PROVIDER_ID,
  agyModeLaunchArgs,
  isAgyMode,
  parseAgyModeWarning,
  readAgyModelCatalog,
  resolveAgyLaunchModel,
  type AgyModeWarning,
} from './store.ts';

/** Most stderr held while waiting for a line end. agy's mode warnings are one short line each. */
const AGY_STDERR_LINE_MAX = 4096;

/**
 * Ceiling on ONE step's accumulated `text_delta`s. ~4× the largest whole
 * `transcript_full.jsonl` in the corpus (1,001,337 B), so no real response
 * approaches it, and a child that streams without end cannot grow this process.
 */
export const AGY_MAX_STEP_TEXT_BYTES = 4 * 1024 * 1024;

/**
 * Ceiling on steps open at once. A turn advances its steps in sequence, so the
 * real number is one or two; 256 is a wide margin around that. The map is keyed
 * by `step_index`, and a child that reports ever-increasing indices without ever
 * settling them would otherwise grow it forever.
 */
const AGY_MAX_OPEN_STEPS = 256;

/**
 * Build the child's argv. Pure, and exported, so the "never `--print`" rule is
 * asserted by a test rather than trusted to a reviewer.
 *
 * Every launch names its mode (AG-4): since agy 1.5.7 a launch that names none
 * runs in Auto wherever agy offers it, so "no mode" stopped meaning Default.
 * `agyModeLaunchArgs` encodes the mode for the agy version that will run it; with
 * no mode the launch is Default.
 */
export function agyDriveArgs(
  conversationId: string | undefined,
  options: { model?: string; mode?: string; version?: string; platform?: NodeJS.Platform } = {},
): string[] {
  const args: string[] = [];
  // A brand-new session omits `--conversation` and adopts the id agy reports in
  // its `init` event; a resume names the conversation and continues it in place.
  if (conversationId) args.push('--conversation', conversationId);
  args.push('--output-format=stream-json', '--input-format=stream-json');
  if (options.model) args.push('--model', options.model);
  args.push(...agyModeLaunchArgs(options.mode, options.version, options.platform).args);
  return args;
}

/** The picker's label for a mode value, for user-facing text. */
function agyModeLabel(value: string): string {
  return AGY_MODES.find((mode) => mode.value === value)?.label ?? value;
}

/** One prompt this connection accepted and has not yet seen delivered. */
interface AgyPendingRow {
  key: string;
  text: string;
  sentAt: number;
  /** The sender's `clientMessageId`, stamped as `clientKey` on this row and on its delivery. */
  clientKey?: string;
}

/** A step being assembled from `step_update` deltas. */
interface AgyOpenStep {
  type: string;
  text: string;
  /** UTF-8 bytes of `text`, carried forward so the cap check stays linear. */
  textBytes: number;
  status: string;
  createdAt: string;
  /** Deltas past the cap were discarded, so the rendered step must say so. */
  textTruncated: boolean;
}

/** What a step says when its own output outgrew what this session will hold. */
export const AGY_STEP_TRUNCATION_NOTE =
  '[Antigravity streamed more output for this step than the session can hold; the rest was dropped.]';

export interface AgyDriveOptions extends AgyObserveOptions {
  /** Absolute path to the `agy` binary. Tests point this at a scripted fake; the real one is never spawned. */
  binary: string;
  /** Called when this connection closes, so the adapter can deregister it compare-and-swap on identity. */
  onClose?: (connection: AgyDriveConnection) => void;
  /** Launch model/mode when the caller chose them at attach. */
  model?: string;
  mode?: string;
}

export class AgyDriveConnection extends AgyObserveConnection {
  /** Identity for the adapter's compare-and-swap registry. A stale close must not evict a replacement. */
  readonly identity = randomUUID();

  private readonly binary: string;
  private readonly onCloseHook?: (connection: AgyDriveConnection) => void;

  /**
   * The conversation's queued-send state, which is what makes Q14 sound.
   *
   * Two sockets sharing this connection share this table, so a peer socket's
   * prompt is written by the same writer, keyed from the same map, and read back
   * by the same replay. It can never look like a foreign write, because it is
   * not one. The adapter holds it per conversation and hands the same object to
   * every Observe reader, so a fresh reader keys a delivered prompt as its sender
   * did; only this connection's own pending links are dropped when it closes.
   */
  private readonly queuedSends: AgyQueuedSends;
  private readonly pendingRows: AgyPendingRow[] = [];
  /**
   * The prompts written to the current child, oldest first, still owed a `result`. agy answers its
   * stdin in order, so each `result` ends the oldest one: its summary is keyed by the transcript
   * step the prompt's delivering line claimed, as a replay of the same turn keys it.
   */
  private turnSends: AgyPendingRow[] = [];
  private readonly connNonce = randomUUID().slice(0, 8);
  private drivenSendSeq = 0;

  private proc?: ChildProcessWithoutNullStreams;
  /** Frames the child's stdout into NDJSON lines, bounding each one as it closes. */
  private stdoutFramer = new AgyLineFramer(AGY_MAX_LINE_BYTES);
  private readonly openSteps = new Map<number, AgyOpenStep>();
  private running = false;
  /** Submitted turns still awaiting their `result`. A child that dies owing one is a surfaced failure. */
  private awaitingResult = 0;
  private demoted = false;
  /** What ended this connection's Drive, once it ended. */
  private demotedBy?: 'foreign-prompt' | 'rewritten';
  private launchModel?: string;
  /** The mode the child runs in; undefined only after agy said it did not apply the one asked for. */
  private launchMode?: string;
  /** The current child's launch pinned Default underneath, so agy's own fallback is Default (AG-4). */
  private launchPinsDefault = false;
  /** The agy version the current child was launched for, as `agy --version` read it (AG-4). */
  private agyVersion?: string;
  /** Sends run one at a time, in the order they arrived ({@link sendPrompt}). Settles, never rejects. */
  private sendChain: Promise<void> = Promise.resolve();
  /** The current child's stderr since its last line end, read for agy's mode warnings. */
  private stderrLine = '';

  constructor(options: AgyDriveOptions) {
    super(options);
    this.queuedSends = options.queuedSends?.() ?? createAgyQueuedSends();
    this.binary = options.binary;
    if (options.onClose) this.onCloseHook = options.onClose;
    if (options.model) this.launchModel = options.model;
    // The mode the first child will launch in: the one the app last drove this
    // conversation with, else Default, which every launch now names (AG-4). Same
    // guard as `relaunch`: a mode agy does not have is never advertised.
    this.launchMode = isAgyMode(options.mode) ? options.mode : 'default';
    this.info.control = this.controlState();
    this.publishCurrentMode();
  }

  /**
   * Publish the posture this connection is actually driving in.
   *
   * The launch mode is the ONLY thing that knows it. The host records no
   * per-conversation mode anywhere (C2, settled 2026-08-25: `--mode=accept-edits`
   * leaves no trace at all, `--mode=plan` shows only as a `/plan` prefix on user
   * rows, the default writes nothing), and `init.permission_mode` reports
   * `"request-review"` under every launch. So a DRIVE connection knows its mode
   * because it chose it, and nothing else can be asked.
   *
   * Every launch names its mode (AG-4), so this is the launched mode — unless agy
   * said on stderr that it did not apply it (see {@link onModeWarning}), when it
   * is Default where the launch pinned Default, and otherwise CLEARED EXPLICITLY:
   * reflection §2, an absent key leaves whatever the row had before, which is the
   * posture the user asked for and did not get.
   */
  private publishCurrentMode(): void {
    const mode = this.launchMode;
    if (this.info.currentMode === mode) return;
    this.info.currentMode = mode;
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentMode: mode } });
  }

  /** The fold runs with THIS connection's queued-send table and knows a child may own the session. */
  protected override buildMapState(): AgyMapState {
    return createAgyMapState(this.conversationId, {
      liveChild: this.proc !== undefined,
      queuedSends: this.queuedSends,
      ...(this.trace ? { trace: this.trace } : {}),
    });
  }

  /**
   * The accepted-but-undelivered prompts, replayed as part of history.
   *
   * `getHistory()` and NOT `getHistoryOverlays()`: an ordinary attach replays
   * `getHistory()` and nothing else, so an overlay never reaches a reloaded page
   * (reflection §6, the fact that decided claude's design). This is the only
   * reason a refreshed browser still shows words the user typed a second ago.
   *
   * Every row still here is UNDELIVERED at the time of the read, so it replays
   * queued whatever the session was doing when it was sent, as claude's do. The
   * live emit keeps the send-time flag (an idle send is not "queued" to the
   * person who typed it). Replayed unqueued, the row counted toward the cursor a
   * client resumes from, and the transcript line that delivers it, written
   * before the rows this one follows, made that cursor diverge on every send.
   */
  protected override extraHistoryRows(): AgentMessage[] {
    return this.pendingRows.map((row) => ({
      type: 'user-message' as const,
      text: row.text,
      key: row.key,
      ...(row.clientKey ? { clientKey: row.clientKey } : {}),
      queued: true,
      sentAt: row.sentAt,
    }));
  }

  /**
   * Notice a `USER_EXPLICIT` line this connection did not submit.
   *
   * TWO decisions live here, and they are scoped DIFFERENTLY — conflating them
   * was a real defect:
   *
   *  - **Retirement is source-independent.** Whichever path admits the line that
   *    delivers our prompt, the transcript now carries it and our minted copy has
   *    to go. Gating this on the tail meant a delivery admitted by a REPLAY
   *    consumed the mapper's byte-fenced link (the mapper does that on every
   *    path) while leaving `pendingRows` untouched — so `extraHistoryRows()`
   *    appended the row a second time and `getHistory()` returned two identical
   *    rows under one key. Reachable with no subscriber attached at all.
   *  - **Demotion is tail-ONLY.** Every user line in a replay is by definition
   *    history; a replay that treated them as foreign would demote itself the
   *    instant it attached to any conversation that had ever been used.
   *
   * Exoneration has ONE ground: the line claimed one of our minted pending keys,
   * which the mapper only grants to a line appended past the byte fence recorded
   * when we accepted that prompt. Anything else is a second writer — a terminal
   * took the conversation — and the single writer rule says we stop writing
   * rather than race it.
   *
   * There is deliberately no "the text matches something we sent recently"
   * fallback. It looked like a safety net and was in fact a hole: the claim is
   * consumed exactly once, so it distinguishes OUR prompt's delivery from a
   * SECOND arrival of the same words, while a text comparison cannot. Prompts
   * recur verbatim — "continue", "run the tests", "fix it" are the normal case —
   * so any user who typed one in a terminal after we sent the same one would be
   * exonerated forever, and the takeover we exist to notice would go unnoticed.
   * One fact, one code path (reflection §5): the byte-fenced claim is the fact.
   */
  /** The model is the child's (its launch or its report), never a transcript row's. */
  protected override showsRecordedModel(): boolean {
    return false;
  }

  protected override onStepAdmitted(step: AgyStep, messages: AgentMessage[], source: 'replay' | 'tail'): void {
    if (step.source !== 'USER_EXPLICIT' || step.type !== 'USER_INPUT') return;

    const echo = messages.find((message) => message.type === 'user-message') as
      | { key?: string; text: string }
      | undefined;
    if (!echo) return;
    // Claimed one of our minted keys → it is the delivery of our own prompt.
    // Retired on BOTH paths: the row's job was to stand in until the transcript
    // carried the prompt, and it now does regardless of who noticed first.
    if (echo.key?.startsWith(this.pendingKeyPrefix())) {
      this.retirePendingRow(echo.key);
      return;
    }

    // Past here we are looking at a user line that is not ours. Only a line
    // arriving LIVE says a second writer is active right now.
    if (source !== 'tail') return;
    this.demote(`a prompt this connection did not send appeared in the transcript at step ${step.step_index}`);
  }

  /**
   * The transcript was rewritten or replaced outside this connection: the child would go on
   * appending to a history it no longer matches, so this connection stops writing at once — every
   * tab learns before anyone writes — and the view reloads from the file as it is now.
   */
  protected override onTranscriptRewritten(detail: string): void {
    this.demote(`the transcript was changed outside the app: ${detail}`, 'rewritten');
    super.onTranscriptRewritten(detail);
  }

  protected override rewriteNotice(): string {
    return this.demotedBy === 'rewritten'
      ? 'This conversation\'s Antigravity transcript was changed outside the app, so the app switched to watching it.'
      : super.rewriteNotice();
  }

  private pendingKeyPrefix(): string {
    return `queued:agy:${this.connNonce}.`;
  }

  // ── Posture ────────────────────────────────────────────────────────────────

  private controlState(): SessionControlState {
    const driving = !this.demoted;
    return {
      drive: {
        state: driving ? 'driving' : 'observing',
        supported: driving,
        ...(this.demoted
          ? {
            reason: this.demotedBy === 'rewritten'
              ? 'This conversation\'s transcript was changed outside the app, so the app released it.'
              : 'Another writer took this conversation in a terminal, so the app released it.',
            takeoverAvailable: true,
          }
          : {}),
        handoffAvailable: driving,
      },
      terminalSync: {
        // agy has no bridge, no daemon and no socket — there is nothing that could
        // ever make a live terminal mirror this session, so this is a structural
        // no rather than a "not right now".
        supported: false,
        syncAvailable: false,
        active: false,
        label: 'Resume in terminal',
        command: `agy --conversation ${this.conversationId}`,
      },
    };
  }

  /**
   * Publish the current posture to EVERY subscriber, on promotion and on demotion.
   *
   * Reflection §11: an attach snapshot describes the SESSION's posture, not the
   * requester's mode, and a posture change that is only recorded on the changing
   * connection leaves every other client reading a stale one forever. Rides a
   * `metadata-update`, which is the only shape the broker folds onto `SessionInfo`.
   */
  private broadcastPosture(): void {
    const control = this.controlState();
    this.info.control = control;
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { control } });
  }

  /** Give up write authority without giving up the session. */
  private demote(reason: string, cause: 'foreign-prompt' | 'rewritten' = 'foreign-prompt'): void {
    if (this.demoted) return;
    this.demoted = true;
    this.demotedBy = cause;
    this.trace?.({ op: 'drive-demoted', detail: reason });
    // Stop being a writer: a second stdin against a conversation a terminal now
    // owns is the two-writer collision the single-owner rule exists to prevent.
    this.killChild();
    // The TAIL keeps running and the pending rows stay. Every accepted prompt was
    // already written to the child's stdin, so killing the child proves nothing
    // about what it buffered — clearing the rows would lose the user's words on
    // reload if the line never lands, and re-key them if it lands late
    // (reflection §6, a decision a third review reversed).
    // A rewrite says so in the reload that follows it (see `rewriteNotice`): one notice, not two.
    if (cause === 'foreign-prompt') {
      this.emit({
        type: 'notice',
        message: 'This conversation was taken over in a terminal, so the app switched to watching it.',
      });
    }
    // The child we just killed may have owed a `result`. Nothing else will settle
    // that turn — see settleGeneration — so a demotion that skipped this left the
    // session Running forever, under an observing posture, with no writer left to
    // finish it.
    this.settleGeneration({
      op: 'drive-turn-abandoned-by-demotion',
      status: 'cancelled',
      detail: reason,
      message: cause === 'rewritten'
        ? 'That turn was still running when the transcript was changed outside the app, so the app stopped it '
          + 'before Antigravity reported its result.'
        : 'That turn was still running when the conversation was taken over, so Antigravity never reported its '
          + 'result. Whatever it did is in the terminal session.',
    });
    this.broadcastPosture();
  }

  /**
   * Close out the CURRENT child generation's turn accounting.
   *
   * This is the only settler, and it has to be, because the child's own `exit`
   * handler cannot do it for a child we replaced or killed on purpose:
   * {@link killChild} clears `this.proc` FIRST, so by the time `exit` fires the
   * handler's `this.proc !== proc` guard is true and it returns. That guard is
   * correct — a dead child's exit must never end the turn its REPLACEMENT is
   * running — but it means a deliberate kill settles nothing at all unless the
   * killer settles it.
   *
   * What was left behind without this: `awaitingResult` stayed elevated, so the
   * NEXT turn's `result` decremented it to a non-zero number and never published
   * idle; `running` stayed true; and the client showed a turn in flight that
   * nothing was ever going to finish. Reflection §8 — a failure that leaves no
   * trace is the worst kind — so the abandoned turn is named to the user, not
   * just to the log.
   *
   * A no-op when nothing was in flight, which is why the cold-start path can call
   * it unconditionally.
   */
  private settleGeneration(reason: {
    op: string;
    detail: string;
    message: string;
    status: 'error' | 'cancelled';
  }): void {
    if (this.awaitingResult > 0) {
      const owed = this.awaitingResult;
      this.awaitingResult = 0;
      this.trace?.({ op: reason.op, detail: `${reason.detail}; ${owed} turn(s) never reported a result` });
      this.emit({ type: 'error', message: reason.message });
    }
    // Every turn this child owed ends here, under the key a replay gives it, so none stays running
    // and the next child's first `result` cannot be taken for one of them.
    const owedTurns = this.turnSends;
    this.turnSends = [];
    if (owedTurns.length > 0) this.drainNow();
    for (const send of owedTurns) this.emitTurnSummary(send, reason.status);
    if (this.running) {
      this.running = false;
      this.emit({ type: 'status', status: 'idle' });
    }
  }

  /** Is this connection still the writer? Read by the tests and by the adapter's roster projection. */
  get driving(): boolean {
    return !this.demoted;
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Sends run one at a time, in arrival order. A send that relaunches the child yields while it reads
   * the agy version (AG-4); a send let through meanwhile would write to the child about to be replaced,
   * and the relaunch would then cancel that turn. Each send waits for every earlier one to launch and
   * write, or to refuse: a refused send never holds up the next.
   */
  override sendPrompt(input: PromptInput): Promise<void> {
    const send = this.sendChain.then(() => this.sendPromptInOrder(input));
    this.sendChain = send.catch(() => undefined);
    return send;
  }

  private async sendPromptInOrder(input: PromptInput): Promise<void> {
    const text = (input.text ?? '').trim();
    if (!text) return;
    if (this.closed) throw new Error('This Antigravity session is closed.');
    if (this.demoted) {
      throw new Error('This conversation was taken over in a terminal, so the app can no longer send to it.');
    }

    // Relaunch for a cold start or an EXPLICIT per-turn model/mode switch only —
    // never merely because a configured default differs from what the warm child
    // was launched with, which would kill a live turn mid-conversation.
    //
    // The requested model is resolved through the catalog FIRST, because the
    // picker collapses a family's effort variants into ONE row: `{modelID:
    // 'gemini-3.6-flash-low', reasoningEffort: 'high'}` names
    // `gemini-3.6-flash-high`, and comparing the unresolved id against
    // `launchModel` would both miss that switch and then relaunch onto the wrong
    // model. Resolve, then compare, then launch — all on the same value.
    const explicitModel = this.resolveModelSelection(input.model);
    const explicitMode = input.permissionMode;
    const needsLaunch = (): boolean => !this.proc
      || Boolean(explicitModel && explicitModel !== this.launchModel)
      || Boolean(explicitMode && explicitMode !== this.launchMode);
    if (needsLaunch()) {
      // AG-4: how a mode is put on the argv depends on the agy version, read once
      // per binary image (a cached answer after the first). No other send runs
      // while this one waits ({@link sendPrompt}); the launch decision is still
      // re-taken below, on the state the read leaves.
      this.agyVersion = await agyCliVersion(
        this.binary,
        this.catalogOptions ?? { ...(this.trace ? { trace: this.trace } : {}) },
      );
      if (this.closed) throw new Error('This Antigravity session is closed.');
      if (this.demoted) {
        throw new Error('This conversation was taken over in a terminal, so the app can no longer send to it.');
      }
    }
    if (needsLaunch()) {
      this.relaunch(
        explicitModel ?? this.launchModel ?? this.info.currentModel?.modelID,
        explicitMode ?? this.launchMode ?? this.info.currentMode,
      );
    }

    // P1c: REFUSE BEFORE TOUCHING RUN STATE. A failed spawn leaves no child, and
    // writing to a missing stdin is a silent no-op — proceeding would publish a
    // running turn and drop the prompt under a Running badge. Throwing makes the
    // broker answer the send with an error instead of an ack. Deliberately NOT a
    // bare try/catch around the write.
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error('Antigravity could not be launched, so the prompt was not sent.');
    }

    const wasRunning = this.running;
    this.running = true;
    this.awaitingResult += 1;
    this.emit({ type: 'status', status: 'running' });

    // Mint BEFORE the write. The pending row's key is the only thing that will
    // exonerate this prompt's own echo, and the echo can land before this call
    // returns — so the claim has to exist first.
    this.mintPendingRow(text, wasRunning, input.clientMessageId);
    this.writeLine({ event: 'user', message: { role: 'user', content: text } });
  }

  /**
   * One launchable model id from what the picker sent back.
   *
   * The catalog is read only when an effort is actually in play, so an ordinary
   * send — the overwhelming majority — still touches no disk. A selection with
   * no effort needs no lookup at all: its `modelID` is already a real catalog id,
   * because that is the only kind of id `agyModelOptions` ever emits.
   */
  private resolveModelSelection(selection: PromptInput['model']): string | undefined {
    if (!selection?.modelID) return undefined;
    if (!selection.reasoningEffort) return selection.modelID;
    return resolveAgyLaunchModel(
      cachedAgyCliCatalog(this.binary) ?? readAgyModelCatalog(this.roots, this.trace),
      selection,
      this.trace,
    );
  }

  /**
   * Give an accepted prompt a durable, replayable row of its own (Q7).
   *
   * The adapter mints this because agy will not: its own `history.jsonl` is
   * workspace-scoped rather than conversation-scoped and cannot correlate, so
   * until the child writes the transcript line there is NO record anywhere that
   * the user said this. Without the row, a page refresh deletes their words.
   *
   * The fence is the transcript's byte size RIGHT NOW: the line that delivers
   * this prompt cannot already exist, so only a line appended past this offset
   * may claim the key. Clock-free by construction, which matters because
   * repeated prompts recur verbatim and a timestamp comparison would let an
   * older identical line take a newer send's key.
   */
  private mintPendingRow(text: string, queued: boolean, clientMessageId: string | undefined): void {
    const key = `${this.pendingKeyPrefix()}${++this.drivenSendSeq}`;
    const sentAt = Date.now();
    const notBeforeOffset = existsSync(this.path) ? (statSync(this.path).size ?? 0) : 0;
    // The app's own correlation token: this connection writes the row it echoes, so it can stamp it
    // exactly, and the delivering line inherits it through the claim.
    const clientKey = clientMessageId?.trim() || undefined;

    // The row and its correlation link are bounded TOGETHER: an evicted row must
    // never leave a link behind whose only remaining power is to lend its key to
    // a later repeat of the same words.
    const evicted = pushAgyQueuedSend(this.queuedSends, { text, key, ...(clientKey ? { clientKey } : {}), notBeforeOffset });
    for (const goneKey of evicted) this.dropPendingRow(goneKey);
    this.pendingRows.push({ key, text, sentAt, ...(clientKey ? { clientKey } : {}) });
    this.turnSends.push({ key, text, sentAt, ...(clientKey ? { clientKey } : {}) });
    while (this.pendingRows.length > AGY_PENDING_SEND_LIMIT) {
      const gone = this.pendingRows.shift()!;
      retireAgyQueuedSend(this.queuedSends, gone.key);
    }

    this.emit({
      type: 'user-message',
      text,
      key,
      ...(clientKey ? { clientKey } : {}),
      ...(queued ? { queued: true } : {}),
      sentAt,
    });
  }

  /** The transcript line arrived: the row is durable upstream now, so stop replaying ours. */
  private retirePendingRow(key: string): void {
    this.dropPendingRow(key);
    retireAgyQueuedSend(this.queuedSends, key);
  }

  private dropPendingRow(key: string): void {
    const index = this.pendingRows.findIndex((row) => row.key === key);
    if (index >= 0) this.pendingRows.splice(index, 1);
  }

  /** Write one NDJSON line. Throws rather than swallowing — the caller has already proved the child is writable. */
  private writeLine(payload: unknown): void {
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) {
      throw new Error('The Antigravity child is not accepting input, so the prompt was not sent.');
    }
    proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  // ── The child ──────────────────────────────────────────────────────────────

  /**
   * (Re)launch. Returns true only when a child was actually installed.
   *
   * CANCEL-AND-SETTLE, not refuse. The precedent is claude's: a model or mode
   * switch mid-turn restarts the backing process there too, and the turn it was
   * running does not survive. What claude gets for free is the settlement — its
   * run state is a BOOLEAN that the next `result` clears outright, so an
   * abandoned turn self-corrects. This connection counts outstanding turns
   * instead (agy can have several queued behind one child), and a counter never
   * self-corrects: an un-decremented turn poisons every later one. So the
   * accounting is closed explicitly, here, before the old child goes.
   */
  private relaunch(model?: string, requestedMode?: string): boolean {
    // A `--mode` agy does not recognize is NOT APPLIED by the host: it warns on
    // stderr and runs in its own startup mode (MEASURED 1.5.16, AG-4), which since
    // 1.5.7 is Auto wherever agy offers it (changelog). Passing one would leave the child in that mode while
    // `publishCurrentMode` advertised the mode that was asked for, which is
    // exactly the "the client believes X, the session is Y, nothing says so"
    // shape reflection §11 is about. So a mode this agy does not have is replaced
    // HERE by Default, with a trace, and never becomes `currentMode`; and every
    // launch names its mode, because naming none is no longer Default.
    const launch = agyModeLaunchArgs(requestedMode, this.agyVersion);
    const mode = launch.mode;
    if (launch.refused) {
      this.trace?.({ op: 'drive-mode-rejected', detail: `${launch.refused}; launching in default` });
      // A real agy mode this binary lacks (Auto before 1.3.5) is a choice the user
      // made, so they are told; an off-vocabulary value never came from the picker.
      if (requestedMode !== undefined && isAgyMode(requestedMode)) {
        this.emit({
          type: 'notice',
          message: `This Antigravity version has no ${agyModeLabel(requestedMode)} mode, so the session runs in Default.`,
        });
      }
    }
    // Before the old child is unreachable: whatever it owed is not coming.
    // A cold start settles nothing, because nothing is in flight.
    this.settleGeneration({
      op: 'drive-turn-abandoned-by-relaunch',
      status: 'cancelled',
      detail: `relaunching for model=${model ?? 'default'} mode=${mode}`,
      message:
        'Antigravity was restarted to change the model or mode while a turn was running, so that turn was '
        + 'cancelled without a result. Send it again.',
    });
    this.killChild();
    // A fresh child is a fresh stream: anything half-framed belonged to the old
    // one, and carrying it across would splice two processes' bytes into one line.
    this.stdoutFramer = new AgyLineFramer(AGY_MAX_LINE_BYTES);
    this.openSteps.clear();

    const args = agyDriveArgs(this.conversationId, {
      ...(model ? { model } : {}),
      mode,
      ...(this.agyVersion ? { version: this.agyVersion } : {}),
    });
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(this.binary, args, {
        // `--conversation` resolves against the workspace, and the turn should run
        // in the session's own directory anyway.
        ...(this.info.cwd && existsSync(this.info.cwd) ? { cwd: this.info.cwd } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      this.trace?.({ op: 'drive-spawn-failed', detail: `${this.binary}: ${String(error)}` });
      this.emit({ type: 'error', message: `Antigravity could not be launched: ${String(error)}` });
      return false;
    }

    this.proc = proc;
    this.launchModel = model;
    this.launchMode = mode;
    this.launchPinsDefault = launch.pinsDefault;
    this.stderrLine = '';
    // The posture changed with the child, so the row must change with it.
    this.publishCurrentMode();
    proc.stdin.on('error', (error) => {
      // A buffered write may fail after close/relaunch killed its child. Keep the
      // listener for that old pipe, but never let it settle the new generation.
      if (this.proc !== proc) return;
      this.trace?.({ op: 'drive-input-error', detail: String(error) });
      this.killChild();
      this.onChildGone(null);
    });
    proc.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    proc.stderr.on('data', (chunk: Buffer) => {
      // stderr carries the "ignoring unsupported stream input message event" warning
      // that accompanies the exit-0 silent failure. Traced, never interpreted —
      // except agy's warnings about the mode it was launched with (AG-4).
      this.trace?.({ op: 'drive-stderr', detail: chunk.toString('utf8').trim().slice(0, 400) });
      if (this.proc === proc) this.readStderr(chunk.toString('utf8'));
    });
    proc.on('error', (error) => {
      this.trace?.({ op: 'drive-process-error', detail: String(error) });
      this.emit({ type: 'error', message: `Antigravity process error: ${String(error)}` });
    });
    proc.on('exit', (code) => {
      // A child we already replaced exits LATER; its exit must be a no-op or it
      // would end the turn the NEW child is running.
      if (this.proc !== proc) return;
      this.proc = undefined;
      this.onChildGone(code);
    });
    return true;
  }

  /**
   * Split the current child's stderr into lines and read each for a mode warning.
   * Bounded: a line longer than {@link AGY_STDERR_LINE_MAX} is dropped unread (the
   * warnings are short ASCII lines, so a chunk boundary inside a multibyte
   * character elsewhere cannot hide one).
   */
  private readStderr(text: string): void {
    let buffered = this.stderrLine + text;
    let newline = buffered.indexOf('\n');
    while (newline !== -1) {
      const warning = parseAgyModeWarning(buffered.slice(0, newline));
      if (warning) this.onModeWarning(warning);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
    this.stderrLine = buffered.length > AGY_STDERR_LINE_MAX ? '' : buffered;
  }

  /**
   * agy said it did not apply the mode it was launched with (AG-4, MEASURED 1.5.16).
   *
   * Both warnings are about a `--mode` value. `--mode auto` where agy offers no
   * Auto warns "continuing in the default mode" — reachable on 1.3.5–1.5.6 only:
   * from 1.5.7 Auto rides session settings and passes no `--mode`, and with the
   * Auto rollout flag off (signed out, MEASURED on 1.5.16 and 1.5.18) agy printed
   * no mode warning for it — so where agy does not apply it the row can say Auto
   * while the child runs without it, and no notice is possible. The fallback
   * after a warning is whatever agy starts in on its own — a saved `agentMode`
   * included (MEASURED: a saved `accept-edits` stayed in force). A launch that
   * pinned Default underneath therefore falls back to Default, and the row says
   * so; any other fallback is a mode the app cannot see, and the row says nothing
   * rather than the mode that was refused. The user is told either way: the turn
   * runs with less (or other) approval than they chose.
   */
  private onModeWarning(warning: AgyModeWarning): void {
    const asked = agyModeLabel(warning.value);
    this.trace?.({ op: 'drive-mode-warning', detail: `${warning.kind}: --mode ${warning.value}` });
    const fallback = warning.kind === 'unavailable' && this.launchPinsDefault ? 'default' : undefined;
    this.launchMode = fallback;
    this.publishCurrentMode();
    this.emit({
      type: 'notice',
      message: warning.kind === 'unavailable'
        ? `Antigravity says ${asked} mode is not available for this account or computer, so the session runs in `
          + `${fallback ? 'Default' : 'the mode Antigravity starts in on its own'}.`
        : `Antigravity did not accept the ${asked} mode, so the session runs in the mode Antigravity starts in on its own.`,
    });
  }

  /**
   * The child is gone. Decide the turn's fate WITHOUT reading the exit code.
   *
   * 1.1.18 and 1.1.20 changed print-mode exit semantics in both directions —
   * benign tool errors and permission denials stopped being non-zero, a dropped
   * agent-state stream started being non-zero — so an exit status cannot say
   * whether a turn succeeded. The only fact that matters here is whether a
   * submitted turn is still owed a `result`.
   */
  private onChildGone(code: number | null): void {
    this.trace?.({ op: 'drive-child-exit', detail: `exit code ${String(code)} (diagnostic only)` });
    // The exit-0 silent-failure trap. Without this the client shows a turn that
    // never ends and no error anywhere.
    this.settleGeneration({
      op: 'drive-stream-closed-without-result',
      status: 'error',
      detail: `the child exited owing a result; exit code ${String(code)}`,
      message: 'Antigravity stopped without reporting the result of that turn, so it may not have run. Send it again.',
    });
  }

  private killChild(): void {
    const proc = this.proc;
    this.proc = undefined;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      /* already closed; the kill below is what matters */
    }
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  }

  // ── The stream ─────────────────────────────────────────────────────────────

  /**
   * Pump the child's NDJSON stdout, line by line, through the BOUNDED framer.
   *
   * The child is a subprocess whose output this process does not control: a bug,
   * a binary blob accidentally written to stdout, or a hostile `agy` on PATH can
   * all emit megabytes without a separator. Framing is delegated so the cap is
   * applied as each line CLOSES rather than only to an unterminated remainder —
   * the earlier spelling let an over-cap line through whenever it happened to
   * arrive with its newline, which made the bound a property of the writer's
   * chunking rather than of this reader.
   *
   * A dropped line is said out loud (§8: data really is being discarded), and the
   * framer resyncs at the next newline rather than handing us the tail of a line
   * whose head is gone.
   */
  private onStdout(chunk: Buffer): void {
    // The child's bytes go to the framer UNDECODED, so a pipe write that splits a
    // multibyte character mid-sequence cannot produce U+FFFD: the half-character
    // simply waits in the framer until the rest arrives. This also retires the
    // streaming TextDecoder — one decode site, on whole lines, rather than two
    // places that both had to be right.
    for (const frame of this.stdoutFramer.push(chunk)) {
      if (frame.dropped) {
        // A resync fragment is the remainder of a line already reported. Saying
        // it again would count one loss twice.
        if (frame.reason === 'resync') {
          this.trace?.({
            op: 'drive-stream-line-resync',
            detail: `discarded ${frame.bytes} bytes continuing an over-cap line`,
          });
          continue;
        }
        this.trace?.({
          op: 'drive-stream-line-oversized',
          detail: `dropped a ${frame.bytes}-byte stream line (cap ${AGY_MAX_LINE_BYTES})`,
        });
        this.emit({
          type: 'error',
          message: 'Antigravity sent a stream line too large to read, so part of this turn is missing.',
        });
        continue;
      }
      if (!frame.text.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame.text);
      } catch {
        this.trace?.({ op: 'drive-stream-unparseable', detail: frame.text.slice(0, 200) });
        continue;
      }
      try {
        this.handleStreamEvent(parsed as Record<string, unknown>);
      } catch (error) {
        // Isolate a mapper fault so one bad event cannot kill the stdout pump.
        this.trace?.({ op: 'drive-stream-handler-failed', detail: String(error) });
      }
    }
  }

  private handleStreamEvent(event: Record<string, unknown>): void {
    if (!event || typeof event !== 'object') return;
    const kind = classifyAgyStreamEvent(event);
    switch (kind) {
      case 'init':
        return this.handleInit(agyStreamBody(event, 'init'));
      case 'step_update':
        return this.handleStepUpdate(agyStreamBody(event, 'step_update'));
      case 'result':
        return this.handleResult(agyStreamBody(event, 'result'));
      case 'unknown':
        this.trace?.({
          op: 'drive-stream-unknown-event',
          detail: `unrecognized stream envelope with keys: ${Object.keys(event).join(',')}`,
        });
        return;
    }
  }

  /**
   * `init` names the conversation, the model and a permission mode we must ignore.
   *
   * The MODEL is re-derived here rather than trusted from whatever the attach
   * decided: a value a create returned and nothing re-reads is not state
   * (reflection §5, dsh P9a). agy 1.5.16 and 1.5.18 send `init` without `model`
   * when no `--model` is passed (MEASURED 2026-11-27, signed in; no run passed
   * one). A child this connection launched with `--model` was told its model, so
   * the launched id is published in its place — otherwise a model switch from
   * the app never reached the row. `init.model` still wins when present; a child launched
   * without `--model` publishes nothing, and the row keeps the model it had.
   *
   * `permission_mode` is deliberately NOT published. MEASURED 2026-08-25 across
   * all three launches — `--mode=plan`, `--mode=accept-edits`, and no flag — it
   * reports `"request-review"` every time. It describes how the host asks for
   * approval, not which posture the session is in, so publishing it as
   * `currentMode` would put a value on the row that contradicts what the user
   * chose and make the picker show the wrong posture on every driven session.
   * The mode we launched with is the only thing that knows the answer, and it is
   * already held in `launchMode` (see {@link currentModeForInfo}).
   */
  private handleInit(event: Record<string, unknown>): void {
    const patch: Partial<SessionInfo> = {};
    const model = typeof event.model === 'string' ? event.model : this.launchModel;
    if (model) {
      this.launchModel = model;
      // The label rides along when the catalog knows the id — the client never
      // renders a raw id inline, so an unlabelled patch left the composer's
      // model chip blank even mid-drive.
      const entry = (cachedAgyCliCatalog(this.binary) ?? readAgyModelCatalog(this.roots, this.trace)).byId.get(model);
      patch.currentModel = {
        providerID: AGY_PROVIDER_ID,
        modelID: model,
        ...(entry ? { label: entry.displayName } : {}),
      };
    }
    const reported = typeof event.permission_mode === 'string' ? event.permission_mode : undefined;
    if (reported && this.launchMode && reported !== this.launchMode) {
      // Not an error — just the fact, recorded once, so the next person reading a
      // log does not re-derive C2 from scratch.
      this.trace?.({
        op: 'drive-init-permission-mode-ignored',
        detail: `init reported "${reported}" while launched in mode ${this.launchMode}; it does not echo the mode`,
      });
    }
    if (Object.keys(patch).length === 0) return;
    Object.assign(this.info, patch);
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: patch });
  }

  /**
   * Accumulate one step's deltas, and flush it through the SHARED fold when it settles.
   *
   * The stream names steps in lower snake case and the transcript in upper, and
   * `agent_response` ↔ `PLANNER_RESPONSE` is not a case fold — so the event is
   * normalized into the transcript's own record shape at this boundary and
   * everything downstream is the same `mapAgyStep()` the replay uses, keyed by
   * the same `agyStepKey()`. `step_index` agrees exactly between the two for the
   * same run, which is what makes that sound.
   */
  private handleStepUpdate(event: Record<string, unknown>): void {
    const stepIndex = typeof event.step_index === 'number' ? event.step_index : undefined;
    if (stepIndex === undefined) {
      this.trace?.({ op: 'drive-step-update-unindexed', detail: JSON.stringify(event).slice(0, 200) });
      return;
    }
    const stepType = agyStreamStepTypeFor(
      typeof event.step_type === 'string' ? event.step_type : '',
      typeof event.tool_name === 'string' ? event.tool_name : undefined,
    );
    const open = this.openSteps.get(stepIndex) ?? {
      type: stepType,
      text: '',
      textBytes: 0,
      status: 'RUNNING',
      createdAt: new Date().toISOString(),
      textTruncated: false,
    };
    open.type = stepType || open.type;
    if (typeof event.text_delta === 'string') {
      // One step's text is one response. A child that streams deltas without ever
      // settling the step would otherwise grow this string without limit, and the
      // growth is invisible until the process dies.
      //
      // Accounted in UTF-8 BYTES. The cap is documented in bytes, and comparing
      // it against `String.length` measured UTF-16 code units instead — so CJK
      // text overshot the stated budget by ~3× and emoji by ~4×, and a
      // `.slice()` cut could land between the halves of a surrogate pair and ship
      // a lone surrogate. `textBytes` is carried forward rather than recomputed,
      // so a long stream stays linear.
      const room = AGY_MAX_STEP_TEXT_BYTES - open.textBytes;
      if (room <= 0) {
        if (!open.textTruncated) {
          open.textTruncated = true;
          this.trace?.({
            op: 'drive-step-text-oversized',
            detail: `step ${stepIndex} passed the ${AGY_MAX_STEP_TEXT_BYTES}-byte cap; later deltas dropped`,
          });
        }
      } else {
        const fitted = truncateToUtf8Bytes(event.text_delta, room);
        open.text += fitted.text;
        open.textBytes += Buffer.byteLength(fitted.text, 'utf8');
        if (fitted.truncated) {
          open.textTruncated = true;
          this.trace?.({
            op: 'drive-step-text-oversized',
            detail: `step ${stepIndex} reached the ${AGY_MAX_STEP_TEXT_BYTES}-byte cap`,
          });
        }
      }
    }
    const state = typeof event.state === 'string' ? event.state : '';
    open.status = agyStepStatusForState(state);
    this.openSteps.set(stepIndex, open);
    this.evictOldestOpenSteps();
    if (isTerminalStreamState(state)) this.flushStep(stepIndex);
  }

  /**
   * Keep the open-step table bounded.
   *
   * Steps settle in order, so this never fires on a real turn. It exists because
   * the table is keyed by a number the CHILD chooses: a child reporting
   * ever-increasing `step_index` values that never reach a terminal state would
   * grow it forever. The oldest is flushed rather than deleted — reflection §9,
   * collapse never delete — so whatever it had accumulated is still rendered, and
   * the eviction itself is traced.
   */
  private evictOldestOpenSteps(): void {
    while (this.openSteps.size > AGY_MAX_OPEN_STEPS) {
      const oldest = this.openSteps.keys().next().value as number | undefined;
      if (oldest === undefined) return;
      this.trace?.({
        op: 'drive-open-steps-overflow',
        detail: `flushing step ${oldest}: more than ${AGY_MAX_OPEN_STEPS} steps open at once`,
      });
      this.flushStep(oldest);
      // `flushStep` already removes it. Repeating the delete makes this loop
      // provably terminate without depending on that.
      this.openSteps.delete(oldest);
    }
  }

  /** Fold one settled step and emit it, exactly once. */
  private flushStep(stepIndex: number): void {
    const open = this.openSteps.get(stepIndex);
    if (!open) return;
    this.openSteps.delete(stepIndex);
    // A stream `user_input` step is never a row. It carries no text, and the transcript line the
    // child writes for the same step is both the durable record and the only copy with the byte
    // offset that lets it claim the sender's pending row. Admitting the stream copy showed an empty
    // prompt and marked the step seen, so the tail skipped the real line and the sender's row
    // stayed queued. The tail admits that line, under the sender's key, whenever it lands.
    if (open.type === 'USER_INPUT') {
      this.trace?.({ op: 'drive-stream-user-step-deferred', detail: `step ${stepIndex} is left to the transcript` });
      return;
    }
    // The transcript tail will ALSO see this step when agy writes it to the file.
    // `seenSteps` is shared fold state, so whichever path reaches it first admits
    // it and the other skips it — the exactly-once guarantee spans both.
    if (this.state.seenSteps.has(stepIndex)) return;
    this.state.seenSteps.add(stepIndex);
    // A capped step is rendered WITH its cap stated. A silently short step reads
    // as a model that stopped mid-sentence, which is a different bug entirely.
    const content = open.textTruncated
      ? `${open.text}\n\n${AGY_STEP_TRUNCATION_NOTE}`
      : open.text;
    const step: AgyStep = {
      step_index: stepIndex,
      source: agySourceForStepType(open.type),
      type: open.type,
      status: open.status,
      created_at: open.createdAt,
      ...(content ? { content } : {}),
    };
    // The fold reports a live child, so a RUNNING row reads as running here — the
    // same row replayed later with no child reads as interrupted.
    this.state.liveChild = true;
    // A stream step carries no tool calls, so it cannot prove a turn ended: the `result` does.
    const closesTurns = this.state.closesTurns;
    this.state.closesTurns = false;
    try {
      for (const message of mapAgyStep(step, this.state)) this.emit(message);
    } finally {
      this.state.closesTurns = closesTurns;
    }
  }

  /** A live child's `result` ends its turns; the tail only closes a turn nobody is running. */
  protected override tailClosesTurns(): boolean {
    return this.proc === undefined;
  }

  /**
   * Close one prompt's turn with its `run-summary`.
   *
   * Keyed by the transcript step whose line delivered the prompt (the claim the line took), so a
   * replay that closes the same turn from the transcript keys it identically. A prompt whose line
   * never landed is keyed by its own row, the only identity it has.
   */
  private emitTurnSummary(
    send: AgyPendingRow,
    status: 'done' | 'error' | 'cancelled',
    tokens?: { input?: number; output?: number; cacheRead?: number },
  ): void {
    let stepIndex: number | undefined;
    for (const [index, claim] of this.queuedSends.byStep) {
      if (claim.key === send.key) stepIndex = index;
    }
    const turnId = stepIndex === undefined ? send.key : agyStepKey(this.conversationId, stepIndex);
    const turn = this.state.turn?.turnId === turnId ? this.state.turn : undefined;
    if (turn) turn.closed = true;
    this.emit({
      type: 'run-summary',
      key: agyTurnSummaryKey(turnId),
      turnId,
      userMessageKey: send.key,
      ...(turn?.assistantMessageKey ? { assistantMessageKey: turn.assistantMessageKey } : {}),
      status,
      startedAt: send.sentAt,
      completedAt: Date.now(),
      ...(tokens && Object.keys(tokens).length > 0 ? { tokens } : {}),
    });
  }

  /**
   * One `result` ends one turn. This is the ONLY place a turn's outcome is decided.
   */
  private handleResult(event: Record<string, unknown>): void {
    for (const stepIndex of [...this.openSteps.keys()]) this.flushStep(stepIndex);

    // MEASURED 2026-08-25 (1.1.20): the buckets are `input_tokens`,
    // `output_tokens`, `cache_read_tokens`, `thinking_tokens`, `total_tokens` —
    // NOT the bare `input`/`output`/`cache_read` the round-1 note recorded. Read
    // under both spellings so a capture in either shape still reports usage,
    // rather than swapping one unverified guess for another.
    const usage = (event.usage ?? {}) as Record<string, unknown>;
    const input = numberOrUndefined(usage.input_tokens) ?? numberOrUndefined(usage.input);
    const output = numberOrUndefined(usage.output_tokens) ?? numberOrUndefined(usage.output);
    const cacheRead = numberOrUndefined(usage.cache_read_tokens) ?? numberOrUndefined(usage.cache_read);
    const turnTokens = {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
    };
    if (input !== undefined || output !== undefined || cacheRead !== undefined) {
      // `thinking_tokens` is a fourth bucket agy reports and the protocol has no
      // field for, and `total_tokens` is agy's own sum across all four. Neither is
      // folded into `output`: inventing a sum is exactly the class of error the
      // token-count contract warns about, and a reading nobody can attribute is
      // worse than one field being absent.
      this.emit({
        type: 'token-count',
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(cacheRead !== undefined ? { cacheRead } : {}),
      });
    }

    this.awaitingResult = Math.max(0, this.awaitingResult - 1);
    const status = typeof event.status === 'string' ? event.status : '';
    // Outcome from the RESULT EVENT, never from an exit code.
    const failed = Boolean(status) && !/^success$/i.test(status);
    if (failed) {
      const detail = typeof event.error === 'string' && event.error ? `: ${event.error}` : '';
      this.emit({ type: 'error', message: `Antigravity reported ${status}${detail}` });
    }
    // The oldest prompt's turn is over. Its lines are read first, so the summary names the step the
    // prompt's delivering line claimed and lands after the turn's rows.
    const send = this.turnSends.shift();
    if (send) {
      this.drainNow();
      this.emitTurnSummary(send, failed ? 'error' : 'done', turnTokens);
    }
    if (this.awaitingResult === 0 && this.running) {
      this.running = false;
      this.emit({ type: 'status', status: 'idle' });
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  override async respondPermission(_requestId: string, _decision: PermissionDecision): Promise<void> {
    // agy publishes no permission channel over stream-json, and answering by
    // writing a prompt would put words in the conversation the user never typed.
    throw new Error('Antigravity approvals must be answered where the session runs; this build cannot relay them.');
  }

  /**
   * Close: the ONLY thing that drops the accepted prompts.
   *
   * A demotion keeps them (they were already written to stdin, so killing the
   * child proves nothing about what it buffered). A close means this connection
   * is finished and nobody will replay them again.
   */
  override async close(): Promise<void> {
    this.killChild();
    this.pendingRows.length = 0;
    this.turnSends = [];
    // Only THIS connection's undelivered links go: the table is the conversation's, and the claims
    // its delivered lines took stay so a later reader keys them as their sender did.
    const prefix = this.pendingKeyPrefix();
    for (let index = this.queuedSends.pending.length - 1; index >= 0; index -= 1) {
      if (this.queuedSends.pending[index]!.key.startsWith(prefix)) this.queuedSends.pending.splice(index, 1);
    }
    await super.close();
    this.onCloseHook?.(this);
  }
}

/**
 * Which of the three measured envelopes this line is.
 *
 * The three event names are MEASURED; how they are DISCRIMINATED is the one part
 * of the envelope the probe recorded loosely (the capture shows `conversation_id`
 * as a sibling of an `init` object, which is consistent with both a nested-object
 * envelope and a flat `type`/`event` tag). Both spellings are therefore accepted,
 * and anything matching neither is traced rather than guessed at — so if upstream
 * turns out to use a third shape, it shows up as an unknown envelope in the log
 * instead of as a silently empty transcript.
 */
export function classifyAgyStreamEvent(
  event: Record<string, unknown>,
): 'init' | 'step_update' | 'result' | 'unknown' {
  const tag = typeof event.type === 'string'
    ? event.type
    : typeof event.event === 'string'
      ? event.event
      : undefined;
  if (tag === 'init' || tag === 'step_update' || tag === 'result') return tag;
  if ('init' in event) return 'init';
  if ('step_update' in event) return 'step_update';
  if ('result' in event) return 'result';
  // Flat envelopes with no tag at all: infer from the fields that only one of the
  // three carries. `step_index` is unique to a step update; `num_turns` to a result.
  if (typeof event.step_index === 'number') return 'step_update';
  if ('num_turns' in event) return 'result';
  if ('tools' in event && 'cwd' in event) return 'init';
  return 'unknown';
}

/**
 * Unwrap a stream envelope's payload.
 *
 * MEASURED 2026-08-25 on agy 1.1.20, across 76 captured events: every envelope
 * NESTS its payload under a key equal to its own `event` tag —
 *
 *   {"event":"init","conversation_id":…,"init":{model,cwd,permission_mode,tools}}
 *   {"event":"step_update","step_update":{conversation_id,step_index,state,step_type,…}}
 *   {"event":"result","result":{status,num_turns,response,usage,…}}
 *
 * The round-1 probe recorded this loosely — it showed `conversation_id` beside an
 * `init` object, which reads equally well as a flat envelope carrying a tag — and
 * the handlers were written against the FLAT reading. They therefore found none
 * of their fields on real output: no model, no permission mode, no usage, no step
 * rows from the stream, and no error on a non-success result. The transcript tail
 * still rendered the conversation, which is exactly why nothing looked broken.
 *
 * Note the nesting is per-envelope, not uniform: `conversation_id` really is a
 * sibling on `init` and really is nested on the other two. So the body is merged
 * OVER the envelope rather than replacing it — nested fields win, siblings stay
 * reachable, and a flat envelope still reads correctly.
 */
export function agyStreamBody(
  event: Record<string, unknown>,
  kind: 'init' | 'step_update' | 'result',
): Record<string, unknown> {
  const nested = event[kind];
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return event;
  return { ...event, ...(nested as Record<string, unknown>) };
}

/**
 * Terminal stream states, matched loosely because only `STEP_DONE` was captured.
 *
 * Exported so the test can assert this and {@link agyStepStatusForState} AGREE.
 * They disagreed once — `CANCEL` matched here and fell through to `RUNNING`
 * there — and the result was a step that flushed as terminal while carrying a
 * running status, i.e. a spinner nothing would ever stop.
 */
export function isTerminalStreamState(state: string): boolean {
  return /DONE|COMPLETE|ERROR|FAIL|CANCEL|ABORT|INTERRUPT/i.test(state);
}

/**
 * Map a stream `state` onto the transcript's own `status` vocabulary.
 *
 * Four values out, not three. The file corpus only ever carries `DONE`,
 * `RUNNING` and `ERROR`, but the STREAM has a fourth state the files do not
 * record — a step that was stopped part-way — and it needs its own terminal
 * spelling rather than borrowing `RUNNING` (which renders as in-flight) or
 * `ERROR` (which says the host failed when it did what it was told).
 *
 * Every state {@link isTerminalStreamState} accepts MUST return a terminal
 * status here. That is the invariant the cancel case broke.
 */
export function agyStepStatusForState(state: string): string {
  if (/ERROR|FAIL/i.test(state)) return 'ERROR';
  if (/CANCEL|ABORT|INTERRUPT/i.test(state)) return AGY_CANCELED_STATUS;
  if (/DONE|COMPLETE/i.test(state)) return 'DONE';
  return 'RUNNING';
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
