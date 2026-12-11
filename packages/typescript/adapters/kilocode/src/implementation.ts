/**
 * Kilo Code full-sync contract — measured from the 7.4.23 CLI, HTTP/SSE API,
 * and SQLite store on 2026-08-23/30/31.
 *
 * The broker owns an authenticated loopback serve on port 4097. Only durable
 * root sessions created by this broker may Drive; native children and foreign
 * sessions remain visible but Observe-only.
 */
import { existsSync, mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  AgentOwnedSessionError,
  ControlRefusedError,
  EXTERNAL_HOST_DISCOVERY_BUDGET_MS,
  PRODUCT_IDENTITY,
  SessionCreateTemporarilyUnavailableError,
  SessionNotFoundError,
  TranscriptExportTooLargeError,
  bunSpawnResolvedInvocation,
  resolveInvocation,
  compareSemanticVersions,
  type AgentBackend,
  type FileInput,
  type AgentMessage,
  type AgentMessageHandler,
  type AgentOption,
  type AgentCapabilities,
  type AgentSetupDiagnosis,
  type AttachMode,
  type HistorySourceIdentity,
  type ModelOption,
  type ModeOption,
  type ManagedHostDescriptor,
  type ManagedHostIdentityInputs,
  type PermissionDecision,
  type PromptInput,
  type SessionConnection,
  type SessionDiscoveryOptions,
  type SessionInfo,
  type SetupDiagnosisContext,
  type Unsubscribe,
} from '@cosyncing/adapter-api';
import {
  OpenCodeLiveConnection,
  OpenCodeLiveMutationAmbiguousError,
  OpenCodeLiveOwnershipUnprovenError,
  type OpenCodeLiveConnectionOptions,
  type OpenCodeLiveOwnershipHooks,
  type OpenCodeLiveRecovery,
  type OpenCodeLiveUnavailableCause,
  type OpenCodeLivePermissionDialect,
  type OpenCodeLiveRequestContext,
} from '@cosyncing/opencode-wire';
import { diagnoseKiloSetup } from './diagnostics.ts';
import { kiloAgentOptions, kiloServerReport } from './mapping.ts';
import { KiloObserveConnection, type KiloObserveOptions } from './observe.ts';
import {
  discoverKiloStore,
  kiloHistoryContinuation,
  kiloHistorySourceIdentity,
  KILO_MAX_RAW_HISTORY_BYTES,
  kiloDataRoot,
  kiloDatabasePaths,
  kiloSessionDirectoryAdmissible,
  kiloSessionIdAdmissible,
  readKiloHistory,
  type KiloHistorySnapshot,
  type KiloStoredSession,
  type KiloStoreTrace,
} from './store.ts';
import {
  kiloChildEnv,
  kiloStandingAllowsDrive,
  kiloVerifiedInvocation,
  kiloVersionStanding,
  KILO_MINIMUM_SUPPORTED_VERSION,
  KILO_V2_COMMAND,
  probeKilo,
} from './version.ts';

export const KILO_MANAGED_PORT = 4097;
const KILO_DISPLAY_NAME = 'Kilo Code';
const KILO_HTTP_TIMEOUT_MS = 5_000;
/** A question answer or dismissal, bounded like a permission reply. */
const KILO_QUESTION_REPLY_TIMEOUT_MS = 8_000;
/** How many question ids one live connection remembers having put in front of its clients. */
const KILO_LIVE_MAX_QUESTION_IDS = 256;
const KILO_HTTP_MUTATION_TIMEOUT_MS = 30_000;
const KILO_HTTP_MAX_BODY_BYTES = 8 * 1024 * 1024;
/**
 * `GET /provider` lists every provider Kilo knows, connected or not, with each model's limits. Kilo
 * 7.8.40 answered it with 8.6 MB (328 providers; 7.4.23: 5.5 MB, 7.5.16: 6.1 MB, captured 2026-12-10),
 * past the bound every other answer keeps, so the catalog has a bound of its own.
 */
export const KILO_MAX_PROVIDER_CATALOG_BYTES = 32 * 1024 * 1024;
/**
 * Kilo's session auto-approve rule. `POST /permission/allow-everything {enable, sessionID}` appends
 * it to the session's own permission rules or removes it; `GET /session/:id` shows those rules
 * (captured on 7.4.23, 7.5.16 and 7.8.40, 2026-12-10). Kilo's own UI calls the result "auto-approve".
 */
const KILO_AUTO_APPROVE_RULE = Object.freeze({ permission: '*', pattern: '*', action: 'allow' });
const KILO_MODE_DEFAULT = 'default';
const KILO_MODE_AUTO_APPROVE = 'auto-approve';
const KILO_PERMISSION_MODES: readonly ModeOption[] = Object.freeze([
  {
    value: KILO_MODE_DEFAULT,
    label: 'Default approvals',
    description: 'Kilo asks before each tool call your Kilo configuration does not already allow.',
    category: 'ask-permission',
  },
  {
    value: KILO_MODE_AUTO_APPROVE,
    label: 'Auto-approve',
    description: 'Kilo\'s auto-approve rule for this session: tool calls run without asking.',
    category: 'full-access',
  },
]);
/**
 * The terminal command's note: what `kilo --session` is, and what it does to Drive. The TUI opened the
 * exact session beside a running managed serve, and a prompt from a second Kilo process reached the
 * store but not the serve's event stream (7.5.16 and 7.8.40, captured 2026-12-10).
 */
const KILO_RESUME_NOTE = 'This resumes the session in a separate Kilo Code process, which does not join the '
  + 'managed server. Once the terminal writes to the session, the app can only observe it.';
/**
 * The first Kilo measured to take a prompt from a second Kilo process while the managed serve runs.
 * On 7.4.23 `kilo run --session` and a prompt typed into `kilo --session` never reached the store
 * while a serve ran (it did once the serve stopped); 7.5.16 and 7.8.40 took both (2026-12-10).
 */
const KILO_TERMINAL_RESUME_FLOOR = '7.5.16';
/** A Kilo message id (`msg_` and Kilo's ascending identifier), the only fork point passed to Kilo. */
const KILO_MESSAGE_ID = /^msg_[0-9A-Za-z]{1,128}$/u;
const KILO_LIVE_MAX_ROWS_PER_SCOPE = 4_096;
const KILO_LIVE_MAX_STATUS_ENTRIES = 4_096;
const KILO_LIVE_MAX_MERGED_SESSIONS = 8_192;
/**
 * How long a Drive ownership read keeps retrying a store the serve is writing. It gates a mutation
 * the user is waiting on (Stop, an approval), usually while the turn it belongs to is running.
 */
const KILO_OWNERSHIP_READ_WITHIN_MS = 2_000;
/**
 * How long an open Drive waits for its managed serve to answer again after it stopped: the broker's
 * supervisor notices a dead serve within its 60 s tick and gives a replacement up to 20 s to start.
 */
const KILO_SERVE_RECOVERY_MS = 120_000;
/**
 * A driven session's store changed (a commit to the database, its WAL or its rollback journal):
 * how long to let it settle before reading it, and how often an unreadable read is tried again.
 */
const KILO_STORE_WATCH_DEBOUNCE_MS = 250;
const KILO_STORE_WATCH_RETRY_MS = 500;
const KILO_STORE_WATCH_RETRIES = 3;
/**
 * How long the roster reuses a health answer. A ready answer stands briefly, so the sweeps of two
 * windows that run back to back share one check. A check that ran into its own timeout stands for
 * {@link KILO_SWEEP_TIMEOUT_TTL_MS}: a serve that accepts and never answers then costs the roster
 * one timeout in that time, not one per sweep. Any other answer is never reused, and every fresh
 * check (a create, the managed-host readiness check) replaces whatever the roster had.
 */
const KILO_SWEEP_READY_TTL_MS = 2_000;
/** How long a roster request that ran into its own timeout is not sent again (see above). */
const KILO_SWEEP_TIMEOUT_TTL_MS = 15_000;
/** Per-directory listings in roster discovery: the request timeout. */
const KILO_LIVE_LIST_TIMEOUT_MS = 3_000;

type KiloLiveReadiness =
  | { kind: 'ready' }
  | { kind: 'temporary'; detail: string }
  | { kind: 'incompatible'; detail: string };

function sameBoundary(left: HistorySourceIdentity, right: HistorySourceIdentity): boolean {
  return left.sourceId === right.sourceId && left.revision === right.revision
    && left.appendPosition === right.appendPosition && left.rewriteToken === right.rewriteToken;
}

/**
 * The variant Kilo records for a model when none was chosen: a prompt sent with `{providerID,
 * modelID}` and no variant is stored as `variant: 'default'` (captured on 7.4.23, 7.5.16 and
 * 7.8.40). Kilo's model options carry no variant, so this one is reported as none, which is what
 * lets the app find the model's catalog entry and its context window.
 */
export const KILO_IMPLICIT_VARIANT = 'default';

/** A model with Kilo's implicit variant reported as none; any other variant is kept. */
export function withoutImplicitKiloVariant<T extends { variant?: string } | undefined>(model: T): T {
  if (!model || model.variant !== KILO_IMPLICIT_VARIANT) return model;
  const { variant: _implicit, ...rest } = model;
  return rest as T;
}

/** A bounded `{providerID, modelID, variant?}` from Kilo's own fields, or undefined. */
function kiloModelPair(
  providerID: unknown,
  modelID: unknown,
  variant: unknown,
): NonNullable<SessionInfo['currentModel']> | undefined {
  if (typeof providerID !== 'string' || typeof modelID !== 'string' || !providerID || !modelID
    || providerID.length > 512 || modelID.length > 512) return undefined;
  return typeof variant === 'string' && variant && variant.length <= 512 && variant !== KILO_IMPLICIT_VARIANT
    ? { providerID, modelID, variant }
    : { providerID, modelID };
}

function preserveModelLabel(
  native: SessionInfo['currentModel'],
  fallback: SessionInfo['currentModel'],
): SessionInfo['currentModel'] {
  if (!native) return fallback ? { ...fallback } : undefined;
  if (native.label || !fallback?.label
    || native.providerID !== fallback.providerID
    || native.modelID !== fallback.modelID) return { ...native };
  return { ...native, label: fallback.label };
}

class KiloDriveOwnership implements OpenCodeLiveOwnershipHooks {
  private knownMessageIds: string[] = [];
  private knownRowIds = new Set<string>();
  private knownEncodings: string[] = [];
  private knownSettledRows = 0;
  private knownUserIds = new Set<string>();
  private claimedUserIds = new Set<string>();
  /** Evidence against this writer was found: its durable Drive eligibility is revoked. */
  private revoked = false;
  /**
   * This connection is over with no evidence against the session: it closed idle, or its serve
   * stopped answering while the session was settled. Durable eligibility stands, and the next
   * attach proves it again from scratch (the exact managed host, the live session, and the exact
   * durable boundary this Drive last proved).
   */
  private ended = false;
  /** A prompt of this Drive is running: claimed, and the native session has not reported idle since. */
  private turnRunning = false;
  /** The durable boundary of the last snapshot this Drive proved (at attach, a mutation or a settle). */
  private lastProven: HistorySourceIdentity;
  /** The settle read in flight: the boundary it proves is the one a recovery must find. */
  private settling?: Promise<unknown>;
  /** Store reads run one at a time, so an older read never records over a newer one. */
  private reconciling: Promise<unknown> = Promise.resolve();
  /**
   * The text of every user prompt part this Drive knows, by part id: read from a proved snapshot
   * (`durable`), or echoed by the serve for a prompt of this Drive before any read saw it. A prompt
   * never streams, so a text that changes was rewritten, however new its message is.
   */
  private knownUserText = new Map<string, { text: string; durable: boolean }>();
  /** The serve stopped answering: the next proof that counts is {@link recover}'s. */
  private away = false;
  private watcher?: FSWatcher;
  private watchTimer?: ReturnType<typeof setTimeout>;
  private watchRetries = 0;

  constructor(
    private readonly session: KiloStoredSession,
    private readonly expected: HistorySourceIdentity,
    private readonly publish: (boundary: HistorySourceIdentity) => void,
    private readonly revoke: (reason: string) => void,
    private readonly closed: () => void,
    /** Whether the serve answering now is the exact managed host this broker launched and owns. */
    private readonly hostOwned: () => Promise<boolean>,
  ) {
    this.lastProven = expected;
  }

  async prime(): Promise<void> {
    const snapshot = await readKiloHistory(this.session, { stableWithinMs: KILO_OWNERSHIP_READ_WITHIN_MS });
    if (!snapshot) throw new Error('Kilo Drive requires one stable SQLite snapshot.');
    const boundary = kiloHistorySourceIdentity(this.session, snapshot);
    if (!sameBoundary(this.expected, boundary)) throw new Error('Kilo durable ownership boundary changed before live attach.');
    this.remember(snapshot);
  }

  async beforeMutation(): Promise<void> { await this.reconcileDisk(false); }

  /** A user row this Drive claimed, or found in a snapshot it proved: announced again, it is not new. */
  knownUserRow(nativeId: string): boolean {
    return this.claimedUserIds.has(nativeId) || this.knownUserIds.has(nativeId) || this.knownRowIds.has(nativeId);
  }

  promptClaimed(nativeId: string): void {
    this.claimedUserIds.add(nativeId);
    this.turnRunning = true;
  }

  promptEchoed(nativeId: string, partId: string, text: string): void {
    if (!this.claimedUserIds.has(nativeId) || this.knownUserText.get(partId)?.durable) return;
    this.knownUserText.set(partId, { text, durable: false });
  }

  promptRejected(nativeId: string): void {
    this.claimedUserIds.delete(nativeId);
    this.turnRunning = false;
  }

  reconcileHistory(nativeUserIds: readonly string[]): void {
    if (this.revoked) return;
    // A user row whose parts carry no text — an image-only prompt — is projected to NO user-message,
    // so knownUserIds never learns its id even though the durable snapshot listed the row. Admitting
    // ids already seen in a snapshot keeps the live check consistent with the disk check, which only
    // ever inspects user-message keys and so already treats a text-less row as unremarkable.
    const foreign = nativeUserIds.find((id) =>
      !this.knownUserIds.has(id) && !this.claimedUserIds.has(id) && !this.knownRowIds.has(id));
    if (foreign) this.fail('Kilo history contains a user prompt from another writer.');
    for (const id of nativeUserIds) this.knownUserIds.add(id);
  }

  async sessionSettled(): Promise<void> {
    // The native session reported idle: no turn of this Drive runs any more, whatever this read finds.
    this.turnRunning = false;
    const settling = this.reconcileDisk(true);
    this.settling = settling.catch(() => undefined);
    await settling;
  }

  /**
   * A serve that stopped answering while the session was settled proves nothing about the session:
   * the store any serve reads is unchanged, and a replacement serve may drive it again once a new
   * attach proves it. Lost mid-turn, the turn's outcome is unknown, so it is revoked as before, as is
   * every other cause (another writer, a rewrite, a deletion, a rejected credential, a mutation that
   * may have landed).
   */
  onUnavailable(reason: string, cause?: OpenCodeLiveUnavailableCause): void {
    if (cause === 'disconnected' && !this.turnRunning) this.end();
    else this.invalidate(reason);
  }

  onClose(status: SessionInfo['status']): void {
    if (this.ended) return;
    if (status !== 'idle') this.invalidate('Kilo Drive closed before the native session settled.');
    else this.end();
  }

  /** Lost between turns, the serve may come back (or be replaced): this Drive waits for it. */
  serverLost(): boolean {
    if (this.turnRunning || this.ended || this.revoked) return false;
    this.away = true;
    return true;
  }

  /**
   * The guards of a fresh attach, against the serve that answers now: it is the exact managed host
   * this broker owns (until it is, the connection keeps waiting), and the durable session is exactly
   * the one this Drive last proved. Anything else ends the connection; eligibility is left as a fresh
   * attach would find it, and that attach refuses the same changed session.
   */
  async recover(): Promise<OpenCodeLiveRecovery> {
    if (this.ended || this.revoked) return { refused: 'Kilo Drive ownership has ended.' };
    // A serve that went away just after the turn settled: that settle's read is the last proof.
    await this.settling;
    if (!await this.hostOwned()) return 'retry';
    const snapshot = await readKiloHistory(this.session, { stableWithinMs: KILO_OWNERSHIP_READ_WITHIN_MS });
    if (!snapshot) return 'retry';
    if (this.ended || this.revoked) return { refused: 'Kilo Drive ownership has ended.' };
    if (!sameBoundary(this.lastProven, kiloHistorySourceIdentity(this.session, snapshot))) {
      this.end();
      return { refused: 'Kilo SQLite history changed while the Kilo Code serve was away; open the session again to check it.' };
    }
    this.away = false;
    return 'proven';
  }

  /**
   * Watch the store while this Drive holds the session, so a rewrite or another writer's prompt is
   * seen when it lands rather than at the next mutation. A turn of this Drive is checked by its
   * settle read instead, and a serve that is away by {@link recover}.
   */
  watch(factory: typeof watch = watch): void {
    if (this.watcher || this.ended || this.revoked) return;
    const name = basename(this.session.databasePath);
    // Not `-shm`: every reader of a WAL database writes its read mark there.
    const relevant = new Set([name, `${name}-wal`, `${name}-journal`]);
    try {
      this.watcher = factory(dirname(this.session.databasePath), { persistent: false }, (_event, filename) => {
        if (filename != null && !relevant.has(String(filename))) return;
        this.watchRetries = 0;
        this.scheduleWatchRead(KILO_STORE_WATCH_DEBOUNCE_MS);
      });
      this.watcher.on('error', () => this.stopWatching());
    } catch {
      this.watcher = undefined;
    }
  }

  private scheduleWatchRead(delayMs: number): void {
    if (this.watchTimer || this.ended || this.revoked) return;
    this.watchTimer = setTimeout(() => {
      this.watchTimer = undefined;
      void this.watchRead();
    }, delayMs);
    this.watchTimer.unref?.();
  }

  private async watchRead(): Promise<void> {
    if (this.ended || this.revoked || this.turnRunning || this.away) return;
    try {
      await this.reconcileDisk(true);
    } catch (error) {
      // Evidence against this writer has already revoked and demoted it; an unreadable store is
      // read again a few times, and otherwise waits for its next change or mutation.
      if (error instanceof OpenCodeLiveOwnershipUnprovenError && this.watchRetries < KILO_STORE_WATCH_RETRIES) {
        this.watchRetries += 1;
        this.scheduleWatchRead(KILO_STORE_WATCH_RETRY_MS);
      }
    }
  }

  private stopWatching(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
    try { this.watcher?.close(); } catch { /* best effort */ }
    this.watcher = undefined;
  }

  /** Whether a known user prompt's stored text changed, or a proved one is gone. */
  private userTextRewritten(snapshot: KiloHistorySnapshot): boolean {
    for (const [partId, known] of this.knownUserText) {
      const stored = snapshot.userTextParts.get(partId);
      if (stored === undefined ? known.durable : stored !== known.text) return true;
    }
    return false;
  }

  private end(): void {
    if (this.ended || this.revoked) return;
    this.ended = true;
    this.stopWatching();
    this.closed();
  }

  private reconcileDisk(publish: boolean): Promise<void> {
    const read = this.reconciling.then(() => this.reconcileDiskNow(publish));
    this.reconciling = read.catch(() => undefined);
    return read;
  }

  private async reconcileDiskNow(publish: boolean): Promise<void> {
    if (this.revoked) throw new Error('Kilo Drive ownership has been revoked.');
    const snapshot = await readKiloHistory(this.session, { stableWithinMs: KILO_OWNERSHIP_READ_WITHIN_MS });
    // Refuse the mutation, but do NOT revoke. `readKiloHistory` answers
    // undefined for "could not read" as well as for "is not there": a `-wal`
    // that will not stabilise is the signature of a BUSY session, which is
    // exactly when a caller is most likely to be here. Revoking on it would
    // surrender durable ownership over a transient read, and `prime()` already
    // treats the same answer as a refusal rather than a revocation. The
    // unproven error is the one the live connection refuses with and does not
    // demote on; a plain Error here used to revoke Drive along with the refusal.
    if (!snapshot) {
      throw new OpenCodeLiveOwnershipUnprovenError('Kilo SQLite ownership snapshot could not be read; refusing this mutation.');
    }
    // The disk was last read at `beforeMutation`, usually mid-turn (a permission reply is the
    // ordinary case), so the turn's own progress since then is not a rewrite: Kilo writes a message
    // in place until it completes (see kiloHistoryContinuation). Read as an append-only prefix, that
    // progress permanently revoked Drive on the next normal turn boundary.
    const prefix = snapshot.messageIds.length >= this.knownMessageIds.length
      && this.knownMessageIds.every((id, index) => snapshot.messageIds[index] === id)
      && kiloHistoryContinuation({ encodings: this.knownEncodings, settledRows: this.knownSettledRows }, snapshot) !== undefined;
    if (!prefix || this.userTextRewritten(snapshot)
      || kiloHistorySourceIdentity(this.session, snapshot).sourceId !== this.lastProven.sourceId) {
      return this.fail('Kilo SQLite history was rewritten or replaced.');
    }
    const users = snapshot.messages.flatMap((message) =>
      message.type === 'user-message' && message.key ? [message.key] : []);
    const foreign = users.find((id) => !this.knownUserIds.has(id) && !this.claimedUserIds.has(id));
    if (foreign) return this.fail('Kilo SQLite history contains a foreign user prompt.');
    this.remember(snapshot);
    // A read that finished after a revocation must not record a boundary for it. One that finished
    // after the connection ended (its serve went away just after the turn settled) is still the
    // settled turn's proof, and the next attach starts from it.
    if (publish && !this.revoked) this.publish(kiloHistorySourceIdentity(this.session, snapshot));
  }

  private remember(snapshot: KiloHistorySnapshot): void {
    this.lastProven = kiloHistorySourceIdentity(this.session, snapshot);
    this.knownMessageIds = [...snapshot.messageIds];
    for (const id of snapshot.messageIds) this.knownRowIds.add(id);
    this.knownEncodings = [...snapshot.encodings];
    this.knownSettledRows = snapshot.settledRows;
    for (const [partId, text] of snapshot.userTextParts) this.knownUserText.set(partId, { text, durable: true });
    for (const message of snapshot.messages) {
      if (message.type === 'user-message' && message.key) this.knownUserIds.add(message.key);
    }
  }

  private fail(reason: string): never {
    this.invalidate(reason);
    throw new Error(reason);
  }

  private invalidate(reason: string): void {
    if (this.revoked) return;
    this.revoked = true;
    this.ended = true;
    this.stopWatching();
    this.revoke(reason);
  }
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs = KILO_HTTP_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readBoundedText(
  response: Response,
  maxBytes = KILO_HTTP_MAX_BODY_BYTES,
): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
}

async function readBoundedJson(response: Response, maxBytes = KILO_HTTP_MAX_BODY_BYTES): Promise<unknown | undefined> {
  const text = await readBoundedText(response, maxBytes);
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

async function boundedKiloFetch(
  base: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const response = await base(input, init);
  const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const url = new URL(String(input instanceof Request ? input.url : input));
  const returnsJson = method === 'GET'
    || (method === 'POST' && url.pathname === '/session')
    || (method === 'POST' && /^\/session\/[^/]+\/fork$/u.test(url.pathname))
    || (method === 'PATCH' && /^\/session\/[^/]+$/u.test(url.pathname));
  if (!returnsJson) {
    // These connection mutations consume status only, so the body is drained
    // either way. Cancelled rather than read: translating a native 2xx into a
    // retryable synthetic failure after the mutation may already have landed
    // would be worse than discarding a body nobody reads.
    await response.body?.cancel().catch(() => undefined);
    return response;
  }
  if (!response.ok) {
    // Drained HERE, once, for every non-2xx that reaches this adapter. Past
    // this point the callers read `status` and `statusText` and nothing else,
    // so an abandoned body just holds its connection out of the pool until the
    // runtime notices — and the very failure that produces these responses is
    // the one where the next request most needs that connection back.
    await response.body?.cancel().catch(() => undefined);
    return response;
  }
  if (!response.body
    || response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) return response;
  const maxBytes = /\/session\/[^/]+\/message$/u.test(url.pathname)
    ? KILO_MAX_RAW_HISTORY_BYTES
    : url.pathname === '/provider'
      ? KILO_MAX_PROVIDER_CATALOG_BYTES
      : KILO_HTTP_MAX_BODY_BYTES;
  const text = await readBoundedText(response, maxBytes);
  if (text === undefined) {
    return new Response(null, { status: 502, statusText: 'Kilo response exceeded the bounded JSON body limit' });
  }
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export const KILO_CAPABILITIES: AgentCapabilities = Object.freeze({
  integrationKind: 'http-sse',
  attachModes: ['live', 'observe'] as AttachMode[],
  supportsObserve: true,
  supportsResume: false,
  supportsLiveAttach: true,
  supportsCrossClientDriveSharing: true,
  supportsNativeArtifact: false,
  // A file reaches Kilo as a path in the prompt to the copy in `<cwd>/.cosyncing/inbox`, which Kilo's
  // own read tool opens (an image comes back as an image attachment), as with OpenCode.
  supportsNativeFileInput: true,
  supportsModelSwitch: true,
  permissionGranularity: 'per-tool',
});

export interface KiloAdapterOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  trace?: (event: KiloStoreTrace | { op: 'observe'; detail: string }) => void;
  observe?: Omit<KiloObserveOptions, 'session' | 'info' | 'trace'>;
  /** @deprecated The floor-gated writer is shipped; retained for fixture compatibility. */
  testOnlyEnableUnverifiedDrive?: boolean;
  baseUrl?: string;
  /** Transport under the authenticated, bounded fetch (default: the global fetch). Fixture hook for in-process servers. */
  fetch?: typeof globalThis.fetch;
  /** The loopback port the broker may launch and own `kilo serve` on (default 4097). Fixture hook, see runtime.ts. */
  managedPort?: number;
  /** How long an open Drive waits for its serve to answer again (default {@link KILO_SERVE_RECOVERY_MS}). Fixture hook. */
  serveRecoveryMs?: number;
  /** How a driven session watches its store for changes (default `fs.watch`). Fixture hook. */
  storeWatch?: typeof watch;
  serverUsername?: string;
  serverPassword?: string;
  isManagedHostOwned?: (identityKey: string) => boolean | Promise<boolean>;
  resolveStoredDriveState?: (info: { tool: string; id: string; nativeId?: string }) => {
    currentModel?: SessionInfo['currentModel'];
    historyBoundary?: HistorySourceIdentity;
  } | undefined;
  revokeStoredDriveEligibility?: (info: { tool: string; id: string; nativeId?: string }) => void;
  recordStoredDriveBoundary?: (info: {
    tool: string; id: string; nativeId?: string; historyBoundary: HistorySourceIdentity;
  }) => void;
  /** Record a session the app forked as one the app created: the provenance Drive requires, as the
   *  broker's create route records it for a created session. */
  recordAppForkedSession?: (info: SessionInfo) => void;
  /** App-selected model persisted by the broker until Kilo records native model evidence. */
  resolveStoredCurrentModel?: (info: {
    tool: string;
    id: string;
    nativeId?: string;
  }) => SessionInfo['currentModel'] | undefined;
  /** Replace the broker hint when Kilo supplies newer native model evidence. */
  recordNativeCurrentModel?: (info: {
    tool: string;
    id: string;
    nativeId?: string;
    currentModel: NonNullable<SessionInfo['currentModel']>;
  }) => void;
}

type KiloTerminalSync = NonNullable<SessionInfo['control']>['terminalSync'];

/** What the terminal resume command is built from. */
interface KiloTerminalResume {
  /** The kilo command as configured: `kilo`, or `COSYNCING_KILO_BIN`. */
  command: string;
  /** The version the managed serve last reported in its health answer, when one answered. */
  serveVersion?: string;
}

const KILO_NO_TERMINAL_JOIN = 'Kilo Code exposes no channel that joins a terminal to the managed server.';

function shellWord(value: string): string {
  return /^[A-Za-z0-9_/:=.,@%+\-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** `kilo --session <id>`: Kilo's own TUI on exactly this session (`kilo [project] --session`, 7.4.23 on). */
export function kiloResumeCommand(command: string, sessionId: string, cwd?: string): string {
  return `${cwd ? `cd ${shellWord(cwd)} && ` : ''}${shellWord(command)} --session ${shellWord(sessionId)}`;
}

/**
 * The terminal section of a session's control: never a join (no channel joins a terminal to the
 * managed serve), and the resume command where one is measured to work: a root session, with no
 * managed serve older than {@link KILO_TERMINAL_RESUME_FLOOR} running beside it.
 */
function kiloTerminalSync(
  resume: KiloTerminalResume | undefined,
  info: { id: string; cwd?: string; origin?: string },
): KiloTerminalSync {
  const closed = { supported: false, syncAvailable: false, active: false } as const;
  if (!resume) return { ...closed, reason: KILO_NO_TERMINAL_JOIN };
  if (info.origin === 'subagent') {
    return { ...closed, reason: 'Kilo Code subagent sessions are Observe-only; a terminal resume of one is unmeasured.' };
  }
  const order = resume.serveVersion ? compareSemanticVersions(resume.serveVersion, KILO_TERMINAL_RESUME_FLOOR) : undefined;
  if (order !== undefined && order < 0) {
    return {
      ...closed,
      reason: `The managed Kilo Code server is ${resume.serveVersion}; while it runs, a second Kilo Code ${resume.serveVersion} `
        + `process does not take a prompt. Kilo Code ${KILO_TERMINAL_RESUME_FLOOR} and newer do.`,
    };
  }
  return {
    ...closed,
    label: 'Resume in Kilo Code',
    command: kiloResumeCommand(resume.command, info.id, info.cwd),
    note: KILO_RESUME_NOTE,
    reason: KILO_NO_TERMINAL_JOIN,
  };
}

function liveControl(reason?: string, driving = true, terminal?: KiloTerminalSync): SessionInfo['control'] {
  const handoffAvailable = !!terminal?.command;
  return {
    drive: reason
      ? { state: 'unavailable', supported: false, reason }
      : driving
        ? { state: 'driving', supported: true, handoffAvailable }
        : { state: 'observing', supported: true, handoffAvailable },
    terminalSync: reason
      ? { supported: false, syncAvailable: false, active: false, reason }
      : terminal ?? { supported: false, syncAvailable: false, active: false, reason: KILO_NO_TERMINAL_JOIN },
  };
}

function observeControl(reason: string, terminal?: KiloTerminalSync): SessionInfo['control'] {
  return {
    drive: { state: 'observing', supported: false, reason },
    terminalSync: terminal ?? { supported: false, syncAvailable: false, active: false, reason: KILO_NO_TERMINAL_JOIN },
  };
}

/**
 * The approval mode a session's own permission rules put it in: Kilo's auto-approve rule present, or
 * not (no rules at all is the default). Rules of another shape say nothing either way.
 */
function kiloPermissionMode(permission: unknown): string | undefined {
  if (permission === undefined || permission === null) return KILO_MODE_DEFAULT;
  if (!Array.isArray(permission)) return undefined;
  return permission.some((rule) => rule && typeof rule === 'object'
    && rule.permission === KILO_AUTO_APPROVE_RULE.permission
    && rule.pattern === KILO_AUTO_APPROVE_RULE.pattern
    && rule.action === KILO_AUTO_APPROVE_RULE.action)
    ? KILO_MODE_AUTO_APPROVE
    : KILO_MODE_DEFAULT;
}

function permissionFromEvent(raw: unknown, sessionId: string): AgentMessage | undefined {
  const event = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  if (['permission.replied', 'permission.v2.replied'].includes(String(event.type))) {
    const properties = event.properties ?? {};
    if (String(properties.sessionID ?? '') !== sessionId) return undefined;
    const response = properties.reply ?? properties.response;
    return {
      type: 'permission-resolved',
      requestId: String(properties.requestID ?? properties.permissionID ?? ''),
      decision: response === 'reject' ? 'reject' : response === 'always' ? 'approve-session' : 'approve',
    };
  }
  if (!['permission.updated', 'permission.asked', 'permission.v2.asked'].includes(String(event.type))) return undefined;
  const properties = event.properties ?? {};
  const permission = properties.permission && typeof properties.permission === 'object'
    ? properties.permission
    : properties;
  if (String(permission.sessionID ?? properties.sessionID ?? '') !== sessionId) return undefined;
  const status = String(permission.status ?? permission.state ?? 'asked').toLowerCase();
  if (!['asked', 'pending'].includes(status)) return undefined;
  const requestId = permission.id ?? permission.permissionID ?? properties.permissionID;
  if (typeof requestId !== 'string' || !requestId) return undefined;
  const toolName = String(permission.permission ?? permission.tool ?? permission.toolName ?? 'Permission');
  const detail = permission.metadata ?? permission.patterns ?? permission.input;
  return {
    type: 'permission-request',
    requestId,
    title: toolName,
    toolName,
    ...(detail === undefined ? {} : { detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }),
    options: ['approve', 'approve-session', 'reject'],
  };
}

/**
 * Await readiness with a deadline, clearing the loser.
 *
 * The `Promise.race` this replaces left its 4s timer ARMED and ref'd whenever
 * readiness won — which is the common case. A broker doing rapid attach/detach
 * therefore never dropped below one live timer, and a suite that fell off the
 * end of its work hung up to four seconds per pending one before the loop could
 * drain.
 */
async function readyWithin(ready: Promise<unknown>, message: string, ms = 4_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type KiloQuestionRequest = Extract<AgentMessage, { type: 'question-request' }>;

/**
 * One Kilo question request (`question.asked` properties, or a `GET /question` row) as the existing
 * question card draws it. Measured on 7.5.16: `{ id: 'que_…', sessionID, questions: [{ question,
 * header, options: [{ label, description }], multiple? }], tool: { messageID, callID } }`; the pending
 * list adds `blocking: null`. Every question is kept, in order, because an answer is one row per
 * question by position.
 */
function questionRequestFrom(raw: unknown, sessionId: string): KiloQuestionRequest | undefined {
  const request = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  if (String(request.sessionID ?? '') !== sessionId) return undefined;
  if (typeof request.id !== 'string' || !request.id || !Array.isArray(request.questions)) return undefined;
  return {
    type: 'question-request',
    requestId: request.id,
    questions: request.questions.map((question: any) => ({
      question: typeof question?.question === 'string' ? question.question : '',
      ...(typeof question?.header === 'string' && question.header ? { header: question.header } : {}),
      options: (Array.isArray(question?.options) ? question.options : []).flatMap((option: any) =>
        typeof option?.label === 'string' && option.label
          ? [{
              label: option.label,
              ...(typeof option.description === 'string' && option.description ? { description: option.description } : {}),
            }]
          : []),
      multiple: question?.multiple === true,
    })),
  };
}

/** `question.replied` carries the answer as sent: one array of labels or typed text per question. */
function answerRows(value: unknown): string[][] | undefined {
  return Array.isArray(value)
    && value.every((row) => Array.isArray(row) && row.every((label) => typeof label === 'string'))
    ? value.map((row: string[]) => [...row])
    : undefined;
}

/** Kilo's request events: its questions, then the permission vocabulary {@link permissionFromEvent} maps. */
function requestFromEvent(raw: unknown, sessionId: string): AgentMessage | undefined {
  const event = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  const type = String(event.type);
  if (type === 'question.asked') return questionRequestFrom(event.properties, sessionId);
  if (type === 'question.replied' || type === 'question.rejected') {
    const properties = event.properties ?? {};
    if (String(properties.sessionID ?? '') !== sessionId) return undefined;
    const requestId = properties.requestID;
    if (typeof requestId !== 'string' || !requestId) return undefined;
    const answers = type === 'question.replied' ? answerRows(properties.answers) : undefined;
    return { type: 'question-resolved', requestId, ...(answers ? { answers } : {}) };
  }
  return permissionFromEvent(raw, sessionId);
}

/**
 * The questions one live connection has put in front of its clients: asked on the event stream, or
 * read pending from `GET /question`. Only these can be answered through it. And the wire settles
 * every open request it withdraws (a reconnect that no longer lists it, a lost or demoted Drive, a
 * close) as `permission-resolved`; for one of these that is restated as the `question-resolved` a
 * question card and its attention item close on.
 *
 * It also keeps the cards Kilo has not settled yet, as last announced or read, for a `GET /question`
 * that fails: those stand unchanged rather than being withdrawn by a read that established nothing.
 */
class KiloQuestionLedger {
  private readonly ids = new Set<string>();
  private readonly open = new Map<string, KiloQuestionRequest>();

  note(message: AgentMessage | undefined): void {
    if (message?.type === 'question-resolved') {
      this.open.delete(message.requestId);
      return;
    }
    if (message?.type !== 'question-request') return;
    this.ids.delete(message.requestId);
    this.ids.add(message.requestId);
    this.open.set(message.requestId, message);
    while (this.ids.size > KILO_LIVE_MAX_QUESTION_IDS) {
      const oldest = this.ids.values().next().value!;
      this.ids.delete(oldest);
      this.open.delete(oldest);
    }
  }

  /** A `GET /question` that answered: exactly these are open now. */
  reread(requests: readonly KiloQuestionRequest[]): void {
    this.open.clear();
    for (const request of requests) this.note(request);
  }

  /** Kilo answered that it no longer holds this question. */
  settle(requestId: string): void {
    this.open.delete(requestId);
  }

  /** The cards a failed `GET /question` leaves standing: those already shown and not yet settled. */
  stillOpen(): KiloQuestionRequest[] {
    return [...this.open.values()];
  }

  surfaced(requestId: string): boolean {
    return this.ids.has(requestId);
  }

  restate(message: AgentMessage): AgentMessage {
    return message.type === 'permission-resolved' && this.ids.has(message.requestId)
      ? { type: 'question-resolved', requestId: message.requestId }
      : message;
  }
}

/** One of Kilo's directory-scoped pending lists (`/permission`, `/question`): its rows, or a throw. */
async function readPendingList(
  context: OpenCodeLiveRequestContext,
  route: '/permission' | '/question',
  what: string,
): Promise<unknown[]> {
  const directory = context.directory ? `?directory=${encodeURIComponent(context.directory)}` : '';
  const response = await context.fetch(`${context.baseUrl}${route}${directory}`, {
    signal: requestSignal(context.signal, 3_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Kilo ${what} read failed with HTTP ${response.status}.`);
  }
  const raw = await readBoundedJson(response);
  if (!Array.isArray(raw)) {
    throw new Error(`Kilo ${what} read returned a non-array document.`);
  }
  return raw.slice(0, KILO_LIVE_MAX_STATUS_ENTRIES);
}

/** Permissions and questions for one live connection; questions it surfaces go in `questions`. */
function kiloRequestDialect(
  questions: KiloQuestionLedger,
  trace?: (detail: string) => void,
): OpenCodeLivePermissionDialect {
  let questionReadFailureTraced = false;
  /**
   * `GET /question`, settled on its own and never thrown. The wire reads the pending list together
   * with the session status, and one throw discards both, so a serve that refuses this route (a
   * build without it, a transient error) would otherwise cost the permission cards and the status
   * seed that read fine. A failed read establishes nothing: the cards this connection already shows
   * stand unchanged (none, on a serve that never offered the route) and nothing new is claimed.
   */
  const readQuestions = async (context: OpenCodeLiveRequestContext): Promise<KiloQuestionRequest[]> => {
    let rows: unknown[];
    try {
      rows = await readPendingList(context, '/question', 'pending-question');
    } catch (error) {
      if (!questionReadFailureTraced) {
        questionReadFailureTraced = true;
        const detail = error instanceof Error ? error.message : String(error);
        trace?.(`Kilo questions could not be read (${detail}); questions already shown are kept, and permissions and status are read as usual.`);
      }
      return questions.stillOpen();
    }
    const read = rows.flatMap((row) => {
      const message = questionRequestFrom(row, context.sessionId);
      return message ? [message] : [];
    });
    questions.reread(read);
    return read;
  };
  return {
    /**
     * THROWS when `/permission` refuses. Answering `[]` is a claim that nothing is
     * pending, and every consumer treats it as one: `seedLiveState` runs on EVERY
     * SSE reconnect and emits `permission-resolved decision:'external'` for each id
     * that has disappeared, so a session genuinely blocked on a permission would
     * have its card dismissed by a 503 during a reconnect — status re-derived as
     * Working, the agent blocked forever, nothing left to click.
     *
     * A throw is the "unknown" the three call sites already handle: two trace and
     * carry on, and the broker's `getPending` keeps its existing map. Questions
     * never throw here (see `readQuestions`).
     */
    async loadPending(context): Promise<AgentMessage[]> {
      const [permissions, pendingQuestions] = await Promise.all([
        readPendingList(context, '/permission', 'pending-permission'),
        readQuestions(context),
      ]);
      return [
        ...permissions.flatMap((permission) => {
          const message = permissionFromEvent({ type: 'permission.asked', properties: permission }, context.sessionId);
          return message?.type === 'permission-request' ? [message] : [];
        }),
        ...pendingQuestions,
      ];
    },
    mapEvent(event, sessionId) {
      const message = requestFromEvent(event, sessionId);
      questions.note(message);
      return message;
    },
    respond: respondToKiloPermission,
  };
}

/**
 * The shared OpenCode-lineage live connection, with Kilo's question transport, its approval modes
 * and its file delivery.
 *
 * Kilo's `question` tool is on for serve clients (`KILO_CLIENT` defaults to `cli`): the turn waits
 * on `question.asked` until `POST /question/{id}/reply` (`{ answers }`) or `/reject` (no body), both
 * scoped by `?directory=` like `GET /question`; Kilo answers `true`, or 404 for a question it no
 * longer holds. The wire maps the events through {@link kiloRequestDialect} and holds the cards; this
 * adds the answer and the dismissal, under the guards a permission reply passes (a writable Drive,
 * the ownership check before the mutation, an ambiguous transport demotes). The card closes on
 * Kilo's own `question.replied` / `question.rejected`, as an OpenCode question does.
 *
 * The approval mode is the prompt's `permissionMode`, applied before the prompt is sent: Kilo's
 * auto-approve rule for this session, set or cleared through `POST /permission/allow-everything`
 * (`{ enable, sessionID }`), which writes the session's own permission rules and nothing of its
 * transcript. Kilo keeps it on the session, so it is sent only when it changes.
 *
 * A file is copied to `<cwd>/.cosyncing/inbox` (the broker has usually staged it there already) and
 * named by its absolute path in the prompt's text, which Kilo stores as sent; Kilo's read tool then
 * opens it. Kilo's own `file` parts are not used: Kilo turns each into text parts of its own (a
 * text file's content, an error for an image the model cannot take) that read as the user's prompt.
 */
class KiloLiveConnection extends OpenCodeLiveConnection {
  private readonly questions: KiloQuestionLedger;
  private readonly questionContext: OpenCodeLiveRequestContext;
  private readonly writer?: OpenCodeLiveOwnershipHooks;
  private ended = false;
  /** Every subscriber, as subscribed: a mode change this connection makes is told to each. */
  private readonly listeners = new Set<AgentMessageHandler>();
  /** A prompt of this connection is being sent: its files and mode first, then the wire's own send. */
  private preparingPrompt = false;
  /** A mode change whose outcome Kilo did not confirm: the next prompt sends its mode whatever it is. */
  private modeUnconfirmed = false;

  constructor(options: Omit<OpenCodeLiveConnectionOptions, 'dialect'>, questions = new KiloQuestionLedger()) {
    super({
      ...options,
      dialect: {
        productId: 'kilo',
        displayName: KILO_DISPLAY_NAME,
        permissions: kiloRequestDialect(questions, options.trace),
        serverReport: kiloServerReport,
        implicitVariant: KILO_IMPLICIT_VARIANT,
      },
    });
    this.questions = questions;
    this.writer = options.ownership;
    this.questionContext = {
      baseUrl: options.baseUrl.replace(/\/$/u, ''),
      sessionId: options.info.id,
      ...(options.info.cwd ? { directory: options.info.cwd } : {}),
      fetch: options.fetch ?? globalThis.fetch,
    };
  }

  override subscribe(handler: AgentMessageHandler): Unsubscribe {
    const listener: AgentMessageHandler = (message) => handler(this.questions.restate(message));
    this.listeners.add(listener);
    const stop = super.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      stop();
    };
  }

  /** The approval modes a prompt may name. A connection that cannot write offers none. */
  async listModes(): Promise<ModeOption[]> {
    return this.driveWritable() ? KILO_PERMISSION_MODES.map((mode) => ({ ...mode })) : [];
  }

  override async sendPrompt(input: PromptInput): Promise<void> {
    if (this.preparingPrompt) {
      throw new Error(`${KILO_DISPLAY_NAME} cannot accept another prompt while one is being sent.`);
    }
    this.preparingPrompt = true;
    try {
      const { files, permissionMode, ...prompt } = input;
      // Refused before a file is written or a mode changed, as the wire refuses the prompt itself.
      if (files?.length || permissionMode !== undefined) this.assertQuestionWritable('prompt');
      const text = files?.length ? this.withAttachmentPaths(input.text, files) : input.text;
      if (permissionMode !== undefined && (this.modeUnconfirmed || permissionMode !== this.info.currentMode)) {
        await this.applyPermissionMode(permissionMode);
      }
      await super.sendPrompt({ ...prompt, text });
    } finally {
      this.preparingPrompt = false;
    }
  }

  /** A file on its own: a prompt with no text of its own that names the file. */
  async sendFile(file: FileInput): Promise<void> {
    await this.sendPrompt({ text: '', files: [file] });
  }

  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    await this.sendQuestion(requestId, 'reply', { answers });
  }

  async rejectQuestion(requestId: string): Promise<void> {
    await this.sendQuestion(requestId, 'reject');
  }

  override async close(): Promise<void> {
    this.ended = true;
    await super.close();
  }

  private driveWritable(): boolean {
    return !this.ended && this.info.attachMode !== 'observe' && this.info.control?.drive.supported === true;
  }

  /** A demoted, withheld (serve away) or read-only connection sends nothing. */
  private assertQuestionWritable(what = 'question reply'): void {
    if (this.driveWritable()) return;
    throw new Error(this.info.control?.drive.reason
      ?? `${KILO_DISPLAY_NAME} ${what} refused: this connection is read-only.`);
  }

  /**
   * Set or clear Kilo's auto-approve rule for this session, under the guards a prompt passes: a
   * writable Drive, an idle session, the ownership check. The prompt is not sent unless Kilo
   * confirmed the change; one Kilo may or may not have made is sent again with the next prompt.
   */
  private async applyPermissionMode(mode: string): Promise<void> {
    if (mode !== KILO_MODE_DEFAULT && mode !== KILO_MODE_AUTO_APPROVE) {
      throw new Error(`${KILO_DISPLAY_NAME} has no approval mode ${JSON.stringify(mode)}.`);
    }
    this.assertQuestionWritable('approval mode change');
    if (this.info.status !== 'idle') {
      throw new Error(`${KILO_DISPLAY_NAME} cannot accept another prompt while the session is ${this.info.status}.`);
    }
    try {
      await this.writer?.beforeMutation('prompt');
    } catch (error) {
      if (!(error instanceof OpenCodeLiveOwnershipUnprovenError)) {
        this.demote(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    this.assertQuestionWritable('approval mode change');
    const { baseUrl, directory } = this.questionContext;
    let response: Response;
    try {
      response = await this.questionContext.fetch(
        `${baseUrl}/permission/allow-everything${directory ? `?directory=${encodeURIComponent(directory)}` : ''}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enable: mode === KILO_MODE_AUTO_APPROVE, sessionID: this.info.id }),
          signal: AbortSignal.timeout(KILO_QUESTION_REPLY_TIMEOUT_MS),
        },
      );
    } catch (error) {
      this.modeUnconfirmed = true;
      throw new Error(`${KILO_DISPLAY_NAME} did not confirm the approval mode change, so the prompt was not sent: `
        + (error instanceof Error ? error.message : String(error)));
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const message = `${KILO_DISPLAY_NAME} authentication was rejected while changing the approval mode.`;
        this.demote(message);
        throw new OpenCodeLiveMutationAmbiguousError(message);
      }
      if (response.status >= 500) this.modeUnconfirmed = true;
      throw new Error(`${KILO_DISPLAY_NAME} approval mode change failed (${response.status}), so the prompt was not sent.`);
    }
    this.modeUnconfirmed = false;
    this.info.currentMode = mode;
    const update: AgentMessage = { type: 'metadata-update', key: 'sessionInfo', value: { currentMode: mode } };
    for (const listener of this.listeners) listener(update);
  }

  /** The prompt text with each file named by its absolute path under `<cwd>/.cosyncing/inbox`. */
  private withAttachmentPaths(text: string, files: readonly FileInput[]): string {
    const refs = files.map((file) => {
      const path = this.inboxPath(file);
      return `- ${oneLine(file.name) || 'file'} (${oneLine(file.mimeType) || 'application/octet-stream'}) -> \`${path}\``;
    });
    const note = `Attached file(s) - read them from these paths:\n${refs.join('\n')}`;
    return text.trim() ? `${text}\n\n${note}` : note;
  }

  /** Where one file is in the session's inbox: the broker's staged copy (checked), or a new one. */
  private inboxPath(file: FileInput): string {
    if (!this.info.cwd) throw new Error(`${KILO_DISPLAY_NAME} attachment delivery requires a workspace.`);
    const inbox = resolve(this.info.cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox');
    if (file.brokerPath) {
      const brokerPath = resolve(file.brokerPath);
      if (dirname(brokerPath) !== inbox || !existsSync(brokerPath)) {
        throw new Error(`${KILO_DISPLAY_NAME} rejected an untrusted broker attachment path.`);
      }
      return brokerPath;
    }
    if (typeof file.data !== 'string') throw new Error(`${KILO_DISPLAY_NAME} attachment bytes are missing.`);
    try {
      mkdirSync(inbox, { recursive: true });
      const base = basename(file.name).replace(/[^\w.\- ]+/gu, '_') || 'file';
      const ext = extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      let name = base;
      for (let n = 2; existsSync(join(inbox, name)); n += 1) name = `${stem}-${n}${ext}`;
      const path = join(inbox, name);
      writeFileSync(path, Buffer.from(file.data, 'base64'), { flag: 'wx' });
      return path;
    } catch (error) {
      throw new Error(`${KILO_DISPLAY_NAME} could not write attachment ${oneLine(file.name)}: ${String(error)}`);
    }
  }

  private async sendQuestion(requestId: string, action: 'reply' | 'reject', body?: { answers: string[][] }): Promise<void> {
    this.assertQuestionWritable();
    // Kilo's question routes are not session-scoped: an id this session never showed (another
    // session's question, a forged one) is refused here rather than delivered.
    if (!this.questions.surfaced(requestId)) {
      throw new ControlRefusedError(`${KILO_DISPLAY_NAME} has no such question open in this session.`, 'request-not-pending');
    }
    try {
      await this.writer?.beforeMutation('permission');
    } catch (error) {
      if (!(error instanceof OpenCodeLiveOwnershipUnprovenError)) {
        this.demote(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    this.assertQuestionWritable();
    const what = action === 'reply' ? 'answer' : 'dismissal';
    const { baseUrl, directory } = this.questionContext;
    let response: Response;
    try {
      response = await this.questionContext.fetch(
        `${baseUrl}/question/${encodeURIComponent(requestId)}/${action}${directory ? `?directory=${encodeURIComponent(directory)}` : ''}`,
        {
          method: 'POST',
          ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(KILO_QUESTION_REPLY_TIMEOUT_MS),
        },
      );
    } catch (error) {
      const message = `${KILO_DISPLAY_NAME} question ${what} transport became ambiguous: ${error instanceof Error ? error.message : String(error)}`;
      this.demote(message);
      throw new OpenCodeLiveMutationAmbiguousError(message, { cause: error });
    }
    if (response.ok) return;
    // Kilo's QuestionNotFoundError: already answered or dismissed (from another client or Kilo's own
    // terminal), or withdrawn. Refused, never acked as delivered.
    if (response.status === 404) {
      this.questions.settle(requestId);
      throw new ControlRefusedError(`${KILO_DISPLAY_NAME} no longer holds this question open.`, 'request-not-pending');
    }
    if (response.status === 401 || response.status === 403 || response.status >= 500) {
      const message = response.status >= 500
        ? `${KILO_DISPLAY_NAME} question ${what} may have been accepted before the server failed (${response.status}).`
        : `${KILO_DISPLAY_NAME} authentication was rejected while sending a question ${what}.`;
      this.demote(message);
      throw new OpenCodeLiveMutationAmbiguousError(message);
    }
    throw new Error(`${KILO_DISPLAY_NAME} question ${what} failed (${response.status}).`);
  }
}

/** A file name or type as one line of the prompt's attachment note. */
function oneLine(value: string): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f`]+/gu, ' ').trim().slice(0, 256);
}

async function respondToKiloPermission(
  context: OpenCodeLiveRequestContext,
  requestId: string,
  decision: PermissionDecision,
): Promise<void> {
  if (decision === 'approve-rule') throw new Error('Kilo Code does not expose persistent approval rules.');
  const response = decision === 'reject' ? 'reject' : decision === 'approve-session' ? 'always' : 'once';
  const directory = context.directory ? `?directory=${encodeURIComponent(context.directory)}` : '';
  let result: Response;
  try {
    result = await context.fetch(
      `${context.baseUrl}/session/${encodeURIComponent(context.sessionId)}/permissions/${encodeURIComponent(requestId)}${directory}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response }),
        signal: AbortSignal.timeout(8_000),
      },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new OpenCodeLiveMutationAmbiguousError(
      `Kilo Code permission transport became ambiguous: ${detail}`,
      { cause: error },
    );
  }
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      throw new OpenCodeLiveMutationAmbiguousError(
        'Kilo Code authentication was rejected while replying to a permission.',
      );
    }
    if (result.status >= 500) {
      throw new OpenCodeLiveMutationAmbiguousError(
        `Kilo Code permission reply may have been accepted before the server failed (${result.status}).`,
      );
    }
    throw new Error(`Kilo Code permission reply failed (${result.status}).`);
  }
}

/**
 * The context window Kilo's own catalog states for one model: its `limit.context` in `GET /provider`
 * (captured on 7.4.23, 7.5.16 and 7.8.40: the configured 32768 of a provider the config adds, 256000
 * for kilo/kilo-auto/free). Kilo's terminal divides its context figure by the same number. A 0, or
 * anything that is not a positive whole number, is no window.
 */
function kiloContextWindow(limit: unknown): number | undefined {
  const context = limit && typeof limit === 'object' ? (limit as { context?: unknown }).context : undefined;
  return typeof context === 'number' && Number.isSafeInteger(context) && context > 0 ? context : undefined;
}

function modelOptions(raw: unknown): ModelOption[] {
  const body = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  const providers = Array.isArray(body.all) ? body.all : Array.isArray(raw) ? raw : [];
  const connected = (() => {
    if (Array.isArray(raw)) return undefined;
    const ids = new Set<string>();
    const source = body.connected;
    if (Array.isArray(source)) {
      for (const value of source.slice(0, 256)) {
        const id = String(typeof value === 'string' ? value : value?.id ?? value?.providerID ?? '').trim();
        if (id) ids.add(id);
      }
      return ids;
    }
    if (source && typeof source === 'object') {
      for (const [key, value] of Object.entries(source).slice(0, 256)) {
        if (value === false || value == null) continue;
        const id = String(typeof value === 'string' ? value : (value as any)?.id ?? (value as any)?.providerID ?? key).trim();
        if (id) ids.add(id);
      }
      return ids;
    }
    return new Set<string>();
  })();
  const out = new Map<string, ModelOption>();
  for (const provider of providers.slice(0, 256)) {
    const providerID = String(provider?.id ?? provider?.providerID ?? '').trim();
    if (connected && !connected.has(providerID)) continue;
    const providerLabel = String(provider?.name ?? provider?.label ?? '').trim();
    const models = Array.isArray(provider?.models)
      ? provider.models.map((model: unknown) => ['', model] as const)
      : provider?.models && typeof provider.models === 'object'
        ? Object.entries(provider.models) : [];
    for (const model of models.slice(0, 2048)) {
      const [modelKey, modelValue] = model;
      const modelID = String((modelValue as any)?.id ?? (modelValue as any)?.modelID ?? modelKey).trim();
      if (!providerID || !modelID) continue;
      const label = String((modelValue as any)?.name ?? (modelValue as any)?.label ?? modelID).trim();
      const key = `${providerID}\0${modelID}`;
      const contextWindow = kiloContextWindow((modelValue as any)?.limit);
      if (!out.has(key)) out.set(key, {
        providerID,
        ...(providerLabel ? { providerLabel } : {}),
        modelID,
        label,
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
  }
  return [...out.values()];
}

function sessionInfo(session: KiloStoredSession, resume?: KiloTerminalResume): SessionInfo {
  return {
    id: session.id, nativeId: session.nativeId, tool: 'kilo', title: session.title,
    cwd: session.cwd, status: session.status, attachMode: 'observe',
    ...(session.model ? { model: session.model } : {}),
    ...(session.currentModel ? { currentModel: session.currentModel } : {}),
    ...(session.currentAgent ? { currentAgent: session.currentAgent } : {}),
    ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
    ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
    ...(session.origin ? { origin: session.origin } : {}),
    ...(session.parentThreadId ? { parentThreadId: session.parentThreadId } : {}),
    control: {
      drive: {
        state: 'observing',
        supported: false,
        reason: 'Kilo Code Drive requires the exact broker-owned managed host and durable app-created root ownership.',
      },
      terminalSync: kiloTerminalSync(resume, session),
    },
  };
}

export class KiloAdapter implements AgentBackend {
  readonly id = 'kilo';
  readonly displayName = KILO_DISPLAY_NAME;
  readonly integration = { externalHost: { managed: true as const } };
  readonly capabilities: AgentCapabilities;
  readonly discoveryBudgetMs = EXTERNAL_HOST_DISCOVERY_BUDGET_MS;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir?: string;
  private readonly trace?: KiloAdapterOptions['trace'];
  private readonly observe?: KiloAdapterOptions['observe'];
  private readonly resolveStoredCurrentModel?: KiloAdapterOptions['resolveStoredCurrentModel'];
  private readonly recordNativeCurrentModel?: KiloAdapterOptions['recordNativeCurrentModel'];
  private readonly baseUrl: string;
  private readonly managedPort: number;
  private readonly serveRecoveryMs: number;
  private readonly storeWatch?: typeof watch;
  private readonly serverUsername: string;
  private readonly serverPassword?: string;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly baseFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  private readonly isManagedHostOwned?: KiloAdapterOptions['isManagedHostOwned'];
  private readonly resolveStoredDriveState?: KiloAdapterOptions['resolveStoredDriveState'];
  private readonly revokeStoredDriveEligibility?: KiloAdapterOptions['revokeStoredDriveEligibility'];
  private readonly recordStoredDriveBoundary?: KiloAdapterOptions['recordStoredDriveBoundary'];
  private readonly recordAppForkedSession?: KiloAdapterOptions['recordAppForkedSession'];
  private readonly driven = new Map<string, OpenCodeLiveConnection>();
  /** The health answer roster discovery may reuse, and until when (see KILO_SWEEP_READY_TTL_MS). */
  private sweepReadiness?: { ready: boolean; until: number };
  /** The version the managed serve last reported in a health answer (see {@link kiloTerminalSync}). */
  private serveVersion?: string;
  /** Roster requests (route and directory) that timed out, and until when they are not sent. */
  private readonly sweepTimeouts = new Map<string, number>();
  private readonly opening = new Set<string>();
  private cachedModels: ModelOption[] = [];
  private readonly candidateSelections = new Map<string, {
    model?: SessionInfo['currentModel'];
  }>();
  private readonly nativeSelections = new Map<string, NonNullable<SessionInfo['currentModel']>>();
  private readonly nativeModelGenerations = new Map<string, number>();
  declare readonly listModels?: () => Promise<ModelOption[]>;
  declare readonly listModes?: () => Promise<ModeOption[]>;
  declare readonly createSession?: (options?: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
    permissionMode?: string;
  }) => Promise<SessionInfo>;
  declare readonly renameSession?: (sessionId: string, title: string | null) => Promise<SessionInfo>;
  /** `kilo export <id>`: Kilo's own JSON document of the session (`{ info, messages }`). */
  readonly transcriptExportFormat = 'json' as const;

  constructor(options: KiloAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.capabilities = KILO_CAPABILITIES;
    this.command = options.command ?? (this.env.COSYNCING_KILO_BIN?.trim() || 'kilo');
    this.managedPort = options.managedPort ?? KILO_MANAGED_PORT;
    this.serveRecoveryMs = options.serveRecoveryMs ?? KILO_SERVE_RECOVERY_MS;
    if (options.storeWatch) this.storeWatch = options.storeWatch;
    this.baseUrl = (options.baseUrl ?? this.env.KILO_URL?.trim() ?? `http://127.0.0.1:${this.managedPort}`).replace(/\/$/u, '');
    this.serverUsername = options.serverUsername?.trim() || this.env.KILO_SERVER_USERNAME?.trim() || 'kilo';
    this.serverPassword = (options.serverPassword ?? this.env.KILO_SERVER_PASSWORD)?.trim()
      || randomBytes(32).toString('base64url');
    this.baseFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.fetcher = this.authenticatedFetch();
    this.isManagedHostOwned = options.isManagedHostOwned;
    this.resolveStoredDriveState = options.resolveStoredDriveState;
    this.revokeStoredDriveEligibility = options.revokeStoredDriveEligibility;
    this.recordStoredDriveBoundary = options.recordStoredDriveBoundary;
    this.recordAppForkedSession = options.recordAppForkedSession;
    if (options.homeDir) this.homeDir = options.homeDir;
    if (options.trace) this.trace = options.trace;
    if (options.observe) this.observe = options.observe;
    if (options.resolveStoredCurrentModel) this.resolveStoredCurrentModel = options.resolveStoredCurrentModel;
    if (options.recordNativeCurrentModel) this.recordNativeCurrentModel = options.recordNativeCurrentModel;
    this.listModels = () => this.listLiveModels();
    this.createSession = (value = {}) => this.createLiveSession(value);
    this.renameSession = (sessionId, title) => this.renameLiveSession(sessionId, title);
  }

  /** The resolve Create and the managed serve start from; never a launch. Without it the broker
   *  lists stored sessions Observe-only and refuses a new live writer, as Create already does. */
  isInstalled(): boolean {
    return resolveInvocation(this.command, { env: this.env }) !== undefined;
  }

  async isAvailable(): Promise<boolean> {
    if (this.isInstalled()) return true;
    const root = kiloDataRoot(this.env, this.homeDir);
    return lstat(root).then((value) => !value.isSymbolicLink() && value.isDirectory()
      && kiloDatabasePaths(root).length > 0, () => false);
  }

  async isManagedHostReady(options?: { signal?: AbortSignal }): Promise<boolean> {
    return this.liveServerAvailable(options?.signal);
  }

  managedHostIdentity(inputs: ManagedHostIdentityInputs): string | null {
    try {
      const base = (inputs.env.KILO_URL?.trim() || `http://127.0.0.1:${this.managedPort}`).replace(/\/$/u, '');
      return `${new URL(base).origin}|${kiloDataRoot(inputs.env as NodeJS.ProcessEnv, inputs.homeDir)}`;
    } catch {
      return null;
    }
  }

  /**
   * The base URL with any credential stripped, for anything a human or a client
   * will read.
   *
   * `KILO_URL=http://kilo:<password>@host:4097` is supported — `authenticatedFetch`
   * branches on `url.username`/`url.password` — and `baseUrl` keeps the userinfo
   * because the fetches need it. Every error message that names the server does
   * not: `runtime.ts` answers a failed `POST /api/sessions/kilo` with
   * `String(err)` in a 500 body, so an interpolated `baseUrl` hands the password
   * to any paired client that asks Kilo to create a session while Kilo is off.
   */
  private safeBaseUrl(): string {
    try { return new URL(this.baseUrl).origin; } catch { return 'the configured Kilo server'; }
  }

  async describeManagedHost(): Promise<ManagedHostDescriptor | null> {
    let url: URL;
    try { url = new URL(this.baseUrl); } catch { return null; }
    const loopback = url.protocol === 'http:' && !url.username && !url.password
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1');
    const port = Number(url.port || 80);
    const invocation = loopback && port === this.managedPort ? await kiloVerifiedInvocation(this.command, this.env) : undefined;
    const launchable = invocation?.kind === 'native';
    return {
      identityKey: `${url.origin}|${kiloDataRoot(this.env, this.homeDir)}`,
      locator: loopback && Number.isSafeInteger(port) && port > 0
        ? { kind: 'tcp-port', port }
        : { kind: 'unknown' },
      launch: launchable
        ? {
            command: invocation.executable,
            args: ['serve', '--hostname', '127.0.0.1', '--port', String(this.managedPort)],
            env: {
              KILO_SERVER_USERNAME: this.serverUsername,
              KILO_SERVER_PASSWORD: this.serverPassword!,
              // The managed server outlives every other Kilo child, so it is the
              // one most able to update the binary out from under the gate.
              KILO_DISABLE_AUTOUPDATE: '1',
            },
            cwd: this.homeDir ?? this.env.HOME ?? process.cwd(),
          }
        : null,
      serving: { port, profile: kiloDataRoot(this.env, this.homeDir) },
      readyTimeoutMs: 20_000,
      stopGraceMs: 5_000,
    };
  }

  diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> { return diagnoseKiloSetup(context); }

  private authenticatedFetch(): typeof globalThis.fetch {
    const url = new URL(this.baseUrl);
    const loopback = url.protocol === 'http:' && !url.username && !url.password
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1');
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const target = new URL(String(input instanceof Request ? input.url : input));
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      for (const [name, value] of new Headers(init?.headers).entries()) headers.set(name, value);
      // The managed credential is loopback-only and origin-bound. It is never
      // forwarded to a configured remote or redirect destination.
      if (loopback && this.serverPassword && target.origin === url.origin) {
        headers.set('authorization', `Basic ${Buffer.from(`${this.serverUsername}:${this.serverPassword}`).toString('base64')}`);
      }
      return boundedKiloFetch(this.baseFetch, input, { ...init, headers, redirect: 'error' });
    }) as typeof globalThis.fetch;
  }

  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    const signal = options?.signal ?? AbortSignal.timeout(EXTERNAL_HOST_DISCOVERY_BUDGET_MS);
    const liveDirectories = new Set<string>();
    const nativeGenerationsAtStart = new Map(this.nativeModelGenerations);
    const sessions = await discoverKiloStore({
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
      ...(options?.updatedAfter === undefined ? {} : { updatedAfter: options.updatedAfter }),
      ...(signal ? { signal } : {}),
      ...(options?.onWork ? { onWork: options.onWork } : {}),
      includeUnverifiedChildren: true,
      collectDirectories: liveDirectories,
      ...(this.trace ? { trace: this.trace } : {}),
      ...(this.resolveStoredDriveState ? {
        ownedBoundary: (session: { id: string; nativeId: string }) =>
          this.resolveStoredDriveState?.({ tool: this.id, id: session.id, nativeId: session.nativeId })?.historyBoundary,
      } : {}),
    });
    // The roster offers Drive only where an attach would take it: not where the store already
    // differs from what the session's Drive last proved.
    const ownedHistoryChanged = new Set(sessions.flatMap((session) => session.ownedHistoryChanged ? [session.id] : []));
    // Read before the rows are built: the serve's version decides whether they offer a terminal resume.
    const ready = await this.sweepServerReady(signal);
    const local = sessions.map((session) => sessionInfo(session, this.terminalResume()));
    if (!ready) return local;
    const live = await this.listLiveSessions(
      [...liveDirectories, ...local.flatMap((info) => info.cwd ? [info.cwd] : [])],
      signal,
      options?.updatedAfter,
    );
    const identity = this.currentManagedIdentity();
    const managedHostOwned = !!identity
      && await this.isManagedHostOwned?.(identity) === true;
    const merged = new Map(local.map((info) => [info.id, info]));
    for (const info of live) {
      const disk = merged.get(info.id);
      if (disk?.currentModel
        && (nativeGenerationsAtStart.get(info.id) ?? 0) === 0
        && (this.nativeModelGenerations.get(info.id) ?? 0) === 0) {
        this.candidateSelections.delete(info.id);
        this.nativeSelections.set(info.id, { ...disk.currentModel });
      }
      const combined: SessionInfo = {
        ...disk,
        ...info,
        ...(disk?.origin ? { origin: disk.origin, parentThreadId: disk.parentThreadId } : {}),
      };
      // A live row that omits model is absence of native evidence, not proof
      // that the older disk model is current. Let retagLiveInfo choose the
      // generation-fenced native cache, then the durable fallback.
      if (!info.currentModel) {
        delete combined.currentModel;
        delete combined.model;
      }
      merged.set(info.id, this.retagLiveInfo(combined, false, false, managedHostOwned, ownedHistoryChanged.has(info.id)));
    }
    return [...merged.values()];
  }

  async canCreateSession(): Promise<boolean> {
    return await kiloVerifiedInvocation(this.command, this.env)
      ? this.liveServerAvailable()
      : false;
  }

  async prepareCreateSession(): Promise<void> {
    // The same typed, retryable refusal every adapter gives when it cannot create right now
    // (`canCreateSession` false): installing or upgrading Kilo is how the user recovers.
    const probe = await probeKilo(this.command, this.env);
    if (!kiloStandingAllowsDrive(probe.standing)) {
      const installed = probe.standing !== 'missing';
      // Kilo v2 is a different product, not an old Kilo: either the configured kilo reports a v2
      // build, or kilo is gone and only v2's `kilo2` is on PATH (found by lookup, never run).
      const kiloV2 = probe.standing === 'kilo-v2'
        ? 'the installed kilo is Kilo v2, which is not supported yet'
        : !installed && resolveInvocation(KILO_V2_COMMAND, { env: this.env }) !== undefined
          ? `no kilo executable was found; \`${KILO_V2_COMMAND}\` (Kilo v2) is installed, and Kilo v2 is not supported yet`
          : undefined;
      throw new SessionCreateTemporarilyUnavailableError(
        kiloV2
          ? `Kilo Code Drive requires Kilo Code ${KILO_MINIMUM_SUPPORTED_VERSION} or a newer 7.x release as kilo; ${kiloV2}. Run \`cosyncing doctor\` for setup guidance.`
          : installed
          ? `Kilo Code Drive requires kilo ${KILO_MINIMUM_SUPPORTED_VERSION} or newer; the installed kilo reports an older or unreadable version. Run \`cosyncing doctor\` for setup guidance.`
          : `Kilo Code Drive requires kilo ${KILO_MINIMUM_SUPPORTED_VERSION} or newer, and no kilo executable was found. Run \`cosyncing doctor\` for setup guidance.`,
        installed ? 'kilo-version-unsupported' : 'kilo-binary-missing',
      );
    }
    const readiness = await this.probeLiveServer();
    if (readiness.kind === 'temporary') {
      throw new SessionCreateTemporarilyUnavailableError(
        `Kilo Code managed server is temporarily unavailable: ${readiness.detail} Wait for broker startup or catalog refresh to finish, then retry.`,
        'kilo-server-unavailable',
      );
    }
    if (readiness.kind === 'incompatible') {
      throw new Error(`Kilo Code managed server is not compatible with Drive: ${readiness.detail}`);
    }
    const descriptor = await this.describeManagedHost();
    if (!descriptor || await this.isManagedHostOwned?.(descriptor.identityKey) !== true) {
      throw new SessionCreateTemporarilyUnavailableError(
        'Kilo Code managed-server ownership is temporarily unavailable. Wait for broker reconciliation, then retry.',
        'kilo-managed-host-unavailable',
      );
    }
  }

  async attach(sessionId: string, mode?: AttachMode): Promise<SessionConnection> {
    if (!kiloSessionIdAdmissible(sessionId)) throw new SessionNotFoundError('This Kilo Code session id is not a session id.');
    if (mode === 'live') {
      if (!await this.liveServerAvailable()) {
        throw new Error('Kilo Code live attach requires the authenticated broker-owned managed server.');
      }
      const descriptor = await this.describeManagedHost();
      if (!descriptor || await this.isManagedHostOwned?.(descriptor.identityKey) !== true) {
        throw new Error('Kilo Code live attach requires the exact broker-owned managed host.');
      }
      const storedSession = (await discoverKiloStore({
        env: this.env,
        ...(this.homeDir ? { homeDir: this.homeDir } : {}),
        includeUnverifiedChildren: true,
      })).find((candidate) => candidate.id === sessionId);
      if (!storedSession || storedSession.origin === 'subagent') {
        throw new Error('Kilo Code Drive is limited to durable root sessions.');
      }
      const stored = this.resolveStoredDriveState?.({ tool: this.id, id: sessionId, nativeId: storedSession.nativeId });
      if (!stored?.historyBoundary) throw new Error('Kilo Code Drive requires durable app-created ownership.');
      if (this.driven.has(sessionId) || this.opening.has(sessionId)) {
        throw new Error('Kilo Code already has a Drive owner; join the existing broker connection.');
      }
      this.opening.add(sessionId);
      let live: SessionInfo | undefined;
      try {
        live = await this.fetchLiveSession(sessionId);
        if (!live) throw new Error('Kilo Code live session was not found on the configured serve.');
        if (live.origin === 'subagent') throw new Error('Kilo Code subagent sessions are Observe-only.');
        // Labels are host-authored by /provider. Load them before the SSE can
        // publish a native model update, otherwise a fast event can overwrite
        // durable selection provenance with an unlabeled id.
        await this.listLiveModels();
      } catch (error) {
        this.opening.delete(sessionId);
        throw error;
      }
      // Scoped to THIS connection: an earlier one that ended (its serve went away) is closed later by
      // the Hub, and must not release the Drive slot a newer attach now holds.
      let connection: OpenCodeLiveConnection | undefined;
      const release = () => {
        if (connection && this.driven.get(sessionId) === connection) this.driven.delete(sessionId);
      };
      const revoke = (reason: string) => {
        release();
        this.revokeStoredDriveEligibility?.({ tool: this.id, id: sessionId, nativeId: storedSession.nativeId });
        this.trace?.({ op: 'observe', detail: reason });
        // Evidence the ownership found in the store itself (a watched change, a settle read) ends
        // Drive for every client now, not at the next mutation.
        connection?.demote(reason);
      };
      const ownership = new KiloDriveOwnership(
        storedSession,
        stored.historyBoundary,
        (historyBoundary) => this.recordStoredDriveBoundary?.({
          tool: this.id, id: sessionId, nativeId: storedSession.nativeId, historyBoundary,
        }),
        revoke,
        release,
        async () => {
          if (!await this.liveServerAvailable()) return false;
          const descriptor = await this.describeManagedHost();
          return !!descriptor && await this.isManagedHostOwned?.(descriptor.identityKey) === true;
        },
      );
      try {
        await ownership.prime();
      } catch (error) {
        this.opening.delete(sessionId);
        throw error;
      }
      const directory = live.cwd;
      const driver = new KiloLiveConnection({
        baseUrl: this.baseUrl,
        info: this.retagLiveInfo(live, true),
        loadModels: () => this.listLiveModels(),
        sendCurrentModelOnPrompt: true,
        // The agent choice is the prompt's `agent`: Kilo keeps a session's agent only from a prompt.
        loadAgents: () => this.listLiveAgents(directory),
        onModelObserved: (model) => {
          const catalogModel = this.cachedModels.find((candidate) =>
            candidate.providerID === model.providerID && candidate.modelID === model.modelID);
          const observed = preserveModelLabel(model, catalogModel) ?? model;
          this.candidateSelections.delete(sessionId);
          this.nativeSelections.set(sessionId, { ...observed });
          this.nativeModelGenerations.set(sessionId, (this.nativeModelGenerations.get(sessionId) ?? 0) + 1);
          this.recordNativeModel(sessionId, live.nativeId, observed);
        },
        loadStatus: (context) => this.loadLiveStatus(context),
        fetch: this.fetcher,
        disconnectedControl: (reason) => liveControl(reason)!,
        ownership,
        serverRecoveryMs: this.serveRecoveryMs,
        trace: (detail) => this.trace?.({ op: 'observe', detail }),
      });
      connection = driver;
      driver.start();
      try {
        await readyWithin(driver.ready, 'Kilo Code SSE did not become ready within 4 seconds.');
        this.driven.set(sessionId, driver);
        ownership.watch(this.storeWatch);
        return driver;
      } catch (error) {
        await driver.close();
        throw error;
      } finally {
        this.opening.delete(sessionId);
      }
    }
    if (mode !== undefined && mode !== 'observe') {
      throw new Error(`Kilo Code does not support ${mode} attach.`);
    }
    const session = (await discoverKiloStore({
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
      includeUnverifiedChildren: true,
      ...(this.trace ? { trace: this.trace } : {}),
    })).find((candidate) => candidate.id === sessionId);
    if (session) {
      return new KiloObserveConnection({
        session, info: sessionInfo(session, this.terminalResume()), ...(this.trace ? { trace: this.trace } : {}), ...this.observe,
      });
    }
    if (!await this.liveServerAvailable()) {
      throw new SessionNotFoundError('Kilo Code session is missing or its SQLite schema is unsupported.');
    }
    const live = await this.fetchLiveSession(sessionId);
    if (!live) throw new SessionNotFoundError('Kilo Code session is unavailable from both SQLite and the managed server.');
    live.attachMode = 'observe';
    live.control = observeControl(live.origin === 'subagent'
      ? 'Kilo Code subagent sessions are Observe-only.'
      : 'This Kilo Code session has no durable app-created writer ownership.', kiloTerminalSync(this.terminalResume(), live));
    const connection = new KiloLiveConnection({
      baseUrl: this.baseUrl,
      info: live,
      loadModels: () => this.listLiveModels(),
      loadStatus: (context) => this.loadLiveStatus(context),
      fetch: this.fetcher,
      disconnectedControl: (reason) => observeControl(reason)!,
      trace: (detail) => this.trace?.({ op: 'observe', detail }),
    });
    connection.start();
    try {
      await readyWithin(connection.ready, 'Kilo Code Observe SSE did not become ready within 4 seconds.');
      return connection;
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  /** Roster discovery's readiness: a recent answer when one may be reused, a fresh check otherwise. */
  private async sweepServerReady(signal?: AbortSignal): Promise<boolean> {
    const remembered = this.sweepReadiness;
    if (remembered && Date.now() < remembered.until) return remembered.ready;
    return (await this.probeLiveServer(signal)).kind === 'ready';
  }

  private async probeLiveServer(signal?: AbortSignal): Promise<KiloLiveReadiness> {
    const timeout = AbortSignal.timeout(1_500);
    const readiness = await this.readLiveServer(timeout, signal);
    // Only this request's own timeout says the serve hangs: a caller that stopped waiting says nothing.
    const ttl = readiness.kind === 'ready'
      ? KILO_SWEEP_READY_TTL_MS
      : timeout.aborted && !signal?.aborted ? KILO_SWEEP_TIMEOUT_TTL_MS : 0;
    this.sweepReadiness = ttl > 0 ? { ready: readiness.kind === 'ready', until: Date.now() + ttl } : undefined;
    return readiness;
  }

  private async readLiveServer(timeout: AbortSignal, signal?: AbortSignal): Promise<KiloLiveReadiness> {
    if (signal?.aborted) return { kind: 'temporary', detail: 'the readiness request was cancelled.' };
    if (!this.serverPassword) return { kind: 'incompatible', detail: 'the managed-server credential is missing.' };
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/global/health`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.trace?.({ op: 'observe', detail: `Kilo live probe failed: ${detail}` });
      return { kind: 'temporary', detail: `the health endpoint could not be reached (${detail}).` };
    }
    if ([502, 503, 504].includes(response.status)) {
      return { kind: 'temporary', detail: `the health endpoint returned ${response.status}.` };
    }
    if (response.status === 401 || response.status === 403) {
      return { kind: 'incompatible', detail: `the managed-server credential was rejected (${response.status}).` };
    }
    if (response.status === 404) {
      // Every Kilo 7.x serves /global/health. Kilo v2 moved its API under /api and has none.
      return {
        kind: 'incompatible',
        detail: 'the health endpoint returned 404, so this is not a Kilo Code 7.x server (Kilo v2 has no /global/health, and Kilo v2 is not supported yet).',
      };
    }
    if (!response.ok) {
      return { kind: 'incompatible', detail: `the health endpoint returned unexpected status ${response.status}.` };
    }
    try {
      const health = await readBoundedJson(response) as { healthy?: unknown; version?: unknown } | undefined;
      if (health?.healthy !== true) {
        return { kind: 'incompatible', detail: 'the health response did not declare healthy=true.' };
      }
      // A floor, not equality: the managed server is the same binary the CLI
      // gate already admitted, and the shapes this adapter reads from it are
      // checked structurally elsewhere. Requiring an exact match here would
      // refuse a server the CLI gate had just accepted.
      if (typeof health.version === 'string' && health.version.length <= 64) this.serveVersion = health.version;
      const standing = kiloVersionStanding(typeof health.version === 'string' ? health.version : undefined);
      if (!kiloStandingAllowsDrive(standing)) {
        return {
          kind: 'incompatible',
          detail: standing === 'kilo-v2'
            ? `server version ${String(health.version)} is Kilo v2, which is not supported yet.`
            : `server version ${String(health.version ?? 'missing')} is below the measured floor ${KILO_MINIMUM_SUPPORTED_VERSION}.`,
        };
      }
      return { kind: 'ready' };
    } catch (error) {
      return {
        kind: 'incompatible',
        detail: `the health response was malformed (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
  }

  private async liveServerAvailable(signal?: AbortSignal): Promise<boolean> {
    return (await this.probeLiveServer(signal)).kind === 'ready';
  }

  private async createLiveSession(options: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
    permissionMode?: string;
  }): Promise<SessionInfo> {
    await this.prepareCreateSession();
    if (options.permissionMode !== undefined) {
      // Kilo keeps its approval mode as the session's own permission rules, set on a session that exists:
      // the first prompt names the mode (see KiloLiveConnection).
      throw new Error('Kilo Code create-time permission mode is unavailable; the first prompt sets the session\'s approval mode.');
    }
    const directory = options.directory ? `?directory=${encodeURIComponent(options.directory)}` : '';
    const body: Record<string, unknown> = {};
    if (options.title) body.title = options.title;
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/session${directory}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(KILO_HTTP_MUTATION_TIMEOUT_MS),
      });
    } catch (error) {
      throw new OpenCodeLiveMutationAmbiguousError(
        `Kilo Code create transport became ambiguous: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!response.ok) {
      if (response.status === 502 && /bounded JSON body limit/u.test(response.statusText)) {
        throw new OpenCodeLiveMutationAmbiguousError(
          'Kilo Code create was accepted but returned no bounded stable session identity.',
        );
      }
      if (response.status >= 500) {
        throw new OpenCodeLiveMutationAmbiguousError(
          `Kilo Code create may have been accepted before the server failed (${response.status}).`,
        );
      }
      throw new Error(`Kilo Code create failed (${response.status}).`);
    }
    const info = this.liveSessionInfo(await readBoundedJson(response));
    if (!info) {
      throw new OpenCodeLiveMutationAmbiguousError(
        'Kilo Code create was accepted but returned no bounded stable session identity.',
      );
    }
    await this.recordNewSessionBoundary(info.id, 'create');
    let selectedModel: SessionInfo['currentModel'];
    if (options.model) {
      const catalogModel = this.cachedModels.find((candidate) =>
        candidate.providerID === options.model!.providerID && candidate.modelID === options.model!.modelID);
      selectedModel = {
        ...options.model,
        ...(catalogModel?.label ? { label: catalogModel.label } : {}),
      };
    }
    this.candidateSelections.set(info.id, {
      ...(selectedModel ? { model: selectedModel } : {}),
    });
    // The runtime persists app-created provenance immediately after this call.
    // This create response must already advertise live attach so the client can
    // open the writer without waiting for another roster refresh.
    return this.retagLiveInfo(info, false, true);
  }

  /**
   * The store row of a session the managed serve just made (a create, a fork), recorded as the
   * boundary its Drive starts from: the serve writes it to SQLite after it answers.
   */
  private async recordNewSessionBoundary(id: string, what: 'create' | 'fork'): Promise<void> {
    let materialized: KiloStoredSession | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      materialized = (await discoverKiloStore({
        env: this.env,
        ...(this.homeDir ? { homeDir: this.homeDir } : {}),
        includeUnverifiedChildren: true,
      })).find((candidate) => candidate.id === id && candidate.origin !== 'subagent');
      if (materialized) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const snapshot = materialized ? await readKiloHistory(materialized) : undefined;
    if (!materialized || !snapshot) {
      throw new OpenCodeLiveMutationAmbiguousError(
        `Kilo Code ${what} did not materialize one stable root SQLite identity.`,
      );
    }
    this.recordStoredDriveBoundary?.({
      tool: this.id,
      id: materialized.id,
      nativeId: materialized.nativeId,
      historyBoundary: kiloHistorySourceIdentity(materialized, snapshot),
    });
  }

  /** Whether a fork can run now: the managed serve Create needs, as the last health check found it. */
  async canForkSession(): Promise<boolean> {
    return !!await kiloVerifiedInvocation(this.command, this.env) && await this.sweepServerReady();
  }

  /**
   * Kilo's own fork, `POST /session/:id/fork` with `{ messageID? }` (in every Kilo from 7.4.23): a new
   * root session in the source's directory, titled "<title> (fork #n)", holding copies of the source's
   * messages: all of them, or those before `messageID` (captured 2026-12-10 on 7.4.23, 7.5.16 and
   * 7.8.40). The copy is a session of the managed serve like a created one, so its store row is
   * recorded as the boundary its Drive would start from; whether it may be driven is the broker's
   * record of the sessions the app created.
   */
  async forkSession(sessionId: string, opts: { messageId?: string | null } = {}): Promise<SessionInfo> {
    if (!kiloSessionIdAdmissible(sessionId)) throw new SessionNotFoundError('This Kilo Code session id is not a session id.');
    const messageID = opts.messageId?.trim() || undefined;
    if (messageID !== undefined && !KILO_MESSAGE_ID.test(messageID)) {
      throw new Error('Kilo Code can fork only at one of its own message ids.');
    }
    await this.prepareCreateSession();
    const source = await this.fetchLiveSession(sessionId);
    if (!source) throw new SessionNotFoundError('The managed Kilo Code server does not list this session.');
    if (source.origin === 'subagent') {
      throw new AgentOwnedSessionError('Kilo Code subagent sessions are written by their parent run and cannot be forked.', 'fork');
    }
    const directory = source.cwd ? `?directory=${encodeURIComponent(source.cwd)}` : '';
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}/fork${directory}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(messageID ? { messageID } : {}),
        signal: AbortSignal.timeout(KILO_HTTP_MUTATION_TIMEOUT_MS),
      });
    } catch (error) {
      throw new OpenCodeLiveMutationAmbiguousError(
        `Kilo Code fork transport became ambiguous: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!response.ok) {
      if (response.status === 404) throw new SessionNotFoundError('The managed Kilo Code server does not list this session.');
      if (response.status === 502 && /bounded JSON body limit/u.test(response.statusText)) {
        throw new OpenCodeLiveMutationAmbiguousError('Kilo Code fork was accepted but returned no bounded stable session identity.');
      }
      if (response.status >= 500) {
        throw new OpenCodeLiveMutationAmbiguousError(
          `Kilo Code fork may have been accepted before the server failed (${response.status}).`,
        );
      }
      throw new Error(`Kilo Code fork failed (${response.status}).`);
    }
    const info = this.liveSessionInfo(await readBoundedJson(response));
    if (!info || info.id === sessionId || info.origin === 'subagent') {
      throw new OpenCodeLiveMutationAmbiguousError('Kilo Code fork was accepted but returned no bounded stable session identity.');
    }
    await this.recordNewSessionBoundary(info.id, 'fork');
    // The copy is the app's own session, like a created one: Drive follows the same provenance.
    this.recordAppForkedSession?.(info);
    const identity = this.currentManagedIdentity();
    const managedHostOwned = !!identity && await this.isManagedHostOwned?.(identity) === true;
    return this.retagLiveInfo(info, false, false, managedHostOwned);
  }

  /**
   * `kilo export <id>`: Kilo's JSON document of the session on stdout (`{ info, messages }`; its
   * "Exporting session" line goes to stderr), run from the session's own directory, also beside a
   * running managed serve (captured 2026-12-10 on 7.4.23, 7.5.16 and 7.8.40). Without `--sanitize`:
   * that replaces every text part, tool input and tool output with a placeholder, which leaves no
   * transcript to export. The broker redacts what it delivers.
   */
  async exportTranscript(
    sessionId: string,
    opts: { tempDir: string; maxBytes: number; timeoutMs: number },
  ): Promise<{ path: string; format: 'json' }> {
    // The id becomes an argv word: one that is not a session id never reaches the CLI.
    if (!kiloSessionIdAdmissible(sessionId)) throw new SessionNotFoundError('This Kilo Code session id is not a session id.');
    const invocation = await kiloVerifiedInvocation(this.command, this.env);
    if (!invocation) {
      throw new Error(`Kilo Code transcript export requires kilo ${KILO_MINIMUM_SUPPORTED_VERSION} or newer.`);
    }
    const stored = (await discoverKiloStore({
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
      includeUnverifiedChildren: true,
    })).find((candidate) => candidate.id === sessionId);
    if (!stored) throw new SessionNotFoundError('Kilo Code session is missing from its store.');
    const cwd = stored.cwd && existsSync(stored.cwd) ? stored.cwd : this.homeDir ?? this.env.HOME ?? process.cwd();
    const proc = bunSpawnResolvedInvocation(invocation, ['export', sessionId], {
      cwd,
      env: kiloChildEnv(this.env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = new Response(proc.stderr).text().catch(() => '');
    const chunks: Buffer[] = [];
    let total = 0;
    let timedOut = false;
    let tooLarge = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch { /* already exited */ }
    }, opts.timeoutMs);
    try {
      const reader = proc.stdout.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          tooLarge = true;
          try { proc.kill(); } catch { /* already exited */ }
          break;
        }
        chunks.push(Buffer.from(value));
      }
      const code = await proc.exited;
      if (tooLarge) throw new TranscriptExportTooLargeError('kilo export exceeded the size cap', opts.maxBytes);
      if (timedOut) throw new Error('kilo export timed out');
      if (code !== 0) {
        throw new Error(`kilo export exited ${code}: ${(await stderr).split('\n')[0]?.slice(0, 200) ?? ''}`);
      }
    } finally {
      clearTimeout(timer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let exported: any;
    try { exported = JSON.parse(text); } catch { exported = undefined; }
    if (exported?.info?.id !== sessionId || !Array.isArray(exported?.messages)) {
      throw new Error('kilo export did not write the session\'s JSON document.');
    }
    const path = join(opts.tempDir, 'export.json');
    writeFileSync(path, text);
    return { path, format: 'json' };
  }

  /** Terminal handoff ends the app's Drive of this session for good (see {@link AgentBackend.releaseDriveEligibility}). */
  releaseDriveEligibility(sessionId: string): void {
    if (!kiloSessionIdAdmissible(sessionId)) return;
    this.revokeStoredDriveEligibility?.({ tool: this.id, id: sessionId, nativeId: sessionId });
  }

  private async renameLiveSession(sessionId: string, title: string | null): Promise<SessionInfo> {
    if (!kiloSessionIdAdmissible(sessionId)) throw new SessionNotFoundError('This Kilo Code session id is not a session id.');
    await this.prepareCreateSession();
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: title?.trim() || null }),
        signal: AbortSignal.timeout(KILO_HTTP_MUTATION_TIMEOUT_MS),
      });
    } catch (error) {
      throw new OpenCodeLiveMutationAmbiguousError(
        `Kilo Code rename transport became ambiguous: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!response.ok) {
      if (response.status === 502 && /bounded JSON body limit/u.test(response.statusText)) {
        throw new OpenCodeLiveMutationAmbiguousError(
          'Kilo Code rename was accepted but returned no bounded stable session identity.',
        );
      }
      if (response.status >= 500) {
        throw new OpenCodeLiveMutationAmbiguousError(
          `Kilo Code rename may have been accepted before the server failed (${response.status}).`,
        );
      }
      throw new Error(`Kilo Code rename failed (${response.status}).`);
    }
    const info = this.liveSessionInfo(await readBoundedJson(response));
    if (!info) {
      throw new OpenCodeLiveMutationAmbiguousError(
        'Kilo Code rename was accepted but returned no bounded stable session identity.',
      );
    }
    const identity = this.currentManagedIdentity();
    const managedHostOwned = !!identity
      && await this.isManagedHostOwned?.(identity) === true;
    // The renamed row offers Drive only where an attach would take it, by the roster's own check:
    // not where the store already differs from what the session's Drive last proved.
    const ownedHistoryChanged = managedHostOwned && !this.driven.has(info.id)
      && await this.ownedHistoryChanged(info.id);
    return this.retagLiveInfo(info, false, false, managedHostOwned, ownedHistoryChanged);
  }

  /** Discovery's drift check for one session (the `ownedBoundary` of discoverKiloStore). */
  private async ownedHistoryChanged(sessionId: string): Promise<boolean> {
    if (!this.resolveStoredDriveState) return false;
    const stored = (await discoverKiloStore({
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
      includeUnverifiedChildren: true,
      ...(this.trace ? { trace: this.trace } : {}),
      ownedBoundary: (session: { id: string; nativeId: string }) => session.id === sessionId
        ? this.resolveStoredDriveState?.({ tool: this.id, id: session.id, nativeId: session.nativeId })?.historyBoundary
        : undefined,
    })).find((session) => session.id === sessionId);
    return stored?.ownedHistoryChanged === true;
  }

  private retagLiveInfo(
    info: SessionInfo,
    forceDriving = false,
    forceEligible = false,
    managedHostOwned = false,
    ownedHistoryChanged = false,
  ): SessionInfo {
    const selection = this.candidateSelections.get(info.id);
    const nativeSelection = this.nativeSelections.get(info.id);
    const storedModel = !info.currentModel && !nativeSelection && !selection?.model
      ? this.resolveStoredCurrentModel?.({ tool: this.id, id: info.id, nativeId: info.nativeId })
      : undefined;
    info.tool = this.id;
    info.nativeId ??= info.id;
    const nativeModel = withoutImplicitKiloVariant(info.currentModel ?? nativeSelection ?? selection?.model ?? storedModel);
    const catalogModel = nativeModel ? this.cachedModels.find((candidate) =>
      candidate.providerID === nativeModel.providerID && candidate.modelID === nativeModel.modelID) : undefined;
    const fallbackModel = catalogModel ?? selection?.model ?? storedModel ?? nativeSelection;
    const pendingModel = preserveModelLabel(nativeModel, fallbackModel);
    if (pendingModel) {
      info.currentModel = { ...pendingModel };
      info.model = `${pendingModel.providerID}/${pendingModel.modelID}`;
    }
    delete info.terminalSyncHint;
    const durable = info.origin !== 'subagent' && !ownedHistoryChanged
      && this.resolveStoredDriveState?.({ tool: this.id, id: info.id, nativeId: info.nativeId })?.historyBoundary !== undefined;
    const driving = forceDriving || this.driven.has(info.id);
    const eligible = forceEligible || driving || (durable && managedHostOwned);
    const terminal = kiloTerminalSync(this.terminalResume(), info);
    if (driving || eligible) {
      info.attachMode = 'live';
      info.control = liveControl(undefined, driving, terminal);
    } else {
      info.attachMode = 'observe';
      info.control = observeControl(info.origin === 'subagent'
        ? 'Kilo Code subagent sessions are Observe-only.'
        : 'Kilo Code Drive is restricted to durable root sessions created by this broker installation.', terminal);
    }
    return info;
  }

  private terminalResume(): KiloTerminalResume {
    return { command: this.command, ...(this.serveVersion ? { serveVersion: this.serveVersion } : {}) };
  }

  private currentManagedIdentity(): string | undefined {
    try { return `${new URL(this.baseUrl).origin}|${kiloDataRoot(this.env, this.homeDir)}`; } catch { return undefined; }
  }

  private recordNativeModel(
    id: string,
    nativeId: string | undefined,
    currentModel: NonNullable<SessionInfo['currentModel']>,
  ): void {
    this.recordNativeCurrentModel?.({ tool: this.id, id, ...(nativeId ? { nativeId } : {}), currentModel });
  }

  /** A live serve row, admitted only under the store's own id and directory rules: the serve lists
   *  what the store holds, so a row the store would withhold is withheld here too, and nothing
   *  attaches to it. A row that names no directory (absent or empty) has no workspace to expose and
   *  stays as it was. */
  private liveSessionInfo(raw: any): SessionInfo | undefined {
    const id = raw?.id;
    if (!kiloSessionIdAdmissible(id)) return undefined;
    if (raw.directory != null && raw.directory !== '' && !kiloSessionDirectoryAdmissible(raw.directory)) return undefined;
    if (raw.parentID !== undefined && raw.parentID !== null && raw.parentID !== ''
      && !kiloSessionIdAdmissible(raw.parentID)) return undefined;
    // Kilo names a session's model `{id, providerID, variant?}` (captured on 7.4.23, 7.5.16 and
    // 7.8.40), in rows and in a fork's answer; `modelID` is the older spelling.
    const model = raw?.model && typeof raw.model === 'object'
      ? kiloModelPair(raw.model.providerID, raw.model.id ?? raw.model.modelID, raw.model.variant)
      : undefined;
    return {
      id,
      nativeId: id,
      tool: this.id,
      title: String(raw.title ?? ''),
      ...(typeof raw.directory === 'string' ? { cwd: raw.directory } : {}),
      // `offline`: the model provider is unreachable and Kilo waits to retry; the turn is still open.
      // `scheduled` (7.8): a wakeup is pending and no turn runs, so it stays idle.
      status: /busy|retry|running|offline/u.test(String(raw.status?.type ?? raw.status ?? '').toLowerCase())
        ? 'working'
        : 'idle',
      attachMode: 'live',
      ...(model ? { currentModel: model, model: `${model.providerID}/${model.modelID}` } : {}),
      ...(typeof raw.agent === 'string' ? { currentAgent: raw.agent } : {}),
      ...(typeof raw.parentID === 'string' && raw.parentID
        ? { origin: 'subagent' as const, parentThreadId: raw.parentID }
        : {}),
      // The session's own permission rules (`GET /session/:id`): Kilo's auto-approve rule, or not.
      ...(kiloPermissionMode(raw.permission) ? { currentMode: kiloPermissionMode(raw.permission)! } : {}),
      ...(Number.isFinite(raw.time?.created) ? { createdAt: Number(raw.time.created) } : {}),
      ...(Number.isFinite(raw.time?.updated) ? { updatedAt: Number(raw.time.updated) } : {}),
      control: liveControl(),
    };
  }

  private async listLiveSessions(
    directories: string[],
    signal?: AbortSignal,
    updatedAfter?: number,
  ): Promise<SessionInfo[]> {
    const queries: Array<string | undefined> = [
      undefined,
      ...new Set(directories.map((directory) => directory.trim()).filter(Boolean)),
    ].slice(0, 257);
    const merged = new Map<string, SessionInfo>();
    // Kilo scopes /session and /session/status to one directory. Query the
    // directories already proved by the bounded local store, with modest
    // concurrency so a large roster cannot fan out hundreds of requests.
    for (let offset = 0; offset < queries.length; offset += 8) {
      if (signal?.aborted || merged.size >= KILO_LIVE_MAX_MERGED_SESSIONS) break;
      const rows = await Promise.all(queries.slice(offset, offset + 8).map((directory) =>
        this.listLiveSessionsInDirectory(directory, signal, updatedAfter).catch(() => [])));
      for (const info of rows.flat()) {
        if (!merged.has(info.id) && merged.size >= KILO_LIVE_MAX_MERGED_SESSIONS) break;
        merged.set(info.id, info);
      }
    }
    return [...merged.values()];
  }

  /**
   * GET one roster route with its own timeout and read its bounded JSON body. A request that ran
   * into that timeout fails again, as it did, for the next {@link KILO_SWEEP_TIMEOUT_TTL_MS}
   * without being sent; a caller that stopped waiting is not a timeout and is not remembered.
   */
  private async sweepJson(route: string, signal?: AbortSignal): Promise<{ ok: boolean; body: unknown }> {
    const until = this.sweepTimeouts.get(route);
    if (until !== undefined && Date.now() < until) throw new Error(`Kilo ${route.split('?')[0]} timed out recently.`);
    const timeout = AbortSignal.timeout(KILO_LIVE_LIST_TIMEOUT_MS);
    try {
      const response = await this.fetcher(`${this.baseUrl}${route}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        this.sweepTimeouts.delete(route);
        return { ok: false, body: undefined };
      }
      const body = await readBoundedJson(response);
      this.sweepTimeouts.delete(route);
      return { ok: true, body };
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) {
        const timedOutAt = Date.now();
        if (this.sweepTimeouts.size >= 1_024) {
          for (const [key, expiry] of this.sweepTimeouts) if (expiry <= timedOutAt) this.sweepTimeouts.delete(key);
        }
        this.sweepTimeouts.set(route, timedOutAt + KILO_SWEEP_TIMEOUT_TTL_MS);
      }
      throw error;
    }
  }

  private async listLiveSessionsInDirectory(
    directory?: string,
    signal?: AbortSignal,
    updatedAfter?: number,
  ): Promise<SessionInfo[]> {
    if (signal?.aborted) return [];
    const suffix = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    const [listing, statusListing] = await Promise.all([
      this.sweepJson(`/session${suffix}`, signal),
      this.sweepJson(`/session/status${suffix}`, signal).catch(() => undefined),
    ]);
    if (!listing.ok) return [];
    const raw = listing.body;
    const rawStatuses = statusListing?.ok ? statusListing.body : undefined;
    const statuses = rawStatuses && typeof rawStatuses === 'object' && !Array.isArray(rawStatuses)
      ? Object.fromEntries(Object.entries(rawStatuses).slice(0, KILO_LIVE_MAX_STATUS_ENTRIES)) as Record<string, { type?: string }>
      : {};
    return Array.isArray(raw) ? raw.slice(0, KILO_LIVE_MAX_ROWS_PER_SCOPE).flatMap((row) => {
      const info = this.liveSessionInfo({ ...row, status: statuses[String(row?.id)] ?? row?.status });
      if (!info) return [];
      if (updatedAfter !== undefined && info.status === 'idle'
        && (info.updatedAt ?? info.createdAt) !== undefined
        && (info.updatedAt ?? info.createdAt)! < updatedAfter) return [];
      return [info];
    }) : [];
  }

  private async loadLiveStatus(context: OpenCodeLiveRequestContext): Promise<SessionInfo['status'] | undefined> {
    const directory = context.directory ? `?directory=${encodeURIComponent(context.directory)}` : '';
    const response = await context.fetch(`${context.baseUrl}/session/status${directory}`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const raw = await readBoundedJson(response);
    // `undefined` means UNKNOWN and every caller treats it that way; `'idle'` is
    // a claim. The `!response.ok` line above gets that right, and the parse path
    // did not: an unparseable or non-object body collapsed to `{}`, whose
    // missing entry then read as a definite `idle` — so a truncated or garbled
    // status body could publish a busy session as finished.
    const snapshot = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).slice(0, KILO_LIVE_MAX_STATUS_ENTRIES)) as Record<string, { type?: string }>
      : undefined;
    if (!snapshot) return undefined;
    const type = snapshot[context.sessionId]?.type;
    // `offline` (model provider unreachable, Kilo retrying) is a turn still open; `scheduled` (7.8, a
    // wakeup pending) runs nothing until it fires.
    if (type === 'busy' || type === 'retry' || type === 'offline') return 'working';
    if (type === undefined || type === 'idle' || type === 'scheduled') return 'idle';
    return undefined;
  }

  private async fetchLiveSession(sessionId: string): Promise<SessionInfo | undefined> {
    if (!kiloSessionIdAdmissible(sessionId)) return undefined;
    const response = await this.fetcher(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const info = this.liveSessionInfo(await readBoundedJson(response));
    // The serve answers for exactly the id asked: anything else is not this session.
    return info?.id === sessionId ? info : undefined;
  }

  /** Kilo's agents for one directory (a project can add its own). A refused or unreadable `/agent`
   *  throws: the agent list is then unknown, which an empty list would misstate as "no agents". */
  private async listLiveAgents(directory?: string): Promise<AgentOption[]> {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    const response = await this.fetcher(`${this.baseUrl}/agent${query}`, { signal: AbortSignal.timeout(4_000) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Kilo agent list request failed with HTTP ${response.status}.`);
    }
    const agents = kiloAgentOptions(await readBoundedJson(response));
    if (!agents) throw new Error('Kilo agent list response was not a list.');
    return agents;
  }

  /** A refused `/provider` is not an empty catalogue: an empty array reaches the
   *  client as 409 "that model is no longer available", while a throw reaches
   *  the 503 MODEL_CATALOG_UNAVAILABLE the broker already built for this. The
   *  body is drained so the connection can be reused. */
  private async listLiveModels(): Promise<ModelOption[]> {
    const response = await this.fetcher(`${this.baseUrl}/provider`, { signal: AbortSignal.timeout(4_000) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Kilo model catalog request failed with HTTP ${response.status}.`);
    }
    this.cachedModels = modelOptions(await readBoundedJson(response, KILO_MAX_PROVIDER_CATALOG_BYTES));
    return this.cachedModels.map((model) => ({ ...model }));
  }
}
