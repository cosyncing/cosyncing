import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import type { OpencodeShimSignal } from '../installation/setup-presenter.ts';
import type { SetupDependencies } from '../installation/setup.ts';
import { BUILD_INFO, type BuildInfo } from '../runtime/build-info.ts';
import { exitAfterDiagnostics } from '../runtime/fatal-start.ts';
import { BUN_RUNTIME_OVERRIDE_VARIABLE, currentApplicationIdentity, type ApplicationIdentity } from '../runtime/application-identity.ts';
import { inspectInstallState, type InstallStateInspection } from '../installation/install-state.ts';
// Type-only, so the seam below names the command's real options instead of restating them. The restated
// copy had already fallen behind: it could not see the pairing-report fields, which meant a test double for
// `pair` could not cover the installer's acceptance call at all. The implementation stays lazily imported.
import type { PairCommandOptions } from './operator-commands.ts';
import type { UpgradeCommandResult, UpgradeDependencies } from '../updates/release-upgrade.ts';
import type { RunningDesktopClientChoice, RunningDesktopClientChooser } from '../updates/desktop-client.ts';
import { PRODUCT_IDENTITY, UPDATE_COMPONENTS, type UpdateComponent } from '@cosyncing/protocol';
import {
  cliMessages,
  cliPaint,
  persistedCliLanguage,
  renderUninstallPlan,
  renderUninstallResult,
  type CliMessages,
} from './cli-i18n.ts';
import {
  runDshConnectCommand,
  runDshDisconnectCommand,
  runDshStatusCommand,
} from './dsh-commands.ts';

export interface BrokerRuntimeHandle {
  closed: Promise<void>;
  shutdown(reason?: string): Promise<void>;
}

export interface CliWriter {
  write(text: string): void;
}

/** Structural CLI view; the full versioned schema is owned by doctor.ts and loaded only for that command. */
export interface CliDoctorReport {
  ok: boolean;
}

export interface CliRuntimeAssetReport {
  schemaVersion: 1;
  ok: boolean;
  checks: Array<{
    id: string;
    required: boolean;
    status: 'ok' | 'missing' | 'hash-mismatch' | 'optional-missing' | 'staged';
    detail: string;
    sha256?: string;
  }>;
}

export interface CliDependencies {
  buildInfo?: Readonly<BuildInfo>;
  inspectInstallState?: () => InstallStateInspection;
  startBroker?: () => Promise<BrokerRuntimeHandle> | BrokerRuntimeHandle;
  installSignalHandlers?: (runtime: BrokerRuntimeHandle) => () => void;
  inspectRuntimeAssets?: (buildInfo: Readonly<BuildInfo>) => CliRuntimeAssetReport | Promise<CliRuntimeAssetReport>;
  collectDoctorReport?: (
    buildInfo: Readonly<BuildInfo>,
    assetReport: CliRuntimeAssetReport,
  ) => Promise<CliDoctorReport>;
  renderDoctorReport?: (report: CliDoctorReport) => string;
  /**
   * Hermetic overrides for the REAL setup run: a scratch home, a diagnosis context, no durable service.
   * Lets a test drive the real argv parser, the real presenter and the real `runSetup` together, which is
   * the only route that proves a flag reaches the plan.
   */
  setupOverrides?: Partial<SetupDependencies>;
  /** Force human doctor, status and update colour on or off; unset lets the TTY, NO_COLOR, and TERM policy decide. */
  colorize?: boolean;
  runSetup?: (options: {
    yes: boolean;
    acceptManagedRuntimeOwnership: boolean;
    enableSystemdLingering: boolean;
    installAgentSkill: boolean;
    opencodeShimSignal: OpencodeShimSignal;
    /**
     * `--install-claude-mod` (true), `--no-install-claude-mod` (false), or neither (undefined). Neither is
     * not a yes: it leaves whatever choice an earlier run stored in charge.
     */
    installClaudeMod?: boolean;
    replaceLegacyPiBridge: boolean;
    upgradeLegacyAgentSkill: boolean;
  }) => Promise<{ exitCode: number }>;
  runPair?: (options: PairCommandOptions) => Promise<{ exitCode: number }>;
  runDevicesList?: (options: {
    json: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runDevicesRevoke?: (options: {
    peerId: string;
    yes: boolean;
    json: boolean;
    interactive: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runStatus?: (options: {
    json: boolean;
    /** Report only "is this broker answering on loopback", with a bounded wait. */
    readiness?: boolean;
    timeoutMs?: number;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runServiceCommand?: (options: {
    action: 'start' | 'stop' | 'restart';
    json: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runLogs?: (options: {
    json: boolean;
    follow: boolean;
    lines: number;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runRepair?: (options: {
    yes: boolean;
    allowLegacyIntegrations: boolean;
    json: boolean;
    interactive: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  /** `cosyncing claude-mod refresh`. Injected by the tests; the upgrade calls the real one. */
  runClaudeModRefresh?: (options: {
    json: boolean;
    /** State home to refresh. Defaults to this process's own resolved `setupStateHome()`. */
    home?: string;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  /** `cosyncing bridge refresh`, the Pi/omp bridge counterpart of `runClaudeModRefresh`. */
  runBridgeRefresh?: (options: {
    json: boolean;
    home?: string;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  runUpgrade?: (options: {
    yes: boolean;
    json: boolean;
    manifestUrl?: string;
    components?: readonly UpdateComponent[];
    pinnedReleaseId?: string;
    preparedJobId?: string;
    interactive: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  /**
   * The signed-release transaction behind the real `upgrade` presenter. Substituting it drives that
   * presenter -- its progress lines, closing checks and JSON document -- without a release channel.
   */
  upgradeTransaction?: (dependencies: UpgradeDependencies) => Promise<UpgradeCommandResult>;
  runUninstall?: (options: {
    yes: boolean;
    allowLegacyIntegrations: boolean;
    purgeData: boolean;
    confirmPurgeData: boolean;
    json: boolean;
    interactive: boolean;
    invocation: string;
    stdout: CliWriter;
    stderr: CliWriter;
  }) => Promise<{ exitCode: number }>;
  stdout?: CliWriter;
  stderr?: CliWriter;
  invocation?: string;
}

function terminalWriter(stream: Pick<NodeJS.WriteStream, 'write'>): CliWriter {
  return { write: (value) => void stream.write(value) };
}

/**
 * The command name to echo back in help and errors.
 *
 * `process.execPath` is deliberately NOT consulted: in the published JavaScript distribution it names Bun,
 * which is never a cosyncing command name. The application artifact is, so a package whose entry file is
 * `bin/cosyncing` answers `cosyncing` whichever runtime launched it. `cosy` is recoverable only when the
 * process was addressed by that name directly; through a bin symlink the runtime resolves it away, and the
 * primary name is the honest fallback rather than a guess.
 */
function invocationName(explicit?: string, applicationPath?: string): string {
  if (explicit === PRODUCT_IDENTITY.aliasBinary || explicit === PRODUCT_IDENTITY.primaryBinary) {
    return explicit;
  }
  for (const candidate of [process.argv[0], applicationPath]) {
    const executable = basename(candidate || '');
    if (executable === PRODUCT_IDENTITY.aliasBinary || executable === PRODUCT_IDENTITY.primaryBinary) {
      return executable;
    }
  }
  return PRODUCT_IDENTITY.primaryBinary;
}

function help(packaged: boolean): string {
  const command = PRODUCT_IDENTITY.aliasBinary;
  const brokerUsage = packaged ? `${command} broker` : `${command} broker [--dev-bypass-first-run]`;
  return `${PRODUCT_IDENTITY.productName} broker CLI

Usage:
  ${brokerUsage}
  ${command} setup [--yes --accept-managed-runtime-ownership [--enable-systemd-lingering] [--no-install-agent-skill] [--no-install-opencode-shim] [--install-claude-mod | --no-install-claude-mod] [--replace-legacy-pi-bridge] [--upgrade-legacy-agent-skill]]
  ${command} pair [--broker-url <client-reachable-url>] [--label <device>] [--wait] [--json]
  ${command} pair --status <pairing-id> [--timeout <seconds>] [--json]
  ${command} devices list [--json]
  ${command} dsh connect [--url <host-address>] [--json]
  ${command} dsh disconnect [--url <host-address>] [--json]
  ${command} dsh status [--url <host-address>] [--json]
  ${command} devices revoke <id> [--yes] [--json]
  ${command} status [--json] [--readiness]
  ${command} start | stop | restart
  ${command} logs [--lines <count>] [--follow] [--json]
  ${command} repair [--yes] [--accept-legacy-integrations] [--json]
  ${command} upgrade [--yes] [--manifest <url>] [--json]
  ${command} uninstall [--yes] [--accept-legacy-integrations] [--purge-data --confirm-purge-data] [--json]
  ${command} claude-mod refresh [--json] [--home <state-dir>]
  ${command} bridge refresh [--json] [--home <state-dir>]
  ${command} version [--json]
  ${command} doctor [--json]
  ${command} help

Commands:
  broker   Run the broker in the foreground
  setup    Inspect, confirm, and transactionally configure the broker
  pair     Render a five-minute, one-use client pairing QR
  devices  List or immediately revoke paired-device access
  dsh      Enroll, forget, or inspect a DeepSeek Harness host you started yourself
  status   Summarize installation, service, endpoints, agents, sessions, and updates
  start    Start the owned durable user service (systemd or launchd)
  stop     Stop the owned durable user service
  restart  Restart the owned durable user service
  logs     Read or follow fail-closed-redacted service log output
  repair   Reconcile declared state and receipt-owned resources
  upgrade  Verify, stage, switch, health-check, and roll back a signed release (alias: update)
  uninstall Remove only receipt/hash/marker-owned resources; preserve data by default
  version  Print immutable build metadata
  claude-mod  refresh  Bring the installed Claude mod up to this build's copy (the self-upgrade runs it)
  bridge   refresh  Bring receipt-owned Pi and omp bridges up to this build's copy (the self-upgrade runs it)
  doctor   Diagnose the package, agents, state, service, and local broker without changing the machine
  help     Show this help

The ${PRODUCT_IDENTITY.aliasBinary} command is an installed alias for ${PRODUCT_IDENTITY.primaryBinary}.
`;
}

/**
 * This process's own artifact and runtime, resolved once per command.
 *
 * `process.execPath` is the cosyncing executable ONLY in the native distribution; for the published
 * JavaScript package it is Bun, and the application is the bundle Bun was handed. Every command below reads
 * `applicationPath` from here so the npm bin link, the `cosy` alias, the receipt-owned copy under
 * `~/.cosyncing/bin/`, and a contributor checkout all resolve through one rule.
 */
function applicationIdentity(buildInfo: Readonly<BuildInfo>): ApplicationIdentity {
  return currentApplicationIdentity(buildInfo.distribution, `${import.meta.dir}/cli.ts`);
}

async function defaultInspectRuntimeAssets(buildInfo: Readonly<BuildInfo>): Promise<CliRuntimeAssetReport> {
  const { inspectRuntimeAssets, resolveFlutterWebRoot } = await import('../runtime/runtime-assets.ts');
  const flutterWebRoot = resolveFlutterWebRoot({
    override: process.env.COSYNCING_WEB_DIR,
    packaged: buildInfo.packaged,
    executablePath: applicationIdentity(buildInfo).applicationPath,
    version: buildInfo.version,
    sourceRoot: `${import.meta.dir}/../../../../apps/client/build/web`,
  });
  return inspectRuntimeAssets({ flutterWebRoot });
}

async function defaultCollectDoctorReport(
  buildInfo: Readonly<BuildInfo>,
  assetReport: CliRuntimeAssetReport,
): Promise<CliDoctorReport> {
  const [{ collectDoctorReport }, { createSetupDiagnosisContext }] = await Promise.all([
    import('../installation/doctor.ts'),
    import('../installation/diagnosis-context.ts'),
  ]);
  return collectDoctorReport({
    buildInfo,
    assetReport: assetReport as Parameters<typeof collectDoctorReport>[0]['assetReport'],
    context: createSetupDiagnosisContext(),
  });
}

function versionJson(info: Readonly<BuildInfo>): string {
  return JSON.stringify(
    {
      schemaVersion: info.schemaVersion,
      product: PRODUCT_IDENTITY.productName,
      binary: PRODUCT_IDENTITY.primaryBinary,
      alias: PRODUCT_IDENTITY.aliasBinary,
      version: info.version,
      commit: info.commit,
      buildDate: info.buildDate,
      target: info.target,
      distribution: info.distribution,
      packaged: info.packaged,
      dirty: info.dirty,
      schemaVersions: info.schemaVersions,
      contract: info.contract,
    },
    null,
    2,
  );
}

async function defaultStartBroker(): Promise<BrokerRuntimeHandle> {
  const runtime = await import('../main.ts');
  return runtime.startBrokerRuntime();
}

async function defaultInstallSignalHandlers(runtime: BrokerRuntimeHandle): Promise<() => void> {
  const broker = await import('../main.ts');
  return broker.installBrokerSignalHandlers(runtime);
}

async function defaultRunSetup(options: {
  yes: boolean;
  acceptManagedRuntimeOwnership: boolean;
  enableSystemdLingering: boolean;
  installAgentSkill: boolean;
  opencodeShimSignal: OpencodeShimSignal;
  installClaudeMod?: boolean;
  replaceLegacyPiBridge: boolean;
  upgradeLegacyAgentSkill: boolean;
  buildInfo: Readonly<BuildInfo>;
  stdout: CliWriter;
  setupOverrides?: Partial<SetupDependencies>;
}): Promise<{ exitCode: number }> {
  const [{ runSetup }, presenters] = await Promise.all([
    import('../installation/setup.ts'),
    import('../installation/setup-presenter.ts'),
  ]);
  const presenter = options.yes
    ? presenters.createNonInteractiveSetupPresenter(options.stdout, {
        acceptManagedRuntimeOwnership: options.acceptManagedRuntimeOwnership,
        enableSystemdLingering: options.enableSystemdLingering,
        installAgentSkill: options.installAgentSkill,
        opencodeShim: options.opencodeShimSignal,
        ...(options.installClaudeMod === undefined ? {} : { installClaudeMod: options.installClaudeMod }),
        replaceLegacyPiBridge: options.replaceLegacyPiBridge,
        upgradeLegacyAgentSkill: options.upgradeLegacyAgentSkill,
      })
    : presenters.createClackSetupPresenter(
        options.installClaudeMod === undefined ? {} : { installClaudeMod: options.installClaudeMod },
      );
  return runSetup({
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
    presenter,
    ...options.setupOverrides,
  });
}

async function defaultRunPair(options: PairCommandOptions): Promise<{ exitCode: number }> {
  const { runPairCommand } = await import('./operator-commands.ts');
  return runPairCommand(options);
}

async function defaultRunDevicesList(options: {
  json: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
}): Promise<{ exitCode: number }> {
  const { runDevicesListCommand } = await import('./operator-commands.ts');
  return runDevicesListCommand(options);
}

async function defaultRunDevicesRevoke(options: {
  peerId: string;
  yes: boolean;
  json: boolean;
  interactive: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
}): Promise<{ exitCode: number }> {
  const { runDevicesRevokeCommand } = await import('./operator-commands.ts');
  return runDevicesRevokeCommand(options);
}

/**
 * What lifecycle commands must be told about this process: the application artifact, and the runtime that
 * has to execute it. Both come from the one identity resolver, so setup, status, repair, upgrade, logs, and
 * uninstall address exactly the same file with exactly the same launch model.
 */
/**
 * The Bun version the running runtime reported, for the one command that compares it against a release's
 * interpreter floor. It is kept out of {@link applicationLaunchInputs} because every other caller only
 * needs the pair of paths it launches with; upgrade alone has a floor to check.
 */
function upgradeRuntimeVersion(buildInfo: Readonly<BuildInfo>): { runtimeVersion?: string; runtimeOverridden?: boolean } {
  const identity = applicationIdentity(buildInfo);
  // A runtime the operator chose with COSYNCING_BUN_BIN is theirs: upgrade never replaces it, so it has to
  // know when the runtime it is running under came from that override.
  const overridden = !!process.env[BUN_RUNTIME_OVERRIDE_VARIABLE]?.trim();
  return {
    ...(identity.runtimeVersion ? { runtimeVersion: identity.runtimeVersion } : {}),
    ...(overridden ? { runtimeOverridden: true } : {}),
  };
}

function applicationLaunchInputs(
  buildInfo: Readonly<BuildInfo>,
): { executablePath: string; runtimePath?: string } {
  const identity = applicationIdentity(buildInfo);
  return {
    executablePath: identity.applicationPath,
    ...(identity.runtimePath ? { runtimePath: identity.runtimePath } : {}),
  };
}

function writeCommandResult<T extends { exitCode: number; summary?: string }>(
  value: T,
  json: boolean,
  stdout: CliWriter,
  stderr: CliWriter,
): void {
  if (json) {
    stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  (value.exitCode === 0 ? stdout : stderr).write(`${value.summary ?? 'Command completed.'}\n`);
}

async function defaultRunStatus(options: {
  json: boolean;
  readiness?: boolean;
  timeoutMs?: number;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
  color: boolean;
}): Promise<{ exitCode: number }> {
  const lifecycle = await import('../installation/broker-lifecycle.ts');
  if (options.readiness) {
    const readiness = await lifecycle.collectBrokerReadiness({
      buildInfo: options.buildInfo,
      ...applicationLaunchInputs(options.buildInfo),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    if (options.json) options.stdout.write(`${JSON.stringify(readiness, null, 2)}\n`);
    else {
      (readiness.ok ? options.stdout : options.stderr).write(readiness.ok
        ? `Broker listener is ready at ${readiness.listener.url}\n`
        : `Broker listener is not ready (${readiness.detailCodes.join(', ') || 'unknown'}).\n`);
    }
    return { exitCode: readiness.ok ? 0 : 1 };
  }
  const report = await lifecycle.collectLifecycleStatus({
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
  });
  if (options.json) options.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else options.stdout.write(lifecycle.renderLifecycleStatus(report, persistedCliLanguage(), { color: options.color }));
  return { exitCode: report.ok ? 0 : 1 };
}

async function defaultRunServiceCommand(options: {
  action: 'start' | 'stop' | 'restart';
  json: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const { runServiceCommand } = await import('../installation/broker-lifecycle.ts');
  const result = await runServiceCommand(options.action, {
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
  });
  writeCommandResult(result, options.json, options.stdout, options.stderr);
  return result;
}

async function defaultRunLogs(options: {
  json: boolean;
  follow: boolean;
  lines: number;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const { readServiceLogs } = await import('../installation/broker-lifecycle.ts');
  const { result, output } = await readServiceLogs({
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
    lines: options.lines,
    follow: options.follow,
    ...(options.follow ? { onOutput: (text: string) => options.stdout.write(text) } : {}),
  });
  if (options.json) options.stdout.write(`${JSON.stringify({ ...result, output }, null, 2)}\n`);
  else {
    writeCommandResult(result, false, options.stdout, options.stderr);
    if (output) options.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
  }
  return result;
}

async function confirmAction(message: string, initialValue = false): Promise<boolean> {
  const { confirm, isCancel } = await import('@clack/prompts');
  const answer = await confirm({ message, initialValue });
  return !isCancel(answer) && answer === true;
}

/**
 * What an interactive `cosy update` does about a running desktop client, instead of ending the run.
 * Closing the window is not quitting: the app keeps running in the notification area.
 */
function runningDesktopClientChooser(text: CliMessages['update']): RunningDesktopClientChooser {
  return async (path, previous) => {
    const { select, isCancel } = await import('@clack/prompts');
    const answer = await select<RunningDesktopClientChoice>({
      message: text.runningClient(path, previous),
      options: [
        { value: 'retry', label: text.retryLabel, hint: text.retryHint },
        { value: 'force-quit', label: text.forceQuitLabel, hint: text.forceQuitHint },
        { value: 'cancel', label: text.cancelLabel },
      ],
      initialValue: 'retry',
    });
    return isCancel(answer) ? 'cancel' : answer;
  };
}

async function defaultRunRepair(options: {
  yes: boolean;
  allowLegacyIntegrations: boolean;
  json: boolean;
  interactive: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const lifecycle = await import('../installation/broker-lifecycle.ts');
  const base = { buildInfo: options.buildInfo, ...applicationLaunchInputs(options.buildInfo) };
  const plan = await lifecycle.inspectRepair(base);
  if (!options.json) {
    options.stdout.write(`Repair plan (${plan.actions.length} actions):\n${plan.actions.map((action) => `  - ${action.summary}`).join('\n') || '  - no mutations'}\n`);
  }
  const confirmed = options.yes || (options.interactive && await confirmAction('Apply this exact repair plan?'));
  let allowLegacy = options.allowLegacyIntegrations;
  if (confirmed && plan.actions.some((action) => action.legacy) && !allowLegacy && options.interactive) {
    allowLegacy = await confirmAction('Replace/remove only entries proven by the legacy cosyncing marker?');
  }
  const result = await lifecycle.runRepair({ ...base, confirmed, allowLegacyIntegrations: allowLegacy, expectedPlan: plan });
  writeCommandResult(result, options.json, options.stdout, options.stderr);
  return result;
}

/**
 * `cosyncing claude-mod refresh`, the narrow reconciliation the self-upgrade runs.
 *
 * Non-interactive by design and quiet about it: there is nothing here to confirm, because the
 * command writes one directory cosyncing has to prove it wrote and asks Claude to re-read it. It
 * exists so the freshly installed binary can bring the mod up to date in the same breath as the
 * upgrade, from inside its own version of the embedded marketplace -- the OLD process cannot do
 * that, because the marketplace embedded in it is the OLD mod.
 *
 * Exit codes: 0 for installed, refreshed, already-current and skipped (a host that cannot have the mod is a
 * correct outcome, not a failure), 1 for refused or failed. The caller is `upgrade`, which reports
 * the outcome inside a result that stays `complete`; a human running it by hand gets a real status.
 */
async function defaultRunClaudeModRefresh(options: {
  json: boolean;
  home?: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const lifecycle = await import('../installation/broker-lifecycle.ts');
  const { setupStateHome } = await import('../installation/setup-state.ts');
  const { createSetupDiagnosisContext } = await import('../installation/diagnosis-context.ts');
  const home = options.home ?? setupStateHome();
  const context = createSetupDiagnosisContext({ homeDir: homedir() });
  const outcome = await lifecycle.refreshClaudeMod({ buildInfo: options.buildInfo, home, context });
  const ok = outcome.status === 'installed' || outcome.status === 'refreshed' || outcome.status === 'current' || outcome.status === 'skipped';
  if (options.json) {
    options.stdout.write(`${JSON.stringify(outcome)}\n`);
  } else {
    (ok ? options.stdout : options.stderr).write(`${outcome.summary}\n`);
  }
  return { exitCode: ok ? 0 : 1 };
}

/**
 * `cosyncing bridge refresh`, the Pi/omp bridge counterpart of `claude-mod refresh` that the self-upgrade
 * runs on the binary it just installed.
 *
 * It rewrites only a bridge whose receipt proves the older packaged copy on disk, which is why it asks for
 * nothing. Exit codes: 0 for refreshed, current and skipped; 1 for refused or failed.
 */
async function defaultRunBridgeRefresh(options: {
  json: boolean;
  home?: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const lifecycle = await import('../installation/broker-lifecycle.ts');
  const outcome = await lifecycle.refreshPackagedBridges({
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
    ...(options.home ? { home: options.home } : {}),
  });
  const ok = outcome.status === 'refreshed' || outcome.status === 'current' || outcome.status === 'skipped';
  if (options.json) {
    options.stdout.write(`${JSON.stringify(outcome)}\n`);
  } else {
    (ok ? options.stdout : options.stderr).write(`${outcome.summary}\n`);
  }
  return { exitCode: ok ? 0 : 1 };
}

/**
 * The options both `refresh` verbs take: `--json`, and an absolute `--home`, which the upgrade passes because
 * the state home it resolved is the one to refresh. A number is the exit code of a refused argument list.
 */
function parseRefreshOptions(
  label: string,
  args: readonly string[],
  stderr: CliWriter,
): { json: boolean; home?: string } | number {
  let json = false;
  let home: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      if (json) {
        stderr.write(`${label}: unknown or duplicate option\n`);
        return 2;
      }
      json = true;
      continue;
    }
    if (arg === '--home') {
      const value = args[++index];
      if (!value || home !== undefined) {
        stderr.write(`${label}: --home requires a path\n`);
        return 2;
      }
      home = value;
      continue;
    }
    stderr.write(`${label}: unknown or duplicate option\n`);
    return 2;
  }
  if (home !== undefined && (!isAbsolute(home) || home.includes('\0'))) {
    stderr.write(`${label}: --home must be an absolute path\n`);
    return 2;
  }
  return { json, ...(home ? { home } : {}) };
}

/** Parse `--components`, refusing anything that is not a component this product has. */
function parseUpgradeComponents(value: string | undefined): readonly UpdateComponent[] | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0 || parts.length > UPDATE_COMPONENTS.length) return undefined;
  if (parts.some((part) => !(UPDATE_COMPONENTS as readonly string[]).includes(part))) return undefined;
  return [...new Set(parts as UpdateComponent[])];
}

/**
 * The `--release` argument: bounded, printable, and never something a flag parser would
 * mistake for an option of its own.
 *
 * Deliberately a shape check rather than a lookup. Whether this identity is the release the
 * channel actually serves is decided once the signed manifest is in hand, by the installer
 * that has to honour it; a pin that does not match is a refusal there and never a substitution.
 */
function parseUpgradeReleaseId(value: string | undefined): string | undefined {
  if (value === undefined || !/^[A-Za-z0-9][A-Za-z0-9._:+@-]{0,127}$/.test(value)) return undefined;
  return value;
}

async function defaultRunUpgrade(options: {
  yes: boolean;
  json: boolean;
  manifestUrl?: string;
  components?: readonly UpdateComponent[];
  pinnedReleaseId?: string;
  preparedJobId?: string;
  interactive: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
  color: boolean;
  transaction?: CliDependencies['upgradeTransaction'];
}): Promise<{ exitCode: number }> {
  const language = persistedCliLanguage();
  const text = cliMessages(language).update;
  // A person reads the summary in setup's language; --json keeps the English one the app parses.
  const writeResult = <T extends { exitCode: number; summary: string }>(result: T): void =>
    writeCommandResult(options.json ? result : { ...result, summary: text.summary(result.summary) },
      options.json, options.stdout, options.stderr);
  const confirmed = options.yes || (options.interactive && await confirmAction(text.confirm, true));
  if (!confirmed) {
    const result = { schemaVersion: 1, status: 'cancelled', exitCode: 2, detailCode: 'upgrade-confirmation-required', summary: 'Upgrade was not confirmed.' };
    writeResult(result);
    return result;
  }
  const [{ runUpgrade }, lifecycle, postUpgrade] = await Promise.all([
    import('../updates/release-upgrade.ts'),
    import('../installation/broker-lifecycle.ts'),
    import('../updates/post-upgrade-check.ts'),
  ]);
  const home = (await import('../installation/setup-state.ts')).setupStateHome();
  let prepared: ReturnType<typeof import('../updates/prepared-upgrade.ts')['preparedUpgradeInput']> | undefined;
  if (options.preparedJobId) {
    try {
      prepared = (await import('../updates/prepared-upgrade.ts')).preparedUpgradeInput(home, options.preparedJobId);
      if (prepared.pinnedReleaseId !== options.pinnedReleaseId
          || options.components?.length !== 1 || options.components[0] !== 'broker') {
        throw new Error('update-prepared-scope-mismatch');
      }
    } catch (error) {
      const result = { schemaVersion: 1, status: 'blocked', exitCode: 2,
        detailCode: error instanceof Error ? error.message : 'update-preparation-unreadable',
        summary: 'The reviewed preparation could not be used. The installed build was not changed.' };
      writeResult(result);
      return result;
    }
  }
  const setupState = (await import('../installation/setup-state.ts')).readSetupState(home);
  const service = (await import('../installation/setup-state.ts')).isDurableServiceChoice(setupState.serviceChoice)
    ? (() => {
        const inputs = { home, buildInfo: options.buildInfo, ...applicationLaunchInputs(options.buildInfo) };
        const provider = lifecycle.createLifecycleDurableServiceProvider(inputs);
        // Undefined wherever the unit execs the installed binary, which is every platform but Windows.
        // There, replacing that file IS the version change; here the pointer has to move with it.
        const versions = lifecycle.createLifecycleServiceVersions(inputs);
        return {
          inspect: async () => {
            const status = await provider.inspect();
            if (!status.supported || status.active === 'unknown' || status.active === 'transitioning') {
              throw Object.assign(new Error(`The ${provider.id} service could not confirm whether the broker is running (active=${status.active}, definition=${status.definition}); run cosy status or cosy doctor.`),
                { code: 'upgrade-service-state-unavailable' });
            }
            return { active: status.active === 'active', ...(status.enabled === 'disabled' ? { enabled: false } : {}) };
          },
          stop: () => provider.stop(),
          start: () => provider.start(),
          // systemd re-reads a rewritten unit only after daemon-reload; an upgrade that moves the runtime
          // rewrites `ExecStart=`, and a start without the reload would run the unit systemd cached.
          ...(provider.id === 'systemd' ? { reloadDefinition: async () => { await provider.reloadDefinition(); } } : {}),
          ...(provider.id === 'launchd' ? { reloadDefinition: async (wasActive: boolean) => {
            // RunAtLoad starts an enabled launchd job on bootstrap. Preserve an inactive service.
            const before = await provider.inspect();
            if (before.enabled === 'disabled') return; // its next enable reads the new plist
            await provider.reloadDefinition();
            if (!wasActive) {
              const { awaitServiceState } = await import('../installation/service-manager.ts');
              await awaitServiceState({ provider, expected: 'active' });
              await provider.stop();
              await awaitServiceState({ provider, expected: 'inactive' });
            }
          } } : {}),
          ...(versions ? { versions } : {}),
        };
      })()
    : undefined;
  const result = await (options.transaction ?? runUpgrade)({
    home,
    buildInfo: options.buildInfo,
    ...applicationLaunchInputs(options.buildInfo),
    ...upgradeRuntimeVersion(options.buildInfo),
    ...(options.manifestUrl ? { manifestUrl: options.manifestUrl } : {}),
    ...(options.components ? { components: options.components } : {}),
    ...(options.pinnedReleaseId ? { pinnedReleaseId: options.pinnedReleaseId } : {}),
    ...(prepared ?? {}),
    ...(service ? { service } : {}),
    // Only a person at a terminal is asked; --yes and --json keep the blocked result the app parses.
    ...(options.interactive && !options.yes && !options.json
      ? { desktopClientRunning: runningDesktopClientChooser(text) } : {}),
    // The whole run used to be silent until its last line. JSON output stays one document.
    ...(options.json ? {} : { progress: (event: Parameters<CliMessages['update']['progress']>[0]) => {
      options.stdout.write(`${text.progress(event)}\n`);
    } }),
  });
  try { prepared?.recordOutcome(result); }
  catch { /* Preserve the installer result; the broker deadline reconciles an unreadable job. */ }
  writeResult(result);
  if (!options.json) {
    // No installer copy was recorded, so the result says no client changed; a downloaded copy enrolled for
    // in-app updates is the reason, and the operator should not go looking for a broken update.
    if (result.desktopClient?.detailCode === 'desktop-client-unrecorded') {
      const copy = (await import('../updates/standalone-client-copy.ts')).inspectStandaloneClientCopy(process.env);
      if (copy?.current) {
        options.stdout.write(`${text.standaloneCopy(copy.root)}\n`);
      }
    }
    for (const line of postUpgrade.renderPostUpgradeChecks(result, cliPaint(options.color), language)) {
      options.stdout.write(`${line}\n`);
    }
  }
  return result;
}

async function defaultRunUninstall(options: {
  yes: boolean;
  allowLegacyIntegrations: boolean;
  purgeData: boolean;
  confirmPurgeData: boolean;
  json: boolean;
  interactive: boolean;
  invocation: string;
  stdout: CliWriter;
  stderr: CliWriter;
  buildInfo: Readonly<BuildInfo>;
}): Promise<{ exitCode: number }> {
  const lifecycle = await import('../installation/broker-lifecycle.ts');
  const language = persistedCliLanguage();
  const text = cliMessages(language).uninstall;
  const base = { buildInfo: options.buildInfo, ...applicationLaunchInputs(options.buildInfo) };
  const plan = await lifecycle.inspectUninstall({ ...base, purgeData: options.purgeData });
  if (!options.json) {
    options.stdout.write(renderUninstallPlan(plan, language));
  }
  const confirmed = options.yes || (options.interactive && await confirmAction(text.confirmOwned));
  let allowLegacy = options.allowLegacyIntegrations;
  if (confirmed && plan.actions.some((action) => action.legacy) && !allowLegacy && options.interactive) {
    allowLegacy = await confirmAction(text.confirmLegacy);
  }
  let purgeConfirmed = options.confirmPurgeData;
  if (confirmed && options.purgeData && !purgeConfirmed && options.interactive) {
    purgeConfirmed = await confirmAction(text.confirmPurge);
  }
  const result = await lifecycle.runUninstall({
    ...base,
    confirmed,
    allowLegacyIntegrations: allowLegacy,
    purgeData: options.purgeData,
    purgeConfirmed,
    expectedPlan: plan,
  });
  // In JSON mode the pre-confirmation plan display is suppressed, so carry the disconnection advisories on
  // the result object — with --json --yes they would otherwise be invisible everywhere.
  if (options.json) {
    writeCommandResult({ ...result, advisories: plan.advisories }, true, options.stdout, options.stderr);
  } else {
    (result.exitCode === 0 ? options.stdout : options.stderr).write(`${renderUninstallResult(result, {
      purgeData: options.purgeData,
      acquisitionPackagePreserved: plan.advisories.some(
        (item) => item.detailCode === 'acquisition-package-preserved',
      ),
    }, language)}\n`);
  }
  return result;
}

/**
 * Whether a human render (doctor, status, update) may colour its state words.
 *
 * Colour is a property of the real terminal, so it is decided only when this process owns the stream. An
 * injected writer is a buffer whose destination this file knows nothing about, and process.stdout.isTTY
 * would say nothing true about it.
 */
async function humanColor(dependencies: CliDependencies): Promise<boolean> {
  if (dependencies.colorize !== undefined) return dependencies.colorize;
  if (dependencies.stdout) return false;
  const { doctorColorEnabled } = await import('../installation/doctor.ts');
  return doctorColorEnabled({ env: process.env, tty: process.stdout.isTTY === true });
}

export async function runCli(argv: string[], dependencies: CliDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout ?? terminalWriter(process.stdout);
  const stderr = dependencies.stderr ?? terminalWriter(process.stderr);
  const buildInfo = dependencies.buildInfo ?? BUILD_INFO;
  const command = invocationName(dependencies.invocation, applicationIdentity(buildInfo).applicationPath);
  const [rawRequested = 'help', ...args] = argv;
  const requested = rawRequested === 'update' ? 'upgrade' : rawRequested;

  if (requested === 'client-update' || requested === 'client-update-bridge') {
    const { runDesktopUpdateCommand } = await import('./desktop-update-command.ts');
    const { setupStateHome } = await import('../installation/setup-state.ts');
    const identity = applicationIdentity(buildInfo);
    if (!identity.runtimePath || identity.distribution !== 'bootstrap-js') {
      stdout.write(`${JSON.stringify({ ok: false, detailCode: 'desktop-update-setup-required' })}\n`);
      return 1;
    }
    const deps = { context: { home: setupStateHome() }, applicationPath: identity.applicationPath,
      runtimePath: identity.runtimePath };
    if (requested === 'client-update-bridge') {
      if (args.length !== 0) return 2;
      await (await import('../updates/desktop-update-bridge.ts')).startDesktopBridge(deps);
      return 0;
    }
    if (args.length === 1 && args[0] === 'install-helper') {
      try {
        await (await import('../updates/desktop-update-bridge.ts')).installDesktopBridge(deps);
        stdout.write(`${JSON.stringify({ ok: true })}\n`); return 0;
      } catch {
        stdout.write(`${JSON.stringify({ ok: false, detailCode: 'desktop-update-helper-setup-failed' })}\n`); return 1;
      }
    }
    // Run by the newly installed build after `cosy update`, and by the installer for an unsandboxed app:
    // refresh an owned bridge while a sandboxed app needs it, retire it once none does.
    if (args.length === 1 && args[0] === 'refresh-helper') {
      try {
        const outcome = await (await import('../updates/desktop-update-bridge.ts')).refreshDesktopBridge(deps);
        stdout.write(`${JSON.stringify({ ok: true, ...outcome })}\n`); return 0;
      } catch {
        stdout.write(`${JSON.stringify({ ok: false, status: 'failed', detailCode: 'desktop-update-helper-refresh-failed' })}\n`);
        return 1;
      }
    }
    return runDesktopUpdateCommand(args, deps, stdout);
  }

  if (requested === 'help' || requested === '--help' || requested === '-h') {
    if (args.length > 0) {
      stderr.write(`${command}: help takes no arguments\n`);
      return 2;
    }
    stdout.write(help(buildInfo.packaged));
    return 0;
  }

  if (requested === 'version' || requested === '--version' || requested === '-V') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
      stderr.write(`${command}: version accepts only --json\n`);
      return 2;
    }
    if (args[0] === '--json') {
      stdout.write(`${versionJson(buildInfo)}\n`);
    } else {
      const commit = buildInfo.dirty ? `${buildInfo.commit}+dirty` : buildInfo.commit;
      stdout.write(`${PRODUCT_IDENTITY.productName} ${buildInfo.version} (${commit}, ${buildInfo.target})\n`);
    }
    return 0;
  }

  if (requested === 'doctor') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
      stderr.write(`${command}: doctor accepts only --json\n`);
      return 2;
    }
    try {
      const assets = await (dependencies.inspectRuntimeAssets ?? defaultInspectRuntimeAssets)(buildInfo);
      const report = await (dependencies.collectDoctorReport ?? defaultCollectDoctorReport)(buildInfo, assets);
      if (args[0] === '--json') {
        stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        if (dependencies.renderDoctorReport) {
          stdout.write(dependencies.renderDoctorReport(report));
        } else {
          const { renderDoctorReport } = await import('../installation/doctor.ts');
          stdout.write(renderDoctorReport(report as Parameters<typeof renderDoctorReport>[0], {
            color: await humanColor(dependencies),
            language: persistedCliLanguage(),
          }));
        }
      }
      return report.ok ? 0 : 1;
    } catch {
      const failure = {
        schemaVersion: 1,
        product: PRODUCT_IDENTITY.productName,
        version: buildInfo.version,
        effects: 'forbidden',
        ok: false,
        detailCode: 'doctor-internal-error',
        summary: 'Doctor could not complete its read-only inspection.',
        remediation: { kind: 'command', command: 'cosyncing repair', message: 'Repair the installation, then rerun doctor.' },
      } as const;
      if (args[0] === '--json') stdout.write(`${JSON.stringify(failure, null, 2)}\n`);
      else {
        const text = cliMessages(persistedCliLanguage()).doctor;
        stderr.write(`${text.internalFailureSummary}\n${text.fixLabel} ${text.remediation({
          id: 'doctor.internal',
          status: 'fail',
          detailCode: failure.detailCode,
          summary: failure.summary,
          remediation: failure.remediation,
        })} (${failure.remediation.command})\n`);
      }
      return 1;
    }
  }

  if (requested === 'setup') {
    const allowed = new Set([
      '--yes',
      '--accept-managed-runtime-ownership',
      '--enable-systemd-lingering',
      '--no-install-agent-skill',
      '--install-opencode-shim',
      '--no-install-opencode-shim',
      '--install-claude-mod',
      '--no-install-claude-mod',
      '--replace-legacy-pi-bridge',
      '--upgrade-legacy-agent-skill',
    ]);
    const unknown = args.find((arg) => !allowed.has(arg));
    const duplicates = args.some((arg, index) => args.indexOf(arg) !== index);
    if (unknown || duplicates) {
      stderr.write(`${command}: setup received an unknown or duplicate option${unknown ? ` ${JSON.stringify(unknown)}` : ''}\n`);
      return 2;
    }
    const yes = args.includes('--yes');
    const acceptManagedRuntimeOwnership = args.includes('--accept-managed-runtime-ownership');
    const enableSystemdLingering = args.includes('--enable-systemd-lingering');
    const installAgentSkill = !args.includes('--no-install-agent-skill');
    // Tri-state, and neither flag is not a yes. A plain `--yes` keeps whatever an earlier run stored, so a
    // standing decline survives it; `--install-claude-mod` is the explicit yes, interactive or with `--yes`,
    // and acts in the same run even after a decline or a removal inside Claude.
    if (args.includes('--install-claude-mod') && args.includes('--no-install-claude-mod')) {
      stderr.write(`${command}: setup received both --install-claude-mod and --no-install-claude-mod\n`);
      return 2;
    }
    const installClaudeMod: boolean | undefined = args.includes('--no-install-claude-mod')
      ? false
      : args.includes('--install-claude-mod') ? true : undefined;
    const replaceLegacyPiBridge = args.includes('--replace-legacy-pi-bridge');
    const upgradeLegacyAgentSkill = args.includes('--upgrade-legacy-agent-skill');
    // Tri-state consent. If both flags are passed, --no- wins deterministically. 'unset' (neither) never
    // silently enables in the non-interactive path — the presenter honors only a prior stored opt-in.
    const opencodeShimSignal: OpencodeShimSignal = args.includes('--no-install-opencode-shim')
      ? 'off'
      : args.includes('--install-opencode-shim')
        ? 'on'
        : 'unset';
    // Non-interactive negative flags require --yes; the bare positive opt-in (--install-opencode-shim) does not
    // — it only informs the non-interactive presenter and is inert in the interactive (clack) path. The two
    // Claude mod flags are answers in either path: the wizard takes them instead of asking.
    if (!yes && (acceptManagedRuntimeOwnership || enableSystemdLingering
      || !installAgentSkill || opencodeShimSignal === 'off'
      || replaceLegacyPiBridge || upgradeLegacyAgentSkill)) {
      stderr.write(`${command}: non-interactive setup flags require --yes\n`);
      return 2;
    }
    if (yes && !acceptManagedRuntimeOwnership) {
      stderr.write(JSON.stringify({
        schemaVersion: 1,
        detailCode: 'managed-runtime-ownership-acknowledgement-required',
        message: `${command} setup --yes requires --accept-managed-runtime-ownership.`,
      }) + '\n');
      return 2;
    }
    if (!yes && !dependencies.runSetup && !process.stdin.isTTY) {
      stderr.write(`${command} setup requires an interactive terminal; use --yes --accept-managed-runtime-ownership for safe non-interactive defaults.\n`);
      return 2;
    }
    try {
      const setup = dependencies.runSetup
        ? await dependencies.runSetup({
            yes,
            acceptManagedRuntimeOwnership,
            enableSystemdLingering,
            installAgentSkill,
            opencodeShimSignal,
            ...(installClaudeMod === undefined ? {} : { installClaudeMod }),
            replaceLegacyPiBridge,
            upgradeLegacyAgentSkill,
          })
        : await defaultRunSetup({
            yes,
            acceptManagedRuntimeOwnership,
            enableSystemdLingering,
            installAgentSkill,
            opencodeShimSignal,
            ...(installClaudeMod === undefined ? {} : { installClaudeMod }),
            replaceLegacyPiBridge,
            upgradeLegacyAgentSkill,
            buildInfo,
            stdout,
            ...(dependencies.setupOverrides ? { setupOverrides: dependencies.setupOverrides } : {}),
          });
      return setup.exitCode;
    } catch {
      stderr.write(`${PRODUCT_IDENTITY.productName} setup failed before mutation. Run '${command} doctor' for details.\n`);
      return 1;
    }
  }

  if (requested === 'pair') {
    let json = false;
    let wait = false;
    let brokerUrl: string | undefined;
    let clientLabel: string | undefined;
    let statusPairingId: string | undefined;
    let statusTimeoutSeconds: number | undefined;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === '--json' && !json) { json = true; continue; }
      if (arg === '--wait' && !wait) { wait = true; continue; }
      if (arg === '--status' && statusPairingId === undefined) {
        const value = args[index + 1]?.trim();
        if (!value || value.startsWith('--')) {
          stderr.write(`${command} pair: --status requires the pairing id from a previous pair --json\n`);
          return 2;
        }
        statusPairingId = value;
        index += 1;
        continue;
      }
      if (arg === '--timeout' && statusTimeoutSeconds === undefined) {
        const value = args[index + 1]?.trim();
        if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 120) {
          stderr.write(`${command} pair: --timeout accepts a whole number of seconds from 1 to 120\n`);
          return 2;
        }
        statusTimeoutSeconds = Number(value);
        index += 1;
        continue;
      }
      if (arg === '--broker-url' && brokerUrl === undefined) {
        const value = args[index + 1]?.trim();
        if (!value || value.startsWith('--')) {
          stderr.write(`${command} pair: --broker-url requires an HTTP or HTTPS URL\n`);
          return 2;
        }
        brokerUrl = value;
        index += 1;
        continue;
      }
      if (arg === '--label' && clientLabel === undefined) {
        const value = args[index + 1]?.trim();
        if (!value || value.startsWith('--') || value.length > 128 || /[\0\r\n]/.test(value)) {
          stderr.write(`${command} pair: --label requires a device label of at most 128 characters\n`);
          return 2;
        }
        clientLabel = value;
        index += 1;
        continue;
      }
      stderr.write(`${command} pair: unknown or duplicate option ${JSON.stringify(arg)}\n`);
      return 2;
    }
    if (statusPairingId) {
      // Reporting an existing offer is a read. It takes nothing that could create one.
      if (wait || brokerUrl || clientLabel) {
        stderr.write(`${command} pair: --status reports an existing pairing offer and takes no --wait, --broker-url, or --label\n`);
        return 2;
      }
    } else if (statusTimeoutSeconds !== undefined) {
      stderr.write(`${command} pair: --timeout applies to --status\n`);
      return 2;
    } else if (json && !brokerUrl) {
      stderr.write(`${command} pair: --json requires --broker-url to preserve the schemaVersion 1 output contract\n`);
      return 2;
    }
    const pair = await (dependencies.runPair ?? defaultRunPair)({
      json,
      wait,
      ...(brokerUrl ? { brokerUrl } : {}),
      ...(clientLabel ? { clientLabel } : {}),
      ...(statusPairingId ? { statusPairingId } : {}),
      ...(statusTimeoutSeconds === undefined ? {} : { statusTimeoutSeconds }),
      invocation: command,
      stdout,
      stderr,
    });
    return pair.exitCode;
  }

  if (requested === 'devices') {
    const [subcommand, ...deviceArgs] = args;
    if (subcommand === 'list') {
      if (deviceArgs.length > 1 || (deviceArgs.length === 1 && deviceArgs[0] !== '--json')) {
        stderr.write(`${command} devices list: accepts only --json\n`);
        return 2;
      }
      const listed = await (dependencies.runDevicesList ?? defaultRunDevicesList)({
        json: deviceArgs[0] === '--json',
        invocation: command,
        stdout,
        stderr,
      });
      return listed.exitCode;
    }
    if (subcommand === 'revoke') {
      const [peerId, ...flags] = deviceArgs;
      if (!peerId || peerId.startsWith('--')) {
        stderr.write(`${command} devices revoke: a device id is required\n`);
        return 2;
      }
      const allowed = new Set(['--yes', '--json']);
      if (flags.some((flag) => !allowed.has(flag)) || flags.some((flag, index) => flags.indexOf(flag) !== index)) {
        stderr.write(`${command} devices revoke: unknown or duplicate option\n`);
        return 2;
      }
      const revoked = await (dependencies.runDevicesRevoke ?? defaultRunDevicesRevoke)({
        peerId,
        yes: flags.includes('--yes'),
        json: flags.includes('--json'),
        interactive: process.stdin.isTTY,
        invocation: command,
        stdout,
        stderr,
      });
      return revoked.exitCode;
    }
    stderr.write(`${command} devices: expected 'list' or 'revoke <id>'\n`);
    return 2;
  }

  if (requested === 'status') {
    let json = false;
    let readiness = false;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === '--json' && !json) { json = true; continue; }
      if (arg === '--readiness' && !readiness) { readiness = true; continue; }
      stderr.write(`${command} status: unknown or duplicate option ${JSON.stringify(arg)}\n`);
      return 2;
    }
    if (readiness && !json) {
      stderr.write(`${command} status: --readiness is a machine-readable readiness document; add --json\n`);
      return 2;
    }
    const color = json ? false : await humanColor(dependencies);
    return (await (dependencies.runStatus ?? ((options) => defaultRunStatus({ ...options, buildInfo, color })))(
      {
        json,
        ...(readiness ? { readiness: true } : {}),
        invocation: command,
        stdout,
        stderr,
      },
    )).exitCode;
  }

  if (requested === 'start' || requested === 'stop' || requested === 'restart') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
      stderr.write(`${command} ${requested}: accepts only --json\n`);
      return 2;
    }
    return (await (dependencies.runServiceCommand ?? ((options) => defaultRunServiceCommand({ ...options, buildInfo })))(
      { action: requested, json: args[0] === '--json', invocation: command, stdout, stderr },
    )).exitCode;
  }

  if (requested === 'logs') {
    let json = false;
    let follow = false;
    let lines = 200;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === '--json' && !json) { json = true; continue; }
      if (arg === '--follow' && !follow) { follow = true; continue; }
      if (arg === '--lines' && lines === 200) {
        const value = args[index + 1];
        if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 10_000) {
          stderr.write(`${command} logs: --lines requires an integer from 1 to 10000\n`);
          return 2;
        }
        lines = Number(value);
        index += 1;
        continue;
      }
      stderr.write(`${command} logs: unknown or duplicate option ${JSON.stringify(arg)}\n`);
      return 2;
    }
    if (json && follow) {
      stderr.write(`${command} logs: --json cannot be combined with --follow\n`);
      return 2;
    }
    return (await (dependencies.runLogs ?? ((options) => defaultRunLogs({ ...options, buildInfo })))(
      { json, follow, lines, invocation: command, stdout, stderr },
    )).exitCode;
  }

  if (requested === 'repair') {
    const allowed = new Set(['--yes', '--accept-legacy-integrations', '--json']);
    if (args.some((arg) => !allowed.has(arg)) || args.some((arg, index) => args.indexOf(arg) !== index)) {
      stderr.write(`${command} repair: unknown or duplicate option\n`);
      return 2;
    }
    const yes = args.includes('--yes');
    const json = args.includes('--json');
    const allowLegacyIntegrations = args.includes('--accept-legacy-integrations');
    if (allowLegacyIntegrations && !yes) {
      stderr.write(`${command} repair: --accept-legacy-integrations requires --yes in non-interactive form\n`);
      return 2;
    }
    if (!yes && !process.stdin.isTTY && !dependencies.runRepair) {
      stderr.write(`${command} repair requires an interactive terminal or --yes\n`);
      return 2;
    }
    if (json && !yes && !dependencies.runRepair) {
      stderr.write(`${command} repair: --json requires --yes so prompts cannot corrupt JSON output\n`);
      return 2;
    }
    return (await (dependencies.runRepair ?? ((options) => defaultRunRepair({ ...options, buildInfo })))(
      { yes, allowLegacyIntegrations, json, interactive: process.stdin.isTTY, invocation: command, stdout, stderr },
    )).exitCode;
  }

  if (requested === 'claude-mod' || requested === 'bridge') {
    const [refreshSubcommand, ...refreshArgs] = args;
    if (refreshSubcommand !== 'refresh') {
      stderr.write(`${command} ${requested}: expected 'refresh'\n`);
      return 2;
    }
    // The upgrade passes the state home it already resolved, because the child it spawns gets a
    // minimal environment and a lost COSYNCING_HOME would mean refreshing a copy on another
    // machine's default path. An explicit flag is also easier to audit than an inherited variable.
    const parsed = parseRefreshOptions(`${command} ${requested} refresh`, refreshArgs, stderr);
    if (typeof parsed === 'number') return parsed;
    const refresh: NonNullable<CliDependencies['runBridgeRefresh']> = requested === 'claude-mod'
      ? dependencies.runClaudeModRefresh ?? ((options) => defaultRunClaudeModRefresh({ ...options, buildInfo }))
      : dependencies.runBridgeRefresh ?? ((options) => defaultRunBridgeRefresh({ ...options, buildInfo }));
    return (await refresh({ ...parsed, invocation: command, stdout, stderr })).exitCode;
  }

  if (requested === 'upgrade') {
    let yes = false;
    let json = false;
    let manifestUrl: string | undefined;
    let components: readonly UpdateComponent[] | undefined;
    let pinnedReleaseId: string | undefined;
    let preparedJobId: string | undefined;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === '--yes' && !yes) { yes = true; continue; }
      if (arg === '--json' && !json) { json = true; continue; }
      // Accepted, validated, and never inferred: an automated caller that names no
      // scope gets the historical implicit desktop reconciliation, so the flag has to
      // be spelled out by anything acting on a user's behalf.
      if (arg === '--components' && components === undefined) {
        const value = args[index + 1];
        const parsed = parseUpgradeComponents(value);
        if (!parsed) {
          stderr.write(`${command} upgrade: --components accepts broker, client, or broker,client\n`);
          return 2;
        }
        components = parsed;
        index += 1;
        continue;
      }
      // A caller acting on a person's reviewed consent names the release it was given. The
      // installer honours it exactly or refuses; it never resolves the mutable pointer instead.
      if (arg === '--release' && pinnedReleaseId === undefined) {
        const parsed = parseUpgradeReleaseId(args[index + 1]);
        if (!parsed) {
          stderr.write(`${command} upgrade: --release requires a release identity like rel-1.2.3+abcdefa\n`);
          return 2;
        }
        pinnedReleaseId = parsed;
        index += 1;
        continue;
      }
      if (arg === '--prepared-job' && preparedJobId === undefined) {
        const value = args[++index];
        if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
          stderr.write(`${command} upgrade: --prepared-job requires a durable job id\n`);
          return 2;
        }
        preparedJobId = value;
        continue;
      }
      if (arg === '--manifest' && manifestUrl === undefined) {
        const value = args[index + 1];
        try {
          const parsed = value ? new URL(value) : undefined;
          if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('invalid');
        } catch {
          stderr.write(`${command} upgrade: --manifest requires a credential-free HTTPS URL\n`);
          return 2;
        }
        manifestUrl = value;
        index += 1;
        continue;
      }
      stderr.write(`${command} upgrade: unknown or duplicate option ${JSON.stringify(arg)}\n`);
      return 2;
    }
    if (preparedJobId && (!pinnedReleaseId || components?.length !== 1 || components[0] !== 'broker')) {
      stderr.write(`${command} upgrade: --prepared-job requires a pinned broker-only operation\n`);
      return 2;
    }
    if (!yes && !process.stdin.isTTY && !dependencies.runUpgrade) {
      stderr.write(`${command} upgrade requires an interactive terminal or --yes\n`);
      return 2;
    }
    if (json && !yes && !dependencies.runUpgrade) {
      stderr.write(`${command} upgrade: --json requires --yes so prompts cannot corrupt JSON output\n`);
      return 2;
    }
    const color = json ? false : await humanColor(dependencies);
    return (await (dependencies.runUpgrade ?? ((options) => defaultRunUpgrade({
      ...options, buildInfo, color, ...(dependencies.upgradeTransaction ? { transaction: dependencies.upgradeTransaction } : {}),
    })))(
      {
        yes,
        json,
        ...(manifestUrl ? { manifestUrl } : {}),
        ...(components ? { components } : {}),
        ...(pinnedReleaseId ? { pinnedReleaseId } : {}),
        ...(preparedJobId ? { preparedJobId } : {}),
        interactive: process.stdin.isTTY,
        invocation: command,
        stdout,
        stderr,
      },
    )).exitCode;
  }

  if (requested === 'uninstall') {
    const allowed = new Set(['--yes', '--accept-legacy-integrations', '--purge-data', '--confirm-purge-data', '--json']);
    if (args.some((arg) => !allowed.has(arg)) || args.some((arg, index) => args.indexOf(arg) !== index)) {
      stderr.write(`${command} uninstall: unknown or duplicate option\n`);
      return 2;
    }
    const yes = args.includes('--yes');
    const allowLegacyIntegrations = args.includes('--accept-legacy-integrations');
    const purgeData = args.includes('--purge-data');
    const confirmPurgeData = args.includes('--confirm-purge-data');
    const json = args.includes('--json');
    if ((allowLegacyIntegrations || confirmPurgeData) && !yes) {
      stderr.write(`${command} uninstall: non-interactive confirmation flags require --yes\n`);
      return 2;
    }
    if (confirmPurgeData && !purgeData) {
      stderr.write(`${command} uninstall: --confirm-purge-data requires --purge-data\n`);
      return 2;
    }
    if (!yes && !process.stdin.isTTY && !dependencies.runUninstall) {
      stderr.write(`${command} uninstall requires an interactive terminal or --yes\n`);
      return 2;
    }
    if (json && !yes && !dependencies.runUninstall) {
      stderr.write(`${command} uninstall: --json requires --yes so prompts cannot corrupt JSON output\n`);
      return 2;
    }
    return (await (dependencies.runUninstall ?? ((options) => defaultRunUninstall({ ...options, buildInfo })))(
      { yes, allowLegacyIntegrations, purgeData, confirmPurgeData, json, interactive: process.stdin.isTTY, invocation: command, stdout, stderr },
    )).exitCode;
  }

  if (requested === 'dsh') {
    const [subcommand, ...rest] = args;
    const runners: Record<string, typeof runDshConnectCommand | typeof runDshDisconnectCommand | typeof runDshStatusCommand> = {
      connect: runDshConnectCommand,
      disconnect: runDshDisconnectCommand,
      status: runDshStatusCommand,
    };
    const run = subcommand === undefined ? undefined : runners[subcommand];
    if (!run) {
      stderr.write(`${command} dsh: expected connect, disconnect, or status\n`);
      return 2;
    }
    let json = false;
    let baseUrl: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index]!;
      if (arg === '--json' && !json) { json = true; continue; }
      if (arg === '--url' && baseUrl === undefined) {
        const value = rest[index + 1];
        try {
          const parsed = value ? new URL(value) : undefined;
          // A credential in the address is refused here as everywhere else: this
          // command exists partly so a credential never travels in argv, and
          // accepting `http://user:token@host` would defeat that in one line.
          if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('invalid');
        } catch {
          stderr.write(`${command} dsh ${subcommand}: --url requires a credential-free http(s) address\n`);
          return 2;
        }
        baseUrl = value;
        index += 1;
        continue;
      }
      stderr.write(`${command} dsh ${subcommand}: unknown or duplicate option ${JSON.stringify(arg)}\n`);
      return 2;
    }
    if (json && subcommand === 'connect' && !process.stdin.pipe && process.stdin.isTTY) {
      stderr.write(`${command} dsh connect: --json needs the URL on stdin, since nothing may be prompted\n`);
      return 2;
    }
    return (await run(
      { json, invocation: command, stdout, stderr, ...(baseUrl ? { baseUrl } : {}) },
    )).exitCode;
  }

  if (requested !== 'broker') {
    stderr.write(`${command}: unknown command ${JSON.stringify(requested)}\nRun '${command} help' for usage.\n`);
    return 2;
  }

  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    stdout.write(help(buildInfo.packaged));
    return 0;
  }

  const allowedFlags = new Set(['--dev-bypass-first-run']);
  const unknown = args.filter((arg) => !allowedFlags.has(arg));
  if (unknown.length > 0) {
    stderr.write(`${command} broker: unknown option ${JSON.stringify(unknown[0])}\n`);
    return 2;
  }
  const devBypass = args.includes('--dev-bypass-first-run');
  if (devBypass && buildInfo.packaged) {
    stderr.write(`${command} broker: --dev-bypass-first-run is unavailable in packaged builds\n`);
    return 2;
  }

  const inspection = (dependencies.inspectInstallState ?? inspectInstallState)();
  if (!inspection.committed && !devBypass) {
    stderr.write(
      `${PRODUCT_IDENTITY.productName} setup is incomplete (${inspection.reason}). ` +
        `Run '${PRODUCT_IDENTITY.primaryBinary} setup' before starting the broker.\n`,
    );
    return 1;
  }

  if (devBypass) process.env.COSYNCING_DEV_MODE = '1';

  try {
    const runtime = await (dependencies.startBroker ?? defaultStartBroker)();
    const removeSignalHandlers = dependencies.installSignalHandlers
      ? dependencies.installSignalHandlers(runtime)
      : await defaultInstallSignalHandlers(runtime);
    try {
      await runtime.closed;
    } finally {
      removeSignalHandlers();
    }
    return 0;
  } catch (error) {
    stderr.write(`${PRODUCT_IDENTITY.productName} broker failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Should a finished command END the process, rather than return and drain?
 *
 * Only a FAILED `broker` invocation. Starting a server is the one command that
 * can leave the event loop non-empty after it fails — it registers timers,
 * watchers and sockets before it can throw — so returning would leave this
 * process alive forever having printed that it failed. Every other command
 * (doctor, setup, uninstall, a rejected argument, a cancelled prompt) returns
 * from work that holds nothing open, drains, and exits on its own; forcing
 * those would buy nothing and could cut short whatever they are still flushing.
 *
 * Exported so the policy can be tested directly. For commands that hold nothing
 * open the two behaviors are indistinguishable from outside the process today,
 * which is precisely why the rule is pinned here rather than inferred from
 * observed exits — the cost of getting it wrong is latent, not immediate.
 */
export function forcesFatalExit(argv: readonly string[], exitCode: number): boolean {
  return exitCode !== 0 && argv[0] === 'broker';
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const exitCode = await runCli(argv);
  // `runCli` stays a plain function returning a number, which is what makes it
  // testable, so ending the process belongs here at the entry point. The
  // diagnostic is already in the stream by now, so it is flushed rather than
  // rewritten. See {@link forcesFatalExit} for why this is scoped so narrowly.
  if (forcesFatalExit(argv, exitCode)) await exitAfterDiagnostics(exitCode);
  process.exitCode = exitCode;
}
