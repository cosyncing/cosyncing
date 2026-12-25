import { WindowsTaskSchedulerPowerShellBackend } from './windows-task-scheduler-powershell.ts';
import { createHash } from 'node:crypto';
import { desktopBridgeIsOwned, desktopBridgePaths, removeDesktopBridge } from '../updates/desktop-update-bridge.ts';
import { DESKTOP_HELPER_RESOURCE_ID } from '../updates/desktop-updater-support.ts';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep, win32 } from 'node:path';
import {
  CLAUDE_HOOK_LEGACY_MARKER,
  CLAUDE_MOD_MIN_VERSION,
  inspectLegacyClaudeHooks,
} from '@cosyncing/adapter-claude';
import {
  queryCodexLoadedThreadIdsStrict,
  readCodexDaemonVersion,
  stopCodexDaemon,
  codexAppServerLiveSocketFingerprint,
  codexAppServerSocketFingerprint,
} from '@cosyncing/adapter-codex';
import {
  inspectPiBridgeAsset,
  PI_DIALECT,
  PI_BRIDGE_EMBEDDED_SHA256,
  PI_BRIDGE_EMBEDDED_SOURCE,
  PI_BRIDGE_LEGACY_MARKER,
  resolvePiDialectPaths,
} from '@cosyncing/adapter-pi';
import {
  OMP_BRIDGE_EMBEDDED_SHA256,
  OMP_BRIDGE_EMBEDDED_SOURCE,
} from '@cosyncing/adapter-omp/bridge-asset';
import { inspectOmpBridgeAsset } from '@cosyncing/adapter-omp';
import { shippedAdapters } from './shipped-adapters.ts';
import { claudeModSupportFromDiagnosis } from './doctor.ts';
import { agentStateFromChecks } from './setup.ts';
import { OMP_DIALECT } from '@cosyncing/adapter-omp';
import {
  bunSpawnResolvedInvocation,
  resolveInvocation,
  type AgentSetupDiagnosis,
  type SetupDiagnosisContext,
} from '@cosyncing/adapter-api';
import { artifactCacheRoot, resolveArtifactCacheRoot } from '../artifacts/artifact-store.ts';
import type { BuildInfo } from '../runtime/build-info.ts';
import { brokerConfigPath, inspectBrokerConfig, type BrokerConfig } from '../runtime/configuration.ts';
import {
  brokerTokenPath,
  ensureInstallationCredentials,
  inspectBrokerToken,
  inspectOmpIntegration,
  inspectPiIntegration,
  ompIntegrationPath,
  piIntegrationPath,
  readBrokerToken,
  readOmpIntegration,
  readPiIntegration,
} from '../security/credentials.ts';
import { createSetupDiagnosisContext } from './diagnosis-context.ts';
import {
  classifyManagedHost,
  defaultManagedHostEffects,
  listManagedHostOwnerships,
  locateRecordedManagedHost,
  managedHostStore,
  stopRecordedManagedHost,
} from '../runtime/managed-host.ts';
import {
  applyDurableStateMigrationsWithLockHeld,
  durableStateLayout,
  planDurableStateMigrations,
  DURABLE_SCHEMA_REGISTRY,
  durableSchemaPath,
  durableStateProblemSummary,
  inspectDurableSchemas,
  repairDurableStatePermissions,
  purgeDataInventory,
} from '../security/durable-state.ts';
import {
  inspectInstallState,
  installStatePath,
  installedBinaryPath,
  serviceExecutablePath,
  writeInstallState,
  type CommittedInstallState,
  type InstalledResourceRecord,
} from './install-state.ts';
import {
  acquireInstallationLock,
  type InstallationLockHandle,
  type InstallationMutation,
} from './installation-lock.ts';
import { INTERNAL_AGENT_ROSTER_PATH, PRODUCT_IDENTITY } from '@cosyncing/protocol';
import { inspectRuntimeAssets, isInstallerWebPin, serviceFlutterWebRoot } from '../runtime/runtime-assets.ts';
import {
  inspectAgentSkill,
  inspectAgentSkills,
  AGENT_SKILL_SHA256,
  AGENT_SKILL_SOURCE,
  type AgentSkillInspection,
} from './agent-skill.ts';
import {
  OPENCODE_SHIM_BLOCK_BEGIN,
  OPENCODE_SHIM_RESOURCE_ID,
  exciseRcBlock,
  inspectRcFile,
  opencodeShimActualSha256,
  opencodeShimHost,
  opencodeShimPort,
  opencodeShimRcCandidates,
  opencodeShimShellPath,
} from '@cosyncing/adapter-opencode';
import { KNOWN_INSTALL_RESOURCE_IDS } from './install-state.ts';
import {
  BUN_RUNTIMES_RESOURCE_ID,
  OWNED_BUN_RUNTIME_DIRECTORY,
  inspectOwnedBunRuntimes,
  ownedBunRuntimeEntryOf,
  ownedBunRuntimeRoot,
  removeOwnedBunRuntimes,
  validBunRuntimesReceipt,
} from './bun-runtime-receipt.ts';
import { BUN_RUNTIME_OVERRIDE_VARIABLE } from '../runtime/application-identity.ts';
import {
  TOKDASH_PACKAGE,
  reverseTokdashProvisioning,
  type TokdashCommandRunner,
} from './tokdash-provision.ts';
import { sanitizeManagedRuntimeOutput } from '../runtime/managed-runtime-state.ts';
import { awaitBrokerReadiness, type BrokerReadinessSample } from './broker-readiness.ts';
import {
  awaitServiceState,
  createServiceCommandRunner,
  contextWithOwnedServiceAgentEnvironment,
  createDurableServiceProvider,
  serviceAgentConfigurationOverrides,
  serviceAgentDataPathOverrides,
  serviceDefinitionResourceId,
  SERVICE_RESOURCE_IDS,
  SERVICE_TRANSITION_TIMEOUT_MS,
  serviceAgentExecutableDirectories,
  serviceAgentExecutableOverrides,
  serviceProxyEnvironment,
  type DurableServiceProvider,
  type DurableServiceStatus,
  type DurableServiceVersionBuild,
  type DurableServiceVersionRecord,
  type DurableServiceVersions,
  type ServiceCommandRunner,
  type DurableServiceProviderOptions,
} from './service-manager.ts';
import {
  assertNoSymlinkComponents,
  atomicWriteOwnerOnly,
  inspectOwnerOnlyFile,
} from '../security/secure-files.ts';
import {
  inspectOmpBridgeReceiptTarget,
  inspectOmpBridgeOwnership,
  inspectOmpBridgeTargetMigration,
  inspectPiBridgeOwnership,
  ompBridgeReceiptTargetPrecondition,
  piBridgeOwnershipPrecondition,
} from './pi-bridge-ownership.ts';
import {
  claudeConfigDirIsRelative,
  claudeModCommandBinary,
  claudeModFailureRecord,
  claudeModManualRemoveCommands,
  claudeModMarketplaceDir,
  claudeModPlanPrecondition,
  claudeModRemovable,
  claudeModRemoveCommands,
  claudeUserSettingsPath,
  defaultClaudeModCommandRunner,
  decideClaudeModOwnership,
  removeClaudeModMarketplace,
  runClaudeModCommands,
  writeClaudeModOutcome,
  CLAUDE_MOD_RESOURCE_ID,
  type ClaudeModCommandRunner,
  type ClaudeModOutcomeRecord,
} from './claude-mod-ownership.ts';
import { inspectSetupEnvironment } from './setup.ts';
import {
  executeSetupTransaction,
  readSetupTransactionJournal,
  SetupTransactionError,
  type SetupCommitAction,
} from './setup-transaction.ts';
import { createClaudeModSetupAction, rollbackSetupFiles, snapshotSetupFiles } from './setup-actions.ts';
import {
  inspectWindowsActiveInstall,
  windowsActiveInstallManifest,
  windowsServiceActiveManifestPath,
  windowsServiceInstallPaths,
  parseWindowsServiceEnvironment,
  windowsServiceVersionKey,
  writeWindowsActiveInstall,
} from './windows-service-install.ts';
import {
  removeWindowsServiceVersionRoot,
  windowsServiceVersionResources,
} from './windows-task-scheduler-provider.ts';
import {
  isDurableServiceChoice,
  readCodexDaemonOwnership,
  clearTokdashCompletion,
  clearTokdashOwnership,
  readSetupState,
  writeSetupState,
  readTokdashOwnership,
  setCodexDaemonOwnership,
  setTokdashOwnership,
  setupStateHome,
  setupStatePath,
  type CodexDaemonSocketFingerprint,
} from './setup-state.ts';
import {
  LEGACY_TAILSCALE_RESOURCE_ID,
  hasLegacyConnectivityIntent,
  relinquishLegacyConnectivityReceipts,
  withoutLegacyConnectivityIntent,
} from './legacy-connectivity-migration.ts';
import { cliMessages, cliPaint } from '../cli/cli-i18n.ts';
import type { SetupLanguage } from './setup-i18n.ts';

export interface LifecycleBaseOptions {
  home?: string;
  cacheRoot?: string;
  buildInfo: Readonly<BuildInfo>;
  /** The running cosyncing APPLICATION artifact — the JS bundle, the native executable, or a source entry. */
  executablePath: string;
  /** The external runtime that executes it, for distributions that have one. Absent for a native build. */
  runtimePath?: string;
  context?: SetupDiagnosisContext;
  durableServiceProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  /** @deprecated Use durableServiceProviderFactory. */
  systemdProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  runner?: ServiceCommandRunner;
  piAgentDir?: string;
  ompAgentDir?: string;
  claudeSettingsPath?: string;
  /**
   * Claude's own CLI, for the one thing uninstall has to ask it to do: take its plugin back.
   *
   * The default runs the resolved `claude` binary; a test injects the recorded `--json` shapes. The seam is
   * here rather than inside a helper because uninstall's behaviour on a refusal is a decision, not a
   * detail — see the `claude-mod.remove` branch.
   */
  runClaudeMod?: ClaudeModCommandRunner;
  now?: () => Date;
  /** Injected read-only Codex daemon probe (uninstall live-session enumeration); default talks to the daemon. */
  codexDaemonProbe?: () => Promise<CodexDaemonStatus>;
  /** Injected Codex daemon stopper (uninstall execution); default runs `codex app-server daemon stop`. */
  codexDaemonStop?: (timeoutMs: number) => Promise<void>;
  /**
   * Injected process/table effects for external agent hosts, so a suite can
   * describe a machine with a running host without one existing.
   */
  managedHostEffects?: ReturnType<typeof defaultManagedHostEffects>;
  /**
   * Injected omp setup diagnosis, so a suite can describe a machine with a
   * supported omp without installing one. Default runs the adapter's own.
   */
  ompSetupDiagnosis?: (context: SetupDiagnosisContext) => Promise<AgentSetupDiagnosis>;
}

/** Best-effort, read-only view of the managed Codex app-server daemon used by uninstall planning. */
export interface CodexDaemonStatus {
  /** False when the codex CLI is not on PATH — the daemon can be neither inspected nor stopped. */
  binaryAvailable: boolean;
  /** True when a live daemon answered the read-only version probe, or the probe itself errored (state then
   *  unknown; planning treats the daemon as potentially running so an owned instance is never abandoned). */
  running: boolean;
  /** Best-effort count of daemon-loaded threads; undefined when unknown or unreachable (never a fake 0). */
  loadedThreadCount?: number;
  /** Live control-socket fingerprint; matched against the ownership record to prove instance identity. */
  socketFingerprint?: CodexDaemonSocketFingerprint;
}

export interface LifecycleStatusReport {
  schemaVersion: 2;
  product: typeof PRODUCT_IDENTITY.productName;
  version: string;
  ok: boolean;
  installation: { committed: boolean; detailCode: string };
  service: {
    mode: 'foreground' | 'systemd' | 'launchd' | 'task-scheduler' | 'unconfigured';
    supported: boolean;
    active: DurableServiceStatus['active'];
    enabled: DurableServiceStatus['enabled'];
    definition: string;
    environment: string;
  };
  listener: {
    host: '127.0.0.1';
    port: number;
    url: string;
    scope: 'loopback';
    ready: boolean;
  };
  connectivity: { managedExternally: true };
  agents: Array<{
    id: string;
    displayName?: string;
    registered: true;
    /** Static adapter surface; false means Observe-only by design. */
    supportsCreateSession: boolean | null;
    /** null means an older/unavailable broker did not report the live creation probe. */
    canCreateSession: boolean | null;
    /** Persisted/effective sync configuration where the adapter exposes it (currently Codex). */
    syncEnabled?: boolean;
  }>;
  /**
   * `null` means nothing answered; unreadable means a broker response could not be decoded; busy means the
   * request was held for its whole time budget without an answer.
   */
  agentsRead: 'ok' | 'unreadable' | 'busy' | null;
  /**
   * Counts, or why there are none. `'unreadable'` means the broker answered and the answer could not be
   * used; `'busy'` means the broker held the request past its time budget (a cold roster sweep does
   * this); `null` means nothing answered. A reader that treats any of them as "broker unavailable"
   * reports the wrong cause — the roster outgrowing a read ceiling, or taking longer than the read
   * allows, is not an unreachable broker.
   */
  sessions: { total: number; active: number } | 'unreadable' | 'busy' | null;
  updates: { pending: number } | 'unreadable' | 'busy' | null;
  detailCodes: string[];
}

export interface LifecycleCommandResult {
  schemaVersion: 1;
  status: 'complete' | 'blocked' | 'failed' | 'rolled-back' | 'cleanup-required' | 'cancelled';
  exitCode: 0 | 1 | 2 | 3 | 4;
  detailCode: string;
  summary: string;
  actions?: string[];
  remaining?: string[];
  preservedExternalConnectivity?: string[];
  /** What the run could not finish, in English sentences that name the commands. */
  leftBehind?: string[];
  /**
   * The Claude mod's part of `leftBehind`, structured, so a renderer in another language can say it
   * without translating a sentence: the reason code and the literal commands that finish the job.
   */
  claudeModLeftovers?: { detailCode: string; commands: string[] };
}

export interface RepairPlan {
  schemaVersion: 1;
  actions: Array<{ id: string; summary: string; legacy: boolean; precondition?: string }>;
  blockers: Array<{ detailCode: string; summary: string }>;
  warnings: Array<{ detailCode: string; summary: string }>;
}

export interface RepairOptions extends LifecycleBaseOptions {
  confirmed: boolean;
  allowLegacyIntegrations: boolean;
  expectedPlan?: RepairPlan;
  acquireLock?: (options: { command: 'repair'; home: string }) => InstallationLockHandle;
  /** Bounds the post-reconcile identity probe, mirroring setup's `serviceHealthAttempts` dependency. */
  serviceHealthAttempts?: number;
}

export interface UninstallPlan {
  schemaVersion: 1;
  actions: Array<{ id: string; target: string; legacy: boolean; precondition?: string }>;
  warnings: Array<{ detailCode: string; summary: string }>;
  /**
   * Informational disconnection notices shown before confirmation (e.g. live synced sessions that will drop
   * but remain resumable). Unlike `warnings`, advisories never make uninstall a cleanup-required outcome.
   * Only the volatile live-session count inside `codex-daemon-sessions-disconnect` is excluded from the
   * plan-stability equality check; every other summary is compared verbatim.
   */
  advisories: Array<{ detailCode: string; summary: string }>;
  purgeInventory: Array<{ id: string; path: string }>;
}

export interface UninstallOptions extends LifecycleBaseOptions {
  confirmed: boolean;
  allowLegacyIntegrations: boolean;
  purgeData: boolean;
  purgeConfirmed: boolean;
  expectedPlan?: UninstallPlan;
  acquireLock?: (options: { command: 'uninstall'; home: string }) => InstallationLockHandle;
  /** Injected so fixtures exercise Tokdash reversal without pipx or a real install on the host. */
  tokdashRunner?: TokdashCommandRunner;
}

interface LifecycleEnvironment {
  home: string;
  cacheRoot: string;
  context: SetupDiagnosisContext;
  /**
   * `context` with the receipt-owned agent overrides applied — the same view of
   * the environment the installed service runs with, and the only one an agent
   * probe may use. The bare `context` is the invoking shell.
   */
  agentContext: SetupDiagnosisContext;
  config?: BrokerConfig;
  setupState: ReturnType<typeof readSetupState>;
  install: ReturnType<typeof inspectInstallState>;
  provider?: DurableServiceProvider;
  piAgentDir: string;
  ompAgentDir: string;
  claudeSettingsPath: string;
  /** The marketplace directory the mod's receipt names, resolved the same way setup resolved it. */
  claudeModMarketplaceDir: string;
  /** Broker version whose stamped file set defines `owned-current`. */
  claudeModVersion: string;
  runClaudeMod: ClaudeModCommandRunner;
  /** The environment Claude's CLI runs in, which also decides the configuration a by-hand command names. */
  claudeModEnv: Readonly<Record<string, string | undefined>>;
  agentSkills: AgentSkillInspection[];
}

interface FileSnapshot {
  path: string;
  existed: boolean;
  bytes?: Uint8Array;
  mode?: number;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function resource(state: CommittedInstallState | undefined, id: string): InstalledResourceRecord | undefined {
  return state?.resources.find((candidate) => candidate.id === id);
}

function resourceOwnedAt(record: InstalledResourceRecord | undefined, target: string): boolean {
  return !!record && resolve(record.target) === resolve(target);
}

function validSha256(value: string | undefined): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function pathWithin(root: string, target: string): boolean {
  const base = resolve(root);
  const candidate = resolve(target);
  return candidate === base || candidate.startsWith(`${base}${sep}`);
}

function cacheRoot(options: LifecycleBaseOptions, context: SetupDiagnosisContext): string {
  const configured = options.cacheRoot ?? context.env.COSYNCING_CACHE_DIR?.trim();
  return configured ? resolveArtifactCacheRoot(configured) : artifactCacheRoot();
}

/**
 * The agent-executable overrides are receipt-owned service state, not shell state. Deriving the
 * EXPECTED service environment from the caller's bare environment made every lifecycle verb read a
 * healthy service as drifted whenever it ran without `COSYNCING_*_BIN` set — which is every
 * ordinary shell. Measured: `cosy doctor` reported all service checks passing while `cosy stop`
 * refused with "missing or drifted", and repair would have rewritten `broker.env` without the
 * values setup deliberately persisted.
 *
 * This used to be a private near-copy of that inheritance and the two did not agree. It read
 * `<home>/service/broker.env` with a bare `readFileSync` — following symlinks, ignoring mode,
 * verifying nothing — while doctor and setup required a committed unique `service-environment`
 * receipt, an owner-only mode and a content hash match. Two consequences, both now closed by
 * calling the one verified reader instead:
 *
 * - a `broker.env` made group-readable or edited stopped being inherited by doctor and setup while
 *   status, start, stop, repair and uninstall kept inheriting it, so setup planned an omp-bridge
 *   MOVE out of the operator's directory that repair could not see;
 * - on Windows the read could not succeed AT ALL. `service/broker.env` is the POSIX layout; a
 *   Windows install writes `service/windows/versions/<versionKey>/environment.json` and receipts it
 *   there. The read threw ENOENT, the catch returned the bare context, and no lifecycle verb on
 *   Windows inherited anything — which means the deadlock the comment below documents, and which
 *   this inheritance exists to prevent, was never actually fixed on that platform.
 */
export function createLifecycleDurableServiceProvider(options: LifecycleBaseOptions): DurableServiceProvider {
  const context = options.context ?? createSetupDiagnosisContext();
  const home = options.home ?? setupStateHome();
  const install = inspectInstallState(home);
  const agentContext = contextWithOwnedServiceAgentEnvironment(context, install, home);
  const setupState = readSetupState(home);
  const dialectEnv = { ...agentContext.env, HOME: context.homeDir };
  const piPaths = resolvePiDialectPaths(PI_DIALECT, dialectEnv);
  const ompPaths = resolvePiDialectPaths(OMP_DIALECT, dialectEnv);
  return (options.durableServiceProviderFactory ?? options.systemdProviderFactory ?? createDurableServiceProvider)({
    context,
    homeDir: context.homeDir,
    stateHome: home,
    ...(install.committed && install.state.installationId
      ? { installationId: install.state.installationId }
      : {}),
    taskSchedulerReceiptResources: install.committed ? install.state.resources : [],
    versionKey: windowsServiceVersionKey(options.buildInfo),
    cacheRoot: cacheRoot(options, context),
    // The same resolution setup used when it wrote the unit, so status/repair compare against the identical
    // expected definition no matter which binary (installed copy or acquisition launcher) is running now.
    executablePath: serviceExecutablePath({
      packaged: options.buildInfo.packaged,
      home,
      executablePath: options.executablePath,
    }),
    acquisitionExecutablePath: options.executablePath,
    distribution: options.buildInfo.distribution,
    // The unit names the interpreter, so status and repair must expect the same one. A Bun that MOVED since
    // setup therefore reads back as a drifted definition — which is the intended signal, and exactly what
    // repair converges by rewriting the unit with the runtime that is executing this command now.
    ...(options.runtimePath ? { runtimePath: options.runtimePath } : {}),
    agentExecutableDirectories: serviceAgentExecutableDirectories(agentContext),
    agentExecutableOverrides: serviceAgentExecutableOverrides(agentContext),
    agentDataPathOverrides: serviceAgentDataPathOverrides({
      env: dialectEnv,
      piAgentDir: piPaths.agentDir,
      ompAgentDir: ompPaths.agentDir,
      piSessionsRoot: piPaths.sessionsRoot,
      ompSessionsRoot: ompPaths.sessionsRoot,
    }),
    agentConfigurationOverrides: serviceAgentConfigurationOverrides(agentContext.env, context.platform),
    // The recorded proxy route travels the same way: a verb run from a shell with no proxy variables
    // inherits it, and one run from a shell with a different proxy reads the service as drifted.
    proxyEnvironment: serviceProxyEnvironment(agentContext.env, context.platform),
    // Same reason, same inputs: the service cannot resolve the sidecar from the binary it execs, so status
    // and repair must expect the identical explicit path setup wrote.
    webDir: serviceFlutterWebRoot({
      override: context.env.COSYNCING_WEB_DIR,
      packaged: options.buildInfo.packaged,
      executablePath: options.executablePath,
      version: options.buildInfo.version,
    }),
  });
}

/** Compatibility alias for integrations using the pre-Phase-4 name. */
export const createLifecycleSystemdProvider = createLifecycleDurableServiceProvider;

/**
 * Moving the durable service from one installed version to another, on the platform that has versions.
 *
 * The Windows Scheduled Task does not exec `<home>\bin\cosyncing`. It execs a bootstrap that reads
 * `active-install.json` at every start and runs the version root named there, so an upgrade that replaces
 * the binary and restarts the service starts the version it already had -- which is why `upgrade` used to
 * fail its own health check and roll back on every Windows host.
 *
 * `undefined` on systemd and launchd, whose units name the installed binary directly: there replacing that
 * file IS the version change, and inventing a root for it would be a second layout to keep in step.
 *
 * The root is written by the SAME writer setup uses. A private copy in the upgrade path is precisely how
 * the two definitions of "a version root" drift apart, and the drift is what this exists to repair.
 */
export function createLifecycleServiceVersions(
  options: LifecycleBaseOptions,
): DurableServiceVersions | undefined {
  const context = options.context ?? createSetupDiagnosisContext();
  if (context.platform !== 'win32') return undefined;
  const home = options.home ?? setupStateHome();
  const supersede = (remove: string, keep: string): void => {
    if (remove === keep) return;
    const superseded = windowsServiceInstallPaths(home, remove);
    const active = windowsServiceInstallPaths(home, keep);
    // A custom pin may live inside an otherwise superseded root. Keep the root it still needs.
    if (inspectOwnerOnlyFile(active.environmentPath).status !== 'ok') return;
    const environment = parseWindowsServiceEnvironment(JSON.parse(readFileSync(active.environmentPath, 'utf8')));
    if (!environment) return;
    const pin = environment.variables.COSYNCING_WEB_DIR;
    const removedRoot = win32.resolve(superseded.versionRoot).toLowerCase();
    if (pin && (win32.resolve(pin).toLowerCase() === removedRoot
        || win32.resolve(pin).toLowerCase().startsWith(removedRoot + '\\'))) return;
    removeWindowsServiceVersionRoot({
      versionsRoot: superseded.versionsRoot,
      target: superseded.versionRoot,
      activeVersionRoot: active.versionRoot,
    });
  };
  return {
    resources(versionKey) {
      return windowsServiceVersionResources(home, versionKey).map((resource) => {
        if (resource.id !== 'service-environment') return resource;
        const { status } = inspectOwnerOnlyFile(resource.target);
        if (status !== 'ok') {
          throw new Error(status === 'missing' ? 'windows-service-environment-missing' : 'windows-service-environment-unsafe');
        }
        return { ...resource, ownership: { ...resource.ownership, installedSha256: sha256(readFileSync(resource.target)) } };
      });
    },
    plan(build: Readonly<DurableServiceVersionBuild>, runtime?: { fromRuntimePath: string; toRuntimePath: string }) {
      const pointer = inspectWindowsActiveInstall(windowsServiceActiveManifestPath(home));
      // No pointer, no versioned install to move: this host runs the broker in the foreground, or its
      // service was never installed. An upgrade there is exactly the binary swap it already was.
      if (pointer.status === 'missing') return undefined;
      // A pointer that EXISTS and cannot be read is the one case that must not be papered over. Writing a
      // new root and pointing the service at it would leave nothing to point back to.
      if (pointer.status !== 'ok') throw new Error('windows-active-install-unreadable');
      const oldPaths = windowsServiceInstallPaths(home, pointer.manifest.versionKey);
      const oldEnvironment = parseWindowsServiceEnvironment(JSON.parse(readFileSync(oldPaths.environmentPath, 'utf8')));
      if (!oldEnvironment) throw new Error('windows-service-environment-invalid');
      const pin = oldEnvironment.variables.COSYNCING_WEB_DIR;
      const samePath = (a: string, b: string): boolean => a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase();
      const customPin = pin && !samePath(pin, oldPaths.webRoot) && !isInstallerWebPin(pin, dirname(installedBinaryPath(home))) ? pin : undefined;
      const record: DurableServiceVersionRecord = {
        installationId: pointer.manifest.installationId,
        fromVersionKey: pointer.manifest.versionKey,
        toVersionKey: windowsServiceVersionKey(build),
        ...(runtime ? { fromRuntimePath: runtime.fromRuntimePath, toRuntimePath: runtime.toRuntimePath } : {}),
      };
      return {
        record,
        async apply() {
          // Built for the CANDIDATE, from the receipt-owned binary the swap has already replaced and the
          // web root its signed sidecar was installed at. Everything else -- the environment the root
          // carries, the paths inside it, the key it is filed under -- follows from that build, exactly as
          // it will when the candidate itself next runs `status`.
          //
          // With a runtime switch the root is built for the NEW runtime too: its environment's PATH names
          // that runtime's directory, and the Scheduled Task, which execs the runtime, is moved to it.
          const provider = createLifecycleDurableServiceProvider({
            ...options,
            home,
            context: { ...context, env: { ...context.env, COSYNCING_WEB_DIR: customPin } },
            buildInfo: { ...options.buildInfo, ...build, packaged: build.distribution !== 'source' },
            executablePath: installedBinaryPath(home),
            ...(runtime ? { runtimePath: runtime.toRuntimePath } : {}),
          });
          if (!provider.stageVersion) throw new Error('durable service provider stages no version root');
          await provider.stageVersion();
          if (runtime) {
            if (!provider.reconcileDefinition) throw new Error('durable service provider cannot move its runtime');
            await provider.reconcileDefinition();
          }
        },
      };
    },
    async restore(record) {
      const manifestPath = windowsServiceActiveManifestPath(home);
      // The pointer first, and only then the root it no longer names: a crash between the two leaves the
      // service pointed at a version that is still on disk, which is a machine that starts.
      if (existsSync(manifestPath)) {
        writeWindowsActiveInstall(
          manifestPath,
          windowsActiveInstallManifest(record.installationId, record.fromVersionKey),
        );
      }
      // The task goes back to the runtime it ran before, which the switch never touched. The task's
      // identity is the installation's, not a version's, so any provider for this home addresses it.
      if (record.fromRuntimePath) {
        const provider = createLifecycleDurableServiceProvider({
          ...options,
          home,
          context,
          runtimePath: record.fromRuntimePath,
        });
        await provider.reconcileDefinition?.();
      }
      supersede(record.toVersionKey, record.fromVersionKey);
    },
    async finalize(record) {
      supersede(record.fromVersionKey, record.toVersionKey);
    },
  };
}

async function environment(options: LifecycleBaseOptions): Promise<LifecycleEnvironment> {
  const home = options.home ?? setupStateHome();
  const context = options.context ?? createSetupDiagnosisContext();
  const configInspection = inspectBrokerConfig(home);
  const config = configInspection.status === 'ok' ? configInspection.config : undefined;
  const setupState = readSetupState(home);
  const install = inspectInstallState(home);
  // Windows service identity comes from the install receipt. A completed
  // uninstall can leave setup preferences, but cannot authorize a service.
  const provider = isDurableServiceChoice(setupState.serviceChoice)
    && (context.platform !== 'win32' || install.committed && !!install.state.installationId)
    ? createLifecycleDurableServiceProvider({ ...options, home, context })
    : undefined;
  // Same reason as the provider above: the omp/Pi agent directories are receipt-owned service
  // state. Resolving them from the invoking shell made `repair` fire an omp-bridge-move blocker
  // whose own remediation could not clear it — setup, re-run as instructed, inherits the override
  // from broker.env, plans nothing, and leaves repair blocked forever.
  const agentContext = contextWithOwnedServiceAgentEnvironment(context, install, home);
  const dialectEnv = { ...agentContext.env, HOME: context.homeDir };
  return {
    home,
    cacheRoot: cacheRoot(options, context),
    context,
    agentContext,
    config,
    setupState,
    install,
    provider,
    piAgentDir: options.piAgentDir ?? resolvePiDialectPaths(PI_DIALECT, dialectEnv).agentDir,
    ompAgentDir: options.ompAgentDir ?? resolvePiDialectPaths(OMP_DIALECT, dialectEnv).agentDir,
    // One rule for where Claude's settings live, shared with setup. The old inline join honoured a relative
    // CLAUDE_CONFIG_DIR against nothing in particular, which made the same env mean two paths in two
    // commands of the same CLI.
    claudeSettingsPath: options.claudeSettingsPath ?? claudeUserSettingsPath(context.homeDir, context.env),
    claudeModMarketplaceDir: claudeModMarketplaceDir(home),
    claudeModVersion: options.buildInfo.version,
    runClaudeMod: options.runClaudeMod
      ?? defaultClaudeModCommandRunner(claudeModCommandBinary(context.env, context.resolveExecutable), context.env),
    claudeModEnv: context.env,
    agentSkills: inspectAgentSkills(context),
  };
}

function matchingAgentSkillReceipt(
  env: LifecycleEnvironment,
  target: AgentSkillInspection,
): InstalledResourceRecord | undefined {
  if (!env.install.committed) return undefined;
  const receipt = resource(env.install.state, target.resourceId);
  return receipt
    && receipt.kind === 'agent-integration'
    && resolve(receipt.target) === resolve(target.path)
    && receipt.ownership?.proof === 'package-hash'
    && receipt.ownership.installedSha256 === AGENT_SKILL_SHA256
    ? receipt
    : undefined;
}

/**
 * owned-stale: the on-disk copy is an OLDER packaged version, but a receipt proves we installed exactly that
 * content (receipt.installedSha256 === the file's actual sha). Repair refreshes it to the current build.
 */
function agentSkillOwnedStale(
  env: LifecycleEnvironment,
  target: AgentSkillInspection,
): boolean {
  if (!env.install.committed || target.status !== 'drifted' || !target.actualSha256) return false;
  const receipt = resource(env.install.state, target.resourceId);
  return !!receipt
    && receipt.kind === 'agent-integration'
    && resolve(receipt.target) === resolve(target.path)
    && receipt.ownership?.proof === 'package-hash'
    && receipt.ownership.installedSha256 === target.actualSha256;
}

/**
 * Who is answering on this port.
 *
 * `unauthenticated` and `identity-mismatch` are two faults, not one. A service that names a different product
 * is a foreigner. A service that names OUR product and omits `machine` is this broker refusing the credential
 * the command read from disk: `/api/health` answers an unauthenticated request with `{ok, product, version}`
 * and withholds the machine label, the commit, and the build fingerprint. Calling the second a foreign
 * service sends the operator to stop a process that is theirs, which is the opposite of the repair for a
 * rotated or stale local token.
 */
type EndpointIdentity
  = 'ready'
  | 'unreachable'
  | 'unconfigured'
  | 'identity-mismatch'
  /** Answered as this product, but did not accept the credential sent with the request. */
  | 'unauthenticated';

/**
 * Who answered, and whether anything answered at all. `unreachable` covers both a request nothing answered
 * (refused, reset, timed out) and one answered with an HTTP error or an unreadable body; only the first can
 * be a broker that is still loading, so the readiness wait needs them apart.
 */
async function sampleEndpointIdentity(
  context: SetupDiagnosisContext,
  url: string | undefined,
  machine: string | undefined,
  headers?: Readonly<Record<string, string>>,
  timeoutMs?: number,
): Promise<{ identity: EndpointIdentity; answered: boolean }> {
  if (!url || !machine) return { identity: 'unconfigured', answered: false };
  const response = await context.fetchJson(new URL('/api/health', url).toString(), headers, timeoutMs);
  if (response.status !== 'ok') return { identity: 'unreachable', answered: response.status !== 'unreachable' };
  const body = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
    ? response.json as Record<string, unknown>
    : {};
  if (body.ok !== true || body.product !== PRODUCT_IDENTITY.productName) return { identity: 'identity-mismatch', answered: true };
  // A MISSING label is "it did not know us". A label that is present and different is an answer about
  // identity, and that one is the foreign service.
  if (body.machine === undefined || body.machine === null) return { identity: 'unauthenticated', answered: true };
  return { identity: body.machine === machine ? 'ready' : 'identity-mismatch', answered: true };
}

async function endpointIdentity(
  context: SetupDiagnosisContext,
  url: string | undefined,
  machine: string | undefined,
  headers?: Readonly<Record<string, string>>,
): Promise<EndpointIdentity> {
  return (await sampleEndpointIdentity(context, url, machine, headers)).identity;
}

/**
 * `endpointIdentity`, retried while a just-restarted broker is still coming up.
 *
 * The wait is the shared readiness rule ({@link awaitBrokerReadiness}), for the same reason
 * {@link awaitServiceState} waits: a process that has been execed has not bound its port yet, so the first
 * probe after a start reports `unreachable` for a broker that is about to be perfectly healthy. Single-shot
 * sampling there is what let a normally-booting service fail repair's verification and take a rollback with
 * it. The port has `timeoutMs` (30 s) to open; a broker that is listening but still loading is waited for up
 * to the readiness cap. `unconfigured` short-circuits — no URL or machine label is a state no amount of
 * waiting changes.
 *
 * A service that answers AS SOMETHING ELSE is treated two ways, by caller. Waiting is right for a broker
 * mid-restart that has not finished binding, and wrong for an installer deciding whether to hand over a
 * pairing: there the second answer is the same foreign service, arriving after the operator has watched a
 * dead port. `retryIdentityMismatch` is the switch; a caller that reports readiness to a human turns it off.
 *
 * `unauthenticated` is NOT covered by that switch. A service that names another product has told us what it
 * is and will say the same thing again; a broker that has not accepted our credential may be one that was
 * restarted with a freshly written token a moment ago, which is a state the same restart window that makes
 * `unreachable` worth waiting out produces. It is waited out, within the starting budget, and reported under
 * its own code if the window does not clear.
 */
async function awaitEndpointIdentity(options: {
  context: SetupDiagnosisContext;
  url: string | undefined;
  machine: string | undefined;
  headers?: Readonly<Record<string, string>>;
  /** A secondary bound on the number of probes; absent, the readiness budgets alone bound the wait. */
  attempts?: number;
  delayMs?: number;
  /** How long the port has to open. */
  timeoutMs?: number;
  retryIdentityMismatch?: boolean;
  /** Monotonic clock and pause, so a suite can drive a slow start without waiting it out. */
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<EndpointIdentity> {
  const { context, url, machine, headers } = options;
  if (!url || !machine) return 'unconfigured';
  const outcome = await awaitBrokerReadiness<EndpointIdentity>({
    url,
    startingMs: options.timeoutMs ?? SERVICE_TRANSITION_TIMEOUT_MS,
    // The diagnosis fetch's own default deadline, which this probe always had.
    probeTimeoutMs: 3_000,
    delayMs: options.delayMs ?? 250,
    ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
    probePort: (host, port, timeoutMs) => context.probeTcp(host, port, timeoutMs),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    probe: async ({ timeoutMs }): Promise<BrokerReadinessSample<EndpointIdentity>> => {
      const { identity, answered } = await sampleEndpointIdentity(context, url, machine, headers, timeoutMs);
      if (identity === 'ready') return { kind: 'ready', value: identity };
      if (identity === 'unconfigured' || (identity === 'identity-mismatch' && options.retryIdentityMismatch === false)) {
        return { kind: 'decisive', value: identity };
      }
      return { kind: answered ? 'answered' : 'unanswered', value: identity };
    },
  });
  return outcome.value;
}

/**
 * Body ceiling for the session roster read, and for that read alone.
 *
 * The shared diagnosis fetch defaults to 256 KiB, which is the right size for PROBING an endpoint and the
 * wrong size for READING this broker's own roster. `/api/sessions` carries every session row, so it grows
 * with use rather than with the protocol: 2.4k sessions already produce ~3 MB, twelve times that default.
 * Past it the read failed and status reported "broker unavailable" about a broker that was answering
 * correctly — and it got likelier the more the operator used the product.
 *
 * This is deliberately a ceiling and not a removal of the limit. Beyond it the read still fails, but it now
 * fails as `unreadable`, which says what actually happened.
 *
 * It belongs to the roster and is handed to that call explicitly. The sibling status reads are bounded by
 * the protocol and stay on the probe defaults: `status` issues all three concurrently, so a budget applied
 * to the command rather than the call let one invocation accept three times this.
 */
const SESSION_ROSTER_BODY_LIMIT = 16 * 1024 * 1024;

/**
 * Adapter discovery is bounded per backend but the aggregate roster can still
 * cross the shared 3s probe deadline on a real multi-agent installation. The
 * 2026-09-01 installed pass measured 3.37s for a healthy 7 KiB response.
 */
const AGENT_ROSTER_TIMEOUT_MS = 15_000;

/**
 * Session roster decoding includes adapter refresh work as well as the 5 MiB
 * response body. The same installed pass measured 19.27s, so 15s falsely
 * rendered an answering broker as unavailable. Keep a finite command budget,
 * but leave headroom above that measured valid case.
 */
const SESSION_ROSTER_TIMEOUT_MS = 30_000;

/**
 * The shared probe deadline `fetchJson` applies to a read that names none (the update feed here). Spelled
 * out only so that read can tell whether it ran its whole deadline; see {@link authenticatedJson}.
 */
const STATUS_PROBE_DEFAULT_TIMEOUT_MS = 3_000;

/**
 * How close to its deadline a failed read must have run to count as held rather than refused. Timers can
 * fire a moment early and the wall clock reads whole milliseconds; a refused loopback connection fails
 * within a few milliseconds, so this margin cannot file one as busy.
 */
const STATUS_DEADLINE_SLACK_MS = 100;

/**
 * One authenticated status read.
 *
 * `unavailable` and `unreadable` are kept apart on purpose. Collapsing them is what produced the defect
 * this type exists to prevent: an oversized body was reported as an unavailable broker, which points the
 * operator at restarting a service that is running correctly. `busy` is kept apart from `unavailable` for
 * the same reason: a broker still answering a slow read is running.
 */
type StatusRead =
  | { readonly outcome: 'ok'; readonly json: unknown }
  /** Nothing answered: no config, no usable token, or nothing on the socket. */
  | { readonly outcome: 'unavailable' }
  /** The broker answered and the answer could not be used — too large, malformed, or an HTTP error. */
  | { readonly outcome: 'unreadable' }
  /**
   * The request was accepted and held until the read's deadline ran out. The transport reports that
   * exactly as it reports a refused connection (`unreachable` for both), so elapsed time separates them:
   * a refused loopback connection fails at once, and only a broker still working on the request uses the
   * whole deadline up. A cold all-history roster sweep took 44.6 s on a real host, past the 30 s roster
   * read, and status used to call that broker unavailable.
   */
  | { readonly outcome: 'busy' };

/**
 * How much one status endpoint is allowed to cost. Omitted fields take the shared probe defaults.
 *
 * Per call rather than per command, because only ONE of these endpoints returns operator data.
 * Granting the roster's allowance to all three let a single `status` accept up to three times it
 * across concurrent responses, for two documents whose size is fixed by the protocol and could
 * never have needed it.
 */
interface StatusReadBudget {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

async function authenticatedJson(
  env: LifecycleEnvironment,
  path: string,
  budget: StatusReadBudget = {},
  clock: () => number = () => Date.now(),
): Promise<StatusRead> {
  if (!env.config) return { outcome: 'unavailable' };
  const tokenInspection = inspectBrokerToken(brokerTokenPath(env.home));
  if (tokenInspection.status !== 'ok') return { outcome: 'unavailable' };
  const startedAt = clock();
  const response = await env.context.fetchJson(
    new URL(path, env.config.broker.internalUrl).toString(),
    { [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(tokenInspection.path) },
    budget.timeoutMs,
    budget.maxBytes,
  );
  if (response.status === 'ok') return { outcome: 'ok', json: response.json };
  if (response.status !== 'unreachable') return { outcome: 'unreadable' };
  const deadlineMs = budget.timeoutMs ?? STATUS_PROBE_DEFAULT_TIMEOUT_MS;
  return { outcome: clock() - startedAt >= deadlineMs - STATUS_DEADLINE_SLACK_MS ? 'busy' : 'unavailable' };
}

/** What a status read that produced no usable rows says about the broker. */
function unansweredStatusRead(read: StatusRead): 'unreadable' | 'busy' | null {
  if (read.outcome === 'unavailable') return null;
  return read.outcome === 'busy' ? 'busy' : 'unreadable';
}

export async function collectLifecycleStatus(options: LifecycleBaseOptions): Promise<LifecycleStatusReport> {
  const env = await environment(options);
  const serviceStatus = env.provider ? await env.provider.inspect() : undefined;
  const brokerToken = inspectBrokerToken(brokerTokenPath(env.home));
  const healthHeaders = brokerToken.status === 'ok'
    ? { [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(brokerToken.path) }
    : undefined;
  // Whether a failed read was refused or held for its whole deadline is decided by elapsed time; the
  // injected `now` lets a suite drive that without waiting the deadlines out.
  const clock = (): number => (options.now?.() ?? new Date()).getTime();
  const [internal, agentsRaw, sessionsRaw, updatesRaw] = await Promise.all([
    endpointIdentity(
      env.context,
      env.config?.broker.internalUrl,
      env.config?.broker.machineLabel,
      healthHeaders,
    ),
    authenticatedJson(env, INTERNAL_AGENT_ROSTER_PATH, {
      timeoutMs: AGENT_ROSTER_TIMEOUT_MS,
    }, clock),
    // The only endpoint here whose response size follows the operator's data rather than the
    // protocol, and so the only one that gets the larger allowance.
    authenticatedJson(env, '/api/sessions', {
      timeoutMs: SESSION_ROSTER_TIMEOUT_MS,
      maxBytes: SESSION_ROSTER_BODY_LIMIT,
    }, clock),
    authenticatedJson(env, '/api/agent-runtime-updates', {}, clock),
  ]);
  // Agents stays a bare array: its size follows the number of INSTALLED adapters, so unlike the roster it
  // cannot outgrow the read ceiling and has no oversized case to distinguish.
  const agentRows = agentsRaw.outcome === 'ok' ? agentsRaw.json : undefined;
  const agents = Array.isArray(agentRows)
    ? agentRows.flatMap((candidate): LifecycleStatusReport['agents'] => {
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
        const row = candidate as Record<string, unknown>;
        if (typeof row.id !== 'string') return [];
        return [{
          id: row.id,
          ...(typeof row.displayName === 'string' ? { displayName: row.displayName } : {}),
          registered: true,
          supportsCreateSession: typeof row.supportsCreateSession === 'boolean'
            ? row.supportsCreateSession
            : null,
          canCreateSession: typeof row.canCreateSession === 'boolean' ? row.canCreateSession : null,
          ...(typeof row.syncEnabled === 'boolean' ? { syncEnabled: row.syncEnabled } : {}),
        }];
      })
    : [];
  const agentsRead: LifecycleStatusReport['agentsRead'] = Array.isArray(agentRows)
    ? 'ok'
    : unansweredStatusRead(agentsRaw);
  const sessionsBody = sessionsRaw.outcome === 'ok' ? sessionsRaw.json : undefined;
  const sessionsArray = Array.isArray(sessionsBody)
    ? sessionsBody
    : sessionsBody && typeof sessionsBody === 'object' && Array.isArray((sessionsBody as Record<string, unknown>).sessions)
      ? (sessionsBody as { sessions: unknown[] }).sessions
      : undefined;
  // A body that answered but did not parse into rows is unreadable too, not absent: the broker replied.
  const sessions: LifecycleStatusReport['sessions'] = sessionsArray
    ? {
        total: sessionsArray.length,
        active: sessionsArray.filter((candidate) => candidate && typeof candidate === 'object'
          && ['active', 'working', 'waiting'].includes(String((candidate as Record<string, unknown>).status))).length,
      }
    : unansweredStatusRead(sessionsRaw);
  const updatesBody = updatesRaw.outcome === 'ok' ? updatesRaw.json : undefined;
  const updateRows = Array.isArray(updatesBody)
    ? updatesBody
    : updatesBody && typeof updatesBody === 'object' && Array.isArray((updatesBody as Record<string, unknown>).updates)
      ? (updatesBody as { updates: unknown[] }).updates
      : undefined;
  const updates: LifecycleStatusReport['updates'] = updateRows
    ? { pending: updateRows.filter((candidate) => candidate && typeof candidate === 'object'
      && ((candidate as Record<string, unknown>).updateAvailable === true
        || (candidate as Record<string, unknown>).state === 'pending')).length }
    : unansweredStatusRead(updatesRaw);
  const detailCodes: string[] = [];
  if (!env.install.committed) detailCodes.push(`installation-${env.install.reason}`);
  if (!env.config) detailCodes.push('broker-config-invalid');
  if (isDurableServiceChoice(env.setupState.serviceChoice) && serviceStatus?.active !== 'active') detailCodes.push(`service-${serviceStatus?.active ?? 'unknown'}`);
  if (internal !== 'ready') detailCodes.push(`internal-endpoint-${internal}`);
  if (agentsRead !== 'ok') detailCodes.push(`agent-roster-${agentsRead ?? 'unavailable'}`);
  return {
    schemaVersion: 2,
    product: PRODUCT_IDENTITY.productName,
    version: options.buildInfo.version,
    ok: detailCodes.length === 0,
    installation: {
      committed: env.install.committed,
      detailCode: env.install.committed ? 'installation-committed' : `installation-${env.install.reason}`,
    },
    service: {
      mode: env.setupState.serviceChoice ?? 'unconfigured',
      supported: serviceStatus?.supported ?? env.setupState.serviceChoice === 'foreground',
      active: serviceStatus?.active ?? (internal === 'ready' ? 'active' : 'inactive'),
      enabled: serviceStatus?.enabled ?? 'unknown',
      definition: serviceStatus?.definition ?? 'missing',
      environment: serviceStatus?.environment ?? 'missing',
    },
    listener: {
      host: '127.0.0.1',
      port: env.config?.broker.port ?? 7734,
      url: env.config?.broker.internalUrl ?? 'http://127.0.0.1:7734',
      scope: 'loopback',
      ready: internal === 'ready',
    },
    connectivity: { managedExternally: true },
    agents,
    agentsRead,
    sessions,
    updates,
    detailCodes,
  };
}

/**
 * How long {@link collectBrokerReadiness} waits for this broker's own identity to appear on its own port.
 *
 * The full status report samples the endpoint ONCE with the shared 3s probe budget. That is right for a
 * command describing a moment and wrong for the installer's pairing handoff, where one "no" costs the
 * operator a manual pairing and the screen that asks for it. Measured on an installed broker with ~4,900
 * sessions: the trivial `/api/health` route still takes 6-8s about once a minute while discovery runs, and
 * the first sweep after a service start measured 22.6s. Those are windows in which a single-shot probe
 * reports a healthy broker as not ready.
 *
 * This is the time the port has to open. A broker that is listening but still loading is waited for up to
 * the shared readiness cap instead, as every wait on a just-started broker is.
 */
const READINESS_DEADLINE_MS = 30_000;
const READINESS_PROBE_DELAY_MS = 1_000;

export interface BrokerReadinessReport {
  schemaVersion: 1;
  product: string;
  ok: boolean;
  /** The same loopback listener `status --json` publishes, so a handoff gate cannot drift from it. */
  listener: {
    host: '127.0.0.1';
    port: number;
    url: string;
    scope: 'loopback';
    ready: boolean;
  };
  detailCodes: string[];
}

/**
 * "Is THIS broker answering on loopback", and nothing else.
 *
 * `status --json` also reads the agent roster, the session roster, the update feed, the service manager,
 * and the receipt-owned agent skills. The session read is the expensive one: it re-opens whole-roster
 * discovery whenever the 4s TTL has lapsed, which on an installed broker is nearly always, so the command
 * that asked for readiness helped cause the very load that made readiness hard to observe. This path reads
 * two files and probes one endpoint, and it waits, because the installer's pairing handoff is the one place
 * where a wrong "not ready" is not recoverable without a human.
 */
export async function collectBrokerReadiness(
  options: LifecycleBaseOptions & {
    timeoutMs?: number;
    delayMs?: number;
    /** Monotonic clock and pause, so a suite can drive a slow start without waiting it out. */
    clock?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<BrokerReadinessReport> {
  const home = options.home ?? setupStateHome();
  const context = options.context ?? createSetupDiagnosisContext();
  const configInspection = inspectBrokerConfig(home);
  const config = configInspection.status === 'ok' ? configInspection.config : undefined;
  const detailCodes: string[] = [];
  if (!config) detailCodes.push('broker-config-invalid');
  // The local credential is what makes the machine label readable. Without it the endpoint still answers,
  // but with a public payload that carries no label, and "no label" would come back from the probe as an
  // identity mismatch -- a foreign service -- when the truth is that this command cannot confirm identity
  // at all. So it names what is missing and asks nothing, rather than sending the operator to look for a
  // process that is not there. A credential that IS readable but is not accepted comes back from the probe
  // as `unauthenticated`, which is the same claim made about the endpoint that answered rather than about a
  // file this command could not open.
  const tokenInspection = inspectBrokerToken(brokerTokenPath(home));
  if (tokenInspection.status !== 'ok') detailCodes.push(tokenInspection.detailCode);
  const deadlineMs = Math.max(1, options.timeoutMs ?? READINESS_DEADLINE_MS);
  const delayMs = Math.max(1, options.delayMs ?? READINESS_PROBE_DELAY_MS);
  const verdict = config && tokenInspection.status === 'ok'
    ? await awaitEndpointIdentity({
      context,
      url: config.broker.internalUrl,
      machine: config.broker.machineLabel,
      headers: { [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(tokenInspection.path) },
      delayMs,
      timeoutMs: deadlineMs,
      // Something answering as another product is a verdict on the first sample. Waiting 30s on it would
      // cost the operator half a minute to be told what was already known.
      retryIdentityMismatch: false,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    })
    : undefined;
  if (verdict !== undefined && verdict !== 'ready') detailCodes.push(`internal-endpoint-${verdict}`);
  return {
    schemaVersion: 1,
    product: PRODUCT_IDENTITY.productName,
    ok: verdict === 'ready',
    listener: {
      host: '127.0.0.1',
      port: config?.broker.port ?? 7734,
      url: config?.broker.internalUrl ?? 'http://127.0.0.1:7734',
      scope: 'loopback',
      ready: verdict === 'ready',
    },
    detailCodes,
  };
}

function commandResult(
  status: LifecycleCommandResult['status'],
  exitCode: LifecycleCommandResult['exitCode'],
  detailCode: string,
  summary: string,
  extra: Pick<
    LifecycleCommandResult,
    'actions' | 'remaining' | 'preservedExternalConnectivity' | 'leftBehind' | 'claudeModLeftovers'
  > = {},
): LifecycleCommandResult {
  return { schemaVersion: 1, status, exitCode, detailCode, summary, ...extra };
}

/**
 * Stable equality key for the plan-confirmation gate. Only the volatile live-session count inside the
 * `codex-daemon-sessions-disconnect` advisory summary is normalized away: a session finishing between
 * confirmation and the locked re-inspect is not a real ownership change. Every other summary — including
 * the Claude legacy-hook entry count in `claude-hooks.remove-legacy` — is compared verbatim, so a changed
 * hook count (or any other real drift) still blocks with `*-plan-changed`. Structural identity — action
 * ids/targets/legacy, warning/blocker/advisory detailCodes, and the purge inventory — is fully preserved.
 */
function stablePlanKey(plan: RepairPlan | UninstallPlan): string {
  const clone = JSON.parse(JSON.stringify(plan)) as Record<string, unknown>;
  const advisories = clone.advisories;
  if (Array.isArray(advisories)) {
    for (const item of advisories) {
      if (item && typeof item === 'object'
          && (item as Record<string, unknown>).detailCode === 'codex-daemon-sessions-disconnect') {
        delete (item as Record<string, unknown>).summary;
      }
    }
  }
  return JSON.stringify(clone);
}

function samePlan(left: RepairPlan | UninstallPlan, right: RepairPlan | UninstallPlan): boolean {
  return stablePlanKey(left) === stablePlanKey(right);
}

/**
 * Default read-only Codex daemon probe. Gates on the CONTEXT-resolved codex binary so isolated test fixtures
 * (whose context never resolves `codex`) never reach the real daemon. `readCodexDaemonVersion` and
 * `queryCodexLoadedThreadIdsStrict` talk to the daemon directly over its control socket — no running broker.
 */
async function defaultCodexDaemonProbe(context: SetupDiagnosisContext): Promise<CodexDaemonStatus> {
  if (!context.resolveExecutable('codex')) {
    const socketFingerprint = codexAppServerSocketFingerprint();
    return { binaryAvailable: false, running: false, ...(socketFingerprint ? { socketFingerprint } : {}) };
  }
  // A socket a crashed daemon left behind fingerprints no live instance, so it never proves ownership.
  const socketFingerprint = await codexAppServerLiveSocketFingerprint();
  let version;
  try {
    version = await readCodexDaemonVersion();
  } catch {
    // A probe ERROR is not proof the daemon is down (the version command never answered). Report the state
    // as potentially running so an owned instance still gets a — self-correcting, idempotent — stop plan.
    return { binaryAvailable: true, running: true, ...(socketFingerprint ? { socketFingerprint } : {}) };
  }
  if (!version) return { binaryAvailable: true, running: false, ...(socketFingerprint ? { socketFingerprint } : {}) };
  let loadedThreadCount: number | undefined;
  try {
    loadedThreadCount = (await queryCodexLoadedThreadIdsStrict()).size;
  } catch {
    /* best-effort count; a transient list failure leaves the disconnection notice count-free (undefined) */
  }
  return { binaryAvailable: true, running: true, ...(loadedThreadCount === undefined ? {} : { loadedThreadCount }), ...(socketFingerprint ? { socketFingerprint } : {}) };
}

/**
 * Prove the live daemon is the instance the broker started: the recorded control-socket fingerprint must
 * match the live socket exactly. A replacement daemon recreates the socket file (new inode/mtime), and a
 * record without a fingerprint (pre-fingerprint era) is unproven — both fail closed.
 */
function codexDaemonSocketFingerprintMatches(
  recorded: CodexDaemonSocketFingerprint | undefined,
  current: CodexDaemonSocketFingerprint | undefined,
): boolean {
  return !!recorded && !!current
    && recorded.dev === current.dev
    && recorded.ino === current.ino
    && recorded.mtimeMs === current.mtimeMs;
}

export async function runServiceCommand(
  action: 'start' | 'stop' | 'restart',
  options: LifecycleBaseOptions,
): Promise<LifecycleCommandResult> {
  const env = await environment(options);
  if (!env.install.committed) return commandResult('blocked', 1, 'service-installation-uncommitted', 'Run cosyncing setup first.');
  if (!env.provider) {
    return commandResult('blocked', 1, 'service-foreground-mode', `This installation uses foreground mode; run ${PRODUCT_IDENTITY.primaryBinary} broker.`);
  }
  try {
    const before = await env.provider.inspect();
    // Stopping must not depend on reconcilable drift. The unit is receipt-owned either way, and the
    // expected agent PATH is derived from the CALLING shell — so a login shell that resolves an
    // agent through a different-but-equivalent directory reads as 'drifted' while the service is
    // healthy. Refusing there left the operator unable to stop their own broker, and pointed them
    // at repair, which would rewrite production config to match whichever shell ran it. Starting is
    // different: a drifted definition can exec the wrong thing, so start/restart keep the strict
    // gate. Missing or unsafe still fails closed for every verb.
    const unusable = (state: DurableServiceStatus['definition']): boolean =>
      state === 'missing' || state === 'unsafe' || (action !== 'stop' && state !== 'current');
    if (!before.supported) {
      return commandResult('blocked', 1, 'service-repair-required',
        'This platform has no supported durable user service; run cosyncing repair.');
    }
    const problems = [
      ...(unusable(before.definition) ? [`its definition is ${before.definition}`] : []),
      ...(unusable(before.environment) ? [`its environment is ${before.environment}`] : []),
    ];
    if (problems.length > 0) {
      return commandResult('blocked', 1, 'service-repair-required',
        `The owned service cannot be used because ${problems.join(' and ')}; run cosyncing repair.`);
    }
    await env.provider[action]();
    // launchd's verbs return before the transition completes (kickstart requests a spawn, kill delivers a
    // signal), so the post-condition must be waited for rather than sampled once. systemd already blocks and
    // satisfies this on the first sample.
    const expected = action === 'stop' ? 'inactive' : 'active';
    const after = await awaitServiceState({ provider: env.provider, expected });
    if (after.active !== expected) return commandResult('failed', 1, `service-${action}-verify-failed`, `Service ${action} did not reach ${expected}.`);
    return commandResult('complete', 0, `service-${action}-complete`, `cosyncing service is ${after.active}.`, { actions: [action] });
  } catch {
    return commandResult('failed', 1, `service-${action}-failed`, `Could not ${action} the cosyncing ${env.provider.id} user service.`);
  }
}

export async function readServiceLogs(options: LifecycleBaseOptions & {
  lines: number;
  follow: boolean;
  onOutput?: (text: string) => void;
}): Promise<{ result: LifecycleCommandResult; output: string }> {
  const env = await environment(options);
  if (!env.provider) {
    return { result: commandResult('blocked', 1, 'logs-foreground-mode', 'Foreground broker logs remain in the launching terminal.'), output: '' };
  }
  // The provider owns the whole argv: journald selects a unit, launchd tails its own StandardOut/StandardError
  // files, and neither shape survives splicing the other's flags in.
  const [executable, ...args] = env.provider.logsCommand({
    follow: options.follow,
    lines: Math.min(10_000, Math.max(1, options.lines)),
  });
  if (!executable || !isAbsolute(executable)) {
    return { result: commandResult('failed', 1, 'logs-command-unavailable', 'The service log command is unavailable.'), output: '' };
  }
  if (options.follow && !options.runner) {
    let child: ReturnType<typeof Bun.spawn>;
    try {
      const invocation = resolveInvocation(executable, {
        env: env.context.env,
        platform: env.context.platform,
      });
      if (!invocation) throw new Error('service log executable unavailable');
      child = bunSpawnResolvedInvocation(invocation, args, {
        env: { ...env.context.env },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch {
      return { result: commandResult('failed', 1, 'logs-command-unavailable', 'The service log command is unavailable.'), output: '' };
    }
    let captured = '';
    const emit = (value: string): void => {
      const redacted = sanitizeManagedRuntimeOutput(value);
      options.onOutput?.(redacted);
      if (!options.onOutput) captured = `${captured}${redacted}`.slice(-16_384);
    };
    const consume = async (stream: number | ReadableStream<Uint8Array> | undefined): Promise<void> => {
      if (!(stream instanceof ReadableStream)) return;
      const reader = stream.getReader();
      let pending = '';
      let withholdingOversizedLine = false;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          let chunk = Buffer.from(next.value).toString('utf8');
          if (withholdingOversizedLine) {
            const newline = chunk.indexOf('\n');
            if (newline < 0) continue;
            chunk = chunk.slice(newline + 1);
            withholdingOversizedLine = false;
          }
          pending += chunk;
          for (;;) {
            const newline = pending.indexOf('\n');
            if (newline < 0) break;
            const line = pending.slice(0, newline + 1);
            pending = pending.slice(newline + 1);
            emit(line.length > 16_384 ? '[log entry withheld because it exceeded the redaction limit]\n' : line);
          }
          if (pending.length > 16_384) {
            emit('[log entry withheld because it exceeded the redaction limit]\n');
            pending = '';
            withholdingOversizedLine = true;
          }
        }
        if (pending && !withholdingOversizedLine) emit(pending);
      } finally {
        reader.releaseLock();
      }
    };
    let interrupted = false;
    const stop = (): void => {
      interrupted = true;
      try { child.kill('SIGTERM'); } catch { /* child already exited */ }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const streams = Promise.allSettled([consume(child.stdout), consume(child.stderr)]);
    const exitCode = await child.exited;
    await streams;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    return {
      result: interrupted || exitCode === 0
        ? commandResult('complete', 0, 'logs-follow-complete', 'Stopped following redacted service logs.')
        : commandResult('failed', 1, 'logs-follow-failed', 'The service log follower exited unexpectedly.'),
      output: captured,
    };
  }
  const runner = options.runner ?? createServiceCommandRunner(env.context.env);
  const response = await runner.run(executable, args, options.follow ? 60_000 : 15_000);
  const raw = `${response.stdout}${response.stderr ? `\n${response.stderr}` : ''}`;
  const output = sanitizeManagedRuntimeOutput(raw);
  if (response.status !== 'ok' && !(options.follow && response.status === 'timeout')) {
    return { result: commandResult('failed', 1, 'logs-read-failed', 'Could not read redacted service log output.'), output };
  }
  return { result: commandResult('complete', 0, 'logs-read-complete', 'Redacted service logs follow.'), output };
}

function snapshot(path: string): FileSnapshot {
  assertNoSymlinkComponents(path, false);
  if (!existsSync(path)) return { path, existed: false };
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('repair-target-unsafe');
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) throw new Error('repair-target-owner-mismatch');
  return { path, existed: true, bytes: readFileSync(path), mode: stat.mode & 0o777 };
}

function restore(snapshotValue: FileSnapshot): void {
  if (snapshotValue.existed) {
    if (!snapshotValue.bytes) throw new Error('repair-snapshot-missing');
    atomicWriteOwnerOnly(snapshotValue.path, snapshotValue.bytes, { mode: snapshotValue.mode ?? 0o600 });
    return;
  }
  if (!existsSync(snapshotValue.path)) return;
  const stat = lstatSync(snapshotValue.path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('repair-rollback-target-unsafe');
  unlinkSync(snapshotValue.path);
}

function removeLegacyClaudeEntries(path: string): { removed: number; embeddedCredential: boolean } {
  const original = readFileSync(path, 'utf8');
  let settings: Record<string, unknown>;
  try {
    const parsed = JSON.parse(original);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    settings = parsed as Record<string, unknown>;
  } catch {
    throw new Error('claude-settings-malformed');
  }
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { removed: 0, embeddedCredential: false };
  let removed = 0;
  let embeddedCredential = false;
  for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue;
    const filtered = entries.filter((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
      const commands = Array.isArray((entry as Record<string, unknown>).hooks)
        ? ((entry as Record<string, unknown>).hooks as unknown[]).flatMap((hook) => {
            if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return [];
            const command = (hook as Record<string, unknown>).command;
            return typeof command === 'string' ? [command] : [];
          })
        : [];
      const ours = commands.some((command) => command.includes(CLAUDE_HOOK_LEGACY_MARKER));
      if (ours) {
        removed += 1;
        if (commands.some((command) => /(?:COSYNCING_TOKEN\s*=|x-cosyncing-token\s*[:=])/i.test(command))) embeddedCredential = true;
      }
      return !ours;
    });
    if (filtered.length > 0) (hooks as Record<string, unknown>)[event] = filtered;
    else delete (hooks as Record<string, unknown>)[event];
  }
  if (removed > 0) atomicWriteOwnerOnly(path, `${JSON.stringify(settings, null, 2)}\n`, { preserveMode: true });
  return { removed, embeddedCredential };
}

function verifiedPathBackup(home: string, item: InstalledResourceRecord): Uint8Array {
  const backupPath = item.ownership.backupPath;
  if (!backupPath) throw new Error('path-entry-backup-missing');
  if (!item.ownership.originalSha256) throw new Error('path-entry-original-hash-missing');
  const backup = resolve(backupPath);
  const backupRoot = `${resolve(join(home, 'backups'))}${sep}`;
  if (!backup.startsWith(backupRoot)) throw new Error('path-entry-backup-outside-root');
  assertNoSymlinkComponents(backup);
  const stat = lstatSync(backup);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (stat.isSymbolicLink() || !stat.isFile() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error('path-entry-backup-unsafe');
  }
  const bytes = readFileSync(backup);
  if (sha256(bytes) !== item.ownership.originalSha256) {
    throw new Error('path-entry-backup-drift');
  }
  return bytes;
}

/**
 * Does setup consider omp supported? Asked through the adapter's own
 * `diagnoseSetup` — the entry point doctor calls — and answered with
 * `agentStateFromChecks`, the derivation setup applies to that same result.
 *
 * Repair cannot afford a full doctor report and does not need one: it wants the
 * state of a single agent. What it must not do is invent a cheaper test that
 * disagrees with setup, since disagreeing with setup is the whole defect.
 * A probe that throws answers `false`, which preserves the repair rather than
 * blocking it on a failure to ask.
 */
async function ompAgentSupported(
  env: LifecycleEnvironment,
  injected?: (context: SetupDiagnosisContext) => Promise<AgentSetupDiagnosis>,
): Promise<boolean> {
  const diagnose = injected
    ?? shippedAdapters().find((candidate) => candidate.id === 'omp')?.diagnoseSetup;
  if (!diagnose) return false;
  try {
    const diagnosis = await diagnose(env.agentContext);
    return agentStateFromChecks('omp', diagnosis.checks) === 'supported';
  } catch {
    return false;
  }
}

export async function inspectRepair(options: LifecycleBaseOptions): Promise<RepairPlan> {
  const env = await environment(options);
  const actions: RepairPlan['actions'] = [];
  const blockers: RepairPlan['blockers'] = [];
  const warnings: RepairPlan['warnings'] = [];
  const layout = durableStateLayout({ stateRoot: env.home, cacheRoot: env.cacheRoot });
  const inspections = inspectDurableSchemas(layout);
  const migrationPlan = planDurableStateMigrations(layout);
  for (const blocker of migrationPlan.blockers) {
    const inspection = inspections.find((store) => store.id === blocker.store)!;
    if (inspection.permissionRepairable) {
      const spec = DURABLE_SCHEMA_REGISTRY.find((store) => store.id === blocker.store)!;
      actions.push({ id: `state.permissions.${spec.id}`, legacy: false,
        summary: `Restore owner-only permissions on \`${spec.relativePath}\` without changing its contents.` });
    } else {
      blockers.push({ detailCode: blocker.detailCode, summary: durableStateProblemSummary(inspection) });
    }
  }
  // A pending setup journal means an interrupted transaction still owns part of the machine. Repair
  // reconciles COMMITTED state and never consumes those journals, so proceeding would compare against a
  // half-applied installation and report "already matches declared state" while the transaction sits
  // unresolved. Setup owns its own recovery; say so instead of silently doing nothing.
  if (readSetupTransactionJournal(env.home)) {
    blockers.push({ detailCode: 'repair-setup-transaction-pending',
      summary: `An interrupted setup transaction is still pending. Rerun \`${PRODUCT_IDENTITY.primaryBinary} setup\`, which rolls it back before replanning.` });
  }
  // If the configuration or ledger itself has permission drift, first repair only the displayed
  // files. Never use unsafe install-state contents to authorize service or integration mutations.
  if (!env.install.committed || !env.config) {
    if (!env.install.committed && !inspections.find((store) => store.id === 'install')?.permissionRepairable
        && !blockers.some((blocker) => blocker.detailCode.startsWith('install-'))) {
      blockers.push({ detailCode: 'repair-installation-uncommitted', summary: 'Run setup before repair.' });
    }
    if (!env.config && !inspections.find((store) => store.id === 'config')?.permissionRepairable
        && !blockers.some((blocker) => blocker.detailCode.startsWith('config-'))) {
      blockers.push({ detailCode: 'repair-config-invalid', summary: '`config.json` is missing or invalid; run `cosy doctor` and restore a compatible backup or run `cosy setup`.' });
    }
    return { schemaVersion: 1, actions, blockers, warnings };
  }
  if (migrationPlan.steps.length > 0) {
    actions.push({ id: 'schema.migrate', summary: 'Back up both durable roots and apply the displayed backward-compatible schema migration.', legacy: false });
  }
  const assets = inspectRuntimeAssets();
  if (!assets.ok) blockers.push({ detailCode: 'repair-runtime-assets-invalid', summary: 'The packaged binary is missing a required embedded asset.' });
  if (env.config) {
    const broker = inspectBrokerToken(brokerTokenPath(env.home));
    const piCredential = inspectPiIntegration(piIntegrationPath(env.home));
    const ompCredential = inspectOmpIntegration(ompIntegrationPath(env.home));
    if (broker.status !== 'ok' || piCredential.status !== 'ok' || ompCredential.status !== 'ok'
        || (piCredential.status === 'ok' && readPiIntegration(piCredential.path).internalUrl !== env.config.broker.internalUrl)
        || (ompCredential.status === 'ok' && readOmpIntegration(ompCredential.path).internalUrl !== env.config.broker.internalUrl)) {
      actions.push({ id: 'credentials.reconcile', summary: 'Reconcile owner-only broker and integration-scoped credentials with the internal URL.', legacy: false });
    }
  }
  const pi = inspectPiBridgeOwnership(env.install, env.piAgentDir);
  if (pi.status === 'missing' && pi.receiptMatchesCurrentPackage) {
    actions.push({
      id: 'pi-bridge.install',
      summary: 'Restore the receipt-owned packaged Pi bridge.',
      legacy: false,
      precondition: piBridgeOwnershipPrecondition(pi),
    });
  } else if (pi.status === 'owned-stale') {
    actions.push({
      id: 'pi-bridge.refresh',
      summary: 'Refresh the receipt-owned Pi bridge to this build\'s packaged version.',
      legacy: false,
      precondition: piBridgeOwnershipPrecondition(pi),
    });
  } else if (pi.status === 'legacy-unreceipted') {
    actions.push({
      id: 'pi-bridge.replace-legacy',
      summary: 'Replace the marker-owned repo-era Pi bridge after explicit confirmation.',
      legacy: true,
      precondition: piBridgeOwnershipPrecondition(pi),
    });
  } else if (!['missing', 'owned-current'].includes(pi.status)) {
    warnings.push({
      detailCode: `pi-bridge-${pi.status}`,
      summary: 'Preserve the unknown, modified, unsafe, or incorrectly receipted Pi bridge.',
    });
  }
  const omp = inspectOmpBridgeOwnership(env.install, env.ompAgentDir);
  const ompMigration = inspectOmpBridgeTargetMigration(env.install, env.ompAgentDir);
  if (ompMigration.status === 'eligible') {
    // Blocking here tells the operator to run setup. That is only true advice if
    // setup would actually MOVE the bridge, and setup additionally requires the
    // omp agent to be `supported`. When it is not — omp uninstalled, below the
    // minimum version, or without a usable Bun runtime — setup plans nothing,
    // the migration stays eligible forever, and this blocker aborts every
    // unrelated repair for good, because one blocker fails the whole command.
    //
    // The probe costs a process spawn, which is why it is behind this branch
    // rather than in `environment()`: a changed agent directory is rare, and
    // every ordinary repair still pays nothing.
    if (await ompAgentSupported(env, options.ompSetupDiagnosis)) {
      blockers.push({
        detailCode: 'omp-bridge-move-requires-setup',
        summary: 'The configured omp agent directory changed; run cosyncing setup so its durable transaction can move the receipt-owned bridge and reconcile the service together.',
      });
    } else {
      warnings.push({
        detailCode: 'omp-bridge-move-awaits-omp',
        summary: 'The configured omp agent directory changed, but omp is not installed at a supported version with a usable runtime, so setup cannot move the receipt-owned bridge yet. The bridge is preserved and the rest of the repair proceeds.',
      });
    }
  } else if (omp.status === 'missing' && omp.receiptMatchesCurrentPackage) {
    actions.push({
      id: 'omp-bridge.install',
      summary: 'Restore the receipt-owned packaged omp bridge.',
      legacy: false,
      precondition: piBridgeOwnershipPrecondition(omp),
    });
  } else if (omp.status === 'owned-stale') {
    actions.push({
      id: 'omp-bridge.refresh',
      summary: 'Refresh the receipt-owned omp bridge to this build\'s packaged version.',
      legacy: false,
      precondition: piBridgeOwnershipPrecondition(omp),
    });
  } else if (omp.receipt && typeof omp.receipt.target === 'string'
      && resolve(omp.receipt.target) !== resolve(omp.bridge.path)) {
    blockers.push({
      detailCode: `omp-bridge-move-${ompMigration.status}`,
      summary: 'The configured omp agent directory changed, but the old receipt or new target cannot be migrated safely.',
    });
  } else if (!['missing', 'owned-current'].includes(omp.status)) {
    warnings.push({
      detailCode: `omp-bridge-${omp.status}`,
      summary: 'Preserve the unknown, modified, unsafe, or incorrectly receipted omp bridge.',
    });
  }

  for (const target of env.agentSkills) {
    const receipt = matchingAgentSkillReceipt(env, target);
    const ownedStale = agentSkillOwnedStale(env, target);
    const anyReceipt = env.install.committed ? resource(env.install.state, target.resourceId) : undefined;
    if (receipt && target.status === 'missing') {
      actions.push({
        id: `agent-skill.restore.${target.id}`,
        summary: `Restore the receipt-owned cosyncing skill in the ${target.id} discovery root.`,
        legacy: false,
      });
    } else if (ownedStale) {
      actions.push({
        id: `agent-skill.restore.${target.id}`,
        summary: `Refresh the packaged cosyncing skill to this build's version in the ${target.id} discovery root.`,
        legacy: false,
      });
    } else if (receipt && !['missing', 'owned'].includes(target.status)) {
      warnings.push({
        detailCode: `agent-skill-${target.id}-unowned-drift`,
        summary: `Preserve the modified or unsafe ${target.id} cosyncing skill.`,
      });
    } else if (anyReceipt && !receipt) {
      warnings.push({
        detailCode: `agent-skill-${target.id}-receipt-invalid`,
        summary: `Preserve the ${target.id} skill because its ownership receipt is invalid.`,
      });
    }
  }

  const claude = inspectLegacyClaudeHooks(env.claudeSettingsPath);
  if (claude.status === 'legacy-marker') actions.push({ id: 'claude-hooks.remove-legacy', summary: `Remove ${claude.entryCount} marker-owned Claude hook entries and preserve all unrelated settings.`, legacy: true });
  else if (claude.status === 'unreadable') warnings.push({ detailCode: 'claude-settings-unreadable', summary: 'Preserve unreadable Claude settings.' });

  if (env.provider) {
    const status = await env.provider.inspect();
    const serviceReceipt = env.install.committed
      && resourceOwnedAt(resource(env.install.state, serviceDefinitionResourceId(env.provider)), env.provider.definitionPath);
    if (status.definition !== 'current' || status.environment !== 'current' || status.enabled !== 'enabled') {
      if (serviceReceipt || (status.definition === 'missing' && status.environment === 'missing')) {
        actions.push({ id: 'service.reconcile', summary: `Reinstall the typed ${env.provider.id} definition and owner-only environment.`, legacy: false });
      } else {
        blockers.push({ detailCode: 'service-unowned-drift', summary: `The ${env.provider.id} files drifted without matching ownership evidence.` });
      }
    }
    if (status.active !== 'active') actions.push({ id: 'service.start', summary: `Start and verify the configured ${env.provider.id} service.`, legacy: false });
  }

  const legacyReceipt = env.install.committed
    ? resource(env.install.state, LEGACY_TAILSCALE_RESOURCE_ID)
    : undefined;
  if (hasLegacyConnectivityIntent(env.setupState) || legacyReceipt) {
    actions.push({
      id: 'legacy-connectivity.relinquish',
      summary: 'Leave the recorded external route unchanged and transfer its ownership to the operator.',
      legacy: false,
    });
  }
  const binaryReceipt = env.install.committed ? resource(env.install.state, 'broker-binary') : undefined;
  // The receipt names the installed home copy, not whatever binary is running this command, so repair and
  // status agree from either invocation path (the installed copy or an npm/alias launcher for it).
  const expectedBinary = installedBinaryPath(env.home);
  if (options.buildInfo.packaged && !binaryReceipt) {
    blockers.push({ detailCode: 'broker-binary-receipt-missing', summary: 'The packaged binary ownership receipt is missing.' });
  } else if (binaryReceipt) {
    if (binaryReceipt.kind !== 'binary' || !resourceOwnedAt(binaryReceipt, expectedBinary)) {
      blockers.push({ detailCode: 'broker-binary-receipt-invalid', summary: 'The installed binary receipt does not name the product binary.' });
    } else if (!existsSync(binaryReceipt.target)) {
      blockers.push({ detailCode: 'broker-binary-missing', summary: 'The receipt-owned product binary is missing.' });
    } else {
      try {
        assertNoSymlinkComponents(binaryReceipt.target, false);
        const stat = lstatSync(binaryReceipt.target);
        const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
        if (stat.isSymbolicLink() || !stat.isFile() || (uid !== undefined && stat.uid !== uid)) {
          throw new Error('broker-binary-unsafe');
        }
        const actual = sha256(readFileSync(binaryReceipt.target));
        if (binaryReceipt.ownership.installedSha256 && binaryReceipt.ownership.installedSha256 !== actual) {
          blockers.push({ detailCode: 'broker-binary-hash-drift', summary: 'The installed binary differs from its ownership receipt.' });
        } else if (!binaryReceipt.ownership.installedSha256) {
          actions.push({ id: 'receipt.binary-hash', summary: 'Record the current installed binary hash in the ownership receipt.', legacy: false });
        }
      } catch {
        blockers.push({ detailCode: 'broker-binary-unsafe', summary: 'The receipt-owned product binary is not a safe regular file.' });
      }
    }
  }
  return { schemaVersion: 1, actions, blockers, warnings };
}

function mergeResources(state: CommittedInstallState, incoming: readonly InstalledResourceRecord[]): CommittedInstallState {
  const resources = new Map(state.resources.map((item) => [item.id, item]));
  for (const item of incoming) resources.set(item.id, item);
  return { ...state, resources: [...resources.values()].sort((left, right) => left.id.localeCompare(right.id)) };
}

const PACKAGED_BRIDGE_ACTIONS = [
  'pi-bridge.install',
  'pi-bridge.refresh',
  'pi-bridge.replace-legacy',
  'omp-bridge.install',
  'omp-bridge.refresh',
] as const;
type PackagedBridgeAction = typeof PACKAGED_BRIDGE_ACTIONS[number];

function isPackagedBridgeAction(id: string): id is PackagedBridgeAction {
  return (PACKAGED_BRIDGE_ACTIONS as readonly string[]).includes(id);
}

/**
 * Write this build's packaged Pi or omp bridge for one repair action, and return the receipt to commit.
 *
 * Repair and the update-time refresh both go through here, so the refresh `cosy update` asks for is the
 * same step as `cosy repair`'s rather than a second copy of it. The ownership state the plan recorded is
 * re-read twice -- before the snapshot, and again inside the atomic replace -- so a file that changed after
 * planning is never written over. The snapshot goes on the caller's rollback list before anything is
 * written, and the receipt is returned rather than written: the caller commits the ledger once, after
 * every step it took has succeeded.
 */
function writePackagedBridge(options: {
  env: LifecycleEnvironment;
  actionId: PackagedBridgeAction;
  precondition: string | undefined;
  snapshots: FileSnapshot[];
  /** Runs after the snapshot and before the write. */
  beforeWrite?: (target: string) => void;
}): InstalledResourceRecord {
  const { env, actionId } = options;
  const omp = actionId.startsWith('omp-');
  const family = omp ? 'omp' : 'pi';
  const inspectReplacement = () => omp
    ? inspectOmpBridgeOwnership(inspectInstallState(env.home), env.ompAgentDir)
    : inspectPiBridgeOwnership(inspectInstallState(env.home), env.piAgentDir);
  const assertReplacementPrecondition = () => {
    const current = inspectReplacement();
    const allowed = actionId.endsWith('.install')
      ? current.status === 'missing' && current.receiptMatchesCurrentPackage
      : actionId.endsWith('.refresh')
        ? current.status === 'owned-stale'
        : current.status === 'legacy-unreceipted';
    if (!allowed || !options.precondition
        || piBridgeOwnershipPrecondition(current) !== options.precondition) {
      throw new Error(`${family}-bridge-repair-precondition-changed`);
    }
  };
  assertReplacementPrecondition();
  const target = inspectReplacement().bridge.path;
  options.snapshots.push(snapshot(target));
  options.beforeWrite?.(target);
  atomicWriteOwnerOnly(target, omp ? OMP_BRIDGE_EMBEDDED_SOURCE : PI_BRIDGE_EMBEDDED_SOURCE, {
    mode: 0o600,
    beforeReplace: assertReplacementPrecondition,
  });
  const written = omp ? inspectOmpBridgeAsset(env.ompAgentDir) : inspectPiBridgeAsset(env.piAgentDir);
  if (written.status !== 'owned') throw new Error(`${family}-bridge-repair-verify-failed`);
  return {
    id: omp ? 'omp-bridge' : 'pi-bridge',
    kind: 'agent-integration',
    target,
    ownership: {
      proof: 'package-hash',
      installedSha256: omp ? OMP_BRIDGE_EMBEDDED_SHA256 : PI_BRIDGE_EMBEDDED_SHA256,
    },
  };
}

export interface BridgeRefreshOutcome {
  status: 'refreshed' | 'current' | 'skipped' | 'refused' | 'failed';
  detailCode: string;
  summary: string;
  /** The receipt ids this run rewrote (`pi-bridge`, `omp-bridge`), in the order it wrote them. */
  refreshed: string[];
}

/**
 * Refresh the receipt-owned Pi and omp bridges to what THIS build ships, without a full repair.
 *
 * It exists for the reason `refreshClaudeMod` does. Each agent loads its bridge from a file setup copied
 * out of the build that ran it, `cosy update` swaps the binary without touching that file, and the OLD
 * process running the update cannot write the new bytes because the bridge embedded in it IS the old one.
 * So the update asks the NEW binary, and this is what the new binary runs.
 *
 * It is exactly repair's `pi-bridge.refresh` / `omp-bridge.refresh` step and nothing more: only a bridge
 * whose receipt proves the exact older bytes on disk (`owned-stale`) is rewritten. A missing, current,
 * unreceipted, edited, legacy or unsafe bridge is left as it is, for doctor to name and for setup or
 * repair to decide. A Pi or omp terminal that already loaded the old module keeps running it until it is
 * restarted or reloaded with `/reload`.
 */
export async function refreshPackagedBridges(options: LifecycleBaseOptions & {
  acquireLock?: (options: { command: InstallationMutation; home: string }) => InstallationLockHandle;
}): Promise<BridgeRefreshOutcome> {
  const home = options.home ?? setupStateHome();
  // Locked first and decided under the lock, like the mod refresh: the upgrade released its own lock
  // before spawning this child, and a decision taken before the lock describes a disk setup may be writing.
  const acquire = options.acquireLock ?? ((input) => acquireInstallationLock(input));
  let lock: InstallationLockHandle;
  try {
    lock = acquire({ command: 'bridge-refresh', home });
  } catch {
    return {
      status: 'refused',
      detailCode: 'bridge-refresh-lock-unavailable',
      summary: 'Another installation mutation is active or the lock is unsafe; the Pi and omp bridges were not refreshed.',
      refreshed: [],
    };
  }
  const snapshots: FileSnapshot[] = [];
  try {
    // An interrupted setup's recovery restores the bridge files it snapshotted, and would undo this.
    let pending = false;
    try {
      pending = readSetupTransactionJournal(home) !== undefined;
    } catch {
      pending = true;
    }
    if (pending) {
      return {
        status: 'refused',
        detailCode: 'bridge-refresh-setup-pending',
        summary: 'An interrupted setup is waiting to be rolled back; run `cosyncing setup`, which also refreshes the bridges.',
        refreshed: [],
      };
    }
    const env = await environment({ ...options, home });
    if (!env.install.committed) {
      return {
        status: 'skipped',
        detailCode: 'bridge-refresh-skipped-uncommitted',
        summary: 'No committed installation owns a bridge on this host; nothing was changed.',
        refreshed: [],
      };
    }
    const due: Array<{ id: PackagedBridgeAction; precondition: string }> = [];
    const pi = inspectPiBridgeOwnership(env.install, env.piAgentDir);
    if (pi.status === 'owned-stale') due.push({ id: 'pi-bridge.refresh', precondition: piBridgeOwnershipPrecondition(pi) });
    // `owned-stale` already requires the receipt to name this exact target, so an omp bridge whose agent
    // directory moved is never refreshed here: that is setup's migration to make.
    const omp = inspectOmpBridgeOwnership(env.install, env.ompAgentDir);
    if (omp.status === 'owned-stale') due.push({ id: 'omp-bridge.refresh', precondition: piBridgeOwnershipPrecondition(omp) });
    if (due.length === 0) {
      return {
        status: 'current',
        detailCode: 'bridge-refresh-current',
        summary: 'No receipt-owned Pi or omp bridge is behind this build; nothing was changed.',
        refreshed: [],
      };
    }
    let nextState = env.install.state;
    const refreshed: string[] = [];
    for (const step of due) {
      const receipt = writePackagedBridge({ env, actionId: step.id, precondition: step.precondition, snapshots });
      nextState = mergeResources(nextState, [receipt]);
      refreshed.push(receipt.id);
    }
    writeInstallState(nextState, env.home);
    const names = refreshed.map((id) => id === 'pi-bridge' ? 'Pi' : 'omp').join(' and ');
    return {
      status: 'refreshed',
      detailCode: 'bridge-refreshed',
      summary: `Refreshed the cosyncing ${names} bridge${refreshed.length > 1 ? 's' : ''} to ${options.buildInfo.version}.`,
      refreshed,
    };
  } catch {
    let restored = true;
    for (const item of [...snapshots].reverse()) {
      try { restore(item); } catch { restored = false; }
    }
    return restored
      ? {
          status: 'failed',
          detailCode: 'bridge-refresh-rolled-back',
          summary: 'The bridges could not be refreshed and were put back as they were; run `cosy repair`.',
          refreshed: [],
        }
      : {
          status: 'failed',
          detailCode: 'bridge-refresh-rollback-incomplete',
          summary: 'The bridge refresh failed and could not put every file back; run `cosy doctor`, then `cosy repair`.',
          refreshed: [],
        };
  } finally {
    lock.release();
  }
}

/**
 * Refresh cosyncing's Claude mod to what THIS build ships, without a full setup run.
 *
 * Why this exists as its own surface: the marketplace directory is a copy. Setup writes it from the
 * marketplace embedded in the running build, and Claude loads the plugin IN PLACE from that
 * directory. So after `cosy update` -- which swaps the binary and restarts the service, and never
 * touches the copy -- the broker is new and the mod in every open Claude terminal is still the old
 * code. Telling the operator to rerun setup would be true and useless at three in the morning, and
 * the upgrade cannot write the copy itself: it runs in the OLD process, whose embedded marketplace is
 * the OLD mod. So the upgrade asks the NEW binary to do it, which is what this is.
 *
 * It is narrow on purpose. It reconciles one directory and Claude's view of it, reads the same
 * ownership decision setup, doctor and uninstall read, and does no service, config, credential or
 * agent work at all. A mod that is declined, absent, unowned or not on offer is left exactly as it
 * is and said so.
 */
/**
 * The Claude adapter's own setup diagnosis, or nothing when it has no answer.
 *
 * Same reasoning as `ompAgentSupported`: a lifecycle command wants ONE agent's state and must not
 * invent a cheaper test that disagrees with setup's preflight. `undefined` is a real answer -- it is
 * what makes the mod's support verdict `missing-cli` rather than a guess about a version nobody read.
 */
async function claudeSetupDiagnosis(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis | undefined> {
  const diagnose = shippedAdapters().find((candidate) => candidate.id === 'claude')?.diagnoseSetup;
  if (!diagnose) return undefined;
  try {
    return await diagnose(context);
  } catch {
    return undefined;
  }
}

export async function refreshClaudeMod(options: {
  buildInfo: Readonly<BuildInfo>;
  home: string;
  context: SetupDiagnosisContext;
  runClaudeMod?: ClaudeModCommandRunner;
  acquireLock?: (options: { command: InstallationMutation; home: string }) => InstallationLockHandle;
  /** Managed Claude policy roots for a test. Production reads the platform's own. */
  claudePolicyRoots?: readonly string[];
  now?: () => Date;
}): Promise<{
  status: 'installed' | 'refreshed' | 'current' | 'skipped' | 'refused' | 'failed';
  detailCode: string;
  summary: string;
  /** What Claude did not finish, with the commands that finish it, when the refresh was put back. */
  outcome?: ClaudeModOutcomeRecord;
}> {
  // Locked FIRST, and decided under the lock. A decision taken before the lock describes a disk that a
  // setup holding the lock may be rewriting, and this writes a directory and the resource ledger. The
  // upgrade releases its own lock before spawning this child, which is why it can be taken here.
  const acquire = options.acquireLock ?? ((input) => acquireInstallationLock(input));
  let lock: InstallationLockHandle;
  try {
    lock = acquire({ command: 'claude-mod-refresh', home: options.home });
  } catch {
    return {
      status: 'refused',
      detailCode: 'claude-mod-refresh-lock-unavailable',
      summary: 'Another installation mutation is active or the lock is unsafe; the Claude mod was not refreshed.',
    };
  }
  try {
    // An interrupted setup owns the next step on this machine: its recovery reverses whatever it was
    // doing, the mod step included. A refresh on top of that journal would be reversed by it.
    let pending = false;
    try {
      pending = readSetupTransactionJournal(options.home) !== undefined;
    } catch {
      pending = true;
    }
    if (pending) {
      return {
        status: 'refused',
        detailCode: 'claude-mod-refresh-setup-pending',
        summary: 'An interrupted setup is waiting to be rolled back; run `cosyncing setup`, which also refreshes the Claude mod.',
      };
    }
    // The capability question comes from the Claude adapter's own diagnosis, exactly as repair asks
    // the omp adapter for its one agent rather than inventing a cheaper test. Two rules for one
    // verdict is how the upgrade path and setup would start to disagree about whether a host may have
    // the mod, and the disagreement would surface as a refresh that Claude then refuses to register.
    const diagnosis = await claudeSetupDiagnosis(options.context);
    const support = claudeModSupportFromDiagnosis(
      options.context,
      diagnosis ? [diagnosis] : [],
      options.claudePolicyRoots,
    );
    const install = inspectInstallState(options.home);
    const requested = readSetupState(options.home).claudeModRequested;
    const decision = decideClaudeModOwnership({
      install,
      support,
      stateHome: options.home,
      version: options.buildInfo.version,
      settingsPath: claudeUserSettingsPath(options.context.homeDir, options.context.env),
      requested,
    });
    if (!decision.support.supported) {
      return {
        status: 'skipped',
        detailCode: `claude-mod-refresh-skipped-${decision.support.skipReason ?? 'unsupported'}`,
        summary: 'The cosyncing Claude mod is not on offer on this host; nothing was changed.',
      };
    }
    if (decision.status === 'owned-current') {
      return {
        status: 'current',
        detailCode: 'claude-mod-refresh-current',
        summary: 'The cosyncing Claude mod is already this build\'s version.',
      };
    }
    const installing = requested === true && ['absent', 'removed-in-claude'].includes(decision.status);
    const refreshing = decision.status === 'owned-stale' && decision.settings.status === 'enabled';
    if (!installing && !refreshing) {
      const safeSkip = ['declined', 'disabled', 'absent', 'removed-in-claude'].includes(decision.status);
      return {
        status: 'skipped',
        detailCode: `claude-mod-refresh-skipped-${decision.status}`,
        summary: decision.status === 'disabled' ? 'The cosyncing Claude mod is switched off in Claude and was left alone.'
          : `The cosyncing Claude mod was left alone.${safeSkip ? '' : ' Run cosy doctor to reconcile ownership.'}`,
      };
    }

    // The same action setup runs, so a refresh is staged, journaled and put back exactly the way setup's
    // is: the previous copy is snapshotted into the transaction directory first, a Claude that refuses the
    // new one gets the old one back with its receipt untouched, and a refresh killed half-way is rolled
    // back by the next `cosyncing setup` from the journal, old copy restored and Claude's entries alone.
    let outcome: ClaudeModOutcomeRecord | undefined;
    const action = createClaudeModSetupAction({
      home: options.home,
      ...(options.now ? { now: options.now } : {}),
      claudeMod: {
        intent: 'install',
        refreshing,
        marketplaceDir: decision.marketplaceDir,
        settingsPath: decision.settings.settingsPath,
        version: options.buildInfo.version,
        claudeBin: claudeModCommandBinary(options.context.env, options.context.resolveExecutable),
        env: options.context.env,
        socketPath: decision.socketPath,
        ...(decision.receipt ? { previousReceipt: decision.receipt } : {}),
        precondition: claudeModPlanPrecondition(decision.copy, decision.settings),
        ...(options.runClaudeMod ? { run: options.runClaudeMod } : {}),
        report: (record) => { outcome = record; },
      },
    });
    const ledger = installStatePath(options.home);
    const commitAction: SetupCommitAction = {
      // Setup's own commit id, with the same snapshot record shape, so setup's recovery rolls it back.
      id: 'install-state.commit',
      prepare: (context) => snapshotSetupFiles(context, 'install-state.commit', [ledger]),
      apply: (_context, resources) => {
        const receipt = resources.find((resource) => resource.id === CLAUDE_MOD_RESOURCE_ID);
        // A refresh Claude refused returns no receipt: the old copy is back, and so is the old receipt.
        if (!receipt) return;
        const current = inspectInstallState(options.home);
        if (!current.committed) throw new Error('claude-mod-refresh-ledger-uncommitted');
        writeInstallState({
          ...current.state,
          resources: [
            ...current.state.resources.filter((resource) => resource.id !== CLAUDE_MOD_RESOURCE_ID),
            receipt,
          ],
        }, options.home);
      },
      verify: () => inspectInstallState(options.home).committed,
      rollback: (_context, record) => { rollbackSetupFiles(record); },
    };
    const preconditionHash = createHash('sha256')
      .update(claudeModPlanPrecondition(decision.copy, decision.settings))
      .digest('hex');
    try {
      await executeSetupTransaction({
        home: options.home,
        plan: {
          schemaVersion: 1,
          id: `claude-mod-refresh-${preconditionHash.slice(0, 24)}`,
          preconditionHash,
          ...(install.committed && install.state.installationId
            ? { installationId: install.state.installationId }
            : {}),
          claudeModIntent: 'install',
          actions: [{
            id: 'claude-mod.marketplace',
            title: 'Refresh the cosyncing Claude mod',
            summary: `Refresh the cosyncing Claude mod at ${decision.marketplaceDir} to ${options.buildInfo.version}.`,
            reversible: true,
          }],
        },
        actions: [action],
        commitAction,
        verifyAll: () => true,
        ...(options.now ? { now: options.now } : {}),
      });
    } catch (error) {
      return {
        status: 'failed',
        detailCode: `claude-mod-refresh-failed-${error instanceof SetupTransactionError ? error.code : 'action-failed'}`,
        summary: 'The cosyncing Claude mod could not be refreshed and was put back as it was; rerun `cosyncing setup` for the full reconciliation.',
        ...(outcome ? { outcome } : {}),
      };
    }
    if (outcome) {
      return {
        status: 'failed',
        detailCode: outcome.detailCode,
        summary: `Claude did not accept the refreshed cosyncing Claude mod, so the previous copy stays in use. To finish: ${outcome.commands.join(' ; ')}`,
        outcome,
      };
    }
    return {
      status: installing ? 'installed' : 'refreshed',
      detailCode: installing ? 'claude-mod-installed' : 'claude-mod-refreshed',
      summary: `${installing ? 'Installed' : 'Refreshed'} the cosyncing Claude mod to ${options.buildInfo.version} in ${decision.marketplaceDir}.`,
    };
  } finally {
    lock.release();
  }
}

export async function runRepair(options: RepairOptions): Promise<LifecycleCommandResult> {
  const plan = options.expectedPlan ?? await inspectRepair(options);
  if (plan.blockers.length > 0) return commandResult('blocked', 1, plan.blockers[0]!.detailCode, plan.blockers[0]!.summary, { remaining: plan.blockers.map((item) => item.detailCode) });
  if (plan.actions.length === 0) {
    return plan.warnings.length
      ? commandResult('cleanup-required', 4, plan.warnings[0]!.detailCode, 'Repair found resources that cannot be changed safely.', { remaining: plan.warnings.map((item) => item.detailCode) })
      : commandResult('complete', 0, 'repair-noop', 'The owned installation already matches declared state.', { actions: [] });
  }
  if (!options.confirmed) return commandResult('cancelled', 2, 'repair-confirmation-required', 'Repair requires confirmation after displaying the mutation plan.');
  if (plan.actions.some((action) => action.legacy) && !options.allowLegacyIntegrations) {
    return commandResult('blocked', 2, 'legacy-integration-confirmation-required', 'Legacy marker evidence requires separate confirmation.');
  }
  if (plan.actions.every((action) => action.id.startsWith('state.permissions.'))) {
    const context = options.context ?? createSetupDiagnosisContext();
    const home = options.home ?? setupStateHome();
    const acquire = options.acquireLock ?? ((input) => acquireInstallationLock(input));
    let permissionLock: InstallationLockHandle;
    try { permissionLock = acquire({ command: 'repair', home }); }
    catch { return commandResult('blocked', 1, 'installation-lock-unavailable', 'Another installation mutation is active or the lock is unsafe.'); }
    const completed: string[] = [];
    try {
      if (!samePlan(plan, await inspectRepair(options))) return commandResult('blocked', 1, 'repair-plan-changed', 'Repair state changed after confirmation; inspect and confirm the new plan.');
      const layout = durableStateLayout({ stateRoot: home, cacheRoot: cacheRoot(options, context) });
      for (const action of plan.actions) {
        const spec = DURABLE_SCHEMA_REGISTRY.find((store) => action.id === `state.permissions.${store.id}`);
        if (!spec) throw new Error('permission-repair-store-invalid');
        repairDurableStatePermissions({ id: spec.id, path: durableSchemaPath(spec, layout) });
        completed.push(action.id);
      }
      return commandResult('complete', 0, 'repair-complete', 'Restored owner-only durable state permissions. Run `cosy doctor`, then retry `cosy update`.', { actions: completed });
    } catch (error) {
      return commandResult('failed', 1, 'permission-repair-failed', error instanceof Error ? error.message : 'Permission repair failed; rerun `cosy doctor`.', { actions: completed });
    } finally { permissionLock.release(); }
  }
  let env = await environment(options);
  if (!env.install.committed || !env.config) return commandResult('blocked', 1, 'repair-precondition-changed', 'Repair preconditions changed; rerun inspection.');
  const acquire = options.acquireLock ?? ((input) => acquireInstallationLock(input));
  let lock: InstallationLockHandle;
  try { lock = acquire({ command: 'repair', home: env.home }); }
  catch { return commandResult('blocked', 1, 'installation-lock-unavailable', 'Another installation mutation is active or the lock is unsafe.'); }
  const snapshots: FileSnapshot[] = [];
  const rollback: Array<() => Promise<void> | void> = [];
  const completed: string[] = [];
  let nextState = env.install.state;
  try {
    const lockedPlan = await inspectRepair(options);
    if (!samePlan(plan, lockedPlan)) {
      return commandResult('blocked', 1, 'repair-plan-changed', 'Repair state changed after confirmation; inspect and confirm the new plan.');
    }
    env = await environment(options);
    if (!env.install.committed || !env.config) {
      return commandResult('blocked', 1, 'repair-precondition-changed', 'Repair preconditions changed; rerun inspection.');
    }
    nextState = env.install.state;
    for (const action of plan.actions) {
      if (action.id.startsWith('state.permissions.')) {
        const spec = DURABLE_SCHEMA_REGISTRY.find((store) => action.id === `state.permissions.${store.id}`);
        if (!spec) throw new Error('permission-repair-store-invalid');
        const layout = durableStateLayout({ stateRoot: env.home, cacheRoot: env.cacheRoot });
        repairDurableStatePermissions({ id: spec.id, path: durableSchemaPath(spec, layout) });
      } else if (action.id === 'schema.migrate') {
        snapshots.push(
          snapshot(setupStatePath(env.home)),
          snapshot(brokerConfigPath(env.home)),
          snapshot(join(env.home, 'broker-instance.json')),
        );
        const migrationPlan = planDurableStateMigrations(durableStateLayout({ stateRoot: env.home, cacheRoot: env.cacheRoot }));
        const migrated = applyDurableStateMigrationsWithLockHeld({
          plan: migrationPlan,
          confirmed: true,
          stateRoot: env.home,
          cacheRoot: env.cacheRoot,
          now: options.now,
        });
        if (migrated.applied.length > 0 && migrated.backupPath) {
          nextState = {
            ...nextState,
            migrations: [
              ...nextState.migrations,
              ...migrationPlan.steps.map((step) => ({
                id: step.id,
                fromVersion: step.fromVersion,
                toVersion: step.toVersion,
                backupPath: migrated.backupPath!,
                appliedAt: (options.now?.() ?? new Date()).toISOString(),
              })),
            ],
          };
        }
      } else if (action.id === 'credentials.reconcile') {
        snapshots.push(snapshot(brokerTokenPath(env.home)), snapshot(piIntegrationPath(env.home)), snapshot(ompIntegrationPath(env.home)));
        ensureInstallationCredentials({ home: env.home, internalUrl: env.config.broker.internalUrl });
      } else if (isPackagedBridgeAction(action.id)) {
        const legacy = action.id === 'pi-bridge.replace-legacy';
        const internalUrl = env.config.broker.internalUrl;
        const lockedEnv = env;
        nextState = mergeResources(nextState, [writePackagedBridge({
          env: lockedEnv,
          actionId: action.id,
          precondition: action.precondition,
          snapshots,
          // A repo-era bridge may have carried the shared broker token inline, so replacing one rotates it.
          beforeWrite: (target) => {
            if (!legacy || !/(?:COSYNCING_TOKEN|x-cosyncing-token)/i.test(readFileSync(target, 'utf8'))) return;
            if (!snapshots.some((item) => item.path === brokerTokenPath(lockedEnv.home))) {
              snapshots.push(snapshot(brokerTokenPath(lockedEnv.home)));
            }
            ensureInstallationCredentials({ home: lockedEnv.home, internalUrl, rotateBrokerToken: true });
          },
        })]);
      } else if (action.id.startsWith('agent-skill.restore.')) {
        const targetId = action.id.slice('agent-skill.restore.'.length);
        const target = env.agentSkills.find((candidate) => candidate.id === targetId);
        const fresh = target ? inspectAgentSkill(target) : undefined;
        const restoreMissing = !!target && !!fresh
          && !!matchingAgentSkillReceipt(env, target) && fresh.status === 'missing';
        const refreshStale = !!fresh && fresh.status === 'drifted' && agentSkillOwnedStale(env, fresh);
        if (!target || (!restoreMissing && !refreshStale)) {
          throw new Error('agent-skill-repair-precondition-changed');
        }
        snapshots.push(snapshot(target.path));
        atomicWriteOwnerOnly(target.path, AGENT_SKILL_SOURCE, { mode: 0o600 });
        nextState = mergeResources(nextState, [{
          id: target.resourceId,
          kind: 'agent-integration',
          target: target.path,
          ownership: { proof: 'package-hash', installedSha256: AGENT_SKILL_SHA256 },
        }]);
      } else if (action.id === 'claude-hooks.remove-legacy') {
        snapshots.push(snapshot(env.claudeSettingsPath));
        const removed = removeLegacyClaudeEntries(env.claudeSettingsPath);
        if (removed.embeddedCredential) {
          if (!snapshots.some((item) => item.path === brokerTokenPath(env.home))) snapshots.push(snapshot(brokerTokenPath(env.home)));
          ensureInstallationCredentials({
            home: env.home,
            internalUrl: env.config.broker.internalUrl,
            rotateBrokerToken: true,
          });
        }
      } else if (action.id === 'service.reconcile') {
        if (!env.provider) throw new Error('service-provider-missing');
        const before = await env.provider.inspect();
        snapshots.push(snapshot(env.provider.definitionPath), snapshot(env.provider.environmentPath));
        rollback.push(async () => {
          await env.provider!.stop().catch(() => undefined);
          await env.provider!.uninstall().catch(() => undefined);
          restore(snapshots.find((item) => item.path === env.provider!.definitionPath)!);
          restore(snapshots.find((item) => item.path === env.provider!.environmentPath)!);
          await env.provider!.reloadDefinition();
          if (before.enabled === 'enabled') await env.provider!.setEnabled(true);
          if (before.active === 'active') await env.provider!.start();
        });
        await env.provider.stop();
        await env.provider.installDefinition();
        if (before.active === 'active') {
          await env.provider.start();
          // Neither provider's start verb means "the job is up": systemd's transition is still running and
          // launchd has only queued the spawn. Verifying on the next sample read the PRE-transition state
          // and threw away a reconcile that in fact succeeded — taking the rollback, and the drift the
          // operator ran repair to remove, with it.
          await awaitServiceState({ provider: env.provider, expected: 'active' });
        }
        nextState = mergeResources(nextState, [
          { id: serviceDefinitionResourceId(env.provider), kind: 'service', target: env.provider.definitionPath, ownership: { proof: 'package-hash', installedSha256: sha256(env.provider.expectedDefinition()) } },
          { id: 'service-environment', kind: 'environment-file', target: env.provider.environmentPath, ownership: { proof: 'package-hash', installedSha256: sha256(env.provider.expectedEnvironment()) } },
        ]);
      } else if (action.id === 'service.start') {
        if (!env.provider) throw new Error('service-provider-missing');
        const before = await env.provider.inspect();
        if (before.active !== 'active') {
          rollback.push(() => env.provider!.stop());
          await env.provider.start();
        }
      } else if (action.id === 'legacy-connectivity.relinquish') {
        snapshots.push(snapshot(setupStatePath(env.home)));
        writeSetupState(withoutLegacyConnectivityIntent(env.setupState), env.home);
        const relinquished = relinquishLegacyConnectivityReceipts(nextState.resources);
        nextState = {
          ...nextState,
          resources: relinquished.resources,
          legacyConnectivityMigration: {
            migratedAt: (options.now?.() ?? new Date()).toISOString(),
            preservedTargets: relinquished.migration.preservedTargets,
          },
        };
      } else if (action.id === 'receipt.binary-hash') {
        const binary = resource(nextState, 'broker-binary');
        if (!binary || !existsSync(binary.target)) throw new Error('broker-binary-missing');
        nextState = mergeResources(nextState, [{
          ...binary,
          ownership: { ...binary.ownership, installedSha256: sha256(readFileSync(binary.target)) },
        }]);
      }
      completed.push(action.id);
    }
    if (env.provider) {
      // Waited, not sampled: any action above may have just issued a lifecycle command, and `awaitServiceState`
      // returns immediately once the posture is already settled, so this costs a healthy host one probe.
      const serviceStatus = await awaitServiceState({ provider: env.provider, expected: 'active' });
      if (serviceStatus.active !== 'active' || serviceStatus.definition !== 'current' || serviceStatus.environment !== 'current') {
        throw new Error('service-repair-verify-failed');
      }
    }
    const piCredential = inspectPiIntegration(piIntegrationPath(env.home));
    if (piCredential.status !== 'ok' || readPiIntegration(piCredential.path).internalUrl !== env.config.broker.internalUrl) {
      throw new Error('pi-integration-repair-verify-failed');
    }
    const ompCredential = inspectOmpIntegration(ompIntegrationPath(env.home));
    if (ompCredential.status !== 'ok' || readOmpIntegration(ompCredential.path).internalUrl !== env.config.broker.internalUrl) {
      throw new Error('omp-integration-repair-verify-failed');
    }
    if (env.provider) {
      const brokerToken = inspectBrokerToken(brokerTokenPath(env.home));
      if (brokerToken.status !== 'ok') throw new Error('broker-health-credential-unavailable');
      const health = await awaitEndpointIdentity({
        context: env.context,
        url: env.config.broker.internalUrl,
        machine: env.config.broker.machineLabel,
        headers: {
          [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(brokerToken.path),
        },
        ...(options.serviceHealthAttempts !== undefined ? { attempts: options.serviceHealthAttempts } : {}),
      });
      if (health !== 'ready') throw new Error('broker-health-repair-verify-failed');
    }
    writeInstallState(nextState, env.home);
    if (plan.warnings.length > 0) {
      return commandResult('cleanup-required', 4, plan.warnings[0]!.detailCode, 'Owned resources were repaired, but unknown resources were preserved.', { actions: completed, remaining: plan.warnings.map((item) => item.detailCode) });
    }
    return commandResult('complete', 0, 'repair-complete', 'The declared installation and owned resources were reconciled.', { actions: completed });
  } catch {
    let complete = true;
    for (const undo of [...rollback].reverse()) {
      try { await undo(); } catch { complete = false; }
    }
    for (const item of [...snapshots].reverse()) {
      try { restore(item); } catch { complete = false; }
    }
    return complete
      ? commandResult('rolled-back', 3, 'repair-rolled-back', completed.some((id) => id.startsWith('state.permissions.'))
        ? 'Repair failed. Other completed file mutations were restored; owner-only permission repairs remain applied. Rerun `cosy doctor`.'
        : 'Repair failed and all completed file mutations were restored.', { actions: completed })
      : commandResult('cleanup-required', 4, 'repair-rollback-incomplete', 'Repair failed and manual cleanup remains.', { actions: completed });
  } finally {
    lock.release();
  }
}

function safeRemoveRegular(path: string, expectedSha256?: string): boolean {
  if (!existsSync(path)) return true;
  assertNoSymlinkComponents(path, false);
  const stat = lstatSync(path);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (stat.isSymbolicLink() || !stat.isFile() || (uid !== undefined && stat.uid !== uid)) return false;
  if (expectedSha256 && sha256(readFileSync(path)) !== expectedSha256) return false;
  unlinkSync(path);
  return true;
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveAlias(path: string): boolean {
  if (!lexists(path)) return true;
  assertNoSymlinkComponents(path, false);
  const stat = lstatSync(path);
  if (!stat.isSymbolicLink()) return false;
  if (readlinkSync(path) !== PRODUCT_IDENTITY.primaryBinary) return false;
  unlinkSync(path);
  return true;
}

/**
 * Directory names uninstall may remove once its own removal emptied them: the product-named leaf each
 * installer creates inside a SHARED discovery root, and the integration subdirectories of the state home.
 * `.cosyncing` is deliberately absent — the state home is durable state and survives every non-purge run.
 */
const OWNED_PRODUCT_DIRECTORY_NAMES: readonly string[] = [
  PRODUCT_IDENTITY.productName,
  `${PRODUCT_IDENTITY.productName}-bridge`,
];
const OWNED_STATE_HOME_DIRECTORY_NAMES: readonly string[] = ['bin', 'shell', 'service'];

/**
 * The directory that held a removed file, when removing it is ours to do. A file target is the only thing a
 * receipt names, so the directory is derived from it and never guessed: `<root>/skills/cosyncing/SKILL.md`
 * and `<pi>/extensions/cosyncing-bridge/index.ts` yield the product-named leaf, `<home>/bin/cosyncing` and
 * `<home>/shell/opencode-shim.sh` yield the state-home integration directory. Everything else yields nothing
 * — the shared discovery roots (`~/.claude/skills`, `~/.agents/skills`, `~/.pi/agent/extensions`), the rc
 * files' `$HOME`, `~/.config/systemd/user`, and the state home itself are other people's directories.
 */
function ownedDirectoryOf(home: string, fileTarget: string): string | undefined {
  if (!isAbsolute(fileTarget)) return undefined;
  const directory = resolve(dirname(fileTarget));
  const stateHome = resolve(home);
  if (directory === stateHome || directory === parse(directory).root) return undefined;
  if (OWNED_PRODUCT_DIRECTORY_NAMES.includes(basename(directory))) return directory;
  if (OWNED_STATE_HOME_DIRECTORY_NAMES.includes(basename(directory))
      && resolve(dirname(directory)) === stateHome) {
    return directory;
  }
  return undefined;
}

/**
 * Drop a product-owned directory the run itself emptied. A directory still holding anything is somebody
 * else's (a user's own skill, the optional Pi bridge `config.json`, a binary we did not install) and wins
 * outright, and every step is best effort: a leftover empty directory is untidy, never a reason to turn a
 * completed uninstall into a failure.
 */
function removeEmptyOwnedDirectory(directory: string): void {
  try {
    if (!existsSync(directory)) return;
    assertNoSymlinkComponents(directory, false);
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    if (readdirSync(directory).length > 0) return;
    rmdirSync(directory);
  } catch {
    // Best effort by design; see above.
  }
}

/**
 * Purge one durable root, optionally sparing one directory inside it and the path down to it.
 *
 * The spared directory exists for one case: on Windows the Bun running this uninstall lives in the state home
 * (`runtime/bun-<version>`), and Windows refuses to delete a running program. A plain recursive delete there
 * removed most of the home and then failed on `bun.exe`, leaving a broken half-home and `purge-data-incomplete`.
 * The spared chain is validated BEFORE anything is deleted; when it is not a real directory chain inside the
 * root, nothing is spared and the root goes whole. Returns whether something was spared.
 */
function safePurgeRoot(
  path: string,
  spare?: { components: readonly string[]; caseInsensitive: boolean },
): boolean {
  const absolute = resolve(path);
  if (!isAbsolute(absolute) || absolute === parse(absolute).root || absolute.length < 8) throw new Error('purge-root-unsafe');
  if (!existsSync(absolute)) return false;
  assertNoSymlinkComponents(absolute, false);
  const stat = lstatSync(absolute);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error('purge-root-unsafe');
  const spared = spare !== undefined && spare.components.length > 0 && spare.components.every((_component, index) => {
    try {
      const entry = lstatSync(join(absolute, ...spare.components.slice(0, index + 1)));
      return !entry.isSymbolicLink() && entry.isDirectory() && (uid === undefined || entry.uid === uid);
    } catch {
      return false;
    }
  });
  if (!spared) {
    rmSync(absolute, { recursive: true, force: false });
    return false;
  }
  const fold = (name: string): string => spare.caseInsensitive ? name.toLowerCase() : name;
  let directory = absolute;
  for (const component of spare.components) {
    for (const entry of readdirSync(directory)) {
      if (fold(entry) !== fold(component)) rmSync(join(directory, entry), { recursive: true, force: false });
    }
    directory = join(directory, component);
  }
  return true;
}

/**
 * The owned Bun runtimes a non-purge uninstall leaves where they are, and why. Computed identically when the
 * plan is shown and when it runs, so the confirmed plan and the executed one cannot disagree.
 *
 * - The one `COSYNCING_BUN_BIN` names: the operator chose it, so it is theirs to remove.
 * - On Windows, the one executing this uninstall: Windows refuses to delete a running program, so trying
 *   would only turn a finished uninstall into a failed one. POSIX unlinks a running executable safely.
 */
function keptBunRuntimes(
  env: LifecycleEnvironment,
  options: LifecycleBaseOptions,
  purgeData: boolean,
): Array<{ entry: string; detailCode: string; summary: string }> {
  const windows = env.context.platform === 'win32';
  const root = ownedBunRuntimeRoot(env.home);
  const kept: Array<{ entry: string; detailCode: string; summary: string }> = [];
  // A purge removes the whole confirmed state root, the operator's chosen runtime inside it included.
  const override = purgeData
    ? undefined
    : ownedBunRuntimeEntryOf(env.home, env.context.env[BUN_RUNTIME_OVERRIDE_VARIABLE], { caseInsensitive: windows });
  if (override) {
    kept.push({
      entry: override,
      detailCode: 'bun-runtime-override-preserved',
      summary: `The Bun runtime in ${join(root, override)} stays: ${BUN_RUNTIME_OVERRIDE_VARIABLE} names it, so it is yours to remove.`,
    });
  }
  const running = runningOwnedBunRuntime(env, options);
  if (running && running !== override) kept.push(runningBunRuntimeNotice(env.home, running));
  return kept;
}

/**
 * On Windows, the owned runtime directory holding the Bun that executes this uninstall. Undefined elsewhere:
 * POSIX unlinks a running executable safely, so there it is removed like any other.
 */
function runningOwnedBunRuntime(env: LifecycleEnvironment, options: LifecycleBaseOptions): string | undefined {
  if (env.context.platform !== 'win32') return undefined;
  return [options.runtimePath, process.execPath]
    .map((path) => ownedBunRuntimeEntryOf(env.home, path, { caseInsensitive: true }))
    .find((entry) => entry !== undefined);
}

function runningBunRuntimeNotice(home: string, entry: string): { entry: string; detailCode: string; summary: string } {
  return {
    entry,
    detailCode: 'bun-runtime-in-use-preserved',
    summary: `The Bun runtime in ${join(ownedBunRuntimeRoot(home), entry)} is running this uninstall, and Windows cannot `
      + 'delete a running program; delete that folder after this command exits.',
  };
}

function runningBunRuntimeLeftBehind(home: string, entry: string): string {
  return `the Bun runtime in ${join(ownedBunRuntimeRoot(home), entry)}, which is running this uninstall; `
    + 'delete that folder once this command exits';
}

export async function inspectUninstall(options: LifecycleBaseOptions & { purgeData: boolean }): Promise<UninstallPlan> {
  const env = await environment(options);
  const actions: UninstallPlan['actions'] = [];
  const warnings: UninstallPlan['warnings'] = [];
  // Both service files absent is not the same as service files we declined to
  // touch, and the omp-bridge warning below reports the difference.
  let serviceFilesAbsent = false;
  if (env.provider) {
    const status = await env.provider.inspect();
    const exactPackageFiles = status.definition === 'current' && status.environment === 'current';
    serviceFilesAbsent = status.definition === 'missing' && status.environment === 'missing';
    if (exactPackageFiles) actions.push({ id: 'service.remove', target: env.provider.definitionPath, legacy: false });
    else if (!serviceFilesAbsent) warnings.push({ detailCode: 'service-modified-preserved', summary: 'Modified or unreceipted service files will be preserved.' });
  }
  const serviceRemovalPlanned = !env.provider || actions.some((action) => action.id === 'service.remove');
  const legacyReceipt = env.install.committed
    ? resource(env.install.state, LEGACY_TAILSCALE_RESOURCE_ID)
    : undefined;
  if (legacyReceipt || hasLegacyConnectivityIntent(env.setupState)) {
    actions.push({
      id: 'legacy-connectivity.preserve',
      target: legacyReceipt?.target ?? 'previously configured external route',
      legacy: false,
    });
  }
  const pi = inspectPiBridgeOwnership(env.install, env.piAgentDir);
  if (pi.status === 'owned-current' || pi.status === 'owned-stale') {
    actions.push({
      id: 'pi-bridge.remove',
      target: pi.bridge.path,
      legacy: false,
      precondition: piBridgeOwnershipPrecondition(pi),
    });
  } else if (pi.status === 'legacy-unreceipted') {
    actions.push({
      id: 'pi-bridge.remove-legacy',
      target: pi.bridge.path,
      legacy: true,
      precondition: piBridgeOwnershipPrecondition(pi),
    });
  } else if (pi.status !== 'missing') {
    warnings.push({
      detailCode: `pi-bridge-${pi.status}-preserved`,
      summary: 'The modified, unsafe, or incorrectly receipted Pi bridge will be preserved.',
    });
  }
  const omp = inspectOmpBridgeOwnership(env.install, env.ompAgentDir);
  const ompReceiptTarget = inspectOmpBridgeReceiptTarget(env.install);
  // The Claude mod, decided from the receipt and the disk. The host-capability question is deliberately
  // NOT asked here: a machine where Claude has since been uninstalled still has cosyncing's marketplace
  // directory in its state home, and an "unsupported host" verdict must not become a reason to leave
  // our own files behind.
  const claudeMod = decideClaudeModOwnership({
    install: env.install,
    support: { supported: true, minimumVersion: CLAUDE_MOD_MIN_VERSION },
    stateHome: env.home,
    version: env.claudeModVersion,
    settingsPath: env.claudeSettingsPath,
  });
  // Only the receipt decides. Either it proves the bytes on disk, or the bytes are already gone and the
  // receipt is all that is left; either way the directory and the receipt are cosyncing's to take back,
  // whatever Claude's settings currently say about the mod (switched off, removed inside Claude, or on).
  if (claudeModRemovable(claudeMod)) {
    actions.push({
      id: 'claude-mod.remove',
      target: claudeMod.receipt?.target ?? claudeMod.marketplaceDir,
      legacy: false,
      precondition: claudeModPlanPrecondition(claudeMod.copy, claudeMod.settings),
    });
  } else if (claudeMod.copy.status !== 'missing') {
    // Something is in the directory and the receipt does not prove it is ours. Uninstall says so and
    // leaves it, exactly as it does for a bridge it cannot prove.
    warnings.push({
      detailCode: `claude-mod-${claudeMod.status}-preserved`,
      summary: 'The Claude mod marketplace directory cosyncing cannot prove it owns will be preserved.',
    });
  }
  if (serviceRemovalPlanned
      && (ompReceiptTarget.status === 'owned' || ompReceiptTarget.status === 'missing')) {
    actions.push({
      id: 'omp-bridge.remove',
      target: ompReceiptTarget.target!,
      legacy: false,
      precondition: ompBridgeReceiptTargetPrecondition(ompReceiptTarget),
    });
  } else if (!serviceRemovalPlanned
      && (ompReceiptTarget.status === 'owned' || ompReceiptTarget.status === 'missing')) {
    warnings.push({
      detailCode: 'omp-bridge-service-preserved',
      // "Could not be removed safely" is true of a MODIFIED service and false of
      // an absent one. `serviceRemovalPlanned` is false for both, so the single
      // message claimed a durable service had resisted removal on hosts where
      // the unit file and environment were simply not there.
      summary: serviceFilesAbsent
        ? 'The receipt-owned omp bridge is preserved because its durable service files are already absent, so uninstall has no service transaction to remove it alongside.'
        : 'The receipt-owned omp bridge is preserved because the durable service could not be removed safely.',
    });
  } else if (ompReceiptTarget.status !== 'not-installed' || omp.status !== 'missing') {
    warnings.push({
      detailCode: `omp-bridge-${ompReceiptTarget.status === 'not-installed' ? omp.status : ompReceiptTarget.status}-preserved`,
      summary: 'The modified, unsafe, or incorrectly receipted omp bridge will be preserved.',
    });
  }
  for (const target of env.agentSkills) {
    const receipt = matchingAgentSkillReceipt(env, target);
    const anyReceipt = env.install.committed ? resource(env.install.state, target.resourceId) : undefined;
    if (receipt && target.status === 'owned') {
      actions.push({ id: `agent-skill.remove.${target.id}`, target: target.path, legacy: false });
    } else if (receipt && !['missing', 'owned'].includes(target.status)) {
      warnings.push({
        detailCode: `agent-skill-${target.id}-modified-preserved`,
        summary: `The modified or unsafe ${target.id} cosyncing skill will be preserved.`,
      });
    } else if (anyReceipt && !receipt) {
      warnings.push({
        detailCode: `agent-skill-${target.id}-receipt-invalid`,
        summary: `The ${target.id} skill has an invalid ownership receipt and will be preserved.`,
      });
    }
  }
  const claude = inspectLegacyClaudeHooks(env.claudeSettingsPath);
  if (claude.status === 'legacy-marker') actions.push({ id: 'claude-hooks.remove-legacy', target: env.claudeSettingsPath, legacy: true });
  else if (claude.status === 'unreadable') warnings.push({ detailCode: 'claude-settings-unreadable-preserved', summary: 'Unreadable Claude settings will be preserved.' });
  if (env.install.committed) {
    for (const item of env.install.state.resources) {
      if (item.id === DESKTOP_HELPER_RESOURCE_ID) {
        if (item.target === desktopBridgePaths(env.home).root
            && item.ownership.marker === 'cosyncing:desktop-helper:v1'
            && desktopBridgeIsOwned(env.home, item.ownership.installedSha256)) {
          actions.push({ id: 'desktop-helper.remove', target: item.target, legacy: false });
        } else {
          warnings.push({ detailCode: 'desktop-helper-preserved', summary: 'The desktop update helper changed and will be preserved.' });
        }
      } else if (item.id === 'broker-alias') {
        const expected = join(env.home, 'bin', PRODUCT_IDENTITY.aliasBinary);
        let liveAliasMatches = !lexists(item.target);
        if (!liveAliasMatches) {
          try {
            assertNoSymlinkComponents(item.target, false);
            liveAliasMatches = lstatSync(item.target).isSymbolicLink()
              && readlinkSync(item.target) === PRODUCT_IDENTITY.primaryBinary;
          } catch {
            liveAliasMatches = false;
          }
        }
        if (item.kind === 'alias' && resolve(item.target) === resolve(expected) && liveAliasMatches) {
          actions.push({ id: 'binary.alias-remove', target: item.target, legacy: false });
        } else {
          warnings.push({ detailCode: 'broker-alias-receipt-invalid', summary: 'An invalid binary-alias receipt will be preserved.' });
        }
      }
      // The receipt-owned home copy setup's bootstrap copy created (and upgrade later swapped). Removing it is
      // a genuine removal, not a preserve-with-warning: it lives inside the owner-only state home, its receipt
      // measures it, and the acquisition artifact it was copied from is a separate, untouched file.
      else if (item.id === 'broker-binary' || item.id === 'broker-binary-previous') {
        const expected = item.id === 'broker-binary'
          ? installedBinaryPath(env.home)
          : join(env.home, 'bin', `${PRODUCT_IDENTITY.primaryBinary}.previous`);
        let liveBinaryMatches = !existsSync(item.target);
        if (!liveBinaryMatches) {
          try {
            assertNoSymlinkComponents(item.target, false);
            const stat = lstatSync(item.target);
            const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
            liveBinaryMatches = !stat.isSymbolicLink() && stat.isFile()
              && (uid === undefined || stat.uid === uid)
              && validSha256(item.ownership.installedSha256)
              && sha256(readFileSync(item.target)) === item.ownership.installedSha256;
          } catch {
            liveBinaryMatches = false;
          }
        }
        if (item.kind === 'binary' && resolve(item.target) === resolve(expected)
            && validSha256(item.ownership.installedSha256) && liveBinaryMatches) {
          actions.push({ id: `binary.remove.${item.id}`, target: item.target, legacy: false });
        } else {
          warnings.push({ detailCode: `${item.id}-receipt-invalid`, summary: 'An invalid binary receipt will be preserved.' });
        }
      }
      else if (item.id === OPENCODE_SHIM_RESOURCE_ID) {
        // R1 shim script: a DEDICATED id-based branch, keyed on the resource id, that owns this receipt so it
        // never flows through the generic path-entry branch below. It validates the receipt target === the
        // resolved shim path EXACTLY and removes the file ONLY when it still hashes to what the RECEIPT records
        // installing — which may be a PREVIOUS package version, so a shim written by an older build still
        // removes cleanly (mirrors binary.remove). There is no pathWithin($HOME) guard, so a custom
        // COSYNCING_HOME outside $HOME removes cleanly too. A user-edited (hash != receipt), absent, or
        // structurally-unsafe script is preserved.
        try {
          const expected = opencodeShimShellPath(env.home);
          if (item.kind !== 'path-entry' || resolve(item.target) !== resolve(expected)
              || !validSha256(item.ownership.installedSha256)) {
            throw new Error('opencode-shim-receipt-invalid');
          }
          // User deleted it: preserve the receipt as honest remaining evidence rather than claim a clean removal.
          if (!existsSync(item.target)) continue;
          if (opencodeShimActualSha256(item.target) !== item.ownership.installedSha256) throw new Error('opencode-shim-drift');
          actions.push({ id: 'opencode-shim.remove', target: item.target, legacy: false });
        } catch {
          warnings.push({ detailCode: 'opencode-shim-preserved', summary: 'A modified, mismatched, or unrecognized cosyncing opencode shim script will be preserved.' });
        }
      }
      else if (item.kind === 'path-entry') {
        try {
          if (!pathWithin(env.context.homeDir, item.target)) throw new Error('path-entry-outside-home');
          if (!existsSync(item.target)) continue;
          const current = lstatSync(item.target);
          if (current.isSymbolicLink() || !current.isFile()
              || !validSha256(item.ownership.installedSha256)
              || sha256(readFileSync(item.target)) !== item.ownership.installedSha256) {
            throw new Error('path-entry-drift');
          }
          if (item.ownership.backupPath) {
            verifiedPathBackup(env.home, item);
            actions.push({ id: 'path-entry.restore', target: item.target, legacy: false });
          } else if (!item.ownership.originalSha256) {
            actions.push({ id: 'path-entry.remove', target: item.target, legacy: false });
          } else {
            throw new Error('path-entry-backup-missing');
          }
        } catch {
          warnings.push({ detailCode: 'path-entry-preserved', summary: 'The recorded PATH mutation changed or lacks a verified backup and will be preserved.' });
        }
      }
      else if (item.kind === 'shell-init-block') {
        // Excise the managed rc block ONLY when the receipt id is a KNOWN opencode-shim rc id AND its target is
        // the exact rc path that id maps to (fail closed on an unknown or mismatched receipt — never excise a
        // marker block from an arbitrary owned file), the file is a safe non-symlink, and the delimited region
        // is exactly what setup would write now (owned) for the resolved shim path + port. A block the user
        // edited/removed, a symlinked rc file, or a drifted/unknown receipt is preserved-and-warned; a
        // whole-file restore would be wrong because later unrelated edits must survive.
        const rcCandidate = opencodeShimRcCandidates(env.context).find((candidate) => candidate.resourceId === item.id);
        const shimPath = opencodeShimShellPath(env.home);
        const port = opencodeShimPort(env.context.env.OPENCODE_URL);
        const host = opencodeShimHost(env.context.env.OPENCODE_URL);
        const rc = inspectRcFile(item.target, shimPath, port, host);
        // 'owned' (exact) or 'owned-stale' (a drifted port/host or older format still unmistakably ours) are
        // both excised — exciseRcBlock removes the marker region regardless of the pinned values inside it.
        if (rcCandidate && resolve(rcCandidate.path) === resolve(item.target)
            && rc.status === 'present' && (rc.blockState === 'owned' || rc.blockState === 'owned-stale')
            && item.ownership.proof === 'receipt' && item.ownership.marker === OPENCODE_SHIM_BLOCK_BEGIN) {
          actions.push({ id: `shell-init-block.excise.${item.id}`, target: item.target, legacy: false });
        } else {
          warnings.push({ detailCode: `${item.id}-preserved`, summary: 'A modified, removed, unknown, or mismatched cosyncing opencode shell block will be preserved.' });
        }
      }
      else if (!KNOWN_INSTALL_RESOURCE_IDS.has(item.id)) {
        warnings.push({ detailCode: `resource-${item.id}-preserved`, summary: 'An unknown receipt resource will be preserved.' });
      }
    }
  }
  const advisories: UninstallPlan['advisories'] = [];

  // Codex daemon (best-effort, read-only). Terminal `codex resume --remote` sessions live inside the managed
  // app-server daemon, which outlives both the broker and the sync flag: once started it keeps running until
  // stopped, so uninstall probes and cleans up regardless of the current codexSyncEnabled value. A stop is
  // planned only when ownership is PROVEN — `startedByBroker` recorded AND the recorded control-socket
  // fingerprint still matches the live socket — so a replacement daemon started after the broker's daemon
  // died (or any daemon we cannot prove) is never stopped.
  const codexProbe = await (options.codexDaemonProbe ?? (() => defaultCodexDaemonProbe(env.context)))();
  const codexOwnership = readCodexDaemonOwnership(env.home);
  const codexOwned = codexOwnership?.startedByBroker === true;
  const codexOwnershipProven = codexOwned
    && codexDaemonSocketFingerprintMatches(codexOwnership?.socket, codexProbe.socketFingerprint);
  if (!codexProbe.binaryAvailable) {
    if (codexOwned) {
      advisories.push({
        detailCode: 'codex-daemon-preserved',
        summary: "The Codex CLI is unavailable, so the cosyncing-started app-server daemon cannot be stopped and is left running; open sessions remain resumable with 'codex resume'.",
      });
    }
  } else if (codexOwnershipProven) {
    actions.push({ id: 'codex-daemon.stop', target: 'codex-app-server-daemon', legacy: false });
    if (codexProbe.running) {
      advisories.push({
        detailCode: 'codex-daemon-sessions-disconnect',
        summary: typeof codexProbe.loadedThreadCount === 'number'
          ? `${codexProbe.loadedThreadCount} open synced Codex session(s) will be disconnected when the daemon stops — they remain resumable with 'codex resume'.`
          : `Open synced Codex sessions will be disconnected when the daemon stops — they remain resumable with 'codex resume'.`,
      });
    }
  } else if (codexProbe.running) {
    advisories.push(codexOwned
      ? {
          detailCode: 'codex-daemon-replaced-preserved',
          summary: 'The running Codex app-server daemon cannot be proven to be the instance cosyncing started; it will be left running.',
        }
      : {
          detailCode: 'codex-daemon-preexisting-preserved',
          summary: 'The Codex app-server daemon was not started by cosyncing and will be left running.',
        });
  } else if (codexOwned) {
    advisories.push({
      detailCode: 'codex-daemon-not-running',
      summary: 'The cosyncing-started Codex app-server daemon is no longer running; nothing needs to be stopped.',
    });
  }

  // External agent hosts (`kimi web`, `dsh web`). Same rule as the Codex daemon
  // and for the same reason: a host cosyncing STARTED is cosyncing's to stop, and
  // one the operator started is not. Uninstall runs outside the broker, so the
  // ownership records are the only list of hosts there is — see
  // `listManagedHostOwnerships`. The record files themselves are durable state
  // and survive a non-purge uninstall, which is deliberate: a re-install can
  // still prove ownership of a host this run could not stop.
  const managedHostEffects = options.managedHostEffects ?? defaultManagedHostEffects();
  for (const record of listManagedHostOwnerships(env.home)) {
    const location = locateRecordedManagedHost(record, managedHostEffects);
    const live = location.state === 'identified'
      ? managedHostEffects.liveProcess(location.pid)
      : managedHostEffects.liveProcess(record.pid);
    const verdict = location.state === 'unknown'
      ? 'indeterminate'
      : classifyManagedHost(record, live, record.identityKey);
    if (verdict === 'owned') {
      actions.push({ id: 'managed-host.stop', target: `${record.agent}-external-host`, legacy: false });
      advisories.push({
        detailCode: 'managed-host-sessions-disconnect',
        summary: `The ${record.agent} host cosyncing started will be stopped; its sessions remain on disk and reopen when the host is started again.`,
      });
    } else if (verdict === 'absent') {
      advisories.push({
        detailCode: 'managed-host-not-running',
        summary: `The ${record.agent} host cosyncing started is no longer running; nothing needs to be stopped.`,
      });
    } else {
      advisories.push({
        detailCode: 'managed-host-preserved',
        summary: `The running ${record.agent} host cannot be proven to be the one cosyncing started; it will be left running.`,
      });
    }
  }

  // Tokdash: reverse a setup-provisioned instance and NOTHING else. The record only exists when setup ran
  // `pipx install tokdash` and/or `tokdash setup`; an instance that was already running when setup asked is
  // reused and leaves no record, so it is never removed here. Reversal is Tokdash's own `uninstall`, which
  // is the exact inverse of the `setup` that created its service.
  const tokdashOwned = readTokdashOwnership(env.home);
  if (tokdashOwned) {
    if (env.context.resolveExecutable(TOKDASH_PACKAGE)) {
      actions.push({ id: 'tokdash.remove', target: TOKDASH_PACKAGE, legacy: false });
    } else {
      advisories.push({
        detailCode: 'tokdash-command-missing-preserved',
        summary: 'The tokdash command is no longer on PATH, so the Tokdash instance cosyncing installed cannot be removed automatically.',
      });
    }
  }

  // OpenCode: stopping the owned service also tears down the broker-managed `opencode serve` child, which
  // disconnects synced OpenCode terminal TUIs (resumable by reopening `opencode`).
  if (actions.some((item) => item.id === 'service.remove')) {
    advisories.push({
      detailCode: 'opencode-serve-disconnect',
      summary: "Stopping the owned service also stops the broker-managed 'opencode serve', disconnecting synced OpenCode terminal sessions; they remain resumable by reopening 'opencode'.",
    });
  }

  // Acquisition artifact: uninstall removes the receipt-owned installed copy under the state home, but it
  // never touches the package the binary was acquired from. When this command is running from something
  // OTHER than the installed copy (an `npm i -g` launcher, or the alias), say so — otherwise `cosyncing`
  // still resolves on PATH after a clean uninstall and looks like a failed removal.
  if (options.buildInfo.packaged
      && actions.some((item) => item.id === 'binary.remove.broker-binary')
      && resolve(options.executablePath) !== resolve(installedBinaryPath(env.home))) {
    advisories.push({
      detailCode: 'acquisition-package-preserved',
      summary: `The installed binary at ${installedBinaryPath(env.home)} will be removed, but the package it `
        + `was installed from is preserved; remove that separately (for example \`npm uninstall -g `
        + `${PRODUCT_IDENTITY.productName}\`) or \`${PRODUCT_IDENTITY.primaryBinary}\` stays on PATH.`,
    });
  }

  // Pi: removing the bridge drops the app link for any live bridged session; the terminal session continues.
  if (actions.some((item) => item.id === 'pi-bridge.remove' || item.id === 'pi-bridge.remove-legacy')) {
    advisories.push({
      detailCode: 'pi-bridge-sessions-disconnect',
      summary: 'Removing the Pi bridge drops the app link for any live bridged session; the terminal session itself continues uninterrupted.',
    });
  }
  if (actions.some((item) => item.id === 'omp-bridge.remove')) {
    advisories.push({
      detailCode: 'omp-bridge-sessions-disconnect',
      summary: 'Removing the omp bridge drops the app link for any live bridged session; the terminal session itself continues uninterrupted.',
    });
  }

  // Bun runtimes: the versioned runtimes installers and `cosy update` placed in `<home>/runtime`, and only
  // those. Planned LAST, so every step above still has the runtime it may run under. A Bun anywhere else --
  // `$BUN_INSTALL/bin/bun` from older installers, or the operator's own -- has no receipt and is never named.
  const runtimesReceipt = env.install.committed ? resource(env.install.state, BUN_RUNTIMES_RESOURCE_ID) : undefined;
  if (runtimesReceipt) {
    const root = ownedBunRuntimeRoot(env.home);
    const runtimes = inspectOwnedBunRuntimes(env.home);
    if (!validBunRuntimesReceipt(env.home, runtimesReceipt)) {
      warnings.push({ detailCode: 'bun-runtimes-receipt-invalid', summary: 'An invalid Bun runtime receipt will be preserved.' });
    } else if (runtimes.status === 'unsafe') {
      warnings.push({
        detailCode: 'bun-runtimes-unsafe-preserved',
        summary: `${root} is not a plain directory this user owns, so the Bun runtimes in it will be preserved.`,
      });
    } else {
      actions.push({ id: 'bun-runtimes.remove', target: root, legacy: false });
      for (const kept of keptBunRuntimes(env, options, options.purgeData)) advisories.push({ detailCode: kept.detailCode, summary: kept.summary });
      if (runtimes.status === 'present' && runtimes.foreign.length > 0) {
        advisories.push({
          detailCode: 'bun-runtimes-foreign-preserved',
          summary: `${root} also holds ${runtimes.foreign.join(', ')}, which cosyncing did not place; ${runtimes.foreign.length === 1 ? 'it stays' : 'they stay'}.`,
        });
      }
    }
  }

  // A purge spares the Windows runtime running it whether or not a receipt names the directory it sits in.
  const runningRuntime = options.purgeData ? runningOwnedBunRuntime(env, options) : undefined;
  if (runningRuntime && !advisories.some((item) => item.detailCode === 'bun-runtime-in-use-preserved')) {
    const notice = runningBunRuntimeNotice(env.home, runningRuntime);
    advisories.push({ detailCode: notice.detailCode, summary: notice.summary });
  }

  return {
    schemaVersion: 1,
    actions: actions.filter((item, index) => actions.findIndex((candidate) => candidate.id === item.id && candidate.target === item.target) === index),
    warnings,
    advisories,
    purgeInventory: options.purgeData ? purgeDataInventory(durableStateLayout({ stateRoot: env.home, cacheRoot: env.cacheRoot })) : [],
  };
}

export async function runUninstall(options: UninstallOptions): Promise<LifecycleCommandResult> {
  const plan = options.expectedPlan ?? await inspectUninstall(options);
  if (!options.confirmed) return commandResult('cancelled', 2, 'uninstall-confirmation-required', 'Uninstall requires confirmation after displaying its ownership plan.');
  if (options.purgeData && !options.purgeConfirmed) return commandResult('blocked', 2, 'purge-data-confirmation-required', 'Purging both durable roots requires a separate confirmation.');
  if (plan.actions.some((action) => action.legacy) && !options.allowLegacyIntegrations) {
    return commandResult('blocked', 2, 'legacy-integration-confirmation-required', 'Legacy marker removal requires separate confirmation.');
  }
  let env = await environment(options);
  const acquire = options.acquireLock ?? ((input) => acquireInstallationLock(input));
  let lock: InstallationLockHandle;
  try { lock = acquire({ command: 'uninstall', home: env.home }); }
  catch { return commandResult('blocked', 1, 'installation-lock-unavailable', 'Another installation mutation is active or the lock is unsafe.'); }
  const completed: string[] = [];
  /**
   * What the run could not finish, in the words the operator acts on.
   *
   * Kept separate from `plan.warnings` because those are decided BEFORE anything is removed and are
   * re-read from the plan on every retry, while these are discovered mid-flight. A step that could
   * not be reversed is added here and printed in the summary, so a "complete" uninstall never
   * silently leave something behind.
   */
  const leftBehind: string[] = [];
  let claudeModLeftovers: LifecycleCommandResult['claudeModLeftovers'];
  let remaining = [...plan.warnings.map((warning) => warning.detailCode)];
  let retainedResources = env.install.committed ? [...env.install.state.resources] : [];
  try {
    const lockedPlan = await inspectUninstall(options);
    if (!samePlan(plan, lockedPlan)) {
      return commandResult('blocked', 1, 'uninstall-plan-changed', 'Uninstall state changed after confirmation; inspect and confirm the new plan.');
    }
    env = await environment(options);
    remaining = [...plan.warnings.map((warning) => warning.detailCode)];
    retainedResources = env.install.committed ? [...env.install.state.resources] : [];
    // Independent update tasks live outside the service folder. Sweep even if
    // the service itself is already absent; running/queued workers are preserved.
    if (process.platform === 'win32' && env.context.platform === 'win32') {
      try { new WindowsTaskSchedulerPowerShellBackend().cleanupUpdateTasks(); }
      catch {
        remaining.push('windows-update-task-cleanup-failed');
        leftBehind.push('stale Windows updater tasks; retry uninstall to remove them');
      }
    }
    for (const action of plan.actions) {
      try {
        if (action.id === 'desktop-helper.remove') {
          const resource = retainedResources.find((r) => r.id === DESKTOP_HELPER_RESOURCE_ID);
          removeDesktopBridge(env.home, resource?.ownership.installedSha256);
          retainedResources = retainedResources.filter((r) => r.id !== DESKTOP_HELPER_RESOURCE_ID);
        } else if (action.id === 'service.remove') {
          const current = await env.provider!.inspect();
          if (current.definition !== 'current' || current.environment !== 'current') {
            throw new Error('service-drift');
          }
          // STOP FIRST, and wait for it to be inactive. Removing a running service does not stop what it
          // started: on Windows the scheduler's delete removes the task definition and leaves the broker
          // it spawned alive, still holding the port and an open handle on every staged file — so the
          // file removal below then fails and uninstall reports cleanup-required, having half-removed the
          // install and stranded a broker serving from it. The rollback path in this same file has always
          // stopped before uninstalling; this one did not.
          await env.provider!.stop();
          const stopped = await awaitServiceState({ provider: env.provider!, expected: 'inactive' });
          if (stopped.active === 'active') throw new Error('service-stop-failed');
          await env.provider!.uninstall();
          const linger = resource(env.install.committed ? env.install.state : undefined, 'service-systemd-linger');
          if (linger && (await env.provider!.inspect()).lingering === 'enabled') await env.provider!.disableLingering();
          retainedResources = retainedResources.filter((item) => !SERVICE_RESOURCE_IDS.includes(item.id));
        } else if (action.id === 'legacy-connectivity.preserve') {
          writeSetupState(env.setupState, env.home);
          retainedResources = relinquishLegacyConnectivityReceipts(retainedResources).resources;
        } else if (action.id === 'pi-bridge.remove' || action.id === 'pi-bridge.remove-legacy') {
          const inspection = inspectPiBridgeOwnership(inspectInstallState(env.home), env.piAgentDir);
          const allowed = action.id.endsWith('legacy')
            ? inspection.status === 'legacy-unreceipted'
            : inspection.status === 'owned-current' || inspection.status === 'owned-stale';
          if (!allowed || !action.precondition
              || piBridgeOwnershipPrecondition(inspection) !== action.precondition) {
            throw new Error('pi-bridge-drift');
          }
          let expectedSha256 = inspection.bridge.actualSha256 ?? PI_BRIDGE_EMBEDDED_SHA256;
          if (inspection.status === 'legacy-unreceipted') {
            const legacyBytes = readFileSync(inspection.bridge.path);
            if (!legacyBytes.toString('utf8').includes(PI_BRIDGE_LEGACY_MARKER)) throw new Error('pi-bridge-drift');
            expectedSha256 = sha256(legacyBytes);
          }
          if (!safeRemoveRegular(inspection.bridge.path, expectedSha256)) throw new Error('pi-bridge-drift');
          retainedResources = retainedResources.filter((item) => item.id !== 'pi-bridge');
        } else if (action.id === 'claude-mod.remove') {
          // Re-decided under the lock, then reversed in the order that cannot strand anything.
          //
          // Claude's own uninstall runs FIRST and a refusal is fatal on purpose. If it fails and we delete
          // the directory anyway, Claude is left with a marketplace entry naming a path that no longer
          // exists, which is a broken Claude install attributed to an uninstall that reported success. So
          // the CLI gets the first chance to fail, and only our own directory goes afterwards.
          //
          // The one exception is a marketplace entry that is no longer ours (`foreign`): removing THAT
          // would remove someone else's marketplace, so the CLI is not asked, and the directory we did
          // write is taken back.
          const before = decideClaudeModOwnership({
            install: inspectInstallState(env.home),
            support: { supported: true, minimumVersion: CLAUDE_MOD_MIN_VERSION },
            stateHome: env.home,
            version: env.claudeModVersion,
            settingsPath: env.claudeSettingsPath,
          });
          if (!action.precondition
              || claudeModPlanPrecondition(before.copy, before.settings) !== action.precondition) {
            throw new Error('claude-mod-drift');
          }
          if (!claudeModRemovable(before)) throw new Error('claude-mod-drift');
          const reportLeftovers = (record: ClaudeModOutcomeRecord, why: string): void => {
            writeClaudeModOutcome(env.home, record);
            claudeModLeftovers = { detailCode: record.detailCode, commands: [...record.commands] };
            leftBehind.push(
              `the cosyncing Claude mod's two entries in Claude's own settings, because ${why}. `
              + `Finish by hand with ${record.commands.map((line) => `\`${line}\``).join(' then ')}.`,
            );
          };
          let keepDirectory = false;
          if (before.settings.status === 'foreign') {
            // Not ours any more: the CLI is not asked, and only the directory we wrote is taken back.
          } else if (claudeConfigDirIsRelative(env.claudeModEnv)) {
            // Claude would resolve the relative directory against wherever it was started, so a reversal
            // run from here could act on some other configuration and report success. cosyncing's own
            // side is taken back; Claude's is named, to be removed with the directory set absolutely.
            reportLeftovers(
              { ...claudeModFailureRecord({ operation: 'uninstall', failed: { outcome: 'unavailable' }, env: {}, now: options.now }),
                detailCode: 'claude-mod-uninstall-config-dir-relative' },
              'CLAUDE_CONFIG_DIR is a relative path, so it is not clear which Claude configuration to change; '
                + 'set it to that configuration\'s absolute path first',
            );
          } else {
            const reversed = await runClaudeModCommands(env.runClaudeMod, claudeModRemoveCommands(), { reversal: true });
            if (!reversed.ok) {
              const outcome = reversed.failed?.outcome;
              const record = claudeModFailureRecord({
                operation: 'uninstall',
                failed: reversed.failed,
                env: env.claudeModEnv,
                now: options.now,
              });
              if (outcome === 'unavailable') {
                // No `claude` could be run at all, so nothing in Claude changed. An operator who
                // uninstalled Claude Code, or whose PATH lost it, still owns the right to uninstall
                // cosyncing: its own directory is taken back and Claude's two entries are named.
                reportLeftovers(record, 'no `claude` command could be run');
              } else if (outcome === 'timeout' || outcome === 'unparseable') {
                // A `claude` ran and its effect is unknown: its entries may still point at the directory.
                // Deleting the directory under them would leave Claude naming a path that is gone, so the
                // directory and its receipt stay, and the rest of the uninstall carries on.
                keepDirectory = true;
                reportLeftovers(
                  { ...record, commands: [...record.commands, `rm -r ${JSON.stringify(before.marketplaceDir)}`] },
                  outcome === 'timeout'
                    ? '`claude` did not answer in time'
                    : '`claude` answered with nothing cosyncing could read',
                );
                remaining.push('claude-mod-preserved');
              } else {
                // Claude answered and refused. Nothing has been deleted yet, so this is a clean "run it
                // again" rather than a half-cut.
                throw new Error(`claude-mod-remove-refused:${reversed.failed?.failureCode ?? 'unknown'}`);
              }
            }
          }
          if (!keepDirectory) {
            removeClaudeModMarketplace(before.marketplaceDir);
            retainedResources = retainedResources.filter((item) => item.id !== CLAUDE_MOD_RESOURCE_ID);
          }
          if (!claudeModLeftovers) {
            // Clean: nothing for doctor to repeat, and no empty `claude-mod/` left in the state home.
            writeClaudeModOutcome(env.home, undefined);
            try {
              rmdirSync(dirname(before.marketplaceDir));
            } catch {
              // Not empty or already gone; either is fine.
            }
          }
        } else if (action.id === 'omp-bridge.remove') {
          if (env.provider && !completed.includes('service.remove')) {
            throw new Error('omp-bridge-service-still-installed');
          }
          const inspection = inspectOmpBridgeReceiptTarget(inspectInstallState(env.home));
          const allowed = inspection.status === 'owned' || inspection.status === 'missing';
          if (!allowed || !action.precondition
              || ompBridgeReceiptTargetPrecondition(inspection) !== action.precondition) {
            throw new Error('omp-bridge-drift');
          }
          const expectedSha256 = inspection.actualSha256
            ?? inspection.receipt?.ownership.installedSha256
            ?? OMP_BRIDGE_EMBEDDED_SHA256;
          if (!safeRemoveRegular(inspection.target!, expectedSha256)) throw new Error('omp-bridge-drift');
          retainedResources = retainedResources.filter((item) => item.id !== 'omp-bridge');
        } else if (action.id.startsWith('agent-skill.remove.')) {
          const targetId = action.id.slice('agent-skill.remove.'.length);
          const target = env.agentSkills.find((candidate) => candidate.id === targetId);
          if (!target || !matchingAgentSkillReceipt(env, target)
              || inspectAgentSkill(target).status !== 'owned'
              || !safeRemoveRegular(target.path, AGENT_SKILL_SHA256)) {
            throw new Error('agent-skill-drift');
          }
          retainedResources = retainedResources.filter((item) => item.id !== target.resourceId);
        } else if (action.id === 'claude-hooks.remove-legacy') {
          const removed = removeLegacyClaudeEntries(env.claudeSettingsPath);
          if (removed.removed < 1) throw new Error('claude-hook-drift');
          if (removed.embeddedCredential && env.config) ensureInstallationCredentials({
            home: env.home,
            internalUrl: env.config.broker.internalUrl,
            rotateBrokerToken: true,
          });
        } else if (action.id === 'binary.alias-remove') {
          if (!safeRemoveAlias(action.target)) throw new Error('alias-drift');
          retainedResources = retainedResources.filter((item) => item.id !== 'broker-alias');
        } else if (action.id.startsWith('binary.remove.')) {
          const id = action.id.slice('binary.remove.'.length);
          const receipt = resource(env.install.committed ? env.install.state : undefined, id);
          if (!receipt || !safeRemoveRegular(action.target, receipt.ownership.installedSha256)) throw new Error('binary-drift');
          retainedResources = retainedResources.filter((item) => item.id !== id);
        } else if (action.id === 'bun-runtimes.remove') {
          const receipt = retainedResources.find((item) => item.id === BUN_RUNTIMES_RESOURCE_ID);
          if (!receipt || !validBunRuntimesReceipt(env.home, receipt)
              || resolve(action.target) !== resolve(ownedBunRuntimeRoot(env.home))) {
            throw new Error('bun-runtimes-drift');
          }
          const kept = keptBunRuntimes(env, options, options.purgeData);
          const { failed } = removeOwnedBunRuntimes(env.home, new Set(kept.map((item) => item.entry)));
          for (const item of kept) {
            const line = runningBunRuntimeLeftBehind(env.home, item.entry);
            if (item.detailCode === 'bun-runtime-in-use-preserved' && !leftBehind.includes(line)) leftBehind.push(line);
          }
          if (failed.length > 0) {
            leftBehind.push(`the Bun runtime${failed.length === 1 ? '' : 's'} ${failed.map((entry) => join(action.target, entry)).join(', ')}, `
              + 'which could not be removed (something may still be running it); delete '
              + `${failed.length === 1 ? 'it' : 'them'} once nothing does`);
            throw new Error('bun-runtimes-in-use');
          }
          retainedResources = retainedResources.filter((item) => item !== receipt);
        } else if (action.id === 'opencode-shim.remove') {
          // Re-verify under the lock: the receipt must still be the R1 id at the resolved shim path, and the
          // on-disk script must still hash to what the RECEIPT records installing (possibly a previous package
          // version — still our file). safeRemoveRegular fails closed on a symlink or hash mismatch. Works
          // regardless of whether the state home is inside or outside $HOME.
          const expected = opencodeShimShellPath(env.home);
          const receipt = retainedResources.find((item) => item.id === OPENCODE_SHIM_RESOURCE_ID
            && item.kind === 'path-entry' && resolve(item.target) === resolve(action.target));
          if (!receipt || resolve(action.target) !== resolve(expected)
              || !validSha256(receipt.ownership.installedSha256)
              || !safeRemoveRegular(action.target, receipt.ownership.installedSha256)) {
            throw new Error('opencode-shim-drift');
          }
          retainedResources = retainedResources.filter((item) => item !== receipt);
        } else if (action.id === 'path-entry.restore' || action.id === 'path-entry.remove') {
          const receipt = retainedResources.find((item) => item.kind === 'path-entry' && resolve(item.target) === resolve(action.target));
          if (!receipt?.ownership.installedSha256 || sha256(readFileSync(action.target)) !== receipt.ownership.installedSha256) {
            throw new Error('path-entry-drift');
          }
          if (action.id === 'path-entry.restore') {
            const bytes = verifiedPathBackup(env.home, receipt);
            atomicWriteOwnerOnly(action.target, bytes, { preserveMode: true });
          } else if (!safeRemoveRegular(action.target, receipt.ownership.installedSha256)) {
            throw new Error('path-entry-remove-failed');
          }
          retainedResources = retainedResources.filter((item) => item !== receipt);
        } else if (action.id.startsWith('shell-init-block.excise.')) {
          // Re-verify under the lock: the receipt id must still be a KNOWN opencode-shim rc id whose expected
          // rc path matches this target (fail closed on unknown/mismatched — never excise from an arbitrary
          // owned file), the receipt must still own an unmodified block, then excise EXACTLY that marker region
          // (never a whole-file restore) so later unrelated edits survive.
          const id = action.id.slice('shell-init-block.excise.'.length);
          const receipt = retainedResources.find((item) => item.kind === 'shell-init-block'
            && item.id === id && resolve(item.target) === resolve(action.target));
          const rcCandidate = opencodeShimRcCandidates(env.context).find((candidate) => candidate.resourceId === id);
          const shimPath = opencodeShimShellPath(env.home);
          const port = opencodeShimPort(env.context.env.OPENCODE_URL);
          const host = opencodeShimHost(env.context.env.OPENCODE_URL);
          const rc = inspectRcFile(action.target, shimPath, port, host);
          if (!receipt || receipt.ownership.marker !== OPENCODE_SHIM_BLOCK_BEGIN
              || !rcCandidate || resolve(rcCandidate.path) !== resolve(action.target)
              || rc.status !== 'present' || (rc.blockState !== 'owned' && rc.blockState !== 'owned-stale')) {
            throw new Error('shell-init-block-drift');
          }
          const excised = exciseRcBlock(rc.content);
          if (excised === undefined) throw new Error('shell-init-block-excise-failed');
          atomicWriteOwnerOnly(action.target, excised, { preserveMode: true });
          retainedResources = retainedResources.filter((item) => item !== receipt);
        } else if (action.id === 'tokdash.remove') {
          // Re-read ownership under the lock: only reverse what a record still proves cosyncing created.
          const ownership = readTokdashOwnership(env.home);
          if (!ownership) { remaining.push('tokdash-preserved'); continue; }
          const reversal = await reverseTokdashProvisioning({
            context: env.context,
            ownership,
            // Each fact is cleared the moment its own reversal succeeds, so a failure halfway through
            // resumes at the step that did not happen instead of repeating the one that did. Skipped when
            // purging, where the state root is deleted and a post-purge write would resurrect it.
            ...(options.purgeData ? {} : {
              onReversed: (left) => {
                // The completion marker goes with the FIRST reversal, not the last: it asserts a consented
                // instance is live at this endpoint, and removing either the service or the package it runs
                // from makes that false. A marker outliving what it describes would tell the next setup
                // there is nothing to do on a host that now has nothing.
                clearTokdashCompletion(env.home);
                if (left) setTokdashOwnership(left, env.home); else clearTokdashOwnership(env.home);
              },
            }),
            ...(options.tokdashRunner ? { run: options.tokdashRunner } : {}),
          });
          if (!reversal.removed) { remaining.push('tokdash-preserved'); continue; }
        } else if (action.id === 'managed-host.stop') {
          // Re-proved under the lock, exactly like the Codex daemon above: the
          // plan proved ownership at inspection time, and a process can exit —
          // or have its pid recycled — between then and now. `stopRecordedManagedHost`
          // re-classifies and re-proves identity before every signal, so a host
          // that stopped being ours in that window is preserved untouched.
          const agent = action.target.replace(/-external-host$/, '');
          const record = listManagedHostOwnerships(env.home).find((entry) => entry.agent === agent);
          if (!record) {
            remaining.push('managed-host-preserved');
            continue;
          }
          const effects = options.managedHostEffects ?? defaultManagedHostEffects();
          let outcome;
          try {
            outcome = await stopRecordedManagedHost(record, effects, managedHostStore(env.home));
          } catch {
            remaining.push('managed-host-preserved');
            continue;
          }
          // A host left running is a warning, never a failed uninstall: the rest
          // of the removal is correct and complete, and the operator can stop it.
          if (outcome.action === 'preserved') remaining.push('managed-host-preserved');
          completed.push(action.id);
          continue;
        } else if (action.id === 'codex-daemon.stop') {
          // Re-verify ownership under the lock — never stop a daemon we cannot prove cosyncing started, even
          // though the action only exists in the plan when ownership was proven. The live control-socket
          // fingerprint must still match the recorded one, so a replacement daemon started after the plan
          // was confirmed (the broker's daemon died, the user started a new one) is preserved.
          const ownership = readCodexDaemonOwnership(env.home);
          const probe = await (options.codexDaemonProbe ?? (() => defaultCodexDaemonProbe(env.context)))();
          if (ownership?.startedByBroker !== true
              || !codexDaemonSocketFingerprintMatches(ownership.socket, probe.socketFingerprint)) {
            remaining.push('codex-daemon-preserved');
            continue;
          }
          // Talks to the daemon via the codex CLI, not the broker, so it works with the broker already stopped.
          const stop = options.codexDaemonStop ?? ((timeoutMs: number) => stopCodexDaemon(timeoutMs));
          try {
            await stop(15_000);
          } catch {
            // codex binary missing or a stop failure: preserve-and-warn; uninstall must not hard-fail here.
            remaining.push('codex-daemon-preserved');
            continue;
          }
          // Mark ownership cleared so a later run never tries to stop a daemon that is already down. Skip when
          // purging: the state root is deleted anyway and a post-purge write must not resurrect it.
          if (!options.purgeData) {
            try {
              setCodexDaemonOwnership(
                { startedByBroker: false, recordedAt: (options.now?.() ?? new Date()).toISOString() },
                env.home,
              );
            } catch {
              /* durable ownership mark is best-effort; the daemon is already stopped */
            }
          }
        }
        completed.push(action.id);
      } catch {
        remaining.push(`${action.id}-preserved`);
      }
    }
    // Drop the product-named directories the removals above just emptied. A physical Ubuntu uninstall removed
    // every owned FILE and left six empty product directories behind — the same defect the setup rollback
    // path was fixed for. One sweep rather than per-action cleanup: `<home>/bin` holds up to three separately
    // removed receipts, so only after the whole plan has run is "now empty" the real answer. Candidates come
    // from the file targets of actions that ACTUALLY completed, plus the service action's second, receipt-named
    // target (its environment file under the state home; its unit lives in a shared systemd root we never touch).
    const ownedDirectories = new Set<string>();
    for (const action of plan.actions) {
      if (!completed.includes(action.id)) continue;
      const directory = ownedDirectoryOf(env.home, action.target);
      if (directory) ownedDirectories.add(directory);
    }
    if (completed.includes('service.remove') && env.provider) {
      const directory = ownedDirectoryOf(env.home, env.provider.environmentPath);
      if (directory) ownedDirectories.add(directory);
    }
    for (const directory of ownedDirectories) removeEmptyOwnedDirectory(directory);
    if (env.install.committed) {
      const piAfter = inspectPiBridgeAsset(env.piAgentDir);
      if (piAfter.status === 'missing') retainedResources = retainedResources.filter((item) => item.id !== 'pi-bridge');
      for (const target of env.agentSkills) {
        if (inspectAgentSkill(target).status === 'missing') {
          retainedResources = retainedResources.filter((item) => item.id !== target.resourceId);
        }
      }
      if (env.provider) {
        const serviceAfter = await env.provider.inspect();
        if (serviceAfter.definition === 'missing' && serviceAfter.environment === 'missing') {
          const lingerReceipt = retainedResources.some((item) => item.id === 'service-systemd-linger');
          if (lingerReceipt && serviceAfter.lingering === 'enabled') await env.provider.disableLingering();
          retainedResources = retainedResources.filter((item) => !SERVICE_RESOURCE_IDS.includes(item.id));
        }
      }
      if (retainedResources.length > 0) {
        for (const item of retainedResources) {
          const code = `resource-${item.id}-remaining`;
          if (!remaining.includes(code)) remaining.push(code);
        }
      }
      if (retainedResources.length > 0 || remaining.length > 0) {
        writeInstallState({ ...env.install.state, resources: retainedResources }, env.home);
      } else {
        safeRemoveRegular(installStatePath(env.home));
      }
    }
    if (remaining.length > 0) {
      return commandResult('cleanup-required', 4, remaining[0]!, 'Uninstall preserved modified, unknown, or drifted resources.'
        + (leftBehind.length > 0 ? ` Left behind and needing a hand: ${leftBehind.join('; ')}` : ''), {
        actions: completed,
        remaining,
        ...(leftBehind.length > 0 ? { leftBehind } : {}),
        ...(claudeModLeftovers ? { claudeModLeftovers } : {}),
      });
    }
    if (options.purgeData) {
      try {
        // Keep the shared mutation lock through both exact-root deletions; releasing after the state root is
        // gone is intentionally a no-op.
        safePurgeRoot(env.cacheRoot);
        const running = runningOwnedBunRuntime(env, options);
        const spared = safePurgeRoot(env.home, running
          ? { components: [OWNED_BUN_RUNTIME_DIRECTORY, running], caseInsensitive: true }
          : undefined);
        const line = running ? runningBunRuntimeLeftBehind(env.home, running) : undefined;
        if (spared && line && !leftBehind.includes(line)) leftBehind.push(line);
      } catch {
        return commandResult('cleanup-required', 4, 'purge-data-incomplete', 'Owned integrations were removed, but one durable root could not be purged safely.', { actions: completed });
      }
    }
    // The acquisition-package note exists in the pre-confirmation plan, which has scrolled away by the time
    // the run finishes: an operator opened a new terminal after a clean uninstall, found `cosyncing` still on
    // PATH, and read that as a failed removal. Repeat it where it matters, and ONLY when the same evidence the
    // plan used still holds — a source or tarball install has no preserved package and gets no npm hint.
    const acquisitionPackagePreserved = completed.includes('binary.remove.broker-binary')
      && plan.advisories.some((item) => item.detailCode === 'acquisition-package-preserved');
    const preservedExternalConnectivity = plan.actions
      .filter((action) => action.id === 'legacy-connectivity.preserve')
      .map((action) => action.target);
    return commandResult('complete', 0, 'uninstall-complete', (options.purgeData
      ? 'Owned integrations and both confirmed durable roots were removed.'
      : 'Owned integrations were removed; durable state and artifact cache were preserved.')
      + (acquisitionPackagePreserved
        ? ` The \`${PRODUCT_IDENTITY.primaryBinary}\` command stays on PATH from the package it was installed `
          + `from; remove that separately (for example \`npm uninstall -g ${PRODUCT_IDENTITY.productName}\`).`
        : '')
      // Named here rather than only in a warning list a caller may not print: these are things this
      // run did not finish, and an operator reading a line that says "removed" must not have to
      // know to look elsewhere for the part that is still on their machine.
      + (leftBehind.length > 0
        ? ` Left behind and needing a hand: ${leftBehind.join('; ')}`
        : ''), {
      actions: completed,
      ...(leftBehind.length > 0 ? { leftBehind } : {}),
      ...(claudeModLeftovers ? { claudeModLeftovers } : {}),
      ...(preservedExternalConnectivity.length > 0 ? { preservedExternalConnectivity } : {}),
    });
  } finally {
    lock.release();
  }
}

export function renderLifecycleStatus(
  report: LifecycleStatusReport,
  language: SetupLanguage = 'en',
  options: { color?: boolean } = {},
): string {
  const text = cliMessages(language).status;
  const paint = cliPaint(options.color === true);
  const lines = [
    text.headline(report, paint),
    text.installation(report, paint),
    text.service(report, paint),
    text.listener(report, paint),
    text.connectivity(report, paint),
    text.agents(report, paint),
    text.sessions(report, paint),
    text.updates(report, paint),
  ];
  if (report.detailCodes.length) lines.push(text.fix(report.detailCodes, paint));
  return `${lines.join('\n')}\n`;
}
