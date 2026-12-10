/**
 * Reasonix adapter contract — probed 2026-08-27/30 against Reasonix v1.25.2 and
 * 2026-11-24 against 2.61.0 (point 18).
 *
 *  1. Model identity comes from store meta as provider/model; no host display
 *     label is invented.
 *  2. Discovery reads currentMode from `.acp.json` `toolApprovalMode`, any of
 *     the five postures 2.61.0 stores; ACP config reports tool_approval for
 *     the child that returned it.
 *  3. Create accepts a spawn-time model and retains that exact ACP child under
 *     a bounded in-memory lease; only the first prompt may materialize a row.
 *  4. R1 proved ACP id = ACP metadata id = transcript metadata id = file stem;
 *     both SessionInfo.id and nativeId use it.
 *  5. Sub-agent transcripts (`<session dir>/subagents/<ref>.jsonl` plus a
 *     `<ref>.meta.json` naming the parent, measured 2026-12-10 on 1.25.2 and
 *     2.61.0) are listed as Observe-only child rows (origin `subagent`,
 *     parentThreadId = the parent session id). Reasonix cannot load or prompt
 *     one, so Drive is unsupported on them.
 *  6. system -> context injection; user -> the only human bubble; assistant ->
 *     thinking/output/timing; unknown shapes -> named neutral event + trace.
 *  7. Drive mints a byte-fenced queued row before delivery. It stays in
 *     getHistory until the durable user row claims its correlation.
 *  8. ACP chunks and flat replay are different shapes. Durable file tail and
 *     replay share the display-index key function; anonymous ACP deltas never
 *     mint a false durable identity.
 *  9. One adapter-level session registry owns one identity-CAS Drive connection;
 *     discovery reads its posture and joined sockets reuse it.
 * 10. workDurationMs proves a finished assistant row. An idle replay ending in
 *     a user row is projected as an interrupted/cancelled turn, never running.
 * 11. `reasonix --resume [QUERY]` exists, but exact session targeting is not
 *     pinned; terminalSyncHint stays absent and true terminal sync unsupported.
 * 12. Unsupported: live terminal attach, rename/fork/export (no ACP method or
 *     CLI command), artifacts (the ACP sink sends text only), and inline images.
 *     ACP command snapshots are bounded and run as prompt commands after the
 *     child reports them (payload and a `/explore` run captured 2026-12-10).
 * 13. Files go through the broker's workspace inbox as Reasonix `@<path>`
 *     references appended to the prompt text; the durable `raw_content` keeps
 *     that text exactly (measured 2026-12-10 on both versions), so the echo
 *     check is unchanged. Neither version inlines a text file over ACP: the
 *     model reads it with its own tools. 2.61.0 attaches an `@`-named image to
 *     a vision model.
 * 19. Existing-session model switch is `session/set_config_option` on the
 *     loaded child (measured 2026-12-10 on both versions: the next request uses
 *     the new model and `.acp.json` stores it). Effort levels are listed only
 *     for the current model: Reasonix offers the effort option per model.
 * 20. Questions: the `ask` tool sends one `session/request_permission` per
 *     question, `toolCallId` `ask-…`, rawInput `{id, question, options:
 *     [{Label, Description}], multi}` and options `<id>:<n>` plus
 *     `<id>:cancel` (measured 2026-12-10 on both versions). Each becomes a
 *     single-choice question card; dismissing it ends the Reasonix turn.
 * 21. On 2.61.0 the child starts with `--permission-mode yolo`, the ceiling
 *     that makes Reasonix offer all five postures; a new session is then set
 *     to `ask` (or the requested mode) before anything runs, because a
 *     ceiling is also where a new session starts. 1.25.2 has no such flag.
 * 14. Cross-client Drive sharing is true because all sockets reuse this broker's
 *     single ACP stdin, pending FIFO, correlation map, and demotion broadcast.
 * 15. ACP plus seven Reasonix suites are wired into the root verification graph.
 * 16. Registration spans runtime, shipped/setup/doctor, client labels, manifests,
 *     support evidence, and public docs.
 * 17. R1 proved store/ACP identity, so create is exposed only for the pinned
 *     binary; first-prompt durable id/cwd/model mismatch fails closed.
 * 18. 2.61.0 (the final release, measured 2026-11-24) shares the 1.25.2 store
 *     and the points above, with these differences: it sends status updates
 *     only on the initialize opt-in; it ends a provider failure with a
 *     `turn_failed` JSON-RPC error instead of stopReason `error`; it sends
 *     `usage_update` (context window and cost); it writes `host_authored` user
 *     rows; it republishes the transcript by rename, rewriting an
 *     interrupted turn's user row to its raw prompt; and it writes a created
 *     session's transcript when the first turn starts but its `.acp.json` only
 *     after that turn. A continued 1.25.2 session keeps its id over ACP. 1.x
 *     releases after 1.25.2 stay Observe-only.
 */
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  NativeSessionUnresumableError,
  reportedProductVersion,
  resolveInvocation,
  probeResolvedInvocation,
  type AgentBackend,
  type AgentCapabilities,
  type AgentSetupDiagnosis,
  type AttachMode,
  type ModeOption,
  type ModelOption,
  type PromptInput,
  type ResolvedInvocation,
  type SessionConnection,
  type SessionInfo,
  type SetupDiagnosisContext,
} from '@cosyncing/adapter-api';
import {
  diagnoseReasonixSetup,
  reasonixVersionAllowsDrive,
  REASONIX_FINAL_UPSTREAM_VERSION,
  REASONIX_VERSION_RULE,
} from './diagnostics.ts';
import { ReasonixCorrelationRegistry } from './correlation.ts';
import { ReasonixDriveConnection, reasonixModeCategory } from './drive.ts';
import { ReasonixObserveConnection } from './observe.ts';
import {
  discoverReasonixStore,
  REASONIX_APPROVAL_MODES,
  REASONIX_BASE_APPROVAL_MODES,
  reasonixApprovalMode,
  reasonixModelSelection,
  reasonixStoreRoot,
  type ReasonixApprovalMode,
  type ReasonixStoredSession,
} from './store.ts';

export const REASONIX_CAPABILITIES: AgentCapabilities = Object.freeze({
  integrationKind: 'acp-stdio',
  // Observe stays first: a bare attach is read-only and never spawns Reasonix.
  attachModes: ['observe', 'resume'] as AttachMode[],
  supportsObserve: true,
  supportsResume: true,
  supportsLiveAttach: false,
  // One broker-owned ACP child is the writer; joining clients reuse that connection.
  supportsCrossClientDriveSharing: true,
  supportsNativeArtifact: false,
  // Workspace-inbox files as `@<path>` prompt references (contract point 13).
  supportsNativeFileInput: true,
  // `session/set_config_option` on the loaded child (contract point 19).
  supportsModelSwitch: true,
  // R2 captured one request per gated tool call with allow-once/always/reject options.
  permissionGranularity: 'per-tool',
});

const REASONIX_MODE_WORDING: Readonly<Record<ReasonixApprovalMode, { label: string; description: string }>> = Object.freeze({
  readOnly: { label: 'Read only', description: 'Refuse every call that is not a read' },
  dontAsk: { label: "Don't ask", description: 'Refuse permission-gated calls instead of asking' },
  ask: { label: 'Ask', description: 'Ask before permission-gated tool calls' },
  auto: { label: 'Auto', description: 'Follow configured permission rules without fallback prompts' },
  yolo: { label: 'Yolo', description: 'Approve tool calls except protected decisions' },
});

export interface ReasonixAdapterOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  requestTimeoutMs?: number;
  /** Bounded ownership lease for a created empty session before its first Resume attach. */
  pendingCreateTimeoutMs?: number;
  /** Clock for the binary version-probe cache; fixtures pass a controlled one. */
  now?: () => number;
}

interface PendingCreatedOwner {
  connection: ReasonixDriveConnection;
  claimed: boolean;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_PENDING_CREATE_TIMEOUT_MS = 60_000;
/**
 * How long a SUCCESSFUL version probe is trusted for one executable identity: an hour, the same rule
 * as the Cline adapter's version check. It can be that long because the key changes whenever the resolved file is rewritten or
 * replaced, which is what an install, update or downgrade does; the TTL only bounds what the key
 * cannot see (the npm launcher's platform binary changing while the launcher stays untouched).
 */
export const REASONIX_VERSION_SUCCESS_TTL_MS = 60 * 60_000;
const VERSION_FAILURE_TTL_MS = 30_000;

/**
 * The identity of the file `resolveInvocation` landed on: path, device, inode, size, mtime and ctime.
 * A reinstall writes a new file (new inode), an in-place write moves ctime, and no installer can set
 * ctime back, so a replaced binary is probed again on the next refresh whatever its file times say.
 */
function invocationCacheKey(invocation: ResolvedInvocation): string | undefined {
  try {
    const info = statSync(invocation.originalPath);
    return [
      invocation.originalPath,
      info.dev,
      info.ino,
      info.size,
      info.mtimeMs,
      info.ctimeMs,
    ].join('\0');
  } catch {
    return undefined;
  }
}

/**
 * `writerAvailable` is the same exact-version gate `attach(…, 'resume')`
 * enforces, threaded through so the control block cannot promise what the gate
 * will refuse.
 *
 * Hard-coding `supported: true` here meant an install with `~/.reasonix` intact
 * but the binary gone — or moved off 1.25.2 — advertised an enabled "Take over"
 * on every row that errored on press, while reasonix's own doctor failed the
 * same session. Grok, cline and kilo all thread their gate into the control
 * block; this was the one that did not.
 */
/** Why a sub-agent row is Observe-only; also the Resume refusal. */
export const REASONIX_SUBAGENT_DRIVE_REASON = 'A Reasonix sub-agent runs inside its parent session\'s turn and '
  + 'Reasonix cannot load or prompt it on its own; follow it here and drive the parent session.';

function control(driving: boolean, writerAvailable: boolean, subagent = false): SessionInfo['control'] {
  return {
    drive: driving
      ? { state: 'driving', supported: true, handoffAvailable: true }
      : subagent
        ? { state: 'observing', supported: false, reason: REASONIX_SUBAGENT_DRIVE_REASON }
        : {
            state: 'observing',
            supported: writerAvailable,
            ...(writerAvailable ? { takeoverAvailable: true } : {
              reason: `Reasonix Drive needs a supported Reasonix on this host. ${REASONIX_VERSION_RULE}`,
            }),
          },
    terminalSync: {
      supported: false,
      syncAvailable: false,
      active: false,
      reason: 'Reasonix exposes --resume [QUERY], but exact session targeting is not pinned; the broker-owned ACP child has no true terminal join channel.',
    },
  };
}

function sessionInfo(
  session: ReasonixStoredSession,
  driving = false,
  writerAvailable = true,
): SessionInfo {
  return {
    id: session.id,
    nativeId: session.id,
    tool: 'reasonix',
    title: session.title,
    ...(session.cwd ? { cwd: session.cwd } : {}),
    status: session.status,
    attachMode: driving ? 'resume' : 'observe',
    ...(session.model ? { model: session.model } : {}),
    ...(session.currentModel ? { currentModel: session.currentModel } : {}),
    ...(session.currentMode ? { currentMode: session.currentMode } : {}),
    ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
    ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
    ...(session.parentSessionId ? { origin: 'subagent' as const, parentThreadId: session.parentSessionId } : {}),
    control: control(driving, writerAvailable, session.parentSessionId !== undefined),
  };
}

export class ReasonixAdapter implements AgentBackend {
  readonly id = 'reasonix';
  readonly displayName = 'Reasonix';
  readonly capabilities = REASONIX_CAPABILITIES;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly root: string;
  private readonly requestTimeoutMs?: number;
  private readonly drivenSessions = new Map<string, ReasonixDriveConnection>();
  private readonly pendingDriveOpens = new Set<string>();
  private readonly pendingCreatedOwners = new Map<string, PendingCreatedOwner>();
  private readonly correlationRegistry = new ReasonixCorrelationRegistry();
  private readonly pendingCreateTimeoutMs: number;
  /** `version` is the supported version the binary reported; absent when it is not one. */
  private pinnedBinaryVersion?: { key: string; version?: string; expiresAt: number };
  private pinnedBinaryProbe?: { key: string | undefined; operation: Promise<string | undefined> };
  private readonly catalogWatchers = new Map<string, Set<() => void>>();
  private readonly now: () => number;

  constructor(options: ReasonixAdapterOptions = {}) {
    this.command = options.command ?? 'reasonix';
    this.env = options.env ?? process.env;
    this.root = reasonixStoreRoot(this.env, options.homeDir);
    if (options.requestTimeoutMs !== undefined) this.requestTimeoutMs = options.requestTimeoutMs;
    this.pendingCreateTimeoutMs = Number.isSafeInteger(options.pendingCreateTimeoutMs)
      && (options.pendingCreateTimeoutMs ?? 0) > 0
      ? options.pendingCreateTimeoutMs!
      : DEFAULT_PENDING_CREATE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** The store alone is enough: a removed binary leaves sessions the broker can still read, and the
   *  broker lists them Observe-only (see {@link isInstalled}). */
  async isAvailable(): Promise<boolean> {
    return this.isInstalled() || stat(this.root).then((value) => value.isDirectory(), () => false);
  }

  /** The resolve every Reasonix spawn starts from; never a launch. */
  isInstalled(): boolean {
    return resolveInvocation(this.command, { env: this.env }) !== undefined;
  }

  /**
   * The exact-version gate (1.25.2 or 2.61.0), cached per executable identity with ASYMMETRIC TTLs.
   *
   * The asynchronous one-second probe is shared by concurrent callers on the same identity. A success
   * lasts {@link REASONIX_VERSION_SUCCESS_TTL_MS}, a failure only thirty seconds; expiry starts when
   * the answer arrives, not before native startup. A different identity (a reinstall, an update, a
   * downgrade) is never served the old answer, so it is probed on the next refresh.
   *
   * It once cached for the life of the broker process and wrote a probe FAILURE — a 1s timeout, an
   * EAGAIN, an EMFILE — into that cache as a definite `false`, which locked a healthy binary out of
   * Create and Resume until a restart. It then used five minutes for a success, shorter than the
   * roster's own sweep cadence, so nearly every sweep spawned `reasonix --version` again.
   */
  private async hasPinnedBinaryVersion(): Promise<boolean> {
    return (await this.pinnedBinary()) !== undefined;
  }

  /** The supported version the installed binary reports, or `undefined`; one cached probe. */
  private async pinnedBinary(): Promise<string | undefined> {
    const invocation = resolveInvocation(this.command, { env: this.env });
    if (!invocation) {
      this.pinnedBinaryVersion = undefined;
      return undefined;
    }
    const key = invocationCacheKey(invocation);
    const cached = this.pinnedBinaryVersion;
    if (cached && key !== undefined && cached.key === key && cached.expiresAt > this.now()) {
      return cached.version;
    }
    if (this.pinnedBinaryProbe && this.pinnedBinaryProbe.key === key) return this.pinnedBinaryProbe.operation;
    const remember = (version: string | undefined): string | undefined => {
      // No identity, no cache: an answer that cannot be tied to a file is not reused.
      this.pinnedBinaryVersion = key === undefined ? undefined : {
        key,
        ...(version === undefined ? {} : { version }),
        expiresAt: this.now() + (version !== undefined ? REASONIX_VERSION_SUCCESS_TTL_MS : VERSION_FAILURE_TTL_MS),
      };
      return version;
    };
    const probe: { key: string | undefined; operation: Promise<string | undefined> } = {
      key,
      operation: (async () => {
        const answer = await probeResolvedInvocation(invocation, ['--version'], {
          env: this.env,
          timeout: 1_000,
          maxBuffer: 64 * 1024,
        });
        if (answer.error || answer.status !== 0) return remember(undefined);
        const version = reportedProductVersion(`${answer.stdout}\n${answer.stderr}`, ['reasonix']);
        return remember(reasonixVersionAllowsDrive(version) ? version : undefined);
      })().catch(() => remember(undefined)).finally(() => {
        if (this.pinnedBinaryProbe === probe) this.pinnedBinaryProbe = undefined;
      }),
    };
    this.pinnedBinaryProbe = probe;
    return probe.operation;
  }

  /**
   * Whether Drive children start with `--permission-mode yolo` (contract point 21). Only 2.61.0 has
   * the flag; 1.25.2 exits 2 on it (measured 2026-12-10: `flag provided but not defined`).
   */
  private async approvalCeiling(): Promise<boolean> {
    return (await this.pinnedBinary()) === REASONIX_FINAL_UPSTREAM_VERSION;
  }

  /**
   * The broker rereads a session's catalogs when one of its Drive connections confirms a model,
   * effort or mode change: the effort levels belong to the model now running.
   */
  watchSessionCatalog(sessionId: string, onChange: () => void): () => void {
    let watchers = this.catalogWatchers.get(sessionId);
    if (!watchers) {
      watchers = new Set();
      this.catalogWatchers.set(sessionId, watchers);
    }
    watchers.add(onChange);
    return () => {
      const current = this.catalogWatchers.get(sessionId);
      if (!current) return;
      current.delete(onChange);
      if (current.size === 0) this.catalogWatchers.delete(sessionId);
    };
  }

  private notifyCatalogChange(sessionId: string): void {
    for (const watcher of [...this.catalogWatchers.get(sessionId) ?? []]) {
      try {
        watcher();
      } catch {
        // A watcher's own failure is the broker's to report; the switch itself already happened.
      }
    }
  }

  diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> {
    return diagnoseReasonixSetup(context);
  }

  async discoverSessions(options?: { updatedAfter?: number }): Promise<SessionInfo[]> {
    // Probed ONCE per sweep rather than per row: it is cached, but the rows must
    // also agree with each other within a sweep.
    const writerAvailable = await this.hasPinnedBinaryVersion();
    return (await discoverReasonixStore({ root: this.root, updatedAfter: options?.updatedAfter }))
      .map((session) => sessionInfo(session, this.isDriving(session.id), writerAvailable));
  }

  canCreateSession(): Promise<boolean> {
    return this.hasPinnedBinaryVersion();
  }

  /**
   * The catalogue Reasonix already knows about, read from `doctor --json`.
   *
   * Without this the broker REFUSES a model it was handed. Captured against
   * v1.25.2 before this existed:
   *
   *     POST /api/sessions/reasonix {"model":{...}}  ->  503
   *                                 {"code":"MODEL_CATALOG_UNAVAILABLE"}
   *     POST /api/sessions/reasonix (no model)       ->  200
   *
   * So choosing a model for a new Reasonix session did not merely go
   * unadvertised, it FAILED. The model was plumbed the whole way already --
   * `createSession` builds `provider/model`, `createPending` forwards it, and
   * the child is spawned as `['acp', '--model', <model>, '--workspace-only']`.
   * The only missing piece was the catalogue the create route validates against.
   *
   * `doctor --json` is a machine surface the CLI documents alongside
   * `session list --json`. Filtered to name and models: the same provider
   * records carry `api_key_env` and `key_present`, which must never reach a
   * catalogue served over the wire.
   *
   * Deliberately NOT advertised: `reasoningEfforts`. The binary takes
   * `--effort LEVEL` but does not enumerate the levels here, and inventing them
   * is an unproven claim. This is the pre-session catalogue only; an attached
   * Drive session lists the child's own ACP model options, with the effort
   * levels Reasonix offers for the model it is running.
   *
   * No `contextWindow` either: `doctor --json` states a window per PROVIDER
   * (`context_window`, absent when unset), not per provider/model pair, and a
   * per-model override in the config is not reported here.
   */
  async listModels(): Promise<ModelOption[]> {
    // THROW rather than answer `[]`. The two are different facts and the broker
    // already distinguishes them: `modelCatalogForCreation` turns a throw into
    // `ModelCatalogUnavailableError` -> 503 MODEL_CATALOG_UNAVAILABLE, while an
    // empty array is authoritative and produces a 409 telling the user their
    // model "is no longer available" — a claim a failed `doctor --json` never
    // established. Every other caller already tolerates a throw
    // (`collectSessionOptions` softens it to `[]`, `client-message-policy`
    // reports MODEL_UNSUPPORTED), so the honest channel is reachable at last.
    if (!await this.hasPinnedBinaryVersion()) {
      throw new Error(`Reasonix model catalog needs a supported Reasonix. ${REASONIX_VERSION_RULE}`);
    }
    const invocation = resolveInvocation(this.command, { env: this.env });
    if (!invocation) throw new Error('Reasonix is not installed or is not visible to the broker.');
    const probe = await probeResolvedInvocation(invocation, ['doctor', '--json'], {
      env: this.env,
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (probe.error || probe.status !== 0) {
      throw new Error(`Reasonix doctor --json did not answer (status ${String(probe.status)}).`);
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(probe.stdout);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      throw new Error('Reasonix doctor --json returned output this adapter could not parse.');
    }
    if (!parsed) throw new Error('Reasonix doctor --json returned a non-object document.');
    const providers: unknown[] = Array.isArray(parsed.providers) ? parsed.providers : [];
    const models: ModelOption[] = [];
    const seen = new Set<string>();
    for (const entry of providers) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const provider = entry as Record<string, unknown>;
      const providerID = typeof provider.name === 'string' ? provider.name.trim() : '';
      if (!providerID || providerID.length > 128) continue;
      const names: unknown[] = Array.isArray(provider.models) ? provider.models : [];
      for (const name of names) {
        if (typeof name !== 'string') continue;
        const modelID = name.trim();
        if (!modelID || modelID.length > 256) continue;
        // `provider/model` is the identity `createSession` builds, and the same
        // model name is offered by more than one provider here (`glm-5.2` and
        // `deepseek-v4-*` each appear twice), so dedupe on the PAIR.
        const key = `${providerID}/${modelID}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push({ providerID, providerLabel: providerID, modelID, label: modelID });
      }
    }
    return models;
  }

  /** Labels and descriptions as Reasonix's own `tool_approval` option words them (2.61.0, 2026-12-10). */
  async listModes(): Promise<ModeOption[]> {
    const version = await this.pinnedBinary();
    if (version === undefined) return [];
    const offered: readonly ReasonixApprovalMode[] = version === REASONIX_FINAL_UPSTREAM_VERSION
      ? REASONIX_APPROVAL_MODES
      : REASONIX_BASE_APPROVAL_MODES;
    return offered.map((value) => ({
      value,
      ...REASONIX_MODE_WORDING[value],
      category: reasonixModeCategory(value),
    }));
  }

  async createSession(options: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
    permissionMode?: string;
  } = {}): Promise<SessionInfo> {
    if (!await this.hasPinnedBinaryVersion()) {
      throw new NativeSessionUnresumableError(
        `Reasonix Create needs a supported Reasonix. ${REASONIX_VERSION_RULE}`,
      );
    }
    const cwd = options.directory ?? process.cwd();
    if (!isAbsolute(cwd) || !await stat(cwd).then((value) => value.isDirectory(), () => false)) {
      throw new NativeSessionUnresumableError('Reasonix create requires an existing absolute workspace directory.');
    }
    const model = options.model
      ? `${options.model.providerID}/${options.model.modelID}`
      : undefined;
    const approvalCeiling = await this.approvalCeiling();
    const permissionMode = options.permissionMode === undefined
      ? undefined
      : reasonixApprovalMode(options.permissionMode);
    if (options.permissionMode !== undefined
      && (!permissionMode || (!approvalCeiling && !REASONIX_BASE_APPROVAL_MODES.includes(permissionMode)))) {
      throw new NativeSessionUnresumableError(
        `Reasonix permission mode ${options.permissionMode} is not offered by the installed Reasonix.`,
      );
    }
    let createdSessionId = '';
    let connection: ReasonixDriveConnection | undefined;
    let provisionalSession: ReasonixStoredSession | undefined;
    try {
      connection = await ReasonixDriveConnection.createPending(cwd, (sessionId, createdModel, createdMode) => {
        createdSessionId = sessionId;
        const effectiveModel = createdModel ?? model;
        const sessionsRoot = join(this.root, 'sessions');
        const session: ReasonixStoredSession = {
          id: sessionId,
          title: options.title?.trim() || '',
          cwd,
          ...(effectiveModel ? { model: effectiveModel, currentModel: reasonixModelSelection(effectiveModel) } : {}),
          ...(createdMode ? { currentMode: createdMode } : {}),
          status: 'idle',
          driveEligible: false,
          layout: 'global',
          storeRoot: this.root,
          transcriptPath: join(sessionsRoot, `${sessionId}.jsonl`),
          metaPath: join(sessionsRoot, `${sessionId}.jsonl.meta`),
          acpMetadataPath: join(sessionsRoot, `${sessionId}.acp.json`),
          eventIndexPath: join(sessionsRoot, `${sessionId}.event-index.json`),
          eventLogPath: join(sessionsRoot, `${sessionId}.events.jsonl`),
          displayIndexPath: join(sessionsRoot, `${sessionId}.display-index.json`),
        };
        provisionalSession = session;
        return { session, info: sessionInfo(session, true) };
      }, {
        command: this.command,
        env: this.env,
        model,
        ...(permissionMode ? { permissionMode } : {}),
        ...(approvalCeiling ? { approvalCeiling: true } : {}),
        onCatalogChange: () => this.notifyCatalogChange(createdSessionId),
        requestTimeoutMs: this.requestTimeoutMs,
        correlationRegistry: this.correlationRegistry,
        pendingCreate: {
          cwd,
          ...(model ? { model } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          discover: async () => (await discoverReasonixStore({ root: this.root }))
            .find((candidate) => candidate.id === createdSessionId),
          onMaterialized: (materialized) => this.releasePendingCreatedOwner(createdSessionId, materialized),
        },
        onClose: (closing) => {
          if (this.drivenSessions.get(createdSessionId) === closing) this.drivenSessions.delete(createdSessionId);
          this.releasePendingCreatedOwner(createdSessionId, closing);
        },
      });
      if (!connection.driving) {
        throw new Error(`Reasonix pending create ${createdSessionId} lost its ACP child before ownership registration.`);
      }
      // `requireCompleteEnumeration`, because this is the CAS that admits an
      // exclusive owner: "no durable session carries this id" is what GRANTS
      // ownership, and `discoverReasonixStore` otherwise answers `[]` for an
      // EACCES or a scan-budget overrun exactly as it does for an empty store.
      // Failing to look must not read as having looked and found nothing.
      if ((await discoverReasonixStore({ root: this.root, requireCompleteEnumeration: true }))
        .some((candidate) => candidate.id === createdSessionId)) {
        throw new Error(`Reasonix session/new reused existing durable id ${createdSessionId}; refusing competing ownership.`);
      }
      if (this.drivenSessions.has(createdSessionId) || this.pendingCreatedOwners.has(createdSessionId)) {
        throw new Error(`Reasonix session/new returned duplicate active id ${createdSessionId}; refusing competing ownership.`);
      }
      this.drivenSessions.set(createdSessionId, connection);
      const timer = setTimeout(() => {
        const pending = this.pendingCreatedOwners.get(createdSessionId);
        if (!pending || pending.connection !== connection || pending.claimed) return;
        this.pendingCreatedOwners.delete(createdSessionId);
        if (this.drivenSessions.get(createdSessionId) === connection) this.drivenSessions.delete(createdSessionId);
        void connection?.close();
      }, this.pendingCreateTimeoutMs);
      timer.unref?.();
      this.pendingCreatedOwners.set(createdSessionId, { connection, claimed: false, timer });
      if (!provisionalSession) throw new Error('Reasonix pending create did not establish its native identity.');
      return sessionInfo(provisionalSession, false, await this.hasPinnedBinaryVersion());
    } catch (error) {
      await connection?.close().catch(() => undefined);
      throw error;
    }
  }

  async attach(sessionId: string, mode: AttachMode = 'observe'): Promise<SessionConnection> {
    const pendingCreated = this.pendingCreatedOwners.get(sessionId);
    if (pendingCreated) {
      if (mode !== 'resume') {
        throw new NativeSessionUnresumableError('Reasonix empty created sessions require Resume for their first prompt.');
      }
      if (pendingCreated.claimed || !pendingCreated.connection.driving) {
        throw new NativeSessionUnresumableError(
          'Reasonix already has a Drive owner for this pending created session; join the existing broker connection.',
        );
      }
      pendingCreated.claimed = true;
      clearTimeout(pendingCreated.timer);
      return pendingCreated.connection;
    }
    const session = (await discoverReasonixStore({ root: this.root }))
      .find((candidate) => candidate.id === sessionId);
    if (!session) throw new NativeSessionUnresumableError('Reasonix session is missing or its store schema is unsupported.');
    if (mode === 'observe') return new ReasonixObserveConnection({
      session,
      info: sessionInfo(session, false, await this.hasPinnedBinaryVersion()),
      correlationRegistry: this.correlationRegistry,
    });
    if (mode !== 'resume') throw new Error(`Reasonix does not support ${mode} attach.`);
    if (session.parentSessionId !== undefined) {
      throw new NativeSessionUnresumableError(`${REASONIX_SUBAGENT_DRIVE_REASON} Observe remains available.`);
    }
    if (!session.driveEligible) {
      throw new NativeSessionUnresumableError(
        'Reasonix does not explicitly report this session as idle; Resume refuses a writer until native metadata proves a quiescent state.',
      );
    }
    if (!session.cwd || !isAbsolute(session.cwd)
      || !await stat(session.cwd).then((value) => value.isDirectory(), () => false)) {
      throw new NativeSessionUnresumableError(
        'Reasonix resume requires a valid absolute workspace from native ACP metadata; Observe remains available.',
      );
    }
    if (!await this.hasPinnedBinaryVersion()) {
      throw new NativeSessionUnresumableError(
        `Reasonix Resume needs a supported Reasonix; Observe remains available. ${REASONIX_VERSION_RULE}`,
      );
    }
    if (this.drivenSessions.get(sessionId)?.driving || this.pendingDriveOpens.has(sessionId)) {
      throw new NativeSessionUnresumableError(
        'Reasonix already has a Drive owner for this session; join the existing broker connection instead of opening another writer.',
      );
    }
    this.pendingDriveOpens.add(sessionId);
    try {
      const approvalCeiling = await this.approvalCeiling();
      const connection = await ReasonixDriveConnection.open(session, sessionInfo(session, true), {
        command: this.command,
        env: this.env,
        model: session.model,
        ...(approvalCeiling ? { approvalCeiling: true } : {}),
        onCatalogChange: () => this.notifyCatalogChange(sessionId),
        requestTimeoutMs: this.requestTimeoutMs,
        correlationRegistry: this.correlationRegistry,
        onClose: (closing) => {
          if (this.drivenSessions.get(sessionId) === closing) this.drivenSessions.delete(sessionId);
        },
      });
      this.drivenSessions.set(sessionId, connection);
      return connection;
    } catch (error) {
      throw new NativeSessionUnresumableError(
        `Reasonix refused session/load: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.pendingDriveOpens.delete(sessionId);
    }
  }

  /** Session-level Drive posture for discovery rows and identity-CAS tests. */
  isDriving(sessionId: string): boolean {
    return this.drivenSessions.get(sessionId)?.driving === true;
  }

  /** The exact registered owner; the broker still owns socket-level joins. */
  driveConnection(sessionId: string): ReasonixDriveConnection | undefined {
    return this.drivenSessions.get(sessionId);
  }

  private releasePendingCreatedOwner(sessionId: string, connection: ReasonixDriveConnection): void {
    const pending = this.pendingCreatedOwners.get(sessionId);
    if (!pending || pending.connection !== connection) return;
    clearTimeout(pending.timer);
    this.pendingCreatedOwners.delete(sessionId);
  }
}
