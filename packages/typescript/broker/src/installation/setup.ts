import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import {
  inspectPiBridgeAsset,
  PI_DIALECT,
  resolvePiDialectPaths,
} from '@cosyncing/adapter-pi';
import {
  inspectOmpBridgeAsset,
  inspectOmpPathCollision,
  OMP_DIALECT,
} from '@cosyncing/adapter-omp';
import {
  inspectLegacyCodexDaemon,
  migrateLegacyCodexDaemon,
  readCodexDaemonVersion,
  codexDaemonIsManaged,
  type CodexDaemonOwnershipEvidence,
  type LegacyCodexDaemonInspection,
  type LegacyCodexDaemonProcess,
} from '@cosyncing/adapter-codex';
import type { SetupCheck, SetupDiagnosisContext } from '@cosyncing/adapter-api';
import type { DistributionKind } from '../runtime/application-identity.ts';
import type { BuildInfo } from '../runtime/build-info.ts';
import { resolveArtifactCacheRoot } from '../artifacts/artifact-store.ts';
import {
  defaultBrokerConfig,
  inspectBrokerConfig,
  validateBrokerConfig,
  type BrokerConfig,
} from '../runtime/configuration.ts';
import {
  brokerTokenPath,
  inspectBrokerToken,
  inspectOmpIntegration,
  inspectPiIntegration,
  ompIntegrationPath,
  piIntegrationPath,
  readBrokerToken,
  readOmpIntegration,
  readPiIntegration,
} from '../security/credentials.ts';
import { nextAvailableSetupPort, setupPortStatus, validSetupPort } from './setup-ports.ts';
import { createSetupDiagnosisContext } from './diagnosis-context.ts';
import { collectDoctorReport, DURABLE_SERVICE_CHECK_ID, type DoctorReport } from './doctor.ts';
import { shippedAdapters } from './shipped-adapters.ts';
import {
  assessDurableStateForSetup,
  durableStateLayout,
  type DurableStatePermissionRepair,
  type DurableStoreInspection,
} from '../security/durable-state.ts';
import {
  inspectInstallState,
  serviceExecutablePath,
  type InstalledResourceRecord,
  type InstallStateInspection,
} from './install-state.ts';
import {
  acquireInstallationLock,
  type InstallationLockHandle,
} from './installation-lock.ts';
import { PRODUCT_IDENTITY } from '@cosyncing/protocol';
import { inspectRuntimeAssets, resolveFlutterWebRoot, serviceFlutterWebRoot } from '../runtime/runtime-assets.ts';
import { resolveTokdashEndpoint, type TokdashEndpoint } from './tokdash-quota.ts';
import {
  provisionTokdash,
  TOKDASH_PACKAGE,
  type TokdashCommandRunner,
  type TokdashProvisionOutcome,
} from './tokdash-provision.ts';
import {
  DEFAULT_SETUP_LANGUAGE,
  normalizeSetupLanguage,
  setupMessages,
  type SetupLanguage,
  type SetupMutationStep,
  type SetupSummaryCode,
} from './setup-i18n.ts';
import {
  inspectAgentSkills,
  AGENT_SKILL_SHA256,
  agentSkillTargets,
  type AgentSkillInspection,
} from './agent-skill.ts';
import {
  decideBridgeOwnership,
  decidePiBridgeOwnership,
  inspectOmpBridgeOwnership,
  inspectOmpBridgeTargetMigration,
  OMP_BRIDGE_OWNERSHIP_SPEC,
  ompBridgeTargetMigrationPrecondition,
  piBridgeOwnershipPrecondition,
} from './pi-bridge-ownership.ts';
import {
  claudeModMarketplaceDir,
  claudeModPlanPrecondition,
  claudeModRemovable,
  claudeModCommandBinary,
  claudeModSupportForHost,
  claudeUserSettingsPath,
  decideClaudeModOwnership,
  CLAUDE_MOD_PLUGIN_ID,
  CLAUDE_MOD_RESOURCE_ID,
  type ClaudeModOutcomeRecord,
  type ClaudeModOwnershipDecision,
} from './claude-mod-ownership.ts';
import {
  inspectRcFile,
  opencodeShimHost,
  opencodeShimPort,
  opencodeShimRcCandidates,
  opencodeShimShellPath,
  proveOpencodeShim,
  OPENCODE_SHIM_RESOURCE_ID,
  type OpencodeShimRcId,
  type OpencodeShimStatus,
  type RcBlockState,
} from '@cosyncing/adapter-opencode';
import {
  createDurableServiceProvider,
  createDurableServiceSetupAction,
  durableServiceProviderId,
  serviceDefinitionResourceId,
  startAndVerifyDurableService,
  SERVICE_RESOURCE_IDS,
  serviceAgentConfigurationOverrides,
  serviceAgentDataPathOverrides,
  serviceAgentExecutableDirectories,
  serviceAgentExecutableOverrides,
  serviceProxyEnvironment,
  contextWithOwnedServiceAgentEnvironment,
  type DurableServiceProvider,
  type DurableServiceProviderId,
  type DurableServiceOwnership,
  type DurableServiceStatus,
  type ServiceAgentConfigurationOverrides,
  type ServiceAgentDataPathOverrides,
  type ServiceAgentExecutableOverrides,
  type ServiceProxyEnvironment,
  type DurableServiceProviderOptions,
} from './service-manager.ts';

import {
  createSetupActionCatalog,
  inspectInstalledBinary,
  type InstalledBinaryInspection,
  type SetupActionInputs,
} from './setup-actions.ts';
import {
  readSetupState,
  readTokdashCompletion,
  readTokdashOwnership,
  setTokdashCompletion,
  setTokdashOwnership,
  setCodexDaemonOwnership,
  setupStateHome,
  type SetupState,
} from './setup-state.ts';
import { windowsServiceVersionKey } from './windows-service-install.ts';
import {
  hasLegacyConnectivityIntent,
  LEGACY_TAILSCALE_RESOURCE_ID,
  LEGACY_TAILSCALE_SETUP_FIELD,
} from './legacy-connectivity-migration.ts';
import {
  executeSetupTransaction,
  readSetupFailureDiagnostic,
  readSetupTransactionJournal,
  recoverSetupTransaction,
  setupFailureDiagnosticPath,
  SetupTransactionError,
  type SetupFailureDiagnostic,
  type SetupPlanAction,
  type SetupTransactionAction,
  type SetupTransactionPlan,
} from './setup-transaction.ts';
import { closeUpdateReplacedBySetup, upgradeTransactionOpen } from '../updates/release-upgrade.ts';

function piFamilyServiceDataPathOverrides(context: SetupDiagnosisContext) {
  const env = { ...context.env, HOME: context.homeDir };
  const pi = resolvePiDialectPaths(PI_DIALECT, env);
  const omp = resolvePiDialectPaths(OMP_DIALECT, env);
  return serviceAgentDataPathOverrides({
    env,
    piAgentDir: pi.agentDir,
    ompAgentDir: omp.agentDir,
    piSessionsRoot: pi.sessionsRoot,
    ompSessionsRoot: omp.sessionsRoot,
  });
}

/**
 * Reuse only whitelisted, non-secret agent inputs from the exact environment file the prior committed
 * receipt still owns. An explicit value in the invoking environment wins, including an explicit empty
 * value used to clear an old override. Missing, moved, edited, or malformed state contributes nothing.
 */
export function setupContextWithOwnedServiceOverrides(
  context: SetupDiagnosisContext,
  installState: InstallStateInspection,
  stateHome: string,
): SetupDiagnosisContext {
  return contextWithOwnedServiceAgentEnvironment(context, installState, stateHome);
}

/**
 * How the broker runs after setup. Exactly one durable option is offered per host — `systemd` on linux,
 * `launchd` on darwin — because each is the only user service manager its platform has.
 */
export type SetupServiceChoice = 'foreground' | 'systemd' | 'launchd' | 'task-scheduler';

/**
 * What the quota prompt may truthfully promise about setting a Tokdash up, given what is on PATH.
 *
 * Three cases, because provisioning has three: the CLI is here and only needs configuring; it is absent but
 * pipx can install it; neither is here and the operator has a prerequisite to install first.
 */
export type TokdashProvisionCapability = 'setup-only' | 'install' | 'unavailable';

export interface SetupChoices {
  /** Chosen in the wizard's first step and persisted, so a later run opens in the language already picked. */
  language: SetupLanguage;
  service: SetupServiceChoice;
  enableLingering: boolean;
  quotaWarnings: boolean;
  installAgentSkill: boolean;
  installOpencodeShim: boolean;
  /**
   * Consent to the Claude mod, persisted so a decline is durable: repair and `cosy update` read the stored
   * value and do not put the mod back.
   *
   * Optional because absence means something here that `false` does not: never asked. The wizard always
   * answers it, and a plan built from stored state or a fixture that has never seen the question gets the
   * documented default, which is yes. Only an explicit `false` declines.
   */
  installClaudeMod?: boolean;
  /**
   * Whether THIS run answered the mod question, as opposed to carrying a stored answer forward.
   *
   * `installClaudeMod` alone cannot tell the two apart, and the difference is the whole of
   * `--no-install-claude-mod` after a yes, or a yes after a decline: the answer given now is the
   * answer this run acts on, while a plain `--yes`, which re-derives every choice from stored
   * state, must leave a standing decline standing.
   */
  claudeModAnsweredThisRun?: boolean;
  /** One-run migration consent; never persisted as an enduring setup preference. */
  replaceLegacyPiBridge?: boolean;
  /** One-run migration consent; never authorizes any skill content except the exact known predecessor. */
  upgradeLegacyAgentSkill?: boolean;
  /** One-run consent embodied by the reviewed final plan; never persisted as a preference. */
  migrateLegacyCodexDaemon?: boolean;
}

/** Per-rc-file view used by the plan to decide whether the managed block needs installing. */
export interface OpencodeShimRcSummary {
  id: OpencodeShimRcId;
  resourceId: string;
  path: string;
  /** 'no-file': rc absent (never created). 'unsafe': symlink/foreign. else: the delimited block's state. */
  state: 'no-file' | 'unsafe' | RcBlockState;
}

export interface OpencodeShimInspection {
  shimPath: string;
  shimStatus: OpencodeShimStatus;
  /** On-disk hash of a structurally-safe shim script (else undefined); proves owned-stale upgrade/removal. */
  actualSha256?: string;
  /**
   * Whether this platform can route terminal opencode AT ALL.
   *
   * False on Windows: routing works by sourcing a block from an interactive
   * POSIX rc file and no Windows shell reads one. Carried on the inspection
   * rather than re-derived in the planner so the reason a request is refused and
   * the reason no rc candidate was offered are the same fact, decided once.
   */
  routingSupported: boolean;
  rc: OpencodeShimRcSummary[];
}

export interface SetupAgentSummary {
  id: 'codex' | 'opencode' | 'pi' | 'omp' | 'reasonix' | 'grok' | 'cline' | 'kilo' | 'claude' | 'agy' | 'kimi' | 'dsh';
  displayName: string;
  state: 'missing' | 'supported' | 'unsupported' | 'runtime-unavailable';
  installedVersion?: string;
  minimumVersion: string;
  /** The adapter-owned upgrade command, carried only for an `unsupported` agent so the preflight can name it. */
  upgradeCommand?: string;
  /** Non-blocking managed-runtime requirement surfaced inline by setup. */
  managedRuntimeWarning?: {
    detailCode: 'codex-standalone-install-missing' | 'codex-standalone-install-unusable';
    command: string;
  };
  /** Optional-agent runtime incompatibility: visible in setup, but never a setup blocker. */
  runtimeUnavailable?: {
    detailCode: string;
    summary: string;
    remediation: string;
    installedVersion?: string;
    minimumVersion?: string;
  };
  managedBehavior: string;
}

export interface SetupBlockingIssue {
  code: string;
  summary: string;
  remediation: string;
  localized?: Partial<Record<SetupLanguage, { summary: string; remediation: string }>>;
}

export interface SetupInspection {
  schemaVersion: 1;
  product: typeof PRODUCT_IDENTITY.productName;
  version: string;
  installLocation: string;
  stateHome: string;
  installState: InstallStateInspection;
  /** Bootstrap-copy state of `<home>/bin/cosyncing` against the running packaged executable. */
  installedBinary: InstalledBinaryInspection;
  config: ReturnType<typeof inspectBrokerConfig>;
  targetConfig: BrokerConfig;
  brokerCredential: ReturnType<typeof inspectBrokerToken>;
  piCredential: ReturnType<typeof inspectPiIntegration>;
  piCredentialUrlMatches: boolean;
  ompCredential: ReturnType<typeof inspectOmpIntegration>;
  ompCredentialUrlMatches: boolean;
  setupState: SetupState;
  piAgentDir: string;
  piBridge: ReturnType<typeof inspectPiBridgeAsset>;
  ompAgentDir: string;
  ompBridge: ReturnType<typeof inspectOmpBridgeAsset>;
  durableStatePermissionRepairs: DurableStatePermissionRepair[];
  agentSkills: AgentSkillInspection[];
  opencodeShim: OpencodeShimInspection;
  /**
   * The Claude mod: whether this host may have it, what is on disk and in Claude's settings, and what
   * the receipt proves. One decision object, computed once, read by the plan, the presenter, doctor and
   * uninstall, so no two of them can disagree about whether the mod is installed.
   */
  claudeMod: ClaudeModOwnershipDecision;
  /**
   * `other-environment-broker` is a cosyncing broker the operating system can prove lives
   * behind a WSL relay — a different OS instance, so no managed agent runtime is shared and a
   * second port is the right answer rather than the wrong one.
   */
  portStatus: 'free' | 'owned-running' | 'unowned-broker' | 'other-environment-broker' | 'conflict' | 'unknown';
  /** Whether `pipx` is on PATH, i.e. whether the quota prompt may promise an auto-install at all. */
  pipxAvailable: boolean;
  /** Whether the `tokdash` command is on PATH, i.e. whether there is anything left to install. */
  tokdashAvailable: boolean;
  /** Validated parent directories of the exact supported agent executables resolved during inspection. */
  agentExecutableDirectories?: string[];
  /** Validated nonstandard executable names that the durable adapters must receive explicitly. */
  agentExecutableOverrides?: ServiceAgentExecutableOverrides;
  /** Validated agent data roots retained from an owned service environment or selected explicitly now. */
  agentDataPathOverrides?: ServiceAgentDataPathOverrides;
  /** Bounded non-secret adapter configuration retained from an owned service environment or selected now. */
  agentConfigurationOverrides?: ServiceAgentConfigurationOverrides;
  /**
   * The proxy route retained from an owned service environment or taken from this shell now. May carry
   * credentials: it is hashed into the precondition fingerprint and written only to owner-only files.
   */
  proxyEnvironment?: ServiceProxyEnvironment;

  /**
   * The single durable manager this host could use. Availability, inspection, and owned targets describe
   * that provider without assuming a particular service manager.
   */
  durableServiceProvider: DurableServiceProviderId;
  durableServiceAvailable: boolean;
  durableServiceStatus?: DurableServiceStatus;
  durableServiceDefinitionPath?: string;
  durableServiceEnvironmentPath?: string;
  durableServicePersistenceTarget?: string;
  /**
   * The provider's own ownership verdict, where it can give one. Absent means the provider's objects are
   * files and ownership is derived here from package-hash receipts instead.
   */
  durableServiceOwnershipVerdict?: DurableServiceOwnership;
  /**
   * Whether THIS build can actually serve the browser client. The Flutter bundle ships beside a packaged
   * executable and is routinely absent from the npm tarball, so the outro reads this rather than assuming
   * an app URL resolves. Not part of the precondition hash: a web bundle appearing or disappearing changes
   * nothing setup mutates.
   */
  webAppAvailable: boolean;
  agents: SetupAgentSummary[];
  /** A pre-managed direct-launch Codex daemon, when one is currently answering. */
  legacyCodexDaemon?: LegacyCodexDaemonInspection;
  doctor: DoctorReport;
  blockingIssues: SetupBlockingIssue[];
  preconditionHash: string;
}

export interface SetupPlan {
  schemaVersion: 1;
  transaction: SetupTransactionPlan;
  choices: SetupChoices;
  acknowledgedAt: string;
  desiredSetupState: SetupState;
  targetConfig: BrokerConfig;
  installPiBridge: boolean;
  installOmpBridge: boolean;
  /**
   * What the plan does about the Claude mod: write the marketplace and ask Claude to install it, reverse
   * that, or leave it alone. Its own field rather than a boolean because "declined" and "already current"
   * both mean no row, and uninstall has to tell a mod it should take down from one that was never up.
   */
  claudeModIntent: 'install' | 'remove' | 'none';
  /**
   * True when the install puts new bytes over a mod that is already in Claude, decided from THIS run's
   * decision. A failed or rolled-back refresh restores the old copy and leaves Claude's entries alone.
   */
  claudeModRefreshing: boolean;
  /**
   * The mod's directory holds bytes cosyncing cannot prove it wrote, so this run leaves it alone and says
   * so. A stated skip rather than a blocker: the mod is never the reason setup does not complete.
   */
  claudeModSkip?: { status: 'unowned' | 'receipt-invalid' | 'unsafe' | 'unreadable'; marketplaceDir: string };
  /**
   * The opencode shim script differs from this package with no receipt proving cosyncing wrote it (a user
   * edit: `modified`), or is a symlink or not this user's file (`unsafe`). This run leaves it and the rc
   * blocks that source it alone and says so: a stated skip, like the Claude mod's, never a blocker.
   */
  opencodeShimSkip?: { status: 'modified' | 'unsafe'; shimPath: string };
  requiresCommit: boolean;
  noOp: boolean;
  actions: SetupPlanAction[];
  blockingIssues: SetupBlockingIssue[];
  /** The plan rows in English — the reference text receipts, the journal, and `--yes` output all quote. */
  mutationSummary: string[];
  /** The same rows, structured, so the wizard can render them in the operator's language. Same order. */
  mutationSteps: SetupMutationStep[];
}

export const SETUP_PROMPT_CANCELLED = Symbol('setup-prompt-cancelled');
export type SetupPromptResult<T> = T | typeof SETUP_PROMPT_CANCELLED;

export interface SetupPresenter {
  /**
   * The wizard's FIRST step, ahead of `intro`, because every panel after it is copy that has to be rendered
   * in some language. The non-interactive presenter answers from flag, stored state, or env without asking.
   */
  chooseLanguage(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<SetupLanguage>>;
  /**
   * Asked when the configured port is taken. `reason` says whose port it was: an unrelated
   * listener, or a cosyncing broker proven to live in another OS instance behind a WSL relay,
   * where moving this install to another port is the fix rather than the risk.
   */
  chooseBrokerPort?(
    current: number,
    suggested?: number,
    reason?: 'occupied' | 'other-environment',
  ): Promise<SetupPromptResult<number>>;
  intro(inspection: Readonly<SetupInspection>): Promise<void> | void;
  showBlockers(issues: readonly SetupBlockingIssue[]): Promise<void> | void;
  /**
   * Non-prompting resolution of flag-driven choices for the committed-setup
   * no-op short-circuit. The non-interactive presenter returns its flag-resolved intent so an EXPLICIT
   * `--install-opencode-shim`, `--no-install-agent-skill` or `--no-install-claude-mod` on an
   * already-committed install is not silently dropped by the early-return. Omitted by the interactive
   * presenter (flags are inert there), so the early-return falls back to the stored choices and never prompts
   * on a genuine no-op re-run.
   */
  intendedChoices?(inspection: Readonly<SetupInspection>): {
    installAgentSkill: boolean;
    installOpencodeShim: boolean;
    installClaudeMod: boolean;
    /** Whether the operator answered the mod question (a flag), rather than inheriting the stored answer. */
    claudeModAnsweredThisRun: boolean;
  };
  confirmManagedRuntime(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  confirmLegacyPiBridge?(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  confirmAgentSkill(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  confirmLegacyAgentSkill?(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  confirmOpencodeShim(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  /**
   * The Claude mod's consent. Returns the answer to use, whether or not a question was asked: a host
   * Claude cannot host the mod on answers `false` without prompting, so the operator is never asked to
   * consent to something their machine would then refuse.
   */
  confirmClaudeMod(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<boolean>>;
  /**
   * The interactive presenter's `--install-claude-mod` / `--no-install-claude-mod`, when one was given.
   * Folded into the no-op check, so an explicit answer on an otherwise unchanged host still runs.
   */
  claudeModFlag?(): boolean | undefined;
  /**
   * Whether the answer `confirmClaudeMod` returned was given in THIS run: the question was put to the
   * operator, or `--install-claude-mod` / `--no-install-claude-mod` answered it. A `--yes` that resolved
   * to the stored choice answered nothing, and neither did a host the mod was never offered on. A
   * presenter without this method answered nothing either, so the stored choice stays in charge.
   */
  claudeModAnsweredThisRun?(): boolean;
  chooseService(inspection: Readonly<SetupInspection>): Promise<SetupPromptResult<SetupServiceChoice>>;
  confirmQuotaWarnings(inspection: Readonly<SetupInspection>, endpoint: TokdashEndpoint): Promise<SetupPromptResult<boolean>>;
  showPlan(plan: Readonly<SetupPlan>, inspection: Readonly<SetupInspection>): Promise<void> | void;
  confirmApply(plan: Readonly<SetupPlan>): Promise<SetupPromptResult<boolean>>;
  /**
   * Rendered BEFORE the language prompt, because rolling an interrupted transaction back has to happen
   * before anything inspects the state it left behind. It is still wizard copy, so it takes the language
   * explicitly: a recovery only exists when a PREVIOUS run wrote the journal, and that run also persisted
   * its language choice, so the one notice that precedes the prompt can be rendered in it. A first-ever run
   * has no journal and therefore nothing to show here.
   */
  recoveredInterruptedTransaction(language: SetupLanguage): Promise<void> | void;
  complete(result: Readonly<SetupCommandResult>): Promise<void> | void;
  cancelled(stage: string): Promise<void> | void;
  failed(result: Readonly<SetupCommandResult>): Promise<void> | void;
}

/**
 * Why a setup transaction failed, in the words the operator needs: which step, the underlying error, and
 * where the machine-readable copy was persisted. Present only on `failed`, and only when the failure reached
 * the transaction (a blocked plan already reports its own blocking issues).
 */
export interface SetupFailureReport {
  /** The failing step, named as the plan named it where a plan action was running. */
  step: string;
  code: string;
  detail: string;
  rollback: 'complete' | 'incomplete';
  diagnosticPath: string;
}

export interface SetupCommandResult {
  schemaVersion: 1;
  status: 'complete' | 'already-configured' | 'cancelled' | 'declined' | 'blocked' | 'failed';
  exitCode: number;
  /**
   * The English reference sentence. `--yes` prints it and bug reports quote it, so it stays English on every
   * run; the interactive footer renders {@link summaryCode} instead. Both come from one catalog entry, so
   * they cannot describe different outcomes.
   */
  summary: string;
  summaryCode: SetupSummaryCode;
  actions: string[];
  agents: SetupAgentSummary[];
  /** Where this install lives and what it answers on. Rendered by the outro; see {@link SetupAccessReport}. */
  access: SetupAccessReport;
  recoveredInterruptedTransaction: boolean;
  /**
   * What the post-commit Tokdash step did. Present on a completed run only; never affects `status` or
   * `exitCode`, because quota tracking is optional and its failure is not the setup's failure.
   */
  tokdash?: TokdashProvisionOutcome;
  /**
   * A Claude mod step this run could not finish, with the commands that finish it. Like Tokdash it never
   * affects `status` or `exitCode`: the mod is never the reason setup fails.
   */
  claudeMod?: ClaudeModOutcomeRecord;
  /** External routes relinquished by this run. The routes themselves are never inspected or changed. */
  legacyConnectivityMigration?: { preservedTargets: string[] };
  issueCodes?: string[];
  failure?: SetupFailureReport;
}

export interface SetupDependencies {
  buildInfo: Readonly<BuildInfo>;
  /** The running cosyncing APPLICATION artifact, which setup copies to `<home>/bin/cosyncing`. */
  executablePath: string;
  /** The external runtime that must execute it; recorded in the service unit. Absent for a native build. */
  runtimePath?: string;
  presenter: SetupPresenter;
  /** Injected so fixtures provision Tokdash without pipx, a network, or a real install on the host. */
  tokdashRunner?: TokdashCommandRunner;
  home?: string;
  aliasPath?: string;
  context?: SetupDiagnosisContext;
  now?: () => Date;
  inspectEnvironment?: (options: {
    buildInfo: Readonly<BuildInfo>;
    executablePath: string;
    runtimePath?: string;
    home: string;
    context: SetupDiagnosisContext;
    installationId?: string;
    brokerPort?: number;
    durableServiceProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
    inspectLegacyCodexDaemon?: (codexBin: string) => Promise<LegacyCodexDaemonInspection | undefined>;
    claudePolicyRoots?: readonly string[];
  }) => Promise<SetupInspection>;
  /** Injected so setup acceptance tests never inspect or mutate the host-global Codex daemon. */
  inspectLegacyCodexDaemon?: (codexBin: string) => Promise<LegacyCodexDaemonInspection | undefined>;
  acquireLock?: (options: { command: 'setup'; home: string }) => InstallationLockHandle;
  actionCatalogFactory?: typeof createSetupActionCatalog;
  /** Managed Claude policy roots for a test; see {@link inspectSetupEnvironment}. */
  claudePolicyRoots?: readonly string[];
  durableServiceProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  /** @deprecated Use durableServiceProviderFactory. */
  systemdProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  serviceHealthAttempts?: number;
  /** Monotonic clock and pause for the post-commit readiness wait, so a suite can drive a slow start. */
  serviceHealthClock?: () => number;
  serviceHealthSleep?: (milliseconds: number) => Promise<void>;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function allChecks(report: DoctorReport): SetupCheck[] {
  return report.sections.flatMap((section) => section.checks);
}

function check(report: DoctorReport, id: string): SetupCheck | undefined {
  return allChecks(report).find((candidate) => candidate.id === id);
}

function installedVersion(report: DoctorReport, id: string): string | undefined {
  const value = check(report, `${id}.version`)?.evidence?.installedVersion;
  return typeof value === 'string' ? value : undefined;
}

/** Agents whose integrations setup always delivers or configures directly. */
const SETUP_DELIVERED_AGENTS = ['codex', 'opencode', 'pi', 'omp', 'reasonix', 'grok', 'cline', 'claude', 'agy'] as const;

/**
 * Setup advertises what the SERVICE IT INSTALLS can actually deliver.
 *
 * That used to exclude Kimi and dsh, and the reason was true at the time: both
 * depend on an external host that setup neither started nor managed, so listing
 * them would have promised a working agent where the honest answer was "run the
 * host yourself". The managed-host lifecycle is what changed it. The service
 * this setup installs now starts `kimi web` and `dsh web` when none is running,
 * restarts them, and stops the ones it started — so they belong on the list by
 * exactly the rule that kept them off it.
 *
 * Membership comes from what each adapter DECLARES, not from a second list of
 * names: an adapter that gains a managed host appears here without this file
 * changing, and one that loses it disappears. That also keeps this in step with
 * the service environment, which activates the same set from the same source.
 */
function setupPreflightAgents(): readonly SetupAgentSummary['id'][] {
  const managedHosts = shippedAdapters()
    .filter((adapter) => adapter.integration?.externalHost?.managed === true)
    .map((adapter) => adapter.id as SetupAgentSummary['id']);
  return [...new Set([...SETUP_DELIVERED_AGENTS, ...managedHosts])];
}

/**
 * The managed-runtime readiness check for the two agents that have one, looked
 * up in one place so the per-agent branch exists once in this file.
 */
function agentRuntimeCheck(
  id: SetupAgentSummary['id'],
  checks: readonly SetupCheck[],
): SetupCheck | undefined {
  const runtimeCheckId = id === 'pi' ? 'pi.node-runtime' : id === 'omp' ? 'omp.bun-runtime' : undefined;
  return runtimeCheckId === undefined
    ? undefined
    : checks.find((candidate) => candidate.id === runtimeCheckId);
}

/**
 * The ONE derivation of an agent's setup state from its own checks.
 *
 * Setup reads it from a full doctor report. Repair runs a single adapter's
 * diagnosis and reads it from that, because it needs the same answer for one
 * agent without paying for eleven others. Both must agree: a private second
 * copy of this is exactly the shape of the divergence that made status, start,
 * stop and repair disagree with doctor about installed health.
 */
export function agentStateFromChecks(
  id: SetupAgentSummary['id'],
  checks: readonly SetupCheck[],
): SetupAgentSummary['state'] {
  const find = (checkId: string): SetupCheck | undefined =>
    checks.find((candidate) => candidate.id === checkId);
  const binary = find(`${id}.binary`);
  const version = find(`${id}.version`);
  const runtime = agentRuntimeCheck(id, checks);
  // A readable `kilo.db` short-circuits BOTH the binary and the version checks,
  // and that is deliberate rather than an oversight: Kilo Observe reads that
  // database directly, so a store with no binary beside it is a genuinely
  // usable Observe install and `test-kilocode-diagnostics` pins it
  // ("setup treats a readable DB-only Kilo installation as supported
  // Observe-only"). The cost is that Kilo can never report `missing`; the
  // binary and version checks themselves stay visible in the doctor report,
  // which is where an operator sees what is actually wrong.
  const kiloStoreAvailable = id === 'kilo' && find('kilo.storage')?.status === 'pass';
  const observeOnlyVersionAccepted = (id === 'grok' || id === 'kilo')
    && version?.status === 'warn'
    && version.detailCode === 'version-unverified-observe-only';
  return kiloStoreAvailable
    ? 'supported'
    : binary?.status !== 'pass' ? 'missing'
    : version?.status !== 'pass' && !observeOnlyVersionAccepted
      ? 'unsupported'
      : runtime?.status === 'fail' ? 'runtime-unavailable' : 'supported';
}

export function agentSummaries(report: DoctorReport): SetupAgentSummary[] {
  // The English catalog is the reference text. The record reads it rather than keeping a second copy here,
  // which had already drifted from the sentence the wizard prints.
  const english = setupMessages('en');
  return setupPreflightAgents().map((id) => {
    const matrix = report.minimumVersions.find((entry) => entry.agent === id);
    const version = check(report, `${id}.version`);
    const runtime = agentRuntimeCheck(id, allChecks(report));
    const state = agentStateFromChecks(id, allChecks(report));
    // The adapter that owns the floor also owns the command that clears it. Carrying it through instead of
    // hardcoding one per agent here is what lets the preflight say `claude update` without this file
    // inventing an upgrade path any adapter could rename.
    const upgradeCommand = typeof version?.remediation?.command === 'string' ? version.remediation.command : undefined;
    const standalone = id === 'codex' ? check(report, 'codex.standalone-install') : undefined;
    const standaloneWarning = standalone?.status === 'warn'
      && (standalone.detailCode === 'standalone-install-missing'
        || standalone.detailCode === 'standalone-install-unusable')
      && typeof standalone.remediation?.command === 'string'
      ? {
          detailCode: standalone.detailCode === 'standalone-install-missing'
            ? 'codex-standalone-install-missing' as const
            : 'codex-standalone-install-unusable' as const,
          command: standalone.remediation.command,
        }
      : undefined;
    const runtimeUnavailable = state === 'runtime-unavailable' && runtime
      ? {
          detailCode: runtime.detailCode,
          summary: runtime.summary,
          remediation: runtime.remediation?.message ?? `Repair the effective ${id} runtime, then rerun setup.`,
          ...(typeof runtime.evidence?.installedVersion === 'string'
            ? { installedVersion: runtime.evidence.installedVersion } : {}),
          ...(typeof runtime.evidence?.minimumVersion === 'string'
            ? { minimumVersion: runtime.evidence.minimumVersion } : {}),
        }
      : undefined;
    return {
      id,
      displayName: matrix?.displayName ?? (id === 'claude' ? 'Claude Code' : id),
      state,
      ...(installedVersion(report, id) ? { installedVersion: installedVersion(report, id) } : {}),
      minimumVersion: matrix?.version ?? 'unknown',
      ...(state === 'unsupported' && upgradeCommand ? { upgradeCommand } : {}),
      ...(standaloneWarning ? { managedRuntimeWarning: standaloneWarning } : {}),
      ...(runtimeUnavailable ? { runtimeUnavailable } : {}),
      // The catalog gives a declared managed host with no copy of its own a sentence that is still true,
      // rather than `undefined`, so adding an adapter can never print a hole into the preflight.
      managedBehavior: english.agentBehavior(id),
    };
  });
}

export function doctorBlockers(
  report: DoctorReport,
  permissionRepairIds: ReadonlySet<string> = new Set(),
): SetupBlockingIssue[] {
  const checks = allChecks(report);
  const blockers: SetupBlockingIssue[] = [];
  for (const candidate of checks) {
    if (candidate.status !== 'fail') continue;
    if (candidate.id.startsWith('package.')) {
      blockers.push({
        code: candidate.detailCode,
        summary: candidate.summary,
        remediation: candidate.remediation?.message ?? 'Reinstall the broker package.',
      });
    }
    if (candidate.id === 'host.platform') {
      blockers.push({
        code: candidate.detailCode,
        summary: candidate.summary,
        remediation: candidate.remediation?.message ?? 'Use a supported Linux/WSL host.',
      });
    }
    if (candidate.id.startsWith('state.schema.')) {
      const store = candidate.id.slice('state.schema.'.length);
      if (permissionRepairIds.has(store)) continue;
      blockers.push({
        code: candidate.detailCode,
        summary: candidate.summary,
        remediation: candidate.remediation?.message ?? 'Back up and reconcile durable state before rerunning setup.',
        localized: {
          'zh-Hans': {
            summary: `${store} 持久状态未通过安全与架构检查。`,
            remediation: '请先备份并明确处理该持久状态，然后重新运行安装；安装不会覆盖不明确的状态。',
          },
        },
      });
    }
  }
  return blockers;
}

function durableStateBlockers(
  inspections: readonly DurableStoreInspection[],
): SetupBlockingIssue[] {
  return inspections.map((inspection) => {
    const knownPreinstallMigration = inspection.id === 'setup'
      && inspection.status === 'migration-required';
    const unversioned = inspection.status === 'migration-required';
    return {
      code: inspection.detailCode,
      summary: knownPreinstallMigration
        ? 'Existing setup state uses a known older schema, but first-time setup cannot migrate it safely.'
        : unversioned
          ? `${inspection.id} durable state is unversioned and has no supported setup migration.`
          : `${inspection.id} durable state is unsafe, malformed, or uses an unsupported schema.`,
      remediation: knownPreinstallMigration
        ? 'Back up and move the existing setup state file out of the cosyncing state directory, then rerun setup. Setup will not invoke the repair-only migration before it owns a committed installation.'
        : unversioned
          ? `Back up and move the existing ${inspection.id} state file out of the cosyncing state or cache directory, then rerun setup. Setup will not guess an unversioned format.`
          : `Back up and reconcile the existing ${inspection.id} state before rerunning setup. Setup will not alter state whose ownership, file shape, permissions, and schema are not proven safe.`,
      localized: {
        'zh-Hans': {
          summary: knownPreinstallMigration
            ? '现有安装状态使用已知旧版架构，但首次安装无法安全迁移该文件。'
            : unversioned
              ? `${inspection.id} 持久状态没有版本信息，安装程序不支持自动迁移。`
              : `${inspection.id} 持久状态不安全、格式错误或使用不受支持的架构版本。`,
          remediation: knownPreinstallMigration
            ? '请先备份现有安装状态文件，并将其移出 cosyncing 状态目录，然后重新运行安装。首次安装尚未取得已提交安装的所有权，因此不会调用仅供 repair 使用的迁移。'
            : unversioned
              ? `请先备份现有 ${inspection.id} 状态文件，并将其移出 cosyncing 状态或缓存目录，然后重新运行安装。安装程序不会猜测无版本格式。`
              : `请先备份并明确处理现有 ${inspection.id} 状态，再重新运行安装。若所有权、文件类型、权限和架构未证明安全，安装程序不会修改该状态。`,
        },
      },
    };
  });
}

function uniqueIssues(issues: readonly SetupBlockingIssue[]): SetupBlockingIssue[] {
  const byCode = new Map<string, SetupBlockingIssue>();
  for (const issue of issues) byCode.set(issue.code, issue);
  return [...byCode.values()];
}

/**
 * The precondition fingerprint: everything a plan's validity depends on. Exported so a test can prove a
 * field is actually IN it -- the hash is computed only during inspection, so a fixture that overrides an
 * inspection field cannot otherwise observe whether the hash would have changed.
 */
export function setupInspectionFingerprint(
  input: Omit<SetupInspection, 'preconditionHash' | 'doctor'>,
): unknown {
  return inspectionFingerprint(input);
}

function inspectionFingerprint(input: Omit<SetupInspection, 'preconditionHash' | 'doctor'>): unknown {
  return {
    installState: input.installState.committed
      ? { committed: true, committedAt: input.installState.state.setup.committedAt, resources: input.installState.state.resources }
      : { committed: false, reason: input.installState.reason },
    installedBinary: {
      status: input.installedBinary.status,
      expectedSha256: input.installedBinary.expectedSha256,
      actualSha256: input.installedBinary.actualSha256,
    },
    config: input.config.status === 'ok'
      ? { status: 'ok', config: input.config.config }
      : { status: input.config.status, problem: input.config.status === 'error' ? input.config.detailCode : 'missing' },
    targetConfig: input.targetConfig,
    brokerCredential: input.brokerCredential.status,
    piCredential: input.piCredential.status,
    piCredentialUrlMatches: input.piCredentialUrlMatches,
    ompCredential: input.ompCredential.status,
    ompCredentialUrlMatches: input.ompCredentialUrlMatches,
    setupState: input.setupState,
    piBridge: {
      status: input.piBridge.status,
      actualSha256: input.piBridge.actualSha256,
    },
    ompBridge: {
      status: input.ompBridge.status,
      actualSha256: input.ompBridge.actualSha256,
    },
    agentSkills: input.agentSkills.map(({ id, path, status, actualSha256 }) => ({
      id,
      path,
      status,
      actualSha256,
    })),
    durableStatePermissionRepairs: input.durableStatePermissionRepairs,
    opencodeShim: {
      shimStatus: input.opencodeShim.shimStatus,
      rc: input.opencodeShim.rc.map(({ id, state }) => ({ id, state })),
    },
    // Status + hashes only. Paths and the detected Claude version are already in the hash through
    // `stateHome` and `agents`, and re-listing them here would make one fact two hash inputs.
    claudeMod: {
      status: input.claudeMod.status,
      supported: input.claudeMod.support.supported,
      skipReason: input.claudeMod.support.skipReason ?? null,
      copyStatus: input.claudeMod.copy.status,
      copySha256: input.claudeMod.copy.actualSha256 ?? null,
      settingsStatus: input.claudeMod.settings.status,
    },
    portStatus: input.portStatus,
    agents: input.agents.map(({ id, state, installedVersion, minimumVersion, runtimeUnavailable }) => ({
      id,
      state,
      installedVersion,
      minimumVersion,
      ...(runtimeUnavailable ? { runtimeUnavailable } : {}),
    })),
    legacyCodexDaemon: input.legacyCodexDaemon,
    agentExecutableDirectories: input.agentExecutableDirectories,
    agentExecutableOverrides: input.agentExecutableOverrides,
    agentDataPathOverrides: input.agentDataPathOverrides,
    agentConfigurationOverrides: input.agentConfigurationOverrides,
    proxyEnvironment: input.proxyEnvironment,
    durableServiceProvider: input.durableServiceProvider,
    durableServiceAvailable: input.durableServiceAvailable,
    durableServiceStatus: input.durableServiceStatus,
    durableServiceDefinitionPath: input.durableServiceDefinitionPath,
    durableServiceEnvironmentPath: input.durableServiceEnvironmentPath,
    durableServicePersistenceTarget: input.durableServicePersistenceTarget,
    // Ownership decides whether setup may touch the service at all, so a plan built while the objects were
    // ours must not commit after they stopped being ours. Fingerprinting the verdict makes that a
    // precondition failure rather than a silent mutation of someone else's task.
    durableServiceOwnershipVerdict: input.durableServiceOwnershipVerdict,
    blockingIssueCodes: input.blockingIssues.map((issue) => issue.code).sort(),
  };
}

export async function inspectSetupEnvironment(options: {
  buildInfo: Readonly<BuildInfo>;
  executablePath: string;
  runtimePath?: string;
  home: string;
  context: SetupDiagnosisContext;
  installationId?: string;
  brokerPort?: number;
  durableServiceProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  /** @deprecated Use durableServiceProviderFactory. */
  systemdProviderFactory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
  inspectLegacyCodexDaemon?: (codexBin: string) => Promise<LegacyCodexDaemonInspection | undefined>;
  /** Managed Claude policy roots for a test. Production reads the platform's own; there is no env override. */
  claudePolicyRoots?: readonly string[];
}): Promise<SetupInspection> {
  const config = inspectBrokerConfig(options.home);
  const storedConfig = config.status === 'ok' ? config.config : defaultBrokerConfig();
  const targetConfig = options.brokerPort === undefined ? storedConfig : validateBrokerConfig({
    ...storedConfig, broker: { ...storedConfig.broker, port: options.brokerPort },
  });
  const installState = inspectInstallState(options.home);
  const invokingHasClineExecutable = Object.keys(options.context.env).some((name) =>
    options.context.platform === 'win32'
      ? name.toLowerCase() === 'cosyncing_cline_bin'
      : name === 'COSYNCING_CLINE_BIN');
  const context = setupContextWithOwnedServiceOverrides(options.context, installState, options.home);
  const retainedClineExecutable = !invokingHasClineExecutable
    && typeof context.env.COSYNCING_CLINE_BIN === 'string'
    && context.env.COSYNCING_CLINE_BIN.length > 0;
  const installedBinary = inspectInstalledBinary({
    home: options.home,
    packaged: options.buildInfo.packaged,
    executablePath: options.executablePath,
  });
  const brokerCredential = inspectBrokerToken(brokerTokenPath(options.home));
  const piCredential = inspectPiIntegration(piIntegrationPath(options.home));
  const piCredentialUrlMatches = piCredential.status === 'ok'
    && readPiIntegration(piCredential.path).internalUrl === targetConfig.broker.internalUrl;
  const ompCredential = inspectOmpIntegration(ompIntegrationPath(options.home));
  const ompCredentialUrlMatches = ompCredential.status === 'ok'
    && readOmpIntegration(ompCredential.path).internalUrl === targetConfig.broker.internalUrl;
  const setupState = readSetupState(options.home);
  const dialectEnv = { ...context.env, HOME: context.homeDir };
  const piPaths = resolvePiDialectPaths(PI_DIALECT, dialectEnv);
  const ompPaths = resolvePiDialectPaths(OMP_DIALECT, dialectEnv);
  const piAgentDir = piPaths.agentDir;
  const piBridge = inspectPiBridgeAsset(piAgentDir);
  const ompAgentDir = ompPaths.agentDir;
  const ompBridge = inspectOmpBridgeAsset(ompAgentDir);
  const agentSkills = inspectAgentSkills(context);
  const opencodeShimPath = opencodeShimShellPath(options.home);
  const shimPort = opencodeShimPort(context.env.OPENCODE_URL);
  const shimHost = opencodeShimHost(context.env.OPENCODE_URL);
  // One proof, not two: on Windows each costs a PowerShell process to establish ownership.
  const opencodeShimProof = proveOpencodeShim(opencodeShimPath);
  const opencodeShim: OpencodeShimInspection = {
    shimPath: opencodeShimPath,
    shimStatus: opencodeShimProof.status,
    actualSha256: opencodeShimProof.actualSha256,
    routingSupported: context.platform !== 'win32',
    rc: opencodeShimRcCandidates(context).map(({ id, resourceId, path }): OpencodeShimRcSummary => {
      const rc = inspectRcFile(path, opencodeShimPath, shimPort, shimHost);
      const state = rc.status === 'absent' ? 'no-file' : rc.status === 'unsafe' ? 'unsafe' : rc.blockState;
      return { id, resourceId, path, state };
    }),
  };
  const cacheRoot = resolveArtifactCacheRoot(
    context.env.COSYNCING_CACHE_DIR?.trim()
      || join(context.homeDir, '.cache', PRODUCT_IDENTITY.cacheDirectoryName),
  );
  const durableAssessment = assessDurableStateForSetup(durableStateLayout({
    stateRoot: options.home,
    cacheRoot,
  }));
  const doctor = await collectDoctorReport({
    buildInfo: options.buildInfo,
    context,
    assetReport: inspectRuntimeAssets(),
    stateHome: options.home,
    // Setup reads this report for its agent summaries alone, and its own Tokdash step promises that a
    // run whose completion marker is written touches the endpoint not at all. Doctor's version probe
    // is a `GET /health`, which is still a touch. Setup reports the version from the provisioning
    // outcome instead, where an instance has just answered anyway.
    probeTokdashVersion: false,
  });
  const agents = agentSummaries(doctor);
  let legacyCodexDaemon: LegacyCodexDaemonInspection | undefined;
  const codexBin = context.resolveExecutable('codex');
  if (codexBin && existsSync(codexBin)
      && agents.some((agent) => agent.id === 'codex' && agent.state === 'supported')) {
    try {
      legacyCodexDaemon = options.inspectLegacyCodexDaemon
        ? await options.inspectLegacyCodexDaemon(codexBin)
        : await inspectLegacyCodexDaemon({ codexBin });
    } catch {
      legacyCodexDaemon = { state: 'unproven', detail: 'The running Codex daemon could not be inspected safely.' };
    }
  }
  const agentExecutableDirectories = serviceAgentExecutableDirectories(context);
  const agentExecutableOverrides = serviceAgentExecutableOverrides(context);
  const agentDataPathOverrides = piFamilyServiceDataPathOverrides(context);
  const agentConfigurationOverrides = serviceAgentConfigurationOverrides(context.env, context.platform);
  const proxyEnvironment = serviceProxyEnvironment(context.env, context.platform);
  const currentPort = await setupPortStatus({
    context,
    config: targetConfig,
    installed: installState.committed && targetConfig.broker.port === storedConfig.broker.port,
    ...(brokerCredential.status === 'ok' && targetConfig.broker.port === storedConfig.broker.port
      ? {
          healthHeaders: {
            [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(brokerCredential.path),
          },
        }
      : {}),
  });
  const issues: SetupBlockingIssue[] = [...doctorBlockers(
    doctor,
    new Set(durableAssessment.permissionRepairs.map((repair) => repair.id)),
  ), ...durableStateBlockers(durableAssessment.blockers)];
  const cline = agents.find((agent) => agent.id === 'cline');
  if (retainedClineExecutable && cline?.state !== 'supported') {
    issues.push({
      code: 'cline-retained-executable-unavailable',
      summary: 'The receipt-owned Cline executable is missing or no longer meets the 3.0.61 Cline floor.',
      // The third option is the only one always available, and omitting it left
      // setup permanently blocked after an ordinary Cline upgrade — including
      // the setup run needed after a broker update. An explicitly EMPTY value
      // counts as invoking with the variable set (the check above tests the
      // NAME, not the value), which drops the retained executable instead of
      // requiring the old build back.
      remediation: 'Restore a Cline 3.0.61 or newer executable, explicitly select a verified replacement, or drop the retained executable by rerunning setup with an empty override (COSYNCING_CLINE_BIN= cosyncing setup).',
    });
  }
  const ompPathCollision = inspectOmpPathCollision(dialectEnv, context.platform);
  if (ompPathCollision) {
    issues.push({
      code: ompPathCollision.code,
      summary: ompPathCollision.summary,
      remediation: ompPathCollision.remediation,
    });
  }
  if (legacyCodexDaemon?.state === 'unproven') {
    issues.push({
      code: 'codex-legacy-daemon-unproven',
      summary: 'A legacy unmanaged Codex app server is running, but setup cannot prove its process identity.',
      remediation: `${legacyCodexDaemon.detail} Stop that Codex process explicitly, then rerun setup.`,
    });
  }
  if (config.status === 'error') {
    issues.push({
      code: config.detailCode,
      summary: 'Existing broker configuration is unsafe, malformed, or requires migration.',
      remediation: `Run \`${PRODUCT_IDENTITY.primaryBinary} repair\`; setup will not overwrite ambiguous configuration.`,
    });
  }
  if (brokerCredential.status !== 'missing' && brokerCredential.status !== 'ok') {
    issues.push({
      code: brokerCredential.detailCode,
      summary: 'Existing broker credential state is unsafe or malformed.',
      remediation: `Run \`${PRODUCT_IDENTITY.primaryBinary} repair\` to rotate the credential safely.`,
    });
  }
  if (piCredential.status !== 'missing' && piCredential.status !== 'ok') {
    issues.push({
      code: piCredential.detailCode,
      summary: 'Existing Pi integration credential state is unsafe or malformed.',
      remediation: `Run \`${PRODUCT_IDENTITY.primaryBinary} repair\` to reconcile the scoped credential.`,
    });
  }
  if (ompCredential.status !== 'missing' && ompCredential.status !== 'ok') {
    issues.push({
      code: ompCredential.detailCode,
      summary: 'Existing omp integration credential state is unsafe or malformed.',
      remediation: `Run \`${PRODUCT_IDENTITY.primaryBinary} repair\` to reconcile the scoped credential.`,
    });
  }
  if (currentPort === 'unknown') {
    issues.push({
      code: 'broker-port-unverified',
      summary: `Could not determine whether port ${targetConfig.broker.port} is available.`,
      remediation: 'Check the local listener and rerun setup; an incomplete probe is not evidence of a free port.',
      localized: { 'zh-Hans': {
        summary: `无法确认端口 ${targetConfig.broker.port} 是否可用。`,
        remediation: '请检查本机监听进程后重新运行 setup；未完成的检查不代表端口可用。',
      } },
    });
  }
  if (currentPort === 'conflict' || currentPort === 'unowned-broker') {
    issues.push({
      code: 'broker-port-conflict',
      summary: `Port ${targetConfig.broker.port} is already owned by an unrecognized process or contributor broker.`,
      remediation: currentPort === 'unowned-broker'
        ? 'Stop the other cosyncing broker explicitly before setup; a different port does not isolate managed agent runtimes.'
        : 'Rerun interactive setup to choose a different broker port, or stop that process explicitly; setup never kills an unowned listener.',
      localized: {
        'zh-Hans': {
          summary: `端口 ${targetConfig.broker.port} 已被其他进程占用。`,
          remediation: currentPort === 'unowned-broker'
            ? '请先明确停止另一个 cosyncing broker；更换端口不能隔离托管的编程助手运行时。'
            : '请重新运行交互式 setup 选择其他端口，或明确停止占用进程；安装不会终止不属于它的进程。',
        },
      },
    });
  }
  // Reached only where nothing can ask for a port: an interactive run is offered another port
  // before this list is ever shown, because a broker on the other side of a WSL relay is nobody's
  // competitor and should keep running untouched.
  if (currentPort === 'other-environment-broker') {
    issues.push({
      code: 'broker-port-other-environment',
      summary: `Port ${targetConfig.broker.port} already serves a cosyncing broker that runs outside this operating system.`,
      remediation: 'Run setup in a terminal so it can choose another broker port; the broker in the other environment keeps running.',
      localized: {
        'zh-Hans': {
          summary: `端口 ${targetConfig.broker.port} 已由运行在本操作系统之外的 cosyncing broker 占用。`,
          remediation: '请在终端中运行 setup，让它选择其他 broker 端口；另一个环境中的 broker 会继续运行。',
        },
      },
    });
  }
  const pi = agents.find((agent) => agent.id === 'pi');
  const piBridgeOwnership = decidePiBridgeOwnership(installState, piBridge);
  if (pi?.state === 'supported'
      && ['unowned', 'receipt-invalid', 'unsafe', 'unreadable'].includes(piBridgeOwnership.status)) {
    issues.push({
      code: `pi-bridge-${piBridgeOwnership.status}`,
      summary: 'The Pi bridge target cannot be replaced safely.',
      remediation: `Reconcile or back up ${piBridge.path}, then rerun setup; setup replaces only a receipt-proven packaged bridge or an exact unreceipted legacy bridge after confirmation.`,
      localized: {
        'zh-Hans': {
          summary: '现有 Pi bridge 无法安全替换，安装不会覆盖。',
          remediation: `请先明确处理或备份 ${piBridge.path}，再重新运行安装。安装会自动更新由收据证明归属的发行包副本；没有归属收据的已知旧版只有在内容完全匹配并得到确认后才会替换。`,
        },
      },
    });
  }
  const omp = agents.find((agent) => agent.id === 'omp');
  const ompBridgeOwnership = inspectOmpBridgeOwnership(installState, ompAgentDir);
  const ompBridgeMigration = inspectOmpBridgeTargetMigration(installState, ompAgentDir);
  const ompBridgeBlockingStatus = ompBridgeMigration.status === 'unsafe'
      || ompBridgeMigration.status === 'unreadable'
    ? ompBridgeMigration.status
    : ompBridgeOwnership.status;
  if (omp?.state === 'supported'
      && ompBridgeMigration.status !== 'eligible'
      && ['unowned', 'receipt-invalid', 'unsafe', 'unreadable', 'legacy-unreceipted'].includes(ompBridgeBlockingStatus)) {
    // Name the file the status is ABOUT. `unsafe`/`unreadable` reach this issue
    // from two different files: the OLD receipt target (pi-bridge-ownership.ts
    // :282-283, which is why those branches carry `previousTarget`) or the NEW
    // destination (:285-289, which do not). Reporting both against
    // `ompBridge.path` told an operator blocked by a bad file in the directory
    // they moved away FROM to reconcile a file in the directory they moved TO.
    // `previousTarget` is present exactly when the old file is the one at fault,
    // so this needs no status test of its own.
    const blockingPath = ompBridgeMigration.previousTarget ?? ompBridge.path;
    issues.push({
      code: `omp-bridge-${ompBridgeBlockingStatus}`,
      summary: 'The omp bridge target cannot be replaced safely.',
      remediation: `Reconcile or back up ${blockingPath}, then rerun setup; setup replaces only a missing target or a receipt-proven packaged omp bridge.`,
      localized: {
        'zh-Hans': {
          summary: '现有 omp bridge 无法安全替换，安装不会覆盖。',
          remediation: `请先明确处理或备份 ${blockingPath}，再重新运行安装。安装只会写入缺失目标，或更新由收据证明归属的 omp bridge。`,
        },
      },
    });
  }
  if (!installState.committed && installState.reason !== 'missing') {
    issues.push({
      code: `install-state-${installState.reason}`,
      summary: 'An existing installation receipt is not safely committed.',
      remediation: `Run \`${PRODUCT_IDENTITY.primaryBinary} repair\` before attempting setup again.`,
    });
  }
  const durableServiceProvider = durableServiceProviderId(context.platform);
  const durableServiceCheck = check(doctor, DURABLE_SERVICE_CHECK_ID[durableServiceProvider]);
  // A source entry point is not a stable executable for a boot service. Durable installation is exposed only
  // by the packaged binary; contributor source runs retain foreground setup for local development.
  const durableServiceAvailable = options.buildInfo.packaged
    && (durableServiceCheck?.status === 'pass' || durableServiceCheck?.detailCode === 'systemd-user-degraded');
  const durableService = durableServiceAvailable
    ? (options.durableServiceProviderFactory ?? options.systemdProviderFactory ?? createDurableServiceProvider)({
        context,
        homeDir: context.homeDir,
        stateHome: options.home,
        ...(options.installationId ? { installationId: options.installationId } : {}),
        versionKey: windowsServiceVersionKey(options.buildInfo),
        taskSchedulerReceiptResources: installState.committed ? installState.state.resources : [],
        cacheRoot,
        executablePath: serviceExecutablePath({
          packaged: options.buildInfo.packaged,
          home: options.home,
          executablePath: options.executablePath,
        }),
        acquisitionExecutablePath: options.executablePath,
        distribution: options.buildInfo.distribution,
        ...(options.runtimePath ? { runtimePath: options.runtimePath } : {}),
        agentExecutableDirectories,
        agentExecutableOverrides,
        agentDataPathOverrides,
        agentConfigurationOverrides,
        proxyEnvironment,
        webDir: serviceFlutterWebRoot({
          override: context.env.COSYNCING_WEB_DIR,
          packaged: options.buildInfo.packaged,
          executablePath: options.executablePath,
          version: options.buildInfo.version,
        }),
      })
    : undefined;
  const durableServiceStatus = durableService ? await durableService.inspect() : undefined;
  // The Claude mod, decided once, here. The plan row, the wizard question, doctor and uninstall all read
  // this one object, so "is the mod installed" has exactly one answer per run.
  //
  // The version is the one the agent preflight already resolved, taken whether or not the preflight
  // called that build supported. A Claude below the floor must read `below-minimum-version` rather than
  // `missing-cli`: the operator's fix differs, and so does whether the floor is worth printing at all.
  const claudeAgent = agents.find((agent) => agent.id === 'claude');
  const claudeMod = decideClaudeModOwnership({
    install: installState,
    support: claudeModSupportForHost({
      platform: context.platform,
      env: context.env,
      homeDir: context.homeDir,
      ...(claudeAgent?.installedVersion ? { detectedVersion: claudeAgent.installedVersion } : {}),
      ...(options.claudePolicyRoots ? { policyRoots: options.claudePolicyRoots } : {}),
    }),
    stateHome: options.home,
    version: options.buildInfo.version,
    settingsPath: claudeUserSettingsPath(context.homeDir, context.env),
    requested: setupState.claudeModRequested,
  });
  const withoutHash: Omit<SetupInspection, 'preconditionHash' | 'doctor'> = {
    schemaVersion: 1,
    product: PRODUCT_IDENTITY.productName,
    version: options.buildInfo.version,
    installLocation: options.executablePath,
    stateHome: options.home,
    installState,
    installedBinary,
    config,
    targetConfig,
    brokerCredential,
    piCredential,
    piCredentialUrlMatches,
    ompCredential,
    ompCredentialUrlMatches,
    setupState,
    piAgentDir,
    piBridge,
    ompAgentDir,
    ompBridge,
    durableStatePermissionRepairs: durableAssessment.permissionRepairs,
    agentSkills,
    opencodeShim,
    claudeMod,
    portStatus: currentPort,
    // Same PATH lookup the agent preflight uses, and the same one provisioning itself makes, so the prompt
    // describes the branch that will actually run. BOTH executables, because provisioning skips pipx
    // entirely when the tokdash command is already there — a host with the CLI installed and the instance
    // stopped was being told cosyncing could not set it up. No probe of the endpoint here: consent comes
    // before any network call.
    pipxAvailable: !!context.resolveExecutable('pipx'),
    tokdashAvailable: !!context.resolveExecutable(TOKDASH_PACKAGE),
    agentExecutableDirectories,
    agentExecutableOverrides,
    agentDataPathOverrides,
    agentConfigurationOverrides,
    proxyEnvironment,
    durableServiceProvider,
    durableServiceAvailable,
    ...(durableServiceStatus ? { durableServiceStatus } : {}),
    ...(durableService ? {
      durableServiceDefinitionPath: durableService.definitionPath,
      durableServiceEnvironmentPath: durableService.environmentPath,
      durableServicePersistenceTarget: durableService.persistenceTarget,
      ...(durableService.ownership ? { durableServiceOwnershipVerdict: durableService.ownership() } : {}),
    } : {}),
    webAppAvailable: existsSync(join(resolveFlutterWebRoot({
      override: context.env.COSYNCING_WEB_DIR,
      packaged: options.buildInfo.packaged,
      executablePath: options.executablePath,
      version: options.buildInfo.version,
      sourceRoot: resolve(import.meta.dir, '../../../../../apps/client/build/web'),
    }), 'index.html')),
    agents,
    ...(legacyCodexDaemon ? { legacyCodexDaemon } : {}),
    blockingIssues: uniqueIssues(issues),
  };
  return {
    ...withoutHash,
    doctor,
    preconditionHash: hash(inspectionFingerprint(withoutHash)),
  };
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function desiredState(options: {
  inspection: SetupInspection;
  choices: SetupChoices;
  acknowledgedAt: string;
}): SetupState {
  const {
    [LEGACY_TAILSCALE_SETUP_FIELD]: _legacyConnectivityIntent,
    ...current
  } = options.inspection.setupState;
  const currentAgents = current.agents && typeof current.agents === 'object' && !Array.isArray(current.agents)
    ? current.agents
    : {};
  const codexSupported = options.inspection.agents.some((agent) => agent.id === 'codex' && agent.state === 'supported');
  return {
    ...current,
    schemaVersion: 1,
    agents: { ...currentAgents, codex: codexSupported },
    managedRuntimeAcknowledgedAt: options.acknowledgedAt,
    serviceChoice: options.choices.service,
    systemdLingeringRequested: options.choices.enableLingering,
    agentSkillRequested: options.choices.installAgentSkill,
    opencodeShimRequested: options.choices.installOpencodeShim,
    // Only a host that was actually offered the mod gets a stored answer. An unsupported host
    // resolves to `false` at the presenter, and storing that as a decline would mean a later
    // `claude update` -- which makes the host supported -- founds a decision the operator never
    // made. Absent means "never asked", which is what `!== false` then reads as yes.
    claudeModRequested: options.inspection.claudeMod.support.supported
      ? options.choices.installClaudeMod !== false
      : options.inspection.setupState.claudeModRequested,
    quotaWarningsEnabled: options.choices.quotaWarnings,
    language: options.choices.language,
  };
}

function setupStateMatches(actual: SetupState, expected: SetupState): boolean {
  return actual.schemaVersion === 1
    && !(LEGACY_TAILSCALE_SETUP_FIELD in actual)
    && actual.agents?.codex === expected.agents?.codex
    && actual.managedRuntimeAcknowledgedAt === expected.managedRuntimeAcknowledgedAt
    && actual.serviceChoice === expected.serviceChoice
    && actual.systemdLingeringRequested === expected.systemdLingeringRequested
    && actual.agentSkillRequested === expected.agentSkillRequested
    && actual.opencodeShimRequested === expected.opencodeShimRequested
    && actual.claudeModRequested === expected.claudeModRequested
    && actual.quotaWarningsEnabled === expected.quotaWarningsEnabled
    && actual.language === expected.language;
}

function installMetadataMatches(inspection: SetupInspection, choices: SetupChoices): boolean {
  if (!inspection.installState.committed) return false;
  if (inspection.installState.state.resources.some((resource) => resource.id === LEGACY_TAILSCALE_RESOURCE_ID)) {
    return false;
  }
  const installer = inspection.installState.state.installer;
  if (!installer || typeof installer !== 'object' || Array.isArray(installer)) return false;
  const record = installer as Record<string, unknown>;
  return record.version === inspection.version
    && record.serviceChoice === choices.service
    && record.systemdLingeringRequested === choices.enableLingering;
}

export function existingSetupChoices(inspection: Readonly<SetupInspection>): SetupChoices {
  return {
    language: normalizeSetupLanguage(inspection.setupState.language) ?? DEFAULT_SETUP_LANGUAGE,
    // A stored durable choice is honored only when it names THIS host's provider. State copied from a linux
    // home (or written by a newer build) degrades to foreground instead of driving a manager that is absent.
    service: inspection.setupState.serviceChoice === inspection.durableServiceProvider
      ? inspection.durableServiceProvider
      : 'foreground',
    enableLingering: inspection.setupState.systemdLingeringRequested === true,
    quotaWarnings: inspection.setupState.quotaWarningsEnabled === true,
    installAgentSkill: inspection.setupState.agentSkillRequested !== false,
    installOpencodeShim: inspection.setupState.opencodeShimRequested !== false,
    // Default yes, and `!== false` is what makes the default survive: a host that has never been asked
    // has no key, and no key is not a decline. Only an explicit `false` declines.
    installClaudeMod: inspection.setupState.claudeModRequested !== false,
  };
}

/** True when this plan installs a durable service rather than foreground mode. */
function durableServiceChoice(choices: Readonly<SetupChoices>): boolean {
  return choices.service !== 'foreground';
}

function installedResource(inspection: SetupInspection, id: string) {
  return inspection.installState.committed
    ? inspection.installState.state.resources.find((resource) => resource.id === id)
    : undefined;
}

/** Does a receipt for this target prove the given content sha is package-owned at this exact path? */
function agentSkillReceiptProves(
  inspection: SetupInspection,
  target: AgentSkillInspection,
  sha: string | undefined,
): boolean {
  if (!sha) return false;
  const receipt = installedResource(inspection, target.resourceId);
  return !!receipt
    && receipt.kind === 'agent-integration'
    && receipt.target === target.path
    && receipt.ownership?.proof === 'package-hash'
    && receipt.ownership.installedSha256 === sha;
}

/** A receipt proving the CURRENT packaged content is the exact copy on disk (owned-current). */
function matchingAgentSkillReceipt(
  inspection: SetupInspection,
  target: AgentSkillInspection,
): boolean {
  return agentSkillReceiptProves(inspection, target, AGENT_SKILL_SHA256);
}

/**
 * owned-stale: the on-disk copy is an OLDER packaged version, but a receipt proves we installed exactly that
 * content (receipt.installedSha256 === the file's actual sha). This is the "broker updated, skill copy is now
 * behind" case — safe to overwrite in place with the current build rather than blocking setup.
 */
function agentSkillOwnedStale(
  inspection: SetupInspection,
  target: AgentSkillInspection,
): boolean {
  return target.status === 'drifted'
    && agentSkillReceiptProves(inspection, target, target.actualSha256);
}

/** True when the install-state receipt proves the on-disk shim script is one WE wrote at hash `sha` (the R1
 *  package-hash receipt at the resolved shim path). Mirrors agentSkillReceiptProves. */
function opencodeShimReceiptProves(inspection: SetupInspection, sha: string | undefined): boolean {
  if (!sha) return false;
  const receipt = installedResource(inspection, OPENCODE_SHIM_RESOURCE_ID);
  return !!receipt
    && receipt.kind === 'path-entry'
    && receipt.target === inspection.opencodeShim.shimPath
    && receipt.ownership?.proof === 'package-hash'
    && receipt.ownership.installedSha256 === sha;
}

/** A drifted shim script that the receipt proves WE installed (a previous package version) — a safe in-place
 *  upgrade, not user-edited foreign drift. */
function opencodeShimOwnedStale(inspection: SetupInspection): boolean {
  return inspection.opencodeShim.shimStatus === 'drifted'
    && opencodeShimReceiptProves(inspection, inspection.opencodeShim.actualSha256);
}

/**
 * The ownership decision as THIS run sees it.
 *
 * The inspection runs before the wizard has asked anything, so its decision carries only the stored
 * answer. An operator who answers "yes" here is not the person whose "no" is in the setup state, and
 * a plan that acted on the stored answer anyway made a change of mind cost two setup runs. An
 * unanswered re-run (`claudeModAnsweredThisRun` absent) keeps the stored answer in charge, which is
 * what makes a plain `--yes` respect a standing decline.
 *
 * Every other input is the inspection's own, so the host check, the receipt and the settings are
 * read exactly once and only the answer moves.
 */
function claudeModDecisionForRun(
  inspection: Readonly<SetupInspection>,
  choices: Readonly<SetupChoices>,
): ClaudeModOwnershipDecision {
  const stored = inspection.claudeMod;
  if (choices.claudeModAnsweredThisRun !== true || choices.installClaudeMod === undefined) return stored;
  return decideClaudeModOwnership({
    install: inspection.installState,
    support: stored.support,
    stateHome: inspection.stateHome,
    version: inspection.version,
    settingsPath: stored.settings.settingsPath,
    requested: inspection.setupState.claudeModRequested,
    explicit: choices.installClaudeMod,
  });
}

/**
 * Does a committed receipt already measure the current home copy exactly (right kind, canonical path,
 * package-hash proof, and the hash of the executable this run would install)? When it does, and the copy is
 * current, the bootstrap-copy step has nothing left to do and setup stays a genuine no-op.
 */
function installedBinaryReceiptCurrent(inspection: SetupInspection): boolean {
  const expected = inspection.installedBinary.expectedSha256;
  if (!expected) return false;
  const receipt = installedResource(inspection, 'broker-binary');
  return !!receipt
    && receipt.kind === 'binary'
    && resolve(receipt.target) === resolve(inspection.installedBinary.path)
    && receipt.ownership?.proof === 'package-hash'
    && receipt.ownership.installedSha256 === expected;
}

function packageOwnedFile(inspection: SetupInspection, id: string, target?: string): boolean {
  if (!target) return false;
  const resource = installedResource(inspection, id);
  if (!resource || typeof resource !== 'object' || resource.target !== target
      || !resource.ownership || typeof resource.ownership !== 'object'
      || resource.ownership.proof !== 'package-hash'
      || !resource.ownership.installedSha256) return false;
  if (!existsSync(target)) return true;
  try {
    return createHash('sha256').update(readFileSync(target)).digest('hex') === resource.ownership.installedSha256;
  } catch {
    return false;
  }
}

function durableServiceOwnership(inspection: SetupInspection): {
  serviceFiles: boolean;
  lingering: boolean;
} {
  const lingering = installedResource(inspection, 'service-systemd-linger');
  const lingeringOwned = !!lingering
    && lingering.kind === 'other'
    && lingering.target === inspection.durableServicePersistenceTarget
    && lingering.ownership?.proof === 'receipt';
  // A provider whose owned objects are not files proves ownership when it inspects them. The Windows task
  // scheduler is the case, and the receipt it writes is marker-based because a scheduled task has no file
  // to hash. Re-deriving ownership here from a package-hash receipt that provider never writes made every
  // setup after the first one block as `task-scheduler-definition-unowned` -- setup refusing to recognise
  // the install it had just created. The provider's own answer is live evidence checked against this
  // installation's immutable marker, which is stronger than a hash recorded once at install time.
  const verdict = inspection.durableServiceOwnershipVerdict;
  if (verdict) {
    // An environment file this build has not written yet is not somebody else's. The Windows environment
    // path and the receipt that names it BOTH carry the version key, and a version key is
    // `version-commit-clean-target-buildDate` -- it changes on every build. So after any upgrade the new
    // path holds no file and no receipt names it, and demanding `owned` there refused the upgrade with
    // `<provider>-definition-unowned`: the same failure the note above describes for the definition half,
    // arriving by the other half. Only a file that EXISTS unaccounted for may refuse a plan; absent is
    // absent, and the mutation that follows is the one that writes it.
    const environmentAbsent = inspection.durableServiceStatus?.environment === 'missing';
    // `unknown` is never a soft `owned`: a provider that could not establish the answer is treated exactly
    // as one that answered no.
    return {
      serviceFiles: verdict.definition === 'owned'
        && (verdict.environment === 'owned' || environmentAbsent),
      lingering: lingeringOwned,
    };
  }
  return {
    serviceFiles: packageOwnedFile(
      inspection,
      serviceDefinitionResourceId({ id: inspection.durableServiceProvider }),
      inspection.durableServiceDefinitionPath,
    )
      && packageOwnedFile(inspection, 'service-environment', inspection.durableServiceEnvironmentPath),
    lingering: lingeringOwned,
  };
}

function targetConfigForChoices(inspection: SetupInspection, _choices: SetupChoices): BrokerConfig {
  return inspection.targetConfig;
}

export function buildSetupPlan(options: {
  inspection: SetupInspection;
  choices: SetupChoices;
  installationId?: string;
  acknowledgedAt?: string;
  now?: () => Date;
}): SetupPlan {
  const acknowledgedAt = validTimestamp(options.acknowledgedAt)
    ? options.acknowledgedAt
    : validTimestamp(options.inspection.setupState.managedRuntimeAcknowledgedAt)
      ? options.inspection.setupState.managedRuntimeAcknowledgedAt
      : (options.now?.() ?? new Date()).toISOString();
  const desiredSetupState = desiredState({
    inspection: options.inspection,
    choices: options.choices,
    acknowledgedAt,
  });
  const targetConfig = targetConfigForChoices(options.inspection, options.choices);
  // Every plan row is authored ONCE, as a step. `english` renders it into the reference text the journal,
  // the receipts, and `--yes` carry; the wizard renders the same step into whatever language it is running
  // in. Two renderings of one value cannot describe two different mutations, which a parallel translated
  // string list would eventually do.
  const english = setupMessages('en');
  const actions: (SetupPlanAction & { step: SetupMutationStep })[] = [];
  const planned = (step: SetupMutationStep, action: Omit<SetupPlanAction, 'summary'>) =>
    ({ ...action, summary: english.planStep(step), step });
  /** Plan rows that belong to no transaction action (a reuse note, the commit line). */
  const extraSteps: SetupMutationStep[] = [];
  if (options.inspection.config.status !== 'ok'
      || JSON.stringify(options.inspection.config.config) !== JSON.stringify(targetConfig)) {
    actions.push(planned({
      kind: 'config',
      configPath: join(options.inspection.stateHome, 'config.json'),
      internalUrl: targetConfig.broker.internalUrl,
    }, { id: 'config.ensure', title: 'Write broker configuration', reversible: true }));
  }
  if (options.inspection.brokerCredential.status === 'missing'
      || options.inspection.piCredential.status === 'missing'
      || options.inspection.ompCredential.status === 'missing'
      || !options.inspection.piCredentialUrlMatches
      || !options.inspection.ompCredentialUrlMatches) {
    actions.push(planned({ kind: 'credentials' },
      { id: 'credentials.ensure', title: 'Create scoped credentials', reversible: true }));
  }
  if (!setupStateMatches(options.inspection.setupState, desiredSetupState)) {
    actions.push(planned({ kind: 'setup-state', service: options.choices.service },
      { id: 'setup-state.write', title: 'Record setup choices', reversible: true }));
  }
  const durableStatePermissionRepairs = options.inspection.durableStatePermissionRepairs ?? [];
  if (durableStatePermissionRepairs.length > 0) {
    actions.push(planned({
      kind: 'durable-state-permissions',
      paths: durableStatePermissionRepairs.map((repair) => repair.path),
    }, {
      id: 'durable-state.permissions',
      title: 'Tighten legacy durable-state permissions',
      // Monotonic on purpose. Undoing a security repair means restoring a descriptor that grants MORE
      // access than the one in force, from data recorded before the repair — and on Windows the writers
      // this path has cannot express the original descriptor at all, so a rollback there silently kept
      // the tightened one while the plan promised otherwise. Rather than teach recovery to widen access,
      // tightening is declared what it is: applied once, never reversed, on every platform.
      reversible: false,
    }));
  }
  const piBridgeOwnership = decidePiBridgeOwnership(
    options.inspection.installState,
    options.inspection.piBridge,
  );
  // A current bridge with no receipt is adopted, as omp's is below: the bytes are exactly this build's, so
  // writing them again changes nothing on disk and gives the file the receipt that lets a later build
  // refresh it. The broker's own auto-install creates such files when it cannot take the lock to record one.
  const installPiBridge = options.inspection.agents.some((agent) => agent.id === 'pi' && agent.state === 'supported')
    && (piBridgeOwnership.status === 'missing'
      || piBridgeOwnership.status === 'owned-stale'
      || (piBridgeOwnership.status === 'owned-current' && !piBridgeOwnership.receiptMatchesCurrentPackage)
      || (piBridgeOwnership.status === 'legacy-unreceipted' && options.choices.replaceLegacyPiBridge === true));
  if (installPiBridge) {
    const replacingLegacy = piBridgeOwnership.status === 'legacy-unreceipted';
    const refreshingStale = piBridgeOwnership.status === 'owned-stale';
    actions.push(planned({
      kind: 'pi-bridge',
      path: options.inspection.piBridge.path,
      ...(replacingLegacy ? { replaceLegacy: true } : {}),
    }, {
      id: 'pi-bridge.install',
      title: replacingLegacy
        ? 'Replace the known legacy Pi bridge'
        : refreshingStale ? 'Refresh the packaged Pi bridge' : 'Install packaged Pi bridge',
      reversible: true,
    }));
  }
  const ompBridgeOwnership = decideBridgeOwnership(
    OMP_BRIDGE_OWNERSHIP_SPEC,
    options.inspection.installState,
    options.inspection.ompBridge,
  );
  const ompBridgeMigration = inspectOmpBridgeTargetMigration(
    options.inspection.installState,
    options.inspection.ompAgentDir,
  );
  const installOmpBridge = options.inspection.agents.some((agent) => agent.id === 'omp' && agent.state === 'supported')
    && (ompBridgeMigration.status === 'eligible'
      || ompBridgeOwnership.status === 'missing'
      || ompBridgeOwnership.status === 'owned-stale'
      || (ompBridgeOwnership.status === 'owned-current'
        && !ompBridgeOwnership.receiptMatchesCurrentPackage));
  if (installOmpBridge) {
    const migratingTarget = ompBridgeMigration.status === 'eligible';
    const refreshingStale = ompBridgeOwnership.status === 'owned-stale';
    actions.push(planned({
      kind: 'omp-bridge',
      path: options.inspection.ompBridge.path,
      ...(migratingTarget ? { previousPath: ompBridgeMigration.previousTarget } : {}),
    }, {
      id: 'omp-bridge.install',
      title: migratingTarget
        ? 'Move the packaged omp bridge'
        : refreshingStale ? 'Refresh the packaged omp bridge' : 'Install packaged omp bridge',
      reversible: true,
    }));
  }
  // The Claude mod. The decision came from inspection; this decides only what to DO about it.
  //
  // Four outcomes, and the two that look similar are not:
  //  - `install` / `refresh` when the host is offered the mod, the operator wants it, and the directory is
  //    absent or is our own receipt-proven copy from an older build. Those are the only states setup writes.
  //    A mod removed inside Claude is sticky, and only an answer given THIS run puts it back.
  //  - `remove` when the operator declined and something of ours is still installed. A decline has to
  //    actually take the thing away, on a host where it was installed by an earlier run.
  //  - nothing, when it is already current.
  //  - a stated skip, when cosyncing's OWN ownership proof is broken (`unowned`, `receipt-invalid`) or a
  //    security check failed (`unsafe`, `unreadable`). Writing over bytes the receipt cannot prove is what
  //    the ownership rules forbid, so the directory is left alone and the run says so; but the mod is never
  //    the reason setup does not complete, so it is not a blocker.
  const claudeModDecision = claudeModDecisionForRun(options.inspection, options.choices);
  const claudeModAnsweredYes = options.choices.claudeModAnsweredThisRun === true
    && options.choices.installClaudeMod === true;
  const claudeModWritable = ['absent', 'owned-stale'].includes(claudeModDecision.status)
    || (claudeModDecision.status === 'removed-in-claude' && claudeModAnsweredYes);
  const installClaudeMod = claudeModDecision.support.supported
    && options.choices.installClaudeMod !== false
    && claudeModWritable;
  // Refreshing means the mod is in Claude now and stays there whatever happens to this run. A copy the
  // person removed inside Claude, or one Claude does not list, is a fresh install, and a fresh install
  // that fails takes back what it added.
  const claudeModRefreshing = installClaudeMod
    && claudeModDecision.status === 'owned-stale'
    && claudeModDecision.settings.status === 'enabled';
  // A host that cannot run the mod at all plans NOTHING, in either direction. This used to fall
  // through to the remove branch, because the presenter answers an unsupported host with `false`
  // and that answer reaches here as a decline: setup then planned `claude plugin uninstall` on a
  // host with no runnable `claude`, which is a blocker for a person who never had the mod and
  // whose Claude is simply too old.
  const removeClaudeMod = claudeModDecision.support.supported
    && options.choices.installClaudeMod === false
    && claudeModRemovable(claudeModDecision);
  const claudeModIntent: 'install' | 'remove' | 'none' =
    removeClaudeMod ? 'remove' : installClaudeMod ? 'install' : 'none';
  if (installClaudeMod || removeClaudeMod) {
    actions.push(planned({
      kind: 'claude-mod',
      intent: removeClaudeMod ? 'remove' : 'install',
      marketplaceDir: claudeModDecision.marketplaceDir,
      refreshing: claudeModRefreshing,
    }, {
      id: 'claude-mod.marketplace',
      title: removeClaudeMod
        ? 'Remove the cosyncing Claude mod'
        : claudeModRefreshing
          ? 'Refresh the cosyncing Claude mod'
          : 'Install the cosyncing Claude mod',
      reversible: true,
    }));
  }
  const claudeModSkip = claudeModDecision.support.supported
    && options.choices.installClaudeMod !== false
    && (claudeModDecision.status === 'unowned'
      || claudeModDecision.status === 'receipt-invalid'
      || claudeModDecision.status === 'unsafe'
      || claudeModDecision.status === 'unreadable')
    ? { status: claudeModDecision.status, marketplaceDir: claudeModDecision.marketplaceDir }
    : undefined;
  const blockingIssues = [...options.inspection.blockingIssues];
  // Bootstrap copy. Planned whenever the home copy is not byte-identical to the running packaged executable,
  // or its measured receipt is missing/stale — so a first npm install copies, an `npm update` re-copies, and
  // an unchanged re-run plans nothing.
  const installedBinary = options.inspection.installedBinary;
  const needsInstalledBinary = installedBinary.status !== 'not-applicable'
    && (installedBinary.status !== 'current' || !installedBinaryReceiptCurrent(options.inspection));
  if (installedBinary.status === 'unsafe') {
    blockingIssues.push({
      code: 'installed-binary-unsafe',
      summary: `The existing ${installedBinary.path} is a symlink, a non-regular file, or not owned by this user.`,
      remediation: `Move or remove ${installedBinary.path} explicitly, then rerun setup; setup never replaces an unowned installed binary.`,
    });
  } else if (installedBinary.status === 'source-unreadable') {
    blockingIssues.push({
      code: 'installed-binary-source-unreadable',
      summary: 'The running packaged executable cannot be read, so it cannot be installed into the state home.',
      remediation: `Reinstall the ${PRODUCT_IDENTITY.productName} package and rerun setup.`,
    });
  }
  // The bootstrap copy is DECIDED here but only unshifted into `actions` far below, after the service
  // decision, so that it lands ahead of `service.systemd` at execution time. Every predicate that asks
  // "is any mutation pending?" must therefore add this term explicitly instead of reading `actions.length`:
  // replacing the binary under an active service leaves the unit executing the deleted image (`/proc/PID/exe
  // -> ".../bin/cosyncing (deleted)"`) and serving the previous build's routes until someone restarts it by
  // hand.
  const plansInstalledBinary = needsInstalledBinary
    && !blockingIssues.some((issue) => issue.code.startsWith('installed-binary-'));
  const plansLegacyCodexMigration = options.choices.migrateLegacyCodexDaemon === true
    && options.inspection.legacyCodexDaemon?.state === 'detected';
  const mutationsPending = (): boolean => actions.length > 0 || plansInstalledBinary || plansLegacyCodexMigration;

  const skillReceipts = options.inspection.agentSkills.map((target) => ({
    target,
    matches: matchingAgentSkillReceipt(options.inspection, target),
    ownedStale: agentSkillOwnedStale(options.inspection, target),
  }));
  // A receipt-proved owned-stale copy is a safe in-place upgrade, not a blocking drift.
  const unsafeSkill = skillReceipts.find(({ target, ownedStale }) =>
    !['missing', 'owned'].includes(target.status)
      && !ownedStale
      && !(target.status === 'known-legacy' && options.choices.upgradeLegacyAgentSkill === true));
  if (options.choices.installAgentSkill) {
    if (unsafeSkill) {
      const knownLegacy = unsafeSkill.target.status === 'known-legacy';
      const backupPath = `${unsafeSkill.target.path}.backup`;
      blockingIssues.push({
        code: `agent-skill-${unsafeSkill.target.id}-${unsafeSkill.target.status}`,
        summary: knownLegacy
          ? `The ${unsafeSkill.target.id} target is the known preceding cosyncing skill and needs explicit upgrade confirmation.`
          : `The ${unsafeSkill.target.id} cosyncing skill target is modified or unsafe and will be preserved.`,
        remediation: knownLegacy
          ? `Rerun setup and confirm the older skill upgrade, or back it up with: mv -- '${unsafeSkill.target.path}' '${backupPath}'`
          : `Move or reconcile ${unsafeSkill.target.path} explicitly, then rerun setup; unknown content is never overwritten.`,
        localized: {
          'zh-Hans': knownLegacy
            ? {
                summary: `${unsafeSkill.target.id} 目标是已知的上一版 cosyncing skill，升级前需要单独确认。`,
                remediation: `请重新运行安装并确认升级；或先备份：mv -- '${unsafeSkill.target.path}' '${backupPath}'`,
              }
            : {
                summary: `${unsafeSkill.target.id} 目标已修改或不安全，安装会原样保留。`,
                remediation: `请先明确移动或整理 ${unsafeSkill.target.path}，再重新运行安装；未知内容永远不会被覆盖。`,
              },
        },
      });
    } else if (skillReceipts.some(({ target, matches, ownedStale }) =>
        target.status === 'missing' || target.status === 'known-legacy' || ownedStale || !matches)) {
      const upgrading = skillReceipts.some(({ target, ownedStale }) => ownedStale || target.status === 'known-legacy');
      actions.push(planned({ kind: upgrading ? 'agent-skill-refresh' : 'agent-skill-install' }, {
        id: 'agent-skill.reconcile',
        title: upgrading ? 'Refresh the packaged cosyncing skill' : 'Install the cosyncing skill',
        reversible: true,
      }));
    }
  } else {
    const ownedReceipts = skillReceipts.filter(({ matches }) => matches);
    const driftedReceipt = ownedReceipts.find(({ target }) => !['missing', 'owned'].includes(target.status));
    if (driftedReceipt) {
      blockingIssues.push({
        code: `agent-skill-${driftedReceipt.target.id}-modified-preserved`,
        summary: `The receipt-owned ${driftedReceipt.target.id} skill changed and will be preserved.`,
        remediation: 'Restore the packaged copy before opting out, or remove the modified file manually.',
      });
    } else if (ownedReceipts.length > 0) {
      actions.push(planned({ kind: 'agent-skill-remove' },
        { id: 'agent-skill.reconcile', title: 'Remove package-owned cosyncing skills', reversible: true }));
    }
  }
  let opencodeShimSkip: SetupPlan['opencodeShimSkip'];
  if (options.choices.installOpencodeShim && !options.inspection.opencodeShim.routingSupported) {
    // Refused in WORDS, not by quietly doing nothing.
    //
    // Terminal routing works by sourcing a block from an interactive POSIX rc
    // file. No Windows shell reads one: `cmd` and PowerShell have their own
    // profile mechanisms. A Windows user with a `.bashrc` has it from Git Bash
    // or MSYS, so installing there would report success for a block the terminal
    // they actually type in never sources — which is worse than declining, since
    // the operator would believe routing is on.
    //
    // `opencodeShimRcCandidates` already returns nothing on Windows, so nothing
    // can be written either way; this is what makes the operator aware of it
    // rather than leaving them to notice the feature silently does nothing.
    blockingIssues.push({
      code: 'opencode-shim-unsupported-platform',
      summary: 'Terminal routing for opencode is not available on Windows.',
      remediation: 'Deselect terminal routing and rerun setup. It routes by sourcing a block from an '
        + 'interactive POSIX shell rc file, which no Windows shell reads.',
    });
  } else if (options.choices.installOpencodeShim) {
    const shim = options.inspection.opencodeShim;
    const shimOwnedStale = opencodeShimOwnedStale(options.inspection);
    // 'foreign' (symlink/unsafe) and 'drifted'-without-a-receipt (a user edit) are preserved untouched. Only a
    // 'drifted' script the receipt proves WE installed (a previous package version) is a safe in-place upgrade.
    // Preserving it is a stated skip, not a blocker: it once refused the whole run, so one edited script
    // held back the bridges, the skill and the service with it.
    if (shim.shimStatus === 'foreign' || (shim.shimStatus === 'drifted' && !shimOwnedStale)) {
      opencodeShimSkip = { status: shim.shimStatus === 'foreign' ? 'unsafe' : 'modified', shimPath: shim.shimPath };
    } else {
      // Work is pending when R1 is not owned (missing, or an owned-stale previous version to upgrade), or any
      // EXISTING rc file's block is absent, owned-stale (a drifted port/host or older format we re-canonicalize
      // in place), or foreign (surfaced as a preserved-and-warned block). rc files that do not exist ('no-file')
      // are never created; unsafe/symlinked rc files are skipped.
      const blockPending = shim.rc.some(({ state }) => state === 'absent' || state === 'owned-stale' || state === 'foreign');
      if (shim.shimStatus !== 'owned' || blockPending) {
        actions.push(planned({ kind: 'opencode-shim' }, {
          id: 'opencode-shim.reconcile',
          title: shimOwnedStale ? 'Upgrade the cosyncing opencode shim' : 'Route terminal opencode to the shared serve',
          reversible: true,
        }));
      }
    }
  }
  const ownership = durableServiceOwnership(options.inspection);
  const serviceStatus = options.inspection.durableServiceStatus;
  const serviceArtifactsPresent = !!serviceStatus && (
    serviceStatus.definition !== 'missing'
    || serviceStatus.environment !== 'missing'
    || serviceStatus.enabled !== 'disabled'
    || serviceStatus.active !== 'inactive'
  );
  const metadataCurrent = installMetadataMatches(options.inspection, options.choices);
  const provider = options.inspection.durableServiceProvider;
  let serviceAction: 'installed' | 'absent' | undefined;
  if (durableServiceChoice(options.choices)) {
    if (!options.inspection.durableServiceAvailable || !serviceStatus?.supported) {
      blockingIssues.push({
        code: `${provider}-user-unavailable`,
        summary: `A usable ${provider} user service manager is required for persistent service mode.`,
        remediation: provider === 'launchd'
          ? 'Sign in to a macOS GUI session so launchd can own the agent, or choose foreground mode.'
          : provider === 'task-scheduler'
            // Windows was being told to enable a systemd user manager, and about WSL. The Scheduled Task
            // is registered with an interactive token, so an interactive sign-in is the actual condition.
            ? 'Sign in to Windows interactively so the Scheduled Task can run as you, or choose foreground mode.'
            : 'Enable the systemd user manager or choose foreground mode. WSL without systemd supports foreground mode only.',
      });
    } else {
      if (serviceStatus.definition === 'unsafe' || serviceStatus.environment === 'unsafe'
          || ((serviceStatus.definition !== 'missing' || serviceStatus.environment !== 'missing') && !ownership.serviceFiles)) {
        blockingIssues.push({
          code: `${provider}-definition-unowned`,
          summary: `The existing ${PRODUCT_IDENTITY.productName} ${provider} definition is unsafe or is not proven to be package-owned.`,
          remediation: `Preserve the existing files and run \`${PRODUCT_IDENTITY.primaryBinary} repair\` to reconcile ownership explicitly.`,
        });
      }
      if (serviceStatus.enabled === 'unknown' || serviceStatus.active === 'unknown' || serviceStatus.active === 'transitioning') {
        blockingIssues.push({
          code: `${provider}-status-inconclusive`,
          summary: `The current ${PRODUCT_IDENTITY.productName} ${provider} service posture cannot be determined safely.`,
          remediation: `Wait for ${provider} to settle, inspect the service, and rerun setup.`,
        });
      }
      if (options.choices.enableLingering && serviceStatus.lingering === 'unknown') {
        blockingIssues.push({
          code: 'systemd-lingering-unavailable',
          summary: 'Linux user lingering cannot be inspected on this host.',
          remediation: 'Decline lingering or make loginctl available, then rerun setup.',
        });
      }
      if (options.inspection.portStatus === 'owned-running' && serviceStatus.active !== 'active') {
        blockingIssues.push({
          code: 'foreground-broker-running',
          summary: `A ${PRODUCT_IDENTITY.productName} broker is running outside the selected ${provider} service.`,
          remediation: 'Stop the foreground broker explicitly, then rerun setup; setup never races a second broker onto the port.',
        });
      }
      const needsServiceReconcile = serviceStatus.definition !== 'current'
        || serviceStatus.environment !== 'current'
        || serviceStatus.enabled !== 'enabled'
        || serviceStatus.active !== 'active'
        || (options.choices.enableLingering && serviceStatus.lingering !== 'enabled')
        || mutationsPending()
        || !options.inspection.installState.committed
        || !metadataCurrent;
      if (needsServiceReconcile) serviceAction = 'installed';
    }
  } else if (ownership.serviceFiles || ownership.lingering) {
    if (!options.inspection.durableServiceAvailable || !serviceStatus?.supported) {
      blockingIssues.push({
        code: `${provider}-removal-unavailable`,
        summary: `The package-owned ${provider} service cannot be removed because the user manager is unavailable.`,
        remediation: `Restore the ${provider} user service manager, then rerun setup or use \`${PRODUCT_IDENTITY.primaryBinary} repair\`.`,
      });
    } else if (serviceStatus.definition === 'unsafe' || serviceStatus.environment === 'unsafe'
        || serviceStatus.enabled === 'unknown' || serviceStatus.active === 'unknown'
        || serviceStatus.active === 'transitioning') {
      blockingIssues.push({
        code: `${provider}-removal-inconclusive`,
        summary: `The package-owned ${provider} service is not in a safely removable posture.`,
        remediation: 'Inspect the installed service, wait for transitions to settle, and rerun setup.',
      });
    } else {
      serviceAction = 'absent';
    }
  } else if (serviceArtifactsPresent) {
    blockingIssues.push({
      code: `${provider}-definition-unowned`,
      summary: `An existing ${PRODUCT_IDENTITY.productName} ${provider} service is not proven to be package-owned.`,
      remediation: `Setup will preserve it. Reconcile ownership explicitly with \`${PRODUCT_IDENTITY.primaryBinary} repair\` before committing foreground mode.`,
    });
  }
  if (serviceAction) {
    // The plan/journal action id stays `service.systemd` on both hosts: it names the one durable-service step
    // in the shared transaction catalog, and renaming it per host would invalidate in-flight journals for no
    // operator-visible gain (the title and summary below are what the wizard actually shows).
    actions.unshift(planned(
      serviceAction === 'installed'
        ? { kind: 'service-install', definitionPath: options.inspection.durableServiceDefinitionPath ?? '' }
        : { kind: 'service-remove', provider, product: PRODUCT_IDENTITY.productName },
      {
        id: 'service.systemd',
        title: serviceAction === 'installed'
          ? `Reconcile ${provider} user service`
          : `Remove ${provider} user service`,
        reversible: true,
      },
    ));
  }
  if (plansLegacyCodexMigration) {
    actions.push(planned(
      { kind: 'codex-legacy-daemon-migration' },
      {
        id: 'codex.daemon.migrate-legacy',
        title: 'Migrate the legacy Codex app server',
        reversible: false,
      },
    ));
  }
  if (options.inspection.portStatus === 'owned-running' && mutationsPending() && !serviceAction) {
    blockingIssues.push({
      code: 'foreground-broker-reconfigure-required',
      summary: 'The foreground broker is running while setup changes are pending.',
      remediation: 'Stop the foreground broker explicitly and rerun setup; only an owned service can be coordinated automatically.',
    });
  }
  // Unshifted LAST so it lands ahead of `service.systemd`: the unit's ExecStart names the home copy, and the
  // post-commit verification starts the service, so the binary must be in place before either happens.
  if (plansInstalledBinary) {
    actions.unshift(planned(
      { kind: 'binary-install', version: options.inspection.version, path: installedBinary.path },
      {
        id: 'binary.install',
        title: installedBinary.status === 'stale'
          ? 'Update the installed broker binary'
          : 'Install the broker binary into the state home',
        reversible: true,
      },
    ));
  }
  const requiresCommit = !options.inspection.installState.committed
    || actions.length > 0
    || !metadataCurrent;
  const mutationSteps: SetupMutationStep[] = [
    ...extraSteps,
    ...actions.map((action) => action.step),
    ...(requiresCommit
      ? [{
        kind: 'commit-receipts' as const,
        installStatePath: join(options.inspection.stateHome, 'install-state.json'),
      }]
      : []),
  ];
  const mutationSummary = mutationSteps.map((step) => english.planStep(step));
  // The structured step is a rendering input, not part of the plan's identity. Dropping it here keeps the
  // journal bytes and the plan hash exactly what they were, so an in-flight transaction written by an
  // earlier build still recovers and adding a language cannot invalidate one.
  const planActions: SetupPlanAction[] = actions.map(({ step: _step, ...action }) => action);
  const planHash = hash({
    preconditionHash: options.inspection.preconditionHash,
    choices: options.choices,
    acknowledgedAt,
    targetConfig,
    actions: planActions,
    requiresCommit,
    installationId: options.installationId,
  });
  const transaction: SetupTransactionPlan = {
    schemaVersion: 1,
    id: `setup-${planHash.slice(0, 24)}`,
    preconditionHash: options.inspection.preconditionHash,
    ...(options.installationId ? { installationId: options.installationId } : {}),
    ...(claudeModIntent === 'none' ? {} : { claudeModIntent }),
    actions: planActions,
  };
  return {
    schemaVersion: 1,
    transaction,
    choices: options.choices,
    acknowledgedAt,
    desiredSetupState,
    targetConfig,
    installPiBridge,
    installOmpBridge,
    claudeModIntent,
    claudeModRefreshing,
    ...(claudeModSkip ? { claudeModSkip } : {}),
    ...(opencodeShimSkip ? { opencodeShimSkip } : {}),
    requiresCommit,
    noOp: actions.length === 0 && !requiresCommit,
    actions: planActions,
    blockingIssues: uniqueIssues(blockingIssues),
    mutationSummary,
    mutationSteps,
  };
}

function actionInputs(options: {
  inspection: SetupInspection;
  plan: SetupPlan;
  context: SetupDiagnosisContext;
  buildInfo: Readonly<BuildInfo>;
  executablePath: string;
  installationId: string;
  aliasPath?: string;
  now?: () => Date;
  /** Where the mod step reports an outcome it could not finish, for this run's summary. */
  claudeModReport?: (outcome: ClaudeModOutcomeRecord) => void;
}): SetupActionInputs {
  const removeResourceIds: string[] = [];
  const removeAgentSkillResourceIds: string[] = [];
  if (options.inspection.installState.committed
      && options.inspection.installState.state.resources.some(
        (resource) => resource.id === LEGACY_TAILSCALE_RESOURCE_ID,
      )) {
    removeResourceIds.push(LEGACY_TAILSCALE_RESOURCE_ID);
  }
  if (options.plan.choices.service === 'foreground'
      && options.plan.actions.some((action) => action.id === 'service.systemd')) {
    removeResourceIds.push(...SERVICE_RESOURCE_IDS);
  }
  if (!options.plan.choices.installAgentSkill
      && options.plan.actions.some((action) => action.id === 'agent-skill.reconcile')) {
    for (const target of options.inspection.agentSkills) {
      if (matchingAgentSkillReceipt(options.inspection, target)) {
        removeResourceIds.push(target.resourceId);
        removeAgentSkillResourceIds.push(target.resourceId);
      }
    }
  }
  // The mod's receipt describes a directory this run is deleting, so the ledger has to stop claiming it.
  // Nothing else drops it: the setup transaction only ADDS resources from action outcomes, and the
  // uninstall path has its own retained-resource filter. Leaving it behind would have the install ledger
  // name a marketplace directory that no longer exists, which reads as a broken install to doctor and
  // makes the next run plan a refresh over a decline the operator just made.
  if (options.plan.claudeModIntent === 'remove') {
    removeResourceIds.push(CLAUDE_MOD_RESOURCE_ID);
  }
  return {
    home: options.inspection.stateHome,
    config: options.plan.targetConfig,
    setupState: options.plan.desiredSetupState,
    piAgentDir: options.inspection.piAgentDir,
    installPiBridge: options.plan.installPiBridge,
    replaceLegacyPiBridge: options.plan.choices.replaceLegacyPiBridge,
    piBridgePrecondition: options.plan.installPiBridge
      ? piBridgeOwnershipPrecondition(decidePiBridgeOwnership(
          options.inspection.installState,
          options.inspection.piBridge,
        ))
      : undefined,
    ompAgentDir: options.inspection.ompAgentDir,
    installOmpBridge: options.plan.installOmpBridge,
    ompBridgePrecondition: options.plan.installOmpBridge
      ? piBridgeOwnershipPrecondition(decideBridgeOwnership(
          OMP_BRIDGE_OWNERSHIP_SPEC,
          options.inspection.installState,
          options.inspection.ompBridge,
        ))
      : undefined,
    ...(() => {
      if (!options.plan.installOmpBridge) return {};
      const migration = inspectOmpBridgeTargetMigration(
        options.inspection.installState,
        options.inspection.ompAgentDir,
      );
      return migration.status === 'eligible'
        ? {
            ompBridgePreviousTarget: migration.previousTarget,
            ompBridgeMigrationPrecondition: ompBridgeTargetMigrationPrecondition(migration),
          }
        : {};
    })(),
    durableStatePermissionRepairs: options.inspection.durableStatePermissionRepairs ?? [],
    agentSkillTargets: options.inspection.agentSkills,
    installAgentSkill: options.plan.choices.installAgentSkill,
    upgradeLegacyAgentSkill: options.plan.choices.upgradeLegacyAgentSkill,
    removeAgentSkillResourceIds,
    opencodeShimRcTargets: options.inspection.opencodeShim.rc.map(({ id, resourceId, path }) => ({ id, resourceId, path })),
    installOpencodeShim: options.plan.choices.installOpencodeShim,
    opencodeShimStaleUpgrade: opencodeShimOwnedStale(options.inspection),
    opencodeShimPort: opencodeShimPort(options.context.env.OPENCODE_URL),
    opencodeShimHost: opencodeShimHost(options.context.env.OPENCODE_URL),
    // Only when the plan actually does something. An absent input means the action is a declared no-op:
    // no row, no CLI call, no receipt, and nothing for a rollback to reverse.
    claudeMod: options.plan.claudeModIntent === 'none' ? undefined : {
      intent: options.plan.claudeModIntent as 'install' | 'remove',
      // From this run's decision, which the plan carries. The inspection's status is the STORED answer's
      // view, and reading it here called a reinstall over a removal a refresh.
      refreshing: options.plan.claudeModRefreshing,
      marketplaceDir: options.inspection.claudeMod.marketplaceDir,
      settingsPath: options.inspection.claudeMod.settings.settingsPath,
      version: options.buildInfo.version,
      env: options.context.env,
      socketPath: options.inspection.claudeMod.socketPath,
      ...(options.inspection.claudeMod.receipt ? { previousReceipt: options.inspection.claudeMod.receipt } : {}),
      ...(options.claudeModReport ? { report: options.claudeModReport } : {}),
      // Resolved again here rather than carried from inspection: the operator's PATH can differ between
      // the two, and the CLI must be the one this process can actually exec. `claude` as a last resort
      // keeps the failure inside the runner's own "executable not found" line instead of a crash here.
      claudeBin: claudeModCommandBinary(options.context.env, options.context.resolveExecutable),
      precondition: claudeModPlanPrecondition(
        options.inspection.claudeMod.copy,
        options.inspection.claudeMod.settings,
      ),
    },
    installMetadata: {
      installationId: options.installationId,
      version: options.buildInfo.version,
      packaged: options.buildInfo.packaged,
      executablePath: options.executablePath,
      aliasPath: options.aliasPath,
      serviceChoice: options.plan.choices.service,
      systemdLingeringRequested: options.plan.choices.enableLingering,
    },
    removeResourceIds,
    ...(hasLegacyConnectivityIntent(options.inspection.setupState)
      || removeResourceIds.includes(LEGACY_TAILSCALE_RESOURCE_ID)
      ? {
          legacyConnectivityMigration: {
            preservedTargets: options.inspection.installState.committed
              ? options.inspection.installState.state.resources
                .filter((resource) => resource.id === LEGACY_TAILSCALE_RESOURCE_ID)
                .map((resource) => resource.target)
              : [],
          },
        }
      : {}),
    now: options.now,
  };
}

function createLegacyCodexDaemonSetupAction(options: {
  expected?: LegacyCodexDaemonProcess;
  migrated?: (evidence: CodexDaemonOwnershipEvidence) => void;
}): SetupTransactionAction {
  return {
    id: 'codex.daemon.migrate-legacy',
    prepare: () => ({ kind: 'codex-daemon-migration', data: {} }),
    apply: async () => {
      if (!options.expected) throw new Error('The confirmed legacy Codex daemon identity is unavailable.');
      options.migrated?.(await migrateLegacyCodexDaemon(options.expected));
    },
    verify: async () => codexDaemonIsManaged(
      await readCodexDaemonVersion(options.expected?.managerExecutable),
    ),
    // The old direct-launch process cannot be recreated safely. Once takeover succeeds, preserving the
    // newly managed daemon is the only honest rollback posture; its ownership is recorded by runSetup.
    rollback: () => {},
  };
}

async function verifySetup(options: {
  plan: SetupPlan;
  inspection: SetupInspection;
  context: SetupDiagnosisContext;
}): Promise<boolean> {
  const config = inspectBrokerConfig(options.inspection.stateHome);
  if (config.status !== 'ok' || JSON.stringify(config.config) !== JSON.stringify(options.plan.targetConfig)) return false;
  // A packaged install is only coherent once the canonical home copy exists and matches this build; the
  // service unit, upgrade, and uninstall all address that exact file.
  if (options.inspection.installedBinary.status !== 'not-applicable'
      && inspectInstalledBinary({
        home: options.inspection.stateHome,
        packaged: true,
        executablePath: options.inspection.installLocation,
      }).status !== 'current') {
    return false;
  }
  const broker = inspectBrokerToken(brokerTokenPath(options.inspection.stateHome));
  const piCredential = inspectPiIntegration(piIntegrationPath(options.inspection.stateHome));
  const ompCredential = inspectOmpIntegration(ompIntegrationPath(options.inspection.stateHome));
  if (broker.status !== 'ok' || piCredential.status !== 'ok' || ompCredential.status !== 'ok') return false;
  if (readPiIntegration(piCredential.path).internalUrl !== options.plan.targetConfig.broker.internalUrl) return false;
  if (readOmpIntegration(ompCredential.path).internalUrl !== options.plan.targetConfig.broker.internalUrl) return false;
  if (!setupStateMatches(readSetupState(options.inspection.stateHome), options.plan.desiredSetupState)) return false;
  if (options.plan.installPiBridge && inspectPiBridgeAsset(options.inspection.piAgentDir).status !== 'owned') return false;
  if (options.plan.installOmpBridge && inspectOmpBridgeAsset(options.inspection.ompAgentDir).status !== 'owned') return false;
  const skillStatus = inspectAgentSkills(options.context);
  if (options.plan.choices.installAgentSkill
      && !skillStatus.every((target) => target.status === 'owned')) {
    return false;
  }
  const cacheRoot = resolveArtifactCacheRoot(
    options.context.env.COSYNCING_CACHE_DIR?.trim()
      || join(options.context.homeDir, '.cache', PRODUCT_IDENTITY.cacheDirectoryName),
  );
  const durableAssessment = assessDurableStateForSetup(durableStateLayout({
    stateRoot: options.inspection.stateHome,
    cacheRoot,
  }));
  if (durableAssessment.blockers.length > 0 || durableAssessment.permissionRepairs.length > 0) {
    return false;
  }
  const port = await options.context.probeTcp('127.0.0.1', options.plan.targetConfig.broker.port);
  if (port === 'closed') return true;
  if (port !== 'open') return false;
  // `launchctl bootstrap` loads AND starts the agent inside apply, so by the time this runs the listener on
  // the broker port is our own just-started service. systemd defers its start to the post-commit health
  // check, so an open port there still means a foreign listener and must fail. A genuinely foreign listener
  // on either host is already refused at plan time (`broker-port-conflict` / `foreground-broker-running`),
  // and the post-commit check proves the responder is this broker before setup reports success.
  if (options.inspection.durableServiceProvider === 'launchd' && durableServiceChoice(options.plan.choices)) {
    return true;
  }
  return options.inspection.portStatus === 'owned-running';
}

/**
 * What the operator can open the moment setup returns, derived from the plan that was actually applied
 * rather than from what setup offered. Both presenters render this instead of composing URLs themselves, so
 * the outro cannot name an endpoint the plan did not produce.
 *
 * There is deliberately no external URL: connectivity is configured and owned outside cosyncing.
 */
export interface SetupAccessReport {
  /** Every credential, config file, and receipt this install owns lives under here. */
  stateHome: string;
  /** Loopback origin of the broker on this host. */
  loopbackUrl: string;
  /**
   * False when this build ships no Flutter web bundle — the npm tarball routinely does not. The outro must
   * then send the operator to a paired client instead of an app URL that would answer "not built".
   */
  webApp: boolean;
  /**
   * Whether a broker is PROVEN to be answering on `loopbackUrl` as setup returns. A configured URL is not a
   * served one: a foreground install completes with nothing running, and telling that operator to "open the
   * app on this machine" hands them a dead link. Only two things prove it — the post-commit health check
   * setup already performs when it installs the durable service, and an inspection that found the port
   * already owned by a healthy broker. Everything else is a URL to open AFTER starting one.
   */
  brokerListening: boolean;
}

function accessReport(
  inspection: SetupInspection,
  targetConfig?: BrokerConfig,
  brokerVerified = false,
): SetupAccessReport {
  const broker = (targetConfig ?? inspection.targetConfig).broker;
  return {
    stateHome: inspection.stateHome,
    loopbackUrl: broker.internalUrl,
    webApp: inspection.webAppAvailable,
    brokerListening: brokerVerified || inspection.portStatus === 'owned-running',
  };
}

function result(options: {
  status: SetupCommandResult['status'];
  exitCode: number;
  summaryCode: SetupSummaryCode;
  /** Interpolated by the `cancelled` summary only. */
  stage?: string;
  inspection: SetupInspection;
  recovered: boolean;
  /** The applied (or about-to-be-applied) plan's config, so the outro names the endpoints it produced. */
  targetConfig?: BrokerConfig;
  /** Set only where the transaction's post-commit health check ran and passed. See {@link SetupAccessReport}. */
  brokerVerified?: boolean;
  tokdash?: TokdashProvisionOutcome;
  claudeMod?: ClaudeModOutcomeRecord;
  legacyConnectivityMigration?: { preservedTargets: string[] };
  actions?: string[];
  issues?: readonly SetupBlockingIssue[];
  failure?: SetupFailureReport;
}): SetupCommandResult {
  return {
    schemaVersion: 1,
    status: options.status,
    exitCode: options.exitCode,
    summaryCode: options.summaryCode,
    summary: setupMessages('en').resultSummary(options.summaryCode, {
      binary: PRODUCT_IDENTITY.primaryBinary,
      stage: options.stage ?? '',
    }),
    actions: options.actions ?? [],
    agents: options.inspection.agents,
    access: accessReport(options.inspection, options.targetConfig, options.brokerVerified),
    recoveredInterruptedTransaction: options.recovered,
    ...(options.tokdash ? { tokdash: options.tokdash } : {}),
    ...(options.claudeMod ? { claudeMod: options.claudeMod } : {}),
    ...(options.legacyConnectivityMigration
      ? { legacyConnectivityMigration: options.legacyConnectivityMigration }
      : {}),
    ...(options.issues?.length ? { issueCodes: options.issues.map((issue) => issue.code) } : {}),
    ...(options.failure ? { failure: options.failure } : {}),
  };
}

function legacyConnectivityMigration(
  inspection: Readonly<SetupInspection>,
): SetupCommandResult['legacyConnectivityMigration'] {
  const preservedTargets = inspection.installState.committed
    ? inspection.installState.state.resources
      .filter((resource) => resource.id === LEGACY_TAILSCALE_RESOURCE_ID)
      .map((resource) => resource.target)
    : [];
  return hasLegacyConnectivityIntent(inspection.setupState) || preservedTargets.length > 0
    ? { preservedTargets }
    : undefined;
}

/**
 * Name the failing step the way the operator saw it in the plan. Plan actions carry a title; the two checks
 * that own no action — whole-plan verification and the post-commit service check — get the wording that says
 * what they were doing, because "verify-post-commit" tells nobody anything.
 */
function failureStepLabel(diagnostic: Readonly<SetupFailureDiagnostic>, plan: Readonly<SetupPlan>): string {
  const action = diagnostic.actionId
    ? plan.actions.find((candidate) => candidate.id === diagnostic.actionId)
    : undefined;
  if (action) return `${action.title} (${action.id})`;
  if (diagnostic.actionId) return diagnostic.actionId;
  if (diagnostic.code === 'verify-post-commit') return 'starting the installed broker service and verifying its health';
  if (diagnostic.code === 'verify-final') return 'verifying the applied plan';
  return `the ${diagnostic.stage} stage`;
}

function failureReport(home: string, plan: Readonly<SetupPlan>): SetupFailureReport | undefined {
  const diagnostic = readSetupFailureDiagnostic(home);
  if (!diagnostic) return undefined;
  return {
    step: failureStepLabel(diagnostic, plan),
    code: diagnostic.code,
    detail: diagnostic.detail,
    rollback: diagnostic.rollback,
    diagnosticPath: setupFailureDiagnosticPath(home),
  };
}

/** Close an update this run installed over. Never fails a committed setup: the next update checks again. */
function closeReplacedUpdate(home: string): void {
  try { closeUpdateReplacedBySetup(home); } catch { /* an unreadable journal is left for that check */ }
}

async function cancelled(
  dependencies: SetupDependencies,
  inspection: SetupInspection,
  recovered: boolean,
  stage: string,
): Promise<SetupCommandResult> {
  await dependencies.presenter.cancelled(stage);
  return result({
    status: 'cancelled',
    exitCode: 130,
    summaryCode: 'cancelled',
    stage,
    inspection,
    recovered,
  });
}

/**
 * Which of the three provisioning branches this host will take, so the prompt describes THAT one.
 *
 * Provisioning resolves both executables and skips the pipx step entirely when the tokdash command is
 * already there. The prompt used to read only `pipxAvailable`, so it promised a `pipx install` that would
 * not run, and told a host with the CLI installed but no pipx that nothing could be set up at all.
 */
export function tokdashProvisionCapability(
  inspection: Pick<SetupInspection, 'pipxAvailable' | 'tokdashAvailable'>,
): TokdashProvisionCapability {
  if (inspection.tokdashAvailable) return 'setup-only';
  return inspection.pipxAvailable ? 'install' : 'unavailable';
}

/**
 * Is there still Tokdash work for a rerun to do?
 *
 * One question, one record: has provisioning been proven finished AT THIS ENDPOINT? A marker is written only
 * once consent has been issued and the instance has answered, so anything else — no marker, a malformed one,
 * a marker for the URL the operator has since moved away from, a state file written by a build that never
 * wrote markers — means unfinished, and the rerun retries.
 *
 * The gate this replaces asked whether ownership existed and whether a progress note survived, which made
 * owned-resources-with-no-note look complete. A failed progress write then disabled the retry permanently:
 * the service was up, consent had never landed, and no rerun would ever try again.
 *
 * The retry itself is cheap and convergent — the probe inside reuses whatever answers, ownership decides what
 * is skipped, and the only command an already-finished host can attract is one idempotent re-consent, after
 * which the marker is written and the ordinary rerun evaluates nothing again.
 */
function tokdashProvisioningUnfinished(home: string, context: SetupDiagnosisContext): boolean {
  const endpoint = resolveTokdashEndpoint(context);
  return readTokdashCompletion(home)?.baseUrl !== endpoint.baseUrl;
}

/**
 * The one Tokdash step, shared by the post-commit path and the committed-rerun retry so both probe,
 * provision, and record identically. Never throws — `provisionTokdash` promises that, and this holds the
 * line if it ever breaks it, because a broker install is already committed by the time either caller runs.
 */
async function runTokdashProvisioning(options: {
  context: SetupDiagnosisContext;
  home: string;
  consented: boolean;
  runner?: TokdashCommandRunner;
  now?: () => Date;
}): Promise<TokdashProvisionOutcome> {
  const endpoint = resolveTokdashEndpoint(options.context);
  const owned = readTokdashOwnership(options.home);
  return provisionTokdash({
    context: options.context,
    endpoint,
    consented: options.consented,
    // Each ownership fact lands here the instant its mutation succeeds. A write that fails is NOT
    // swallowed: it throws back into provisioning, which reverses the mutation it could not record rather
    // than leaving external state behind that uninstall would have no right to remove.
    recordOwnership: (ownership) => { setTokdashOwnership(ownership, options.home); },
    // Read back in so a resumed run adds its facts to the earlier ones — and so it knows which mutations it
    // must NOT repeat. This is the only stored input to that decision; the rest is the live host.
    ...(owned ? { owned } : {}),
    // The marker only ever means "finished here". It is written last, it decides nothing inside
    // provisioning, and a failed write is swallowed there because absence is the retrying direction.
    recordCompletion: (completion) => { setTokdashCompletion(completion, options.home); },
    ...(options.runner ? { run: options.runner } : {}),
    ...(options.now ? { now: options.now } : {}),
  }).catch((error): TokdashProvisionOutcome => ({
    baseUrl: endpoint.baseUrl,
    status: 'unavailable',
    reason: 'not-answering',
    detail: error instanceof Error ? error.message : String(error),
  }));
}

function defaultAliasPath(executablePath: string): string | undefined {
  const candidate = join(dirname(executablePath), PRODUCT_IDENTITY.aliasBinary);
  return existsSync(candidate) ? candidate : undefined;
}

function createDurableProviderForSetup(options: {
  context: SetupDiagnosisContext;
  home: string;
  packaged: boolean;
  distribution: DistributionKind;
  executablePath: string;
  runtimePath?: string;
  version: string;
  versionKey: string;
  installationId?: string;
  taskSchedulerReceiptResources?: readonly InstalledResourceRecord[];
  agentExecutableDirectories?: readonly string[];
  agentExecutableOverrides?: Readonly<ServiceAgentExecutableOverrides>;
  agentDataPathOverrides?: Readonly<ServiceAgentDataPathOverrides>;
  agentConfigurationOverrides?: Readonly<ServiceAgentConfigurationOverrides>;
  proxyEnvironment?: Readonly<ServiceProxyEnvironment>;
  factory?: (options: DurableServiceProviderOptions) => DurableServiceProvider;
}): DurableServiceProvider {
  const cacheRoot = resolveArtifactCacheRoot(
    options.context.env.COSYNCING_CACHE_DIR?.trim()
      || join(options.context.homeDir, '.cache', PRODUCT_IDENTITY.cacheDirectoryName),
  );
  return (options.factory ?? createDurableServiceProvider)({
    context: options.context,
    homeDir: options.context.homeDir,
    stateHome: options.home,
    ...(options.installationId ? { installationId: options.installationId } : {}),
    versionKey: options.versionKey,
    taskSchedulerReceiptResources: options.taskSchedulerReceiptResources ?? [],
    cacheRoot,
    // Must match inspectSetupEnvironment's provider exactly, or the written unit reads back as drifted.
    executablePath: serviceExecutablePath(options),
    acquisitionExecutablePath: options.executablePath,
    distribution: options.distribution,
    ...(options.runtimePath ? { runtimePath: options.runtimePath } : {}),
    agentExecutableDirectories: options.agentExecutableDirectories
      ?? serviceAgentExecutableDirectories(options.context),
    agentExecutableOverrides: options.agentExecutableOverrides
      ?? serviceAgentExecutableOverrides(options.context),
    agentDataPathOverrides: options.agentDataPathOverrides
      ?? piFamilyServiceDataPathOverrides(options.context),
    agentConfigurationOverrides: options.agentConfigurationOverrides
      ?? serviceAgentConfigurationOverrides(options.context.env, options.context.platform),
    proxyEnvironment: options.proxyEnvironment
      ?? serviceProxyEnvironment(options.context.env, options.context.platform),
    webDir: serviceFlutterWebRoot({
      override: options.context.env.COSYNCING_WEB_DIR,
      packaged: options.packaged,
      executablePath: options.executablePath,
      version: options.version,
    }),
  });
}

export async function runSetup(dependencies: SetupDependencies): Promise<SetupCommandResult> {
  const home = dependencies.home ?? setupStateHome();
  const baseContext = dependencies.context ?? createSetupDiagnosisContext();
  const inspect = dependencies.inspectEnvironment ?? inspectSetupEnvironment;
  const acquireLock = dependencies.acquireLock ?? ((options) => acquireInstallationLock(options));
  const catalogFactory = dependencies.actionCatalogFactory ?? createSetupActionCatalog;
  const aliasPath = dependencies.aliasPath ?? defaultAliasPath(dependencies.executablePath);
  // Read the journal BEFORE choosing an identity. An interrupted first install has no committed receipt yet;
  // its journal is the only durable source for the marker already written into provider-owned objects.
  const pendingJournal = readSetupTransactionJournal(home);
  const existingInstall = inspectInstallState(home);
  const context = setupContextWithOwnedServiceOverrides(baseContext, existingInstall, home);
  const installationId = pendingJournal?.plan.installationId
    ?? (existingInstall.committed && existingInstall.state.installationId
    ? existingInstall.state.installationId
    : randomUUID());
  let recovered = false;

  // Interrupted setup is always rolled back to its journaled pre-state before a fresh inspection/plan.
  if (pendingJournal) {
    const lock = acquireLock({ command: 'setup', home });
    try {
      const recoveryInputs: SetupActionInputs = {
        home,
        config: defaultBrokerConfig(),
        setupState: readSetupState(home),
        piAgentDir: resolvePiDialectPaths(PI_DIALECT, { ...context.env, HOME: context.homeDir }).agentDir,
        installPiBridge: true,
        ompAgentDir: resolvePiDialectPaths(OMP_DIALECT, { ...context.env, HOME: context.homeDir }).agentDir,
        installOmpBridge: true,
        durableStatePermissionRepairs: [],
        agentSkillTargets: agentSkillTargets(context),
        installAgentSkill: true,
        removeAgentSkillResourceIds: [],
        opencodeShimRcTargets: opencodeShimRcCandidates(context),
        installOpencodeShim: true,
        opencodeShimPort: opencodeShimPort(context.env.OPENCODE_URL),
        // A mod step the journal says was reached has to be REVERSED, and the catalog only builds a
        // real action when the inputs name one. Left out, recovery got a declared no-op with no
        // rollback: the interrupted run's marketplace directory, its Claude entries and its receipt
        // all stayed on the machine behind a setup that reported it had rolled the run back.
        // The journal's own plan row is the source of the intent; nothing is re-decided here,
        // because what recovery reverses is the decision the interrupted run made.
        ...(() => {
          const intent = pendingJournal.plan.claudeModIntent;
          if (intent !== 'install' && intent !== 'remove') return {};
          return {
            claudeMod: {
              intent,
              // Derived, not read back: the journal records the direction and the precondition, and the
              // directory's location is fixed by contract, which is the point of it being under the
              // state home rather than beside the executable.
              marketplaceDir: claudeModMarketplaceDir(home),
              settingsPath: claudeUserSettingsPath(context.homeDir, context.env),
              version: dependencies.buildInfo.version,
              claudeBin: claudeModCommandBinary(context.env, context.resolveExecutable),
              // The rollback record says what to reverse and where the previous copy is; this only
              // supplies the CLI, in the environment the interrupted run would have used.
              env: context.env,
            },
          };
        })(),
        installMetadata: {
          installationId,
          version: dependencies.buildInfo.version,
          packaged: dependencies.buildInfo.packaged,
          executablePath: dependencies.executablePath,
          aliasPath,
          serviceChoice: 'foreground',
          systemdLingeringRequested: false,
        },
        now: dependencies.now,
      };
      const recoveryCatalog = catalogFactory(recoveryInputs);
      const recoveryActions = [...recoveryCatalog.actions];
      if (pendingJournal.plan.actions.some((action) => action.id === 'codex.daemon.migrate-legacy')) {
        recoveryActions.push(createLegacyCodexDaemonSetupAction({}));
      }
      if (pendingJournal.plan.actions.some((action) => action.id === 'service.systemd')) {
        const recoveryProvider = createDurableProviderForSetup({
          context,
          home,
          packaged: dependencies.buildInfo.packaged,
          distribution: dependencies.buildInfo.distribution,
          executablePath: dependencies.executablePath,
          ...(dependencies.runtimePath ? { runtimePath: dependencies.runtimePath } : {}),
          version: dependencies.buildInfo.version,
          versionKey: windowsServiceVersionKey(dependencies.buildInfo),
          installationId,
          taskSchedulerReceiptResources: existingInstall.committed
            ? existingInstall.state.resources
            : [],
          agentExecutableDirectories: serviceAgentExecutableDirectories(context),
          agentExecutableOverrides: serviceAgentExecutableOverrides(context),
          factory: dependencies.durableServiceProviderFactory ?? dependencies.systemdProviderFactory,
        });
        recoveryActions.unshift(createDurableServiceSetupAction(recoveryProvider, {
          desired: 'installed',
          enableLingering: false,
          lingeringAlreadyOwned: false,
        }));
      }
      recovered = await recoverSetupTransaction({
        home,
        actions: recoveryActions,
        commitAction: recoveryCatalog.commitAction,
      });
    } finally {
      lock.release();
    }
    if (recovered) {
      await dependencies.presenter.recoveredInterruptedTransaction(
        normalizeSetupLanguage(readSetupState(home).language) ?? DEFAULT_SETUP_LANGUAGE,
      );
    }
  }

  let brokerPort: number | undefined;
  const inspectCandidate = () => inspect({
    buildInfo: dependencies.buildInfo,
    executablePath: dependencies.executablePath,
    ...(dependencies.runtimePath ? { runtimePath: dependencies.runtimePath } : {}),
    home,
    context: baseContext,
    installationId,
    durableServiceProviderFactory: dependencies.durableServiceProviderFactory ?? dependencies.systemdProviderFactory,
    inspectLegacyCodexDaemon: dependencies.inspectLegacyCodexDaemon,
    brokerPort,
    ...(dependencies.claudePolicyRoots ? { claudePolicyRoots: dependencies.claudePolicyRoots } : {}),
  });
  let inspection = await inspectCandidate();
  // FIRST prompt, ahead of the intro panels: every panel below is copy, and copy needs a language before it
  // can be rendered. Cancelling here is a cancel like any other — nothing has been mutated yet.
  const language = await dependencies.presenter.chooseLanguage(inspection);
  if (language === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'language choice');
  while ((inspection.portStatus === 'conflict' || inspection.portStatus === 'other-environment-broker')
      && inspection.config.status !== 'error' && dependencies.presenter.chooseBrokerPort) {
    const selected = await dependencies.presenter.chooseBrokerPort(
      inspection.targetConfig.broker.port,
      await nextAvailableSetupPort(context, inspection.targetConfig.broker.port),
      inspection.portStatus === 'other-environment-broker' ? 'other-environment' : 'occupied',
    );
    if (selected === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'broker port');
    if (!validSetupPort(selected)) throw new Error('Broker port must be an integer from 1024 to 65535.');
    brokerPort = selected;
    inspection = await inspectCandidate();
  }
  await dependencies.presenter.intro(inspection);
  if (inspection.blockingIssues.length > 0) {
    await dependencies.presenter.showBlockers(inspection.blockingIssues);
    const blocked = result({
      status: 'blocked',
      exitCode: 1,
      summaryCode: 'blocked-preflight',
      inspection,
      recovered,
      issues: inspection.blockingIssues,
    });
    await dependencies.presenter.failed(blocked);
    return blocked;
  }

  // Fold any flag intent (non-interactive presenter) into the stored choices so the committed-setup no-op
  // short-circuit below reflects `--install-opencode-shim`, `--no-install-agent-skill` and
  // `--no-install-claude-mod` rather than silently dropping them. The interactive presenter omits
  // intendedChoices, so this is a pure stored re-run.
  //
  // Each of the three has to be named here. The stored choice is what a re-run honours by default, and on a
  // committed install the plan built from stored choices decides whether there IS a run: a flag left out of
  // this fold cannot produce its row, so `--no-install-claude-mod` on a machine that already has the mod
  // would answer "already configured" and leave the mod in place.
  const intended = dependencies.presenter.intendedChoices?.(inspection);
  // The interactive presenter has no `intendedChoices`, but a `--install-claude-mod` given to it is still an
  // answer. Left out of this fold, an interactive rerun with nothing else to do answered "already
  // configured" before the question was reached, so the explicit yes did nothing.
  const flaggedClaudeMod = intended ? undefined : dependencies.presenter.claudeModFlag?.();
  // The just-chosen language folds in the same way: picking a new one on an already-committed install is a
  // real difference, so the no-op short-circuit below correctly stops short-circuiting and the choice gets
  // persisted through the normal transaction instead of a side write.
  const existingChoices: SetupChoices = {
    ...(intended
      ? {
          ...existingSetupChoices(inspection),
          installAgentSkill: intended.installAgentSkill,
          installOpencodeShim: intended.installOpencodeShim,
          installClaudeMod: intended.installClaudeMod,
          claudeModAnsweredThisRun: intended.claudeModAnsweredThisRun,
        }
      : {
          ...existingSetupChoices(inspection),
          ...(flaggedClaudeMod === undefined || !inspection.claudeMod.support.supported
            ? {}
            : { installClaudeMod: flaggedClaudeMod, claudeModAnsweredThisRun: true }),
        }),
    language,
  };
  const existingPlan = buildSetupPlan({ inspection, choices: existingChoices, now: dependencies.now });
  const legacyCodexMigrationPending = inspection.legacyCodexDaemon?.state === 'detected';
  const legacyPiMigrationPending = inspection.agents.some((agent) => agent.id === 'pi' && agent.state === 'supported')
    && decidePiBridgeOwnership(inspection.installState, inspection.piBridge).status === 'legacy-unreceipted';
  const legacyAgentSkillMigrationPending = existingChoices.installAgentSkill
    && inspection.agentSkills.some((target) => target.status === 'known-legacy');
  const existingBlockingIssues = existingPlan.blockingIssues.filter((issue) =>
    !(legacyAgentSkillMigrationPending && issue.code.endsWith('-known-legacy')));
  if (inspection.installState.committed && existingBlockingIssues.length > 0) {
    await dependencies.presenter.showBlockers(existingBlockingIssues);
    const blocked = result({
      status: 'blocked',
      exitCode: 1,
      summaryCode: 'blocked-committed-dependency',
      inspection,
      recovered,
      issues: existingBlockingIssues,
    });
    await dependencies.presenter.failed(blocked);
    return blocked;
  }
  if (inspection.installState.committed
      && existingPlan.noOp
      && !legacyPiMigrationPending
      && !legacyAgentSkillMigrationPending
      && !legacyCodexMigrationPending) {
    // A committed rerun is a no-op for the transaction, but not for Tokdash. Provisioning is post-commit and
    // best-effort, so a first run that failed — no pipx on the host, say — leaves consent recorded and
    // nothing provisioned, and exiting here meant the operator's retry, pipx now installed, never reached
    // it. Nothing is attempted unless consent is recorded and no completion marker proves this endpoint is
    // already done; the probe inside then reuses whatever is answering, so the common unchanged rerun still
    // installs nothing.
    const retried = existingChoices.quotaWarnings && tokdashProvisioningUnfinished(home, context)
      ? await (async () => {
        // Under the lock, like every other mutation: two concurrent setups must not both install Tokdash.
        // The record is re-read inside it because the check above raced with whoever holds it.
        const retryLock = acquireLock({ command: 'setup', home });
        try {
          if (!tokdashProvisioningUnfinished(home, context)) return undefined;
          return await runTokdashProvisioning({
            context,
            home,
            consented: true,
            ...(dependencies.tokdashRunner ? { runner: dependencies.tokdashRunner } : {}),
            ...(dependencies.now ? { now: dependencies.now } : {}),
          });
        } finally {
          retryLock.release();
        }
      })()
      : undefined;
    // The same for an install that already matches: nothing here would change, so nothing is left to undo.
    // A lock somebody holds is a live update, whose journal is not ours to close.
    if (dependencies.buildInfo.packaged && upgradeTransactionOpen(home)) {
      try {
        const journalLock = acquireLock({ command: 'setup', home });
        try { closeReplacedUpdate(home); } finally { journalLock.release(); }
      } catch { /* the next update checks the journal again */ }
    }
    const complete = result({
      status: 'already-configured',
      exitCode: 0,
      summaryCode: 'already-configured',
      inspection,
      recovered,
      targetConfig: existingPlan.targetConfig,
      ...(retried ? { tokdash: retried } : {}),
    });
    await dependencies.presenter.complete(complete);
    return complete;
  }

  const managed = await dependencies.presenter.confirmManagedRuntime(inspection);
  if (managed === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'managed-runtime acknowledgement');
  if (!managed) {
    const declined = result({
      status: 'declined',
      exitCode: 1,
      summaryCode: 'declined-managed-runtime',
      inspection,
      recovered,
    });
    await dependencies.presenter.failed(declined);
    return declined;
  }

  let replaceLegacyPiBridge = false;
  if (legacyPiMigrationPending) {
    const replaceLegacy = await (dependencies.presenter.confirmLegacyPiBridge?.(inspection) ?? false);
    if (replaceLegacy === SETUP_PROMPT_CANCELLED) {
      return cancelled(dependencies, inspection, recovered, 'legacy Pi bridge migration');
    }
    if (!replaceLegacy) {
      const declined = result({
        status: 'declined',
        exitCode: 1,
        summaryCode: 'declined-plan',
        inspection,
        recovered,
      });
      await dependencies.presenter.failed(declined);
      return declined;
    }
    replaceLegacyPiBridge = true;
  }

  const installAgentSkill = await dependencies.presenter.confirmAgentSkill(inspection);
  if (installAgentSkill === SETUP_PROMPT_CANCELLED) {
    return cancelled(dependencies, inspection, recovered, 'agent skill choice');
  }

  let upgradeLegacyAgentSkill = false;
  if (installAgentSkill && inspection.agentSkills.some((target) => target.status === 'known-legacy')) {
    const upgradeLegacy = await (dependencies.presenter.confirmLegacyAgentSkill?.(inspection) ?? false);
    if (upgradeLegacy === SETUP_PROMPT_CANCELLED) {
      return cancelled(dependencies, inspection, recovered, 'legacy agent skill migration');
    }
    if (!upgradeLegacy) {
      const declined = result({
        status: 'declined',
        exitCode: 1,
        summaryCode: 'declined-plan',
        inspection,
        recovered,
      });
      await dependencies.presenter.failed(declined);
      return declined;
    }
    upgradeLegacyAgentSkill = true;
  }

  const installOpencodeShim = await dependencies.presenter.confirmOpencodeShim(inspection);
  if (installOpencodeShim === SETUP_PROMPT_CANCELLED) {
    return cancelled(dependencies, inspection, recovered, 'opencode shim choice');
  }

  // Asked after the shim and before the service, because it is the one consent here that installs
  // something into ANOTHER program — Claude's own plugin list — rather than into a file cosyncing owns.
  // The presenter skips the question entirely on a host that cannot run the mod, so a Windows operator
  // never has to read about it.
  const installClaudeMod = await dependencies.presenter.confirmClaudeMod(inspection);
  if (installClaudeMod === SETUP_PROMPT_CANCELLED) {
    return cancelled(dependencies, inspection, recovered, 'Claude mod choice');
  }

  const service = await dependencies.presenter.chooseService(inspection);
  if (service === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'service choice');
  // Lingering is no longer a separate question. Choosing the systemd service means wanting the broker to
  // survive logout and reboot, so the policy that delivers that is enabled with it rather than asked about
  // one prompt later. It remains separately RECEIPTED, so uninstall still only reverses what setup enabled.
  // launchd has no equivalent and keeps its documented divergence: the agent runs GUI login to logout.
  const lingering = service === 'systemd';
  const quota = await dependencies.presenter.confirmQuotaWarnings(inspection, resolveTokdashEndpoint(context));
  if (quota === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'quota-warning choice');
  const choices: SetupChoices = {
    language,
    service,
    enableLingering: lingering,
    quotaWarnings: quota,
    installAgentSkill,
    installOpencodeShim,
    installClaudeMod,
    // Only what the presenter actually did. Taking every run as an answer made a `--yes` with any real
    // work to do put back a mod the person had removed inside Claude.
    claudeModAnsweredThisRun: dependencies.presenter.claudeModAnsweredThisRun?.() === true,
    replaceLegacyPiBridge,
    upgradeLegacyAgentSkill,
    migrateLegacyCodexDaemon: legacyCodexMigrationPending,
  };
  const plan = buildSetupPlan({ inspection, choices, installationId, now: dependencies.now });
  if (plan.blockingIssues.length > 0) {
    await dependencies.presenter.showBlockers(plan.blockingIssues);
    const blocked = result({
      status: 'blocked',
      exitCode: 1,
      summaryCode: 'blocked-unsafe-plan',
      inspection,
      recovered,
      issues: plan.blockingIssues,
    });
    await dependencies.presenter.failed(blocked);
    return blocked;
  }
  await dependencies.presenter.showPlan(plan, inspection);
  const confirmed = await dependencies.presenter.confirmApply(plan);
  if (confirmed === SETUP_PROMPT_CANCELLED) return cancelled(dependencies, inspection, recovered, 'final confirmation');
  if (!confirmed) {
    const declined = result({
      status: 'declined',
      exitCode: 1,
      summaryCode: 'declined-plan',
      inspection,
      recovered,
    });
    await dependencies.presenter.failed(declined);
    return declined;
  }

  const lock = acquireLock({ command: 'setup', home });
  let migratedCodexEvidence: CodexDaemonOwnershipEvidence | undefined;
  let codexOwnershipRecorded = false;
  // What the mod step could not finish, if anything. Reported with the result, never as its status.
  let claudeModOutcome: ClaudeModOutcomeRecord | undefined;
  try {
    inspection = await inspectCandidate();
    const lockedPlan = buildSetupPlan({
      inspection,
      choices,
      installationId,
      acknowledgedAt: plan.acknowledgedAt,
      now: dependencies.now,
    });
    if (lockedPlan.transaction.id !== plan.transaction.id || lockedPlan.blockingIssues.length > 0) {
      const changed = result({
        status: 'blocked',
        exitCode: 1,
        summaryCode: 'precondition-changed',
        inspection,
        recovered,
        issues: lockedPlan.blockingIssues.length ? lockedPlan.blockingIssues : [{
          code: 'setup-preconditions-changed',
          summary: 'Setup inputs changed after confirmation.',
          remediation: 'Rerun setup and review the refreshed mutation plan.',
        }],
      });
      await dependencies.presenter.failed(changed);
      return changed;
    }
    const inputs = actionInputs({
      inspection,
      plan: lockedPlan,
      context,
      buildInfo: dependencies.buildInfo,
      executablePath: dependencies.executablePath,
      installationId,
      aliasPath,
      now: dependencies.now,
      claudeModReport: (outcome) => { claudeModOutcome = outcome; },
    });
    const catalog = catalogFactory(inputs);
    const hasSystemdAction = lockedPlan.actions.some((action) => action.id === 'service.systemd');
    const durableService = (hasSystemdAction || durableServiceChoice(lockedPlan.choices))
      ? createDurableProviderForSetup({
          context,
          home,
          packaged: dependencies.buildInfo.packaged,
          distribution: dependencies.buildInfo.distribution,
          executablePath: dependencies.executablePath,
          ...(dependencies.runtimePath ? { runtimePath: dependencies.runtimePath } : {}),
          version: dependencies.buildInfo.version,
          versionKey: windowsServiceVersionKey(dependencies.buildInfo),
          installationId,
          taskSchedulerReceiptResources: inspection.installState.committed
            ? inspection.installState.state.resources
            : [],
          agentExecutableDirectories: inspection.agentExecutableDirectories,
          agentExecutableOverrides: inspection.agentExecutableOverrides,
          agentDataPathOverrides: inspection.agentDataPathOverrides,
          agentConfigurationOverrides: inspection.agentConfigurationOverrides,
          proxyEnvironment: inspection.proxyEnvironment,
          factory: dependencies.durableServiceProviderFactory ?? dependencies.systemdProviderFactory,
        })
      : undefined;
    const transactionActions = [...catalog.actions];
    if (durableService && hasSystemdAction) {
      transactionActions.unshift(createDurableServiceSetupAction(durableService, {
        desired: durableServiceChoice(lockedPlan.choices) ? 'installed' : 'absent',
        enableLingering: lockedPlan.choices.enableLingering,
        lingeringAlreadyOwned: durableServiceOwnership(inspection).lingering,
      }));
    }
    if (lockedPlan.actions.some((action) => action.id === 'codex.daemon.migrate-legacy')) {
      const expected = inspection.legacyCodexDaemon?.state === 'detected'
        ? inspection.legacyCodexDaemon
        : undefined;
      transactionActions.push(createLegacyCodexDaemonSetupAction({
        expected,
        migrated: (evidence) => { migratedCodexEvidence = evidence; },
      }));
    }
    await executeSetupTransaction({
      home,
      plan: lockedPlan.transaction,
      actions: transactionActions,
      commitAction: catalog.commitAction,
      verifyAll: () => verifySetup({ plan: lockedPlan, inspection, context }),
      ...(durableService && durableServiceChoice(lockedPlan.choices) ? {
        verifyCommitted: async () => {
          const brokerCredential = inspectBrokerToken(brokerTokenPath(home));
          if (brokerCredential.status !== 'ok') {
            return { ok: false, detail: 'the installed broker credential is unavailable' };
          }
          const serviceReady = await startAndVerifyDurableService({
            provider: durableService,
            context,
            internalUrl: lockedPlan.targetConfig.broker.internalUrl,
            healthHeaders: {
              [PRODUCT_IDENTITY.tokenHeader]: readBrokerToken(brokerCredential.path),
            },
            // The unit execs the home copy this transaction just wrote, so the responder must report THIS
            // artifact. Without that binding a surviving previous-build process answers `ok: true` on the
            // same port and setup reports a verified install of a binary nothing is running. The whole
            // BuildInfo goes in because no single field identifies an artifact — see `buildFingerprint`.
            expectedBuild: dependencies.buildInfo,
            attempts: dependencies.serviceHealthAttempts,
            ...(dependencies.serviceHealthClock ? { clock: dependencies.serviceHealthClock } : {}),
            ...(dependencies.serviceHealthSleep ? { sleep: dependencies.serviceHealthSleep } : {}),
          });
          if (!serviceReady.ok) return serviceReady;
          return true;
        },
      } : {}),
      now: dependencies.now,
    });
    if (migratedCodexEvidence) {
      setCodexDaemonOwnership({
        ...migratedCodexEvidence,
        recordedAt: (dependencies.now?.() ?? new Date()).toISOString(),
      }, home);
      codexOwnershipRecorded = true;
    }
    // Before the older version below goes: that version is what an interrupted update would restore.
    if (dependencies.buildInfo.packaged) closeReplacedUpdate(home);
    // A Windows version remains rollback material until the new active manifest, service health, and receipt
    // have all committed. Cleanup is deliberately outside the transaction; failure preserves the old version
    // and a later setup can retry without invalidating the successful installation.
    await durableService?.finalizeCommitted?.().catch(() => undefined);
    // Optional work, deliberately AFTER the commit. The transaction is all-or-nothing: an in-transaction
    // Tokdash step that failed would roll back a broker install that is otherwise complete and verified, and
    // what it mutates (pipx's state, Tokdash's own service) is not something the file-snapshot rollback can
    // restore anyway. So it runs here, reports its outcome instead of throwing, and never touches
    // `status` or `exitCode`.
    const tokdash = await runTokdashProvisioning({
      context,
      home,
      consented: lockedPlan.choices.quotaWarnings,
      ...(dependencies.tokdashRunner ? { runner: dependencies.tokdashRunner } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });
    const complete = result({
      status: 'complete',
      exitCode: 0,
      tokdash,
      ...(claudeModOutcome ? { claudeMod: claudeModOutcome } : {}),
      summaryCode: inspection.agents.every((agent) => agent.state === 'missing')
        ? 'complete-no-agents'
        : 'complete',
      inspection,
      recovered,
      legacyConnectivityMigration: legacyConnectivityMigration(inspection),
      targetConfig: lockedPlan.targetConfig,
      // The durable-service branch above wires `verifyCommitted`, which starts the service and health-checks
      // it; reaching here means that check passed. A foreground choice runs no such check and starts nothing,
      // so it is NOT proof and the outro must send the operator to start the broker itself.
      brokerVerified: durableServiceChoice(lockedPlan.choices),
      actions: lockedPlan.actions.map((action) => action.id),
    });
    await dependencies.presenter.complete(complete);
    return complete;
  } catch (error) {
    // A completed takeover cannot restore the direct-launch process during transaction rollback. Preserve
    // truthful ownership of the managed replacement even when a later setup step fails.
    if (migratedCodexEvidence && !codexOwnershipRecorded) {
      try {
        setCodexDaemonOwnership({
          ...migratedCodexEvidence,
          recordedAt: (dependencies.now?.() ?? new Date()).toISOString(),
        }, home);
        codexOwnershipRecorded = true;
      } catch {
        /* the setup failure below remains authoritative; ownership stays fail-closed when persistence fails */
      }
    }
    const rollbackIncomplete = error instanceof SetupTransactionError && error.code === 'rollback-failed';
    // The diagnostic is read back rather than reconstructed: what the operator is told is exactly what was
    // persisted, so a bug report quoting the terminal and a bug report quoting the file cannot disagree.
    const failure = failureReport(home, plan);
    const failed = result({
      status: 'failed',
      exitCode: rollbackIncomplete ? 4 : 3,
      // Setup owns its own journal: the next `setup` run rolls the remainder back before replanning.
      // `repair` reconciles committed state and has never consumed setup journals, so pointing there was a
      // dead end — it reported "already matches declared state" and left the transaction pending.
      summaryCode: rollbackIncomplete ? 'failed-cleanup-remains' : 'failed-rolled-back',
      inspection,
      recovered,
      ...(failure ? { failure } : {}),
      ...(claudeModOutcome ? { claudeMod: claudeModOutcome } : {}),
    });
    await dependencies.presenter.failed(failed);
    return failed;
  } finally {
    lock.release();
  }
}
