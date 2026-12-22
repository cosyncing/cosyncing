#!/usr/bin/env bun
/** CLI command, first-run, packaging, and foreground-lifecycle acceptance. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  captureProcessOutput,
  settledProcessOutput,
  waitForBrokerHealth,
  type ProcessOutputCapture,
} from '../helpers/isolated-broker-fixture.ts';
import { runCli, type BrokerRuntimeHandle, type CliDependencies } from '../../src/cli/cli.ts';
import {
  cliMessages,
  persistedCliLanguage,
  renderUninstallPlan,
  renderUninstallResult,
  translateUpgradeTextToChinese,
} from '../../src/cli/cli-i18n.ts';
import {
  RELEASE_DOWNLOAD_PROXY_HINT,
  releaseDownloadFailureSummary,
  type ReleaseDownloadAttempt,
} from '../../src/updates/release-download.ts';
import {
  BUILD_INFO,
  BUILD_INFO_SCHEMA_VERSION,
  type BuildInfo,
} from '../../src/runtime/build-info.ts';
import { committedInstallState } from '../../src/installation/install-state.ts';
import { defaultBrokerConfig, writeBrokerConfig } from '../../src/runtime/configuration.ts';
import { ensureInstallationCredentials } from '../../src/security/credentials.ts';
import { PRODUCT_IDENTITY } from '../../../protocol/src/product.ts';
import { detectBrokerServiceBoundary } from '../../src/runtime/service-boundary.ts';
import { ArtifactStore } from '../../src/artifacts/artifact-store.ts';
import { loadOrCreateBrokerInstanceId } from '../../src/runtime/broker-instance.ts';
import {
  codexTuiReadinessCheck,
  type DoctorReport,
} from '../../src/installation/doctor.ts';
import type { SetupCheck } from '../../../adapter-api/src/index.ts';
import { writeSetupState } from '../../src/installation/setup-state.ts';

const ROOT = join(import.meta.dir, '../../../../..');
const results: { name: string; ok: boolean; detail?: string }[] = [];

function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(message: string): never {
  throw new Error(message);
}

function buildInfo(packaged: boolean): Readonly<BuildInfo> {
  return {
    schemaVersion: 2,
    version: '1.2.3',
    commit: 'abc123',
    buildDate: '2026-07-16T00:00:00.000Z',
    target: 'bun-linux-x64',
    // `packaged` is derived from the distribution kind in real builds; the fixture keeps them consistent so
    // a CLI surface that branches on either one sees the same artifact it would in production.
    distribution: packaged ? 'native' : 'source',
    packaged,
    dirty: false,
    schemaVersions: BUILD_INFO.schemaVersions,
    contract: BUILD_INFO.contract,
  };
}

async function callCli(
  args: string[],
  overrides: CliDependencies = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    buildInfo: buildInfo(false),
    inspectInstallState: () => ({
      committed: false,
      path: '/tmp/does-not-exist/install-state.json',
      reason: 'missing',
    }),
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    ...overrides,
  });
  return { code, stdout, stderr };
}

const originalCliHome = process.env.COSYNCING_HOME;
const pureCliHome = mkdtempSync(join(tmpdir(), 'cosyncing-cli-unit-'));
process.env.COSYNCING_HOME = pureCliHome;

// Pure command behavior: importing cli.ts above must not start a listener or write user state.
{
  const help = await callCli(['--help']);
  check('source help uses cosy for command examples and keeps the canonical product name',
    help.code === 0
      && help.stdout.includes('cosyncing broker CLI')
      && help.stdout.includes('  cosy broker [--dev-bypass-first-run]')
      && help.stdout.includes('  cosy help')
      && !help.stdout.includes('  cosyncing broker')
      && help.stdout.includes('cosy command'));
  const brokerHelp = await callCli(['broker', '--help']);
  check('broker --help stays read-only and bypasses first-run inspection',
    brokerHelp.code === 0 && brokerHelp.stdout.includes('  cosy broker'));

  const invalid = await callCli(['wat']);
  check('unknown command exits 2 with bounded guidance',
    invalid.code === 2 && invalid.stderr.includes('unknown command') && invalid.stderr.includes("cosyncing help"));

  let aliasedUpgradeCalls = 0;
  const aliasedUpgrade = await callCli(['update', '--yes', '--json'], {
    runUpgrade: async (options) => {
      if (options.yes && options.json && options.manifestUrl === undefined) aliasedUpgradeCalls += 1;
      return { exitCode: 0 };
    },
  });
  check('update dispatches as an exact upgrade alias',
    aliasedUpgrade.code === 0 && aliasedUpgradeCalls === 1
      && help.stdout.includes('(alias: update)'));

  // `cosy update` is a long command people sit and watch: each step is said as it starts, and the run closes
  // with the broker in green or red and any setup notice. `--json` is what the app's update button parses, so
  // it stays one document with neither progress nor colour in it.
  {
    const transaction: NonNullable<CliDependencies['upgradeTransaction']> = async (options) => {
      options.progress?.({ step: 'downloading', version: '2.0.0' });
      options.progress?.({ step: 'checking-service' });
      options.progress?.({ step: 'starting-service' });
      return {
        schemaVersion: 1, status: 'complete', exitCode: 0, detailCode: 'upgrade-complete',
        summary: 'Upgraded cosyncing from 1.0.0 to 2.0.0.', fromVersion: '1.0.0', toVersion: '2.0.0',
        recoveredInterruptedUpgrade: false,
        brokerCheck: { status: 'started', detailCode: 'broker-check-started',
          summary: 'The broker service was stopped, so it was started: cosyncing 2.0.0 is answering at http://127.0.0.1:7734.' },
        setupCheck: { status: 'recommended', detailCode: 'setup-refresh-recommended', items: [{ id: 'pi.bridge',
          detailCode: 'bridge-owned-stale', summary: 'The installed Pi bridge is a receipt-proven older packaged version.',
          command: 'cosyncing setup' }] },
      };
    };
    const human = await callCli(['update', '--yes'], { upgradeTransaction: transaction, colorize: true });
    check('a human update says each step as it starts, then its summary, the broker in green, and the setup notice',
      human.code === 0 && human.stdout === [
        'Downloading and verifying cosyncing 2.0.0…',
        'Checking the broker service…',
        'The broker service is stopped; starting it…',
        'Upgraded cosyncing from 1.0.0 to 2.0.0.',
        '\u001b[32mThe broker service was stopped, so it was started: cosyncing 2.0.0 is answering at http://127.0.0.1:7734.\u001b[0m',
        '\u001b[33mSetup recommended: this update left these out of date.\u001b[0m',
        '  - The installed Pi bridge is a receipt-proven older packaged version. Run \u001b[33mcosyncing setup\u001b[0m.',
        '',
      ].join('\n'),
      JSON.stringify(human.stdout));
    const machine = await callCli(['update', '--yes', '--json'], { upgradeTransaction: transaction, colorize: true });
    const parsed = (() => { try { return JSON.parse(machine.stdout); } catch { return undefined; } })();
    check('update --json stays one parseable document that carries both checks, with no progress or colour',
      machine.code === 0 && parsed?.brokerCheck?.status === 'started' && parsed?.setupCheck?.status === 'recommended'
        && !machine.stdout.includes('\u001b[') && !machine.stdout.includes('Downloading'),
      machine.stdout);
  }

  // `cosyncing claude-mod refresh` is the verb the self-upgrade runs on the binary it just installed,
  // so its argument surface is part of that handoff: --json for the caller to read, and --home because
  // the child is spawned with a minimal environment and cannot inherit COSYNCING_HOME.
  {
    const seen: Array<{ json: boolean; home?: string }> = [];
    const refreshed = await callCli(['claude-mod', 'refresh', '--json', '--home', '/tmp/state-home'], {
      runClaudeModRefresh: async (options) => {
        seen.push({ json: options.json, ...(options.home ? { home: options.home } : {}) });
        options.stdout.write('{"status":"refreshed","detailCode":"claude-mod-refreshed"}\n');
        return { exitCode: 0 };
      },
    });
    const notNeeded = await callCli(['claude-mod', 'refresh'], {
      runClaudeModRefresh: async (options) => {
        options.stdout.write('The cosyncing Claude mod is not on offer on this host; nothing was changed.\n');
        return { exitCode: 0 };
      },
    });
    const refused = await callCli(['claude-mod', 'refresh', '--json'], {
      runClaudeModRefresh: async (options) => {
        options.stdout.write('{"status":"failed","detailCode":"claude-mod-refresh-refused-policy_blocked"}\n');
        return { exitCode: 1 };
      },
    });
    const badVerb = await callCli(['claude-mod', 'frobnicate']);
    const relativeHome = await callCli(['claude-mod', 'refresh', '--home', 'state-home']);
    const missingHome = await callCli(['claude-mod', 'refresh', '--home']);
    const duplicate = await callCli(['claude-mod', 'refresh', '--json', '--json']);
    check('claude-mod refresh takes --json and an absolute --home, and passes both through',
      refreshed.code === 0 && seen.length === 1 && seen[0]!.json === true && seen[0]!.home === '/tmp/state-home',
      JSON.stringify({ code: refreshed.code, seen }));
    check('a refresh the host does not need exits 0 on stdout',
      notNeeded.code === 0 && notNeeded.stdout.includes('not on offer') && notNeeded.stderr === '',
      `${notNeeded.code}/${notNeeded.stderr}`);
    // The upgrade reads the child's JSON, so a refusal has to leave the process as well as the payload.
    check('a refused claude-mod refresh exits 1 so its caller can say so',
      refused.code === 1 && refused.stdout.includes('claude-mod-refresh-refused-policy_blocked'),
      `${refused.code}/${refused.stdout}`);
    check('claude-mod rejects a verb it does not have',
      badVerb.code === 2 && badVerb.stderr.includes("expected 'refresh'"), `${badVerb.code}/${badVerb.stderr}`);
    check('claude-mod refresh refuses a relative, missing or duplicated option',
      relativeHome.code === 2 && missingHome.code === 2 && duplicate.code === 2,
      `${relativeHome.code}/${missingHome.code}/${duplicate.code}`);
    check('the help lists claude-mod refresh next to the commands the upgrade chain uses',
      help.stdout.includes('claude-mod refresh'), '');
  }
  // `cosyncing bridge refresh` is the Pi/omp counterpart the self-upgrade runs on the same binary, so it
  // takes the same two options and must not be confused with the mod's verb.
  {
    const seen: Array<{ json: boolean; home?: string }> = [];
    let modCalls = 0;
    const refreshed = await callCli(['bridge', 'refresh', '--json', '--home', '/tmp/state-home'], {
      runBridgeRefresh: async (options) => {
        seen.push({ json: options.json, ...(options.home ? { home: options.home } : {}) });
        options.stdout.write('{"status":"refreshed","detailCode":"bridge-refreshed","refreshed":["pi-bridge"]}\n');
        return { exitCode: 0 };
      },
      runClaudeModRefresh: async () => {
        modCalls += 1;
        return { exitCode: 0 };
      },
    });
    const badVerb = await callCli(['bridge', 'install']);
    const relativeHome = await callCli(['bridge', 'refresh', '--home', 'state-home']);
    const unknown = await callCli(['bridge', 'refresh', '--yes']);
    check('bridge refresh takes --json and an absolute --home and runs only the bridge refresh',
      refreshed.code === 0 && modCalls === 0 && seen.length === 1
        && seen[0]!.json === true && seen[0]!.home === '/tmp/state-home'
        && refreshed.stdout.includes('"bridge-refreshed"'),
      JSON.stringify({ code: refreshed.code, seen, modCalls }));
    check('bridge rejects a verb it does not have and refresh refuses a relative home or an unknown option',
      badVerb.code === 2 && badVerb.stderr.includes("bridge: expected 'refresh'")
        && relativeHome.code === 2 && relativeHome.stderr.includes('bridge refresh: --home must be an absolute path')
        && unknown.code === 2 && unknown.stderr.includes('bridge refresh: unknown or duplicate option'),
      `${badVerb.code}/${badVerb.stderr}/${relativeHome.stderr}/${unknown.stderr}`);
    check('the help lists bridge refresh beside claude-mod refresh',
      help.stdout.includes('bridge refresh [--json] [--home <state-dir>]'), '');
  }

  const cliSource = readFileSync(join(ROOT, 'packages/typescript/broker/src/cli/cli.ts'), 'utf8');
  const upgradeConfirmation = cliSource.match(/confirmAction\(text\.confirm,\s*(true|false)\)/);
  check('interactive signed-release upgrades default their confirmation to Yes',
    upgradeConfirmation?.[1] === 'true'
      && cliMessages('en').update.confirm === 'Download, verify, switch, and health-check the next signed cosyncing release?'
      && /async function confirmAction\(message: string, initialValue = false\)/.test(cliSource),
    upgradeConfirmation?.[0] ?? '(upgrade confirmation not found)');

  const version = await callCli(['version', '--json']);
  const parsed = JSON.parse(version.stdout);
  check('version --json has the stable, redacted schema',
    version.code === 0 && parsed.schemaVersion === BUILD_INFO_SCHEMA_VERSION && parsed.product === 'cosyncing' &&
      parsed.binary === 'cosyncing' && parsed.alias === 'cosy' && parsed.version === '1.2.3' &&
      parsed.packaged === false && parsed.dirty === false &&
      JSON.stringify(parsed.schemaVersions) === JSON.stringify(BUILD_INFO.schemaVersions) &&
      JSON.stringify(parsed.contract) === JSON.stringify(BUILD_INFO.contract) &&
      !('home' in parsed) && !('environment' in parsed));

  // `packaged` alone cannot answer "may this build install a signed native binary over itself". The
  // distribution kind is the field that can, so it has to be on the public surface — and it has to stay
  // consistent with the boolean derived from it, or two callers reading different fields would disagree.
  const packagedVersion = JSON.parse(
    (await callCli(['version', '--json'], { buildInfo: buildInfo(true) })).stdout,
  );
  check('version --json publishes the distribution kind alongside the derived packaged flag',
    parsed.distribution === 'source' && parsed.packaged === false
      && packagedVersion.distribution === 'native' && packagedVersion.packaged === true);

  let pairCalls = 0;
  const urlFreeJsonPair = await callCli(['pair', '--json'], {
    runPair: async () => { pairCalls += 1; return { exitCode: 0, detailCode: 'pairing-created' }; },
  });
  const compatibleJsonPair = await callCli(
    ['pair', '--json', '--broker-url', 'https://broker.example.com'],
    {
      runPair: async (options) => {
        if (options.json && options.brokerUrl === 'https://broker.example.com') pairCalls += 1;
        return { exitCode: 0, detailCode: 'pairing-created' };
      },
    },
  );
  check('pair --json requires the URL fields promised by schemaVersion 1',
    urlFreeJsonPair.code === 2
      && urlFreeJsonPair.stderr.includes('--json requires --broker-url')
      && compatibleJsonPair.code === 0
      && pairCalls === 1);

  // The installer's pairing handoff is a shell script calling these two commands, so the argument surface
  // IS its contract. `status --readiness` exists because the full report reads the session roster, which
  // re-opens a whole-roster sweep on a broker whose 4s TTL has lapsed: the probe used to add the very load
  // that made the broker look unready, and one missed sample skipped the handoff. `pair --status` exists
  // because the client deletes the offer file before it asks for its credential, so only the broker can
  // say whether a pairing id was redeemed -- and asking again with `pair` would mint a second offer.
  {
    // One record per call: a single mutable "last seen" would be overwritten by the very next invocation,
    // which is the difference being asserted here.
    const seen: Array<{ json: boolean; readiness: boolean }> = [];
    const captureStatus: CliDependencies = {
      runStatus: async (options) => {
        seen.push({ json: options.json, readiness: options.readiness === true });
        return { exitCode: 0 };
      },
    };
    const readiness = await callCli(['status', '--json', '--readiness'], captureStatus);
    const plainStatus = await callCli(['status', '--json'], captureStatus);
    const readinessWithoutJson = await callCli(['status', '--readiness'], captureStatus);
    const duplicateFlag = await callCli(['status', '--json', '--json', '--readiness'], captureStatus);
    const unknownFlag = await callCli(['status', '--verbose'], captureStatus);
    check('status --json --readiness asks the readiness question and plain status never does',
      readiness.code === 0 && plainStatus.code === 0
        && seen.length === 2
        && seen[0]?.json === true && seen[0]?.readiness === true
        && seen[1]?.json === true && seen[1]?.readiness === false,
      JSON.stringify(seen));
    check('status --readiness without --json is refused rather than rendered as a guess',
      readinessWithoutJson.code === 2
        && readinessWithoutJson.stderr.includes('add --json'),
      readinessWithoutJson.stderr.trim());
    check('status still rejects a duplicated or unknown flag instead of reading through it',
      duplicateFlag.code === 2 && unknownFlag.code === 2, `${duplicateFlag.code}/${unknownFlag.code}`);

    let reported: { id?: string; seconds?: number } = {};
    const capturePair: CliDependencies = {
      runPair: async (options) => {
        reported = { id: options.statusPairingId, seconds: options.statusTimeoutSeconds };
        return { exitCode: 0, detailCode: 'pairing-accepted' };
      },
    };
    const statusOfPair = await callCli(
      ['pair', '--status', 'pair_fixturepairingid00000', '--json', '--timeout', '30'], capturePair);
    const statusWaits = await callCli(
      ['pair', '--status', 'pair_fixturepairingid00000', '--wait'], capturePair);
    const statusWithUrl = await callCli(
      ['pair', '--status', 'pair_fixturepairingid00000', '--broker-url', 'https://broker.example.com'],
      capturePair);
    const orphanTimeout = await callCli(['pair', '--timeout', '30'], capturePair);
    const outOfRangeTimeout = await callCli(
      ['pair', '--status', 'pair_fixturepairingid00000', '--timeout', '121'], capturePair);
    const missingId = await callCli(['pair', '--status', '--json'], capturePair);
    check('pair --status carries the pairing id and its bound to the report path',
      statusOfPair.code === 0
        && reported.id === 'pair_fixturepairingid00000' && reported.seconds === 30,
      JSON.stringify(reported));
    check('pair --status cannot also wait, name a URL, or label a device: it creates nothing',
      statusWaits.code === 2 && statusWaits.stderr.includes('takes no --wait')
        && statusWithUrl.code === 2 && orphanTimeout.code === 2
        && outOfRangeTimeout.code === 2 && missingId.code === 2,
      `${statusWaits.code}/${statusWithUrl.code}/${orphanTimeout.code}/${outOfRangeTimeout.code}/${missingId.code}`);
    const usage = await callCli(['--help']);
    check('the published usage names both handoff commands',
      usage.stdout.includes('status [--json] [--readiness]')
        && usage.stdout.includes('pair --status <pairing-id> [--timeout <seconds>] [--json]'),
      usage.stdout.split('\n').filter((line) => line.includes('pair') || line.includes('status'))
        .join(' | '));
  }

  let setupCalls = 0;
  const missingOwnershipAck = await callCli(['setup', '--yes'], {
    runSetup: async () => { setupCalls += 1; return { exitCode: 0 }; },
  });
  const acceptedSetup = await callCli([
    'setup',
    '--yes',
    '--accept-managed-runtime-ownership',
    '--enable-systemd-lingering',
  ], {
    runSetup: async (options) => {
      setupCalls += options.acceptManagedRuntimeOwnership
          && options.enableSystemdLingering
          && options.installAgentSkill
        ? 1
        : 100;
      return { exitCode: 0 };
    },
  });
  let optOutSeen = false;
  const optedOutSetup = await callCli([
    'setup',
    '--yes',
    '--accept-managed-runtime-ownership',
    '--no-install-agent-skill',
  ], {
    runSetup: async (options) => {
      optOutSeen = options.installAgentSkill === false;
      return { exitCode: 0 };
    },
  });
  let migrationFlagsSeen = false;
  const acceptedMigrations = await callCli([
    'setup',
    '--yes',
    '--accept-managed-runtime-ownership',
    '--replace-legacy-pi-bridge',
    '--upgrade-legacy-agent-skill',
  ], {
    runSetup: async (options) => {
      migrationFlagsSeen = options.replaceLegacyPiBridge && options.upgradeLegacyAgentSkill;
      return { exitCode: 0 };
    },
  });
  const migrationWithoutYes = await callCli(['setup', '--replace-legacy-pi-bridge'], {
    runSetup: async () => ({ exitCode: 0 }),
  });
  check('non-interactive setup requires explicit ownership acknowledgement and separate lingering consent',
    missingOwnershipAck.code === 2
      && missingOwnershipAck.stderr.includes('managed-runtime-ownership-acknowledgement-required')
      && acceptedSetup.code === 0 && setupCalls === 1
      && optedOutSetup.code === 0 && optOutSeen);
  check('legacy setup migrations require --yes and carry separate explicit consent flags',
    acceptedMigrations.code === 0 && migrationFlagsSeen
      && migrationWithoutYes.code === 2
      && migrationWithoutYes.stderr.includes('non-interactive setup flags require --yes'));

  const restartReport = {
    status: 'restart-required' as const,
    customSocket: false,
    staleCandidatePids: [101, 102, 103, 104, 105, 106, 107, 108],
    staleCandidateCount: 12,
    message: `cosyncing started Codex's shared server. Close and reopen 12 already-running Codex terminal(s) so they join it. Use Resume to keep working in the same threads. New Codex terminals will connect automatically.`,
  };
  const doctorFixture = (
    readiness: Parameters<typeof codexTuiReadinessCheck>[0],
    packageOk = true,
  ): DoctorReport => {
    const packageCheck: SetupCheck = packageOk
      ? {
          id: 'package.skill/cosyncing/SKILL.md',
          status: 'pass',
          detailCode: 'asset-ok',
          summary: 'Packaged asset is verified.',
        }
      : {
          id: 'package.skill/cosyncing/SKILL.md',
          status: 'fail',
          detailCode: 'asset-missing',
          summary: 'Packaged asset is missing.',
          remediation: { kind: 'command', command: 'cosyncing repair', message: 'Repair the package.' },
        };
    const readinessCheck = codexTuiReadinessCheck(readiness);
    return {
      schemaVersion: 1,
      product: 'cosyncing',
      version: '1.2.3',
      effects: 'forbidden',
      ok: packageOk,
      summary: {
        pass: packageOk ? 1 : 0,
        warn: readinessCheck.status === 'warn' ? 1 : 0,
        fail: packageOk ? 0 : 1,
        skip: readinessCheck.status === 'skip' ? 1 : 0,
      },
      minimumVersions: [],
      sections: [
        { id: 'package', title: 'Package', checks: [packageCheck] },
        { id: 'agents', title: 'Coding agents', checks: [readinessCheck] },
      ],
    };
  };
  const doctorWarning = await callCli(['doctor'], {
    inspectRuntimeAssets: () => ({
      schemaVersion: 1,
      ok: true,
      checks: [],
    }),
    collectDoctorReport: async () => doctorFixture(restartReport),
  });
  check(
    'doctor prints terminal readiness as [warning] and exits 0',
    doctorWarning.code === 0 &&
      doctorWarning.stdout.includes('[warning] codex.terminal-readiness:') &&
      doctorWarning.stdout.includes('12 already-running Codex terminals must be reopened'),
    doctorWarning.stdout.trim(),
  );

  const doctorUnknown = await callCli(['doctor', '--json'], {
    inspectRuntimeAssets: () => ({
      schemaVersion: 1,
      ok: true,
      checks: [],
    }),
    collectDoctorReport: async () => doctorFixture(restartReport),
  });
  const doctorJson = JSON.parse(doctorUnknown.stdout) as DoctorReport;
  const readinessJsonCheck = doctorJson.sections.flatMap((section) => section.checks)
    .find((check) => check.id === 'codex.terminal-readiness');
  check(
    'doctor JSON folds Codex readiness into the redacted stable check schema',
    doctorUnknown.code === 0 &&
      doctorUnknown.stdout.includes('"schemaVersion": 1') &&
      readinessJsonCheck?.detailCode === 'terminal-restart-required' &&
      readinessJsonCheck.evidence?.count === 12 &&
      !doctorUnknown.stdout.includes('101') &&
      !doctorUnknown.stdout.includes('codexTerminalSync'),
    doctorUnknown.stdout.trim(),
  );

  const badAssetAndWarning = await callCli(['doctor'], {
    inspectRuntimeAssets: () => ({
      schemaVersion: 1,
      ok: false,
      checks: [{ id: 'skill/cosyncing/SKILL.md', required: true, status: 'missing', detail: 'missing-test-fixture' }],
    }),
    collectDoctorReport: async () => doctorFixture(restartReport, false),
  });
  check(
    'doctor exits 1 for missing assets even when readiness is only a warning',
    badAssetAndWarning.code === 1 && badAssetAndWarning.stdout.includes('[error]'),
  );

  const doctorInconclusive = await callCli(['doctor'], {
    inspectRuntimeAssets: () => ({
      schemaVersion: 1,
      ok: true,
      checks: [],
    }),
    collectDoctorReport: async () => doctorFixture({
      status: 'unknown',
      customSocket: false,
      staleCandidatePids: [],
      message: 'metadata scanner crashed at /private/socket',
    }),
  });
  check(
    'doctor renders inconclusive readiness without raw probe detail',
    doctorInconclusive.code === 0 &&
      doctorInconclusive.stdout.includes('[warning] codex.terminal-readiness: Codex terminal attachment could not be confirmed safely.') &&
      !doctorInconclusive.stdout.includes('/private/socket'),
    doctorInconclusive.stdout.trim(),
  );

  writeSetupState({ language: 'zh-Hans' }, pureCliHome);
  const chineseDoctor = await callCli(['doctor'], {
    inspectRuntimeAssets: () => ({ schemaVersion: 1, ok: true, checks: [] }),
    collectDoctorReport: async () => doctorFixture(restartReport),
  });
  const chineseDoctorJson = await callCli(['doctor', '--json'], {
    inspectRuntimeAssets: () => ({ schemaVersion: 1, ok: true, checks: [] }),
    collectDoctorReport: async () => doctorFixture(restartReport),
  });
  const parsedChineseDoctorJson = JSON.parse(chineseDoctorJson.stdout) as DoctorReport;
  check('human doctor follows setup-state.json.language while doctor --json stays English and schema-identical',
    chineseDoctor.stdout.includes('cosyncing 诊断')
      && chineseDoctor.stdout.includes('软件包')
      && chineseDoctor.stdout.includes('[警告] codex.terminal-readiness:')
      && chineseDoctor.stdout.includes('需要重新打开 12 个正在运行的 Codex 终端')
      && chineseDoctor.stdout.includes('汇总：')
      && parsedChineseDoctorJson.sections[0]?.title === 'Package'
      && parsedChineseDoctorJson.sections[1]?.checks[0]?.summary.includes('12 already-running Codex terminals') === true,
    chineseDoctor.stdout.trim());

  const plan = {
    schemaVersion: 1 as const,
    actions: [{ id: 'binary.remove.broker-binary', target: '/fixture/bin/cosyncing', legacy: false }],
    warnings: [],
    advisories: [{
      detailCode: 'acquisition-package-preserved',
      summary: 'The installed binary will be removed; npm uninstall -g cosyncing remains separate.',
    }],
    purgeInventory: [{ id: 'state', path: '/fixture/state' }],
  };
  const planBefore = JSON.stringify(plan);
  const chinesePlan = renderUninstallPlan(plan, persistedCliLanguage(pureCliHome));
  const result = {
    schemaVersion: 1 as const,
    status: 'complete' as const,
    exitCode: 0 as const,
    detailCode: 'uninstall-complete',
    summary: 'Owned integrations were removed; durable state and artifact cache were preserved. The command stays on PATH; npm uninstall -g cosyncing.',
    actions: ['binary.remove.broker-binary'],
  };
  const resultBefore = JSON.stringify(result);
  const chineseResult = renderUninstallResult(result, {
    purgeData: false,
    acquisitionPackagePreserved: true,
  }, persistedCliLanguage(pureCliHome));
  const copyEditedResult = { ...result, summary: 'English copy changed completely.' };
  const chinesePurgedResult = renderUninstallResult(copyEditedResult, {
    purgeData: true,
    acquisitionPackagePreserved: false,
  }, persistedCliLanguage(pureCliHome));
  check('uninstall terminal copy localizes without changing action ids, targets, plan identity, or result data',
    chinesePlan.includes('卸载计划（1 个自有操作）')
      && chinesePlan.includes('binary.remove.broker-binary: /fixture/bin/cosyncing')
      && chinesePlan.includes('确认前请注意')
      && chinesePlan.includes('清除目录')
      && chineseResult.includes('自有集成已移除')
      && chineseResult.includes('npm uninstall -g cosyncing')
      && chinesePurgedResult === '自有集成和两个已确认的持久目录均已移除。'
      && JSON.stringify(plan) === planBefore
      && JSON.stringify(result) === resultBefore,
    `${chinesePlan.trim()} | ${chineseResult}`);

  // The update a person who set up in Chinese watches: every line they read is Chinese, while --json stays
  // the English document the app parses.
  {
    const summary = 'Upgraded cosyncing from 1.0.0 to 2.0.0. Updated the installer-owned desktop client to 2.0.0; '
      + 'open it again to connect. The cosyncing Claude mod is current.';
    const transaction: NonNullable<CliDependencies['upgradeTransaction']> = async (options) => {
      options.progress?.({ step: 'downloading', version: '2.0.0' });
      options.progress?.({ step: 'restarting', version: '2.0.0' });
      options.progress?.({ step: 'still-starting', version: '2.0.0', elapsedSeconds: 12 });
      options.progress?.({ step: 'refreshing-claude-mod' });
      return {
        schemaVersion: 1, status: 'complete', exitCode: 0, detailCode: 'upgrade-complete', summary,
        fromVersion: '1.0.0', toVersion: '2.0.0', recoveredInterruptedUpgrade: false,
        brokerCheck: { status: 'ready', detailCode: 'broker-check-ready',
          summary: 'cosyncing 2.0.0 is running and answering at http://127.0.0.1:7734.' },
        setupCheck: { status: 'recommended', detailCode: 'setup-refresh-recommended', items: [
          { id: 'pi.bridge', detailCode: 'bridge-owned-stale',
            summary: 'The installed Pi bridge is a receipt-proven older packaged version.', command: 'cosyncing setup' },
          // A finding a newer installed build words in a way this build has no Chinese for.
          { id: 'service.proxy', detailCode: 'service-proxy-stale',
            summary: 'A sentence a newer installed build wrote.', command: 'cosyncing repair' },
        ] },
      };
    };
    const human = await callCli(['update', '--yes'], { upgradeTransaction: transaction, colorize: false });
    check('a human update in a Chinese setup says its steps, summary, broker line and setup notice in Chinese',
      human.code === 0 && human.stdout === [
        '正在下载并验证 cosyncing 2.0.0…',
        '正在将 broker 服务切换到 2.0.0…',
        'cosyncing 2.0.0 已在监听端口，仍在启动（12 秒）…',
        '正在更新 cosyncing 的 Claude mod…',
        '已将 cosyncing 从 1.0.0 更新到 2.0.0。已将安装程序管理的桌面客户端更新到 2.0.0；请重新打开它以连接。cosyncing 的 Claude mod 已是最新版本。',
        'cosyncing 2.0.0 正在运行，并在 http://127.0.0.1:7734 响应。',
        '建议运行 setup：此次更新后，以下内容已过期。',
        '  - 已安装的 Pi bridge 是由收据证明归属的旧版发行包副本。请运行 cosyncing setup。',
        '  - A sentence a newer installed build wrote. 请运行 cosyncing repair。',
        '',
      ].join('\n'),
      JSON.stringify(human.stdout));
    const machine = await callCli(['update', '--yes', '--json'], { upgradeTransaction: transaction });
    const parsed = (() => { try { return JSON.parse(machine.stdout); } catch { return undefined; } })();
    check('update --json in a Chinese setup stays the English document, with no progress',
      machine.code === 0 && parsed?.summary === summary
        && parsed?.brokerCheck?.summary === 'cosyncing 2.0.0 is running and answering at http://127.0.0.1:7734.'
        && !/[\u4e00-\u9fff]/.test(machine.stdout),
      machine.stdout);
    const blocked = (text: string): NonNullable<CliDependencies['upgradeTransaction']> => async () => ({
      schemaVersion: 1, status: 'blocked', exitCode: 1, detailCode: 'fixture', summary: text,
      fromVersion: '1.0.0', recoveredInterruptedUpgrade: false });
    const running = await callCli(['update', '--yes'], { upgradeTransaction: blocked('The desktop client is running from '
      + 'C:\\Users\\me\\AppData\\Local\\cosyncing\\client; quit it (from its icon in the notification area if its window is '
      + 'closed) and run cosy update again.') });
    // A failure embeds its own error detail, which only the English says; translating around it would bury it.
    const failure = 'Update failed during switching: EIO: i/o error, write Previous release 1.0.0 was restored and is '
      + 'answering. Details: /fixture/update-failure.json';
    const failed = await callCli(['update', '--yes'], { upgradeTransaction: blocked(failure) });
    check('a refusal reads in Chinese with its path intact, and a failure this build cannot translate stays wholly English',
      running.code === 1
        && running.stderr === '桌面客户端正在从 C:\\Users\\me\\AppData\\Local\\cosyncing\\client 运行；'
          + '请退出它（如果窗口已关闭，请从通知区域的图标退出），然后重新运行 cosy update。\n'
        && failed.code === 1 && failed.stderr === `${failure}\n`
        && cliMessages('zh-Hans').update.summary('Upgrade was not confirmed.') === '未确认更新。',
      `${running.stderr} | ${failed.stderr}`);

    // A failed download names each host and why. Every shape it can write reads in Chinese, with the hosts,
    // codes, statuses and proxy addresses left exactly as they are.
    const attempt = (host: string, reason: ReleaseDownloadAttempt['reason'], extra: Partial<ReleaseDownloadAttempt> = {}) =>
      ({ host, code: 'release-download-unavailable', ...(reason ? { reason } : {}), ...extra });
    const stalled = attempt('dl.cosyncing.com', { kind: 'stalled', afterMs: 60_000 });
    const reset = attempt('github.com', { kind: 'unreachable', code: 'ECONNRESET' });
    const hintZh = '如果此网络需要代理，请设置 HTTPS_PROXY，或在 Windows 上开启系统代理，然后重新运行 cosy update。';
    const downloadShapes: Array<[string, string]> = [
      [releaseDownloadFailureSummary('cosyncing 0.11.0', [stalled, reset], 'The installed version was not changed.'),
        'cosyncing 0.11.0 无法下载：dl.cosyncing.com 连续 60 秒没有发送数据；无法连接到 github.com（ECONNRESET）。'
          + `已安装的版本未被更改。${hintZh}`],
      [releaseDownloadFailureSummary('The cosyncing release', [
        attempt('dl.cosyncing.com', { kind: 'http', status: 404 }), attempt('github.com', { kind: 'unreachable' }),
      ], 'The installed version was not changed.'),
      `cosyncing 发行版无法下载：dl.cosyncing.com 返回了 HTTP 404；无法连接到 github.com。已安装的版本未被更改。${hintZh}`],
      [releaseDownloadFailureSummary('The paired web client', [
        attempt('dl.cosyncing.com', { kind: 'size' }, { code: 'release-web-sidecar-size-mismatch' }),
        attempt('github.com', { kind: 'checksum' }, { code: 'release-web-sidecar-checksum-mismatch' }),
      ], 'The installed version was not changed.'),
      '配套的网页客户端无法下载：dl.cosyncing.com 发送的副本大小与已签名的发行版不一致；'
        + 'github.com 发送的副本校验和与已签名的发行版不一致。已安装的版本未被更改。'],
      [releaseDownloadFailureSummary('The Bun 1.4.5 runtime this release needs',
        [attempt('github.com', { kind: 'deadline', afterMs: 15 * 60_000 })], 'Nothing was changed.'),
      `此发行版所需的 Bun 1.4.5 运行时无法下载：github.com 未能在 15 分钟内完成下载。未做任何更改。${hintZh}`],
      [releaseDownloadFailureSummary('cosyncing 0.11.0', [
        attempt('dl.cosyncing.com', undefined, { code: 'release-source-behind' }),
        attempt('github.com', { kind: 'too-large' }, { code: 'release-download-too-large' }),
      ], 'The installed version was not changed.'),
      'cosyncing 0.11.0 无法下载：dl.cosyncing.com 没有提供可用的副本（release-source-behind）；'
        + 'github.com 发送的数据超出了发行版允许的大小。已安装的版本未被更改。'],
      [releaseDownloadFailureSummary('cosyncing 0.11.0', [
        attempt('dl.cosyncing.com', { kind: 'stalled', afterMs: 60_000 }, { systemProxy: '127.0.0.1:10808' }),
        attempt('github.com', { kind: 'unreachable', code: 'ECONNREFUSED' }, { systemProxy: '127.0.0.1:10808' }),
      ], 'The installed version was not changed.'),
      'cosyncing 0.11.0 无法下载：dl.cosyncing.com（通过系统代理 127.0.0.1:10808）连续 60 秒没有发送数据；'
        + `无法通过系统代理 127.0.0.1:10808 连接到 github.com（ECONNREFUSED）。已安装的版本未被更改。${hintZh}`],
      [`Upgraded cosyncing from 1.0.0 to 2.0.0. ${releaseDownloadFailureSummary('The desktop client', [stalled, reset],
        'The previous client was left unchanged. The broker remains current.')}`,
      '已将 cosyncing 从 1.0.0 更新到 2.0.0。桌面客户端无法下载：dl.cosyncing.com 连续 60 秒没有发送数据；'
        + `无法连接到 github.com（ECONNRESET）。先前的客户端保持不变。broker 仍为最新版本。${hintZh}`],
    ];
    const untranslated = downloadShapes.filter(([english, chinese]) => translateUpgradeTextToChinese(english) !== chinese);
    check('every download failure shape reads in Chinese with hosts, codes and proxy addresses verbatim',
      untranslated.length === 0 && downloadShapes[0]![0].endsWith(RELEASE_DOWNLOAD_PROXY_HINT),
      JSON.stringify(untranslated.map(([english]) => [english, translateUpgradeTextToChinese(english)])));
    const downloadFailed = await callCli(['update', '--yes'], { upgradeTransaction: async () => ({
      schemaVersion: 1, status: 'failed', exitCode: 1, detailCode: 'release-download-unavailable',
      summary: downloadShapes[0]![0], fromVersion: '0.10.1', recoveredInterruptedUpgrade: false }) });
    check('a failed download prints its hosts and reasons in Chinese for a Chinese setup',
      downloadFailed.code === 1 && downloadFailed.stderr === `${downloadShapes[0]![1]}\n`,
      JSON.stringify(downloadFailed));
  }

  writeSetupState({ language: 'unsupported-future-language' }, pureCliHome);
  check('an unknown persisted CLI language falls back to English',
    persistedCliLanguage(pureCliHome) === 'en'
      && renderUninstallPlan(plan, persistedCliLanguage(pureCliHome)).startsWith('Uninstall plan'));
}
if (originalCliHome === undefined) delete process.env.COSYNCING_HOME;
else process.env.COSYNCING_HOME = originalCliHome;
rmSync(pureCliHome, { recursive: true, force: true });

{
  let starts = 0;
  const runtime: BrokerRuntimeHandle = { closed: Promise.resolve(), shutdown: async () => {} };
  const gated = await callCli(['broker'], {
    buildInfo: buildInfo(true),
    startBroker: () => { starts += 1; return runtime; },
  });
  check('missing packaged install state fails before broker construction',
    gated.code === 1 && starts === 0 && gated.stderr.includes("Run 'cosyncing setup'"));

  const packagedBypass = await callCli(['broker', '--dev-bypass-first-run'], {
    buildInfo: buildInfo(true),
    startBroker: () => { starts += 1; return runtime; },
  });
  check('packaged artifacts reject the contributor bypass', packagedBypass.code === 2 && starts === 0);

  let signalsInstalled = 0;
  const sourceBypass = await callCli(['broker', '--dev-bypass-first-run'], {
    startBroker: () => { starts += 1; return runtime; },
    installSignalHandlers: () => {
      signalsInstalled += 1;
      return () => { signalsInstalled -= 1; };
    },
  });
  check('source-only bypass reaches the explicit runtime boundary',
    sourceBypass.code === 0 && starts === 1 && signalsInstalled === 0);

  const committed = await callCli(['broker'], {
    buildInfo: buildInfo(true),
    inspectInstallState: () => ({
      committed: true,
      path: '/tmp/fixture/install-state.json',
      state: committedInstallState('2026-07-16T00:00:00.000Z'),
    }),
    startBroker: () => { starts += 1; return runtime; },
    installSignalHandlers: () => () => {},
  });
  check('committed setup reaches the packaged runtime boundary', committed.code === 0 && starts === 2);
}

{
  const foreground = detectBrokerServiceBoundary({});
  const systemd = detectBrokerServiceBoundary({ COSYNCING_SERVICE_PROVIDER: 'systemd' });
  const launchd = detectBrokerServiceBoundary({ COSYNCING_SERVICE_PROVIDER: 'launchd' });
  const taskScheduler = detectBrokerServiceBoundary({ COSYNCING_SERVICE_PROVIDER: 'TASK-SCHEDULER' });
  // Each durable provider stamps its marker before broker initialization, so a managed broker exits for
  // its manager instead of respawning itself. Marker decoding is case-insensitive like Windows env names.
  check('restart ownership distinguishes foreground from managed service providers',
    foreground.restartStrategy === 'self-spawn' && !foreground.managed &&
      systemd.restartStrategy === 'service-manager-exit' && systemd.managed &&
      launchd.restartStrategy === 'service-manager-exit' && launchd.managed &&
      taskScheduler.provider === 'task-scheduler' &&
      taskScheduler.restartStrategy === 'service-manager-exit' && taskScheduler.managed);
}

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const address = socket.address();
  if (!address || typeof address === 'string') fail('could not allocate a test port');
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function runProcess(command: string[], env: Record<string, string> = {}): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

// Readiness is not one of this suite's assertions, so it gets no wall-clock
// budget: a broker booting beside other work is slow, not broken.
async function waitForHealth(
  child: { exitCode: number | null; exited: Promise<number> },
  base: string,
  output: ProcessOutputCapture,
): Promise<void> {
  try {
    await waitForBrokerHealth(child, `${base}/api/health`);
  } catch (error) {
    fail(`${(error as Error).message}\n${output.read().trim().slice(-2000)}`);
  }
}

async function listenerClosed(base: string): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(250) });
    } catch {
      return true;
    }
    await delay(50);
  }
  return false;
}

async function exerciseForeground(
  label: string,
  command: string[],
  home: string,
  signal: 'SIGINT' | 'SIGTERM',
  packaged = false,
): Promise<void> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  if (packaged) configurePackagedHome(home, port);
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      COSYNCING_HOME: home,
      COSYNCING_CACHE_DIR: join(home, 'cache'),
      COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
      COSYNCING_CLAUDE_HOOKS: '0',
      COSYNCING_CODEX_SYNC_SERVER: '0',
      COSYNCING_RESTART_DRY_RUN: '1',
      COSYNCING_TOKDASH_URL: 'http://127.0.0.1:1',
      COSYNCING_TOKEN_FILE: join(home, 'secrets', 'broker-token'),
      COSYNCING_PI_INTEGRATION_FILE: join(home, 'secrets', 'pi-integration.json'),
      COSYNCING_OMP_INTEGRATION_FILE: join(home, 'secrets', 'omp-integration.json'),
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // Drained from the start, and unbounded: the shutdown line is counted across
  // the whole run, and reading the streams only after the exit left nothing
  // draining them while the broker was starting.
  const output = captureProcessOutput(child, { maxChars: Infinity });
  await waitForHealth(child, base, output);
  child.kill(signal);
  const exitCode = await Promise.race([
    child.exited,
    delay(15_000).then(() => fail(`${label} did not exit after ${signal}`)),
  ]);
  // Awaited: the shutdown line is the LAST thing written, so a sample taken
  // when `exited` resolves is exactly the one that can miss it.
  const logs = await settledProcessOutput(output);
  const shutdownLines = logs.split('\n').filter((line) => line.includes('broker shutdown'));
  check(`${label} ${signal} exits cleanly and closes the listener`,
    exitCode === 0 && await listenerClosed(base) && shutdownLines.length === 1,
    `exit=${exitCode}, shutdownLines=${shutdownLines.length}, tail=${logs.trim().slice(-160)}`);
}

async function exerciseManagedRestart(binary: string, home: string): Promise<void> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = configurePackagedHome(home, port);
  const child = Bun.spawn([binary, 'broker'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      COSYNCING_HOME: home,
      COSYNCING_CACHE_DIR: join(home, 'cache'),
      COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
      COSYNCING_CLAUDE_HOOKS: '0',
      COSYNCING_CODEX_SYNC_SERVER: '0',
      COSYNCING_SERVICE_PROVIDER: 'systemd',
      COSYNCING_TOKDASH_URL: 'http://127.0.0.1:1',
      COSYNCING_TOKEN_FILE: join(home, 'secrets', 'broker-token'),
      COSYNCING_PI_INTEGRATION_FILE: join(home, 'secrets', 'pi-integration.json'),
      COSYNCING_OMP_INTEGRATION_FILE: join(home, 'secrets', 'omp-integration.json'),
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = captureProcessOutput(child, { maxChars: Infinity });
  await waitForHealth(child, base, output);
  const response = await fetch(`${base}/api/broker/restart`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cosyncing-token': token },
    body: JSON.stringify({ confirmRestart: true }),
  });
  const body = await response.json() as any;
  const exitCode = await Promise.race([
    child.exited,
    delay(15_000).then(() => fail('systemd-owned restart did not exit')),
  ]);
  const logs = await settledProcessOutput(output);
  check('systemd-owned restart exits to the provider without a self-spawn race',
    response.status === 202 && body?.service?.provider === 'systemd' &&
      body?.service?.restartStrategy === 'service-manager-exit' && exitCode === 75 &&
      logs.includes('handing restart to systemd') && await listenerClosed(base),
    `status=${response.status}, exit=${exitCode}, tail=${logs.trim().slice(-160)}`);
}

function configurePackagedHome(home: string, port: number): string {
  const internalUrl = `http://127.0.0.1:${port}`;
  writeBrokerConfig({
    ...defaultBrokerConfig(),
    broker: { ...defaultBrokerConfig().broker, port, internalUrl },
  }, home);
  return ensureInstallationCredentials({ home, internalUrl }).brokerToken;
}

const testRoot = mkdtempSync(join(tmpdir(), 'cosyncing-cli-'));
try {
  const importHome = join(testRoot, 'import-home');
  mkdirSync(importHome, { recursive: true });
  const imported = await runProcess([
    'bun',
    '-e',
    "await import('./packages/typescript/broker/src/cli/cli.ts')",
  ], {
    HOME: importHome,
    COSYNCING_HOME: importHome,
    COSYNCING_CACHE_DIR: join(importHome, 'cache'),
    // This assertion covers application side effects, not Bun's source transpiler cache. A changed
    // source module is otherwise compiled into HOME/.bun before application code executes.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  });
  check('importing the source CLI performs no process, network, or filesystem startup',
    imported.exitCode === 0 && readdirSync(importHome).length === 0,
    imported.stderr.trim());

  const artifactDirectory = join(testRoot, 'artifact');
  mkdirSync(artifactDirectory, { recursive: true });
  const binary = join(artifactDirectory, PRODUCT_IDENTITY.primaryBinary);
  const alias = join(artifactDirectory, PRODUCT_IDENTITY.aliasBinary);
  const build = await runProcess(['bun', 'run', 'scripts/broker/build-broker.ts', '--outfile', binary]);
  check('compiled broker build succeeds', build.exitCode === 0, build.stderr.trim());
  check('cosy is a relative symlink to the primary binary',
    lstatSync(alias).isSymbolicLink() && readlinkSync(alias) === PRODUCT_IDENTITY.primaryBinary);

  const packagedVersion = await runProcess([binary, 'version', '--json']);
  const packagedInfo = JSON.parse(packagedVersion.stdout);
  check('compiled primary binary carries immutable non-0.0.0 build metadata',
    packagedVersion.exitCode === 0 && packagedInfo.packaged === true &&
      packagedInfo.version === BUILD_INFO.version && packagedInfo.version !== '0.0.0' &&
      typeof packagedInfo.commit === 'string' && packagedInfo.commit !== 'development' &&
      typeof packagedInfo.dirty === 'boolean' && Number.isFinite(Date.parse(packagedInfo.buildDate)));

  const aliasVersion = await runProcess([alias, 'version']);
  check('cosy alias executes the same compiled version command',
    aliasVersion.exitCode === 0 && aliasVersion.stdout.startsWith('cosyncing '));
  const aliasHelp = await runProcess([alias, '--help'], {
    HOME: importHome,
    COSYNCING_HOME: importHome,
    COSYNCING_CACHE_DIR: join(importHome, 'cache'),
  });
  check('packaged help names cosy and hides the source-only bypass',
    aliasHelp.exitCode === 0 && aliasHelp.stdout.includes('cosy command') &&
      !aliasHelp.stdout.includes('--dev-bypass-first-run') && readdirSync(importHome).length === 0);

  const emptyHome = join(testRoot, 'unconfigured-home');
  mkdirSync(emptyHome, { recursive: true });
  const before = readdirSync(emptyHome);
  const rejected = await runProcess([binary, 'broker'], {
    HOME: emptyHome,
    COSYNCING_HOME: emptyHome,
    COSYNCING_CACHE_DIR: join(emptyHome, 'cache'),
    COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
  });
  check('unconfigured packaged broker is read-only and exits with setup guidance',
    rejected.exitCode === 1 && rejected.stderr.includes("Run 'cosyncing setup'") &&
      JSON.stringify(readdirSync(emptyHome)) === JSON.stringify(before));

  const exitHome = join(testRoot, 'exit-backstop-home');
  const exitCache = join(testRoot, 'exit-backstop-cache');
  const exportTemp = join(testRoot, 'exit-backstop-export');
  mkdirSync(exitHome, { recursive: true });
  mkdirSync(exportTemp, { recursive: true });
  const exportPath = join(exportTemp, 'review.json');
  writeFileSync(exportPath, '{"redacted":true}\n');
  const exitPort = await freePort();
  // The record is seeded with the generation the broker process below runs under, so it is that
  // process's own export: the start sweep (which removes another process's) must leave it, and only the
  // exit listener can remove it.
  const exitGeneration = 'exit-backstop-same-process';
  const seededStore = new ArtifactStore(
    `broker-instance:${loadOrCreateBrokerInstanceId(exitHome)}`,
    exitCache,
    { exportGeneration: exitGeneration },
  );
  seededStore.putExportAttachment(
    { tool: 'fixture', id: 'exit-backstop' },
    { name: 'review', format: 'json', retentionMs: 60_000 },
    exportPath,
    exportTemp,
  );
  const exitIndexPath = join(exitCache, 'artifacts', 'index.json');
  const seededIndex = JSON.parse(readFileSync(exitIndexPath, 'utf8')) as { records: Array<{ filePath: string }> };
  const seededBlob = seededIndex.records[0]?.filePath;
  const lastResort = await runProcess([
    'bun',
    '-e',
    "const { readFileSync } = await import('node:fs'); "
      + "const { startBrokerRuntime } = await import('./packages/typescript/broker/src/main.ts'); startBrokerRuntime(); "
      + "const index = JSON.parse(readFileSync(process.env.COSYNCING_CACHE_DIR + '/artifacts/index.json', 'utf8')); "
      + "console.log('exports-after-start=' + index.records.length); process.exit(17)",
  ], {
    HOME: exitHome,
    COSYNCING_HOME: exitHome,
    COSYNCING_CACHE_DIR: exitCache,
    COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
    COSYNCING_CLAUDE_HOOKS: '0',
    COSYNCING_CODEX_SYNC_SERVER: '0',
    COSYNCING_TOKDASH_URL: 'http://127.0.0.1:1',
    COSYNCING_TOKEN_FILE: '',
    COSYNCING_PI_INTEGRATION_FILE: '',
    COSYNCING_TEST_ARTIFACT_EXPORT_GENERATION: exitGeneration,
    HOST: '127.0.0.1',
    PORT: String(exitPort),
  });
  const afterStart = lastResort.stdout.match(/exports-after-start=(\d+)/)?.[1];
  const cleanedIndex = JSON.parse(readFileSync(exitIndexPath, 'utf8')) as { records: unknown[] };
  check('process-exit backstop removes R2 export attachments without orderly shutdown',
    lastResort.exitCode === 17 && seededIndex.records.length === 1 && afterStart === '1' &&
      cleanedIndex.records.length === 0 && typeof seededBlob === 'string' && !existsSync(seededBlob),
    `exit=${lastResort.exitCode}, before=${seededIndex.records.length}, afterStart=${afterStart}, `
      + `after=${cleanedIndex.records.length}, stderr=${lastResort.stderr.trim().slice(-200)}`);

  const configuredHome = join(testRoot, 'configured-home');
  mkdirSync(configuredHome, { recursive: true });
  writeFileSync(join(configuredHome, 'install-state.json'), `${JSON.stringify(committedInstallState(), null, 2)}\n`, {
    mode: 0o600,
  });

  await exerciseForeground('source CLI foreground',
    ['bun', 'run', 'packages/typescript/broker/src/cli/cli.ts', 'broker', '--dev-bypass-first-run'],
    configuredHome,
    'SIGINT');
  await exerciseForeground('compiled CLI foreground', [binary, 'broker'], configuredHome, 'SIGTERM', true);
  await exerciseManagedRestart(binary, configuredHome);
} finally {
  rmSync(testRoot, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
  console.error(`\nFAIL: ${failed.length}/${results.length} CLI package-boundary checks failed.`);
  process.exit(1);
}
console.log(`\nPASS ${results.length}/${results.length} CLI package-boundary checks`);
