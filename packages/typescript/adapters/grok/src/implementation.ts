/**
 * Grok Build adapter contract — bounded Observe plus a shipped writer measured
 * against authenticated Grok Build 1.0.13 ACP and store evidence.
 *
 *  1. Model ids come from summary.current_model_id; labels and effort choices
 *     come only from the ACP initialize _meta.modelState catalog.
 *  2. Discovery has no permission mode. A driven row publishes the launch mode
 *     the broker passed to its own child.
 *  3. Create accepts model/effort at child spawn and re-discovers the durable row.
 *  4. The UUIDv7 directory id equals summary.info.id and the ACP session id.
 *  5. Subagent parent mapping remains unsupported until a local capture exists.
 *  6. The nine measured update kinds map totally; unknown additive values become
 *     named neutral context with a trace, never a human bubble.
 *  7. Drive mints queued rows. Event-id-bearing live echoes correlate directly;
 *     id-less frames wait for their durable JSONL line and byte-fenced claim.
 *  8. Live and replay share one ACP-shaped mapper. Only frames with eventId map
 *     live; durable line identity supplies the fallback key for id-less frames.
 *  9. One session registry owns one identity-CAS Drive connection; nonmatching
 *     foreign durable user events demote and terminate it.
 * 10. turn_completed is durable; a replay ending after a user update is cancelled.
 * 11. Terminal handoff uses `grok --cwd <cwd> --resume <uuid>`; no true-sync wire exists.
 * 12. Rename and fork use Grok's own `_x.ai/session/rename` and `_x.ai/session/fork`. Unsupported:
 *     leader-socket live attach, clone, per-inference unified usage, Markdown transcript
 *     export, and artifacts.
 * 13. Images go inline and other files as `resource_link`s to the broker's workspace inbox; Grok
 *     stores one durable chunk per block after the prompt's text.
 * 14. Joined clients reuse one ACP stdin, pending FIFO, permission map, and demotion.
 * 15. Focused suites plus registration/cross-client gates are root-wired.
 * 16. Registration spans runtime, setup/service PATH, client labels, manifests,
 *     support evidence, and public docs.
 * 17. Create and Drive require Grok Build >= GROK_MINIMUM_SUPPORTED_VERSION
 *     plus reusable cached-token ACP auth; newer builds are admitted without
 *     enumeration. Resume is limited to ids with durable app-created provenance.
 */
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  AcpClient,
  AcpRpcError,
  type AcpClientHooks,
  type AcpClientOptions,
  type AcpCloseEscalation,
} from '@cosyncing/acp-client';
import {
  AgentOwnedSessionError,
  DISCOVERY_ROW_BATCH,
  NativeSessionRenameUnsupportedError,
  NativeSessionUnresumableError,
  SessionNotFoundError,
  TerminalSummaryRegistry,
  mapInBatches,
  resolveInvocation,
  type AgentBackend,
  type AgentCapabilities,
  type AgentSetupDiagnosis,
  type AttachMode,
  type HistorySourceIdentity,
  type ModelOption,
  type ModeOption,
  type PromptInput,
  type SessionConnection,
  type SessionInfo,
  type SetupDiagnosisContext,
} from '@cosyncing/adapter-api';
import { diagnoseGrokSetup } from './diagnostics.ts';
import { authenticateGrokClient } from './auth.ts';
import {
  GROK_PERMISSION_MODES,
  GrokDriveConnection,
  grokLoadedReasoningEffort,
  parseGrokModelCatalog,
  rememberGrokCustomModelId,
} from './drive.ts';
import {
  GrokObserveConnection,
  GrokReplayCorrelationRegistry,
  type GrokReplayCorrelation,
  type GrokReplayCorrelations,
  type GrokTerminalSummary,
} from './observe.ts';
import {
  GROK_MINIMUM_SUPPORTED_VERSION,
  discoverGrokStore,
  findGrokStoredSession,
  grokHistorySourceIdentity,
  grokStoreRoot,
  type GrokStoredSession,
} from './store.ts';
import { GrokVersionGate, grokChildEnv } from './version.ts';

export const GROK_CAPABILITIES: AgentCapabilities = Object.freeze({
  integrationKind: 'acp-stdio',
  attachModes: ['observe', 'resume'] as AttachMode[],
  supportsObserve: true,
  supportsResume: true,
  supportsLiveAttach: false,
  supportsCrossClientDriveSharing: true,
  supportsNativeArtifact: false,
  supportsNativeFileInput: true,
  supportsModelSwitch: true,
  permissionGranularity: 'per-tool',
});

/**
 * How long one auth-readiness answer is reused, by outcome.
 *
 * Every answer costs a full `grok agent stdio` start. `/api/agents` asks on
 * every roster refresh, and `cosy status` and `cosy doctor` read it from
 * there, so the old 30-second window started a new child whenever the last
 * answer was more than 30 seconds old: about 80 children an hour on a measured
 * host.
 *
 * A ready answer proves that Grok advertises a reusable `cached_token` login
 * and accepts it. That changes only when the user signs in or out, or the token
 * can no longer be refreshed, and a stale "ready" fails closed: Create starts
 * its own child, authenticates again and refuses with an error. The version
 * gate in front of this cache is not cached. Ten minutes caps an idle broker
 * at six probe children an hour.
 *
 * A not-ready answer is what a user fixes by running `grok login`, and it may
 * be transient (a timeout, a failed refresh). Create should come back within a
 * minute of either, so this window stays short. It still halves the old
 * ceiling for a host where Grok is installed but never signed in.
 */
export const GROK_AUTH_READY_TTL_MS = 10 * 60_000;
export const GROK_AUTH_UNREADY_TTL_MS = 60_000;

/**
 * Hooks for the children that read no session updates: the auth-readiness and
 * model-catalogue probes, and Create's child.
 *
 * Those children need only `initialize`, `authenticate` and, for Create,
 * `session/new` and `session/load`, but Grok pushes vendor notices such as
 * `_x.ai/mcp/servers_updated` to every client it starts for, and 1.0.92 adds a
 * dozen `_x.ai/session/setup` progress notices to every `session/new`. With no
 * `xai` hook, acp-client traces each one as an unhandled extension. A
 * notification in Grok's wire namespace `_x.ai/` is accepted and dropped here.
 * Everything else is still traced by the dispatcher: the `x.ai/` spelling,
 * other vendors' namespaces, unknown core methods, and any vendor request,
 * which these children cannot answer.
 */
const GROK_SETUP_CHILD_HOOKS: AcpClientHooks = {
  extensions: {
    xai: (event) => (event.kind === 'notification' && event.method.startsWith('_x.ai/') ? null : undefined),
  },
};

/**
 * How a probe child is asked to exit.
 *
 * Grok's stdio agent treats stdin EOF as its cleanup path (its 1.0.41 binary:
 * "agent will not die with its parent; stdin EOF remains the only cleanup"),
 * but that shutdown usually outlasts acp-client's 2-second default grace: on a
 * measured host 93% of probe children were then killed with SIGKILL. Grok's
 * bundled documentation lists exit status 143, "Terminated by SIGTERM", so a
 * probe still alive after the stdin grace gets SIGTERM and five more seconds.
 * SIGKILL is left for a child that ignores both. The probe's answer does not
 * wait for any of this (see {@link retireProbeClient}).
 */
const GROK_PROBE_CLOSE: AcpCloseEscalation = { stdinGraceMs: 2_000, terminateGraceMs: 5_000 };

/**
 * Close a probe child without making the caller wait for it.
 *
 * The probe's answer is known before its child is reaped, and the caller is a
 * roster refresh, a status call or the model picker. The close is bounded by
 * {@link GROK_PROBE_CLOSE}, and Grok binds its stdio agent to parent death
 * where it can, so a broker that exits mid-close does not leave it behind.
 */
function retireProbeClient(client: AcpClient): void {
  void client.close().catch(() => undefined);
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

export interface GrokAdapterOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  requestTimeoutMs?: number;
  authMethodId?: string;
  resolveStoredDriveState?: (info: {
    tool: string;
    id: string;
    nativeId?: string;
  }) => {
    currentModel?: SessionInfo['currentModel'];
    currentMode?: string;
    historyBoundary?: HistorySourceIdentity;
    terminalSummaries?: readonly GrokTerminalSummary[];
  } | undefined;
  revokeStoredDriveEligibility?: (info: { tool: string; id: string; nativeId?: string }) => void;
  recordStoredDriveBoundary?: (info: {
    tool: string;
    id: string;
    nativeId?: string;
    historyBoundary: HistorySourceIdentity;
    terminalSummary?: GrokTerminalSummary;
  }) => void;
  /** Keep the name given at Create as the broker's display name, for a build that refuses to store
   *  it natively. */
  recordCreateTitleAlias?: (info: { tool: string; id: string }, title: string) => void;
  /** Record a native fork as a session this broker created, so it stays drivable after a restart. */
  recordAppForkedSession?: (info: SessionInfo) => void;
  /** @deprecated The floor-gated writer is shipped; retained for fixture compatibility. */
  testOnlyEnableUnverifiedDrive?: boolean;
  /** Clock for the auth-readiness cache. Default `Date.now`. */
  now?: () => number;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function control(driving: boolean, eligible: boolean, candidateEnabled: boolean): SessionInfo['control'] {
  return {
    drive: driving
      ? { state: 'driving', supported: true, handoffAvailable: true }
      : eligible
        ? { state: 'observing', supported: true }
        : { state: 'observing', supported: false, reason: candidateEnabled
          ? 'Grok Drive is restricted to sessions created by this broker installation.'
          : `Grok Drive requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer and durable app-created ownership.` },
    terminalSync: {
      supported: false,
      syncAvailable: false,
      active: false,
      reason: candidateEnabled
        ? 'Grok exposes terminal resume but no measured channel that joins a running TUI to the broker-owned ACP child.'
        : `Grok terminal resume is available for observation, but Drive requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`,
    },
  };
}

function sessionInfo(
  session: GrokStoredSession,
  driving = false,
  eligible = false,
  attachMode?: AttachMode,
  candidateEnabled = false,
): SessionInfo {
  const isSubagent = session.origin === 'subagent';
  const effectiveDriving = !isSubagent && driving;
  const effectiveEligible = !isSubagent && eligible;
  return {
    id: session.id,
    nativeId: session.id,
    tool: 'grok',
    title: session.title,
    titlePending: session.titlePending,
    cwd: session.cwd,
    status: session.status,
    attachMode: isSubagent ? 'observe' : attachMode ?? (effectiveDriving || effectiveEligible ? 'resume' : 'observe'),
    ...(isSubagent ? { origin: 'subagent' as const, parentThreadId: session.parentThreadId } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.currentModel ? { currentModel: session.currentModel } : {}),
    ...(session.currentAgent ? { currentAgent: session.currentAgent } : {}),
    ...(effectiveDriving ? { currentMode: 'default' } : {}),
    ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
    ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
    ...(!isSubagent ? { terminalSyncHint: {
      label: 'Resume in Grok',
      command: `grok --cwd ${shellQuote(session.cwd)} --resume ${shellQuote(session.id)}`,
      note: 'This hands control to a separate terminal process; it does not join the broker-owned ACP child.',
    } } : {}),
    control: isSubagent ? {
      drive: {
        state: 'observing',
        supported: false,
        reason: 'Grok subagent sessions are Observe-only; native child resume ownership is unmeasured.',
      },
      terminalSync: {
        supported: false,
        syncAvailable: false,
        active: false,
        reason: 'Grok subagent terminal handoff is unmeasured.',
      },
    } : control(effectiveDriving, effectiveEligible, candidateEnabled),
  };
}

export class GrokAdapter implements AgentBackend {
  readonly id = 'grok';
  readonly displayName = 'Grok Build';
  readonly capabilities: AgentCapabilities;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly root: string;
  private readonly requestTimeoutMs?: number;
  private readonly authMethodId?: string;
  private readonly resolveStoredDriveState?: GrokAdapterOptions['resolveStoredDriveState'];
  private readonly revokeStoredDriveEligibility?: GrokAdapterOptions['revokeStoredDriveEligibility'];
  private readonly recordStoredDriveBoundary?: GrokAdapterOptions['recordStoredDriveBoundary'];
  private readonly recordCreateTitleAlias?: GrokAdapterOptions['recordCreateTitleAlias'];
  private readonly recordAppForkedSession?: GrokAdapterOptions['recordAppForkedSession'];
  private readonly driveEligible = new Set<string>();
  private readonly driveModes = new Map<string, string>();
  private readonly driveModels = new Map<string, SessionInfo['currentModel']>();
  private readonly driveTitles = new Map<string, string>();
  /** The id summary.json stores for a custom model whose `[model.<key>]` key differs from it, by key. */
  private readonly customModelIds = new Map<string, string>();
  private readonly drivenSessions = new Map<string, GrokDriveConnection>();
  private readonly pendingDriveOpens = new Set<string>();
  private readonly replayCorrelations = new Map<string, GrokReplayCorrelations>();
  private readonly terminalSummaries = new Map<string, TerminalSummaryRegistry<GrokTerminalSummary>>();
  private cachedModels?: ModelOption[];
  private authReadiness?: { checkedAt: number; ready: boolean };
  private readonly now: () => number;
  private readonly versionGate: GrokVersionGate;

  constructor(options: GrokAdapterOptions = {}) {
    this.capabilities = GROK_CAPABILITIES;
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.command = options.command ?? (this.env.COSYNCING_GROK_BIN?.trim() || 'grok');
    this.root = grokStoreRoot(this.env, options.homeDir);
    this.versionGate = new GrokVersionGate(this.command, this.env, this.now);
    if (options.requestTimeoutMs !== undefined) this.requestTimeoutMs = options.requestTimeoutMs;
    if (options.authMethodId) this.authMethodId = options.authMethodId;
    if (options.resolveStoredDriveState) this.resolveStoredDriveState = options.resolveStoredDriveState;
    if (options.revokeStoredDriveEligibility) this.revokeStoredDriveEligibility = options.revokeStoredDriveEligibility;
    if (options.recordStoredDriveBoundary) this.recordStoredDriveBoundary = options.recordStoredDriveBoundary;
    if (options.recordCreateTitleAlias) this.recordCreateTitleAlias = options.recordCreateTitleAlias;
    if (options.recordAppForkedSession) this.recordAppForkedSession = options.recordAppForkedSession;
  }

  /** The store alone is enough: a removed binary leaves sessions the broker can still read, and the
   *  broker lists them Observe-only (see {@link isInstalled}). */
  async isAvailable(): Promise<boolean> {
    return this.isInstalled() || stat(this.root).then((value) => value.isDirectory(), () => false);
  }

  /** The resolve every Grok spawn starts from; never a launch. */
  isInstalled(): boolean {
    return resolveInvocation(this.command, { env: this.env }) !== undefined;
  }

  diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> {
    return diagnoseGrokSetup(context);
  }

  async discoverSessions(options?: { updatedAfter?: number; signal?: AbortSignal }): Promise<SessionInfo[]> {
    // The roster's cached read: it only decides how a row describes Drive, and
    // every write path below asks the binary afresh before it acts.
    const candidateEnabled = await this.versionGate.forRoster();
    // Batched, not fanned out over every row at once: each element below opens
    // the session's `updates.jsonl` for its boundary, so an unbounded map is one
    // simultaneous fd per discovered session inside a process already running
    // several discovery legs. `discoverGrokStore` batches its own `summary.json`
    // reads 16 at a time for the same reason.
    return mapInBatches(
      await discoverGrokStore({ root: this.root, updatedAfter: options?.updatedAfter, signal: options?.signal }),
      DISCOVERY_ROW_BATCH,
      async (session) => {
        const isSubagent = session.origin === 'subagent';
        const activeDrive = !isSubagent && this.isDriving(session.id);
        const stored = isSubagent ? undefined : this.resolveStoredDriveState?.({
          tool: this.id,
          id: session.id,
          nativeId: session.id,
        });
        const currentBoundary = await grokHistorySourceIdentity(session);
        const storedBoundaryValid = stored?.historyBoundary !== undefined
          && sameHistoryBoundary(stored.historyBoundary, currentBoundary);
        if (stored?.historyBoundary && currentBoundary !== undefined
          && !storedBoundaryValid && !activeDrive) {
          this.invalidateDriveEligibility(session.id);
        }
        const eligible = candidateEnabled && !isSubagent
          && (activeDrive || this.driveEligible.has(session.id) || storedBoundaryValid);
        const info = sessionInfo(
          session,
          !isSubagent && this.isDriving(session.id),
          eligible,
          undefined,
          candidateEnabled,
        );
        const mode = isSubagent ? undefined : this.driveModes.get(session.id) ?? stored?.currentMode;
        const model = isSubagent ? undefined
          : this.driveModels.get(session.id)
            ?? preserveModelLabel(session.currentModel, stored?.currentModel);
        const title = isSubagent ? undefined : this.driveTitles.get(session.id);
        if (mode) info.currentMode = mode;
        if (model) info.currentModel = { ...model };
        if (title) info.title = title;
        return info;
      },
    );
  }

  private authReadinessFlight?: Promise<boolean>;

  /**
   * Create asks the binary now, before the broker reads {@link canCreateSession}. What it learns
   * replaces the cached answer, so a build that changed since the last roster read is refused here
   * exactly as before.
   */
  async prepareCreateSession(): Promise<void> {
    await this.versionGate.fresh();
  }

  /** Create availability, also read for every agent list: it reads the version from the roster's
   *  cache, and a Create asks the binary first in {@link prepareCreateSession}. */
  async canCreateSession(): Promise<boolean> {
    if (!await this.versionGate.forRoster()) return false;
    const cached = this.authReadiness;
    if (cached) {
      const age = this.now() - cached.checkedAt;
      // A clock stepped backwards (negative age) counts as expired, not as fresh.
      if (age >= 0 && age < (cached.ready ? GROK_AUTH_READY_TTL_MS : GROK_AUTH_UNREADY_TTL_MS)) {
        return cached.ready;
      }
    }
    if (this.authReadinessFlight) return this.authReadinessFlight;
    const operation = this.probeAuthReadiness().finally(() => { this.authReadinessFlight = undefined; });
    this.authReadinessFlight = operation;
    return operation;
  }

  /** One `grok agent stdio` probe child: updater off, vendor notices dropped, polite close. */
  private probeClientOptions(): AcpClientOptions {
    return {
      command: this.command,
      args: ['agent', '--no-leader', 'stdio'],
      cwd: process.cwd(),
      env: grokChildEnv(this.env),
      requestTimeoutMs: this.requestTimeoutMs,
      hooks: GROK_SETUP_CHILD_HOOKS,
      closeEscalation: GROK_PROBE_CLOSE,
    };
  }

  private async probeAuthReadiness(): Promise<boolean> {
    let ready = false;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.connect(this.probeClientOptions());
      await authenticateGrokClient(client, this.authMethodId);
      ready = true;
    } catch {
      ready = false;
    } finally {
      if (client) retireProbeClient(client);
    }
    this.authReadiness = { checkedAt: this.now(), ready };
    return ready;
  }

  /**
   * THROWS when the catalogue is unavailable, rather than answering `[]`.
   *
   * An empty array is authoritative to the broker: create answers 409 "selected
   * model 'x/y' is no longer available", asserting something a failed ACP
   * handshake never established. A throw reaches the channel the broker already
   * built for this — `ModelCatalogUnavailableError` -> 503
   * MODEL_CATALOG_UNAVAILABLE. Grok's own drive path (`drive.ts:643-665`)
   * already rethrows rather than serving `[]`; this is the same rule one level
   * up.
   *
   * The empty catalogue is also no longer CACHED. `[]` is truthy, so a single
   * handshake that produced no `modelState` was remembered for the life of the
   * process and every later create was refused against it.
   */
  async listModels(): Promise<ModelOption[]> {
    if (!await this.hasPinnedBinaryVersion()) {
      throw new Error(`Grok model catalog requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`);
    }
    if (this.cachedModels?.length) return this.cachedModels.map((model) => ({ ...model }));
    const client = await AcpClient.connect(this.probeClientOptions());
    try {
      await authenticateGrokClient(client, this.authMethodId);
      const meta = client.initializeResult?._meta;
      const models = meta && typeof meta === 'object' && !Array.isArray(meta)
        ? parseGrokModelCatalog((meta as Record<string, unknown>).modelState)
        : [];
      if (models.length === 0) {
        throw new Error('Grok ACP initialize reported no model catalog.');
      }
      this.cachedModels = models;
      return models.map((model) => ({ ...model }));
    } finally {
      retireProbeClient(client);
    }
  }

  async listModes(): Promise<ModeOption[]> {
    if (!await this.hasPinnedBinaryVersion()) return [];
    return GROK_PERMISSION_MODES.map((mode) => ({ ...mode }));
  }

  async createSession(options: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
    permissionMode?: string;
  } = {}): Promise<SessionInfo> {
    if (!await this.hasPinnedBinaryVersion()) {
      throw new NativeSessionUnresumableError(`Grok create requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`);
    }
    const requestedMode = options.permissionMode ?? 'default';
    if (!GROK_PERMISSION_MODES.some((mode) => mode.value === requestedMode)) {
      throw new NativeSessionUnresumableError(`Grok permission mode ${requestedMode} has no physical native-behaviour capture.`);
    }
    const cwd = options.directory ?? process.cwd();
    if (!isAbsolute(cwd) || !await stat(cwd).then((value) => value.isDirectory(), () => false)) {
      throw new NativeSessionUnresumableError('Grok create requires an existing absolute workspace directory.');
    }
    const model = options.model
      ? options.model.providerID === 'xai' ? options.model.modelID : `${options.model.providerID}/${options.model.modelID}`
      : undefined;
    const client = await AcpClient.connect({
      command: this.command,
      args: [
        '--permission-mode', requestedMode,
        'agent', '--no-leader',
        ...(model ? ['--model', model] : []),
        ...(options.model?.reasoningEffort ? ['--reasoning-effort', options.model.reasoningEffort] : []),
        'stdio',
      ],
      cwd,
      env: grokChildEnv(this.env),
      requestTimeoutMs: this.requestTimeoutMs,
      hooks: GROK_SETUP_CHILD_HOOKS,
    });
    let createdId: string | undefined;
    let createdIsNew = false;
    try {
      await authenticateGrokClient(client, this.authMethodId);
      const existingIds = new Set((await discoverGrokStore({ root: this.root })).map((session) => session.id));
      const created = await client.sessionNew({ cwd, mcpServers: [] });
      if (typeof created.sessionId !== 'string' || !created.sessionId) throw new Error('Grok session/new returned no session id.');
      createdId = created.sessionId;
      if (existingIds.has(createdId)) {
        throw new Error(`Grok session/new reused existing durable session ${createdId}; refusing writer ownership.`);
      }
      createdIsNew = true;
      const session = await findGrokStoredSession(this.root, createdId);
      if (!session) throw new Error(`Grok created ${createdId}, but no matching durable store row appeared.`);
      const loaded = await client.sessionLoad({ sessionId: createdId, cwd, mcpServers: [] });
      const loadedModels = isRecord(loaded.models) ? loaded.models : undefined;
      const loadedModes = isRecord(loaded.modes) ? loaded.modes : undefined;
      const effectiveModel = boundedSelection(loadedModels, ['currentModelId', 'currentModel']);
      const effectiveEffort = grokLoadedReasoningEffort(loadedModels);
      const effectiveMode = boundedSelection(loadedModes, ['currentModeId', 'currentMode']);
      if (model !== undefined && effectiveModel !== model) {
        throw new Error(`Grok session/new did not confirm requested model ${model}; session/load reported ${String(effectiveModel)}.`);
      }
      if (options.model?.reasoningEffort !== undefined
        && effectiveEffort !== options.model.reasoningEffort) {
        throw new Error(
          `Grok session/new did not confirm requested reasoning effort ${options.model.reasoningEffort}; session/load reported ${String(effectiveEffort)}.`,
        );
      }
      if (effectiveMode !== undefined && effectiveMode !== requestedMode) {
        throw new Error(`Grok session/new did not confirm requested permission mode ${requestedMode}; session/load reported ${String(effectiveMode)}.`);
      }
      if (options.title?.trim()) {
        // Pin the name natively, as Grok's own `/rename` does: summary.json keeps it as a manual
        // title, which Grok's auto-titler then leaves alone (a 2026-12-10 capture). Before, the
        // name lived only in this broker's memory and was lost to a restart before the first
        // prompt. A build that refuses the request keeps the broker's display name instead, which
        // is what Create recorded before this adapter could rename natively.
        const title = options.title.trim();
        const pinned = await client.request('_x.ai/session/rename', { sessionId: createdId, title })
          .then(() => true, () => false);
        if (!pinned) this.recordCreateTitleAlias?.({ tool: this.id, id: createdId }, title);
      }
      this.driveEligible.add(createdId);
      this.driveModes.set(createdId, requestedMode);
      const catalog = parseGrokModelCatalog((client.initializeResult?._meta as Record<string, unknown> | undefined)?.modelState);
      const catalogModel = options.model
        ? catalog.find((candidate) => candidate.providerID === options.model!.providerID
          && candidate.modelID === options.model!.modelID)
        : undefined;
      const selectedModel = options.model
        ? { ...options.model, ...(catalogModel?.label ? { label: catalogModel.label } : {}) }
        : undefined;
      // A custom model listed under a key that differs from its `model` id: session/load confirmed
      // the key and summary.json stores the id. The session is new, so that id is the key's.
      const listedTokens = new Set([...catalog, ...parseGrokModelCatalog(loadedModels)]
        .map((candidate) => candidate.providerID === 'xai' ? candidate.modelID : `${candidate.providerID}/${candidate.modelID}`));
      if (model !== undefined && session.model !== undefined && session.model !== model && !listedTokens.has(session.model)) {
        rememberGrokCustomModelId(this.customModelIds, model, session.model);
      }
      if (selectedModel) this.driveModels.set(createdId, selectedModel);
      if (options.title?.trim()) this.driveTitles.set(createdId, options.title.trim());
      const historyBoundary = await grokHistorySourceIdentity(session);
      if (historyBoundary) {
        this.recordStoredDriveBoundary?.({
          tool: this.id,
          id: createdId,
          nativeId: createdId,
          historyBoundary,
        });
      }
      const info = sessionInfo(session, false, true, undefined, true);
      info.currentMode = requestedMode;
      if (selectedModel) info.currentModel = { ...selectedModel };
      if (options.title?.trim()) info.title = options.title.trim();
      return info;
    } finally {
      if (createdId && createdIsNew && client.alive) {
        await client.sessionClose({ sessionId: createdId }, 250).catch(() => undefined);
      }
      await client.close();
    }
  }

  async attach(sessionId: string, mode: AttachMode = 'observe'): Promise<SessionConnection> {
    const session = (await discoverGrokStore({ root: this.root })).find((candidate) => candidate.id === sessionId);
    if (!session) throw new NativeSessionUnresumableError('Grok session is missing or its store identity is unsupported.');
    const isSubagent = session.origin === 'subagent';
    const activeDrive = !isSubagent && this.isDriving(session.id);
    const stored = isSubagent ? undefined : this.resolveStoredDriveState?.({
      tool: this.id,
      id: session.id,
      nativeId: session.id,
    });
    const currentBoundary = await grokHistorySourceIdentity(session);
    const storedBoundaryValid = stored?.historyBoundary !== undefined
      && sameHistoryBoundary(stored.historyBoundary, currentBoundary);
    if (stored?.historyBoundary && currentBoundary !== undefined
      && !storedBoundaryValid && !activeDrive) {
      this.invalidateDriveEligibility(session.id);
    }
    // One read per attach. An Observe attach describes Drive the way the roster
    // row does, so it shares the roster's read; a Resume asks the binary now.
    const pinned = mode === 'observe'
      ? await this.versionGate.forRoster()
      : await this.hasPinnedBinaryVersion();
    const eligible = pinned && !isSubagent
      && (activeDrive || this.driveEligible.has(sessionId) || storedBoundaryValid);
    const sharedTerminalSummaries = !isSubagent && (activeDrive || storedBoundaryValid)
      ? this.sessionTerminalSummaries(
          sessionId,
          storedBoundaryValid ? stored?.historyBoundary : undefined,
          storedBoundaryValid ? stored?.terminalSummaries : undefined,
        )
      : undefined;
    if (mode === 'observe') {
      const info = sessionInfo(session, false, eligible, 'observe', pinned);
      const selectedModel = isSubagent ? undefined
        : this.driveModels.get(sessionId)
          ?? preserveModelLabel(session.currentModel, stored?.currentModel);
      if (selectedModel) info.currentModel = selectedModel;
      return new GrokObserveConnection({
        session,
        info,
        replayCorrelations: this.sessionReplayCorrelations(sessionId),
        ...(sharedTerminalSummaries ? {
          terminalSummaryRegistry: sharedTerminalSummaries,
          ...(storedBoundaryValid && stored?.historyBoundary
            ? { expectedTerminalSummaryBoundary: stored.historyBoundary }
            : {}),
          onTerminalSummaryBoundaryInvalid: () => {
            if (!activeDrive) this.invalidateDriveEligibility(sessionId);
          },
        } : {}),
      });
    }
    if (isSubagent) {
      throw new NativeSessionUnresumableError('Grok subagent sessions are Observe-only; native child resume ownership is unmeasured.');
    }
    if (mode !== 'resume') throw new Error(`Grok does not support ${mode} attach.`);
    if (!eligible) throw new NativeSessionUnresumableError('Grok Drive is limited to sessions created by this broker installation; Observe remains available.');
    if (!pinned) throw new NativeSessionUnresumableError(`Grok Resume requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`);
    if (this.drivenSessions.get(sessionId)?.driving || this.pendingDriveOpens.has(sessionId)) {
      throw new NativeSessionUnresumableError('Grok already has a Drive owner; join the existing broker connection instead of opening another child.');
    }
    this.pendingDriveOpens.add(sessionId);
    try {
      const info = sessionInfo(session, true, true, 'resume', true);
      const selectedModel = this.driveModels.get(sessionId)
        ?? preserveModelLabel(session.currentModel, stored?.currentModel);
      const selectedMode = this.driveModes.get(sessionId) ?? stored?.currentMode ?? 'default';
      const title = this.driveTitles.get(sessionId);
      info.currentMode = selectedMode;
      if (selectedModel) info.currentModel = { ...selectedModel };
      if (title) info.title = title;
      const connection = await GrokDriveConnection.open(session, info, {
        command: this.command,
        // Every lazy child start asks the binary through the gate, so what it finds is what the
        // roster shows next.
        verifyVersion: () => this.versionGate.fresh(),
        // Deliberately the live reference, NOT `grokChildEnv(this.env)`. The
        // connection holds this object and re-reads it on every lazy child
        // start, so wrapping here would hand it a snapshot taken at open time
        // and silently drop any later change to the environment. The updater
        // suppression is applied where the child is actually spawned, in
        // `GrokDriveConnection.ensureClient`.
        env: this.env,
        model: selectedModel?.providerID === 'xai' ? selectedModel.modelID
          : selectedModel ? `${selectedModel.providerID}/${selectedModel.modelID}` : session.model,
        reasoningEffort: selectedModel?.reasoningEffort,
        permissionMode: selectedMode,
        requestTimeoutMs: this.requestTimeoutMs,
        authMethodId: this.authMethodId,
        replayCorrelations: this.sessionReplayCorrelations(sessionId),
        terminalSummaryRegistry: this.sessionTerminalSummaries(
          sessionId,
          storedBoundaryValid ? stored?.historyBoundary : undefined,
          storedBoundaryValid ? stored?.terminalSummaries : undefined,
        ),
        notifyTerminalSummaryChanges: false,
        ...(storedBoundaryValid && stored?.historyBoundary
          ? { expectedHistoryBoundary: stored.historyBoundary }
          : {}),
        onConfiguration: (configured) => {
          if (configured.currentModel) this.driveModels.set(sessionId, { ...configured.currentModel });
          if (configured.currentMode) this.driveModes.set(sessionId, configured.currentMode);
        },
        keepTitle: title !== undefined,
        customModelIds: this.customModelIds,
        onHistoryBoundary: (historyBoundary, terminalSummary) => {
          this.recordStoredDriveBoundary?.({
            tool: this.id,
            id: sessionId,
            nativeId: sessionId,
            historyBoundary,
            ...(terminalSummary ? { terminalSummary } : {}),
          });
        },
        onDemote: (demoting) => {
          if (this.drivenSessions.get(sessionId) === demoting) {
            this.driveEligible.delete(sessionId);
            this.driveModes.delete(sessionId);
            this.driveModels.delete(sessionId);
            this.driveTitles.delete(sessionId);
            this.revokeStoredDriveEligibility?.({ tool: this.id, id: sessionId, nativeId: sessionId });
          }
        },
        onClose: (closing) => {
          if (this.drivenSessions.get(sessionId) === closing) this.drivenSessions.delete(sessionId);
        },
      });
      this.drivenSessions.set(sessionId, connection);
      return connection;
    } catch (error) {
      throw new NativeSessionUnresumableError(`Grok refused session/load: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.pendingDriveOpens.delete(sessionId);
    }
  }

  /** Native rename asks the binary the roster's way: it is read for every agent list. */
  canRenameNative(): Promise<boolean> {
    return this.versionGate.forRoster();
  }

  /**
   * Rename through Grok's own `_x.ai/session/rename`, which stores the title in summary.json as a
   * manual one (`generated_title`, `title_is_manual: true`) and leaves updates.jsonl alone, so a
   * Drive writer's ownership of the log is untouched (1.0.106, a 2026-12-10 capture). A driven
   * session is renamed through its running child, which holds the title in memory; any other
   * through a child of its own, which Grok renames without loading the session.
   *
   * Limited, like Drive, to sessions this broker installation created; any other row keeps the
   * app's display name instead. `null` clears the app's name and writes nothing native, so a title
   * Grok stores stays: its `/rename --auto`, which hands the title back to the auto-titler, has no
   * ACP route.
   */
  async renameSession(sessionId: string, title: string | null): Promise<SessionInfo | void> {
    if (title === null) {
      this.driveTitles.delete(sessionId);
      return;
    }
    const normalized = title.trim();
    if (!normalized || normalized.length > 4_096 || /[\0\r\n]/u.test(normalized)) {
      throw new Error('Grok rename requires a single-line title between 1 and 4096 characters.');
    }
    const session = await findGrokStoredSession(this.root, sessionId);
    if (!session) throw new SessionNotFoundError(`Grok session ${sessionId} is not in the local store.`);
    if (session.origin === 'subagent') {
      throw new NativeSessionRenameUnsupportedError('Grok subagent sessions keep the title their parent run gave them.');
    }
    const stored = this.resolveStoredDriveState?.({ tool: this.id, id: sessionId, nativeId: sessionId });
    if (!this.isDriving(sessionId) && !this.driveEligible.has(sessionId) && stored?.historyBoundary === undefined) {
      throw new NativeSessionRenameUnsupportedError('Grok native rename is limited to sessions created by this broker installation.');
    }
    if (!await this.hasPinnedBinaryVersion()) {
      throw new NativeSessionRenameUnsupportedError(`Grok native rename requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`);
    }
    const drive = this.drivenSessions.get(sessionId);
    try {
      if (!(drive?.driving && await drive.renameNative(normalized))) {
        await this.withOwnChild((client) =>
          client.request('_x.ai/session/rename', { sessionId, title: normalized }));
        if (drive?.driving) drive.acceptManualTitle(normalized);
      }
    } catch (error) {
      if (error instanceof AcpRpcError && error.code === -32601) {
        throw new NativeSessionRenameUnsupportedError('This Grok Build has no session rename request.');
      }
      throw error;
    }
    this.driveTitles.set(sessionId, normalized);
    const renamed = await findGrokStoredSession(this.root, sessionId, (row) => row.title === normalized);
    if (renamed?.title !== normalized) throw new Error('Grok answered the rename but did not store the new title.');
    const info = sessionInfo(renamed, this.isDriving(sessionId), true, undefined, true);
    const mode = this.driveModes.get(sessionId) ?? stored?.currentMode;
    const model = this.driveModels.get(sessionId) ?? preserveModelLabel(renamed.currentModel, stored?.currentModel);
    if (mode) info.currentMode = mode;
    if (model) info.currentModel = { ...model };
    return info;
  }

  /** Fork asks the binary the roster's way, like rename. */
  canForkSession(): Promise<boolean> {
    return this.versionGate.forRoster();
  }

  /**
   * Fork through Grok's own `_x.ai/session/fork` (`{sourceSessionId, sourceCwd, newCwd}`). Grok
   * copies the whole session into a new id in the same folder and answers with it; the copy's
   * summary.json has `session_kind: "fork"` and the source as `parent_session_id` (1.0.106, a
   * 2026-12-10 capture). Grok forks from the end only (its docs: "`--at <turn>` is not
   * supported"), so a fork from a chosen message is refused rather than taken from the end.
   * The copy is this broker's own session, so it can be driven like one it created.
   */
  async forkSession(sessionId: string, opts: { messageId?: string | null } = {}): Promise<SessionInfo> {
    if (opts.messageId) {
      throw new NativeSessionUnresumableError('Grok forks a whole session; it cannot fork from a chosen message.');
    }
    if (!await this.hasPinnedBinaryVersion()) {
      throw new NativeSessionUnresumableError(`Grok fork requires Grok Build ${GROK_MINIMUM_SUPPORTED_VERSION} or newer.`);
    }
    const source = await findGrokStoredSession(this.root, sessionId);
    if (!source) throw new SessionNotFoundError(`Grok session ${sessionId} is not in the local store.`);
    if (source.origin === 'subagent') {
      throw new AgentOwnedSessionError('Grok subagent sessions belong to their parent run and are not forked.', 'fork');
    }
    const answer = await this.withOwnChild((client) => client.request('_x.ai/session/fork', {
      sourceSessionId: source.id,
      sourceCwd: source.cwd,
      newCwd: source.cwd,
    }));
    const forkedId = isRecord(answer) && typeof answer.newSessionId === 'string' ? answer.newSessionId : undefined;
    if (!forkedId || forkedId === source.id || !isRecord(answer) || answer.parentSessionId !== source.id) {
      throw new Error('Grok session/fork did not answer with a new session forked from this one.');
    }
    const forked = await findGrokStoredSession(this.root, forkedId);
    if (!forked || forked.origin === 'subagent') {
      throw new Error(`Grok forked ${forkedId}, but no matching durable store row appeared.`);
    }
    this.driveEligible.add(forkedId);
    const info = sessionInfo(forked, false, true, undefined, true);
    this.recordAppForkedSession?.(info);
    const historyBoundary = await grokHistorySourceIdentity(forked);
    if (historyBoundary) {
      this.recordStoredDriveBoundary?.({ tool: this.id, id: forkedId, nativeId: forkedId, historyBoundary });
    }
    return info;
  }

  /** One request through a short-lived `grok agent stdio` child of this adapter's own, started like
   *  a probe: Grok finds the session by id in its store, so the child's own folder is irrelevant. */
  private async withOwnChild<T>(work: (client: AcpClient) => Promise<T>): Promise<T> {
    const client = await AcpClient.connect(this.probeClientOptions());
    try {
      await authenticateGrokClient(client, this.authMethodId);
      return await work(client);
    } finally {
      retireProbeClient(client);
    }
  }

  releaseDriveEligibility(sessionId: string): void {
    this.invalidateDriveEligibility(sessionId);
  }
  isDriving(sessionId: string): boolean { return this.drivenSessions.get(sessionId)?.driving === true; }
  driveConnection(sessionId: string): GrokDriveConnection | undefined { return this.drivenSessions.get(sessionId); }

  /** Asked of the binary now, for a decision that writes or starts a child. */
  private hasPinnedBinaryVersion(): Promise<boolean> {
    return this.versionGate.fresh();
  }

  private invalidateDriveEligibility(sessionId: string): void {
    this.driveEligible.delete(sessionId);
    this.driveModes.delete(sessionId);
    this.driveModels.delete(sessionId);
    this.driveTitles.delete(sessionId);
    this.replayCorrelations.delete(sessionId);
    const summaries = this.terminalSummaries.get(sessionId);
    this.terminalSummaries.delete(sessionId);
    summaries?.clear();
    this.revokeStoredDriveEligibility?.({ tool: this.id, id: sessionId, nativeId: sessionId });
  }

  private sessionReplayCorrelations(sessionId: string): GrokReplayCorrelations {
    const existing = this.replayCorrelations.get(sessionId);
    if (existing) return existing;
    const created = new GrokReplayCorrelationRegistry();
    this.replayCorrelations.set(sessionId, created);
    return created;
  }

  private sessionTerminalSummaries(
    sessionId: string,
    boundary?: HistorySourceIdentity,
    initial?: readonly GrokTerminalSummary[],
  ): TerminalSummaryRegistry<GrokTerminalSummary> {
    const existing = this.terminalSummaries.get(sessionId);
    if (existing) return existing;
    const created = new TerminalSummaryRegistry<GrokTerminalSummary>();
    if (boundary) created.hydrate(boundary, initial ?? []);
    this.terminalSummaries.set(sessionId, created);
    return created;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameHistoryBoundary(
  expected: HistorySourceIdentity,
  current: HistorySourceIdentity | undefined,
): boolean {
  return current !== undefined
    && expected.sourceId === current.sourceId
    && expected.revision === current.revision
    && expected.appendPosition === current.appendPosition
    && expected.rewriteToken === current.rewriteToken;
}

function boundedSelection(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 512) return value;
  }
  return undefined;
}
