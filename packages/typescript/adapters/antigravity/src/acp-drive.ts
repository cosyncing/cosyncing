/**
 * Drive over `agy acp`: agy's Agent Client Protocol server, the only agy input that takes
 * attachments. Used from agy {@link AGY_ACP_DRIVE_MIN_VERSION}; older agy keeps the stream-json
 * Drive in `drive.ts`.
 *
 * Extends {@link AgyObserveConnection} like the stream-json Drive, so the transcript replay and
 * tail are the same code on every posture, and the transcript stays the ONLY source of rows: ACP
 * chunks carry no `step_index`, while agy writes each step to the transcript as it settles,
 * during the turn (MEASURED 1.5.27: the `USER_INPUT` line lands before the first reply chunk).
 * ACP supplies what the transcript cannot: the turn's end and usage, approvals, Stop, the
 * context-window reading, and a failed model call.
 *
 * ── The child (MEASURED 1.5.27, scratch home, scripted model, 2026-12-10) ─────
 *
 *   agy acp          (cwd = the session's directory)
 *     initialize → session/resume {sessionId, cwd, mcpServers: []}
 *                → session/set_model (when a model is chosen) → session/set_mode (always)
 *
 * `agy acp` takes no `--model`, `--mode`, `--settings` or `--conversation` (its `--help`), so
 * everything is set over ACP. `session/resume` continues the conversation in place, whoever wrote
 * it (stream-json, the terminal, ACP), and replays nothing; `session/load` would replay the whole
 * history as chunks. The model is per process: a resumed session reports agy's default model
 * again, so the chosen one is re-applied on every launch, as the stream-json Drive passes
 * `--model` on every launch. A new ACP session starts in `default` even with a saved
 * `agentMode`, and every launch sets its mode anyway.
 *
 * ── One prompt at a time ─────────────────────────────────────────────────────
 * A second `session/prompt` while a turn runs STEERS that turn (MEASURED): the first request
 * resolves `end_turn` at once with no usage, and the second carries both turns' usage. So prompts
 * sent during a turn wait here and go out when the turn ends: each prompt gets its own result,
 * its own run-summary and its own usage, as with the stream-json Drive.
 *
 * ── A failed turn ────────────────────────────────────────────────────────────
 * A failed model call ends the turn `end_turn`, with no `usage`, and the transcript records
 * nothing; the failure exists only as an agent chunk `"\n⚠ agent executor error: …"` (MEASURED,
 * HTTP 400, 429, 500 and 503). A model endpoint that closes the connection ends the turn the same
 * way with a different chunk (see {@link AGY_ACP_NETWORK_FAILURE}). agy retries 429, 503 and a
 * dropped connection itself, writing one `ERROR_MESSAGE` row per attempt, before it gives up.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AcpClient,
  AcpRpcError,
  type AcpContentBlock,
  type AcpPermissionOption,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionUpdateParams,
} from '@cosyncing/acp-client';
import type {
  AgentMessage,
  CommandInput,
  CommandResult,
  FileInput,
  PermissionDecision,
  PromptInput,
  SessionControlState,
} from '@cosyncing/adapter-api';
import { PRODUCT_IDENTITY, SessionCreateTemporarilyUnavailableError } from '@cosyncing/adapter-api';
import { cachedAgyCliCatalog } from './cli-catalog.ts';
import {
  AGY_PENDING_SEND_LIMIT,
  agyAcpClaimText,
  agyStepKey,
  agyTurnSummaryKey,
  createAgyMapState,
  createAgyQueuedSends,
  pushAgyQueuedSend,
  retireAgyQueuedSend,
  type AgyMapState,
  type AgyQueuedSends,
  type AgyStep,
} from './mapping.ts';
import { AgyObserveConnection, type AgyObserveOptions } from './observe.ts';
import {
  AGY_MODES,
  AGY_PROVIDER_ID,
  isAgyMode,
  readAgyModelCatalog,
  resolveAgyLaunchModel,
  type AgyTraceSink,
} from './store.ts';

/** The child's argv after the binary. */
export const AGY_ACP_ARGS: readonly string[] = Object.freeze(['acp']);

/**
 * How long one `session/prompt` may run: as long as the turn takes. A turn ends with its response
 * or with Stop; the longest timer Node arms (about 24.8 days) stands in for "no timeout".
 */
export const AGY_ACP_PROMPT_TIMEOUT_MS = 2_147_483_647;

/**
 * The start of the agent chunk agy sends instead of a result when a model call fails.
 *
 * MEASURED on agy 1.5.27 only (the `model-error` capture: the model answered HTTP 400 and the turn
 * ended `end_turn` with no `usage`, the transcript gaining no row). It is agy's wording, not a
 * protocol field, so it must be re-measured on every agy version this Drive is verified on.
 */
export const AGY_ACP_TURN_FAILURE_PREFIX = '⚠ agent executor error';

/**
 * The whole agent chunk agy sends instead of a result when it could not reach the model endpoint.
 *
 * MEASURED on agy 1.5.27 only (2026-12-11: the Gemini stand-in closed every connection; agy tried
 * 8 times over about 130 s, then sent this chunk and ended the turn `end_turn` with no `usage`). It
 * does not carry {@link AGY_ACP_TURN_FAILURE_PREFIX}, so it is matched whole, after trimming.
 */
export const AGY_ACP_NETWORK_FAILURE = '⚠ There was a network issue connecting to the server, please try again.';

/** The JSON-RPC code agy answers when no sign-in or API key is available (MEASURED: `session/new`). */
const AGY_ACP_AUTH_REQUIRED = -32000;

/** Most attachments one prompt may carry. The broker's own limits are lower; this bounds a bypass. */
const AGY_ACP_MAX_ATTACHMENTS = 64;
/** Most approval cards open at once. agy asks one at a time per turn; this bounds a misbehaving child. */
const AGY_ACP_MAX_PENDING_PERMISSIONS = 64;
/** Longest text kept from an approval's title, tool input, or a failed turn's message. */
const AGY_ACP_FIELD_MAX_CHARS = 4000;

/** A prompt this connection accepted. */
interface AgyAcpSend {
  key: string;
  /** What the user typed, trimmed: the queued row's text. The text block carries it as typed. */
  text: string;
  sentAt: number;
  clientKey?: string;
  blocks: AcpContentBlock[];
  /** A model the prompt chose, as a launchable catalog id. */
  model?: string;
  /** A mode the prompt chose. */
  mode?: string;
}

interface AgyAcpPendingPermission {
  message: Extract<AgentMessage, { type: 'permission-request' }>;
  optionIds: Map<PermissionDecision, string>;
  resolve: (result: AcpRequestPermissionResult) => void;
}

export interface AgyAcpDriveOptions extends AgyObserveOptions {
  /** Absolute path to the `agy` binary. */
  binary: string;
  /** Called when this connection closes, so the adapter can deregister it compare-and-swap on identity. */
  onClose?: (connection: AgyAcpDriveConnection) => void;
  /** The mode the app last drove this conversation with; Default when none. */
  mode?: string;
  /** The child's environment. Defaults to the broker's own: the Drive child runs under agy's own policy. */
  env?: NodeJS.ProcessEnv;
}

export class AgyAcpDriveConnection extends AgyObserveConnection {
  /** Identity for the adapter's compare-and-swap registry. */
  readonly identity = randomUUID();

  private readonly binary: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly onCloseHook?: (connection: AgyAcpDriveConnection) => void;
  private readonly queuedSends: AgyQueuedSends;
  /** Accepted prompts whose delivering transcript line has not been read yet: replayed by `getHistory()`. */
  private readonly pendingRows: AgyAcpSend[] = [];
  private readonly connNonce = randomUUID().slice(0, 8);
  private sendSeq = 0;

  private client?: AcpClient;
  /** Which child the hooks belong to: a replaced child's late frames are ignored. */
  private generation = 0;
  private launching?: Promise<AcpClient>;
  /** The model and mode the live session runs in, as agy confirmed them. */
  private sessionModel?: string;
  private sessionMode?: string;
  /** The model to apply on the next launch: the last one chosen, else the row's model. */
  private launchModel?: string;
  /** Whether `launchModel` is only the row's record, not a model chosen through this connection. */
  private launchModelFromRow = false;
  /** The mode to apply on the next launch. */
  private launchMode: string;

  /** Prompts accepted while another was in flight, oldest first. */
  private queue: AgyAcpSend[] = [];
  private inFlight?: AgyAcpSend;
  /** The failure agy reported for the turn in flight, from its failure chunk. */
  private turnFailure?: string;
  private running = false;
  private demoted = false;
  private demotedBy?: 'foreign-prompt' | 'rewritten';
  /** Admission runs one prompt at a time, in arrival order; a refused prompt never holds up the next. */
  private admitChain: Promise<void> = Promise.resolve();
  private readonly pendingPermissions = new Map<string, AgyAcpPendingPermission>();
  private permissionSeq = 0;

  constructor(options: AgyAcpDriveOptions) {
    super(options);
    this.queuedSends = options.queuedSends?.() ?? createAgyQueuedSends();
    this.binary = options.binary;
    if (options.env) this.env = options.env;
    if (options.onClose) this.onCloseHook = options.onClose;
    this.launchMode = isAgyMode(options.mode) ? options.mode! : 'default';
    if (this.info.currentModel?.modelID) {
      this.launchModel = this.info.currentModel.modelID;
      this.launchModelFromRow = true;
    }
    this.info.control = this.controlState();
    this.publishCurrentMode(this.launchMode);
  }

  /** Is this connection still the writer? */
  get driving(): boolean {
    return !this.demoted;
  }

  protected override buildMapState(): AgyMapState {
    return createAgyMapState(this.conversationId, {
      liveChild: this.client?.alive === true,
      queuedSends: this.queuedSends,
      ...(this.trace ? { trace: this.trace } : {}),
    });
  }

  /** Accepted prompts not yet in the transcript, so a reload still shows what the user sent. */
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

  /** A live child's prompt response ends its turn; the tail only closes a turn nobody is running. */
  protected override tailClosesTurns(): boolean {
    return this.client?.alive !== true;
  }

  /**
   * A `USER_EXPLICIT` line: our prompt's delivery retires its queued row; any other line seen
   * live means another writer took the conversation. The held ACP session would not see that
   * writer's turn and would reuse its step indices on the next prompt (MEASURED), so the
   * connection stops writing at once.
   */
  /** The model is the child's (its launch or its report), never a transcript row's. */
  protected override showsRecordedModel(): boolean {
    return false;
  }

  protected override onStepAdmitted(step: AgyStep, messages: AgentMessage[], source: 'replay' | 'tail'): void {
    if (step.source !== 'USER_EXPLICIT' || step.type !== 'USER_INPUT') return;
    const echo = messages.find((message) => message.type === 'user-message') as { key?: string } | undefined;
    if (!echo) return;
    if (echo.key?.startsWith(this.pendingKeyPrefix())) {
      this.retirePendingRow(echo.key);
      return;
    }
    if (source !== 'tail') return;
    this.demote(`a prompt this connection did not send appeared in the transcript at step ${step.step_index}`);
  }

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
        supported: false,
        syncAvailable: false,
        active: false,
        label: 'Resume in terminal',
        command: `agy --conversation ${this.conversationId}`,
      },
    };
  }

  private broadcastPosture(): void {
    const control = this.controlState();
    this.info.control = control;
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { control } });
  }

  private publishCurrentMode(mode: string): void {
    if (this.info.currentMode === mode) return;
    this.info.currentMode = mode;
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentMode: mode } });
  }

  private publishModel(modelId: string): void {
    if (this.info.currentModel?.modelID === modelId && this.info.currentModel.label) return;
    const entry = (cachedAgyCliCatalog(this.binary) ?? readAgyModelCatalog(this.roots, this.trace)).byId.get(modelId);
    const currentModel = {
      providerID: AGY_PROVIDER_ID,
      modelID: modelId,
      ...(entry ? { label: entry.displayName } : {}),
    };
    this.info.currentModel = currentModel;
    this.emit({ type: 'metadata-update', key: 'sessionInfo', value: { currentModel } });
  }

  private demote(reason: string, cause: 'foreign-prompt' | 'rewritten' = 'foreign-prompt'): void {
    if (this.demoted) return;
    this.demoted = true;
    this.demotedBy = cause;
    this.trace?.({ op: 'drive-demoted', detail: reason });
    if (cause === 'foreign-prompt') {
      this.emit({
        type: 'notice',
        message: 'This conversation was taken over in a terminal, so the app switched to watching it.',
      });
    }
    const inFlight = this.inFlight;
    const waiting = this.queue;
    this.queue = [];
    this.inFlight = undefined;
    this.stopChild();
    if (inFlight) {
      this.emit({
        type: 'error',
        message: cause === 'rewritten'
          ? 'That turn was still running when the transcript was changed outside the app, so the app stopped it '
            + 'before Antigravity reported its result.'
          : 'That turn was still running when the conversation was taken over, so Antigravity never reported its '
            + 'result. Whatever it did is in the terminal session.',
      });
      this.closeTurn(inFlight, 'cancelled');
    }
    if (waiting.length > 0) {
      // Never sent: their rows go, and the user is told they did not reach Antigravity.
      for (const send of waiting) this.retirePendingRow(send.key);
      this.emit({
        type: 'error',
        message: `${waiting.length === 1 ? 'A prompt' : `${waiting.length} prompts`} waiting for the running turn `
          + 'were not sent to Antigravity, because the app stopped driving this conversation.',
      });
      for (const send of waiting) this.closeTurn(send, 'cancelled');
    }
    this.setIdle();
    this.broadcastPosture();
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Accept one prompt. It is refused before any row exists when the connection cannot write, an
   * attachment is not one the broker staged, or agy cannot be started; once accepted it shows at
   * once as a user row and goes to agy when no other turn is running.
   */
  override sendPrompt(input: PromptInput): Promise<void> {
    const admitted = this.admitChain.then(() => this.admit(input));
    this.admitChain = admitted.catch(() => undefined);
    return admitted;
  }

  private async admit(input: PromptInput): Promise<void> {
    this.assertWritable();
    // The row shows the words trimmed; agy is sent them as typed, and records them that way in
    // front of the attachment mentions (MEASURED: `line two with  spaces @[…]`).
    const typed = input.text ?? '';
    const text = typed.trim();
    const attachments = this.attachmentBlocks(input);
    if (!text && attachments.blocks.length === 0) return;
    const model = this.resolveModelSelection(input.model);
    const mode = input.permissionMode;
    // Start agy before accepting, so a launch that fails is this send's failure rather than a row
    // that never goes anywhere.
    await this.ensureSession();
    this.assertWritable();

    const key = `${this.pendingKeyPrefix()}${++this.sendSeq}`;
    const sentAt = Date.now();
    const clientKey = input.clientMessageId?.trim() || undefined;
    const send: AgyAcpSend = {
      key,
      text,
      sentAt,
      ...(clientKey ? { clientKey } : {}),
      blocks: [...(text ? [{ type: 'text', text: typed }] : []), ...attachments.blocks],
      ...(model ? { model } : {}),
      ...(mode ? { mode } : {}),
    };
    // The delivering line can only be appended after this size, and it records the typed text
    // with one `@[path]` per linked file: that pair is what claims this row.
    const notBeforeOffset = existsSync(this.path) ? statSync(this.path).size : 0;
    const evicted = pushAgyQueuedSend(this.queuedSends, {
      text: agyAcpClaimText(text ? typed : '', attachments.linkedPaths),
      key,
      ...(clientKey ? { clientKey } : {}),
      notBeforeOffset,
    });
    for (const gone of evicted) this.dropPendingRow(gone);
    this.pendingRows.push(send);
    while (this.pendingRows.length > AGY_PENDING_SEND_LIMIT) {
      retireAgyQueuedSend(this.queuedSends, this.pendingRows.shift()!.key);
    }
    const queued = this.running;
    this.running = true;
    this.emit({ type: 'status', status: 'running' });
    this.emit({
      type: 'user-message',
      text,
      key,
      ...(clientKey ? { clientKey } : {}),
      ...(queued ? { queued: true } : {}),
      sentAt,
    });
    this.queue.push(send);
    this.pump();
  }

  private assertWritable(): void {
    if (this.closed) throw new Error('This Antigravity session is closed.');
    if (this.demoted) {
      throw new Error('This conversation was taken over in a terminal, so the app can no longer send to it.');
    }
  }

  /** A launchable catalog id for what the picker sent back (one row per model, efforts as variants). */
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
   * The prompt's attachments as ACP blocks, after the text: images inline, then the files the
   * broker staged in the workspace inbox as `resource_link`s, which agy reads itself (MEASURED:
   * an image is copied into the conversation and listed in the row's `media`; a link is appended
   * to the request text as `@[<path>]`). An image file is sent as an image. Only the inbox may be
   * named: any other path is a path the client chose and is refused. No embedded `resource`: agy
   * would add a second mention for it and inline its text into the request's metadata.
   */
  private attachmentBlocks(input: PromptInput): { blocks: AcpContentBlock[]; linkedPaths: string[] } {
    const count = (input.images?.length ?? 0) + (input.files?.length ?? 0);
    if (count > AGY_ACP_MAX_ATTACHMENTS) {
      throw new Error(`Antigravity takes at most ${AGY_ACP_MAX_ATTACHMENTS} attachments with one prompt.`);
    }
    const images: AcpContentBlock[] = [];
    const links: AcpContentBlock[] = [];
    const linkedPaths: string[] = [];
    for (const image of input.images ?? []) {
      if (typeof image.data !== 'string' || !image.data || !/^image\//iu.test(image.mimeType ?? '')) {
        throw new Error('Antigravity refused an image without its bytes and an image type.');
      }
      images.push({ type: 'image', mimeType: image.mimeType, data: image.data });
    }
    for (const file of input.files ?? []) {
      const block = this.fileBlock(file);
      if (block.type === 'image') {
        images.push(block);
      } else {
        links.push(block);
        linkedPaths.push(fileURLToPath(String(block.uri)));
      }
    }
    return { blocks: [...images, ...links], linkedPaths };
  }

  private fileBlock(file: FileInput): AcpContentBlock {
    const mimeType = typeof file.mimeType === 'string' ? file.mimeType.trim() : '';
    if (!file.brokerPath) {
      if (typeof file.data === 'string' && file.data && /^image\//iu.test(mimeType)) {
        return { type: 'image', mimeType, data: file.data };
      }
      throw new Error(`Antigravity needs the staged copy of ${file.name}; it takes no inline file bytes.`);
    }
    const cwd = this.info.cwd;
    const path = resolve(file.brokerPath);
    const inbox = cwd ? resolve(cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox') : undefined;
    if (!inbox || dirname(path) !== inbox || !existsSync(path)) {
      throw new Error('Antigravity refused an attachment path outside the workspace inbox.');
    }
    if (/^image\//iu.test(mimeType)) {
      // Read here, so an unreadable copy refuses the prompt rather than failing inside agy.
      return { type: 'image', mimeType, data: readFileSync(path).toString('base64') };
    }
    return {
      type: 'resource_link',
      uri: pathToFileURL(path).href,
      name: file.name,
      ...(mimeType ? { mimeType } : {}),
    };
  }

  // ── The child ──────────────────────────────────────────────────────────────

  /** The live session, launching agy when none is running. Every caller shares one launch. */
  private ensureSession(): Promise<AcpClient> {
    if (this.client?.alive) return Promise.resolve(this.client);
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = undefined;
      });
    }
    return this.launching;
  }

  /**
   * Start `agy acp` in the session's directory, resume this conversation, and put it on the
   * chosen model and mode. A refusal at any step closes the child and rejects with agy's reason.
   */
  private async launch(): Promise<AcpClient> {
    const generation = ++this.generation;
    const cwd = this.info.cwd && existsSync(this.info.cwd) ? this.info.cwd : homedir();
    let client: AcpClient;
    try {
      client = await AcpClient.connect({
        command: this.binary,
        args: [...AGY_ACP_ARGS],
        cwd,
        ...(this.env ? { env: this.env } : {}),
        promptTimeoutMs: AGY_ACP_PROMPT_TIMEOUT_MS,
        trace: (event) => this.trace?.({ op: `drive-acp-${event.kind}`, detail: `${event.op}: ${event.message}` }),
        hooks: {
          onSessionUpdate: (params) => this.onSessionUpdate(generation, params),
          onPermissionRequest: (params) => this.onPermissionRequest(generation, params),
        },
      });
    } catch (error) {
      this.trace?.({ op: 'drive-spawn-failed', detail: `${this.binary} acp: ${String(error)}` });
      throw new Error(`Antigravity could not be launched, so the prompt was not sent: ${errorText(error)}`);
    }
    try {
      const resumed = await client.request('session/resume', {
        sessionId: this.conversationId,
        cwd,
        mcpServers: [],
      }) as { models?: { currentModelId?: unknown } } | undefined;
      const reported = resumed?.models?.currentModelId;
      if (typeof reported === 'string') this.sessionModel = reported;
      if (this.launchModel && this.launchModel !== this.sessionModel) {
        await this.applyLaunchModel(client, this.launchModel);
      }
      await this.applyMode(client, this.launchMode);
    } catch (error) {
      this.trace?.({ op: 'drive-acp-launch-refused', detail: String(error) });
      await client.close({ force: true });
      throw agyAcpLaunchError(error);
    }
    if (this.closed || this.demoted || generation !== this.generation) {
      await client.close({ force: true });
      throw new Error('This Antigravity session stopped while agy was starting.');
    }
    this.client = client;
    this.state.liveChild = true;
    if (this.sessionModel) this.publishModel(this.sessionModel);
    void client.exited?.then((exit) => {
      if (generation !== this.generation || this.client !== client) return;
      this.client = undefined;
      this.state.liveChild = false;
      this.trace?.({ op: 'drive-child-exit', detail: `agy acp exited (code ${String(exit.code)})` });
      this.settlePermissions();
    });
    return client;
  }

  /** Put the session on `modelId`. agy refuses an id it does not offer (-32602). */
  private async applyModel(client: AcpClient, modelId: string): Promise<void> {
    await client.request('session/set_model', { sessionId: this.conversationId, modelId });
    this.sessionModel = modelId;
    this.launchModel = modelId;
    this.launchModelFromRow = false;
    this.publishModel(modelId);
  }

  /**
   * Re-apply the launch model after a resume. A model chosen through this connection must hold, so
   * its refusal fails the launch; the row's recorded model may be one agy no longer offers, and
   * then the session stays on agy's own model and the user is told.
   */
  private async applyLaunchModel(client: AcpClient, modelId: string): Promise<void> {
    try {
      await this.applyModel(client, modelId);
    } catch (error) {
      if (!this.launchModelFromRow || !(error instanceof AcpRpcError)) throw error;
      this.trace?.({ op: 'drive-model-rejected', detail: `${modelId}: ${String(error)}` });
      this.launchModel = undefined;
      this.launchModelFromRow = false;
      this.emit({
        type: 'notice',
        message: `Antigravity did not accept the conversation's model ${modelId} (${boundedText(error.message)}), `
          + `so the session uses ${this.sessionModel ?? 'its default model'}.`,
      });
    }
  }

  /**
   * Put the session in `mode`. agy refuses Auto where it does not offer it, with its reason
   * (MEASURED, signed out: "Auto mode is not available: it needs the OS terminal sandbox and may
   * not be rolled out to you yet"); the session then runs in Default and the user is told.
   */
  private async applyMode(client: AcpClient, mode: string): Promise<void> {
    const wanted = isAgyMode(mode) ? mode : 'default';
    try {
      await client.request('session/set_mode', { sessionId: this.conversationId, modeId: wanted });
      this.sessionMode = wanted;
    } catch (error) {
      if (wanted === 'default') throw error;
      this.trace?.({ op: 'drive-mode-rejected', detail: `${wanted}: ${String(error)}` });
      await client.request('session/set_mode', { sessionId: this.conversationId, modeId: 'default' });
      this.sessionMode = 'default';
      this.emit({
        type: 'notice',
        message: `Antigravity did not accept ${agyModeLabel(wanted)} mode (${boundedText(errorText(error))}), `
          + 'so the session runs in Default.',
      });
    }
    this.launchMode = this.sessionMode;
    this.publishCurrentMode(this.sessionMode);
  }

  private stopChild(): void {
    const client = this.client;
    this.client = undefined;
    this.generation += 1;
    this.state.liveChild = false;
    this.settlePermissions();
    if (client) void client.close({ force: true });
  }

  // ── Turns ──────────────────────────────────────────────────────────────────

  /** Send the next accepted prompt when no turn is running. */
  private pump(): void {
    if (this.inFlight || this.closed || this.demoted) return;
    const next = this.queue.shift();
    if (!next) {
      this.setIdle();
      return;
    }
    this.inFlight = next;
    void this.runTurn(next);
  }

  private async runTurn(send: AgyAcpSend): Promise<void> {
    let result: { stopReason?: unknown; usage?: unknown } | undefined;
    let sent = false;
    try {
      const client = await this.ensureSession();
      if (this.inFlight !== send) return;
      // A model or mode chosen with this prompt applies from this prompt on.
      if (send.model && send.model !== this.sessionModel) await this.applyModel(client, send.model);
      if (send.mode && send.mode !== this.sessionMode) await this.applyMode(client, send.mode);
      if (this.inFlight !== send) return;
      this.turnFailure = undefined;
      sent = true;
      result = await client.sessionPrompt({ sessionId: this.conversationId, prompt: send.blocks });
    } catch (error) {
      if (this.inFlight !== send) return;
      this.trace?.({ op: 'drive-turn-failed', detail: String(error) });
      // A prompt that never reached agy will never be delivered: its row goes.
      if (!sent) this.retirePendingRow(send.key);
      this.emit({
        type: 'error',
        message: error instanceof AcpRpcError
          ? `Antigravity refused that prompt: ${boundedText(error.message)}`
          : 'Antigravity stopped without reporting the result of that turn, so it may not have run. Send it again.',
      });
      this.endTurn(send, 'error');
      return;
    }
    if (this.inFlight !== send) return;
    const usage = (result?.usage ?? {}) as Record<string, unknown>;
    const input = numberOrUndefined(usage.inputTokens);
    const output = numberOrUndefined(usage.outputTokens);
    const cacheRead = numberOrUndefined(usage.cachedReadTokens);
    const tokens = {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
    };
    if (Object.keys(tokens).length > 0) this.emit({ type: 'token-count', ...tokens });
    const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : '';
    let status: 'done' | 'error' | 'cancelled' = 'done';
    if (stopReason === 'cancelled') {
      status = 'cancelled';
    } else if (this.turnFailure !== undefined) {
      status = 'error';
      this.emit({ type: 'error', message: `Antigravity reported an error: ${this.turnFailure}` });
    } else if (stopReason === 'refusal') {
      status = 'error';
      this.emit({ type: 'error', message: 'Antigravity refused to answer that prompt.' });
    }
    this.endTurn(send, status, tokens);
  }

  /** Close the turn in flight and send the next prompt. */
  private endTurn(
    send: AgyAcpSend,
    status: 'done' | 'error' | 'cancelled',
    tokens?: { input?: number; output?: number; cacheRead?: number },
  ): void {
    this.inFlight = undefined;
    this.turnFailure = undefined;
    this.settlePermissions();
    this.closeTurn(send, status, tokens);
    this.pump();
  }

  /**
   * Close one prompt's turn with its `run-summary`, keyed by the transcript step that delivered
   * the prompt, as a replay of the same turn keys it; a prompt whose line never landed is keyed
   * by its own row.
   */
  private closeTurn(
    send: AgyAcpSend,
    status: 'done' | 'error' | 'cancelled',
    tokens?: { input?: number; output?: number; cacheRead?: number },
  ): void {
    // Admit the turn's lines first, so the summary names the step the prompt's line claimed.
    this.drainNow();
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

  private setIdle(): void {
    if (this.inFlight || this.queue.length > 0 || !this.running) return;
    this.running = false;
    this.emit({ type: 'status', status: 'idle' });
  }

  private retirePendingRow(key: string): void {
    this.dropPendingRow(key);
    retireAgyQueuedSend(this.queuedSends, key);
  }

  private dropPendingRow(key: string): void {
    const index = this.pendingRows.findIndex((row) => row.key === key);
    if (index >= 0) this.pendingRows.splice(index, 1);
  }

  // ── What the child reports ─────────────────────────────────────────────────

  private onSessionUpdate(generation: number, params: AcpSessionUpdateParams): void {
    if (generation !== this.generation || params.sessionId !== this.conversationId) return;
    const update = params.update as Record<string, unknown> | undefined;
    switch (update?.sessionUpdate) {
      case 'agent_message_chunk': {
        // Rows come from the transcript. The one chunk read here is a failed model call, which
        // the transcript does not record.
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        const text = content?.type === 'text' && typeof content.text === 'string' ? content.text.trim() : '';
        if (this.inFlight && text.startsWith(AGY_ACP_TURN_FAILURE_PREFIX)) {
          this.turnFailure = boundedText(text.slice(AGY_ACP_TURN_FAILURE_PREFIX.length).replace(/^[:\s]+/, ''))
            || 'agent executor error';
        } else if (this.inFlight && text === AGY_ACP_NETWORK_FAILURE) {
          this.turnFailure = AGY_ACP_NETWORK_FAILURE.replace(/^⚠\s*/, '');
        }
        return;
      }
      case 'usage_update': {
        const used = numberOrUndefined(update.used);
        const max = numberOrUndefined(update.size);
        if (used !== undefined && max !== undefined && max > 0) {
          this.emit({ type: 'metadata-update', key: 'contextUsage', value: { used, max } });
        }
        return;
      }
      case 'current_mode_update': {
        const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined;
        if (mode && isAgyMode(mode)) {
          this.sessionMode = mode;
          this.launchMode = mode;
          this.publishCurrentMode(mode);
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * agy asks before an action its mode does not allow (MEASURED: `run_command` in Default, options
   * `allow`/`allow_once` and `deny`/`reject_once`). The question goes to the app's approval card;
   * the turn waits for the answer, and a turn that ends, is stopped, or loses its writer answers
   * `cancelled`, which agy takes as a denial.
   */
  private onPermissionRequest(
    generation: number,
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const cancelled: AcpRequestPermissionResult = { outcome: { outcome: 'cancelled' } };
    if (generation !== this.generation || this.closed || this.demoted || params.sessionId !== this.conversationId) {
      return Promise.resolve(cancelled);
    }
    const optionIds = agyPermissionDecisions(params.options ?? []);
    if (!optionIds || this.pendingPermissions.size >= AGY_ACP_MAX_PENDING_PERMISSIONS) {
      this.trace?.({ op: 'drive-permission-refused', detail: 'no answerable options, or too many open' });
      return Promise.resolve(cancelled);
    }
    const toolCall = params.toolCall ?? {};
    const rawId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '';
    let requestId = rawId && rawId.length <= 256 ? rawId : `agy-permission:${++this.permissionSeq}`;
    if (this.pendingPermissions.has(requestId)) requestId = `${requestId}:${++this.permissionSeq}`;
    const title = typeof toolCall.title === 'string' && toolCall.title.trim()
      ? boundedText(toolCall.title)
      : 'Antigravity asks for permission';
    const toolName = typeof toolCall.name === 'string' ? toolCall.name.slice(0, 256) : undefined;
    const detail = boundedJson(toolCall.rawInput);
    return new Promise((resolvePermission) => {
      const message: AgyAcpPendingPermission['message'] = {
        type: 'permission-request',
        requestId,
        title,
        ...(toolName ? { toolName } : {}),
        ...(detail ? { detail } : {}),
        options: [...optionIds.keys()],
      };
      this.pendingPermissions.set(requestId, { message, optionIds, resolve: resolvePermission });
      this.emit(message);
    });
  }

  /** Answer every open approval `cancelled`, and close its card. */
  private settlePermissions(): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.emit({ type: 'permission-resolved', requestId, decision: 'external' });
    }
    this.pendingPermissions.clear();
  }

  override async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    this.assertWritable();
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) throw new Error(`Antigravity is not waiting for approval ${requestId}.`);
    const optionId = pending.optionIds.get(decision);
    if (!optionId) throw new Error(`Antigravity did not offer "${decision}" for this approval.`);
    this.pendingPermissions.delete(requestId);
    pending.resolve({ outcome: { outcome: 'selected', optionId } });
    this.emit({ type: 'permission-resolved', requestId, decision });
  }

  /** Open approval cards, for a client that attaches while agy waits. */
  getPending(): AgentMessage[] {
    return [...this.pendingPermissions.values()].map((entry) => entry.message);
  }

  /**
   * Stop: `session/cancel` ends the running turn as `cancelled` (MEASURED), and the next prompt
   * runs normally. Prompts waiting behind the turn are sent next. agy takes slash commands as
   * prompt text, so no other command is run here.
   */
  async runCommand(name: string, _args?: string, _input?: CommandInput): Promise<CommandResult | void> {
    if (name !== 'stop' && name !== 'abort') {
      throw new Error(`Antigravity takes /${name} as prompt text; send it as a prompt.`);
    }
    this.assertWritable();
    const client = this.client;
    if (!this.inFlight || !client?.alive) return { notice: 'Antigravity has no turn running.' };
    client.sessionCancel(this.conversationId);
    this.settlePermissions();
    return { notice: 'Stop requested.' };
  }

  /** Close: the child stops, and this connection's undelivered rows and links go with it. */
  override async close(): Promise<void> {
    if (this.closed) return;
    const client = this.client;
    this.client = undefined;
    this.generation += 1;
    this.settlePermissions();
    this.queue = [];
    this.inFlight = undefined;
    this.pendingRows.length = 0;
    const prefix = this.pendingKeyPrefix();
    for (let index = this.queuedSends.pending.length - 1; index >= 0; index -= 1) {
      if (this.queuedSends.pending[index]!.key.startsWith(prefix)) this.queuedSends.pending.splice(index, 1);
    }
    await client?.close();
    await super.close();
    this.onCloseHook?.(this);
  }
}

/**
 * Create a conversation over `agy acp` (`session/new`), for agy {@link AGY_ACP_DRIVE_MIN_VERSION}
 * and later, and return agy's id for it.
 *
 * agy chooses the id: a `session/load` or `session/resume` of an id the app made up is refused
 * (`-32002 Session not found`, MEASURED). The conversation exists from this call on — its brain
 * directory and summaries row appear at once and it resumes later without a prompt (MEASURED) —
 * so the child is closed here and the first prompt starts the Drive's own.
 */
export async function createAgyAcpSession(options: {
  binary: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  trace?: AgyTraceSink;
}): Promise<string> {
  let client: AcpClient;
  try {
    client = await AcpClient.connect({
      command: options.binary,
      args: [...AGY_ACP_ARGS],
      cwd: options.cwd,
      ...(options.env ? { env: options.env } : {}),
      trace: (event) => options.trace?.({ op: `create-acp-${event.kind}`, detail: `${event.op}: ${event.message}` }),
    });
  } catch (error) {
    throw new SessionCreateTemporarilyUnavailableError(
      `Antigravity could not be started, so a new session cannot be created from the app (${boundedText(errorText(error))}). `
        + 'Run `cosyncing doctor` for setup guidance.',
      'agy-acp-unavailable',
    );
  }
  try {
    const created = await client.sessionNew({ cwd: options.cwd, mcpServers: [] });
    if (typeof created?.sessionId !== 'string' || !created.sessionId) {
      throw new Error('agy acp answered session/new without a session id');
    }
    options.trace?.({ op: 'create-acp', detail: `${created.sessionId} in ${options.cwd}` });
    return created.sessionId;
  } catch (error) {
    if (error instanceof AcpRpcError && error.code === AGY_ACP_AUTH_REQUIRED) {
      throw new SessionCreateTemporarilyUnavailableError(
        'Antigravity is not signed in, so a new session cannot be created from the app. '
          + 'Run `agy` in a terminal and sign in, then run `cosyncing doctor`.',
        'agy-sign-in-required',
      );
    }
    throw error instanceof SessionCreateTemporarilyUnavailableError ? error : new Error(
      `Antigravity could not create the session: ${boundedText(errorText(error))}`,
    );
  } finally {
    await client.close();
  }
}

/** Why a launch failed, in words for the person who sent the prompt. */
function agyAcpLaunchError(error: unknown): Error {
  if (error instanceof AcpRpcError && error.code === AGY_ACP_AUTH_REQUIRED) {
    return new Error(
      'Antigravity is not signed in, so the prompt was not sent. Run `agy` in a terminal and sign in, then send it again.',
    );
  }
  return new Error(`Antigravity could not open this conversation, so the prompt was not sent: ${boundedText(errorText(error))}`);
}

/** Map agy's permission options onto the app's decisions: `allow_once` approves, `reject_once` rejects. */
function agyPermissionDecisions(options: readonly AcpPermissionOption[]): Map<PermissionDecision, string> | undefined {
  const decisions = new Map<PermissionDecision, string>();
  for (const option of options) {
    const id = typeof option.optionId === 'string' ? option.optionId : typeof option.id === 'string' ? option.id : '';
    if (!id || id.length > 256) continue;
    const decision: PermissionDecision | undefined = option.kind === 'allow_once'
      ? 'approve'
      : option.kind === 'reject_once' ? 'reject' : undefined;
    if (decision && !decisions.has(decision)) decisions.set(decision, id);
  }
  return decisions.size > 0 ? decisions : undefined;
}

function agyModeLabel(value: string): string {
  return AGY_MODES.find((mode) => mode.value === value)?.label ?? value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedText(text: string): string {
  return text.length > AGY_ACP_FIELD_MAX_CHARS ? `${text.slice(0, AGY_ACP_FIELD_MAX_CHARS)}…` : text;
}

function boundedJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return boundedText(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
