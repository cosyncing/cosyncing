#!/usr/bin/env bun
import { parseBrokerServiceEnvironment } from '../../src/installation/service-manager.ts';
/** Deterministic lifecycle, repair, signed upgrade/rollback, and owned-uninstall acceptance. */
import { runDurablePermissionChecks } from '../helpers/durable-permission-checks.ts';
import { runDesktopClientChecks } from '../helpers/desktop-client-checks.ts';
import { runRuntimeUpgradeChecks } from '../helpers/runtime-upgrade-checks.ts';
import type { AgentSetupDiagnosis, SetupCheck } from '@cosyncing/adapter-api';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  inspectPiBridgeAsset,
  PI_BRIDGE_EMBEDDED_SHA256,
  PI_BRIDGE_EMBEDDED_SOURCE,
} from '../../../adapters/pi/src/index.ts';
import {
  OMP_BRIDGE_EMBEDDED_SHA256,
  OMP_BRIDGE_EMBEDDED_SOURCE,
} from '../../../adapters/omp/src/bridge-asset.ts';
import type {
  SetupDiagnosisContext,
  SetupHttpProbe,
} from '../../../adapter-api/src/index.ts';
import {
  collectBrokerReadiness,
  collectLifecycleStatus,
  createLifecycleSystemdProvider,
  inspectRepair,
  inspectUninstall,
  readServiceLogs,
  refreshClaudeMod,
  refreshPackagedBridges,
  runRepair,
  runServiceCommand,
  runUninstall,
  renderLifecycleStatus,
  type LifecycleStatusReport,
} from '../../src/installation/broker-lifecycle.ts';
import {
  defaultManagedHostEffects,
  managedHostStore,
  readManagedHostOwnership,
  type LiveProcess,
  type ManagedHostLocation,
  type ManagedHostOwnership,
} from '../../src/runtime/managed-host.ts';
const BOOT = 'boot-aaaa';
import { cliMessages, cliPaint } from '../../src/cli/cli-i18n.ts';
import { PRODUCT_IDENTITY } from '../../../adapter-api/src/index.ts';
import { PINNED_BUN_RUNTIME_VERSION } from '../../src/runtime/application-identity.ts';
import { BUILD_INFO, buildFingerprint } from '../../src/runtime/build-info.ts';
import { ArtifactStore } from '../../src/artifacts/artifact-store.ts';
import { createSetupDiagnosisContext } from '../../src/installation/diagnosis-context.ts';
import { runCli } from '../../src/cli/cli.ts';
import {
  localizeCliStatusValue,
  translateUpgradeTextToChinese,
  ZH_STATUS_VALUES,
  type CliStatusValue,
} from '../../src/cli/cli-i18n.ts';
import { brokerConfigPath, defaultBrokerConfig, writeBrokerConfig, type BrokerConfig } from '../../src/runtime/configuration.ts';
import {
  ensureInstallationCredentials,
  readBrokerToken,
  readOmpIntegration,
  readPiIntegration,
} from '../../src/security/credentials.ts';
import {
  committedInstallState,
  inspectInstallState,
  writeInstallState,
  type InstalledResourceRecord,
} from '../../src/installation/install-state.ts';
import {
  defaultRunBinary,
  releaseManifestForTests,
  runUpgrade,
  type ReleaseArtifact,
  type ReleaseJavaScriptApp,
  type ReleaseManifest,
  type ReleaseWebSidecar,
  type UpgradeServiceController,
} from '../../src/updates/release-upgrade.ts';
import { renderPostUpgradeChecks } from '../../src/updates/post-upgrade-check.ts';
import { RELEASE_DOWNLOAD_PROXY_HINT } from '../../src/updates/release-download.ts';
import { readUpgradeFailureDiagnostic, upgradeFailureDiagnosticPath } from '../../src/updates/upgrade-diagnostics.ts';
import { preparedUpgradeInput, stageUpgradeArtifacts } from '../../src/updates/prepared-upgrade.ts';
import { verifyUpgradeCandidate } from '../../src/updates/release-upgrade.ts';
import { UpdateOperationStore } from '../../src/updates/update-operation-store.ts';
import { generateIdentityKeyPair, generateX25519KeyPair } from '@cosyncing/crypto';
import { TransportPairingRegistry } from '../../src/transport/transport-pairing.ts';
import {
  atomicWriteOwnerOnly,
  ensureOwnerOnlyDirectory,
  inspectOwnerOnlyDirectory,
  inspectOwnerOnlyFile,
} from '../../src/security/secure-files.ts';
import {
  SYSTEMD_SERVICE_NAME,
  type DurableServiceProvider,
  type DurableServiceStatus,
  type DurableServiceVersions,
  type ServiceCommandResult,
  type ServiceCommandRunner,
} from '../../src/installation/service-manager.ts';
import {
  readCodexDaemonOwnership,
  readSetupState,
  setCodexDaemonOwnership,
  writeSetupState,
} from '../../src/installation/setup-state.ts';
import { decideCodexDaemonOwnership } from '../../../adapters/codex/src/index.ts';
import type { CodexDaemonStatus } from '../../src/installation/broker-lifecycle.ts';
import { LEGACY_TAILSCALE_RESOURCE_ID } from '../../src/installation/legacy-connectivity-migration.ts';
import {
  BUN_RUNTIMES_RESOURCE_ID,
  bunRuntimesReceipt,
  ownedBunRuntimeEntryOf,
} from '../../src/installation/bun-runtime-receipt.ts';
import {
  captureProcessOutput,
  isolatedBrokerFixtureEnvironment,
  reserveLoopbackFixturePort,
  waitForBrokerHealth,
} from '../helpers/isolated-broker-fixture.ts';
import {
  AGENT_SKILL_SHA256,
  AGENT_SKILL_SOURCE,
  agentSkillTargets,
} from '../../src/installation/agent-skill.ts';
import {
  OPENCODE_SHIM_BLOCK_BEGIN,
  OPENCODE_SHIM_RC_RESOURCE_IDS,
  OPENCODE_SHIM_RESOURCE_ID,
  OPENCODE_SHIM_SHA256,
  OPENCODE_SHIM_SOURCE,
  installRcBlock,
  opencodeShimPort,
  opencodeShimShellPath,
} from '../../../adapters/opencode/src/shim.ts';
import {
  claudeModMarketplaceDir,
  claudeModReceiptFor,
  claudeModStampedSocketPath,
  inspectClaudeModMarketplace,
  writeClaudeModMarketplace,
  CLAUDE_MOD_RESOURCE_ID,
} from '../../src/installation/claude-mod-ownership.ts';
import { acquireInstallationLock, installationLockPath } from '../../src/installation/installation-lock.ts';
import { PI_BRIDGE_OWNERSHIP_SPEC, recordAutoInstalledBridge } from '../../src/installation/pi-bridge-ownership.ts';
import { fakeClaude } from '../helpers/fake-claude-cli.ts';

function readFrozenTextFixture(path: string): string {
  const asset = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (asset.schemaVersion !== 1 || asset.release !== '0.1.0'
    || !Array.isArray(asset.lines) || !asset.lines.every((line) => typeof line === 'string')
    || typeof asset.trailingNewline !== 'boolean') throw new Error(`invalid frozen text fixture: ${path}`);
  return `${asset.lines.join('\n')}${asset.trailingNewline ? '\n' : ''}`;
}

// The repair fixture comes from the frozen released asset, never from the production identity constant.
const PI_BRIDGE_V010_FIXTURE = readFrozenTextFixture(join(
  import.meta.dir,
  '../../../pi-engine/assets/legacy/cosyncing-bridge-v0.1.0.json',
));

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The first node of a tree that is not owner-only, or undefined when every node is. */
function ownerOnlyTreeProblem(root: string): string | undefined {
  const directory = inspectOwnerOnlyDirectory(root);
  if (directory.status !== 'ok') return `${root}: ${directory.status}/${directory.problem ?? ''}`;
  for (const name of readdirSync(root, { withFileTypes: true })) {
    const child = join(root, name.name);
    if (name.isDirectory()) {
      const nested = ownerOnlyTreeProblem(child);
      if (nested) return nested;
      continue;
    }
    const file = inspectOwnerOnlyFile(child);
    if (file.status !== 'ok') return `${child}: ${file.status}/${file.problem ?? ''}`;
  }
  return undefined;
}

function ownerOnlyTree(root: string): boolean {
  return ownerOnlyTreeProblem(root) === undefined;
}

const BUILD = Object.freeze({
  schemaVersion: 2 as const,
  version: '1.0.0',
  commit: '1111111',
  buildDate: '2026-07-17T00:00:00.000Z',
  target: 'linux-x64',
  distribution: 'native' as const,
  packaged: true,
  dirty: false,
  schemaVersions: BUILD_INFO.schemaVersions,
  contract: BUILD_INFO.contract,
});

interface NetworkState {
  route: 'missing' | 'desired' | 'conflict' | 'funnel-conflict';
  available: boolean;
}

interface TailscaleServeInspection {
  schemaVersion: 1;
  topology: string;
  backend: string;
  executablePath?: string;
  dnsName?: string;
  advertisedUrl?: string;
  httpsCapability: string;
  route: 'missing' | 'desired' | 'conflict' | 'funnel-conflict' | 'unavailable';
  desiredTarget: string;
  detailCode: string;
  summary: string;
}
interface TailscaleServeRouteProvider {
  inspect(): Promise<TailscaleServeInspection>;
  registerPrivateHttpsRoot(): Promise<void>;
  removePrivateHttpsRoot(): Promise<void>;
}
const TAILSCALE_SERVE_RESOURCE_ID = LEGACY_TAILSCALE_RESOURCE_ID;
const TAILSCALE_SERVE_OWNERSHIP_MARKER = 'cosyncing-tailscale-serve-v1';
function tailscaleRouteReceiptTarget(value: { advertisedUrl?: string; desiredTarget: string }): string {
  return `${value.advertisedUrl}/ -> ${value.desiredTarget}`;
}

function tailscaleInspection(network: NetworkState, config: BrokerConfig): TailscaleServeInspection {
  return {
    schemaVersion: 1,
    topology: network.available ? 'native-linux' : 'missing',
    backend: network.available ? 'running' : 'missing',
    ...(network.available ? { executablePath: '/usr/bin/tailscale' } : {}),
    ...(network.available ? { dnsName: 'fixture.tailnet.ts.net', advertisedUrl: 'https://fixture.tailnet.ts.net' } : {}),
    httpsCapability: network.available ? 'ready' : 'unavailable',
    route: network.available ? network.route : 'unavailable',
    desiredTarget: config.broker.internalUrl,
    detailCode: `tailscale-${network.available ? network.route : 'missing'}`,
    summary: 'fixture Tailscale state',
  };
}

function contextFor(options: {
  userHome: string;
  config: BrokerConfig;
  network: NetworkState;
  health?: boolean;
}): SetupDiagnosisContext {
  return {
    effects: 'forbidden',
    platform: 'linux',
    arch: 'x64',
    env: { HOME: options.userHome, PATH: '/usr/bin:/bin' },
    homeDir: options.userHome,
    resolveExecutable(command) {
      if (command === 'tailscale' && options.network.available) return '/usr/bin/tailscale';
      if (command === 'systemctl') return '/usr/bin/systemctl';
      if (command === 'journalctl') return '/usr/bin/journalctl';
      return undefined;
    },
    inspectPath: (path) => ({ status: 'missing', readable: false, displayPath: path }),
    readText: () => ({ ok: false, reason: 'missing' }),
    readPackageVersion: () => undefined,
    async runReadOnly(_path, args) {
      if (args[0] === 'status') {
        return { status: 'ok', exitCode: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'fixture.tailnet.ts.net.' } }), stderr: '' };
      }
      const serve = options.network.route === 'missing' ? {} : {
        TCP: { 443: { HTTPS: true } },
        Web: { 'fixture.tailnet.ts.net:443': { Handlers: { '/': { Proxy: options.network.route === 'conflict' ? 'http://127.0.0.1:9999' : options.config.broker.internalUrl } } } },
        ...(options.network.route === 'funnel-conflict' ? { AllowFunnel: { 'fixture.tailnet.ts.net:443': true } } : {}),
      };
      return { status: 'ok', exitCode: 0, stdout: JSON.stringify(serve), stderr: '' };
    },
    async fetchJson(url) {
      const path = new URL(url).pathname;
      if (path === '/api/health') {
        return options.health === false
          ? { status: 'unreachable' }
          : { status: 'ok', statusCode: 200, json: { ok: true, product: 'cosyncing', version: BUILD.version, commit: BUILD.commit, buildFingerprint: buildFingerprint(BUILD), machine: options.config.broker.machineLabel } };
      }
      if (path === '/api/agents') return { status: 'ok', statusCode: 200, json: [
        { id: 'codex', displayName: 'Codex', supportsCreateSession: true, canCreateSession: false, syncEnabled: true },
        { id: 'opencode', displayName: 'OpenCode', supportsCreateSession: true, canCreateSession: true },
        { id: 'pi', displayName: 'Pi', supportsCreateSession: true, canCreateSession: false },
        { id: 'claude', displayName: 'Claude Code', supportsCreateSession: true, canCreateSession: true },
        { id: 'cline', displayName: 'Cline', supportsCreateSession: false, canCreateSession: false },
      ] };
      if (path === '/api/sessions') return { status: 'ok', statusCode: 200, json: [
        { id: 'one', status: 'active' }, { id: 'two', status: 'idle' },
      ] };
      if (path === '/api/agent-runtime-updates') return { status: 'ok', statusCode: 200, json: { updates: [
        { state: 'pending', updateAvailable: true },
        { state: 'current', updateAvailable: false },
      ] } };
      return { status: 'unreachable' };
    },
    async probeTcp() { return 'closed'; },
    listDirectory() { return { ok: false, reason: 'missing' } as const; },
    processAlive() { return false; },
    displayPath: (path) => path,
  };
}

class FakeService implements DurableServiceProvider {
  readonly id = 'systemd' as const;
  readonly serviceName = SYSTEMD_SERVICE_NAME;
  readonly definitionPath: string;
  readonly environmentPath: string;
  readonly persistenceTarget = 'systemd-user-linger:fixture';
  active = false;
  enabled = false;
  lingering = false;
  supported = true;
  failUninstall = false;
  calls: string[] = [];
  // Mirrors both real providers: the unit/plist lives in a SHARED system root (systemd's user directory,
  // ~/Library/LaunchAgents) while the environment file it points at lives in the state home's own
  // `service/` directory. Uninstall may empty the second and must never touch the first.
  constructor(root: string, stateHome: string) {
    this.definitionPath = join(root, 'service', SYSTEMD_SERVICE_NAME);
    this.environmentPath = join(stateHome, 'service', 'broker.env');
  }
  logsCommand(request: { follow: boolean; lines: number }): readonly string[] {
    return request.follow
      ? ['/usr/bin/journalctl', '--user', '-u', SYSTEMD_SERVICE_NAME, '-f']
      : ['/usr/bin/journalctl', '--user', '-u', SYSTEMD_SERVICE_NAME, '-n', String(request.lines), '--no-pager'];
  }
  expectedDefinition(): string { return '[Service]\nExecStart=/fixture/cosyncing\n'; }
  expectedEnvironment(): string { return 'COSYNCING_HOME="/fixture"\n'; }
  async inspect(): Promise<DurableServiceStatus> {
    const state = (path: string, expected: string): 'missing' | 'current' | 'drifted' =>
      !existsSync(path) ? 'missing' : readFileSync(path, 'utf8') === expected ? 'current' : 'drifted';
    return {
      provider: 'systemd', supported: this.supported,
      definition: state(this.definitionPath, this.expectedDefinition()),
      environment: state(this.environmentPath, this.expectedEnvironment()),
      enabled: this.enabled ? 'enabled' : 'disabled',
      active: this.active ? 'active' : 'inactive',
      lingering: this.lingering ? 'enabled' : 'disabled',
    };
  }
  async installDefinition(): Promise<void> {
    this.calls.push('install');
    atomicWriteOwnerOnly(this.definitionPath, this.expectedDefinition());
    atomicWriteOwnerOnly(this.environmentPath, this.expectedEnvironment());
    this.enabled = true;
  }
  async reloadDefinition(): Promise<void> { this.calls.push('reload'); }
  async setEnabled(value: boolean): Promise<void> { this.enabled = value; }
  async enableLingering(): Promise<void> { this.lingering = true; }
  async disableLingering(): Promise<void> { this.lingering = false; }
  async start(): Promise<void> { this.calls.push('start'); this.active = true; }
  async stop(): Promise<void> { this.calls.push('stop'); this.active = false; }
  async restart(): Promise<void> { this.calls.push('restart'); this.active = true; }
  async uninstall(): Promise<void> {
    this.calls.push('uninstall');
    if (this.failUninstall) throw new Error('fixture service shutdown failure');
    this.active = false;
    this.enabled = false;
    for (const path of [this.definitionPath, this.environmentPath]) if (existsSync(path)) unlinkSync(path);
  }
}

class FakeTailscale implements TailscaleServeRouteProvider {
  calls: string[] = [];
  constructor(readonly network: NetworkState, readonly config: BrokerConfig) {}
  async inspect(): Promise<TailscaleServeInspection> { return tailscaleInspection(this.network, this.config); }
  async registerPrivateHttpsRoot(): Promise<void> { this.calls.push('register'); this.network.route = 'desired'; }
  async removePrivateHttpsRoot(): Promise<void> { this.calls.push('remove'); this.network.route = 'missing'; }
}

interface Machine {
  root: string;
  userHome: string;
  home: string;
  cache: string;
  binary: string;
  alias: string;
  piAgentDir: string;
  claudeSettings: string;
  config: BrokerConfig;
  network: NetworkState;
  context: SetupDiagnosisContext;
  service: FakeService;
  tailscale: FakeTailscale;
}

function machine(options: {
  service?: boolean;
  tailscale?: boolean;
  resources?: InstalledResourceRecord[];
  binaryHash?: boolean;
} = {}): Machine {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-broker-lifecycle-'));
  const userHome = join(root, 'user');
  const home = join(userHome, '.cosyncing');
  const cache = join(userHome, '.cache', 'cosyncing');
  ensureOwnerOnlyDirectory(home);
  ensureOwnerOnlyDirectory(cache);
  const config = defaultBrokerConfig();
  config.broker.machineLabel = 'fixture-machine';
  writeBrokerConfig(config, home);
  ensureInstallationCredentials({ home, internalUrl: config.broker.internalUrl });
  writeSetupState({
    managedRuntimeAcknowledgedAt: '2026-07-17T00:00:00.000Z',
    serviceChoice: options.service ? 'systemd' : 'foreground',
    tailscaleServeRequested: options.tailscale === true,
  }, home);
  const binary = join(home, 'bin', 'cosyncing');
  const alias = join(home, 'bin', 'cosy');
  atomicWriteOwnerOnly(binary, 'old-binary-v1', { mode: 0o700 });
  symlinkSync('cosyncing', alias);
  const baseResources: InstalledResourceRecord[] = [
    { id: 'broker-binary', kind: 'binary', target: binary, ownership: { proof: options.binaryHash ? 'package-hash' : 'receipt', ...(options.binaryHash ? { installedSha256: hash('old-binary-v1') } : {}) } },
    { id: 'broker-alias', kind: 'alias', target: alias, ownership: { proof: 'receipt' } },
  ];
  const state = committedInstallState('2026-07-17T00:00:00.000Z');
  state.resources = [...baseResources, ...(options.resources ?? [])];
  writeInstallState(state, home);
  const network = { route: options.tailscale ? 'desired' as const : 'missing' as const, available: true };
  const context = contextFor({ userHome, config, network });
  const service = new FakeService(root, home);
  const tailscale = new FakeTailscale(network, config);
  const piAgentDir = join(userHome, '.pi', 'agent');
  const claudeSettings = join(userHome, '.claude', 'settings.json');
  return { root, userHome, home, cache, binary, alias, piAgentDir, claudeSettings, config, network, context, service, tailscale };
}

/**
 * An omp diagnosis shaped so `agentStateFromChecks` derives exactly the state
 * asked for. Only the ids that derivation reads are populated, so a change to
 * what `supported` means fails here rather than silently passing.
 */
function ompDiagnosis(state: 'supported' | 'missing'): AgentSetupDiagnosis {
  const pass = (id: string): SetupCheck => ({ id, status: 'pass', detailCode: `${id}-ok`, summary: id });
  const checks: SetupCheck[] = state === 'supported'
    ? [pass('omp.binary'), pass('omp.version'), pass('omp.bun-runtime')]
    : [{ id: 'omp.binary', status: 'fail', detailCode: 'binary-missing', summary: 'omp is not installed' }];
  return {
    agent: 'omp',
    displayName: 'omp',
    minimumVersion: {
      version: '0.0.0', requiredFeature: 'fixture', evidenceUrl: '', evidenceNote: 'fixture',
    },
    checks,
  };
}

function baseOptions(m: Machine) {
  return {
    home: m.home,
    cacheRoot: m.cache,
    buildInfo: BUILD,
    executablePath: m.binary,
    context: m.context,
    piAgentDir: m.piAgentDir,
    claudeSettingsPath: m.claudeSettings,
    systemdProviderFactory: () => m.service,
    tailscaleProviderFactory: () => m.tailscale,
  };
}

function installAgentSkills(m: Machine): ReturnType<typeof agentSkillTargets> {
  const targets = agentSkillTargets(m.context);
  for (const target of targets) atomicWriteOwnerOnly(target.path, AGENT_SKILL_SOURCE, { mode: 0o600 });
  const install = inspectInstallState(m.home);
  if (!install.committed) throw new Error('fixture install missing');
  install.state.resources.push(...targets.map((target): InstalledResourceRecord => ({
    id: target.resourceId,
    kind: 'agent-integration',
    target: target.path,
    ownership: { proof: 'package-hash', installedSha256: AGENT_SKILL_SHA256 },
  })));
  writeInstallState(install.state, m.home);
  writeSetupState({ ...readSetupState(m.home), agentSkillRequested: true }, m.home);
  return targets;
}

const cleanup: string[] = [];
try {
  {
    // Exercise process exit as well as the returned value: an uncancelled
    // deadline is invisible in-process, and a large doctor JSON can fill a pipe.
    const root = mkdtempSync(join(tmpdir(), 'cosyncing-lifecycle-update-output-'));
    cleanup.push(root);
    const entry = join(root, 'update-child.ts');
    const program = 'process.stderr.write("e".repeat(131072)); process.stdout.write(JSON.stringify({rows:"x".repeat(131072)}));';
    writeFileSync(entry, `import { defaultRunBinary } from ${JSON.stringify(join(import.meta.dir, '../../src/updates/release-upgrade.ts'))};
console.log('[update-child-ready]');
const result = await defaultRunBinary(process.execPath, ['-e', ${JSON.stringify(program)}], 30000);
console.log('[update-command-complete]');
console.log(JSON.stringify({status:result.status, rows:JSON.parse(result.stdout).rows.length, stderrBytes:result.stderr.length}));`);
    const child = Bun.spawn([process.execPath, entry], { env: isolatedBrokerFixtureEnvironment(root),
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (milliseconds: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => child.kill('SIGKILL'), milliseconds);
    };
    // The command has its own 30s hang bound. Start the shorter process-exit
    // watchdog only after it returns, so Windows process startup is not
    // mistaken for a completed command retaining its deadline timer.
    arm(60_000);
    let ready = false; let completed = false; let readyText = '';
    const capture = captureProcessOutput(child, { onAppend: (text) => {
      readyText = (readyText + text).slice(-4096);
      if (readyText.includes('[update-child-ready]')) ready = true;
      if (!completed && readyText.includes('[update-command-complete]')) { completed = true; arm(10_000); }
    } });
    try {
      const code = await child.exited;
      await capture.done;
      const output = capture.read();
      let result: { status?: string; rows?: number; stderrBytes?: number } = {};
      try { result = JSON.parse(output.trim().split(/\r?\n/).at(-1)!); } catch { /* retained below */ }
      check('the updater child drains a large diagnostic report and exits without waiting for a completed deadline',
        ready && completed && code === 0 && result.status === 'ok' && result.rows === 131072 && result.stderrBytes === 16384,
        JSON.stringify({ code, ready, completed, output }));
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited; await capture.done;
    }
  }
  await runDurablePermissionChecks(check);
  await runDesktopClientChecks(check);
  await runRuntimeUpgradeChecks(check);
  {
    const relocationRoot = mkdtempSync(join(tmpdir(), 'cosyncing-lifecycle-cache-'));
    cleanup.push(relocationRoot);
    const physicalParent = join(relocationRoot, 'physical');
    const linkedParent = join(relocationRoot, 'linked');
    const configuredCache = join(linkedParent, 'cache');
    mkdirSync(join(physicalParent, 'cache'), { recursive: true });
    symlinkSync(physicalParent, linkedParent);
    const m = machine(); cleanup.push(m.root);
    let providerCacheRoot = '';
    createLifecycleSystemdProvider({
      home: m.home,
      buildInfo: BUILD,
      executablePath: m.binary,
      context: {
        ...m.context,
        env: { ...m.context.env, COSYNCING_CACHE_DIR: configuredCache },
      },
      systemdProviderFactory: (options) => {
        providerCacheRoot = options.cacheRoot;
        return m.service;
      },
    });
    check('lifecycle service reconciliation canonicalizes a symlink-relocated cache root',
      providerCacheRoot === join(realpathSync(physicalParent), 'cache'),
      providerCacheRoot);
  }

  // Read-only status plus service lifecycle and redacted logs.
  {
    const m = machine({ service: true, binaryHash: true }); cleanup.push(m.root);
    await m.service.installDefinition();
    await m.service.start();
    const status = await collectLifecycleStatus(baseOptions(m));
    const serialized = JSON.stringify(status);
    check('status summarizes service/endpoints/agents/sessions/updates without credentials',
      status.ok && status.service.active === 'active' && status.agents.length === 5
        && status.agents.find((agent) => agent.id === 'codex')?.canCreateSession === false
        && status.agents.find((agent) => agent.id === 'codex')?.supportsCreateSession === true
        && status.agents.find((agent) => agent.id === 'codex')?.syncEnabled === true
        && status.agents.find((agent) => agent.id === 'opencode')?.canCreateSession === true
        && status.agents.find((agent) => agent.id === 'cline')?.supportsCreateSession === false
        && typeof status.sessions === 'object' && status.sessions?.total === 2
        && typeof status.updates === 'object' && status.updates?.pending === 1
        && !serialized.includes(readBrokerToken(join(m.home, 'secrets', 'broker-token'))));

    // A roster too large to read is NOT an unavailable broker. It reported as one until now: the read
    // failed, the count became null, and the presenter rendered "broker unavailable" about a broker that
    // was answering correctly — a lie that got likelier the more sessions the operator accumulated.
    {
      const sessionsAnswering = async (probe: SetupHttpProbe) => collectLifecycleStatus({
        ...baseOptions(m),
        context: {
          ...m.context,
          async fetchJson(url: string, headers?: Readonly<Record<string, string>>, timeoutMs?: number, maxBytes?: number) {
            if (new URL(url).pathname === '/api/sessions') return probe;
            return m.context.fetchJson(url, headers, timeoutMs, maxBytes);
          },
        },
      });
      const tooLarge = await sessionsAnswering({ status: 'invalid-response', statusCode: 200 });
      check('a roster too large to read reports unreadable rather than an unavailable broker',
        tooLarge.sessions === 'unreadable', String(tooLarge.sessions));
      check('the unreadable roster never renders as broker unavailable in either locale',
        !renderLifecycleStatus(tooLarge, 'en').includes('Sessions: broker unavailable')
          && !renderLifecycleStatus(tooLarge, 'zh-Hans').includes('会话：broker 不可用'),
        renderLifecycleStatus(tooLarge, 'en').split('\n').find((line) => line.startsWith('Sessions:')));
      // The distinction is only worth anything if the genuine case still reads unavailable.
      const silent = await sessionsAnswering({ status: 'unreachable' });
      check('a broker that does not answer at all still reports unavailable',
        silent.sessions === null
          && renderLifecycleStatus(silent, 'en').includes('Sessions: broker unavailable'),
        String(silent.sessions));
    }
    {
      const agentsAnswering = async (probe: SetupHttpProbe) => collectLifecycleStatus({
        ...baseOptions(m),
        context: {
          ...m.context,
          async fetchJson(url: string, headers?: Readonly<Record<string, string>>, timeoutMs?: number, maxBytes?: number) {
            if (new URL(url).pathname === '/api/agents') return probe;
            return m.context.fetchJson(url, headers, timeoutMs, maxBytes);
          },
        },
      });
      const unreadable = await agentsAnswering({ status: 'invalid-response', statusCode: 200 });
      check('an unreadable agent roster is never rendered as a truthful empty roster',
        unreadable.agentsRead === 'unreadable'
          && unreadable.agents.length === 0
          && unreadable.ok === false
          && renderLifecycleStatus(unreadable, 'en').includes('agent roster could not be read')
          && !renderLifecycleStatus(unreadable, 'en').includes('Agents (registered): none'),
        renderLifecycleStatus(unreadable, 'en').split('\n').find((line) => line.startsWith('Agents')));
      const unavailable = await agentsAnswering({ status: 'unreachable' });
      check('an unavailable agent roster is named unavailable and makes status require attention',
        unavailable.agentsRead === null
          && unavailable.ok === false
          && renderLifecycleStatus(unavailable, 'en').includes('Agents (registered): broker unavailable'),
        renderLifecycleStatus(unavailable, 'en').split('\n').find((line) => line.startsWith('Agents')));
    }

    // A busy broker is not an unavailable one either. A cold all-history roster sweep (44.6 s on a real
    // host) held `/api/sessions` past its 30 s read, and status printed "Sessions: broker unavailable" about
    // a broker that was running. The transport reports a held read exactly as it reports a refused
    // connection, so the premise comes first, against the shipped transport and real sockets: both come
    // back `unreachable`, and only the time they took tells them apart.
    {
      // Long enough that a refused loopback connect, which can take about a second on Windows, still lands
      // well inside it. The collector files a failed read as held when it ran within 100 ms of its deadline.
      const DEADLINE_MS = 2_000;
      const HELD_BOUNDARY_MS = DEADLINE_MS - 100;
      // Accepts the read and never answers it; `stop(true)` below drops the held connection.
      const holding = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => undefined) });
      const vacated = await reserveLoopbackFixturePort();
      await vacated.release();
      try {
        const real = createSetupDiagnosisContext();
        const timed = async (url: string) => {
          const started = Bun.nanoseconds();
          const probe = await real.fetchJson(url, {}, DEADLINE_MS);
          return { status: probe.status, elapsedMs: Math.round((Bun.nanoseconds() - started) / 1e6) };
        };
        const heldRead = await timed(`http://127.0.0.1:${holding.port}/api/sessions`);
        const refusedRead = await timed(`http://127.0.0.1:${vacated.port}/api/sessions`);
        check('the transport reports a held read and a refused connection alike; only the elapsed deadline differs',
          heldRead.status === 'unreachable' && heldRead.elapsedMs >= HELD_BOUNDARY_MS
            && refusedRead.status === 'unreachable' && refusedRead.elapsedMs < HELD_BOUNDARY_MS,
          `held=${JSON.stringify(heldRead)} refused=${JSON.stringify(refusedRead)}`);
      } finally {
        holding.stop(true);
      }
    }
    // Then the collector. A read that used its whole deadline reads busy on its own line, while an
    // immediate `unreachable` (the silent-broker checks above) still reads unavailable. The injected clock
    // stands in for the deadlines, so nothing here waits 30 s.
    {
      const exhausting = async (pathname: string) => {
        let clockMs = Date.parse('2026-11-23T00:00:00.000Z');
        return collectLifecycleStatus({
          ...baseOptions(m),
          now: () => new Date(clockMs),
          context: {
            ...m.context,
            async fetchJson(
              url: string,
              headers?: Readonly<Record<string, string>>,
              timeoutMs?: number,
              maxBytes?: number,
            ): Promise<SetupHttpProbe> {
              if (new URL(url).pathname !== pathname) return m.context.fetchJson(url, headers, timeoutMs, maxBytes);
              // Held until the reader gave up: its whole deadline passes, then the transport says unreachable.
              clockMs += timeoutMs ?? 3_000;
              return { status: 'unreachable' };
            },
          },
        });
      };
      const bin = PRODUCT_IDENTITY.primaryBinary;
      const line = (report: LifecycleStatusReport, language: 'en' | 'zh-Hans', prefix: string) =>
        renderLifecycleStatus(report, language).split('\n').find((candidate) => candidate.startsWith(prefix));
      const slowSessions = await exhausting('/api/sessions');
      check('a session roster held past its deadline reads as a busy broker, not an unavailable one',
        slowSessions.sessions === 'busy'
          && slowSessions.ok === true
          && line(slowSessions, 'en', 'Sessions:')
            === `Sessions: broker busy, still loading sessions; run ${bin} status again shortly`
          && line(slowSessions, 'zh-Hans', '会话：')
            === `会话：broker 繁忙，仍在加载会话；请稍后再次运行 ${bin} status`,
        `${line(slowSessions, 'en', 'Sessions:')} | ${line(slowSessions, 'zh-Hans', '会话：')}`);
      const slowAgents = await exhausting('/api/agents');
      check('an agent roster held past its deadline reads busy and says so in its detail code',
        slowAgents.agentsRead === 'busy'
          && slowAgents.agents.length === 0
          && slowAgents.detailCodes.includes('agent-roster-busy')
          && line(slowAgents, 'en', 'Agents')
            === `Agents (registered): broker busy, still checking agents; run ${bin} status again shortly`,
        `${line(slowAgents, 'en', 'Agents')} codes=${slowAgents.detailCodes.join(',')}`);
      const slowUpdates = await exhausting('/api/agent-runtime-updates');
      check('an update feed held past its deadline reads busy',
        slowUpdates.updates === 'busy'
          && line(slowUpdates, 'en', 'Updates:')
            === `Updates: broker busy, still checking updates; run ${bin} status again shortly`,
        line(slowUpdates, 'en', 'Updates:'));
    }

    // The raised ceiling is production wiring, not a default. Without it a real roster fails the moment it
    // passes the shared 256 KiB probe limit, which 2.4k sessions already do three times over.
    {
      const requested = new Map<string, { maxBytes?: number; timeoutMs?: number }>();
      await collectLifecycleStatus({
        ...baseOptions(m),
        context: {
          ...m.context,
          async fetchJson(url: string, headers?: Readonly<Record<string, string>>, timeoutMs?: number, maxBytes?: number) {
            requested.set(new URL(url).pathname, { maxBytes, timeoutMs });
            return m.context.fetchJson(url, headers, timeoutMs, maxBytes);
          },
        },
      });
      const roster = requested.get('/api/sessions');
      check('the roster read asks for a body ceiling far above the 256 KiB probe default',
        (roster?.maxBytes ?? 0) >= 8 * 1024 * 1024,
        `maxBytes=${roster?.maxBytes}`);
      check('the roster read leaves time above the measured 19s valid installed response',
        roster?.timeoutMs === 30_000,
        `timeoutMs=${roster?.timeoutMs}`);
      // Agent discovery is small in bytes but not constant in time: every bounded native backend
      // contributes to it, and a healthy installed 7 KiB response measured 3.37s. Keep the default
      // body ceiling while granting that one dynamic endpoint a finite 15s read.
      const agents = requested.get('/api/agents');
      check('the agent roster keeps the probe body ceiling but has its measured discovery budget',
        agents?.maxBytes === undefined && agents?.timeoutMs === 15_000,
        `observed=${JSON.stringify(agents)}`);
      // The allowance is endpoint-specific, not the status command's. The health and update
      // documents are fixed by protocol and stay on the shared probe defaults.
      // `/api/health` names the 3s probe deadline explicitly, which is the default value spelled out
      // rather than an expanded one, so the test asks whether an endpoint EXCEEDS the defaults.
      for (const path of ['/api/health', '/api/agent-runtime-updates']) {
        const asked = requested.get(path);
        check(`${path} keeps the probe defaults instead of inheriting the roster allowance`,
          asked !== undefined
            && asked.maxBytes === undefined
            && (asked.timeoutMs === undefined || asked.timeoutMs <= 3_000),
          `observed=${JSON.stringify(asked)} roster=${JSON.stringify(roster)}`);
      }
    }

    // The wiring above proves what the roster read ASKS for. This proves the shipped context honours it,
    // against a real socket rather than a fake, because everything above would still pass if
    // `fetchJson` accepted the argument and ignored it.
    {
      const rows = Array.from({ length: 12_000 }, (_, index) => ({ id: `session-${index}`, status: 'idle' }));
      const body = JSON.stringify({ sessions: rows });
      const server = Bun.serve({
        port: 0,
        fetch: () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      });
      try {
        const url = `http://127.0.0.1:${server.port}/api/sessions`;
        const real = createSetupDiagnosisContext();
        check('the roster fixture is genuinely larger than the shared probe ceiling',
          body.length > 256 * 1024, `bytes=${body.length}`);
        const atProbeDefault = await real.fetchJson(url, {}, 5_000);
        check('the probe default still refuses an oversized body, and calls it answered not unreachable',
          atProbeDefault.status === 'invalid-response', atProbeDefault.status);
        const atRosterCeiling = await real.fetchJson(url, {}, 5_000, 16 * 1024 * 1024);
        const parsed = atRosterCeiling.status === 'ok' && atRosterCeiling.json
          && typeof atRosterCeiling.json === 'object'
          ? (atRosterCeiling.json as { sessions?: unknown[] }).sessions
          : undefined;
        check('the shipped context reads the whole roster when the caller raises the ceiling',
          atRosterCeiling.status === 'ok' && parsed?.length === rows.length,
          `${atRosterCeiling.status} rows=${parsed?.length}`);
      } finally {
        server.stop(true);
      }
    }

    // `maxBytes` is a request, not a grant. These drive the shipped context against an endpoint that
    // never stops sending and never declares a length, so nothing but the streaming ceiling can end
    // the read.
    //
    // The endpoint never ends its response and never declares a length, and it produces bytes only
    // when pulled. That makes both halves of the contract observable without trusting a counter that
    // measures the wrong side: the stream's own `cancel` fires exactly when the reader gives up, and
    // `produced` counts only what the reader actually pulled, because an unread stream stops being
    // pulled. Status alone can never prove this — a read with no ceiling at all ends in
    // `invalid-response` too, just after swallowing every byte first. Elapsed time separates the two
    // remaining explanations: a ceiling returns in milliseconds, an unbounded read runs to the
    // timeout and comes back `unreachable`.
    {
      const MIB = 1024 * 1024;
      const HARD_LIMIT = 16 * MIB;
      const TIMEOUT_MS = 10_000;
      const payload = new Uint8Array(128 * 1024).fill(0x20);
      const streamProbe = async (maxBytes?: number): Promise<{
        status: string;
        produced: number;
        elapsedMs: number;
      }> => {
        let produced = 0;
        const server = Bun.serve({
          port: 0,
          fetch: () => new Response(
            new ReadableStream({
              async pull(controller) {
                controller.enqueue(payload);
                produced += payload.length;
                // Paced, so an unbounded read cannot exhaust this host's memory before the timeout
                // catches it, and so elapsed time tracks bytes read rather than scheduler luck.
                await Bun.sleep(1);
              },
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
        });
        try {
          const started = Bun.nanoseconds();
          const probe = await createSetupDiagnosisContext()
            .fetchJson(`http://127.0.0.1:${server.port}/api/sessions`, {}, TIMEOUT_MS, maxBytes);
          // Sampled here and never later: the server keeps producing into its own buffers after the
          // reader has gone, so anything read after this line measures the server, not the ceiling.
          return { status: probe.status, produced, elapsedMs: (Bun.nanoseconds() - started) / 1e6 };
        } finally {
          server.stop(true);
        }
      };

      // The fixture must declare no length, or every assertion below exercises the wrong branch: a
      // declared length ends the read before the streaming ceiling comes into play at all. Checked on
      // a server of its own, because a second reader on the shared one keeps being pulled after its
      // body is cancelled and silently inflates the byte counter the measurements depend on.
      {
        const framingServer = Bun.serve({
          port: 0,
          fetch: () => new Response(
            new ReadableStream({
              // Paced like the measured fixture: an unpaced pull never yields, and the request that
              // is only here to read a header would hang the suite producing bytes nobody reads.
              async pull(controller) { controller.enqueue(payload); await Bun.sleep(1); },
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
        });
        try {
          const response = await fetch(`http://127.0.0.1:${framingServer.port}/api/sessions`);
          const declared = response.headers.get('content-length');
          await response.body?.cancel().catch(() => undefined);
          check('the endless fixture declares no length, so only the streaming ceiling can end the read',
            declared === null, `content-length=${declared}`);
        } finally {
          framingServer.stop(true);
        }
      }

      // The ceiling actually granted is not directly observable, so it is measured by proxy: how far
      // an endless response got before the reader gave up. Everything below is relative to this one.
      const atMaximum = await streamProbe(HARD_LIMIT);
      check('an endless response is cut off at the repository maximum rather than running to the timeout',
        atMaximum.status === 'invalid-response'
          && atMaximum.elapsedMs < TIMEOUT_MS / 2
          && atMaximum.produced <= HARD_LIMIT + 4 * MIB,
        `status=${atMaximum.status} produced=${atMaximum.produced} ms=${Math.round(atMaximum.elapsedMs)}`);

      // Anything that is not a finite positive byte count collapses to the probe DEFAULT. Comparing
      // against the maximum rather than against a fixed byte count is what makes that specific:
      // collapsing to the maximum instead would return the same status and the same `cancelled`, and
      // only the distance travelled tells the two apart.
      for (const [label, requested] of [
        ['omitted', undefined],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['NaN', Number.NaN],
        ['zero', 0],
        ['negative', -1],
      ] as const) {
        const probe = await streamProbe(requested);
        check(`an endless undeclared response stops at the probe default when maxBytes is ${label}`,
          probe.status === 'invalid-response'
            && probe.elapsedMs < TIMEOUT_MS / 2
            && probe.produced < atMaximum.produced / 2,
          `status=${probe.status} produced=${probe.produced}`
            + ` vs maximum=${atMaximum.produced} ms=${Math.round(probe.elapsedMs)}`);
      }

      // A finite request beyond the repository maximum is capped at it, not honoured.
      const beyond = await streamProbe(1e12);
      check('a maxBytes request of a terabyte is capped at the repository maximum',
        beyond.status === 'invalid-response'
          && beyond.elapsedMs < TIMEOUT_MS / 2
          && beyond.produced <= atMaximum.produced + 4 * MIB,
        `status=${beyond.status} produced=${beyond.produced} vs maximum=${atMaximum.produced} ms=${Math.round(beyond.elapsedMs)}`);
    }
    const chineseStatus = renderLifecycleStatus(status, 'zh-Hans');
    const observeOnlyStatus = {
      ...status,
      agents: status.agents.filter((agent) => agent.id === 'cline'),
    };
    const observeOnlyEnglish = renderLifecycleStatus(observeOnlyStatus, 'en');
    const observeOnlyChinese = renderLifecycleStatus(observeOnlyStatus, 'zh-Hans');
    check('Observe-only status is not rendered as a creation failure or paired with doctor guidance',
      observeOnlyEnglish.includes('Cline [observe only]')
        && observeOnlyChinese.includes('Cline [仅观察]')
        && !observeOnlyEnglish.includes('creation setup guidance')
        && !observeOnlyChinese.includes('会话创建配置'),
      observeOnlyEnglish.trim());
    check('human lifecycle status localizes labels and enum values while keeping names and detail codes stable',
      chineseStatus.includes('cosyncing 1.0.0：就绪')
        && chineseStatus.includes('安装：已提交')
        && chineseStatus.includes('服务：systemd / 运行中 / 已启用')
        && chineseStatus.includes('Broker 监听：http://127.0.0.1:7734 / 仅限回环 / 就绪')
        && chineseStatus.includes('连接：由操作者在 cosyncing 外部管理')
        && chineseStatus.includes('已注册智能体：Codex [无法创建会话；同步已启用]')
        && chineseStatus.includes('OpenCode [可创建会话]')
        && chineseStatus.includes('Pi [无法创建会话]')
        && chineseStatus.includes('Cline [仅观察]')
        && chineseStatus.includes('会话：1 个活跃 / 共 2 个')
        && chineseStatus.includes('更新：1 个待处理')
        && !chineseStatus.includes('Installation:')
        && JSON.stringify(status) === serialized,
      chineseStatus.trim());
    // `cosy status` colours only its state words, so a plain render is the same text with no escapes, and a
    // coloured one reads green for a working broker and red for a stopped one, in either language.
    {
      const sgr = (code: string, text: string) => `\u001b[${code}m${text}\u001b[0m`;
      const englishPlain = renderLifecycleStatus(status, 'en');
      const englishColour = renderLifecycleStatus(status, 'en', { color: true });
      const stopped: LifecycleStatusReport = {
        ...status,
        ok: false,
        service: { ...status.service, active: 'inactive' },
        listener: { ...status.listener, ready: false },
        agentsRead: null,
        agents: [],
        sessions: null,
        updates: null,
        detailCodes: ['service-inactive', 'internal-endpoint-unreachable'],
      };
      const stoppedEnglish = renderLifecycleStatus(stopped, 'en', { color: true });
      const stoppedChinese = renderLifecycleStatus(stopped, 'zh-Hans', { color: true });
      check('status colour is opt-in: without it the render carries no escapes at all',
        !englishPlain.includes('\u001b[') && !chineseStatus.includes('\u001b[')
          && englishColour.replace(/\u001b\[\d+m/g, '') === englishPlain,
        JSON.stringify(englishColour));
      check('a working broker reads green: ready, active, enabled, the listener and creatable agents',
        englishColour.includes(`cosyncing 1.0.0: ${sgr('32', 'ready')}`)
          && englishColour.includes(`Service: systemd / ${sgr('32', 'active')} / ${sgr('32', 'enabled')}`)
          && englishColour.includes(`loopback only / ${sgr('32', 'ready')}`)
          && englishColour.includes(`OpenCode [${sgr('32', 'create ready')}]`)
          && englishColour.includes(`Codex [${sgr('33', 'create unavailable')}; sync enabled]`)
          && englishColour.includes(`Updates: ${sgr('33', '1 pending')}`),
        JSON.stringify(englishColour));
      check('a stopped broker reads red in both languages, and its roster lines are only warnings',
        stoppedEnglish.includes(`cosyncing 1.0.0: ${sgr('31', 'attention required')}`)
          && stoppedEnglish.includes(`Service: systemd / ${sgr('31', 'inactive')} / ${sgr('32', 'enabled')}`)
          && stoppedEnglish.includes(`loopback only / ${sgr('31', 'unreachable')}`)
          && stoppedEnglish.includes(`Sessions: ${sgr('33', 'broker unavailable')}`)
          && stoppedEnglish.includes(`Fix: ${sgr('31', 'service-inactive, internal-endpoint-unreachable')}`)
          && stoppedChinese.includes(`cosyncing 1.0.0：${sgr('31', '需要处理')}`)
          && stoppedChinese.includes(`服务：systemd / ${sgr('31', '未运行')} / ${sgr('32', '已启用')}`)
          && stoppedChinese.includes(`仅限回环 / ${sgr('31', '无法连接')}`),
        JSON.stringify(stoppedEnglish));
    }
    const expectedZhStatusValues = {
      ready: '就绪',
      foreground: '前台',
      systemd: 'systemd',
      launchd: 'launchd',
      'task-scheduler': '任务计划程序',
      unconfigured: '未配置',
      active: '运行中',
      inactive: '未运行',
      failed: '失败',
      transitioning: '切换中',
      enabled: '已启用',
      disabled: '已禁用',
      unknown: '未知',
      unreachable: '无法访问',
    } satisfies Readonly<Record<CliStatusValue, string>>;
    const statusMatrixKeys = Object.keys(expectedZhStatusValues) as CliStatusValue[];
    check('Chinese lifecycle status exhaustively maps service and listener status values',
      statusMatrixKeys.length === Object.keys(ZH_STATUS_VALUES).length
        && statusMatrixKeys.every((value) => ZH_STATUS_VALUES[value] === expectedZhStatusValues[value]
          && localizeCliStatusValue(value, 'zh-Hans') === expectedZhStatusValues[value]
          && localizeCliStatusValue(value, 'en') === value));
    const stopped = await runServiceCommand('stop', baseOptions(m));
    const started = await runServiceCommand('start', baseOptions(m));
    const restarted = await runServiceCommand('restart', baseOptions(m));
    check('start/stop/restart control only the configured owned service',
      stopped.exitCode === 0 && started.exitCode === 0 && restarted.exitCode === 0
        && m.service.calls.includes('restart'));

    // Regression: launchd's verbs return BEFORE the job settles, so the post-condition must be waited for.
    // This provider reports the pre-transition state for the first few samples, exactly as a real launchd
    // job does between `kill SIGTERM` and the process actually exiting. A single-shot check reads that
    // stale sample and wrongly reports "did not reach"; the wait loop must observe the real outcome.
    let settleSamples = 0;
    const lagging = Object.assign(Object.create(Object.getPrototypeOf(m.service)), m.service, {
      async inspect(): Promise<DurableServiceStatus> {
        const status = await FakeService.prototype.inspect.call(m.service);
        settleSamples += 1;
        // Samples 1-3 after the command still show the old state; only later ones show the truth.
        return settleSamples <= 3 ? { ...status, active: 'active' as const } : status;
      },
      async stop(): Promise<void> { await FakeService.prototype.stop.call(m.service); },
    });
    const laggingStop = await runServiceCommand('stop', {
      ...baseOptions(m),
      systemdProviderFactory: () => lagging,
    });
    check('a lifecycle command whose transition lands on a later sample is reported as succeeding',
      laggingStop.exitCode === 0 && laggingStop.detailCode === 'service-stop-complete'
        && settleSamples > 3,
      `${laggingStop.detailCode} after ${settleSamples} samples`);

    // Regression: the expected agent PATH is derived from the CALLING shell, so an agent reached
    // through a different-but-equivalent directory (a symlinked `grok`) reads as a drifted
    // environment while the service is healthy. A stop must still work — the unit is receipt-owned
    // either way — or the operator cannot stop their own broker without running repair, which would
    // rewrite production config to match whichever shell ran it. start/restart keep the strict gate,
    // because a drifted definition can exec the wrong thing.
    const withInspectedState = (patch: Partial<DurableServiceStatus>) =>
      Object.assign(Object.create(Object.getPrototypeOf(m.service)), m.service, {
        async inspect(): Promise<DurableServiceStatus> {
          return { ...await FakeService.prototype.inspect.call(m.service), ...patch };
        },
        async stop(): Promise<void> { await FakeService.prototype.stop.call(m.service); },
      });
    const driftedEnvironment = withInspectedState({ environment: 'drifted' });
    const driftedStop = await runServiceCommand('stop',
      { ...baseOptions(m), systemdProviderFactory: () => driftedEnvironment });
    const driftedStart = await runServiceCommand('start',
      { ...baseOptions(m), systemdProviderFactory: () => driftedEnvironment });
    check('a drifted service environment still permits stop, blocks start, and names the drift',
      driftedStop.exitCode === 0
        && driftedStart.exitCode === 1
        && driftedStart.detailCode === 'service-repair-required'
        && driftedStart.summary.includes('environment is drifted'),
      `stop=${driftedStop.detailCode} start=${driftedStart.detailCode}: ${driftedStart.summary}`);

    const missingDefinition = withInspectedState({ definition: 'missing' });
    const missingStop = await runServiceCommand('stop',
      { ...baseOptions(m), systemdProviderFactory: () => missingDefinition });
    check('a missing service definition still fails closed for stop and names itself',
      missingStop.exitCode === 1
        && missingStop.detailCode === 'service-repair-required'
        && missingStop.summary.includes('definition is missing'),
      `${missingStop.detailCode}: ${missingStop.summary}`);
    const logRunner: ServiceCommandRunner = {
      async run(): Promise<ServiceCommandResult> {
        return { status: 'ok', exitCode: 0, stdout: 'normal\nCOSYNCING_TOKEN=super-secret-token-value\n', stderr: '' };
      },
    };
    const logs = await readServiceLogs({ ...baseOptions(m), lines: 50, follow: false, runner: logRunner });
    check('logs use the bounded fail-closed redactor', logs.result.exitCode === 0 && !logs.output.includes('super-secret-token-value'));
    // The provider owns the whole argv now, so a non-follow read reaches the runner as journalctl's own
    // bounded form rather than a spliced fixed command. The launchd twin below proves the same seam works
    // for a `tail` shaped command, which no amount of argv splicing could have produced.
    const recorded: Array<{ executable: string; args: readonly string[] }> = [];
    const recordingRunner: ServiceCommandRunner = {
      async run(executable, args): Promise<ServiceCommandResult> {
        recorded.push({ executable, args: [...args] });
        return { status: 'ok', exitCode: 0, stdout: 'entry\n', stderr: '' };
      },
    };
    await readServiceLogs({ ...baseOptions(m), lines: 42, follow: false, runner: recordingRunner });
    check('non-follow logs are built by the provider with a bounded line count',
      recorded[0]?.args.join(' ') === `--user -u ${SYSTEMD_SERVICE_NAME} -n 42 --no-pager`,
      recorded[0]?.args.join(' '));
    recorded.length = 0;
    const launchdLogs = await readServiceLogs({
      ...baseOptions(m),
      lines: 99_999,
      follow: false,
      runner: recordingRunner,
      systemdProviderFactory: () => Object.assign(Object.create(Object.getPrototypeOf(m.service)), m.service, {
        logsCommand: (request: { follow: boolean; lines: number }) => [
          '/usr/bin/tail', ...(request.follow ? ['-f'] : []), '-n', String(request.lines),
          '/fixture/.cosyncing/logs/broker.out.log', '/fixture/.cosyncing/logs/broker.err.log',
        ],
      }),
    });
    check('a tail-shaped provider command survives intact and stays line-bounded and redacted',
      launchdLogs.result.exitCode === 0
        && recorded[0]?.executable === '/usr/bin/tail'
        && recorded[0]?.args.join(' ')
          === '-n 10000 /fixture/.cosyncing/logs/broker.out.log /fixture/.cosyncing/logs/broker.err.log',
      `${recorded[0]?.executable} ${recorded[0]?.args.join(' ')}`);
  }

  // The installer's pairing handoff asks one question: is THIS broker answering on its own loopback port.
  // It used to ask it of the whole status report, which also reads the session roster -- and a roster read
  // whose 4s TTL has lapsed (nearly always on a broker in use) opens a whole-roster sweep. The probe was
  // therefore making the broker busier at the moment it asked whether the broker was busy, and it sampled
  // the endpoint exactly once. Measured on an installed broker with ~4,900 sessions: the trivial
  // /api/health route took 6-8s about once a minute while discovery ran, and the first sweep after a
  // service start took 22.6s. Inside either window, one sample reported a healthy broker as not ready and
  // the install skipped the handoff -- which is a client on "Connect this device" after a success.
  {
    const m = machine({ service: true }); cleanup.push(m.root);
    const reading = (paths: string[], probe?: (url: string) => SetupHttpProbe | Promise<SetupHttpProbe>) => ({
      ...m.context,
      async fetchJson(url: string, headers?: Readonly<Record<string, string>>, timeoutMs?: number,
        maxBytes?: number): Promise<SetupHttpProbe> {
        paths.push(new URL(url).pathname);
        if (probe) return probe(url);
        return m.context.fetchJson(url, headers, timeoutMs, maxBytes);
      },
    });
    const bound = { delayMs: 1, timeoutMs: 5_000 };

    const readinessPaths: string[] = [];
    const ready = await collectBrokerReadiness({ ...baseOptions(m), context: reading(readinessPaths), ...bound });
    check('readiness answers the loopback question and reads no roster to answer it',
      ready.ok && ready.listener.ready === true
        && ready.listener.url === m.config.broker.internalUrl
        && ready.detailCodes.length === 0
        && readinessPaths.length === 1 && readinessPaths[0] === '/api/health',
      readinessPaths.join(','));
    // The contrast is the defect: the report this replaced reads the roster, so the installer's readiness
    // probe was contributing the very load that made readiness hard to observe.
    const statusPaths: string[] = [];
    await collectLifecycleStatus({ ...baseOptions(m), context: reading(statusPaths) });
    check('the status report that readiness replaced really did read the roster',
      statusPaths.includes('/api/sessions'), statusPaths.join(','));

    // Two missed samples and then an answer is the measured shape of a broker mid-sweep. It used to be a
    // skipped handoff; now it is a ready broker.
    let samples = 0;
    const stalled = await collectBrokerReadiness({
      ...baseOptions(m),
      context: reading([], () => {
        samples += 1;
        return samples <= 2 ? { status: 'unreachable' } : {
          status: 'ok', statusCode: 200,
          json: { ok: true, product: 'cosyncing', machine: m.config.broker.machineLabel },
        };
      }),
      ...bound,
    });
    check('a broker that stalls and then answers is ready rather than a skipped handoff',
      stalled.ok && samples >= 3, `samples=${samples}`);

    // The same readiness rule as the update's: 30 s for the port to open, and up to the 120 s cap for a broker
    // that is listening but still loading. This is what `cosy update` asks after it starts a stopped service,
    // and what the installer's handoff asks. The clock moves only when the wait pauses.
    for (const listening of [true, false]) {
      let now = 0;
      const answersAt = 45_000;
      const late = await collectBrokerReadiness({
        ...baseOptions(m),
        context: {
          ...reading([], () => (now >= answersAt ? {
            status: 'ok', statusCode: 200,
            json: { ok: true, product: 'cosyncing', machine: m.config.broker.machineLabel },
          } : { status: 'unreachable' })),
          probeTcp: async () => (listening ? 'open' as const : 'closed' as const),
        },
        delayMs: 250, clock: () => now, sleep: async (milliseconds) => { now += milliseconds; },
      });
      check(listening
        ? 'readiness waits past 30 s for a broker that is listening and answers late'
        : 'readiness gives up at 30 s on a broker that never opens its port, not at the cap',
      listening
        ? late.ok && now === answersAt
        : !late.ok && late.detailCodes.join(',') === 'internal-endpoint-unreachable' && now === 30_000,
      `now=${now} detail=${late.detailCodes.join(',')}`);
    }

    // Waiting is for a broker that has not answered, not for one that has answered as something else.
    // That answer cannot change by being asked again, and the operator would only watch a wait.
    let foreignSamples = 0;
    const foreignStartedAt = Date.now();
    const foreign = await collectBrokerReadiness({
      ...baseOptions(m),
      context: reading([], () => {
        foreignSamples += 1;
        return { status: 'ok', statusCode: 200, json: { ok: true, product: 'other', machine: 'elsewhere' } };
      }),
      ...bound,
    });
    check('a foreign service is a verdict on the first sample, not something to wait out',
      !foreign.ok && foreign.detailCodes.includes('internal-endpoint-identity-mismatch')
        && foreignSamples === 1 && Date.now() - foreignStartedAt < bound.timeoutMs / 2,
      `samples=${foreignSamples} detail=${foreign.detailCodes.join(',')} ms=${Date.now() - foreignStartedAt}`);

    // This broker, refusing this machine's credential. `/api/health` answers an unauthenticated request
    // with `{ok, product, version}` and withholds the machine label, so the payload names our product and
    // proves nothing about who we are. Calling that a foreign service is the mistake with a customer in it:
    // it tells the operator to go and stop their own broker. It is also the one identity answer that can
    // clear by itself -- a service restarted moments after its token was written -- so it is waited out
    // inside the deadline rather than answered on the first sample.
    let unauthenticatedSamples = 0;
    const unauthenticated = await collectBrokerReadiness({
      ...baseOptions(m),
      context: reading([], () => {
        unauthenticatedSamples += 1;
        return { status: 'ok', statusCode: 200,
          json: { ok: true, product: 'cosyncing', version: '1.2.3' } };
      }),
      delayMs: 1, timeoutMs: 40,
    });
    check('a broker that will not take the local credential names the credential, not a foreign service',
      !unauthenticated.ok && !unauthenticated.listener.ready
        && unauthenticated.detailCodes.includes('internal-endpoint-unauthenticated')
        && !unauthenticated.detailCodes.includes('internal-endpoint-identity-mismatch')
        && unauthenticatedSamples >= 2,
      `samples=${unauthenticatedSamples} detail=${unauthenticated.detailCodes.join(',')}`);

    // Without a valid local credential the machine label is unavailable, so identity cannot be confirmed.
    // A malformed token is portable across POSIX and Windows; chmod does not make a Windows file unreadable.
    // Asking anyway returns a public payload with no label and sends the operator hunting for a process
    // that does not exist.
    const tokenPath = join(m.home, 'secrets', 'broker-token');
    const originalToken = readFileSync(tokenPath);
    writeFileSync(tokenPath, 'invalid-token\n');
    const unprovenPaths: string[] = [];
    const unproven = await collectBrokerReadiness({
      ...baseOptions(m), context: reading(unprovenPaths), ...bound,
    });
    check('an invalid local credential names itself and probes nothing rather than claiming a foreigner',
      !unproven.ok && unprovenPaths.length === 0
        && unproven.detailCodes.includes('broker-token-malformed')
        && !unproven.detailCodes.includes('internal-endpoint-identity-mismatch'),
      `paths=${unprovenPaths.join(',')} detail=${unproven.detailCodes.join(',')}`);
    writeFileSync(tokenPath, originalToken);
  }

  // Legacy repair: exact marker confirmation, unrelated-setting preservation, scoped credential URL, token rotation.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, PI_BRIDGE_V010_FIXTURE);
    atomicWriteOwnerOnly(m.claudeSettings, `${JSON.stringify({
      preserve: { theme: 'dark' },
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'COSYNCING_TOKEN=legacy-secret bun cosyncing-hook.ts request' }] },
          { matcher: 'Read', hooks: [{ type: 'command', command: 'keep-this-command' }] },
        ],
      },
    }, null, 2)}\n`, { mode: 0o600 });
    ensureInstallationCredentials({ home: m.home, internalUrl: 'http://127.0.0.1:8844' });
    const beforeToken = readBrokerToken(join(m.home, 'secrets', 'broker-token'));
    const plan = await inspectRepair(baseOptions(m));
    const refused = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: true });
    const settings = JSON.parse(readFileSync(m.claudeSettings, 'utf8'));
    check('legacy repair requires its separate marker confirmation',
      plan.actions.filter((action) => action.legacy).length === 2
        && refused.detailCode === 'legacy-integration-confirmation-required');
    check('legacy Pi/Claude repair preserves unrelated settings and rotates a possibly embedded shared token',
      repaired.exitCode === 0
        && hash(readFileSync(piPath)) === PI_BRIDGE_EMBEDDED_SHA256
        && settings.preserve.theme === 'dark'
        && JSON.stringify(settings).includes('keep-this-command')
        && !JSON.stringify(settings).includes('cosyncing-hook')
        && readPiIntegration(join(m.home, 'secrets', 'pi-integration.json')).internalUrl === m.config.broker.internalUrl
        && readOmpIntegration(join(m.home, 'secrets', 'omp-integration.json')).internalUrl === m.config.broker.internalUrl
        && readBrokerToken(join(m.home, 'secrets', 'broker-token')) !== beforeToken);
  }

  // Unknown Pi content is never overwritten.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, '// unrelated user extension\n');
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: true });
    check('repair preserves a modified/unowned Pi bridge with an explicit cleanup result',
      repaired.exitCode === 4 && readFileSync(piPath, 'utf8') === '// unrelated user extension\n');
  }

  // A prior packaged bridge is ordinary owned-stale state when its committed receipt proves the exact
  // safe bytes at the canonical target. Repair refreshes both the file and receipt without legacy consent.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPackaged = `${PI_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged bridge comment\n`;
    atomicWriteOwnerOnly(piPath, priorPackaged, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'pi-bridge',
      kind: 'agent-integration',
      target: piPath,
      ownership: { proof: 'package-hash', installedSha256: hash(priorPackaged) },
    });
    writeInstallState(install.state, m.home);
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({
      ...baseOptions(m),
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    const after = inspectInstallState(m.home);
    check('repair refreshes a receipt-proven stale Pi bridge and updates its receipt',
      plan.actions.some((action) => action.id === 'pi-bridge.refresh' && !action.legacy)
        && repaired.exitCode === 0
        && readFileSync(piPath, 'utf8') === PI_BRIDGE_EMBEDDED_SOURCE
        && after.committed
        && after.state.resources.some((item) => item.id === 'pi-bridge'
          && item.ownership.installedSha256 === PI_BRIDGE_EMBEDDED_SHA256),
      `${repaired.exitCode}:${repaired.detailCode}`);
  }

  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const ompPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPackaged = `${OMP_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged omp bridge comment\n`;
    atomicWriteOwnerOnly(ompPath, priorPackaged, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: ompPath,
      ownership: { proof: 'package-hash', installedSha256: hash(priorPackaged) },
    });
    writeInstallState(install.state, m.home);
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({
      ...baseOptions(m),
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    const after = inspectInstallState(m.home);
    check('repair refreshes a receipt-proven stale omp bridge and updates its receipt',
      plan.actions.some((action) => action.id === 'omp-bridge.refresh' && !action.legacy)
        && repaired.exitCode === 0
        && readFileSync(ompPath, 'utf8') === OMP_BRIDGE_EMBEDDED_SOURCE
        && after.committed
        && after.state.resources.some((item) => item.id === 'omp-bridge'
          && item.ownership.installedSha256 === OMP_BRIDGE_EMBEDDED_SHA256),
      `${repaired.exitCode}:${repaired.detailCode}`);
  }

  // `cosy update` has the NEW binary run `bridge refresh`, which is repair's refresh step and nothing else:
  // a receipt-proven stale bridge is rewritten with its receipt, and a bridge without one is left alone.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const ompPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPackaged = `${PI_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged bridge comment\n`;
    const unreceiptedOmp = `${OMP_BRIDGE_EMBEDDED_SOURCE}\n// an older omp bridge nothing receipted\n`;
    atomicWriteOwnerOnly(piPath, priorPackaged, { mode: 0o600 });
    atomicWriteOwnerOnly(ompPath, unreceiptedOmp, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'pi-bridge',
      kind: 'agent-integration',
      target: piPath,
      ownership: { proof: 'package-hash', installedSha256: hash(priorPackaged) },
    });
    writeInstallState(install.state, m.home);
    const busy = await refreshPackagedBridges({
      ...baseOptions(m),
      acquireLock: () => { throw new Error('fixture: another mutation holds the lock'); },
    });
    check('a bridge refresh that cannot take the installation lock changes nothing and says so',
      busy.status === 'refused' && busy.detailCode === 'bridge-refresh-lock-unavailable'
        && readFileSync(piPath, 'utf8') === priorPackaged,
      `${busy.status}/${busy.detailCode}`);
    const refreshed = await refreshPackagedBridges(baseOptions(m));
    const after = inspectInstallState(m.home);
    check('the update-time bridge refresh rewrites only the receipt-proven stale bridge, with its receipt',
      refreshed.status === 'refreshed' && refreshed.detailCode === 'bridge-refreshed'
        && JSON.stringify(refreshed.refreshed) === JSON.stringify(['pi-bridge'])
        && readFileSync(piPath, 'utf8') === PI_BRIDGE_EMBEDDED_SOURCE
        && readFileSync(ompPath, 'utf8') === unreceiptedOmp
        && after.committed
        && after.state.resources.some((item) => item.id === 'pi-bridge' && item.target === piPath
          && item.ownership.installedSha256 === PI_BRIDGE_EMBEDDED_SHA256)
        && !after.state.resources.some((item) => item.id === 'omp-bridge')
        && !existsSync(installationLockPath(m.home)),
      `${refreshed.status}/${refreshed.detailCode}/${JSON.stringify(refreshed.refreshed)}`);
    const again = await refreshPackagedBridges(baseOptions(m));
    check('a second bridge refresh finds nothing behind and writes nothing',
      again.status === 'current' && again.refreshed.length === 0
        && readFileSync(ompPath, 'utf8') === unreceiptedOmp,
      `${again.status}/${again.detailCode}`);
  }

  // The engine's auto-install reports the bridge file it created, and the broker records the receipt setup
  // would have written: under the lock, for this build's exact bytes at that target, and only once.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, PI_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const record = (acquireLock?: Parameters<typeof recordAutoInstalledBridge>[0]['acquireLock']) =>
      recordAutoInstalledBridge({
        spec: PI_BRIDGE_OWNERSHIP_SPEC,
        home: m.home,
        path: piPath,
        sha256: PI_BRIDGE_EMBEDDED_SHA256,
        inspect: () => inspectPiBridgeAsset(m.piAgentDir),
        ...(acquireLock ? { acquireLock } : {}),
      });
    const receipts = () => {
      const current = inspectInstallState(m.home);
      return current.committed ? current.state.resources.filter((item) => item.id === 'pi-bridge') : [];
    };
    const busy = record(() => { throw new Error('fixture: setup holds the lock'); });
    const afterBusy = receipts().length;
    const recorded = record();
    const afterRecord = receipts();
    const repeated = record();
    check('an auto-installed bridge gets exactly one package-hash receipt, and a busy lock defers it to setup',
      busy === 'lock-unavailable' && afterBusy === 0
        && recorded === 'recorded' && repeated === 'receipted'
        && afterRecord.length === 1 && receipts().length === 1
        && afterRecord[0]!.target === piPath
        && afterRecord[0]!.kind === 'agent-integration'
        && afterRecord[0]!.ownership.proof === 'package-hash'
        && afterRecord[0]!.ownership.installedSha256 === PI_BRIDGE_EMBEDDED_SHA256
        && !existsSync(installationLockPath(m.home)),
      `${busy}/${afterBusy}/${recorded}/${repeated}/${JSON.stringify(afterRecord)}`);
    const other = machine({ binaryHash: true }); cleanup.push(other.root);
    const otherPath = join(other.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(otherPath, '// a user extension that appeared at the bridge path\n', { mode: 0o600 });
    const foreign = recordAutoInstalledBridge({
      spec: PI_BRIDGE_OWNERSHIP_SPEC,
      home: other.home,
      path: otherPath,
      sha256: PI_BRIDGE_EMBEDDED_SHA256,
      inspect: () => inspectPiBridgeAsset(other.piAgentDir),
    });
    const otherInstall = inspectInstallState(other.home);
    check('a file whose bytes are not this build\'s bridge is never receipted, even at the bridge path',
      foreign === 'not-current'
        && otherInstall.committed && !otherInstall.state.resources.some((item) => item.id === 'pi-bridge'),
      foreign);
  }

  {
    // Lifecycle verbs inherit receipt-owned agent overrides so that a bare shell
    // does not read a healthy service as drifted. That inheritance used to trust
    // `broker.env` unconditionally -- a plain readFileSync, no receipt lookup, no
    // mode check, no content hash -- while doctor and setup required all three.
    // An edited or loosened file therefore split the two populations apart, and
    // the divergence was invisible because both sides still reported success.
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const inheritedAgentDir = join(m.userHome, 'service-owned-omp-agent');
    const bridge = join(inheritedAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPackaged = `${OMP_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged omp bridge comment\n`;
    atomicWriteOwnerOnly(bridge, priorPackaged, { mode: 0o600 });
    const environmentPath = join(m.home, 'service', 'broker.env');
    const environment = `COSYNCING_OMP_AGENT_DIR="${inheritedAgentDir.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"\n`;
    atomicWriteOwnerOnly(environmentPath, environment, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'service-environment',
      kind: 'environment-file',
      target: environmentPath,
      ownership: { proof: 'package-hash', installedSha256: hash(environment) },
    }, {
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: bridge,
      ownership: { proof: 'package-hash', installedSha256: hash(priorPackaged) },
    });
    writeInstallState(install.state, m.home);
    // Nothing in this shell names the agent directory, so seeing the bridge at
    // all is proof the override was inherited from the receipted environment.
    const honoured = await inspectRepair(baseOptions(m));
    // One appended line. Same path, same receipt, same owner-only mode -- only
    // the content hash no longer matches what the receipt attests.
    atomicWriteOwnerOnly(environmentPath, `${environment}COSYNCING_KILO_BIN="/tmp/injected-kilo"\n`, { mode: 0o600 });
    const refused = await inspectRepair(baseOptions(m));
    check('an edited service environment stops authorizing lifecycle agent overrides',
      honoured.actions.some((action) => action.id === 'omp-bridge.refresh')
        && !refused.actions.some((action) => action.id === 'omp-bridge.refresh')
        // The consequence, asserted rather than hidden. Declining to inherit
        // leaves the receipt naming a directory the environment can no longer
        // justify, which is an eligible bridge migration. That used to abort the
        // whole repair; because setup cannot move the bridge without a supported
        // omp -- and this fixture has none -- it is now a warning, and the rest
        // of the repair still runs. No blocker either way is the point: refusing
        // an unverifiable environment must not cost the operator every other
        // repair they came for.
        && refused.blockers.length === 0
        && refused.warnings.some((item) => item.detailCode === 'omp-bridge-move-awaits-omp'),
      JSON.stringify({
        honoured: honoured.actions.map((action) => action.id),
        refused: refused.actions.map((action) => action.id),
        refusedBlockers: refused.blockers.map((item) => item.detailCode),
        refusedWarnings: refused.warnings.map((item) => item.detailCode),
      }));
  }

  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const previousPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(previousPath, OMP_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const nextAgentDir = join(m.userHome, 'isolated-omp-agent');
    const options = { ...baseOptions(m), ompAgentDir: nextAgentDir };
    const supportedOmp = async () => ompDiagnosis('supported');
    const plan = await inspectRepair({ ...options, ompSetupDiagnosis: supportedOmp });
    const repaired = await runRepair({
      ...options,
      ompSetupDiagnosis: supportedOmp,
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    const after = inspectInstallState(m.home);
    check('repair refuses an omp bridge path move that requires setup\'s durable transaction',
      plan.blockers.some((item) => item.detailCode === 'omp-bridge-move-requires-setup'
        && item.summary.includes('cosyncing setup'))
        && !plan.actions.some((action) => action.id === 'omp-bridge.move')
        && repaired.status === 'blocked'
        && readFileSync(previousPath, 'utf8') === OMP_BRIDGE_EMBEDDED_SOURCE
        && !existsSync(join(nextAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts'))
        && after.committed
        && after.state.resources.some((item) => item.id === 'omp-bridge'
          && item.target === previousPath
          && item.ownership.installedSha256 === OMP_BRIDGE_EMBEDDED_SHA256),
      `${repaired.status}:${repaired.detailCode}`);

    // The other half of the same condition. Setup only plans the move when omp
    // is `supported`; when it is not, setup plans nothing, the migration stays
    // eligible forever, and a blocker here would abort every unrelated repair
    // permanently -- the blocker's own remediation could never clear it. The
    // bridge is still not touched; the difference is that the rest of the
    // repair now runs, and the operator is told what is actually waiting.
    const unsupportedPlan = await inspectRepair({
      ...options,
      ompSetupDiagnosis: async () => ompDiagnosis('missing'),
    });
    check('an omp bridge move with no supported omp warns instead of blocking every repair',
      !unsupportedPlan.blockers.some((item) => item.detailCode === 'omp-bridge-move-requires-setup')
        && unsupportedPlan.warnings.some((item) => item.detailCode === 'omp-bridge-move-awaits-omp')
        && !unsupportedPlan.actions.some((action) => action.id.startsWith('omp-bridge.'))
        && readFileSync(previousPath, 'utf8') === OMP_BRIDGE_EMBEDDED_SOURCE,
      JSON.stringify({
        blockers: unsupportedPlan.blockers.map((item) => item.detailCode),
        warnings: unsupportedPlan.warnings.map((item) => item.detailCode),
      }));
  }
  {
    const m = machine({ binaryHash: true, service: true }); cleanup.push(m.root);
    const previousPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(previousPath, `${OMP_BRIDGE_EMBEDDED_SOURCE}\n// operator edit\n`, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const nextAgentDir = join(m.userHome, 'isolated-omp-agent');
    const options = { ...baseOptions(m), ompAgentDir: nextAgentDir };
    const plan = await inspectRepair(options);
    const repaired = await runRepair({
      ...options,
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    check('repair blocks the whole omp directory move when the old receipt-owned bytes drifted',
      plan.blockers.some((item) => item.detailCode === 'omp-bridge-move-receipt-invalid')
        && !plan.actions.some((action) => action.id === 'omp-bridge.move')
        && repaired.status === 'blocked'
        && m.service.calls.length === 0
        && readFileSync(previousPath, 'utf8').endsWith('// operator edit\n')
        && !existsSync(join(nextAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts')),
      `${repaired.status}:${repaired.detailCode}`);
  }
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const previousPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(previousPath, OMP_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const nextAgentDir = join(m.userHome, 'isolated-omp-agent');
    const options = { ...baseOptions(m), ompAgentDir: nextAgentDir };
    const plan = await inspectUninstall({ ...options, purgeData: false });
    const uninstalled = await runUninstall({
      ...options,
      confirmed: true,
      allowLegacyIntegrations: false,
      purgeData: false,
      purgeConfirmed: false,
    });
    check('uninstall removes the receipt-proved omp bridge path even when the current environment points elsewhere',
      plan.actions.some((action) => action.id === 'omp-bridge.remove' && action.target === previousPath)
        && uninstalled.exitCode === 0
        && !existsSync(previousPath)
        && !inspectInstallState(m.home).committed,
      `${uninstalled.exitCode}:${uninstalled.detailCode}`);
  }
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const arbitraryFile = join(m.userHome, 'keep-this-user-file.ts');
    atomicWriteOwnerOnly(arbitraryFile, OMP_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: arbitraryFile,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m),
      confirmed: true,
      allowLegacyIntegrations: false,
      purgeData: false,
      purgeConfirmed: false,
    });
    check('a forged omp receipt cannot authorize deletion outside the canonical bridge leaf',
      !plan.actions.some((action) => action.id === 'omp-bridge.remove')
        && plan.warnings.some((warning) => warning.detailCode === 'omp-bridge-receipt-invalid-preserved')
        && uninstalled.exitCode === 4
        && readFileSync(arbitraryFile, 'utf8') === OMP_BRIDGE_EMBEDDED_SOURCE,
      `${uninstalled.exitCode}:${uninstalled.detailCode}`);
  }
  {
    const m = machine({ binaryHash: true, service: true }); cleanup.push(m.root);
    await m.service.installDefinition();
    atomicWriteOwnerOnly(m.service.environmentPath, 'operator-modified-service-env\n', { mode: 0o600 });
    m.service.calls.length = 0;
    const previousPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(previousPath, OMP_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const nextAgentDir = join(m.userHome, 'isolated-omp-agent');
    const options = { ...baseOptions(m), ompAgentDir: nextAgentDir };
    const plan = await inspectUninstall({ ...options, purgeData: false });
    const uninstalled = await runUninstall({
      ...options,
      confirmed: true,
      allowLegacyIntegrations: false,
      purgeData: false,
      purgeConfirmed: false,
    });
    check('uninstall preserves the omp bridge when a durable service cannot be removed safely',
      !plan.actions.some((action) => action.id === 'service.remove' || action.id === 'omp-bridge.remove')
        && plan.warnings.some((warning) => warning.detailCode === 'service-modified-preserved')
        && plan.warnings.some((warning) => warning.detailCode === 'omp-bridge-service-preserved')
        && uninstalled.exitCode === 4
        && existsSync(previousPath)
        && m.service.calls.length === 0,
      `${uninstalled.exitCode}:${uninstalled.detailCode}`);
  }
  {
    const m = machine({ binaryHash: true, service: true }); cleanup.push(m.root);
    await m.service.installDefinition();
    await m.service.start();
    m.service.failUninstall = true;
    m.service.calls.length = 0;
    const previousPath = join(m.userHome, '.omp', 'agent', 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(previousPath, OMP_BRIDGE_EMBEDDED_SOURCE, { mode: 0o600 });
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({
      id: 'omp-bridge',
      kind: 'agent-integration',
      target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: OMP_BRIDGE_EMBEDDED_SHA256 },
    });
    writeInstallState(install.state, m.home);
    const options = { ...baseOptions(m), ompAgentDir: join(m.userHome, 'isolated-omp-agent') };
    const plan = await inspectUninstall({ ...options, purgeData: false });
    const uninstalled = await runUninstall({
      ...options,
      confirmed: true,
      allowLegacyIntegrations: false,
      purgeData: false,
      purgeConfirmed: false,
    });
    // Not `m.service.active`: removal now STOPS the service before uninstalling it,
    // so an uninstall that fails afterwards leaves it inactive. What the failure
    // must not do is REMOVE anything -- the definition and the receipt-owned
    // bridge both have to survive -- and that is what is asserted instead.
    check('a runtime service shutdown failure cannot authorize receipt-owned omp bridge removal',
      plan.actions.some((action) => action.id === 'service.remove')
        && plan.actions.some((action) => action.id === 'omp-bridge.remove')
        && uninstalled.exitCode === 4
        && existsSync(previousPath)
        && existsSync(m.service.definitionPath)
        && m.service.calls.includes('uninstall'),
      `${uninstalled.exitCode}:${uninstalled.detailCode}`);
  }

  // Dual native skill targets follow receipt/hash ownership for repair and uninstall.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const targets = installAgentSkills(m);
    const agents = targets.find((target) => target.id === 'agents')!;
    unlinkSync(agents.path);
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    check('repair restores a missing receipt-owned cosyncing skill target',
      plan.actions.some((action) => action.id === 'agent-skill.restore.agents')
        && repaired.exitCode === 0
        && readFileSync(agents.path, 'utf8') === AGENT_SKILL_SOURCE);

    const claude = targets.find((target) => target.id === 'claude')!;
    atomicWriteOwnerOnly(claude.path, '# user-modified skill\n', { mode: 0o600 });
    const drifted = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    check('repair preserves a user-modified cosyncing skill with an explicit warning',
      drifted.exitCode === 4
        && drifted.remaining?.includes('agent-skill-claude-unowned-drift') === true
        && readFileSync(claude.path, 'utf8') === '# user-modified skill\n');
  }
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const targets = installAgentSkills(m);
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall removes exactly the two receipt-owned packaged skill copies',
      uninstalled.exitCode === 0 && targets.every((target) => !existsSync(target.path)));
  }

  // A broker update leaves owned-stale skill copies (a receipt proves the older on-disk content); repair
  // refreshes them in place to the current build rather than warning them as invalid.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const targets = installAgentSkills(m);
    const oldContent = '---\nname: cosyncing\n---\n\n# older packaged version\n';
    const oldSha = hash(oldContent);
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    for (const target of targets) {
      atomicWriteOwnerOnly(target.path, oldContent, { mode: 0o600 });
      install.state.resources.find((item) => item.id === target.resourceId)!.ownership.installedSha256 = oldSha;
    }
    writeInstallState(install.state, m.home);
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const after = inspectInstallState(m.home);
    check('repair refreshes receipt-proved stale cosyncing skill copies to the current build',
      targets.every((target) => plan.actions.some((action) =>
          action.id === `agent-skill.restore.${target.id}` && /refresh/i.test(action.summary)))
        && repaired.exitCode === 0
        && targets.every((target) => readFileSync(target.path, 'utf8') === AGENT_SKILL_SOURCE)
        && after.committed
        && targets.every((target) => after.state.resources.some((item) =>
          item.id === target.resourceId && item.ownership.installedSha256 === AGENT_SKILL_SHA256)));
  }

  // A legacy binary receipt gains a measured hash without claiming package provenance it never had.
  {
    const m = machine(); cleanup.push(m.root);
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const install = inspectInstallState(m.home);
    const binary = install.committed
      ? install.state.resources.find((item) => item.id === 'broker-binary')
      : undefined;
    check('repair records a missing binary hash while preserving receipt provenance',
      plan.actions.some((action) => action.id === 'receipt.binary-hash')
        && repaired.exitCode === 0 && binary?.ownership.proof === 'receipt'
        && binary.ownership.installedSha256 === hash('old-binary-v1'));
  }

  // A confirmed repair plan is invalidated, not silently expanded, when ownership state changes.
  {
    const m = machine(); cleanup.push(m.root);
    const plan = await inspectRepair(baseOptions(m));
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, '// appeared after confirmation\n');
    const repaired = await runRepair({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false, expectedPlan: plan,
    });
    const install = inspectInstallState(m.home);
    const binary = install.committed
      ? install.state.resources.find((item) => item.id === 'broker-binary')
      : undefined;
    check('repair refuses a state change after plan confirmation without applying the old plan',
      repaired.detailCode === 'repair-plan-changed' && binary?.ownership.installedSha256 === undefined);
  }

  // Repair owns the supported additive migration, takes a two-root backup, and preserves unknown fields.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    writeFileSync(join(m.home, 'setup-state.json'), `${JSON.stringify({
      serviceChoice: 'foreground',
      tailscaleServeRequested: false,
      preservedFutureField: { keep: 7 },
    })}\n`, { mode: 0o600 });
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const setup = JSON.parse(readFileSync(join(m.home, 'setup-state.json'), 'utf8'));
    const install = inspectInstallState(m.home);
    check('repair backs up and applies the supported schema migration while preserving additive state',
      plan.actions.some((action) => action.id === 'schema.migrate') && repaired.exitCode === 0
        && setup.schemaVersion === 1 && setup.preservedFutureField.keep === 7
        && install.committed && install.state.migrations.some((item) => item.id === 'setup-state-v0-to-v1')
        && existsSync(install.committed ? install.state.migrations[0]!.backupPath : ''));
  }

  // A running candidate reads schema 1 in memory; only an explicit confirmed repair persists schema 2.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    atomicWriteOwnerOnly(join(m.home, 'config.json'), `${JSON.stringify({
      schemaVersion: 1,
      broker: {
        host: '127.0.0.1',
        port: 7734,
        machineLabel: 'repair-config-migration',
        internalUrl: 'http://127.0.0.1:7734',
        advertisedUrl: 'https://legacy.example.test',
      },
      update: { channel: 'stable' },
    })}\n`, { mode: 0o600 });
    const plan = await inspectRepair(baseOptions(m));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const config = JSON.parse(readFileSync(join(m.home, 'config.json'), 'utf8')) as any;
    const install = inspectInstallState(m.home);
    check('confirmed repair is the explicit persistence boundary for broker config v2',
      plan.actions.some((action) => action.id === 'schema.migrate')
        && repaired.exitCode === 0
        && config.schemaVersion === 2
        && config.broker.advertisedUrl === undefined
        && install.committed
        && install.state.migrations.some((item) => item.id === 'broker-config-v1-to-v2'));
  }

  // Legacy connectivity state is relinquished without invoking or changing its external route.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    const legacyTarget = 'https://fixture.tailnet.ts.net/ -> http://127.0.0.1:7734';
    inspection.state.resources.push({
      id: LEGACY_TAILSCALE_RESOURCE_ID,
      kind: 'other',
      target: legacyTarget,
      ownership: { proof: 'receipt', marker: TAILSCALE_SERVE_OWNERSHIP_MARKER },
    });
    atomicWriteOwnerOnly(join(m.home, 'install-state.json'), `${JSON.stringify(inspection.state)}\n`, { mode: 0o600 });
    atomicWriteOwnerOnly(join(m.home, 'setup-state.json'), `${JSON.stringify({
      schemaVersion: 1,
      serviceChoice: 'foreground',
      tailscaleServeRequested: true,
    })}\n`, { mode: 0o600 });
    writeSetupState(readSetupState(m.home), m.home);
    writeInstallState(inspection.state, m.home);
    const genericInstallWrite = inspectInstallState(m.home);
    check('generic state writers preserve legacy connectivity evidence until an explicit migration',
      readSetupState(m.home).tailscaleServeRequested === true
        && genericInstallWrite.committed
        && genericInstallWrite.state.resources.some((item) => item.id === LEGACY_TAILSCALE_RESOURCE_ID));
    const repaired = await runRepair({ ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false });
    const after = inspectInstallState(m.home);
    check('repair relinquishes legacy connectivity records without provider effects',
      repaired.exitCode === 0
        && repaired.actions?.includes('legacy-connectivity.relinquish') === true
        && !('tailscaleServeRequested' in readSetupState(m.home))
        && after.committed
        && !after.state.resources.some((item) => item.id === LEGACY_TAILSCALE_RESOURCE_ID)
        && after.state.legacyConnectivityMigration?.preservedTargets.includes(legacyTarget) === true
        && m.tailscale.calls.length === 0);
  }

  // A drifted environment file on an ACTIVE service must converge in one run.
  //
  // The reconcile stops the unit, reinstalls, and starts it again — then verified the result on the very
  // next sample. Both providers finish a start asynchronously (systemd's job transition, launchd's queued
  // spawn) and a broker that has just been execed has not bound its port yet, so a normally-booting service
  // failed both the posture check and the single-shot identity probe. The rollback closures then restored
  // the SNAPSHOTS — i.e. re-installed the very drift the operator ran repair to remove — and reported
  // failure, so `repair` could restart the service and still leave the stale COSYNCING_WEB_DIR behind.
  //
  // This fixture reports the realistic transition (`transitioning` for the first samples after start, then
  // `active`) and refuses the health probe until the port is up. Pre-fix, that sequence fails and rolls back.
  {
    const m = machine({ service: true, binaryHash: true }); cleanup.push(m.root);
    const staleWebDir = '/opt/cosyncing/web/0.9.0';
    const currentWebDir = '/opt/cosyncing/web/1.0.0';

    /** Reports a start the way a real user service manager does: settled a few samples later, not at once. */
    class BootingService extends FakeService {
      startLag = 0;
      private pending = 0;
      override expectedEnvironment(): string {
        return `COSYNCING_HOME="/fixture"\nCOSYNCING_WEB_DIR="${currentWebDir}"\n`;
      }
      override async start(): Promise<void> {
        await super.start();
        this.pending = this.startLag;
      }
      override async inspect(): Promise<DurableServiceStatus> {
        const status = await FakeService.prototype.inspect.call(this);
        if (this.pending > 0) {
          this.pending -= 1;
          return { ...status, active: 'transitioning' };
        }
        return status;
      }
    }
    const service = new BootingService(m.root, m.home);
    await service.installDefinition();
    await service.start();

    // The drift an operator actually hits: a broker.env still naming the previous release's web root.
    const driftedEnvironment = `COSYNCING_HOME="/fixture"\nCOSYNCING_WEB_DIR="${staleWebDir}"\n`;
    atomicWriteOwnerOnly(service.environmentPath, driftedEnvironment);
    const install = inspectInstallState(m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push(
      { id: 'service-systemd', kind: 'service', target: service.definitionPath, ownership: { proof: 'package-hash', installedSha256: hash(service.expectedDefinition()) } },
      { id: 'service-environment', kind: 'environment-file', target: service.environmentPath, ownership: { proof: 'package-hash', installedSha256: hash(service.expectedEnvironment()) } },
    );
    writeInstallState(install.state, m.home);

    let healthProbes = 0;
    const bootingContext: SetupDiagnosisContext = {
      ...m.context,
      async fetchJson(url, headers, timeoutMs) {
        // The broker is execed but has not bound the port yet for the first samples after start.
        if (new URL(url).pathname === '/api/health') {
          healthProbes += 1;
          if (healthProbes <= 2) return { status: 'unreachable' };
        }
        return m.context.fetchJson(url, headers, timeoutMs);
      },
    };
    service.startLag = 2;
    const beforeCalls = service.calls.length;
    const plan = await inspectRepair({ ...baseOptions(m), context: bootingContext, systemdProviderFactory: () => service });
    const repaired = await runRepair({
      ...baseOptions(m),
      context: bootingContext,
      systemdProviderFactory: () => service,
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    const environmentAfter = readFileSync(service.environmentPath, 'utf8');
    const after = inspectInstallState(m.home);
    const applied = service.calls.slice(beforeCalls);
    check('repair converges a drifted COSYNCING_WEB_DIR on an active service in one run',
      plan.actions.some((action) => action.id === 'service.reconcile')
        && repaired.exitCode === 0 && repaired.detailCode === 'repair-complete'
        && environmentAfter === service.expectedEnvironment()
        && !environmentAfter.includes(staleWebDir)
        && after.committed
        && after.state.resources.some((item) => item.id === 'service-environment'
          && item.ownership.installedSha256 === hash(service.expectedEnvironment())),
      `${repaired.exitCode}:${repaired.detailCode} env=${JSON.stringify(environmentAfter)}`);
    check('the converging repair restarts the service and rolls nothing back',
      applied.join(',') === 'stop,install,start'
        && service.active && (await service.inspect()).active === 'active'
        && !applied.includes('uninstall') && !applied.includes('reload'),
      applied.join(','));
    check('the reconcile waited out the start transition and the not-yet-bound health port',
      healthProbes > 2 && service.startLag === 2,
      `health probes=${healthProbes}`);

    // The bound is a bound, not an amnesty: a broker that never answers is still a failed repair, and the
    // rollback that restores the pre-repair files (drift included) is unchanged for that case.
    const deadMachine = machine({ service: true, binaryHash: true }); cleanup.push(deadMachine.root);
    const deadService = new BootingService(deadMachine.root, deadMachine.home);
    await deadService.installDefinition();
    await deadService.start();
    atomicWriteOwnerOnly(deadService.environmentPath, driftedEnvironment);
    const deadInstall = inspectInstallState(deadMachine.home);
    if (!deadInstall.committed) throw new Error('fixture install missing');
    deadInstall.state.resources.push(
      { id: 'service-systemd', kind: 'service', target: deadService.definitionPath, ownership: { proof: 'package-hash', installedSha256: hash(deadService.expectedDefinition()) } },
      { id: 'service-environment', kind: 'environment-file', target: deadService.environmentPath, ownership: { proof: 'package-hash', installedSha256: hash(deadService.expectedEnvironment()) } },
    );
    writeInstallState(deadInstall.state, deadMachine.home);
    const silent = await runRepair({
      ...baseOptions(deadMachine),
      context: contextFor({ userHome: deadMachine.userHome, config: deadMachine.config, network: deadMachine.network, health: false }),
      systemdProviderFactory: () => deadService,
      serviceHealthAttempts: 2,
      confirmed: true,
      allowLegacyIntegrations: false,
    });
    check('a broker that never answers still fails the repair and restores the pre-repair files',
      silent.exitCode === 3 && silent.detailCode === 'repair-rolled-back'
        && readFileSync(deadService.environmentPath, 'utf8') === driftedEnvironment,
      `${silent.exitCode}:${silent.detailCode}`);
  }

  // Full owned uninstall, marker cleanup, and default data preservation.
  {
    const m = machine({ service: true, tailscale: true, binaryHash: true }); cleanup.push(m.root);
    await m.service.installDefinition();
    await m.service.start();
    const skills = installAgentSkills(m);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, PI_BRIDGE_EMBEDDED_SOURCE);
    atomicWriteOwnerOnly(m.claudeSettings, `${JSON.stringify({
      preserve: true,
      hooks: { Stop: [
        { hooks: [{ command: 'bun cosyncing-hook.ts idle' }] },
        { hooks: [{ command: 'keep-me' }] },
      ] },
    })}\n`);
    // Opt-in OpenCode shim: R1 the hash-owned shim script, R2 a managed block in each existing rc file with
    // pre-existing unrelated content that must survive uninstall byte-for-byte.
    const shimPath = opencodeShimShellPath(m.home);
    const shimPort = opencodeShimPort(m.context.env.OPENCODE_URL);
    atomicWriteOwnerOnly(shimPath, OPENCODE_SHIM_SOURCE, { mode: 0o600 });
    const bashrc = join(m.userHome, '.bashrc');
    const zshrc = join(m.userHome, '.zshrc');
    const bashOriginal = 'export EDITOR=vim\nalias ll="ls -la"\n';
    const zshOriginal = '# zsh config\nsetopt AUTO_CD\n';
    atomicWriteOwnerOnly(bashrc, installRcBlock(bashOriginal, shimPath, shimPort), { mode: 0o600 });
    atomicWriteOwnerOnly(zshrc, installRcBlock(zshOriginal, shimPath, shimPort), { mode: 0o600 });
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    const liveTail = tailscaleInspection(m.network, m.config);
    inspection.state.resources.push(
      { id: 'service-systemd', kind: 'service', target: m.service.definitionPath, ownership: { proof: 'package-hash', installedSha256: hash(m.service.expectedDefinition()) } },
      { id: 'service-environment', kind: 'environment-file', target: m.service.environmentPath, ownership: { proof: 'package-hash', installedSha256: hash(m.service.expectedEnvironment()) } },
      { id: 'pi-bridge', kind: 'agent-integration', target: piPath, ownership: { proof: 'package-hash', installedSha256: PI_BRIDGE_EMBEDDED_SHA256 } },
      { id: TAILSCALE_SERVE_RESOURCE_ID, kind: 'other', target: tailscaleRouteReceiptTarget(liveTail), ownership: { proof: 'receipt', marker: TAILSCALE_SERVE_OWNERSHIP_MARKER } },
      { id: OPENCODE_SHIM_RESOURCE_ID, kind: 'path-entry', target: shimPath, ownership: { proof: 'package-hash', installedSha256: OPENCODE_SHIM_SHA256 } },
      { id: OPENCODE_SHIM_RC_RESOURCE_IDS.bash, kind: 'shell-init-block', target: bashrc, ownership: { proof: 'receipt', marker: OPENCODE_SHIM_BLOCK_BEGIN } },
      { id: OPENCODE_SHIM_RC_RESOURCE_IDS.zsh, kind: 'shell-init-block', target: zshrc, ownership: { proof: 'receipt', marker: OPENCODE_SHIM_BLOCK_BEGIN } },
    );
    atomicWriteOwnerOnly(join(m.home, 'install-state.json'), `${JSON.stringify(inspection.state)}\n`, { mode: 0o600 });
    atomicWriteOwnerOnly(join(m.home, 'setup-state.json'), `${JSON.stringify({
      schemaVersion: 1,
      serviceChoice: 'systemd',
      tailscaleServeRequested: true,
    })}\n`, { mode: 0o600 });
    atomicWriteOwnerOnly(join(m.cache, 'keep-artifact'), 'keep');
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: true,
      purgeData: false, purgeConfirmed: false,
    });
    const claude = JSON.parse(readFileSync(m.claudeSettings, 'utf8'));
    check('uninstall removes exact owned resources while preserving external connectivity',
      uninstalled.exitCode === 0 && !existsSync(m.binary) && !existsSync(piPath)
        && !existsSync(m.service.definitionPath) && m.network.route === 'desired'
        && uninstalled.preservedExternalConnectivity?.includes(tailscaleRouteReceiptTarget(liveTail)) === true
        && m.tailscale.calls.length === 0
        && !JSON.stringify(claude).includes('cosyncing-hook') && JSON.stringify(claude).includes('keep-me'));
    check('uninstall removes the owned opencode shim script and excises each rc block, preserving unrelated rc content',
      !existsSync(shimPath)
        && readFileSync(bashrc, 'utf8') === bashOriginal
        && readFileSync(zshrc, 'utf8') === zshOriginal);
    check('normal uninstall preserves durable state and artifact cache but clears the committed install gate',
      existsSync(m.home) && existsSync(m.cache) && existsSync(join(m.cache, 'keep-artifact'))
        && !inspectInstallState(m.home).committed);
    // A physical Ubuntu uninstall removed every owned file and left six empty product-named directories on
    // the host. All six are the directory a removed receipt's own target lived in; nothing above them is.
    const emptiedDirectories = [
      ...skills.map((target) => dirname(target.path)),
      dirname(piPath),
      join(m.home, 'bin'),
      join(m.home, 'shell'),
      join(m.home, 'service'),
    ];
    check('uninstall leaves no empty product-named directory at any of the six owned locations',
      emptiedDirectories.every((directory) => !existsSync(directory)),
      emptiedDirectories.filter((directory) => existsSync(directory)).join(','));
    // The shared discovery roots those product directories sat in belong to the agents, not to cosyncing,
    // and are left alone even when this uninstall emptied them.
    const sharedRoots = [
      ...skills.map((target) => dirname(dirname(target.path))),
      join(m.piAgentDir, 'extensions'),
      dirname(m.service.definitionPath),
      m.home,
    ];
    check('uninstall never removes a shared discovery root, the systemd unit directory, or the state home',
      sharedRoots.every((directory) => existsSync(directory)),
      sharedRoots.filter((directory) => !existsSync(directory)).join(','));
  }

  // User content in a product-named directory wins outright: the owned SKILL.md goes, the directory and the
  // user's own file stay. Same rule protects the optional user-authored Pi bridge config.json.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const skills = installAgentSkills(m);
    const claudeSkillDir = dirname(skills[0]!.path);
    const userFile = join(claudeSkillDir, 'NOTES.md');
    writeFileSync(userFile, '# my own notes\n', { mode: 0o600 });
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const piConfig = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'config.json');
    atomicWriteOwnerOnly(piPath, PI_BRIDGE_EMBEDDED_SOURCE);
    writeFileSync(piConfig, '{"approvals":"ask"}\n', { mode: 0o600 });
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    inspection.state.resources.push({ id: 'pi-bridge', kind: 'agent-integration', target: piPath, ownership: { proof: 'package-hash', installedSha256: PI_BRIDGE_EMBEDDED_SHA256 } });
    writeInstallState(inspection.state, m.home);
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('a product directory holding user content keeps the directory and the user file, minus our file',
      uninstalled.exitCode === 0
        && !existsSync(skills[0]!.path) && !existsSync(piPath)
        && existsSync(claudeSkillDir) && readFileSync(userFile, 'utf8') === '# my own notes\n'
        && existsSync(dirname(piConfig)) && readFileSync(piConfig, 'utf8') === '{"approvals":"ask"}\n'
        // The second skill directory held only our copy, so it still goes.
        && !existsSync(dirname(skills[1]!.path)),
      `${uninstalled.exitCode}/${uninstalled.detailCode}`);
  }

  // Uninstalling an ACTIVE service. Every fixture above uninstalls one that is already stopped, and the
  // fake was forgiving where the real provider is not: its uninstall() cleared `active` itself, so a
  // lifecycle that removed a running service passed here and stranded a broker on a real host. Windows
  // showed it physically — deleting the scheduled task left the task's own broker alive, holding the port
  // and every staged file, so file removal failed and uninstall reported cleanup-required.
  {
    const m = machine({ service: true, binaryHash: true }); cleanup.push(m.root);
    // The definition and environment files have to exist and be current, or the plan carries no
    // service.remove at all and this fixture would assert the ordering of an action that never ran.
    await m.service.installDefinition();
    // Faithful now: a provider that refuses to be removed while it is still running, because removing it
    // is what leaves the process behind.
    m.service.active = true;
    m.service.calls.length = 0;
    const strandedFiles: string[] = [];
    const realisticUninstall = m.service.uninstall.bind(m.service);
    m.service.uninstall = async (): Promise<void> => {
      if (m.service.active) {
        strandedFiles.push(m.service.definitionPath);
        throw new Error('service-files-in-use');
      }
      await realisticUninstall();
    };
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    const stopIndex = m.service.calls.indexOf('stop');
    const uninstallIndex = m.service.calls.indexOf('uninstall');
    check('uninstalling a running service stops it first, then removes it and leaves nothing behind',
      uninstalled.exitCode === 0
        && stopIndex !== -1 && uninstallIndex !== -1 && stopIndex < uninstallIndex
        && strandedFiles.length === 0
        && !m.service.active
        && !existsSync(m.service.definitionPath) && !existsSync(m.service.environmentPath),
      `${uninstalled.exitCode}/${uninstalled.detailCode}:${m.service.calls.join(',')}`);
  }

  // Modified resources survive uninstall and produce an honest remaining-resource result.
  {
    const m = machine({ resources: [], binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    atomicWriteOwnerOnly(piPath, '// user modified bridge\n');
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    inspection.state.resources.push({ id: 'pi-bridge', kind: 'agent-integration', target: piPath, ownership: { proof: 'package-hash', installedSha256: PI_BRIDGE_EMBEDDED_SHA256 } });
    writeInstallState(inspection.state, m.home);
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: true,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall preserves a manually modified Pi bridge and retains retry evidence',
      uninstalled.exitCode === 4 && existsSync(piPath) && inspectInstallState(m.home).committed);
  }

  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const piPath = join(m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPackaged = `${PI_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged uninstall fixture\n`;
    atomicWriteOwnerOnly(piPath, priorPackaged, { mode: 0o600 });
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    inspection.state.resources.push({
      id: 'pi-bridge',
      kind: 'agent-integration',
      target: piPath,
      ownership: { proof: 'package-hash', installedSha256: hash(priorPackaged) },
    });
    writeInstallState(inspection.state, m.home);
    const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall applies the same receipt-proven stale Pi ownership decision',
      plan.actions.some((action) => action.id === 'pi-bridge.remove' && !action.legacy)
        && uninstalled.exitCode === 0
        && !existsSync(piPath),
      `${uninstalled.exitCode}:${uninstalled.detailCode}`);
  }

  // A forged or corrupted binary receipt cannot redirect repair/uninstall outside the product bin directory.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const unrelated = join(m.userHome, 'unrelated-executable');
    atomicWriteOwnerOnly(unrelated, 'do-not-delete', { mode: 0o700 });
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    const binary = inspection.state.resources.find((item) => item.id === 'broker-binary');
    if (!binary) throw new Error('fixture binary receipt missing');
    binary.target = unrelated;
    binary.ownership.installedSha256 = hash('do-not-delete');
    writeInstallState(inspection.state, m.home);
    const repairPlan = await inspectRepair(baseOptions(m));
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('invalid binary receipt targets are blocked by repair and preserved by uninstall',
      repairPlan.blockers.some((item) => item.detailCode === 'broker-binary-receipt-invalid')
        && uninstalled.exitCode === 4 && existsSync(unrelated) && existsSync(m.binary));
  }

  // An exact package-hash service can be removed from a partial install even when the receipt is absent.
  {
    const m = machine({ service: true, binaryHash: true }); cleanup.push(m.root);
    await m.service.installDefinition();
    await m.service.start();
    unlinkSync(join(m.home, 'install-state.json'));
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('partial uninstall uses exact package hashes to remove the product service without a receipt',
      uninstalled.exitCode === 0 && !existsSync(m.service.definitionPath) && !m.service.active);
  }

  // Uninstall also revalidates the displayed ownership plan under the mutation lock.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
    atomicWriteOwnerOnly(m.binary, 'changed-after-confirmation', { mode: 0o700 });
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('uninstall refuses ownership drift after confirmation before removing any resource',
      uninstalled.detailCode === 'uninstall-plan-changed' && existsSync(m.binary) && existsSync(m.alias));
  }

  // Bootstrap-copy invariant: the installed binary lives at <home>/bin/cosyncing, so repair, status, and
  // uninstall must reach the same verdict whether the command runs from that copy or from the acquisition
  // artifact that installed it (an `npm i -g` binary under node_modules, or the alias).
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const npmBinary = join(m.userHome, 'npm-global', 'lib', 'node_modules', 'cosyncing', 'bin', 'cosyncing');
    mkdirSync(join(m.userHome, 'npm-global', 'lib', 'node_modules', 'cosyncing', 'bin'), { recursive: true });
    // Deliberately NOT byte-identical to the installed copy: after an `upgrade`, the acquisition artifact
    // stays behind at its old version while the home copy advances. The verdict must not depend on it.
    writeFileSync(npmBinary, 'npm-launcher-v0', { mode: 0o755 });

    const fromHomeCopy = await inspectRepair(baseOptions(m));
    const fromNpm = await inspectRepair({ ...baseOptions(m), executablePath: npmBinary });
    check('repair reaches an identical verdict from the installed copy and from the npm launcher',
      JSON.stringify(fromHomeCopy) === JSON.stringify(fromNpm)
        && fromHomeCopy.blockers.length === 0,
      `home=${JSON.stringify(fromHomeCopy.blockers)} npm=${JSON.stringify(fromNpm.blockers)}`);

    const statusFromNpm = await collectLifecycleStatus({ ...baseOptions(m), executablePath: npmBinary });
    check('status from the npm launcher reports the committed installation, not a binary receipt fault',
      statusFromNpm.installation.committed
        && !statusFromNpm.detailCodes.some((code) => code.startsWith('broker-binary')),
      statusFromNpm.detailCodes.join(','));

    const npmPlan = await inspectUninstall({ ...baseOptions(m), executablePath: npmBinary, purgeData: false });
    check('uninstall from the npm launcher plans a real removal of the receipt-owned home copy',
      npmPlan.actions.some((action) => action.id === 'binary.remove.broker-binary' && action.target === m.binary)
        && !npmPlan.warnings.some((warning) => warning.detailCode === 'broker-binary-receipt-invalid'),
      `${npmPlan.actions.map((action) => action.id).join(',')} warnings=${npmPlan.warnings.map((w) => w.detailCode).join(',')}`);
    check('uninstall advises that the acquisition package survives and must be removed separately',
      npmPlan.advisories.some((item) => item.detailCode === 'acquisition-package-preserved'
        && item.summary.includes('npm uninstall -g cosyncing')),
      npmPlan.advisories.map((item) => item.detailCode).join(','));

    const removed = await runUninstall({
      ...baseOptions(m), executablePath: npmBinary, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall removes the receipt-owned home copy and never touches the acquisition artifact',
      removed.exitCode === 0 && !existsSync(m.binary)
        && existsSync(npmBinary) && readFileSync(npmBinary, 'utf8') === 'npm-launcher-v0',
      `${removed.exitCode}/${removed.detailCode}`);
    // The plan's advisory has scrolled away by now; the completion line is where the operator learns why
    // `cosyncing` is still on PATH in the next terminal they open.
    check('the completion message repeats that the acquisition package keeps the command on PATH',
      removed.summary.includes('stays on PATH') && removed.summary.includes('npm uninstall -g cosyncing'),
      removed.summary);
  }

  // The same hint must NOT appear when there is no preserved acquisition package: run from the installed
  // home copy, uninstall removed the only thing that put `cosyncing` on PATH.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const removed = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('a run without a preserved acquisition package prints no npm removal hint',
      removed.exitCode === 0 && !existsSync(m.binary)
        && !removed.summary.includes('npm uninstall'),
      removed.summary);
  }


  // Bun runtimes: a non-purge uninstall takes back the versioned runtimes installers and `cosy update` placed
  // under `<home>/runtime`, and nothing else -- not a Bun outside it, not an entry in it cosyncing did not
  // write, and not the runtime COSYNCING_BUN_BIN names.
  {
    const withRuntimes = (m: Machine, receipt: InstalledResourceRecord = bunRuntimesReceipt(m.home)) => {
      const install = inspectInstallState(m.home);
      if (!install.committed) throw new Error('fixture install missing');
      install.state.resources.push(receipt);
      writeInstallState(install.state, m.home);
      // The older installers' layout, in Bun's own prefix. Never cosyncing's to remove.
      const outside = join(m.userHome, '.bun', 'bin', 'bun');
      mkdirSync(dirname(outside), { recursive: true });
      writeFileSync(outside, 'operator-bun\n', { mode: 0o755 });
      const runtime = (version: string): string => {
        const directory = join(m.home, 'runtime', `bun-${version}`);
        ensureOwnerOnlyDirectory(directory);
        atomicWriteOwnerOnly(join(directory, 'bun'), `fixture-bun ${version}\n`, { mode: 0o700 });
        return join(directory, 'bun');
      };
      return { outside, runtime };
    };
    const confirmed = { confirmed: true, allowLegacyIntegrations: false, purgeData: false, purgeConfirmed: false };
    // A removed file reads as undefined, so a regression fails its check instead of ending the suite.
    const contents = (path: string): string | undefined => {
      try { return readFileSync(path, 'utf8'); } catch { return undefined; }
    };
    const listing = (path: string): string => {
      try { return JSON.stringify(readdirSync(path).sort()); } catch { return '<missing>'; }
    };
    const receiptLeft = (m: Machine): boolean => {
      const after = inspectInstallState(m.home);
      return after.committed && after.state.resources.some((item) => item.id === BUN_RUNTIMES_RESOURCE_ID);
    };
    const runtimeCodes = (items: Array<{ detailCode: string }>): string[] =>
      items.map((item) => item.detailCode).filter((code) => code.startsWith('bun-runtime'));

    {
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      const { outside, runtime } = withRuntimes(m);
      runtime('1.3.9');
      runtime('1.3.14');
      ensureOwnerOnlyDirectory(join(m.home, 'runtime', '.bun-1.3.14.staging-fixture'));
      const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
      check('uninstall plans the receipted runtime directory as its last step, with nothing to warn about',
        plan.actions.at(-1)?.id === 'bun-runtimes.remove' && plan.actions.at(-1)?.target === join(m.home, 'runtime')
          && runtimeCodes(plan.warnings).length === 0 && runtimeCodes(plan.advisories).length === 0,
        `${plan.actions.map((action) => action.id).join(',')} ${JSON.stringify(plan.warnings)}`);
      const removed = await runUninstall({ ...baseOptions(m), ...confirmed, expectedPlan: plan });
      check('a non-purge uninstall removes every runtime cosyncing placed, the staging debris, the directory and the receipt',
        removed.exitCode === 0 && removed.detailCode === 'uninstall-complete'
          && removed.actions?.includes('bun-runtimes.remove') === true
          && !existsSync(join(m.home, 'runtime')) && !receiptLeft(m) && existsSync(brokerConfigPath(m.home)),
        `${removed.exitCode}/${removed.detailCode}: ${removed.summary}`);
      check('uninstall never touches a Bun outside the runtime directory',
        contents(outside) === 'operator-bun\n');
    }

    {
      // Named through a symlink on the operator's PATH, as `COSYNCING_BUN_BIN=~/bin/bun` would be.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      const { outside, runtime } = withRuntimes(m);
      runtime('1.3.9');
      const pinned = runtime('1.3.14');
      writeFileSync(join(m.home, 'runtime', 'notes.txt'), 'mine\n');
      ensureOwnerOnlyDirectory(join(m.home, 'runtime', 'bun-canary'));
      const link = join(m.userHome, 'bin', 'bun');
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(pinned, link);
      const context = { ...m.context, env: { ...m.context.env, COSYNCING_BUN_BIN: link } };
      const plan = await inspectUninstall({ ...baseOptions(m), context, purgeData: false });
      const override = plan.advisories.find((item) => item.detailCode === 'bun-runtime-override-preserved');
      const foreign = plan.advisories.find((item) => item.detailCode === 'bun-runtimes-foreign-preserved');
      check('the plan says the runtime COSYNCING_BUN_BIN names stays, and so does what cosyncing did not place',
        plan.actions.some((action) => action.id === 'bun-runtimes.remove')
          && runtimeCodes(plan.warnings).length === 0
          && override?.summary.includes(join(m.home, 'runtime', 'bun-1.3.14')) === true
          && foreign?.summary.includes('bun-canary, notes.txt') === true,
        JSON.stringify(plan.advisories));
      const removed = await runUninstall({ ...baseOptions(m), context, ...confirmed, expectedPlan: plan });
      check('uninstall keeps the COSYNCING_BUN_BIN runtime and foreign entries byte-identical and removes the rest',
        removed.exitCode === 0 && !existsSync(join(m.home, 'runtime', 'bun-1.3.9'))
          && contents(pinned) === 'fixture-bun 1.3.14\n'
          && contents(join(m.home, 'runtime', 'notes.txt')) === 'mine\n'
          && existsSync(join(m.home, 'runtime', 'bun-canary'))
          && contents(outside) === 'operator-bun\n' && !receiptLeft(m),
        `${removed.exitCode}/${removed.detailCode}: ${removed.summary}`);
    }

    {
      const home = join(tmpdir(), 'fixture-state-home');
      check('a path names an owned runtime only from inside `<home>/runtime/bun-<version>`',
        ownedBunRuntimeEntryOf(home, join(home, 'runtime', 'bun-1.3.14', 'bun')) === 'bun-1.3.14'
          && ownedBunRuntimeEntryOf(home, join(home, 'Runtime', 'BUN-1.3.14', 'bun.exe'), { caseInsensitive: true }) === 'bun-1.3.14'
          && ownedBunRuntimeEntryOf(home, join(home, 'Runtime', 'BUN-1.3.14', 'bun.exe')) === undefined
          && ownedBunRuntimeEntryOf(home, join(home, 'runtime', 'bun-1.3.14', '..', '..', 'bin', 'bun')) === undefined
          && ownedBunRuntimeEntryOf(home, join(home, 'runtime', 'bun-canary', 'bun')) === undefined
          && ownedBunRuntimeEntryOf(home, join(home, 'runtime')) === undefined
          && ownedBunRuntimeEntryOf(home, '/usr/local/bin/bun') === undefined
          && ownedBunRuntimeEntryOf(home, '  ') === undefined);
    }

    for (const platform of ['win32', 'linux'] as const) {
      // The runtime executing the uninstall: Windows cannot delete it, POSIX can.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      const { runtime } = withRuntimes(m);
      runtime('1.3.9');
      runtime('1.3.14');
      const running = join(m.home, 'runtime', 'bun-1.3.14', platform === 'win32' ? 'bun.exe' : 'bun');
      const options = { ...baseOptions(m), context: { ...m.context, platform }, runtimePath: running };
      const plan = await inspectUninstall({ ...options, purgeData: false });
      const removed = await runUninstall({ ...options, ...confirmed, expectedPlan: plan });
      if (platform === 'win32') {
        check('on Windows the runtime running the uninstall is kept, said before confirmation and named after',
          plan.advisories.some((item) => item.detailCode === 'bun-runtime-in-use-preserved')
            && removed.exitCode === 0 && removed.detailCode === 'uninstall-complete'
            && !existsSync(join(m.home, 'runtime', 'bun-1.3.9')) && existsSync(join(m.home, 'runtime', 'bun-1.3.14'))
            && removed.leftBehind?.some((line) => line.includes(join(m.home, 'runtime', 'bun-1.3.14'))) === true
            && removed.summary.includes('Left behind') && !receiptLeft(m),
          `${JSON.stringify(plan.advisories)} ${removed.exitCode}/${removed.detailCode}: ${removed.summary}`);
      } else {
        check('on POSIX the runtime running the uninstall goes with the rest',
          runtimeCodes(plan.advisories).length === 0 && removed.exitCode === 0
            && !existsSync(join(m.home, 'runtime')) && removed.leftBehind === undefined,
          `${removed.exitCode}/${removed.detailCode}: ${removed.summary}`);
      }
    }

    {
      // A receipt naming anything but `<home>/runtime` is not one this build wrote.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      const { outside, runtime } = withRuntimes(m, { ...bunRuntimesReceipt(m.home), target: join(m.userHome, '.bun') });
      runtime('1.3.14');
      const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
      const removed = await runUninstall({ ...baseOptions(m), ...confirmed, expectedPlan: plan });
      check('a runtime receipt naming another directory is preserved with a warning, and nothing is removed for it',
        runtimeCodes(plan.warnings).join(',') === 'bun-runtimes-receipt-invalid'
          && !plan.actions.some((action) => action.id === 'bun-runtimes.remove')
          && removed.exitCode === 4 && contents(outside) === 'operator-bun\n'
          && existsSync(join(m.home, 'runtime', 'bun-1.3.14', 'bun')) && receiptLeft(m),
        `${JSON.stringify(plan.warnings)} ${removed.exitCode}/${removed.detailCode}`);
    }

    {
      // `<home>/runtime` swapped for a symlink: what it points at is not cosyncing's.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      withRuntimes(m);
      const elsewhere = join(m.userHome, 'elsewhere');
      ensureOwnerOnlyDirectory(join(elsewhere, 'bun-1.3.14'));
      writeFileSync(join(elsewhere, 'bun-1.3.14', 'bun'), 'elsewhere-bun\n');
      symlinkSync(elsewhere, join(m.home, 'runtime'));
      const plan = await inspectUninstall({ ...baseOptions(m), purgeData: false });
      const removed = await runUninstall({ ...baseOptions(m), ...confirmed, expectedPlan: plan });
      check('a symlinked runtime directory is preserved with a warning, and its target is never followed',
        runtimeCodes(plan.warnings).join(',') === 'bun-runtimes-unsafe-preserved'
          && !plan.actions.some((action) => action.id === 'bun-runtimes.remove')
          && removed.exitCode === 4
          && contents(join(elsewhere, 'bun-1.3.14', 'bun')) === 'elsewhere-bun\n' && receiptLeft(m),
        `${JSON.stringify(plan.warnings)} ${removed.exitCode}/${removed.detailCode}`);
    }

    for (const [platform, receipted] of [['win32', true], ['win32', false], ['linux', true]] as const) {
      // A purge run by a Bun inside the state home. Windows cannot delete it while it runs: the purge used to
      // remove most of the home, fail on `bun.exe`, and report purge-data-incomplete over a broken half-home.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      atomicWriteOwnerOnly(join(m.cache, 'artifact'), 'private');
      const { outside, runtime } = receipted ? withRuntimes(m) : { outside: undefined, runtime: (version: string) => {
        ensureOwnerOnlyDirectory(join(m.home, 'runtime', `bun-${version}`));
        atomicWriteOwnerOnly(join(m.home, 'runtime', `bun-${version}`, 'bun.exe'), `fixture-bun ${version}\n`, { mode: 0o700 });
        return join(m.home, 'runtime', `bun-${version}`, 'bun.exe');
      } };
      runtime('1.3.9');
      const running = runtime('1.3.14');
      // An override is the operator's choice, but a purge takes the whole confirmed root.
      const context = { ...m.context, platform, env: { ...m.context.env, COSYNCING_BUN_BIN: join(m.home, 'runtime', 'bun-1.3.9', 'bun') } };
      const options = { ...baseOptions(m), context, runtimePath: running };
      const plan = await inspectUninstall({ ...options, purgeData: true });
      const purged = await runUninstall({ ...options, ...confirmed, purgeData: true, purgeConfirmed: true, expectedPlan: plan });
      const label = `${platform}, ${receipted ? 'receipted' : 'unreceipted'} runtime`;
      if (platform === 'win32') {
        const runtimeDirectory = join(m.home, 'runtime', 'bun-1.3.14');
        check(`purge (${label}): everything but the running runtime's directory goes, and the purge completes naming it once`,
          purged.exitCode === 0 && purged.detailCode === 'uninstall-complete'
            && listing(m.home) === '["runtime"]'
            && listing(join(m.home, 'runtime')) === '["bun-1.3.14"]'
            && contents(running) === 'fixture-bun 1.3.14\n' && !existsSync(m.cache)
            && purged.leftBehind?.filter((line) => line.includes(runtimeDirectory)).length === 1
            && purged.summary.includes('Left behind'),
          `${purged.exitCode}/${purged.detailCode} home=${listing(m.home)} ${JSON.stringify(purged.leftBehind)}`);
        check(`purge (${label}): the plan says before confirmation which runtime stays, and keeps no override under a purge`,
          plan.advisories.filter((item) => item.detailCode === 'bun-runtime-in-use-preserved').length === 1
            && !plan.advisories.some((item) => item.detailCode === 'bun-runtime-override-preserved'),
          JSON.stringify(plan.advisories));
      } else {
        check(`purge (${label}): POSIX removes the whole state root, the running runtime with it`,
          purged.exitCode === 0 && purged.detailCode === 'uninstall-complete'
            && !existsSync(m.home) && !existsSync(m.cache) && purged.leftBehind === undefined
            && contents(outside!) === 'operator-bun\n',
          `${purged.exitCode}/${purged.detailCode}: ${purged.summary}`);
      }
    }

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      // POSIX directory permissions make this runtime unremovable for a non-root user.
      // Windows does not enforce these mode bits; its running-runtime preservation is covered above.
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      const { runtime } = withRuntimes(m);
      runtime('1.3.9');
      runtime('1.3.14');
      const stuck = join(m.home, 'runtime', 'bun-1.3.9');
      chmodSync(stuck, 0o500);
      try {
        const removed = await runUninstall({ ...baseOptions(m), ...confirmed });
        check('a runtime that cannot be removed leaves the receipt, names the directory, and does not stop the others',
          removed.exitCode === 4 && removed.remaining?.includes('bun-runtimes.remove-preserved') === true
            && removed.leftBehind?.some((line) => line.includes(stuck)) === true
            && existsSync(join(stuck, 'bun')) && !existsSync(join(m.home, 'runtime', 'bun-1.3.14'))
            && receiptLeft(m),
          `${removed.exitCode}/${removed.detailCode}: ${removed.summary}`);
      } finally {
        chmodSync(stuck, 0o700);
      }
    }
  }


  // Codex daemon ownership: pure decision logic used at broker startup to record ownership evidence.
  {
    const running = decideCodexDaemonOwnership('running', false);
    const absentSpawned = decideCodexDaemonOwnership('absent', true);
    const absentNotSpawned = decideCodexDaemonOwnership('absent', false);
    const unknownSpawned = decideCodexDaemonOwnership('unknown', true);
    check('codex daemon ownership records true only for a confidently-absent daemon we then started',
      running === null && absentNotSpawned === null && unknownSpawned === null
        && !!absentSpawned && absentSpawned.startedByBroker === true);
  }

  // An owned running daemon with live sessions plans the stop plus a resumability disconnection advisory,
  // and a confirmed run stops the daemon and clears the recorded ownership. Ownership is PROVEN by a
  // control-socket fingerprint recorded when the broker started the daemon.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const socket = { dev: 51, ino: 90210, mtimeMs: 1752700000000 };
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket }, m.home);
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 2, socketFingerprint: socket }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const disconnect = plan.advisories.filter((item) => item.detailCode === 'codex-daemon-sessions-disconnect');
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('owned codex daemon plans a stop + one resumable disconnection advisory and the confirmed run stops it',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 1
        && disconnect.length === 1 && disconnect[0]!.summary.includes('2 open')
        && disconnect[0]!.summary.includes("'codex resume'")
        && uninstalled.exitCode === 0 && stopCalls.length === 1
        && readCodexDaemonOwnership(m.home)?.startedByBroker === false);
  }


  // ── external agent hosts (`kimi web`, `dsh web`) ───────────────────────────
  //
  // Uninstall runs outside the broker, so the ownership records are the only
  // list of hosts there is. The rule is the Codex daemon's: stop what cosyncing
  // can prove it started, leave everything else running.
  {
    const hostMachine = (record: Partial<ManagedHostOwnership> = {}) => {
      const m = machine({ binaryHash: true }); cleanup.push(m.root);
      managedHostStore(m.home).write({
        schemaVersion: 3, pid: 8801, start: '5150', boot: BOOT, comm: 'kimi',
        agent: 'kimi', identityKey: '/fixture/agent-root/.kimi-code',
        recordedAtMs: 1_752_700_000_000,
        evidence: { executable: '/usr/bin/kimi', args: ['web', '--no-open'], port: 58627 },
        ...record,
      } as ManagedHostOwnership);
      return m;
    };
    const effectsFor = (
      listener: ManagedHostLocation,
      live: LiveProcess,
      signals: Array<{ pid: number; signal: string }>,
    ) => ({
      ...defaultManagedHostEffects(),
      listener: () => listener,
      liveProcess: () => live,
      signal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => { signals.push({ pid, signal }); },
    });
    const OWNED_LIVE: LiveProcess = { state: 'running', identity: { pid: 8801, start: '5150', boot: BOOT, comm: 'kimi' } };

    {
      // Proven ours: planned, advised, and actually stopped.
      const m = hostMachine();
      const signals: Array<{ pid: number; signal: string }> = [];
      let live: LiveProcess = OWNED_LIVE;
      const hostOptions = {
        managedHostEffects: {
          ...defaultManagedHostEffects(),
          listener: () => ({ state: 'identified', pid: 8801 }) as ManagedHostLocation,
          liveProcess: () => live,
          signal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
            signals.push({ pid, signal });
            live = { state: 'absent' }; // it dies on the first signal
          },
        },
      };
      const plan = await inspectUninstall({ ...baseOptions(m), ...hostOptions, purgeData: false });
      const uninstalled = await runUninstall({
        ...baseOptions(m), ...hostOptions, confirmed: true, allowLegacyIntegrations: false,
        purgeData: false, purgeConfirmed: false, expectedPlan: plan,
      });
      check('an external host cosyncing started is planned for a stop, advised, and actually stopped',
        plan.actions.filter((action) => action.id === 'managed-host.stop').length === 1
          && plan.advisories.some((item) => item.detailCode === 'managed-host-sessions-disconnect')
          && uninstalled.exitCode === 0
          && signals.length >= 1 && signals[0]!.pid === 8801
          && readManagedHostOwnership('kimi', m.home) === null,
        JSON.stringify({ actions: plan.actions.map((a) => a.id), signals }));
    }
    {
      // A host the operator started: never planned, never signalled.
      const m = hostMachine();
      const signals: Array<{ pid: number; signal: string }> = [];
      const hostOptions = {
        managedHostEffects: effectsFor(
          { state: 'identified', pid: 8801 },
          { state: 'running', identity: { pid: 8801, start: '9999', boot: BOOT, comm: 'kimi' } }, // recycled pid
          signals,
        ),
      };
      const plan = await inspectUninstall({ ...baseOptions(m), ...hostOptions, purgeData: false });
      const uninstalled = await runUninstall({
        ...baseOptions(m), ...hostOptions, confirmed: true, allowLegacyIntegrations: false,
        purgeData: false, purgeConfirmed: false, expectedPlan: plan,
      });
      check('an external host that cannot be proven ours is advised as preserved and never signalled',
        plan.actions.filter((action) => action.id === 'managed-host.stop').length === 0
          && plan.advisories.filter((item) => item.detailCode === 'managed-host-preserved').length === 1
          && uninstalled.exitCode === 0 && signals.length === 0
          // The record is durable state: it survives a non-purge uninstall so a
          // reinstall can still prove ownership of a host this run left alone.
          && readManagedHostOwnership('kimi', m.home) !== null,
        JSON.stringify({ actions: plan.actions.map((a) => a.id), signals }));
    }
    {
      // An address this machine will not describe: no conclusion, no action.
      const m = hostMachine();
      const signals: Array<{ pid: number; signal: string }> = [];
      const hostOptions = { managedHostEffects: effectsFor({ state: 'unknown' }, { state: 'unknown' }, signals) };
      const plan = await inspectUninstall({ ...baseOptions(m), ...hostOptions, purgeData: false });
      check('an unlocatable external host is preserved rather than assumed gone',
        plan.actions.filter((action) => action.id === 'managed-host.stop').length === 0
          && plan.advisories.filter((item) => item.detailCode === 'managed-host-preserved').length === 1
          && signals.length === 0,
        JSON.stringify(plan.advisories.map((a) => a.detailCode)));
    }
    {
      // Already gone: nothing to stop, and it says so rather than warning.
      const m = hostMachine();
      const signals: Array<{ pid: number; signal: string }> = [];
      const hostOptions = { managedHostEffects: effectsFor({ state: 'absent' }, { state: 'absent' }, signals) };
      const plan = await inspectUninstall({ ...baseOptions(m), ...hostOptions, purgeData: false });
      check('an external host that already exited needs no stop and is reported as such',
        plan.actions.filter((action) => action.id === 'managed-host.stop').length === 0
          && plan.advisories.filter((item) => item.detailCode === 'managed-host-not-running').length === 1
          && signals.length === 0,
        JSON.stringify(plan.advisories.map((a) => a.detailCode)));
    }
  }

  // A replacement daemon (the broker's daemon died, the user started a new one) recreates the control
  // socket, so the recorded fingerprint no longer matches: the daemon is preserved, never stopped.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    setCodexDaemonOwnership(
      { startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket: { dev: 51, ino: 90210, mtimeMs: 1752700000000 } },
      m.home,
    );
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 1, socketFingerprint: { dev: 51, ino: 424242, mtimeMs: 1752710000000 } }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('a replaced codex daemon (socket fingerprint mismatch) is advised as preserved and never stopped',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 0
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-replaced-preserved').length === 1
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-sessions-disconnect').length === 0
        && uninstalled.exitCode === 0 && stopCalls.length === 0);
  }

  // A pre-fingerprint ownership record (startedByBroker boolean only) is unprovable: the running daemon is
  // preserved with an advisory, never stopped.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z' }, m.home);
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 1, socketFingerprint: { dev: 51, ino: 90210, mtimeMs: 1752700000000 } }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('a boolean-only ownership record is unprovable: the running daemon is preserved, never stopped',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 0
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-replaced-preserved').length === 1
        && uninstalled.exitCode === 0 && stopCalls.length === 0);
  }

  // An owned daemon that is no longer running gets an explicit advisory instead of silence, and no stop.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    setCodexDaemonOwnership(
      { startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket: { dev: 51, ino: 90210, mtimeMs: 1752700000000 } },
      m.home,
    );
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: false }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('an owned-but-not-running codex daemon gets an advisory and no stop action',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 0
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-not-running').length === 1
        && uninstalled.exitCode === 0 && stopCalls.length === 0);
  }

  // Disabling Codex sync AFTER the broker started the daemon must not skip daemon cleanup: the daemon
  // outlives the sync flag, so a proven-owned daemon is still stopped and advised.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    writeSetupState({ ...readSetupState(m.home), agents: { codex: false } }, m.home);
    const socket = { dev: 51, ino: 90210, mtimeMs: 1752700000000 };
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket }, m.home);
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 1, socketFingerprint: socket }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('disabling codex sync does not skip owned daemon cleanup at uninstall',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 1
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-sessions-disconnect').length === 1
        && uninstalled.exitCode === 0 && stopCalls.length === 1);
  }

  // An unknown loaded-thread count must not masquerade as "0 open sessions": the advisory stays count-free.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const socket = { dev: 51, ino: 90210, mtimeMs: 1752700000000 };
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket }, m.home);
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, socketFingerprint: socket }),
      codexDaemonStop: async () => {},
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const disconnect = plan.advisories.filter((item) => item.detailCode === 'codex-daemon-sessions-disconnect');
    check('an unknown loaded-thread count keeps the disconnection advisory count-free',
      disconnect.length === 1 && disconnect[0]!.summary.startsWith('Open synced Codex sessions')
        && disconnect[0]!.summary.includes("'codex resume'"));
  }

  // A daemon replaced inside the locked window (fingerprint matches at the locked re-inspect but not at the
  // stop call) is preserved at execution and never stopped.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const socket = { dev: 51, ino: 90210, mtimeMs: 1752700000000 };
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket }, m.home);
    const stopCalls: number[] = [];
    const plan = await inspectUninstall({
      ...baseOptions(m),
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 1, socketFingerprint: socket }),
      purgeData: false,
    });
    let probeCalls = 0;
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => {
        probeCalls += 1;
        // First call is the locked re-inspect (still the owned instance); the replacement lands just before
        // the stop executes, so the execution-time fingerprint re-check must catch it.
        return {
          binaryAvailable: true,
          running: true,
          loadedThreadCount: 1,
          socketFingerprint: probeCalls === 1 ? socket : { dev: 51, ino: 424242, mtimeMs: 1752710000000 },
        };
      },
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('a daemon replaced inside the locked window is preserved at execution, never stopped',
      uninstalled.exitCode === 4 && uninstalled.remaining?.includes('codex-daemon-preserved') === true
        && stopCalls.length === 0);
  }

  // A running daemon without ownership evidence is never stopped; uninstall completes and leaves it running.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: 3 }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('unowned running codex daemon plans no stop, advises it is left running, and still completes',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 0
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-preexisting-preserved').length === 1
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-sessions-disconnect').length === 0
        && uninstalled.exitCode === 0 && stopCalls.length === 0);
  }

  // A missing codex binary preserves an owned daemon with a warning and never fails the uninstall.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z' }, m.home);
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: false, running: false, loadedThreadCount: 0 }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('a missing codex binary preserves the owned daemon with a warning and does not fail uninstall',
      plan.actions.filter((action) => action.id === 'codex-daemon.stop').length === 0
        && plan.advisories.filter((item) => item.detailCode === 'codex-daemon-preserved').length === 1
        && uninstalled.exitCode === 0 && stopCalls.length === 0);
  }

  // A live-session count that changes between confirmation and the locked re-inspect is not a plan change.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const socket = { dev: 51, ino: 90210, mtimeMs: 1752700000000 };
    setCodexDaemonOwnership({ startedByBroker: true, recordedAt: '2026-07-17T00:00:00.000Z', socket }, m.home);
    let sessionCount = 2;
    const stopCalls: number[] = [];
    const codexOptions = {
      codexDaemonProbe: async (): Promise<CodexDaemonStatus> => ({ binaryAvailable: true, running: true, loadedThreadCount: sessionCount, socketFingerprint: socket }),
      codexDaemonStop: async (timeoutMs: number) => { stopCalls.push(timeoutMs); },
    };
    const plan = await inspectUninstall({ ...baseOptions(m), ...codexOptions, purgeData: false });
    sessionCount = 0; // a session finished between confirmation and execution
    const uninstalled = await runUninstall({
      ...baseOptions(m), ...codexOptions, confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false, expectedPlan: plan,
    });
    check('a volatile live-session count does not spuriously invalidate the confirmed uninstall plan',
      uninstalled.detailCode !== 'uninstall-plan-changed' && uninstalled.exitCode === 0
        && stopCalls.length === 1);
  }

  // ...but a Claude legacy-hook COUNT change (structural, inside the repair action summary) between
  // confirmation and the locked re-inspect IS a plan change and must block the confirmed repair.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const hooks = (count: number) => ({
      hooks: {
        PreToolUse: Array.from({ length: count }, () => ({ hooks: [{ type: 'command', command: 'bun cosyncing-hook.ts request' }] })),
      },
    });
    atomicWriteOwnerOnly(m.claudeSettings, `${JSON.stringify(hooks(2), null, 2)}\n`, { mode: 0o600 });
    const plan = await inspectRepair(baseOptions(m));
    atomicWriteOwnerOnly(m.claudeSettings, `${JSON.stringify(hooks(3), null, 2)}\n`, { mode: 0o600 });
    const repaired = await runRepair({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: true, expectedPlan: plan,
    });
    check('a changed Claude legacy-hook entry count invalidates the confirmed repair plan',
      plan.actions.some((action) => action.id === 'claude-hooks.remove-legacy' && action.summary.includes('2 marker-owned'))
        && repaired.detailCode === 'repair-plan-changed'
        && JSON.stringify(readFileSync(m.claudeSettings, 'utf8')).split('cosyncing-hook').length - 1 === 3);
  }

  // A recorded PATH-file edit is restored only when both current and backup hashes still match.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const shellFile = join(m.userHome, '.profile');
    const original = 'export KEEP_ME=1\n';
    const installed = `${original}export PATH="${m.home}/bin:$PATH"\n`;
    const backup = join(m.home, 'backups', 'path', 'profile.before');
    atomicWriteOwnerOnly(shellFile, installed, { mode: 0o600 });
    atomicWriteOwnerOnly(backup, original, { mode: 0o600 });
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    inspection.state.resources.push({
      id: 'shell-path-profile', kind: 'path-entry', target: shellFile,
      ownership: {
        proof: 'package-hash', installedSha256: hash(installed), originalSha256: hash(original), backupPath: backup,
      },
    });
    writeInstallState(inspection.state, m.home);
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall restores a verified PATH-file backup and preserves unrelated shell content',
      uninstalled.exitCode === 0 && readFileSync(shellFile, 'utf8') === original);
  }

  // A symlinked PATH backup is never followed, even when the receipt hashes look valid.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const shellFile = join(m.userHome, '.profile');
    const original = 'export KEEP_ME=1\n';
    const installed = `${original}export PATH="${m.home}/bin:$PATH"\n`;
    const backup = join(m.home, 'backups', 'path', 'profile.before');
    const outside = join(m.userHome, 'outside-profile');
    atomicWriteOwnerOnly(shellFile, installed, { mode: 0o600 });
    atomicWriteOwnerOnly(outside, original, { mode: 0o600 });
    mkdirSync(join(m.home, 'backups', 'path'), { recursive: true });
    symlinkSync(outside, backup);
    const inspection = inspectInstallState(m.home);
    if (!inspection.committed) throw new Error('fixture install missing');
    inspection.state.resources.push({
      id: 'shell-path-profile', kind: 'path-entry', target: shellFile,
      ownership: {
        proof: 'package-hash', installedSha256: hash(installed), originalSha256: hash(original), backupPath: backup,
      },
    });
    writeInstallState(inspection.state, m.home);
    const uninstalled = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: false, purgeConfirmed: false,
    });
    check('uninstall refuses a symlinked PATH backup and preserves the edited file',
      uninstalled.exitCode === 4 && readFileSync(shellFile, 'utf8') === installed
        && readFileSync(outside, 'utf8') === original);
  }

  // Purge is a distinct confirmation and enumerates/removes both roots only after owned cleanup succeeds.
  {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    atomicWriteOwnerOnly(join(m.cache, 'artifact'), 'private');
    const skills = installAgentSkills(m);
    const refused = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: true, purgeConfirmed: false,
    });
    check('purge-data requires separate confirmation before any mutation', refused.exitCode === 2 && existsSync(m.binary), `${refused.exitCode}/${refused.detailCode}/binary=${existsSync(m.binary)}`);
    let stateRootPresentAtRelease: boolean | undefined;
    const purged = await runUninstall({
      ...baseOptions(m), confirmed: true, allowLegacyIntegrations: false,
      purgeData: true, purgeConfirmed: true,
      acquireLock: () => ({
        path: join(m.home, 'installation.lock'),
        recoveredStaleLock: false,
        release() { stateRootPresentAtRelease = existsSync(m.home); },
      }),
    });
    check('confirmed purge holds the mutation lock while removing both exact durable roots',
      purged.exitCode === 0 && !existsSync(m.home) && !existsSync(m.cache)
        && stateRootPresentAtRelease === false);
    check('purge still removes every owned integration outside the purged roots',
      skills.every((target) => !existsSync(target.path) && !existsSync(dirname(target.path))),
      skills.map((target) => `${existsSync(target.path)}/${existsSync(dirname(target.path))}`).join(','));
  }

  // Signed-manifest upgrade matrix.
  //
  // The self-check payload is every field `version --json` actually prints, not just the four the switch
  // fence compares. A versioned service root is keyed on the candidate's own build terms, and a fixture
  // that omitted them would be testing a stdout no real cosyncing produces.
  const CANDIDATE_SELF_CHECK = Object.freeze({
    version: '2.0.0',
    commit: '2222222',
    buildDate: '2026-07-17T12:00:00.000Z',
    target: 'linux-x64',
    distribution: 'native',
    packaged: true,
    dirty: false,
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyId = 'fixture-ed25519';
  const publicPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const candidate = Buffer.from('candidate-binary-v2');
  const artifact: ReleaseArtifact = {
    name: 'cosyncing-linux-x64', target: 'linux-x64', platform: 'linux', arch: 'x64',
    size: candidate.byteLength, sha256: hash(candidate),
    url: 'https://releases.example/cosyncing-linux-x64',
    provenanceUrl: 'https://releases.example/cosyncing-linux-x64.intoto.jsonl',
  };
  const signedManifest = (override: Partial<ReleaseArtifact> = {}): ReleaseManifest => releaseManifestForTests({
    version: '2.0.0', sourceCommit: '2222222', publishedAt: '2026-07-17T12:00:00.000Z',
    artifact: { ...artifact, ...override }, keyId,
    sign: (payload) => sign(null, payload, privateKey),
  });
  const upgradeEnvironment = (m: Machine) => isolatedBrokerFixtureEnvironment(m.root, { overrides: {
      HOME: m.userHome, USERPROFILE: m.userHome, COSYNCING_HOME: m.home, COSYNCING_CACHE_DIR: m.cache,
  } });
  const upgradeMachine = () => {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const env = upgradeEnvironment(m);
    let active = true;
    let startFails = false;
    const service: UpgradeServiceController = {
      async inspect() { return { active }; },
      async stop() { active = false; },
      async start() { if (startFails) throw new Error('fixture start failure'); active = true; },
    };
    return { m, env, service, active: () => active, failStart: () => { startFails = true; } };
  };
  const fetcher = (manifest: ReleaseManifest, artifactBytes = candidate): typeof fetch =>
    (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        const body = JSON.stringify(manifest);
        return new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });
      }
      return new Response(artifactBytes, { status: 200, headers: { 'content-length': String(artifactBytes.byteLength) } });
    }) as typeof fetch;
  const upgradeOptions = (fixture: ReturnType<typeof upgradeMachine>, manifest = signedManifest()) => ({
    env: fixture.env,
    home: fixture.m.home,
    cacheRoot: fixture.m.cache,
    buildInfo: BUILD,
    executablePath: fixture.m.binary,
    manifestUrl: 'https://releases.example/manifest.json',
    trustedKeys: { [keyId]: publicPem },
    fetch: fetcher(manifest),
    runBinary: async () => ({ status: 'ok' as const, exitCode: 0, stdout: JSON.stringify(CANDIDATE_SELF_CHECK), stderr: '' }),
    service: fixture.service,
    verifyBrokerVersion: async () => true,
    healthAttempts: 1,
    sleep: async () => undefined,
  });

  {
    const fixture = (() => {
      const m = machine(); cleanup.push(m.root);
      let active = true;
      const service: UpgradeServiceController = {
        async inspect() { return { active }; },
        async stop() { active = false; },
        async start() { active = true; },
      };
      return { m, env: upgradeEnvironment(m), service, active: () => active, failStart() {} };
    })();
    const rejected = await runUpgrade(upgradeOptions(fixture));
    check('upgrade requires a measured installed-binary receipt before downloading',
      rejected.detailCode === 'installed-binary-receipt-invalid'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active());
  }

  {
    const fixture = upgradeMachine();
    const upgraded = await runUpgrade(upgradeOptions(fixture));
    const state = inspectInstallState(fixture.m.home);
    check('signed upgrade verifies, self-checks, switches, health-checks, and preserves the previous binary',
      upgraded.exitCode === 0 && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && readFileSync(join(fixture.m.home, 'bin', 'cosyncing.previous'), 'utf8') === 'old-binary-v1'
        && state.committed && (state.state.installer as any)?.version === '2.0.0');
  }
  for (const mirror of ['down', 'behind'] as const) {
    // The official channel is read from the download mirror first. A mirror that is down, or that still
    // serves a release older than the running build, answers nothing: the URL asked for still decides, and
    // a lagging copy can never turn an upgrade into a refused downgrade.
    const fixture = upgradeMachine();
    const seen: string[] = [];
    const served = fetcher(signedManifest());
    const older = releaseManifestForTests({
      version: '0.0.1', sourceCommit: '1111111', publishedAt: '2026-07-01T00:00:00.000Z', artifact, keyId,
      sign: (payload) => sign(null, payload, privateKey),
    });
    const channel = 'https://github.com/cosyncing/cosyncing/releases/latest/download/release-manifest.json';
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), manifestUrl: channel,
      fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        seen.push(String(input));
        if (!String(input).startsWith('https://dl.cosyncing.com/')) return served(input, init);
        return mirror === 'down' ? new Response('unavailable', { status: 503 }) : Response.json(older);
      }) as typeof fetch });
    check(`the official channel is asked of the mirror first, then GitHub (mirror ${mirror})`,
      upgraded.exitCode === 0 && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && seen[0] === 'https://dl.cosyncing.com/latest/release-manifest.json' && seen[1] === channel,
      JSON.stringify({ status: upgraded.status, detailCode: upgraded.detailCode, seen }));
  }
  // The Claude mod is a COPY that Claude loads in place, written from the marketplace embedded in
  // whichever build last ran setup. An upgrade that swaps only the binary therefore leaves every open
  // Claude terminal running the OLD mod while the broker is new. The new binary is asked to refresh the
  // copy; the old one cannot, because the marketplace embedded in it IS the old mod. (Review U2.)
  const claudeModCopy = (home: string) => {
    mkdirSync(join(home, 'claude-mod', 'marketplace'), { recursive: true });
    writeSetupState({ ...readSetupState(home), claudeModRequested: true }, home);
  };
  {
    const fixture = upgradeMachine();
    claudeModCopy(fixture.m.home);
    const launches: string[][] = [];
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async (_executable, args) => {
        launches.push([...args]);
        const refresh = args.includes('claude-mod');
        return {
          status: 'ok' as const, exitCode: 0, stderr: '',
          stdout: refresh
            ? JSON.stringify({ status: 'refreshed', detailCode: 'claude-mod-refreshed', summary: 'fixture' })
            : JSON.stringify(CANDIDATE_SELF_CHECK),
        };
      },
    });
    const refresh = launches.find((args) => args.includes('claude-mod'));
    check('an upgrade with a Claude mod delegates the refresh to the newly installed binary',
      upgraded.exitCode === 0 && upgraded.claudeMod?.status === 'refreshed'
        && refresh?.join(' ') === `claude-mod refresh --json --home ${fixture.m.home}`
        && upgraded.summary.includes('Claude mod was refreshed'),
      `${upgraded.detailCode}/${JSON.stringify(launches)}/${upgraded.summary}`);
    // The child is spawned with a minimal environment, so a state home the parent resolved from
    // COSYNCING_HOME has to travel as an argument or the refresh lands in the wrong home.
    check('the delegated refresh names the state home it was asked to refresh',
      refresh?.[refresh.indexOf('--home') + 1] === fixture.m.home, JSON.stringify(refresh));
  }
  {
    const fixture = upgradeMachine();
    claudeModCopy(fixture.m.home);
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async (_executable, args) => args.includes('claude-mod')
        ? { status: 'timeout' as const, stdout: '', stderr: 'fixture timeout' }
        : { status: 'ok' as const, exitCode: 0, stdout: JSON.stringify(CANDIDATE_SELF_CHECK), stderr: '' },
    });
    check('a Claude mod that could not be refreshed is a note on a complete upgrade, not a rollback',
      upgraded.exitCode === 0 && upgraded.status === 'complete'
        && upgraded.detailCode === 'upgrade-complete'
        && upgraded.claudeMod?.status === 'failed'
        && upgraded.claudeMod.detailCode === 'claude-mod-refresh-timeout'
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && upgraded.summary.includes('run cosy doctor, then cosy setup'),
      `${upgraded.exitCode}/${upgraded.detailCode}/${JSON.stringify(upgraded.claudeMod)}`);
  }
  {
    const fixture = upgradeMachine();
    const launches: string[][] = [];
    writeSetupState({ ...readSetupState(fixture.m.home), claudeModRequested: true }, fixture.m.home);
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async (_executable, args) => {
        launches.push([...args]);
        return { status: 'ok' as const, exitCode: 0, stdout: JSON.stringify(CANDIDATE_SELF_CHECK), stderr: '' };
      },
    });
    check('PR4 an upgrade with no copy delegates the ownership decision and reports its result',
      upgraded.exitCode === 0 && upgraded.claudeMod !== undefined
        && launches.some((args) => args.includes('claude-mod'))
        && upgraded.summary.includes('Claude mod'),
      `${JSON.stringify(launches)}/${upgraded.summary}`);
  }

  {
    const m = machine(); cleanup.push(m.root);
    writeSetupState({ ...readSetupState(m.home), claudeModRequested: true }, m.home);
    let claudeCalls = 0;
    const refreshed = await refreshClaudeMod({
      buildInfo: BUILD,
      home: m.home,
      context: { ...m.context, platform: 'win32' },
      claudePolicyRoots: [],
      runClaudeMod: async () => {
        claudeCalls += 1;
        throw new Error('native Windows must not run Claude mod commands');
      },
    });
    check('native Windows skips Claude mod refresh without invoking Claude or retaining the mutation lock',
      refreshed.status === 'skipped'
        && refreshed.detailCode === 'claude-mod-refresh-skipped-native-windows'
        && claudeCalls === 0 && !existsSync(installationLockPath(m.home)),
      `${refreshed.status}/${refreshed.detailCode}/${claudeCalls}`);
  }

  for (const reason of ['disabled', 'unsupported', 'receipt-invalid']) {
    const fixture = upgradeMachine();
    writeSetupState({ ...readSetupState(fixture.m.home), claudeModRequested: true }, fixture.m.home);
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: async (_executable, args) => ({
      status: 'ok', stdout: JSON.stringify(args.includes('claude-mod')
        ? { status: 'skipped', detailCode: `claude-mod-refresh-skipped-${reason}` } : CANDIDATE_SELF_CHECK), stderr: '',
    }) });
    check(`PR4 skipped requested ${reason} is recorded with plain words`,
      upgraded.status === 'complete' && upgraded.claudeMod?.status === 'skipped'
        && upgraded.claudeMod.detailCode === `claude-mod-refresh-skipped-${reason}`
        && !upgraded.summary.includes('claude-mod-refresh-')
        && upgraded.summary.includes(reason === 'disabled' ? 'switched off in Claude' : 'cosy doctor'));
  }
  for (const [name, requested, reason] of [
    ['never requested', undefined, 'absent'], ['declined', false, 'declined'],
    ['Windows unavailable and never requested', undefined, 'native-windows'],
  ] as const) {
    const fixture = upgradeMachine();
    writeSetupState({ ...readSetupState(fixture.m.home), claudeModRequested: requested }, fixture.m.home);
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: async (_executable, args) => ({
      status: 'ok', stdout: JSON.stringify(args.includes('claude-mod')
        ? { status: 'skipped', detailCode: `claude-mod-refresh-skipped-${reason}` } : CANDIDATE_SELF_CHECK), stderr: '',
    }) });
    check(`PR4 ${name} leaves the update summary silent about the mod`,
      upgraded.status === 'complete' && !upgraded.summary.includes('Claude mod')
        && upgraded.claudeMod?.detailCode === `claude-mod-refresh-skipped-${reason}`);
  }
  {
    const fixture = upgradeMachine();
    writeSetupState({ ...readSetupState(fixture.m.home), claudeModRequested: true }, fixture.m.home);
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: async (_executable, args) => ({
      status: 'ok', stdout: JSON.stringify(args.includes('claude-mod')
        ? { status: 'installed', detailCode: 'claude-mod-installed' } : CANDIDATE_SELF_CHECK), stderr: '',
    }) });
    check('PR4 first mod installation is reported as installed in a complete update',
      upgraded.status === 'complete' && upgraded.claudeMod?.status === 'installed'
        && upgraded.summary.includes('Claude mod was installed') && !upgraded.summary.includes('claude-mod-installed'));
  }

  // `cosy update` closes by asking the INSTALLED build whether its broker is up and whether setup has anything
  // to refresh. The fake below answers as that build would: its own `doctor`, `start` and `status --readiness`.
  const installedChild = (answers: {
    start?: Record<string, unknown>; ready?: boolean; doctor?: object[]; bridge?: Record<string, unknown>;
  } = {}) => {
    const launches: Array<{ verb: string | undefined; env: Readonly<Record<string, string>> | undefined }> = [];
    const reply = (value: unknown, exitCode = 0) => ({
      status: exitCode === 0 ? 'ok' as const : 'error' as const, exitCode, stdout: JSON.stringify(value), stderr: '',
    });
    const runBinary = async (_executable: string, args: readonly string[], _timeoutMs?: number,
      env?: Readonly<Record<string, string>>) => {
      const verb = args.find((arg) => ['version', 'claude-mod', 'bridge', 'doctor', 'start', 'status'].includes(arg));
      launches.push({ verb, env });
      if (verb === 'bridge') {
        // The shape `bridge refresh --json` prints, with its exit status: 0 unless refused or failed.
        const bridge = answers.bridge ?? { status: 'refreshed', detailCode: 'bridge-refreshed',
          summary: 'Refreshed the cosyncing Pi bridge to 2.0.0.', refreshed: ['pi-bridge'] };
        return reply(bridge, ['refreshed', 'current', 'skipped'].includes(String(bridge.status)) ? 0 : 1);
      }
      if (verb === 'doctor') {
        // Doctor exits 1 whenever any check fails, so a real report arrives with a failing exit status.
        return reply({ schemaVersion: 1, product: 'cosyncing', version: '2.0.0', effects: 'forbidden', ok: false,
          sections: [{ id: 'state', title: 'State', checks: answers.doctor ?? [] }] }, 1);
      }
      if (verb === 'start') {
        const start = answers.start ?? { schemaVersion: 1, status: 'complete', exitCode: 0,
          detailCode: 'service-start-complete', summary: 'cosyncing service is active.' };
        return reply(start, typeof start.exitCode === 'number' ? start.exitCode : 0);
      }
      if (verb === 'status') {
        const ready = answers.ready ?? true;
        return reply({ schemaVersion: 1, product: 'cosyncing', ok: ready, detailCodes: ready ? [] : ['internal-endpoint-unreachable'] },
          ready ? 0 : 1);
      }
      return reply(CANDIDATE_SELF_CHECK);
    };
    return { runBinary, launches, verbs: () => launches.map((launch) => launch.verb) };
  };
  const childEnv = { HOME: '/fixture/home', PATH: '/fixture/agents/bin:/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000' };
  {
    const fixture = upgradeMachine();
    await fixture.service.stop();
    const child = installedChild();
    const steps: string[] = [];
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture), runBinary: child.runBinary, env: childEnv,
      progress: (event) => steps.push(event.step),
    });
    check('an update that finds the service stopped starts it through the installed build and confirms it answers',
      upgraded.status === 'complete' && upgraded.exitCode === 0 && upgraded.brokerCheck?.status === 'started'
        && JSON.stringify(child.verbs()) === JSON.stringify(['version', 'claude-mod', 'start', 'status', 'doctor'])
        // The raw controller has no drift gate; the installed build's own `start` does.
        && !fixture.active(),
      `${upgraded.brokerCheck?.status}/${JSON.stringify(child.verbs())}`);
    // `start` refuses an environment that differs from the calling shell's, so the child must see the
    // operator's environment rather than the self-check's HOME and PATH.
    check('the start and readiness children run with the operator\'s own environment',
      child.launches.filter((launch) => launch.verb === 'start' || launch.verb === 'status')
        .every((launch) => JSON.stringify(launch.env) === JSON.stringify(childEnv)),
      JSON.stringify(child.launches));
    check('the update says what it is waiting on at each long step, in order',
      JSON.stringify(steps) === JSON.stringify(['downloading', 'checking-service', 'starting-service', 'waiting-for-broker', 'checking-setup']),
      JSON.stringify(steps));
    check('a broker the update started is reported in green',
      renderPostUpgradeChecks(upgraded, cliPaint(true))[0]
        === '\u001b[32mThe broker service was stopped, so it was started: cosyncing 2.0.0 is answering at http://127.0.0.1:7734.\u001b[0m',
      JSON.stringify(renderPostUpgradeChecks(upgraded, cliPaint(true))));
    // Someone who set up in Chinese reads the same run in Chinese: the summary as a whole, then the broker.
    const chineseSummary = translateUpgradeTextToChinese(upgraded.summary);
    check('the same update reads in Chinese, summary and broker line alike',
      chineseSummary?.startsWith('已将 cosyncing 从 1.0.0 更新到 2.0.0。') === true
        && JSON.stringify(renderPostUpgradeChecks(upgraded, cliPaint(false), 'zh-Hans'))
          === JSON.stringify(['broker 服务之前已停止，因此已将其启动：cosyncing 2.0.0 正在 http://127.0.0.1:7734 响应。']),
      `${upgraded.summary} => ${chineseSummary} / ${JSON.stringify(renderPostUpgradeChecks(upgraded, cliPaint(false), 'zh-Hans'))}`);
  }
  {
    const fixture = upgradeMachine();
    const child = installedChild();
    const steps: string[] = [];
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: child.runBinary, progress: (event) => steps.push(event.step) });
    check('after a restart the transaction health-checked, the update reports ready without starting or polling again',
      upgraded.brokerCheck?.status === 'ready' && fixture.active()
        && JSON.stringify(child.verbs()) === JSON.stringify(['version', 'claude-mod', 'doctor'])
        && JSON.stringify(steps) === JSON.stringify(['downloading', 'restarting', 'verifying', 'checking-setup']),
      `${upgraded.brokerCheck?.status}/${JSON.stringify(child.verbs())}/${JSON.stringify(steps)}`);
  }
  for (const answer of ['retired', 'failed'] as const) {
    // Only a ledger naming the macOS update bridge spawns its refresh or retirement, through the NEW build
    // after the commit; the bridge's own answer is recorded and never changes a committed upgrade.
    const fixture = upgradeMachine();
    const install = inspectInstallState(fixture.m.home);
    if (!install.committed) throw new Error('fixture install missing');
    install.state.resources.push({ id: 'desktop-update-helper', kind: 'other', target: join(fixture.m.home, 'updates', 'helper'),
      ownership: { proof: 'receipt', installedSha256: 'a'.repeat(64), marker: 'cosyncing:desktop-helper:v1' } });
    writeInstallState(install.state, fixture.m.home);
    const child = installedChild();
    const helperLaunches: Array<{ args: readonly string[]; env: Readonly<Record<string, string>> | undefined }> = [];
    const runBinary = async (executable: string, args: readonly string[], timeoutMs?: number,
      env?: Readonly<Record<string, string>>) => {
      if (!args.includes('client-update')) return child.runBinary(executable, args, timeoutMs, env);
      helperLaunches.push({ args, env });
      return answer === 'retired'
        ? { status: 'ok' as const, exitCode: 0, stderr: '',
          stdout: JSON.stringify({ ok: true, status: 'retired', detailCode: 'desktop-update-bridge-retired' }) }
        : { status: 'error' as const, exitCode: 1, stderr: '',
          stdout: JSON.stringify({ ok: false, status: 'failed', detailCode: 'desktop-update-helper-refresh-failed' }) };
    };
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary });
    check(`an owned macOS update bridge is handed to the new build after the commit (${answer})`,
      upgraded.status === 'complete' && upgraded.exitCode === 0
        && upgraded.desktopBridge?.status === answer
        && upgraded.desktopBridge.detailCode === (answer === 'retired'
          ? 'desktop-update-bridge-retired' : 'desktop-update-helper-refresh-failed')
        && helperLaunches.length === 1
        && helperLaunches[0]!.args.slice(-2).join(' ') === 'client-update refresh-helper'
        && helperLaunches[0]!.env?.COSYNCING_HOME === fixture.m.home
        && upgraded.summary.includes('cosy update still updates the desktop app') === (answer === 'failed'),
      JSON.stringify({ status: upgraded.status, desktopBridge: upgraded.desktopBridge, helperLaunches, summary: upgraded.summary }));
  }
  {
    // Rerunning update is what an operator does when the broker is down, and "already current" used to
    // return before looking at the service at all.
    const fixture = upgradeMachine();
    await fixture.service.stop();
    const child = installedChild();
    const current = releaseManifestForTests({
      version: BUILD.version, sourceCommit: BUILD.commit, publishedAt: '2026-07-17T00:00:00.000Z', artifact, keyId,
      sign: (payload) => sign(null, payload, privateKey),
    });
    const rerun = await runUpgrade({ ...upgradeOptions(fixture, current), runBinary: child.runBinary });
    check('an already-current update still starts a stopped broker instead of returning before looking',
      rerun.status === 'already-current' && rerun.exitCode === 0 && rerun.brokerCheck?.status === 'started'
        && JSON.stringify(child.verbs()) === JSON.stringify(['start', 'status', 'doctor']),
      `${rerun.status}/${rerun.detailCode}/${rerun.brokerCheck?.status}/${JSON.stringify(child.verbs())}`);
  }
  {
    const fixture = upgradeMachine();
    await fixture.service.stop();
    const child = installedChild({ start: { schemaVersion: 1, status: 'blocked', exitCode: 1, detailCode: 'service-repair-required',
      summary: 'The owned service cannot be used because its definition is drifted; run cosyncing repair.' } });
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: child.runBinary });
    check('a start the installed build refuses is passed on in red with its own remedy, and nothing waits on it',
      upgraded.status === 'complete' && upgraded.exitCode === 0
        && upgraded.brokerCheck?.status === 'start-refused' && upgraded.brokerCheck.detailCode === 'service-repair-required'
        && renderPostUpgradeChecks(upgraded, cliPaint(true))[0]
          === '\u001b[31mThe broker service is stopped and was not started. The owned service cannot be used because its definition is drifted; run cosyncing repair.\u001b[0m'
        && !child.verbs().includes('status'),
      `${upgraded.brokerCheck?.status}/${JSON.stringify(renderPostUpgradeChecks(upgraded, cliPaint(true)))}`);
    // The refusal is the installed build's own sentence, which this build has no Chinese for: the line stays
    // whole in English rather than half translated.
    check('a broker line carrying a sentence this build cannot translate stays wholly English in a Chinese render',
      renderPostUpgradeChecks(upgraded, cliPaint(false), 'zh-Hans')[0]
        === 'The broker service is stopped and was not started. The owned service cannot be used because its definition is drifted; run cosyncing repair.',
      JSON.stringify(renderPostUpgradeChecks(upgraded, cliPaint(false), 'zh-Hans')));
    const silent = installedChild({ ready: false });
    const unanswered = await runUpgrade({ ...upgradeOptions(upgradeMachine()), runBinary: silent.runBinary,
      service: { inspect: async () => ({ active: false }), stop: async () => undefined, start: async () => undefined } });
    check('a broker that starts but never answers is a red start failure on a committed upgrade',
      unanswered.status === 'complete' && unanswered.brokerCheck?.status === 'start-failed'
        && unanswered.brokerCheck.detailCode === 'broker-check-not-answering',
      `${unanswered.brokerCheck?.status}/${unanswered.brokerCheck?.detailCode}`);
  }
  {
    const fixture = upgradeMachine();
    await fixture.service.stop();
    const child = installedChild();
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), runBinary: child.runBinary,
      service: { ...fixture.service, inspect: async () => ({ active: false, enabled: false }) } });
    check('a disabled service is the operator\'s choice: the update reports it and leaves it stopped',
      upgraded.brokerCheck?.status === 'disabled' && !child.verbs().includes('start') && !fixture.active()
        && renderPostUpgradeChecks(upgraded, cliPaint(true))[0]?.startsWith('\u001b[33m') === true,
      `${upgraded.brokerCheck?.status}/${JSON.stringify(child.verbs())}`);
  }
  {
    // The notice is not keyed on how big the version jump was: it lists what the installed build's own
    // doctor finds behind, and nothing doctor reports for other reasons.
    const stale = { id: 'pi.bridge', status: 'warn', detailCode: 'bridge-owned-stale',
      summary: 'The installed Pi bridge is a receipt-proven older packaged version.',
      remediation: { command: 'cosyncing setup', message: 'Run setup or repair to refresh the package-owned Pi bridge.' } };
    const unrelated = { id: 'opencode.server', status: 'warn', detailCode: 'server-not-running',
      summary: 'No OpenCode server is running.', remediation: { command: 'cosyncing setup', message: 'Start it.' } };
    const passing = { id: 'state.agent-skill.agents', status: 'pass', detailCode: 'agent-skill-current', summary: 'Current.' };
    const child = installedChild({ doctor: [stale, unrelated, passing] });
    const upgraded = await runUpgrade({ ...upgradeOptions(upgradeMachine()), runBinary: child.runBinary });
    const lines = renderPostUpgradeChecks(upgraded, cliPaint(true));
    check('the setup notice comes from the installed build\'s doctor and names only what the update left behind',
      upgraded.setupCheck?.status === 'recommended'
        && JSON.stringify(upgraded.setupCheck.items.map((item) => item.detailCode)) === JSON.stringify(['bridge-owned-stale'])
        && lines[1] === '\u001b[33mSetup recommended: this update left these out of date.\u001b[0m'
        && lines[2] === '  - The installed Pi bridge is a receipt-proven older packaged version. Run \u001b[33mcosyncing setup\u001b[0m.'
        && lines.length === 3,
      JSON.stringify(lines));
    const chinese = renderPostUpgradeChecks(upgraded, cliPaint(false), 'zh-Hans');
    check('the setup notice reads in Chinese, the installed doctor\'s own finding included',
      JSON.stringify(chinese) === JSON.stringify([
        'cosyncing 2.0.0 正在运行，并在 http://127.0.0.1:7734 响应。',
        '建议运行 setup：此次更新后，以下内容已过期。',
        '  - 已安装的 Pi bridge 是由收据证明归属的旧版发行包副本。请运行 cosyncing setup。',
      ]),
      JSON.stringify(chinese));
    const clean = installedChild({ doctor: [unrelated, passing] });
    const quiet = await runUpgrade({ ...upgradeOptions(upgradeMachine()), runBinary: clean.runBinary });
    check('no setup notice when nothing setup installed is out of date, whatever else doctor reports',
      quiet.setupCheck?.status === 'current'
        && JSON.stringify(renderPostUpgradeChecks(quiet, cliPaint(false)))
          === JSON.stringify(['cosyncing 2.0.0 is running and answering at http://127.0.0.1:7734.']),
      JSON.stringify(renderPostUpgradeChecks(quiet, cliPaint(false))));
  }
  {
    // A ledger that names a bridge: the update asks the installed build's `bridge refresh` -- after the mod,
    // before the doctor that decides the setup notice -- with the operator's environment, which is what
    // decides the agent directory the bridge lives in.
    const withPiBridgeReceipt = (fixture: ReturnType<typeof upgradeMachine>) => {
      const install = inspectInstallState(fixture.m.home);
      if (!install.committed) throw new Error('upgrade fixture is not committed');
      writeInstallState({ ...install.state, resources: [...install.state.resources, {
        id: 'pi-bridge',
        kind: 'agent-integration',
        target: join(fixture.m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts'),
        ownership: { proof: 'package-hash', installedSha256: hash('a bridge an older build installed') },
      }] }, fixture.m.home);
      return fixture;
    };
    const child = installedChild();
    const steps: string[] = [];
    const upgraded = await runUpgrade({
      ...upgradeOptions(withPiBridgeReceipt(upgradeMachine())), runBinary: child.runBinary, env: childEnv,
      progress: (event) => steps.push(event.step),
    });
    const bridgeLaunch = child.launches.find((launch) => launch.verb === 'bridge');
    check('an update refreshes receipt-owned bridges through the installed build before its doctor runs',
      upgraded.status === 'complete' && upgraded.exitCode === 0
        && upgraded.bridges?.status === 'refreshed' && upgraded.bridges.detailCode === 'bridge-refreshed'
        && JSON.stringify(child.verbs()) === JSON.stringify(['version', 'claude-mod', 'bridge', 'doctor'])
        && JSON.stringify(steps)
          === JSON.stringify(['downloading', 'restarting', 'verifying', 'refreshing-bridges', 'checking-setup'])
        && JSON.stringify(bridgeLaunch?.env) === JSON.stringify(childEnv),
      `${JSON.stringify(upgraded.bridges)}/${JSON.stringify(child.verbs())}/${JSON.stringify(steps)}`);
    check('the update says an open terminal keeps the old bridge until it is restarted or reloaded',
      upgraded.summary.endsWith(' The cosyncing Pi bridge was refreshed to 2.0.0; restart or /reload open Pi terminals to load it.')
        && translateUpgradeTextToChinese(upgraded.summary)
          ?.endsWith('cosyncing 的 Pi bridge 已更新到 2.0.0；请重启已打开的 Pi 终端，或在其中运行 /reload 来加载新版本。') === true,
      `${upgraded.summary} => ${translateUpgradeTextToChinese(upgraded.summary)}`);
    // The fallback is the notice that existed before: a refresh the installed build refuses leaves the bridge
    // stale, and that build's doctor names it under "Setup recommended".
    const stale = { id: 'pi.bridge-asset', status: 'warn', detailCode: 'bridge-owned-stale',
      summary: 'The installed Pi bridge is a receipt-proven older packaged version.',
      remediation: { command: 'cosyncing setup', message: 'Run setup or repair to refresh the package-owned Pi bridge.' } };
    const refusing = installedChild({
      bridge: { status: 'refused', detailCode: 'bridge-refresh-lock-unavailable',
        summary: 'Another installation mutation is active or the lock is unsafe; the Pi and omp bridges were not refreshed.',
        refreshed: [] },
      doctor: [stale],
    });
    const refused = await runUpgrade({ ...upgradeOptions(withPiBridgeReceipt(upgradeMachine())), runBinary: refusing.runBinary });
    const lines = renderPostUpgradeChecks(refused, cliPaint(false));
    check('a bridge refresh the installed build refuses never fails the update, and the setup notice still names it',
      refused.status === 'complete' && refused.exitCode === 0
        && refused.bridges?.status === 'failed' && refused.bridges.detailCode === 'bridge-refresh-lock-unavailable'
        && !refused.summary.includes('/reload')
        && refused.setupCheck?.status === 'recommended'
        && JSON.stringify(refused.setupCheck.items.map((item) => item.detailCode)) === JSON.stringify(['bridge-owned-stale'])
        && lines.includes('Setup recommended: this update left these out of date.'),
      `${JSON.stringify(refused.bridges)}/${JSON.stringify(lines)}`);
    const unreceipted = installedChild();
    const plain = await runUpgrade({ ...upgradeOptions(upgradeMachine()), runBinary: unreceipted.runBinary });
    check('a host whose ledger names no bridge spawns no bridge refresh and reports none',
      plain.status === 'complete' && plain.bridges === undefined && !unreceipted.verbs().includes('bridge'),
      JSON.stringify(unreceipted.verbs()));
  }

  if (process.platform === 'linux' || process.platform === 'darwin') {
    // SU1, SU2, SU4 through the REAL upgrade and a REAL child: the built CLI runs `claude-mod refresh` as a
    // separate process, takes the real installation lock the upgrade must already have released, and runs
    // a fake `claude` that records the environment it was given. Only the candidate binary is a stand-in,
    // because this fixture's candidate is a byte string; the refresh child is the bundle this tree builds.
    // The fake Claude is a POSIX shell script; native Windows uses the skip path covered above.
    const fixture = upgradeMachine();
    const home = fixture.m.home;
    const fake = fakeClaude(fixture.m.root, 'upgrade-refresh', '2.1.289');
    writeSetupState({ ...readSetupState(home), claudeModRequested: true }, home);
    const dir = claudeModMarketplaceDir(home);
    const socket = claudeModStampedSocketPath(home);
    const older = writeClaudeModMarketplace(dir, '0.6.0', socket);
    // A Pi bridge an older build installed, with the receipt that proves it. The real `bridge refresh` child
    // must replace it with the bytes this tree builds, taking the lock the mod child has just released.
    const piBridge = join(fixture.m.piAgentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
    const priorPiBridge = `${PI_BRIDGE_EMBEDDED_SOURCE}\n// prior packaged bridge comment\n`;
    atomicWriteOwnerOnly(piBridge, priorPiBridge, { mode: 0o600 });
    const install = inspectInstallState(home);
    if (!install.committed) throw new Error('upgrade fixture is not committed');
    writeInstallState({
      ...install.state,
      resources: [...install.state.resources, claudeModReceiptFor(dir, older.sha256, older.files), {
        id: 'pi-bridge',
        kind: 'agent-integration',
        target: piBridge,
        ownership: { proof: 'package-hash', installedSha256: hash(priorPiBridge) },
      }],
    }, home);
    // Claude's own two entries, written by the fake exactly as the vendor writes them.
    const claudeEnv = { CLAUDE_CONFIG_DIR: fake.configDir };
    Bun.spawnSync([fake.bin, 'plugin', 'marketplace', 'add', dir, '--json'], { env: claudeEnv });
    Bun.spawnSync([fake.bin, 'plugin', 'install', 'cosyncing-claude@cosyncing', '--json'], { env: claudeEnv });
    fake.reset();
    const bundle = join(fixture.m.root, 'built', 'cosyncing.js');
    const built = Bun.spawnSync([process.execPath, 'run', join(import.meta.dir, '../../../../../scripts/broker/build-broker-bundle.ts'),
      '--outfile', bundle, '--distribution', 'bootstrap-js'], { stdout: 'pipe', stderr: 'pipe' });
    const builtVersion = built.exitCode === 0
      ? (JSON.parse(Bun.spawnSync([process.execPath, bundle, 'version', '--json']).stdout.toString()) as { version: string }).version
      : 'unbuilt';
    const operatorEnv = {
      HOME: fixture.m.userHome,
      PATH: fake.binDir,
      USER: 'fixture-user',
      LANG: 'C.UTF-8',
      CLAUDE_CONFIG_DIR: fake.configDir,
      COSYNCING_HOME: home,
      COSYNCING_CACHE_DIR: fixture.m.cache,
      COSYNCING_CLAUDE_BIN: fake.bin,
      // Not on the allowlist: proof that the child gets the allowlist and nothing else.
      COSYNCING_TEST_SECRET: 'must-not-reach-claude',
    };
    const childEnvironments: Readonly<Record<string, string>>[] = [];
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture),
      env: operatorEnv,
      runBinary: async (executable, args, timeoutMs, env) => {
        if (!args.includes('claude-mod') && !args.includes('bridge')) {
          return { status: 'ok' as const, exitCode: 0, stdout: JSON.stringify(CANDIDATE_SELF_CHECK), stderr: '' };
        }
        if (args.includes('claude-mod')) childEnvironments.push(env ?? {});
        void executable;
        // The production runner, the environment the upgrade chose, and the built CLI.
        return defaultRunBinary(process.execPath, [bundle, ...args], timeoutMs, env);
      },
    });
    const copy = inspectClaudeModMarketplace(dir, builtVersion, { socketPath: socket });
    const after = inspectInstallState(home);
    const receipt = after.committed ? after.state.resources.find((resource) => resource.id === CLAUDE_MOD_RESOURCE_ID) : undefined;
    check('SU1 cosy update refreshes the mod through the new binary, after releasing its own lock',
      built.exitCode === 0 && upgraded.exitCode === 0 && upgraded.claudeMod?.status === 'refreshed'
        && copy.status === 'owned' && receipt?.ownership.installedSha256 === copy.actualSha256,
      `${built.exitCode} ${upgraded.detailCode} ${JSON.stringify(upgraded.claudeMod)} copy=${copy.status}`);
    const bridgeLedger = inspectInstallState(home);
    check('SU5 cosy update refreshes a receipt-owned stale Pi bridge through the new binary\'s own bytes',
      built.exitCode === 0 && upgraded.bridges?.status === 'refreshed'
        && readFileSync(piBridge, 'utf8') === PI_BRIDGE_EMBEDDED_SOURCE
        && bridgeLedger.committed
        && bridgeLedger.state.resources.some((resource) => resource.id === 'pi-bridge' && resource.target === piBridge
          && resource.ownership.installedSha256 === PI_BRIDGE_EMBEDDED_SHA256)
        && upgraded.summary.includes('restart or /reload open Pi terminals'),
      `${built.exitCode} ${JSON.stringify(upgraded.bridges)} bridge=${readFileSync(piBridge, 'utf8') === priorPiBridge ? 'unchanged' : 'changed'}`);
    check('SU2 the refresh child released its own lock: no lock file is left and the next mutation can start',
      !existsSync(installationLockPath(home)) && (() => {
        try {
          acquireInstallationLock({ command: 'setup', home }).release();
          return true;
        } catch {
          return false;
        }
      })());
    const seen = fake.environments();
    check('SU4 the refresh child hands claude the operator\'s Claude environment and nothing off the allowlist',
      seen.length >= 4 && seen.every((entry) => entry.CLAUDE_CONFIG_DIR === fake.configDir
        && entry.HOME === fixture.m.userHome
        && entry.COSYNCING_HOME === home
        && entry.COSYNCING_CLAUDE_BIN === fake.bin
        && entry.COSYNCING_TEST_SECRET === '<unset>')
        && fake.calls().length === 4,
      `${seen.length} ${JSON.stringify(seen[0])} ${fake.calls().join(' | ')}`);
    check('SU4 the upgrade spawned the refresh with the allowlisted environment, not its own',
      childEnvironments.length === 1 && childEnvironments[0]!.CLAUDE_CONFIG_DIR === fake.configDir
        && !('COSYNCING_TEST_SECRET' in childEnvironments[0]!),
      JSON.stringify(Object.keys(childEnvironments[0] ?? {})));
    const first = upgradeMachine();
    const firstClaude = fakeClaude(first.m.root, 'upgrade-first-install', '2.1.289');
    writeSetupState({ ...readSetupState(first.m.home), claudeModRequested: true }, first.m.home);
    const installed = await defaultRunBinary(process.execPath,
      [bundle, 'claude-mod', 'refresh', '--json', '--home', first.m.home], undefined,
      { HOME: first.m.userHome, PATH: firstClaude.binDir, COSYNCING_CLAUDE_BIN: firstClaude.bin,
        CLAUDE_CONFIG_DIR: firstClaude.configDir, COSYNCING_HOME: first.m.home });
    const installedOutcome = JSON.parse(installed.stdout);
    check('PR4 real CLI first installation exits successfully and reports installed',
      installed.status === 'ok' && installed.exitCode === 0 && installedOutcome.status === 'installed'
        && installedOutcome.summary.startsWith('Installed') && firstClaude.calls().length === 4,
      `${installed.status}/${installedOutcome.status}`);
  }

  {
    // Driven from the acquisition artifact, not the installed copy: an npm-installed launcher on PATH is the
    // normal way `cosyncing upgrade` is typed, and it is deliberately NOT byte-identical to the home copy
    // (it stays at its installed version while the home copy advances). The receipt alone names the target.
    const fixture = upgradeMachine();
    const npmBinary = join(fixture.m.userHome, 'npm-global', 'lib', 'node_modules', 'cosyncing', 'bin', 'cosyncing');
    mkdirSync(join(fixture.m.userHome, 'npm-global', 'lib', 'node_modules', 'cosyncing', 'bin'), { recursive: true });
    writeFileSync(npmBinary, 'npm-launcher-v0', { mode: 0o755 });
    const upgraded = await runUpgrade({ ...upgradeOptions(fixture), executablePath: npmBinary });
    check('upgrade invoked from the npm launcher still swaps the receipt-owned home copy',
      upgraded.exitCode === 0
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && readFileSync(npmBinary, 'utf8') === 'npm-launcher-v0',
      `${upgraded.exitCode}/${upgraded.detailCode}`);
  }
  // The installer-owned JavaScript distribution upgrades through the SAME signed channel as the compiled
  // one, taking a different artifact class out of the same manifest.
  {
    const webFixture = mkdtempSync(join(tmpdir(), 'cosyncing-web-sidecar-'));
    cleanup.push(webFixture);
    mkdirSync(join(webFixture, 'app', 'assets'), { recursive: true });
    writeFileSync(join(webFixture, 'app', 'index.html'), '<html><base href="/cosy/"></html>\n');
    writeFileSync(join(webFixture, 'app', 'assets', 'FontManifest.json'), '[]\n');
    // Nested, and deliberately group/world readable: a release archive is not written by this product, so
    // the tree it unpacks to is owner-only only if the sidecar install makes every node of it so.
    for (const [entry, mode] of [
      ['app', 0o755], ['app/assets', 0o755],
      ['app/index.html', 0o644], ['app/assets/FontManifest.json', 0o644],
    ] as const) {
      chmodSync(join(webFixture, ...entry.split('/')), mode);
    }
    const packed = Bun.spawnSync(
      ['tar', '-czf', join(webFixture, 'app.tar.gz'), '-C', webFixture, 'app'],
      { stdout: 'ignore', stderr: 'pipe' },
    );
    if (!packed.success) throw new Error(`web sidecar fixture could not be packed: ${packed.stderr.toString()}`);
    const sidecarBytes = Buffer.from(readFileSync(join(webFixture, 'app.tar.gz')));
    const jsBundle = Buffer.from('#!/usr/bin/env bun\n// candidate-bundle-v2\n');
    const webApp: ReleaseWebSidecar = {
      name: 'cosyncing-web-app.tar.gz',
      mount: '/cosy/',
      size: sidecarBytes.byteLength,
      sha256: hash(sidecarBytes),
      url: 'https://releases.example/cosyncing-web-app.tar.gz',
      buildId: '0'.repeat(16),
      cacheManifestSha256: '2'.repeat(64),
      mainDartSha256: '3'.repeat(64),
      directorySha256: '4'.repeat(64),
      fileCount: 2,
    };
    const jsApp: ReleaseJavaScriptApp = {
      name: 'cosyncing-app.js',
      target: 'universal',
      size: jsBundle.byteLength,
      sha256: hash(jsBundle),
      url: 'https://releases.example/cosyncing-app.js',
      provenanceUrl: 'https://releases.example/cosyncing-app.js.intoto.jsonl',
      minimumBunVersion: '1.3.14',
    };
    const jsManifest = (override: Partial<ReleaseJavaScriptApp> | null = {}): ReleaseManifest =>
      releaseManifestForTests({
        version: '2.0.0', sourceCommit: '2222222', publishedAt: '2026-07-17T12:00:00.000Z',
        ...(override === null ? { artifact } : {}), keyId,
        contract: { revision: 1, minimumClientRevision: 1, surfaceHash: 'fnv1a32:00000000' },
        webApp,
        ...(override === null ? {} : { jsApp: { ...jsApp, ...override } }),
        sign: (payload) => sign(null, payload, privateKey),
      });
    const jsFetcher = (manifest: ReleaseManifest, sidecar = sidecarBytes): typeof fetch =>
      (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) {
          const body = JSON.stringify(manifest);
          return new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });
        }
        const bytes = url.endsWith('.tar.gz') ? sidecar : jsBundle;
        return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
      }) as typeof fetch;
    const jsBuild = { ...BUILD, target: 'universal', distribution: 'bootstrap-js' as const };
    const runtimePath = join(tmpdir(), 'fixture-bun');
    const launches: Array<{ executable: string; args: readonly string[] }> = [];
    const jsUpgradeOptions = (
      fixture: ReturnType<typeof upgradeMachine>,
      manifest = jsManifest(),
      sidecar = sidecarBytes,
    ) => ({
      env: fixture.env,
      home: fixture.m.home,
      cacheRoot: fixture.m.cache,
      buildInfo: jsBuild,
      executablePath: fixture.m.binary,
      runtimePath,
      runtimeVersion: '1.3.14',
      manifestUrl: 'https://releases.example/manifest.json',
      trustedKeys: { [keyId]: publicPem },
      fetch: jsFetcher(manifest, sidecar),
      runBinary: async (executable: string, args: readonly string[]) => {
        launches.push({ executable, args });
        return {
          status: 'ok' as const,
          exitCode: 0,
          stdout: JSON.stringify({
            ...CANDIDATE_SELF_CHECK, target: 'universal', distribution: 'bootstrap-js',
          }),
          stderr: '',
        };
      },
      service: fixture.service,
      verifyBrokerVersion: async () => true,
      verifyWebVersion: async () => true,
      healthAttempts: 1,
      sleep: async () => undefined,
    });

    // A recorded proxy route rides along: update never re-reads the shell, so these lines must come through
    // every rewrite byte for byte. The POSIX spelling is lowercase, which the env parser once refused.
    const recordedProxy = 'http://fixture-user:fixture-secret@proxy.example:3128';
    const recordedNoProxy = 'corp.example,localhost,127.0.0.1,::1';
    const proxyNames = (backend: string) => backend === 'windows'
      ? { proxy: 'HTTPS_PROXY', noProxy: 'NO_PROXY' } : { proxy: 'https_proxy', noProxy: 'no_proxy' };
    const pinService = (fixture: ReturnType<typeof upgradeMachine>, pin: string, backend = 'systemd') => {
      const path = join(fixture.m.home, 'service', 'broker.env');
      const before = backend === 'windows'
        ? JSON.stringify({ schemaVersion: 1, variables: {
          COSYNCING_WEB_DIR: pin, KEEP_ME: 'unchanged', HTTPS_PROXY: recordedProxy, NO_PROXY: recordedNoProxy,
        } }) + '\n'
        : `COSYNCING_WEB_DIR=${JSON.stringify(pin)}\nKEEP_ME="unchanged"\n`
          + `https_proxy="${recordedProxy}"\nno_proxy="${recordedNoProxy}"\n`;
      atomicWriteOwnerOnly(path, before);
      const install = inspectInstallState(fixture.m.home);
      if (!install.committed) throw new Error('missing install');
      install.state.resources = install.state.resources.filter((entry) => entry.id !== 'service-environment');
      install.state.resources.push({ id: 'service-environment', kind: 'environment-file', target: path,
        ownership: { proof: backend === 'windows' ? 'receipt' : 'package-hash', installedSha256: hash(before) } });
      let plist: string | undefined;
      if (backend === 'launchd') {
        plist = join(fixture.m.home, 'service', 'broker.plist');
        const definition = `<plist><dict><key>EnvironmentVariables</key><dict><key>COSYNCING_WEB_DIR</key><string>${pin}</string><key>KEEP_ME</key><string>unchanged</string><key>https_proxy</key><string>${recordedProxy}</string></dict></dict></plist>`;
        atomicWriteOwnerOnly(plist, definition);
        install.state.resources.push({ id: 'service-launchd', kind: 'service', target: plist,
          ownership: { proof: 'package-hash', installedSha256: hash(definition) } });
      }
      writeInstallState(install.state, fixture.m.home);
      return { path, before, plist };
    };
    // The independent runner uses the already authenticated broker AND web
    // bytes. A revoked pairing, or one that lost `drive`, after staging must stop
    // before service disruption; the runner re-reads the pairing store from disk.
    for (const change of ['none', 'unpaired', 'drive-removed', 'legacy-review'] as const) {
      const fixture = upgradeMachine();
      const options = jsUpgradeOptions(fixture);
      const manifest = jsManifest();
      const install = inspectInstallState(fixture.m.home);
      if (!install.committed) throw new Error('missing fixture install');
      install.state.installationId = 'fixture-prepared-install';
      writeInstallState(install.state, fixture.m.home);
      const generation = Math.max(1, Math.floor(Date.parse(install.state.setup.committedAt) / 1000) || 1);
      const pairings = new TransportPairingRegistry({ home: fixture.m.home });
      const principal = { kind: 'peer' as const, id: 'fixture-phone', authGeneration: 1 };
      pairings.accept(pairings.createOffer().pairingId, {
        peerId: principal.id, peerToken: Buffer.alloc(32, 7).toString('base64url'),
        identityPublicKey: generateIdentityKeyPair().publicKey, exchangePublicKey: generateX25519KeyPair().publicKey,
      });
      const store = new UpdateOperationStore(join(fixture.m.home, 'updates'));
      const plan: import('@cosyncing/protocol').UpdatePlan = {
        schemaVersion: 1, planId: 'plan-prepared', releaseId: 'rel-2.0.0+2222222',
        installationId: install.state.installationId, installationGeneration: generation,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        components: [{ component: 'broker', from: { version: BUILD.version }, to: { version: '2.0.0' }, order: 0, impacts: [] }],
        order: ['broker'], requiredAcknowledgements: [], outstandingAcknowledgements: [], blockers: [],
        excluded: [], compatibility: null, updateManagementVersion: 1,
      };
      store.putPlan(plan, principal);
      const submission = store.submitJob({ planId: plan.planId, principal, idempotencyKey: 'prepared',
        installationId: plan.installationId, installationGeneration: generation });
      if (submission.status !== 'created') throw new Error('fixture submission failed');
      const job = submission.job;
      store.transition(job.jobId, principal, 'preparing', 'preparing');
      await stageUpgradeArtifacts({ stagingRoot: join(fixture.m.home, 'updates', 'staging'), jobId: job.jobId,
        candidate: verifyUpgradeCandidate({ value: manifest, buildInfo: jsBuild, trustedKeys: options.trustedKeys }),
        download: async (url) => new Uint8Array(await (await options.fetch(url)).arrayBuffer()) });
      store.transition(job.jobId, principal, 'ready', 'prepared');
      store.acceptApply(job.jobId, principal);
      store.transition(job.jobId, principal, 'applying', 'independent-runner');
      if (change === 'legacy-review') {
        // The same job as an older broker recorded it: the device, but not which pairing of it.
        for (const record of [join('plans', `${plan.planId}.json`), join('authority', `${job.jobId}.json`)]) {
          const path = join(fixture.m.home, 'updates', record);
          atomicWriteOwnerOnly(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')),
            principal: { kind: 'peer', id: principal.id } }));
        }
        let refusal: unknown;
        try { preparedUpgradeInput(fixture.m.home, job.jobId); } catch (error) { refusal = error; }
        check('a prepared peer review recorded before pairing generations needs a new review',
          refusal instanceof Error && refusal.message === 'update-plan-stale', String(refusal));
        continue;
      }
      const prepared = preparedUpgradeInput(fixture.m.home, job.jobId);
      let stops = 0;
      const stop = fixture.service.stop;
      fixture.service.stop = async () => { stops++; await stop(); };
      const upgraded = await runUpgrade({ ...options, ...prepared, components: ['broker'],
        runBinary: async (...args) => {
          const response = await options.runBinary(args[0], args[1]);
          if (change === 'unpaired') pairings.revoke(principal.id);
          if (change === 'drive-removed') {
            // Same pairing and generation, now read-only.
            const path = join(fixture.m.home, 'transport-peers.json');
            const stored = JSON.parse(readFileSync(path, 'utf8')) as { peers: Array<{ peerId: string; roles: string[] }> };
            for (const peer of stored.peers) {
              if (peer.peerId === principal.id) peer.roles = peer.roles.filter((role) => role !== 'drive');
            }
            atomicWriteOwnerOnly(path, JSON.stringify(stored));
          }
          return response;
        } });
      check(`prepared broker and web bytes ${change === 'none' ? 'install without another channel fetch'
        : `refuse a ${change === 'unpaired' ? 'revoked pairing' : 'pairing without drive'} before stopping`}`,
        change === 'none'
          ? upgraded.status === 'complete' && stops === 1 && readFileSync(fixture.m.binary).equals(jsBundle)
          : upgraded.status === 'blocked' && upgraded.detailCode === 'update-pairing-revoked'
            && stops === 0 && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1', upgraded.detailCode);
    }
    for (const reported of ['2.0.0', '1.0.0', undefined]) {
      const fixture = upgradeMachine();
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
        fetch: () => Response.json(reported ? { version: reported } : { build_number: 'old' }) });
      try {
        writeBrokerConfig({ ...fixture.m.config, broker: { ...fixture.m.config.broker, port: server.port!, internalUrl: server.url.origin } }, fixture.m.home);
        const options = jsUpgradeOptions(fixture);
        delete (options as Partial<typeof options>).verifyWebVersion;
        const upgraded = await runUpgrade(options);
        check(`PR4 real served version ${reported ?? 'missing'} is checked after restart`,
          reported === '2.0.0' ? upgraded.status === 'complete' : upgraded.status === 'rolled-back', upgraded.detailCode);
      } finally { server.stop(true); }
    }
    for (const firstResponse of ['stalled-body', 'malformed-document'] as const) {
      const fixture = upgradeMachine();
      let first = true;
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => {
        if (!first) return Response.json({ version: '2.0.0' });
        first = false;
        if (firstResponse === 'malformed-document') return new Response('{', {
          headers: { 'content-type': 'application/json' },
        });
        // Flush HTTP 200 and part of the body, then leave completion to the
        // updater's request deadline. No timer races the request or the retry.
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
        }), { headers: { 'content-type': 'application/json' } });
      } });
      try {
        writeBrokerConfig({ ...fixture.m.config, broker: { ...fixture.m.config.broker,
          port: server.port!, internalUrl: server.url.origin } }, fixture.m.home);
        const options = { ...jsUpgradeOptions(fixture), healthAttempts: undefined };
        delete (options as Partial<typeof options>).verifyWebVersion;
        const upgraded = await runUpgrade(options);
        check(`CLI upgrade ${firstResponse === 'stalled-body'
          ? 'retries a web body timeout after HTTP 200 and commits the healthy candidate'
          : 'rolls back a complete malformed web document without treating it as a transport failure'}`,
          firstResponse === 'stalled-body'
            ? upgraded.status === 'complete' && readFileSync(fixture.m.binary).equals(jsBundle)
              && !existsSync(join(fixture.m.home, 'upgrade-journal.json'))
            : upgraded.status === 'rolled-back' && upgraded.failure?.phase === 'verifying-web'
              && upgraded.failure.health?.statusCode === 200
              && upgraded.failure.detail.includes('invalid version document')
              && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1', upgraded.summary);
      } finally { server.stop(true); }
    }
    for (const readyAt of [4_500, Infinity]) {
      const fixture = upgradeMachine();
      let elapsed = 0;
      const upgraded = await runUpgrade({ ...jsUpgradeOptions(fixture), healthAttempts: undefined,
        healthClock: () => elapsed, sleep: async (milliseconds) => { elapsed += milliseconds; },
        verifyBrokerVersion: async (_config, version) => version === '1.0.0' || elapsed >= readyAt });
      check(`CLI upgrade ${Number.isFinite(readyAt) ? 'accepts a service starting beyond three seconds' : 'bounds an unresponsive startup and verifies rollback with a fresh budget'}`,
        Number.isFinite(readyAt)
          ? upgraded.status === 'complete' && elapsed === readyAt
          : upgraded.status === 'rolled-back' && elapsed === 30_000
            && upgraded.failure?.rollback === 'complete' && upgraded.failure.detail.includes('30000 ms')
            && !existsSync(join(fixture.m.home, 'upgrade-journal.json')), upgraded.summary);
    }
    // A broker whose port accepts connections is loading, not dead. On a slow Windows host the port opened
    // 15-27 s after a restart and /api/health answered at 40-45 s, so a flat 30 s rolled a healthy candidate
    // back. The update now waits for a listening broker up to the 120 s cap and, when it gives up, says which
    // way: never listened, listened and never answered, or stopped listening. The run goes through the CLI so
    // the progress lines are the ones a person reads; the clock moves only when the wait pauses.
    for (const shape of ['slow', 'silent', 'closed', 'died'] as const) {
      const fixture = upgradeMachine();
      const port = fixture.m.config.broker.port;
      let elapsed = 0;
      const options = { ...jsUpgradeOptions(fixture), healthAttempts: undefined,
        healthClock: () => elapsed, sleep: async (milliseconds: number) => { elapsed += milliseconds; },
        probeBrokerPort: async () => (shape === 'closed' || (shape === 'died' && elapsed >= 50_000) ? 'closed' as const : 'open' as const),
        verifyBrokerVersion: async (_config: BrokerConfig, version: string) => {
          // The previous release answers at once, so the rollback that follows a failure is not the subject.
          if (version === '1.0.0' || (shape === 'slow' && elapsed >= 45_000)) return true;
          return { ok: false, retryable: true, endpoint: '/api/health' as const, expectedVersion: version,
            detail: 'GET /api/health failed: The operation timed out.' };
        } };
      let upgraded: Awaited<ReturnType<typeof runUpgrade>> | undefined;
      let stdout = ''; let stderr = '';
      const priorHome = process.env.COSYNCING_HOME;
      process.env.COSYNCING_HOME = fixture.m.home;
      try {
        await runCli(['upgrade', '--yes'], {
          buildInfo: jsBuild,
          stdout: { write: (text) => { stdout += text; } },
          stderr: { write: (text) => { stderr += text; } },
          upgradeTransaction: async (cli) => (upgraded = await runUpgrade({ ...options,
            ...(cli.progress ? { progress: cli.progress } : {}) })),
        });
      } finally {
        if (priorHome === undefined) delete process.env.COSYNCING_HOME;
        else process.env.COSYNCING_HOME = priorHome;
      }
      const notes = stdout.split('\n').filter((line) => line.includes('is listening and still starting'));
      // One note per 10 s while listening and unanswered; none for a port that never opened.
      const expectedNotes = { slow: 4, silent: 11, closed: 0, died: 4 }[shape];
      const notesSaid = JSON.stringify(notes) === JSON.stringify(Array.from({ length: expectedNotes },
        (_, index) => `cosyncing 2.0.0 is listening and still starting (${(index + 1) * 10} s)…`));
      const detail = upgraded?.failure?.detail ?? '';
      const reason = {
        slow: '',
        silent: `cosyncing 2.0.0 opened port ${port} but did not answer /api/health within 120 s.`,
        closed: `cosyncing 2.0.0 did not open port ${port} within 30 s.`,
        died: `cosyncing 2.0.0 stopped listening on port ${port} after 50 s.`,
      }[shape];
      const reasonZh = {
        slow: '',
        silent: `cosyncing 2.0.0 已打开端口 ${port}，但未在 120 秒内响应 /api/health。`,
        closed: `cosyncing 2.0.0 未在 30 秒内打开端口 ${port}。`,
        died: `cosyncing 2.0.0 在 50 秒后停止监听端口 ${port}。`,
      }[shape];
      check({
        slow: 'an update waits past 30 s for a listening candidate that answers late, and says it is still starting',
        silent: 'a candidate that listens and never answers is rolled back at the 120 s cap and named as such',
        closed: 'a candidate that never opens its port is rolled back at 30 s and named as such',
        died: 'a candidate that stops listening is rolled back at once, not at the cap, and named as such',
      }[shape],
        notesSaid && (shape === 'slow'
          ? upgraded?.status === 'complete' && elapsed === 45_000 && stderr === ''
            && readFileSync(fixture.m.binary).equals(jsBundle)
          : upgraded?.status === 'rolled-back' && upgraded.detailCode === 'upgrade-rolled-back'
            && upgraded.failure?.code === 'upgrade-health-check-failed' && upgraded.failure.phase === 'verifying-broker'
            && upgraded.failure.rollback === 'complete' && upgraded.failure.health?.endpoint === '/api/health'
            && elapsed === { silent: 120_000, closed: 30_000, died: 50_000 }[shape]
            && detail === `GET /api/health failed: The operation timed out. ${reason}`
            && stderr.includes(reason)
            && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
            && translateUpgradeTextToChinese(reason) === reasonZh),
        `${upgraded?.status}/${elapsed}/${detail}/${JSON.stringify(notes)}/${stderr}`);
    }
    {
      const fixture = upgradeMachine();
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
        fetch: () => new Response('bad path', { status: 400 }) });
      try {
        writeBrokerConfig({ ...fixture.m.config, broker: { ...fixture.m.config.broker,
          port: server.port!, internalUrl: server.url.origin } }, fixture.m.home);
        let elapsed = 0;
        const options = { ...jsUpgradeOptions(fixture), healthAttempts: undefined,
          healthClock: () => elapsed, sleep: async (milliseconds: number) => { elapsed += milliseconds; } };
        delete (options as Partial<typeof options>).verifyWebVersion;
        writeSetupState({ serviceChoice: 'foreground' }, fixture.m.home);
        const invoke = async (json: boolean) => {
          let stdout = ''; let stderr = '';
          const priorHome = process.env.COSYNCING_HOME;
          process.env.COSYNCING_HOME = fixture.m.home;
          try {
            const code = await runCli(['upgrade', '--yes', ...(json ? ['--json'] : [])], {
              buildInfo: jsBuild,
              stdout: { write: (text) => { stdout += text; } },
              stderr: { write: (text) => { stderr += text; } },
              upgradeTransaction: () => runUpgrade(options),
            });
            return { code, stdout, stderr };
          } finally {
            if (priorHome === undefined) delete process.env.COSYNCING_HOME;
            else process.env.COSYNCING_HOME = priorHome;
          }
        };
        const { code, stdout, stderr } = await invoke(true);
        const reported = JSON.parse(stdout);
        const saved = readUpgradeFailureDiagnostic(fixture.m.home);
        check('CLI update preserves the failing web endpoint, HTTP status and phase through successful rollback',
          code === 3 && stderr === '' && reported.status === 'rolled-back'
            && reported.failure?.phase === 'verifying-web'
            && reported.failure?.health?.statusCode === 400
            && reported.failure?.health?.endpoint === '/cosy/version.json'
            && reported.summary.includes('HTTP 400') && reported.summary.includes('/cosy/version.json')
            && reported.failure.rollback === 'complete' && reported.summary.includes('is answering'), stdout);
        check('the owner-only update diagnostic survives the journal and candidate cleanup',
          saved?.detail === reported.failure.detail
            && saved?.fromVersion === '1.0.0' && saved?.toVersion === '2.0.0'
            && inspectOwnerOnlyFile(upgradeFailureDiagnosticPath(fixture.m.home)).status === 'ok'
            && !existsSync(join(fixture.m.home, 'upgrade-journal.json'))
            && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0')),
          JSON.stringify(saved));
        const human = await invoke(false);
        check('human update output names the failed probe and confirmed rollback instead of a generic sentence',
          human.code === 3 && human.stderr.includes('verifying web') && human.stderr.includes('HTTP 400')
            && human.stderr.includes('/cosy/version.json') && human.stderr.includes('is answering')
            && human.stderr.includes(upgradeFailureDiagnosticPath(fixture.m.home)), human.stderr);
        const inspect = fixture.service.inspect;
        fixture.service.inspect = async () => { throw new Error('fixture scheduler query unavailable'); };
        try {
          const unavailable = await invoke(true);
          const blocked = JSON.parse(unavailable.stdout);
          check('an unreadable service state blocks before switching and reports its cause without mislabeling it as authorization',
            unavailable.code === 1 && blocked.detailCode === 'upgrade-service-state-unavailable'
              && blocked.failure?.phase === 'preparing' && blocked.summary.includes('fixture scheduler query unavailable')
              && blocked.failure?.rollback === 'not-needed'
              && !blocked.summary.includes('no longer authorized')
              && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
              && !existsSync(join(fixture.m.home, 'upgrade-journal.json')), unavailable.stdout);
        } finally { fixture.service.inspect = inspect; }
        const success = await runUpgrade(jsUpgradeOptions(fixture));
        check('a later successful update clears the obsolete failure diagnostic',
          success.status === 'complete' && !readUpgradeFailureDiagnostic(fixture.m.home));
      } finally { server.stop(true); }
    }
    {
      const fixture = upgradeMachine();
      const failed = await runUpgrade({ ...jsUpgradeOptions(fixture),
        verifyBrokerVersion: async () => false });
      check('rollback cannot report success when the restored broker does not answer',
        failed.status === 'cleanup-required' && failed.failure?.rollback === 'incomplete'
          && failed.failure.phase === 'verifying-broker'
          && failed.failure.detail.includes('2.0.0') && failed.failure.rollbackDetail?.includes('1.0.0') === true
          && existsSync(join(fixture.m.home, 'upgrade-journal.json'))
          && existsSync(join(fixture.m.home, 'bin', 'cosyncing.previous')), failed.summary);
      const stillUnready = await runUpgrade({ ...jsUpgradeOptions(fixture),
        buildInfo: { ...jsBuild, version: '2.0.0' }, verifyBrokerVersion: async () => false });
      check('a failed recovery retains the original update cause alongside its own recovery error',
        stillUnready.fromVersion === '1.0.0' && stillUnready.toVersion === '2.0.0'
          && stillUnready.failure?.detail === failed.failure?.detail
          && stillUnready.failure?.phase === failed.failure?.phase
          && stillUnready.failure?.rollback === 'incomplete'
          && stillUnready.failure.rollbackDetail?.includes('1.0.0') === true,
        JSON.stringify(stillUnready.failure));
      // The stuck host: a journal from an incomplete rollback, and a restored broker that is listening at once
      // but answers only after 45 s. Recovery used to give that 30 s on every run, so no update ever got past
      // it. Now it waits for the listening broker and completes.
      let restoredAt = 0;
      const recoveryNotes: Array<{ step: string; version?: string; elapsedSeconds?: number }> = [];
      const recovered = await runUpgrade({ ...jsUpgradeOptions(fixture), healthAttempts: undefined,
        healthClock: () => restoredAt, sleep: async (milliseconds) => { restoredAt += milliseconds; },
        probeBrokerPort: async () => 'open' as const,
        progress: (event) => { recoveryNotes.push(event); },
        verifyBrokerVersion: async (_config, version) => (version === '1.0.0' && restoredAt >= 45_000) || {
          ok: false, retryable: true, endpoint: '/api/health' as const, expectedVersion: version,
          detail: 'GET /api/health failed: The operation timed out.' } });
      check('a later recovery verifies the restored service and retains the original failure cause',
        recovered.recoveredInterruptedUpgrade && recovered.failure?.rollback === 'complete'
          && recovered.failure.detail === failed.failure?.detail
          && !existsSync(join(fixture.m.home, 'upgrade-journal.json')),
        JSON.stringify(recovered));
      check('recovery waits past 30 s for a restored broker that is listening, saying it is still starting',
        recovered.detailCode === 'upgrade-interrupted-recovered' && restoredAt === 45_000
          && JSON.stringify(recoveryNotes.map((note) => [note.step, note.version, note.elapsedSeconds]))
            === JSON.stringify([10, 20, 30, 40].map((seconds) => ['still-starting', '1.0.0', seconds]))
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1',
        `${recovered.detailCode}/${restoredAt}/${JSON.stringify(recoveryNotes)}`);
    }
    for (const backend of ['systemd', 'launchd', 'windows']) {
      const fixture = upgradeMachine();
      const old = join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0');
      const next = join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0');
      const files = pinService(fixture, old, backend);
      let reloaded = false;
      fixture.service.reloadDefinition = async () => { reloaded = readFileSync(files.plist!, 'utf8').includes(next); };
      const upgraded = await runUpgrade(jsUpgradeOptions(fixture));
      const state = inspectInstallState(fixture.m.home);
      const receipt = state.committed ? state.state.resources.find((entry) => entry.id === 'service-environment') : undefined;
      const decoded = backend === 'windows' ? JSON.parse(readFileSync(files.path, 'utf8')).variables : parseBrokerServiceEnvironment(readFileSync(files.path, 'utf8'));
      check(`PR4 ${backend} stale web pin moves with its receipt and other variables, the proxy route included, survive`,
        upgraded.status === 'complete' && decoded?.COSYNCING_WEB_DIR === next && decoded?.KEEP_ME === 'unchanged'
          && decoded?.[proxyNames(backend).proxy] === recordedProxy
          && decoded?.[proxyNames(backend).noProxy] === recordedNoProxy
          && receipt?.ownership.installedSha256 === hash(readFileSync(files.path))
          && (backend !== 'launchd'
            || (reloaded && readFileSync(files.plist!, 'utf8').includes(`<key>https_proxy</key><string>${recordedProxy}</string>`))),
        upgraded.detailCode);
    }
    {
      const fixture = upgradeMachine();
      const custom = join(fixture.m.home, 'custom-app', 'cosyncing-web-0.8.0');
      ensureOwnerOnlyDirectory(custom);
      const files = pinService(fixture, custom);
      let webChecks = 0;
      const upgraded = await runUpgrade({ ...jsUpgradeOptions(fixture), verifyWebVersion: async () => { webChecks++; return false; } });
      check('PR4 a version-shaped custom pin outside the application directory is unchanged and survives pruning',
        upgraded.status === 'complete' && readFileSync(files.path, 'utf8') === files.before && existsSync(custom) && webChecks === 0);
    }
    for (const backend of ['systemd', 'launchd', 'windows']) {
      const fixture = upgradeMachine();
      // The first update used 0.6.4's updater: this pin predates the broker's from version (1.0.0).
      const older = join(fixture.m.home, 'bin', 'cosyncing-web-0.6.4');
      const from = join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0');
      const next = join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0');
      ensureOwnerOnlyDirectory(older);
      ensureOwnerOnlyDirectory(from);
      const files = pinService(fixture, older, backend);
      let webChecks = 0;
      let reloaded = false;
      fixture.service.reloadDefinition = async () => { reloaded = readFileSync(files.plist!, 'utf8').includes(next); };
      const upgraded = await runUpgrade({ ...jsUpgradeOptions(fixture), verifyWebVersion: async () => { webChecks++; return true; } });
      const decoded = backend === 'windows' ? JSON.parse(readFileSync(files.path, 'utf8')).variables : parseBrokerServiceEnvironment(readFileSync(files.path, 'utf8'));
      check(`PR4 Round 2 ${backend} older installer pin is rewritten, checked and pruned`,
        upgraded.status === 'complete' && decoded?.COSYNCING_WEB_DIR === next && webChecks === 1
          && !existsSync(older) && existsSync(from) && existsSync(next)
          && (backend !== 'launchd' || reloaded), upgraded.detailCode);
    }
    for (const backend of ['systemd', 'launchd', 'windows']) {
      for (const pin of ['', join(tmpdir(), 'custom-pr4-app')]) {
        const fixture = upgradeMachine();
        const files = pinService(fixture, pin, backend);
        // An unrelated operator edit changes the receipt hash without requiring a pin rewrite.
        const edited = files.before.replace('unchanged', 'operator-edited');
        atomicWriteOwnerOnly(files.path, edited);
        const upgraded = await runUpgrade(jsUpgradeOptions(fixture));
        check(`PR4 ${backend} receipt drift with ${pin ? 'custom' : 'no'} pin permits update without rewriting`,
          upgraded.status === 'complete' && readFileSync(files.path, 'utf8') === edited, upgraded.summary);
      }
      const fixture = upgradeMachine();
      const files = pinService(fixture, join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0'), backend);
      atomicWriteOwnerOnly(files.path, files.before.replace('unchanged', 'operator-edited'));
      const blocked = await runUpgrade(jsUpgradeOptions(fixture));
      check(`PR4 ${backend} receipt drift blocks a needed rewrite and names the file and setup command`,
        blocked.status === 'blocked' && blocked.detailCode === 'upgrade-service-environment-drifted'
          && blocked.summary.includes(files.path) && blocked.summary.includes('cosy setup')
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1', blocked.summary);
    }
    for (const backend of ['systemd', 'launchd', 'windows']) {
      const fixture = upgradeMachine();
      const old = join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0');
      const files = pinService(fixture, old, backend);
      const reloaded: string[] = [];
      fixture.service.reloadDefinition = async () => { reloaded.push(readFileSync(files.plist!, 'utf8')); };
      const rolled = await runUpgrade({ ...jsUpgradeOptions(fixture), verifyWebVersion: async () => false });
      check(`PR4 ${backend} served-version mismatch rolls back binary, pin and receipts`,
        rolled.status === 'rolled-back' && readFileSync(files.path, 'utf8') === files.before
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && (backend !== 'launchd' || reloaded.at(-1)?.includes(old) === true));
    }
    {
      const fixture = upgradeMachine();
      const files = pinService(fixture, join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0'));
      const interrupted = await runUpgrade({ ...jsUpgradeOptions(fixture), faultAfter: 'receipt-committed' });
      const recovered = await runUpgrade(jsUpgradeOptions(fixture));
      check('PR4 interrupted recovery restores the journaled pin after new receipts committed',
        interrupted.status === 'cleanup-required' && recovered.recoveredInterruptedUpgrade
          && readFileSync(files.path, 'utf8') === files.before);
    }
    {
      const fixture = upgradeMachine();
      const refused = await runUpgrade({ ...jsUpgradeOptions(fixture), runBinary: async (_exe, args) => {
        if (args.includes('claude-mod')) throw new Error('launch refused');
        return { status: 'ok', stdout: JSON.stringify({ ...CANDIDATE_SELF_CHECK, target: 'universal', distribution: 'bootstrap-js' }), stderr: '' };
      } });
      check('PR4 a refresh launch exception cannot roll back a committed broker',
        refused.status === 'complete' && refused.claudeMod?.detailCode === 'claude-mod-refresh-launch-failed'
          && readFileSync(fixture.m.binary, 'utf8') === jsBundle.toString());
    }

    {
      const fixture = upgradeMachine();
      launches.length = 0;
      // Two superseded roots and the one the running service is still configured to serve.
      mkdirSync(join(fixture.m.home, 'bin', 'cosyncing-web-0.9.0'), { recursive: true });
      mkdirSync(join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0'), { recursive: true });
      // `tar` extracts with the archive's modes masked by the process umask, so on a host that already
      // runs at 0077 the unpacked tree would arrive owner-only for a reason that has nothing to do with
      // the sidecar install. Unpack under the ordinary 0022, so the owner-only check below tests the
      // product rather than the host it happens to run on.
      const priorUmask = typeof process.umask === 'function' ? process.umask(0o022) : undefined;
      let upgraded: Awaited<ReturnType<typeof runUpgrade>>;
      try {
        upgraded = await runUpgrade(jsUpgradeOptions(fixture));
      } finally {
        if (priorUmask !== undefined) process.umask(priorUmask);
      }
      const state = inspectInstallState(fixture.m.home);
      check('a bootstrap-js build upgrades from a native-free signed manifest and preserves its receipt',
        upgraded.exitCode === 0
          && readFileSync(fixture.m.binary, 'utf8') === jsBundle.toString()
          && state.committed && (state.state.installer as any)?.version === '2.0.0',
        `${upgraded.exitCode}/${upgraded.detailCode}`);
      // A bundle cannot identify itself: exec'ing it would resolve `bun` through PATH, which may not be the
      // runtime this install recorded. The candidate is handed to that exact runtime instead.
      check('the JavaScript candidate self-checks through the recorded runtime, not through its own shebang',
        launches.length === 3 && launches[0]?.executable === runtimePath
          && launches[0]?.args[0]?.includes('cosyncing.staging-2.0.0') === true
          && launches[0]?.args[1] === 'version',
        JSON.stringify(launches));
      // The closing doctor is the installed bundle's, so it needs the same runtime as everything else.
      check('the post-update doctor runs the installed bundle through the recorded runtime',
        launches[2]?.executable === runtimePath && launches[2]?.args[0] === fixture.m.binary
          && launches[2]?.args.slice(1).join(' ') === 'doctor --json',
        JSON.stringify(launches[2]));
      // The web client is versioned with the application, so a swap that moved only the application would
      // leave the new version resolving a directory nothing ever created.
      check('the paired web client is installed at the new version\'s web root',
        existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0', 'index.html')));
      // The staging directory was created with `mkdirSync(..., { mode })`, which Windows ignores, and the
      // unpacked tree was renamed into place carrying whatever `tar` and the parent DACL had given it.
      // Every node now carries its own owner-only descriptor -- the same property the installer's own
      // directories are held to, asserted with the same inspection.
      check('every node of the installed web root is owner-only',
        ownerOnlyTree(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0')),
        ownerOnlyTreeProblem(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0')));
      check('the previous version\'s web root survives and only superseded ones are pruned',
        existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-1.0.0'))
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-0.9.0')));
    }

    {
      // A JavaScript bundle carries no interpreter, so the delegated refresh has to go through the
      // runtime this install recorded, exactly like the candidate's own self-check does.
      const fixture = upgradeMachine();
      claudeModCopy(fixture.m.home);
      const before = launches.length;
      const upgraded = await runUpgrade({
        ...jsUpgradeOptions(fixture),
        runBinary: async (executable: string, args: readonly string[]) => {
          launches.push({ executable, args });
          return args.includes('claude-mod')
            ? {
              status: 'ok' as const,
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({ status: 'refreshed', detailCode: 'claude-mod-refreshed', summary: 'fixture' }),
            }
            : {
              status: 'ok' as const,
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({ ...CANDIDATE_SELF_CHECK, target: 'universal', distribution: 'bootstrap-js' }),
            };
        },
      });
      const refresh = launches.slice(before).find((entry) => entry.args.includes('claude-mod'));
      check('the JavaScript upgrade delegates the Claude mod refresh through the recorded runtime',
        upgraded.exitCode === 0 && upgraded.claudeMod?.status === 'refreshed'
          && refresh?.executable === runtimePath
          && refresh.args[0] === fixture.m.binary
          && refresh.args[1] === 'claude-mod',
        JSON.stringify({ refresh, outcome: upgraded.claudeMod }));
    }

    {
      // A JavaScript release may raise the Bun it needs. Installing one this host cannot run would report
      // success and take the service down, so the floor is checked against the runtime's proven version --
      // and where neither the release nor this build pins a Bun that meets it, nothing is downloaded and
      // the refusal names the version needed rather than reading as a failed verification.
      const fixture = upgradeMachine();
      const requested: string[] = [];
      const fetcher = jsFetcher(jsManifest({ minimumBunVersion: '9.9.9' }));
      const refused = await runUpgrade({
        ...jsUpgradeOptions(fixture, jsManifest({ minimumBunVersion: '9.9.9' })),
        fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          requested.push(String(input));
          return fetcher(input, init);
        }) as typeof fetch,
      });
      check('an upgrade whose signed Bun floor no pinned build meets is refused by name before anything changes',
        refused.status === 'blocked' && refused.detailCode === 'release-runtime-upgrade-required'
          && refused.summary.includes('needs Bun 9.9.9 or newer')
          && refused.summary.includes('https://bun.sh')
          && requested.length === 1 && requested[0]!.endsWith('manifest.json')
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0'))
          && !existsSync(join(fixture.m.home, 'runtime', 'bun-9.9.9')),
        `${refused.detailCode}: ${refused.summary}`);
    }

    {
      // A release declaring a 1.3.14 floor (this fixture's, not the build's) offered to a host that still
      // runs 1.3.8. `cosy update` installs the pinned Bun itself:
      // from the manifest's signed table, or -- for a manifest published before it carried one -- this
      // build's own compiled pins, fetched from Bun's release and held to the pinned size and digest. The
      // fixture serves other bytes at that URL, so the install must stop there, before anything changes.
      const fixture = upgradeMachine();
      const requested: string[] = [];
      const fetcher = jsFetcher(jsManifest());
      const refused = await runUpgrade({
        ...jsUpgradeOptions(fixture),
        runtimeVersion: '1.3.8',
        runtimeHost: 'linux-x64',
        fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          requested.push(String(input));
          return fetcher(input, init);
        }) as typeof fetch,
      });
      check('a host still on Bun 1.3.8 fetches the compiled pinned runtime and refuses substituted bytes before anything changes',
        refused.status === 'failed' && refused.detailCode === 'release-runtime-size-mismatch'
          && refused.summary === `The Bun ${PINNED_BUN_RUNTIME_VERSION} runtime this release needs could not be downloaded: `
            + 'github.com sent a copy whose size does not match the signed release. Nothing was changed.'
          && translateUpgradeTextToChinese(refused.summary) !== undefined
          && requested.includes(`https://github.com/oven-sh/bun/releases/download/bun-v${PINNED_BUN_RUNTIME_VERSION}/bun-linux-x64.zip`)
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0'))
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.staging-2.0.0'))
          && !existsSync(join(fixture.m.home, 'runtime', `bun-${PINNED_BUN_RUNTIME_VERSION}`))
          && fixture.active(),
        `${refused.detailCode} ${refused.summary} ${JSON.stringify(requested)}`);
    }

    {
      const fixture = upgradeMachine();
      const { runtimePath: _omitted, runtimeVersion: _also, ...withoutRuntime } = jsUpgradeOptions(fixture);
      const refused = await runUpgrade(withoutRuntime);
      check('a JavaScript build with no resolved runtime refuses before any network call',
        refused.detailCode === 'upgrade-runtime-unresolved'
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1');
    }

    {
      // The compiled set is keyed by machine-code target. A JavaScript build must never fall back to it,
      // whatever a served manifest offers.
      const fixture = upgradeMachine();
      const refused = await runUpgrade(jsUpgradeOptions(fixture, jsManifest(null)));
      check('a JavaScript build never falls back to the compiled artifact set',
        refused.detailCode === 'release-javascript-artifact-unavailable'
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1');
    }

    {
      // The sidecar is verified against the same signed manifest as the application, before the journal
      // opens, so a bad one costs nothing.
      const fixture = upgradeMachine();
      const refused = await runUpgrade(
        jsUpgradeOptions(fixture, jsManifest(), Buffer.from('not-the-signed-sidecar')),
      );
      // Substituted bytes trip the signed SIZE before the digest is reached; both are the same refusal.
      check('a web sidecar that fails its signed digest stops the upgrade with nothing switched',
        (refused.detailCode === 'release-web-sidecar-checksum-mismatch'
          || refused.detailCode === 'release-web-sidecar-size-mismatch')
          && /^The paired web client could not be downloaded: \S+ sent a copy whose (size|checksum) does not match the signed release\. The installed version was not changed\.$/
            .test(refused.summary)
          && translateUpgradeTextToChinese(refused.summary) !== undefined
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.staging-2.0.0')),
        `${refused.exitCode}/${refused.detailCode}/${refused.summary}`);
    }

    {
      // Widening the fence for the installer-owned build must not move the npm one, which a package manager
      // owns, moves and removes.
      const fixture = upgradeMachine();
      const npm = await runUpgrade({
        ...jsUpgradeOptions(fixture),
        buildInfo: { ...BUILD, target: 'universal', distribution: 'bun-js' as const },
      });
      check('the npm distribution still answers with instructions and replaces nothing',
        npm.detailCode === 'upgrade-package-manager-owned'
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0')));
    }

    {
      // A rollback puts the machine back on the version it started from, so the candidate's web root and
      // the rollback copy of the binary belong to nothing: the receipt in force afterwards is the one from
      // before the upgrade and names neither. `uninstall` removes what the receipts own, so anything left
      // here is what makes it report a clean removal over files that are still on disk.
      const fixture = upgradeMachine();
      const rolledBack = await runUpgrade({
        ...jsUpgradeOptions(fixture),
        verifyBrokerVersion: async (_config, version) => version === '1.0.0',
      });
      const state = inspectInstallState(fixture.m.home);
      check('a rolled-back upgrade leaves neither the candidate web root nor an unowned rollback copy',
        rolledBack.exitCode === 3 && rolledBack.detailCode === 'upgrade-rolled-back'
          && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing-web-2.0.0'))
          && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.previous'))
          && state.committed
          && !state.state.resources.some((item) => item.id === 'broker-binary-previous'),
        `${rolledBack.exitCode}/${rolledBack.detailCode}`);
    }
  }

  {
    const fixture = upgradeMachine();
    const oversized = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response(new Uint8Array(300_000), { status: 200 })) as unknown as typeof fetch,
    });
    check('upgrade bounds a streamed manifest even without Content-Length',
      oversized.detailCode === 'release-download-too-large'
        && oversized.summary === 'The cosyncing release could not be downloaded: releases.example sent more data than '
          + 'the release allows. The installed version was not changed.'
        && translateUpgradeTextToChinese(oversized.summary) !== undefined
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active(), oversized.summary);
  }
  {
    const fixture = upgradeMachine();
    const bad = signedManifest({ sha256: '0'.repeat(64) });
    const rejected = await runUpgrade(upgradeOptions(fixture, bad));
    check('upgrade rejects a checksum mismatch before service or binary mutation',
      rejected.detailCode === 'release-artifact-checksum-mismatch'
        && rejected.summary === 'cosyncing 2.0.0 could not be downloaded: releases.example sent a copy whose checksum '
          + 'does not match the signed release. The installed version was not changed.'
        && translateUpgradeTextToChinese(rejected.summary) !== undefined
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active(), rejected.summary);
  }
  {
    const fixture = upgradeMachine();
    const tampered = { ...signedManifest(), version: '2.0.1' } as ReleaseManifest;
    const rejected = await runUpgrade(upgradeOptions(fixture, tampered));
    // A copy refused for what it says, not for its bytes, keeps the sentence it always had.
    check('upgrade rejects a modified signed manifest before downloading its artifact',
      rejected.detailCode === 'release-manifest-signature-invalid'
        && rejected.summary === 'The release was unavailable or failed verification; the installed binary was not changed.'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active(), rejected.summary);
  }
  {
    const fixture = upgradeMachine();
    const unavailable = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch,
    });
    // The failure names the host and its answer, and a 5xx earns the proxy hint.
    check('unavailable release leaves the installed binary untouched',
      unavailable.detailCode === 'release-download-unavailable'
        && unavailable.summary === 'The cosyncing release could not be downloaded: releases.example answered HTTP 503. '
          + `The installed version was not changed. ${RELEASE_DOWNLOAD_PROXY_HINT}`
        && translateUpgradeTextToChinese(unavailable.summary) === 'cosyncing 发行版无法下载：releases.example 返回了 HTTP 503。'
          + '已安装的版本未被更改。如果此网络需要代理，请设置 HTTPS_PROXY，或在 Windows 上开启系统代理，然后重新运行 cosy update。'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1', unavailable.summary);
  }
  {
    const fixture = upgradeMachine();
    const badSelf = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async () => ({ status: 'error', exitCode: 1, stdout: '', stderr: 'bad' }),
    });
    check('offline self-check failure removes staging and never stops the service',
      badSelf.detailCode === 'release-offline-self-check-failed'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active());
  }
  {
    // `packaged` is true for the npm JavaScript distribution too, so it can no longer stand in for "this is
    // a native executable". A misassembled signed manifest offering a JavaScript bundle to the native swap
    // lane would otherwise be written over the running binary and could not start.
    const fixture = upgradeMachine();
    const wrongKind = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async () => ({
        status: 'ok' as const,
        exitCode: 0,
        stdout: JSON.stringify({ version: '2.0.0', target: 'linux-x64', packaged: true, distribution: 'bun-js' }),
        stderr: '',
      }),
    });
    check('a candidate that is packaged but not native is refused by the native upgrade lane',
      wrongKind.detailCode === 'release-offline-self-check-failed'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active(),
      wrongKind.detailCode);
  }
  {
    const fixture = upgradeMachine();
    const rolledBack = await runUpgrade({ ...upgradeOptions(fixture), verifyBrokerVersion: async (_config, version) => version === '1.0.0' });
    check('failed candidate health restores the previous binary and service',
      rolledBack.exitCode === 3 && rolledBack.detailCode === 'upgrade-rolled-back'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active());
  }
  {
    const fixture = upgradeMachine();
    atomicWriteOwnerOnly(join(fixture.m.home, 'broker-instance.json'), `${JSON.stringify({
      version: 2,
      instanceId: 'broker_existing_revision17_fixture_1234567890',
    })}\n`, { mode: 0o600 });
    const rolledBack = await runUpgrade({ ...upgradeOptions(fixture), verifyBrokerVersion: async (_config, version) => version === '1.0.0' });
    check('a pre-existing authorization fence still permits rollback to a fence-aware broker',
      rolledBack.exitCode === 3 && rolledBack.detailCode === 'upgrade-rolled-back'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active());
  }
  {
    // A frozen schema-1 reader represents the released base service. The
    // candidate is the current runtime in a separate process. If candidate
    // startup persists schema 2, rollback restores the old executable but the
    // frozen reader refuses broker-instance v2 and the transaction cannot
    // reactivate revision-16 authorization state.
    const fixture = upgradeMachine();
    const candidatePortLease = await reserveLoopbackFixturePort();
    const candidatePort = candidatePortLease.port;
    atomicWriteOwnerOnly(join(fixture.m.home, 'config.json'), `${JSON.stringify({
      schemaVersion: 1,
      broker: {
        host: '127.0.0.1',
        port: candidatePort,
        machineLabel: 'cross-version-rollback',
        internalUrl: `http://127.0.0.1:${candidatePort}`,
        advertisedUrl: 'https://legacy.tailnet.ts.net',
      },
      update: { channel: 'stable' },
    }, null, 2)}\n`, { mode: 0o600 });
    let legacyServiceHealthy = false;
    const service: UpgradeServiceController = {
      async inspect() { return { active: true }; },
      async stop() {},
      async start() {
        if (readFileSync(fixture.m.binary, 'utf8') !== 'old-binary-v1') return;
        const frozen = JSON.parse(readFileSync(join(fixture.m.home, 'config.json'), 'utf8')) as any;
        if (frozen.schemaVersion !== 1) throw new Error('released base rejects non-v1 config');
        const frozenInstance = JSON.parse(readFileSync(join(fixture.m.home, 'broker-instance.json'), 'utf8')) as any;
        if (frozenInstance.version !== 1) throw new Error('released base rejects non-v1 broker instance');
        legacyServiceHealthy = true;
      },
    };
    const rolledBack = await runUpgrade({
      ...upgradeOptions({ ...fixture, service, active: () => true, failStart() {} }),
      service,
      verifyBrokerVersion: async () => {
        await candidatePortLease.release();
        const child = Bun.spawn(['bun', 'run', 'packages/typescript/broker/src/main.ts'], {
          cwd: process.cwd(),
          env: isolatedBrokerFixtureEnvironment(fixture.m.home, { overrides: {
            COSYNCING_HOME: fixture.m.home,
            COSYNCING_CACHE_DIR: fixture.m.cache,
            COSYNCING_TOKEN_FILE: '',
            PORT: String(candidatePort),
            HOST: '127.0.0.1',
            COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
            COSYNCING_CODEX_SYNC_SERVER: '0',
            COSYNCING_CODEX_APP_SERVER_SOCK: '',
            COSYNCING_CODEX_REMOTE_ADDR: '',
          } }),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        // Captured, not ignored: a candidate that refuses to start says WHY on stderr, and discarding
        // it turns "the fence held" and "the broker never ran" into the same silent outcome here.
        const candidateOutput = captureProcessOutput(child);
        try {
          await waitForBrokerHealth(child, `http://127.0.0.1:${candidatePort}/api/health`)
            .catch((error: Error) => {
              const said = candidateOutput.read().trim();
              throw said ? new Error(`${error.message}\n${said.slice(-2_000)}`) : error;
            });
        } finally {
          if (child.exitCode == null) child.kill();
          await child.exited;
        }
        return false;
      },
    });
    const after = JSON.parse(readFileSync(join(fixture.m.home, 'config.json'), 'utf8')) as any;
    const fencedInstance = JSON.parse(readFileSync(join(fixture.m.home, 'broker-instance.json'), 'utf8')) as any;
    check('cross-version health failure preserves the candidate and blocks revision-16 rollback',
      rolledBack.detailCode === 'upgrade-authorization-fence-crossed'
        && rolledBack.exitCode === 4
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && after.schemaVersion === 1
        && fencedInstance.version === 2
        && !legacyServiceHealthy
        && existsSync(join(fixture.m.home, 'upgrade-journal.json')),
      `${rolledBack.detailCode}/schema=${String(after.schemaVersion)}/fence=${String(fencedInstance.version)}/oldHealthy=${legacyServiceHealthy}`);
    const recovery = await runUpgrade({
      ...upgradeOptions({ ...fixture, service, active: () => true, failStart() {} }),
      service,
      fetch: (async () => new Response('unreachable', { status: 503 })) as unknown as typeof fetch,
    });
    check('upgrade-journal recovery cannot cross an authorization rollback fence',
      recovery.detailCode === 'upgrade-authorization-fence-crossed'
        && recovery.exitCode === 4
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && !legacyServiceHealthy
        && existsSync(join(fixture.m.home, 'upgrade-journal.json')),
      `${recovery.detailCode}/oldHealthy=${legacyServiceHealthy}`);
  }
  {
    const fixture = upgradeMachine();
    const interrupted = await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'binary-switched' });
    const recovered = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch,
    });
    check('interrupted switched upgrade restores the old release from its durable journal on the next run',
      interrupted.exitCode === 4 && recovered.exitCode === 3
        && recovered.detailCode === 'upgrade-interrupted-recovered' && recovered.recoveredInterruptedUpgrade
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1' && fixture.active()
        && !existsSync(join(fixture.m.home, 'upgrade-journal.json'))
        && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.previous')));
  }
  {
    // A journal that never reached `switching` never wrote the rollback copy, so the file at that path is
    // still whatever an EARLIER upgrade left there -- measured by a receipt that is still true. The
    // cleanup above must not reach it.
    const fixture = upgradeMachine();
    const previousPath = join(fixture.m.home, 'bin', `${PRODUCT_IDENTITY.primaryBinary}.previous`);
    atomicWriteOwnerOnly(previousPath, 'older-binary-v0', { mode: 0o700 });
    const seeded = inspectInstallState(fixture.m.home);
    if (!seeded.committed) throw new Error('fixture install missing');
    seeded.state.resources.push({
      id: 'broker-binary-previous', kind: 'binary', target: previousPath,
      ownership: { proof: 'package-hash', installedSha256: hash('older-binary-v0') },
    });
    writeInstallState(seeded.state, fixture.m.home);
    const interrupted = await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'service-stopped' });
    const recovered = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch,
    });
    const state = inspectInstallState(fixture.m.home);
    check('recovery before the switch preserves an earlier upgrade\'s rollback copy and its receipt',
      interrupted.exitCode === 4 && recovered.detailCode === 'upgrade-interrupted-recovered'
        && existsSync(previousPath) && readFileSync(previousPath, 'utf8') === 'older-binary-v0'
        && state.committed
        && state.state.resources.some((item) => item.id === 'broker-binary-previous'
          && item.ownership.installedSha256 === hash('older-binary-v0')),
      `${interrupted.detailCode}/${recovered.detailCode}`);
  }
  {
    const fixture = upgradeMachine();
    const interrupted = await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'receipt-committed' });
    const committedCandidate = inspectInstallState(fixture.m.home);
    const recovered = await runUpgrade(upgradeOptions(fixture));
    const restored = inspectInstallState(fixture.m.home);
    const restoredBinary = restored.committed
      ? restored.state.resources.find((item) => item.id === 'broker-binary')
      : undefined;
    check('recovery restores the old receipt when a crash lands after candidate receipt commit',
      interrupted.exitCode === 4 && committedCandidate.committed
        && (committedCandidate.state.installer as any)?.version === '2.0.0'
        && recovered.detailCode === 'upgrade-interrupted-recovered'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
        && restored.committed && (restored.state.installer as any)?.version === '1.0.0'
        && restoredBinary?.ownership.installedSha256 === hash('old-binary-v1'));
  }
  {
    const fixture = upgradeMachine();
    fixture.failStart();
    const incomplete = await runUpgrade(upgradeOptions(fixture));
    check('rollback failure preserves the journal and reports manual cleanup',
      incomplete.exitCode === 4 && incomplete.detailCode === 'upgrade-rollback-incomplete'
        && existsSync(join(fixture.m.home, 'upgrade-journal.json')));
  }

  // ---- A service that execs a version root, not the installed binary --------------------------------
  //
  // The Windows Scheduled Task runs a bootstrap that reads a pointer file at every start and execs the
  // version root it names, so replacing `<home>/bin/cosyncing` changes nothing about what starts. These
  // stand in for that layout with the same contract and a real pointer file: what matters here is the
  // ORDER `runUpgrade` does things in and what it writes down, which is identical on every host that has
  // versions. The Windows implementation of the same seam is proven in test:broker-windows-service and on
  // the physical host.
  const versionedMachine = () => {
    const m = machine({ binaryHash: true }); cleanup.push(m.root);
    const versionsRoot = join(m.home, 'service', 'versions');
    const pointerPath = join(m.home, 'service', 'active-install.json');
    const pointer = (): string =>
      (JSON.parse(readFileSync(pointerPath, 'utf8')) as { versionKey: string }).versionKey;
    const pointAt = (versionKey: string): void => atomicWriteOwnerOnly(
      pointerPath,
      `${JSON.stringify({ installationId: 'install-fixture', versionKey })}\n`,
      { mode: 0o600 },
    );
    ensureOwnerOnlyDirectory(join(versionsRoot, 'key-1.0.0'));
    pointAt('key-1.0.0');
    const calls: string[] = [];
    const versions: DurableServiceVersions = {
      resources(versionKey) {
        if (!existsSync(join(versionsRoot, versionKey))) throw new Error('windows-service-environment-missing');
        return [{
          id: 'service-windows-version',
          kind: 'other',
          target: join(versionsRoot, versionKey),
          ownership: { proof: 'receipt', marker: versionKey },
        }];
      },
      plan(build) {
        const record = {
          installationId: 'install-fixture',
          fromVersionKey: pointer(),
          toVersionKey: `key-${build.version}`,
        };
        return {
          record,
          async apply() {
            calls.push('apply');
            ensureOwnerOnlyDirectory(join(versionsRoot, record.toVersionKey));
            pointAt(record.toVersionKey);
          },
        };
      },
      async restore(record) {
        calls.push('restore');
        pointAt(record.fromVersionKey);
        rmSync(join(versionsRoot, record.toVersionKey), { recursive: true, force: true });
      },
      async finalize(record) {
        calls.push('finalize');
        rmSync(join(versionsRoot, record.fromVersionKey), { recursive: true, force: true });
      },
    };
    let active = true;
    // The pointer as it read at the instant the service was told to start. Everything about this defect
    // is a question of ordering, and this is the only place the answer can be observed.
    const startedAt: string[] = [];
    const service: UpgradeServiceController = {
      async inspect() { return { active }; },
      // Service control shares `calls` with the version seam because the defect these cases pin is the
      // ORDER of the two against each other, and an ordering is only observable in one sequence.
      async stop() { calls.push('stop'); active = false; },
      async start() { calls.push('start'); startedAt.push(pointer()); active = true; },
      versions,
    };
    return { m, env: upgradeEnvironment(m), service, versionsRoot, pointer, pointAt, startedAt, calls, active: () => active, failStart() {} };
  };
  // The stop that has to precede a `restore` is the LAST one. The transaction stops the service before it
  // switches the binary, so an early `stop` proves nothing; what matters is that the undo stopped the
  // service AGAIN, after the candidate was started, before deleting the version root it runs from.
  const lastStopPrecedesRestore = (calls: readonly string[]): boolean =>
    calls.includes('stop') && calls.includes('restore')
      && calls.lastIndexOf('stop') < calls.indexOf('restore');
  const versionRootReceipt = (home: string): string | undefined => {
    const state = inspectInstallState(home);
    return state.committed
      ? state.state.resources.find((item) => item.id === 'service-windows-version')?.ownership.marker
      : undefined;
  };

  {
    const fixture = versionedMachine();
    const upgraded = await runUpgrade(upgradeOptions(fixture));
    check('an upgrade points the service at the candidate BEFORE restarting it, then supersedes the old root',
      upgraded.exitCode === 0 && upgraded.detailCode === 'upgrade-complete'
        && fixture.startedAt.join(',') === 'key-2.0.0'
        && fixture.pointer() === 'key-2.0.0'
        && existsSync(join(fixture.versionsRoot, 'key-2.0.0'))
        && !existsSync(join(fixture.versionsRoot, 'key-1.0.0'))
        && versionRootReceipt(fixture.m.home) === 'key-2.0.0',
      `${upgraded.detailCode}/started=${fixture.startedAt.join(',')}/pointer=${fixture.pointer()}`);
  }

  {
    // Without the pointer flip the restarted service comes back on the version it already had, the health
    // poll reads that old version every attempt, and a perfectly good candidate is rolled back. That was
    // `upgrade` on every Windows host: exit 3, `upgrade-rolled-back`, thirty times over.
    const fixture = versionedMachine();
    let observed = '';
    const upgraded = await runUpgrade({
      ...upgradeOptions(fixture),
      verifyBrokerVersion: async (_config, expected) => {
        observed = fixture.pointer();
        return observed === `key-${expected}`;
      },
    });
    check('the health check sees the candidate because the version the service execs moved with the binary',
      upgraded.exitCode === 0 && observed === 'key-2.0.0', `${upgraded.detailCode}/${observed}`);
  }

  {
    const fixture = versionedMachine();
    const rolledBack = await runUpgrade({
      ...upgradeOptions(fixture),
      verifyBrokerVersion: async (_config, version) => version === '1.0.0',
    });
    check('a rollback puts the pointer back before restarting, so the restored service is the old build',
      rolledBack.exitCode === 3 && rolledBack.detailCode === 'upgrade-rolled-back'
        && fixture.startedAt.join(',') === 'key-2.0.0,key-1.0.0'
        && fixture.pointer() === 'key-1.0.0'
        && existsSync(join(fixture.versionsRoot, 'key-1.0.0'))
        && !existsSync(join(fixture.versionsRoot, 'key-2.0.0'))
        && versionRootReceipt(fixture.m.home) === undefined,
      `${rolledBack.detailCode}/started=${fixture.startedAt.join(',')}/pointer=${fixture.pointer()}`);
    // A failed health check does not mean a dead candidate -- a cold start slower than the ~3 s window
    // fails it too, and the candidate is then still serving. `start` on a live unit is a no-op, so
    // without this stop the rollback reports the previous release restored while the candidate keeps
    // answering; on Windows `restore` would additionally delete the version root it is executing from.
    check('a rollback stops the candidate it started before deleting the version root it runs from',
      lastStopPrecedesRestore(fixture.calls)
        && fixture.calls.join(',') === 'stop,apply,start,stop,restore,start',
      fixture.calls.join(','));
  }

  {
    // The fault the journal phase exists for: the pointer has moved and the service has not been
    // restarted, so nothing running knows about it and only what was written down can undo it.
    const fixture = versionedMachine();
    const interrupted = await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'version-activated' });
    const journal = JSON.parse(readFileSync(join(fixture.m.home, 'upgrade-journal.json'), 'utf8')) as {
      phase: string;
      serviceVersion?: { fromVersionKey: string; toVersionKey: string };
    };
    const recovered = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch,
    });
    check('a crash between the pointer flip and the restart is undone from the journal alone',
      interrupted.exitCode === 4 && journal.phase === 'activating'
        && journal.serviceVersion?.fromVersionKey === 'key-1.0.0'
        && journal.serviceVersion?.toVersionKey === 'key-2.0.0'
        && recovered.detailCode === 'upgrade-interrupted-recovered'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
        && fixture.pointer() === 'key-1.0.0'
        && !existsSync(join(fixture.versionsRoot, 'key-2.0.0'))
        && versionRootReceipt(fixture.m.home) === 'key-1.0.0'
        // Both runs, in one sequence. The interrupted run stopped the service and applied the pointer,
        // then crashed; the recovery stops it AGAIN -- the crashed run may have got as far as starting
        // the candidate, and `restore` deletes the version root it would be executing from -- and only
        // then puts the pointer back and starts the old build. Was `apply,restore` before service
        // control was recorded here.
        && fixture.calls.join(',') === 'stop,apply,stop,restore,start'
        && lastStopPrecedesRestore(fixture.calls),
      `${journal.phase}/${recovered.detailCode}/pointer=${fixture.pointer()}/${fixture.calls.join(',')}`);
  }

  {
    // The version key is derived from the candidate's own build terms, so a candidate that will not name
    // them cannot be filed anywhere. Refused before the journal opens, rather than activated under a key
    // invented from the version -- which would name a directory the candidate itself never resolves.
    const fixture = versionedMachine();
    const refused = await runUpgrade({
      ...upgradeOptions(fixture),
      runBinary: async () => ({
        status: 'ok' as const,
        exitCode: 0,
        stdout: JSON.stringify({ version: '2.0.0', target: 'linux-x64', packaged: true, distribution: 'native' }),
        stderr: '',
      }),
    });
    check('a candidate that will not state its own build terms is refused where a version root is keyed on them',
      refused.detailCode === 'release-offline-self-check-failed'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
        && fixture.pointer() === 'key-1.0.0' && fixture.calls.length === 0,
      `${refused.detailCode}/${fixture.calls.join(',')}`);
  }

  {
    // A pointer that exists and cannot be read is the one case that must not be papered over: writing a
    // new root and pointing the service at it would leave nothing to point back to. Read before the
    // journal opens, so the answer is a refusal with the machine untouched rather than a rollback.
    const fixture = versionedMachine();
    const refused = await runUpgrade({
      ...upgradeOptions(fixture),
      service: {
        ...fixture.service,
        versions: {
          ...fixture.service.versions!,
          plan() { throw new Error('windows-active-install-unreadable'); },
        },
      },
    });
    check('an unreadable service pointer refuses the upgrade before the web root or the binary move',
      refused.exitCode === 1 && refused.detailCode === 'windows-active-install-unreadable'
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
        && !existsSync(join(fixture.m.home, 'upgrade-journal.json'))
        && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.staging-2.0.0'))
        && fixture.active(),
      `${refused.exitCode}/${refused.detailCode}`);
  }

  {
    // A crash BEFORE the activation must not write the pointer file at all. Recovery that rewrites a file
    // the service reads at every start, on a machine where nothing moved it, is a mutation with no cause.
    const fixture = versionedMachine();
    const interrupted = await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'binary-switched' });
    const recovered = await runUpgrade({
      ...upgradeOptions(fixture),
      fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch,
    });
    check('recovery from a phase the pointer could not have moved in never writes the pointer',
      interrupted.exitCode === 4 && recovered.detailCode === 'upgrade-interrupted-recovered'
        && fixture.pointer() === 'key-1.0.0'
        && !fixture.calls.includes('restore') && !fixture.calls.includes('apply'),
      `${recovered.detailCode}/${fixture.calls.join(',')}`);
  }

  // ---- An interrupted update that a later installation has replaced ---------------------------------
  //
  // The journal used to outlive the installer that ran over it. The next `update` then undid the newer
  // installation: on a host with version roots it put the old application back, pointed the service at a
  // root setup had already removed, and stopped there with the receipts still naming the newer build.
  const offline = { fetch: (async () => new Response('missing', { status: 503 })) as unknown as typeof fetch };
  const journalOpen = (home: string): boolean => existsSync(join(home, 'upgrade-journal.json'));
  const recordApplication = (home: string, bytes: string, version: string): void => {
    const state = inspectInstallState(home);
    if (!state.committed) throw new Error('fixture install missing');
    writeInstallState({
      ...state.state,
      resources: state.state.resources.map((item) => item.id === 'broker-binary'
        ? { ...item, ownership: { ...item.ownership, installedSha256: hash(bytes) } } : item),
      installer: { version },
    }, home);
  };
  /** What setup leaves once a later version is installed: its own root, and the older ones gone. */
  const installLater = (fixture: ReturnType<typeof versionedMachine>): void => {
    atomicWriteOwnerOnly(fixture.m.binary, 'later-binary-v1.5', { mode: 0o700 });
    recordApplication(fixture.m.home, 'later-binary-v1.5', '1.5.0');
    ensureOwnerOnlyDirectory(join(fixture.versionsRoot, 'key-1.5.0'));
    fixture.pointAt('key-1.5.0');
    for (const key of ['key-1.0.0', 'key-2.0.0']) rmSync(join(fixture.versionsRoot, key), { recursive: true, force: true });
    fixture.calls.length = 0;
  };

  {
    const fixture = versionedMachine();
    await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'version-activated' });
    installLater(fixture);
    const updated = await runUpgrade(upgradeOptions(fixture));
    check('an interrupted update that a later installation replaced is closed, and the update goes ahead',
      updated.exitCode === 0 && updated.detailCode === 'upgrade-complete'
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && readFileSync(join(fixture.m.home, 'bin', 'cosyncing.previous'), 'utf8') === 'later-binary-v1.5'
        && fixture.pointer() === 'key-2.0.0' && !fixture.calls.includes('restore') && !journalOpen(fixture.m.home),
      `${updated.detailCode}/pointer=${fixture.pointer()}/${fixture.calls.join(',')}`);
  }

  {
    const fixture = versionedMachine();
    await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'version-activated' });
    installLater(fixture);
    // The state the old recovery left behind: receipts naming the later build, the old bytes on disk.
    atomicWriteOwnerOnly(fixture.m.binary, 'old-binary-v1', { mode: 0o700 });
    const refused = await runUpgrade({ ...upgradeOptions(fixture), ...offline });
    check('an application that differs from the later receipt is left alone and sent to setup',
      refused.exitCode === 4 && refused.detailCode === 'upgrade-recovery-failed'
        && refused.summary.includes('upgrade-replaced-by-unfinished-install') && refused.summary.includes('cosy setup')
        && readFileSync(fixture.m.binary, 'utf8') === 'old-binary-v1'
        && fixture.pointer() === 'key-1.5.0' && fixture.calls.length === 0 && journalOpen(fixture.m.home),
      `${refused.summary}/${fixture.calls.join(',')}`);
  }

  {
    const fixture = versionedMachine();
    await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'version-activated' });
    rmSync(join(fixture.versionsRoot, 'key-1.0.0'), { recursive: true, force: true });
    fixture.calls.length = 0;
    const refused = await runUpgrade({ ...upgradeOptions(fixture), ...offline });
    check('a previous service version that is gone refuses recovery before the application, pointer or service move',
      refused.exitCode === 4 && refused.detailCode === 'upgrade-recovery-failed'
        && refused.summary.includes('windows-service-environment-missing') && refused.summary.includes('cosy setup')
        && readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && fixture.pointer() === 'key-2.0.0' && fixture.calls.length === 0 && journalOpen(fixture.m.home),
      `${refused.summary}/pointer=${fixture.pointer()}/${fixture.calls.join(',')}`);
  }

  {
    const fixture = versionedMachine();
    await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'receipt-committed' });
    rmSync(join(fixture.versionsRoot, 'key-1.0.0'), { recursive: true, force: true });
    fixture.calls.length = 0;
    await runUpgrade({ ...upgradeOptions(fixture), ...offline });
    const state = inspectInstallState(fixture.m.home);
    check('a recorded candidate whose previous service version is gone is kept rather than undone',
      readFileSync(fixture.m.binary, 'utf8') === candidate.toString()
        && state.committed && (state.state.installer as any)?.version === '2.0.0'
        && fixture.pointer() === 'key-2.0.0' && !fixture.calls.includes('restore') && !journalOpen(fixture.m.home),
      `pointer=${fixture.pointer()}/${fixture.calls.join(',')}`);
  }

  {
    // No version roots here, so nothing failed: the newer installation was simply downgraded.
    const fixture = upgradeMachine();
    await runUpgrade({ ...upgradeOptions(fixture), faultAfter: 'binary-switched' });
    atomicWriteOwnerOnly(fixture.m.binary, 'later-binary-v1.5', { mode: 0o700 });
    recordApplication(fixture.m.home, 'later-binary-v1.5', '1.5.0');
    await runUpgrade({ ...upgradeOptions(fixture), ...offline });
    check('a replaced update never downgrades the later installation, and its leftovers go with the journal',
      readFileSync(fixture.m.binary, 'utf8') === 'later-binary-v1.5' && !journalOpen(fixture.m.home)
        && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.previous'))
        && !existsSync(join(fixture.m.home, 'bin', 'cosyncing.staging-2.0.0')),
      readFileSync(fixture.m.binary, 'utf8'));
  }

  {
    const fixture = versionedMachine();
    const versions = fixture.service.versions!;
    const failed = await runUpgrade({ ...upgradeOptions(fixture), service: { ...fixture.service,
      versions: { ...versions, plan: (...args) => {
        const activation = versions.plan(...args)!;
        return { ...activation, apply: async () => {
          throw Object.assign(new Error('EACCES activating Windows service https://user:password@example.invalid/file?token=private-secret Bearer private-credential'), { code: 'EACCES' });
        } };
      } } } });
    check('service activation failures retain the OS error while removing credential text from terminal and saved diagnostics',
      failed.status === 'rolled-back' && failed.failure?.phase === 'activating-service'
        && failed.failure.code === 'EACCES' && failed.summary.includes('EACCES')
        && !JSON.stringify(failed).includes('private-secret') && !JSON.stringify(failed).includes('private-credential')
        && !JSON.stringify(failed).includes('user:password')
        && readUpgradeFailureDiagnostic(fixture.m.home)?.detail === failed.failure.detail,
      failed.summary);
  }

  // CLI grammar keeps all lifecycle flags explicit and alias-aware.
  {
    const calls: string[] = [];
    const writer = { write() {} };
    const dependencies = {
      buildInfo: BUILD,
      invocation: 'cosy',
      stdout: writer,
      stderr: writer,
      runStatus: async () => { calls.push('status'); return { exitCode: 0 }; },
      runServiceCommand: async ({ action }: { action: 'start' | 'stop' | 'restart' }) => { calls.push(action); return { exitCode: 0 }; },
      runLogs: async ({ lines }: { lines: number }) => { calls.push(`logs:${lines}`); return { exitCode: 0 }; },
      runRepair: async ({ allowLegacyIntegrations }: { allowLegacyIntegrations: boolean }) => { calls.push(`repair:${allowLegacyIntegrations}`); return { exitCode: 0 }; },
      runUpgrade: async ({ manifestUrl }: { manifestUrl?: string }) => { calls.push(`upgrade:${manifestUrl}`); return { exitCode: 0 }; },
      runUninstall: async ({ purgeData, confirmPurgeData }: { purgeData: boolean; confirmPurgeData: boolean }) => { calls.push(`uninstall:${purgeData}:${confirmPurgeData}`); return { exitCode: 0 }; },
    } as Parameters<typeof runCli>[1];
    await runCli(['status', '--json'], dependencies);
    await runCli(['restart'], dependencies);
    await runCli(['logs', '--lines', '42'], dependencies);
    await runCli(['repair', '--yes', '--accept-legacy-integrations'], dependencies);
    await runCli(['upgrade', '--yes', '--manifest', 'https://releases.example/manifest.json'], dependencies);
    await runCli(['uninstall', '--yes', '--purge-data', '--confirm-purge-data'], dependencies);
    check('CLI parses status/service/logs/repair/upgrade/uninstall with explicit destructive gates',
      calls.join('|') === 'status|restart|logs:42|repair:true|upgrade:https://releases.example/manifest.json|uninstall:true:true', calls.join('|'));

    // The unreadable-roster line tells the operator to run a command; that command has to exist and
    // has to be one that helps. It names `logs` rather than `doctor` because doctor reads only
    // fixed-size documents — it never looks at the roster, so it would report a healthy broker and
    // leave the line unexplained. Bound to the parser above rather than to a string: the command in
    // the copy is extracted and re-run through the real CLI, so renaming or dropping it fails here.
    for (const language of ['en', 'zh-Hans'] as const) {
      const line = cliMessages(language).status.sessions(
        { sessions: 'unreadable' } as unknown as LifecycleStatusReport,
        cliPaint(false),
      );
      const named = line.match(new RegExp(`${PRODUCT_IDENTITY.primaryBinary} ([a-z-]+)`))?.[1];
      calls.length = 0;
      if (named) await runCli([named, '--lines', '42'], dependencies);
      check(`the ${language} unreadable-roster line names a command the CLI actually runs`,
        named === 'logs' && calls.join('|') === 'logs:42',
        `named=${named} line=${line} calls=${calls.join('|')}`);
    }
  }
} finally {
  for (const root of cleanup) rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
  console.error(`\nFAIL: ${failed.length}/${results.length} broker-lifecycle checks failed.`);
  process.exit(1);
}
console.log(`\nPASS ${results.length}/${results.length} broker-lifecycle checks`);
