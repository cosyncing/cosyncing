#!/usr/bin/env bun
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  inspectWindowsActiveInstall,
  parseWindowsActiveInstallManifest,
  parseWindowsServiceEnvironment,
  windowsActiveInstallManifest,
  windowsServiceActiveManifestPath,
  windowsServiceEnvironment,
  windowsServiceInstallPaths,
  windowsServiceVersionKey,
  writeWindowsActiveInstall,
  writeWindowsServiceEnvironment,
} from '../../src/installation/windows-service-install.ts';
import { windowsPowerShellChildEnvironment } from '../../../adapter-api/src/host-process.ts';
import {
  classifyWindowsScheduledTask,
  classifyWindowsTaskFolders,
  WINDOWS_TASK_RESOURCE_ID,
  WINDOWS_TASK_ROOT_PATH,
  windowsTaskSchedulerOwnership,
  WINDOWS_SHARED_FOLDER_RESOURCE_ID,
  WINDOWS_SID_FOLDER_RESOURCE_ID,
  windowsTaskSchedulerReceiptOwnership,
  windowsTaskSchedulerSddl,
  windowsScheduledTaskIdentity,
  type WindowsScheduledTaskDefinition,
} from '../../src/installation/windows-task-scheduler.ts';
import {
  NativeWindowsTaskSchedulerExecutor,
  WINDOWS_TASK_SCHEDULER_POWERSHELL_SOURCE,
  WindowsTaskSchedulerPowerShellBackend,
  type WindowsTaskSchedulerExecutor,
  type WindowsTaskSchedulerOperation,
  type WindowsTaskSchedulerSpawn,
} from '../../src/installation/windows-task-scheduler-powershell.ts';
import {
  WindowsTaskSchedulerServiceProvider,
  removeWindowsServiceVersionRoot,
  windowsFilesystemReceiptMatches,
  windowsPriorVersionReceiptTarget,
  windowsServiceVersionResources,
} from '../../src/installation/windows-task-scheduler-provider.ts';
import { committedInstallState, writeInstallState, type InstalledResourceRecord } from '../../src/installation/install-state.ts';
import { createSetupDiagnosisContext } from '../../src/installation/diagnosis-context.ts';
import {
  brokerServiceEnvironmentEntries,
  contextWithServiceAgentEnvironment,
  createDurableServiceProvider,
  parseReceiptOwnedServiceAgentEnvironment,
  serviceAgentConfigurationOverrides,
  serviceProxyEnvironment,
  durableServiceProviderId,
  SERVICE_RESOURCE_IDS,
} from '../../src/installation/service-manager.ts';
import {
  BROKER_CONFIG_SCHEMA_VERSION,
  BROKER_LISTEN_HOST,
  brokerConfigPath,
  brokerInternalUrl,
  inspectBrokerConfig,
  resolveBrokerConfiguration,
  writeBrokerConfig,
} from '../../src/runtime/configuration.ts';
import { embeddedRuntimeAsset } from '../../src/runtime/runtime-assets.ts';
import { BUILD_INFO } from '../../src/runtime/build-info.ts';
import { createLifecycleServiceVersions } from '../../src/installation/broker-lifecycle.ts';
import { writeSetupState } from '../../src/installation/setup-state.ts';
import { atomicWriteOwnerOnly, ensureOwnerOnlyDirectory } from '../../src/security/secure-files.ts';
import { planServiceWebEnvironment } from '../../src/installation/service-web-environment.ts';

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

{
  const paths = windowsServiceInstallPaths('C:\\Users\\Fixture\\.cosyncing', '0.5.0-build_7');
  check('Windows service paths keep one stable bootstrap and one version-scoped application',
    paths.bootstrapPath === 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\service-bootstrap.mjs'
      && paths.activeManifestPath === 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\active-install.json'
      && paths.applicationPath === 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\0.5.0-build_7\\cosyncing'
      && paths.environmentPath.endsWith('\\0.5.0-build_7\\environment.json'));
}

{
  const stateHome = 'C:\\Users\\Fixture\\.cosyncing';
  const versionKey = 'version-preserved';
  const paths = windowsServiceInstallPaths(stateHome, versionKey);
  const environment = `${JSON.stringify(windowsServiceEnvironment([
    ['COSYNCING_CLINE_BIN', 'C:\\Tools\\cline-3.0.60\\cline.exe'],
    ['COSYNCING_CLINE_PROVIDER', 'openai-compatible'],
    ['COSYNCING_CLINE_MODEL', 'fixture-model'],
  ]), null, 2)}\n`;
  const state = committedInstallState();
  state.resources.push({
    id: 'service-windows-version', kind: 'other', target: paths.versionRoot,
    ownership: { proof: 'receipt', marker: versionKey },
  }, {
    id: 'service-environment', kind: 'environment-file', target: paths.environmentPath,
    ownership: {
      proof: 'receipt', marker: versionKey,
      installedSha256: createHash('sha256').update(environment).digest('hex'),
    },
  });
  const base = createSetupDiagnosisContext({
    platform: 'win32', homeDir: 'C:\\Users\\Fixture', env: { HOME: 'C:\\Users\\Fixture', PATH: '' },
  });
  const parsed = parseReceiptOwnedServiceAgentEnvironment(
    base, { committed: true, path: `${stateHome}\\install-state.json`, state }, stateHome, Buffer.from(environment),
  );
  const explicitLowercase = serviceAgentConfigurationOverrides({
    cosyncing_cline_provider: 'openrouter',
    cosyncing_cline_model: 'replacement-model',
  }, 'win32');
  check('Windows receipt parsing accepts canonical hash-bound input and configuration keys case-insensitively',
    parsed?.COSYNCING_CLINE_BIN === 'C:\\Tools\\cline-3.0.60\\cline.exe'
      && explicitLowercase.COSYNCING_CLINE_PROVIDER === 'openrouter'
      && explicitLowercase.COSYNCING_CLINE_MODEL === 'replacement-model');

  const edited = parseReceiptOwnedServiceAgentEnvironment(
    base, { committed: true, path: `${stateHome}\\install-state.json`, state }, stateHome,
    Buffer.from(environment.replace('fixture-model', 'edited-model')),
  );
  check('same-target same-marker edited Windows environment cannot supply authority', edited === undefined);

  const duplicate = structuredClone(state);
  duplicate.resources.push(structuredClone(duplicate.resources.find((resource) => resource.id === 'service-environment')!));
  const duplicated = parseReceiptOwnedServiceAgentEnvironment(
    base, { committed: true, path: `${stateHome}\\install-state.json`, state: duplicate }, stateHome,
    Buffer.from(environment),
  );
  check('duplicate Windows environment receipts fail closed', duplicated === undefined);
}

{
  // Windows variable names are case-insensitive: a lowercase shell spelling is the same variable, only the
  // uppercase names are recorded (the environment grammar refuses case-insensitive duplicates), and loopback
  // is excluded so the broker's own calls to its agents stay direct.
  const credentialed = 'http://fixture-user:fixture-secret@proxy.example:3128';
  const proxy = serviceProxyEnvironment({ http_proxy: credentialed, No_Proxy: 'corp.example' }, 'win32');
  const entries = brokerServiceEnvironmentEntries({
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\v1\\cosyncing',
    runtimePath: 'C:\\Tools\\bun.exe',
    proxyEnvironment: proxy,
    webDir: 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\v1\\web',
    platform: 'win32',
  });
  let rendered: Record<string, string> | undefined;
  try { rendered = windowsServiceEnvironment(entries).variables; } catch { rendered = undefined; }
  check('Windows records the proxy route under uppercase names only, with loopback excluded',
    rendered?.HTTP_PROXY === credentialed
      && rendered.NO_PROXY === 'corp.example,localhost,127.0.0.1,::1'
      && Object.keys(rendered).filter((name) => /_proxy$/i.test(name)).length === 2,
    JSON.stringify(Object.keys(rendered ?? {})));

  // The inheritance rule on Windows, through the pure merge the lifecycle verbs, setup and doctor share: a
  // shell that defines no proxy URL variable in any letter case inherits the recorded route as a whole (its
  // own NO_PROXY ignored); one that defines any, even empty, replaces it.
  const recordedRoute = {
    HTTPS_PROXY: 'http://proxy.example:3128',
    NO_PROXY: 'corp.example,localhost,127.0.0.1,::1',
    COSYNCING_CLINE_MODEL: 'fixture-model',
  };
  const windowsShell = (env: Record<string, string>) => createSetupDiagnosisContext({
    platform: 'win32', homeDir: 'C:\\Users\\Fixture', env: { HOME: 'C:\\Users\\Fixture', PATH: '', ...env },
  });
  const inherited = contextWithServiceAgentEnvironment(windowsShell({ no_proxy: 'shell-only.example' }), recordedRoute);
  const replaced = contextWithServiceAgentEnvironment(windowsShell({ https_proxy: 'http://other.example:8080' }), recordedRoute);
  const cleared = contextWithServiceAgentEnvironment(windowsShell({ Https_Proxy: '' }), recordedRoute);
  const inheritedRoute = serviceProxyEnvironment(inherited.env, 'win32');
  const replacedRoute = serviceProxyEnvironment(replaced.env, 'win32');
  check('Windows inherits the recorded proxy route as a whole unless the shell selects one in any letter case',
    inheritedRoute.HTTPS_PROXY === recordedRoute.HTTPS_PROXY
      && inheritedRoute.NO_PROXY === recordedRoute.NO_PROXY
      && !Object.keys(inherited.env).some((name) => name !== 'NO_PROXY' && name.toLowerCase() === 'no_proxy')
      && inherited.env.COSYNCING_CLINE_MODEL === 'fixture-model'
      && replacedRoute.HTTPS_PROXY === 'http://other.example:8080'
      && replacedRoute.NO_PROXY === 'localhost,127.0.0.1,::1'
      && Object.keys(serviceProxyEnvironment(cleared.env, 'win32')).length === 0,
    JSON.stringify({ inheritedRoute, replacedRoute }));
}

{
  // The shape of the defect the lifecycle verbs used to have: they read
  // `<stateHome>/service/broker.env` on EVERY platform and parsed it as JSON
  // when the platform was win32. A Windows install never writes that path, so
  // the read threw ENOENT and no verb inherited anything. Pinned here at the
  // pure boundary, which is the part that can run on a POSIX host: a receipt
  // naming the POSIX layout carries no Windows authority even when its bytes
  // and hash are otherwise perfect.
  const stateHome = 'C:\\Users\\Fixture\\.cosyncing';
  const versionKey = 'posix-shaped-target';
  const paths = windowsServiceInstallPaths(stateHome, versionKey);
  const environment = `${JSON.stringify(windowsServiceEnvironment([
    ['COSYNCING_CLINE_BIN', 'C:\\Tools\\cline-3.0.60\\cline.exe'],
  ]), null, 2)}\n`;
  const digest = createHash('sha256').update(environment).digest('hex');
  const base = createSetupDiagnosisContext({
    platform: 'win32', homeDir: 'C:\\Users\\Fixture', env: { HOME: 'C:\\Users\\Fixture', PATH: '' },
  });
  const withTarget = (target: string): Record<string, string> | undefined => {
    const state = committedInstallState();
    state.resources.push({
      id: 'service-windows-version', kind: 'other', target: paths.versionRoot,
      ownership: { proof: 'receipt', marker: versionKey },
    }, {
      id: 'service-environment', kind: 'environment-file', target,
      ownership: { proof: 'receipt', marker: versionKey, installedSha256: digest },
    });
    return parseReceiptOwnedServiceAgentEnvironment(
      base, { committed: true, path: `${stateHome}\\install-state.json`, state }, stateHome,
      Buffer.from(environment),
    );
  };
  check('a Windows service-environment receipt naming the POSIX broker.env supplies no authority',
    withTarget(`${stateHome}\\service\\broker.env`) === undefined
      && withTarget(paths.environmentPath)?.COSYNCING_CLINE_BIN === 'C:\\Tools\\cline-3.0.60\\cline.exe');
}

{
  const build = {
    schemaVersion: 2 as const, version: '0.5.0', commit: 'abc123', dirty: false,
    target: 'bun-windows-x64', buildDate: '2026-08-22T12:00:00.000Z',
    packaged: true, distribution: 'bun-js' as const,
  };
  let oversizedRejected = false;
  try { windowsServiceVersionKey({ ...build, commit: 'a'.repeat(200) }); } catch { oversizedRejected = true; }
  check('Windows version identity is deterministic and rejects truncation collisions',
    windowsServiceVersionKey(build).includes('abc123-clean-bun-windows-x64') && oversizedRejected);
}

{
  const identity = windowsScheduledTaskIdentity('install-018f', 'S-1-5-21-1-2-3-1001');
  const definition: WindowsScheduledTaskDefinition = {
    principalSid: identity.sid,
    runLevel: 'least-privilege',
    logonType: 'interactive-token',
    executable: 'C:\\Tools\\bun.exe',
    arguments: '"C:\\Users\\Fixture\\.cosyncing\\service\\windows\\service-bootstrap.mjs"',
    workingDirectory: 'C:\\Users\\Fixture\\.cosyncing',
    triggers: ['logon-current-user'],
    settings: {
      logonTriggerEnabled: true,
      allowDemandStart: true,
      executionTimeLimit: 'none',
      restartOnFailure: true,
      restartCount: 3,
      restartInterval: 'PT1M',
      multipleInstances: 'ignore-new',
      allowStartOnBattery: true,
      doNotStopOnBattery: true,
      startWhenAvailable: true,
    },
    enabled: true,
  };
  const current = classifyWindowsScheduledTask({
    actual: {
      path: identity.taskPath,
      ownershipMarker: identity.ownershipMarker,
      definition,
      enabled: 'enabled',
      active: 'inactive',
    },
    expectedIdentity: identity,
    expectedDefinition: definition,
  });
  const drifted = classifyWindowsScheduledTask({
    actual: {
      path: identity.taskPath,
      ownershipMarker: identity.ownershipMarker,
      definition: { ...definition, executable: 'C:\\Foreign\\bun.exe' },
      enabled: 'enabled',
      active: 'inactive',
    },
    expectedIdentity: identity,
    expectedDefinition: definition,
  });
  const operationalDrifts: WindowsScheduledTaskDefinition[] = [
    { ...definition, settings: { ...definition.settings, allowDemandStart: false } },
    { ...definition, settings: { ...definition.settings, restartCount: 1 } },
    { ...definition, settings: { ...definition.settings, restartInterval: 'PT1H' } },
    { ...definition, settings: { ...definition.settings, logonTriggerEnabled: false } },
  ];
  const operationalDriftHealth = operationalDrifts.map((candidate) => classifyWindowsScheduledTask({
    actual: {
      path: identity.taskPath,
      ownershipMarker: identity.ownershipMarker,
      definition: candidate,
      enabled: 'enabled',
      active: 'inactive',
    },
    expectedIdentity: identity,
    expectedDefinition: definition,
  }).definition);
  const collision = classifyWindowsScheduledTask({
    actual: {
      path: identity.taskPath,
      ownershipMarker: 'foreign-owner',
      definition,
      enabled: 'enabled',
      active: 'inactive',
    },
    expectedIdentity: identity,
    expectedDefinition: definition,
  });
  check('task ownership remains stable while mutable definition drift stays repairable',
    current.ownership === 'owned' && current.definition === 'current'
      && drifted.ownership === 'owned' && drifted.definition === 'drifted'
      && collision.ownership === 'conflict' && collision.definition === 'unknown');
  check('every written scheduler operational setting participates in exact drift detection',
    operationalDriftHealth.length === 4 && operationalDriftHealth.every((health) => health === 'drifted'),
    operationalDriftHealth.join(','));

  const sddl = windowsTaskSchedulerSddl(identity.sid);
  const shared = { path: '\\Cosyncing', sddl, childFolders: [identity.sid], tasks: [] };
  const ownedFolder = {
    path: identity.sidFolderPath,
    sddl: `${sddl}-drift`,
    childFolders: [],
    tasks: [{ name: 'Broker', ownershipMarker: identity.ownershipMarker }],
  };
  const repairableFolder = classifyWindowsTaskFolders({
    identity,
    expectedSddl: sddl,
    shared,
    sidFolder: ownedFolder,
    sidFolderReceiptOwned: true,
  });
  const blockedFolder = classifyWindowsTaskFolders({
    identity,
    expectedSddl: sddl,
    shared,
    sidFolder: { ...ownedFolder, childFolders: ['Foreign'] },
    sidFolderReceiptOwned: true,
  });
  const incompatibleShared = classifyWindowsTaskFolders({
    identity,
    expectedSddl: sddl,
    shared: { ...shared, sddl: 'D:foreign' },
    sidFolder: ownedFolder,
    sidFolderReceiptOwned: true,
  });
  check('scheduler folders classify shared compatibility, owned drift, and foreign children separately',
    repairableFolder.shared === 'current' && repairableFolder.sidFolder === 'drifted'
      && blockedFolder.sidFolder === 'conflict' && blockedFolder.foreignChildren[0] === 'folder:Foreign'
      && incompatibleShared.shared === 'conflict');
  // The Task Scheduler executor is the LAST Windows PowerShell caller left: owner-only enforcement now
  // reaches the operating system directly, but registering a scheduled task still goes through the
  // ScheduledTasks module. A host with PowerShell 7 installed exports a PSModulePath naming 7's module
  // roots, and 5.1 inheriting that auto-loads neither ScheduledTasks nor Security, so this child must
  // replace an inherited module path rather than pass it through.
  {
    const hostile = 'C:\\Users\\someone\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules';
    const childEnv = windowsPowerShellChildEnvironment({ SystemRoot: 'C:\\Windows', PSModulePath: hostile });
    check('the Windows PowerShell child never inherits a foreign module path',
      childEnv.PSModulePath !== hostile
        && childEnv.PSModulePath!.includes('WindowsPowerShell')
        && childEnv.PSModulePath!.includes('Modules'),
      childEnv.PSModulePath);
  }

  const classifyBoth = (value: string) => classifyWindowsTaskFolders({
    identity, expectedSddl: sddl,
    shared: { ...shared, sddl: value },
    sidFolder: { ...ownedFolder, sddl: value },
    sidFolderReceiptOwned: true,
  });
  // Native inspection reads owner, group and DACL back together, and Task Scheduler fills the primary
  // group in from the creating token. A local Windows account carries None (RID 513) there rather than
  // its own SID, so a descriptor is ours whatever group it came back with.
  const ownGroup = classifyBoth(`O:${identity.sid}G:${identity.sid}${sddl}`);
  const localAccountGroup = classifyBoth(`O:${identity.sid}G:S-1-5-21-1-2-3-513${sddl}`);
  const daclOnly = classifyBoth(sddl);
  check('scheduler security accepts the stored descriptor whichever primary group the token carried',
    ownGroup.shared === 'current' && ownGroup.sidFolder === 'current'
      && localAccountGroup.shared === 'current' && localAccountGroup.sidFolder === 'current'
      && daclOnly.shared === 'current' && daclOnly.sidFolder === 'current');
  const foreignOwner = classifyBoth(`O:S-1-5-21-1-2-3-1002G:S-1-5-21-1-2-3-513${sddl}`);
  const widenedDacl = classifyBoth(
    `O:${identity.sid}G:S-1-5-21-1-2-3-513D:PAI(A;;FA;;;${identity.sid})(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)`);
  const audited = classifyBoth(`O:${identity.sid}G:S-1-5-21-1-2-3-513${sddl}S:(AU;SA;FA;;;WD)`);
  const unprotected = classifyBoth(`O:${identity.sid}G:S-1-5-21-1-2-3-513D:AI(A;;FA;;;${identity.sid})(A;;FA;;;SY)(A;;FA;;;BA)`);
  check('scheduler security still rejects a foreign owner, a widened or unprotected DACL, and an audit ACL',
    [foreignOwner, widenedDacl, audited, unprotected]
      .every((entry) => entry.shared === 'conflict' && entry.sidFolder === 'drifted'));
}

{
  const identity = windowsScheduledTaskIdentity('install-backend', 'S-1-5-21-1-2-3-1001');
  const definition: WindowsScheduledTaskDefinition = {
    principalSid: identity.sid,
    runLevel: 'least-privilege',
    logonType: 'interactive-token',
    executable: 'C:\\Tools\\bun.exe',
    arguments: '"C:\\State\\service-bootstrap.mjs"',
    workingDirectory: 'C:\\State',
    triggers: ['logon-current-user'],
    settings: {
      logonTriggerEnabled: true,
      allowDemandStart: true,
      executionTimeLimit: 'none',
      restartOnFailure: true,
      restartCount: 3,
      restartInterval: 'PT1M',
      multipleInstances: 'ignore-new',
      allowStartOnBattery: true,
      doNotStopOnBattery: true,
      startWhenAvailable: true,
    },
    enabled: true,
  };
  const operations: Array<{ operation: WindowsTaskSchedulerOperation; input: Readonly<Record<string, unknown>> }> = [];
  const emptySnapshot = {
    currentUserSid: identity.sid,
    shared: undefined,
    sidFolder: undefined,
    task: undefined,
  };
  const executor: WindowsTaskSchedulerExecutor = {
    execute(operation, input) {
      operations.push({ operation, input });
      return emptySnapshot;
    },
  };
  const backend = new WindowsTaskSchedulerPowerShellBackend(executor);
  backend.currentUserSid();
  backend.inspect(identity);
  backend.reconcile({ identity, definition, expectedSddl: windowsTaskSchedulerSddl(identity.sid), sidFolderOwned: false });
  backend.setEnabled(identity, false);
  backend.run(identity);
  backend.stop(identity);
  backend.restore({ identity, snapshot: emptySnapshot });
  backend.uninstall({ identity, sidFolderOwned: true, sharedFolderCreated: false });
  check('Task Scheduler backend exposes fixed typed operations with identity fields supplied internally',
    operations.map((entry) => entry.operation).join(',')
      === 'current-user,inspect,reconcile,set-enabled,run,stop,restore,uninstall'
      && operations.slice(1).every((entry) => entry.input.taskPath === identity.taskPath
        && entry.input.ownershipMarker === identity.ownershipMarker)
      && operations[2]?.input.definition === definition
      && operations[2]?.input.sidFolderOwned === false
      && operations[2]?.input.expectedSddl === windowsTaskSchedulerSddl(identity.sid));

  let malformedRejected = false;
  try {
    new WindowsTaskSchedulerPowerShellBackend({ execute: () => ({ ...emptySnapshot, currentUserSid: 'S-1-5-18' }) })
      .inspect(identity);
  } catch {
    malformedRejected = true;
  }
  check('Task Scheduler backend rejects output for a different Windows identity', malformedRejected);

  const multilineXml = new WindowsTaskSchedulerPowerShellBackend({
    execute: () => ({
      ...emptySnapshot,
      task: {
        path: identity.taskPath,
        enabled: 'enabled',
        active: 'inactive',
        xml: '<Task>\r\n  <Settings/>\r\n</Task>',
      },
    }),
  }).inspect(identity);
  let nulXmlRejected = false;
  try {
    new WindowsTaskSchedulerPowerShellBackend({
      execute: () => ({
        ...emptySnapshot,
        task: { path: identity.taskPath, enabled: 'enabled', active: 'inactive', xml: '<Task>\0</Task>' },
      }),
    }).inspect(identity);
  } catch { nulXmlRejected = true; }
  check('Task Scheduler snapshots admit native multiline XML but reject NUL data',
    multilineXml.task?.xml?.includes('\r\n') === true && nulXmlRejected);

  let nativeCall: Parameters<WindowsTaskSchedulerSpawn> | undefined;
  const native = new NativeWindowsTaskSchedulerExecutor(
    { SystemRoot: 'C:\\Windows', FOREIGN: 'preserved' },
    ((...args: Parameters<WindowsTaskSchedulerSpawn>) => {
      nativeCall = args;
      return { status: 0, stdout: JSON.stringify(emptySnapshot), stderr: '' };
    }) as WindowsTaskSchedulerSpawn,
  );
  native.execute('inspect', { taskPath: identity.taskPath });
  const nativeArgs = nativeCall?.[1] ?? [];
  const nativeOptions = nativeCall?.[2];
  const decodedPayload = nativeOptions?.env.COSYNCING_SCHEDULER_INPUT
    ? JSON.parse(Buffer.from(nativeOptions.env.COSYNCING_SCHEDULER_INPUT, 'base64').toString('utf8'))
    : undefined;
  check('native scheduler invocation is fixed, bounded, hidden, and carries data outside argv',
    nativeCall?.[0] === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      && nativeArgs.slice(0, 4).join(' ') === '-NoLogo -NoProfile -NonInteractive -Command'
      && nativeArgs[4]!.length < 512
      && !nativeArgs.join(' ').includes(identity.taskPath)
      && nativeOptions?.input === WINDOWS_TASK_SCHEDULER_POWERSHELL_SOURCE
      && nativeOptions?.windowsHide === true
      && nativeOptions.timeout === 30_000
      && nativeOptions.maxBuffer === 512 * 1024
      && decodedPayload.taskPath === identity.taskPath);
  check('enable and rollback posture persist through owned definition registration',
    WINDOWS_TASK_SCHEDULER_POWERSHELL_SOURCE.includes('function Set-OwnedTaskEnabled')
      && WINDOWS_TASK_SCHEDULER_POWERSHELL_SOURCE.includes('$definition.Settings.Enabled = $enabled')
      && !WINDOWS_TASK_SCHEDULER_POWERSHELL_SOURCE.includes('$task.Enabled = [bool] $payload.enabled'));
}

if (process.platform === 'win32') {
  // Native process-boundary exception: the public CLI cannot request a
  // nonexistent task. This read-only refusal proves PowerShell terminates the
  // whole stdin script; mocks cannot reproduce its old zero-exit behavior.
  const executor = new NativeWindowsTaskSchedulerExecutor();
  const sid = new WindowsTaskSchedulerPowerShellBackend(executor).currentUserSid();
  const sharedPath = `\\Cosyncing-Test-${randomUUID()}`;
  let failure = '';
  try {
    executor.execute('run', { sharedPath, sid, sidFolderPath: `${sharedPath}\\${sid}`,
      taskPath: `${sharedPath}\\${sid}\\Broker`, taskName: 'Broker', ownershipMarker: 'fixture-missing-task' });
  } catch (error) { failure = error instanceof Error ? error.message : String(error); }
  check('native scheduler failures keep the operation and PowerShell cause instead of returning a successful empty snapshot',
    failure.includes('Windows Task Scheduler run failed') && failure.includes('scheduler task is missing'), failure);
}

{
  // ---- The ownership VERDICT, derived the way the provider derives it ------------------------------
  //
  // Ownership and health are different questions, and setup once answered the first with the second: it
  // read a Windows install's `drifted` status as proof of ownership, which would have accepted an
  // owner-only environment file whose contents were not ours with no receipt consulted at all. These
  // cases run the real classifiers over real receipts, so they check the derivation rather than a
  // verdict handed to them.
  const identity = windowsScheduledTaskIdentity('install-verdict', 'S-1-5-21-1-2-3-1001');
  const environmentPath = 'C:\\Users\\Fixture\\.cosyncing\\service\\broker.env';
  const versionKey = 'version-7';
  const definition: WindowsScheduledTaskDefinition = {
    principalSid: identity.sid,
    runLevel: 'least-privilege',
    logonType: 'interactive-token',
    executable: 'C:\\Tools\\bun.exe',
    arguments: '"C:\\Users\\Fixture\\.cosyncing\\service\\windows\\service-bootstrap.mjs"',
    workingDirectory: 'C:\\Users\\Fixture\\.cosyncing',
    triggers: ['logon-current-user'],
    settings: {
      logonTriggerEnabled: true,
      allowDemandStart: true,
      executionTimeLimit: 'none',
      restartOnFailure: true,
      restartCount: 3,
      restartInterval: 'PT1M',
      multipleInstances: 'ignore-new',
      allowStartOnBattery: true,
      doNotStopOnBattery: true,
      startWhenAvailable: true,
    },
    enabled: true,
  };
  const exactReceipts: InstalledResourceRecord[] = [
    { id: WINDOWS_TASK_RESOURCE_ID, kind: 'service', target: identity.taskPath,
      ownership: { proof: 'receipt', marker: identity.ownershipMarker } },
    { id: WINDOWS_SID_FOLDER_RESOURCE_ID, kind: 'other', target: identity.sidFolderPath,
      ownership: { proof: 'receipt' } },
    { id: 'service-environment', kind: 'environment-file', target: environmentPath,
      ownership: { proof: 'receipt', marker: versionKey } },
  ];
  const folderSnapshot = (tasks: Array<{ name: string; ownershipMarker?: string }>) => ({
    path: identity.sidFolderPath,
    sddl: windowsTaskSchedulerSddl(identity.sid),
    childFolders: [] as string[],
    tasks,
  });
  const verdictFor = (options: {
    resources?: InstalledResourceRecord[];
    marker?: string;
    taskDefinition?: WindowsScheduledTaskDefinition;
  } = {}) => {
    const actualMarker = options.marker ?? identity.ownershipMarker;
    return windowsTaskSchedulerOwnership({
      resources: options.resources ?? exactReceipts,
      identity,
      environmentPath,
      versionKey,
      task: classifyWindowsScheduledTask({
        actual: {
          path: identity.taskPath,
          ownershipMarker: actualMarker,
          definition: options.taskDefinition ?? definition,
          enabled: 'enabled',
          active: 'active',
        },
        expectedIdentity: identity,
        expectedDefinition: definition,
      }),
      folders: classifyWindowsTaskFolders({
        identity,
        expectedSddl: windowsTaskSchedulerSddl(identity.sid),
        shared: { path: WINDOWS_TASK_ROOT_PATH, sddl: windowsTaskSchedulerSddl(identity.sid), childFolders: [], tasks: [] },
        sidFolder: folderSnapshot([{ name: 'Broker', ownershipMarker: actualMarker }]),
        sidFolderReceiptOwned: (options.resources ?? exactReceipts)
          .some((resource) => resource.id === WINDOWS_SID_FOLDER_RESOURCE_ID),
      }),
    });
  };

  const owned = verdictFor();
  check('exact receipts, marker, folder authority and SDDL make the install owned',
    owned.definition === 'owned' && owned.environment === 'owned',
    `${owned.definition}/${owned.environment}`);

  // Definition drift is a repair job, not a stranger's task. Denying ownership here would block setup
  // exactly when reconciliation is what the operator came for.
  const drifted = verdictFor({ taskDefinition: { ...definition, executable: 'C:\\Other\\bun.exe' } });
  check('an owned task whose definition drifted is still owned, so setup can reconcile it',
    drifted.definition === 'owned' && drifted.environment === 'owned',
    `${drifted.definition}/${drifted.environment}`);

  // The environment file's CONTENTS are health. Its ownership is the version-key receipt, and that is the
  // only thing that says this installation wrote it.
  check('a modified environment file with a valid receipt stays owned',
    verdictFor().environment === 'owned');

  const missing = verdictFor({ resources: exactReceipts.filter((r) => r.id !== 'service-environment') });
  check('a missing environment receipt denies environment ownership',
    missing.definition === 'owned' && missing.environment === 'unowned',
    `${missing.definition}/${missing.environment}`);

  // Two receipts under one id mean the state file disagrees with itself; picking the matching one would
  // be choosing the answer.
  const duplicated = verdictFor({ resources: [...exactReceipts, exactReceipts[0]!] });
  check('duplicate receipts for one resource deny ownership',
    duplicated.definition !== 'owned', duplicated.definition);

  const wrongTarget = verdictFor({
    resources: exactReceipts.map((r) => (r.id === WINDOWS_TASK_RESOURCE_ID
      ? { ...r, target: '\\Cosyncing\\S-1-5-21-1-2-3-1001\\Other' } : r)),
  });
  check('a receipt naming a different target denies ownership', wrongTarget.definition !== 'owned',
    wrongTarget.definition);

  const wrongMarker = verdictFor({
    resources: exactReceipts.map((r) => (r.id === WINDOWS_TASK_RESOURCE_ID
      ? { ...r, ownership: { proof: 'receipt' as const, marker: 'cosyncing:task-scheduler:v1:someone-else' } } : r)),
  });
  check('a receipt carrying another installation\'s marker denies ownership',
    wrongMarker.definition !== 'owned', wrongMarker.definition);

  // "No marker expected" has to mean the receipt carries none. Admitting any marker where none was
  // expected -- which is every SID-folder receipt -- contradicts the exactly-one-matching-receipt rule
  // this function exists to enforce.
  const sidFolderMarker = verdictFor({
    resources: exactReceipts.map((r) => (r.id === WINDOWS_SID_FOLDER_RESOURCE_ID
      ? { ...r, ownership: { proof: 'receipt' as const, marker: 'cosyncing:task-scheduler:v1:elsewhere' } } : r)),
  });
  check('a SID-folder receipt carrying an unexpected marker denies ownership',
    sidFolderMarker.definition !== 'owned', sidFolderMarker.definition);

  // A task wearing someone else's marker is theirs, however healthy it looks.
  const foreign = verdictFor({ marker: 'cosyncing:task-scheduler:v1:foreign-install' });
  check('a foreign task marker is refused as unowned', foreign.definition === 'unowned', foreign.definition);

  const unsafeSddl = windowsTaskSchedulerOwnership({
    resources: exactReceipts,
    identity,
    environmentPath,
    versionKey,
    task: classifyWindowsScheduledTask({
      actual: {
        path: identity.taskPath, ownershipMarker: identity.ownershipMarker,
        definition, enabled: 'enabled', active: 'active',
      },
      expectedIdentity: identity,
      expectedDefinition: definition,
    }),
    folders: classifyWindowsTaskFolders({
      identity,
      expectedSddl: windowsTaskSchedulerSddl(identity.sid),
      shared: { path: WINDOWS_TASK_ROOT_PATH, sddl: windowsTaskSchedulerSddl(identity.sid), childFolders: [], tasks: [] },
      // A folder holding a task that is not ours is contested, whatever the receipts say.
      sidFolder: { ...folderSnapshot([{ name: 'Intruder', ownershipMarker: 'foreign' }]), sddl: 'D:PAI' },
      sidFolderReceiptOwned: true,
    }),
  });
  check('a contested SID folder denies ownership even with exact receipts',
    unsafeSddl.definition === 'unowned', unsafeSddl.definition);
}

{
  const identity = windowsScheduledTaskIdentity('install-receipts', 'S-1-5-21-1-2-3-1001');
  const ownership = windowsTaskSchedulerReceiptOwnership([
    {
      id: WINDOWS_SID_FOLDER_RESOURCE_ID,
      kind: 'other',
      target: identity.sidFolderPath.toLowerCase(),
      ownership: { proof: 'receipt' },
    },
    {
      id: WINDOWS_SHARED_FOLDER_RESOURCE_ID,
      kind: 'other',
      target: '\\Foreign',
      ownership: { proof: 'receipt' },
    },
  ], identity);
  check('scheduler folder authority requires exact receipt id, target, kind, and proof',
    ownership.sidFolderOwned && !ownership.sharedFolderCreated);
}

{
  const paths = windowsServiceInstallPaths('C:\\Users\\Fixture\\.cosyncing', 'version-2');
  const identities: InstalledResourceRecord[] = [
    {
      id: 'service-windows-bootstrap', kind: 'other', target: paths.bootstrapPath,
      ownership: { proof: 'receipt', marker: 'install-fixture' },
    },
    {
      id: 'service-windows-active-install', kind: 'other', target: paths.activeManifestPath,
      ownership: { proof: 'receipt', marker: 'install-fixture' },
    },
    {
      id: 'service-windows-version', kind: 'other', target: paths.versionRoot,
      ownership: { proof: 'receipt', marker: 'version-2' },
    },
    {
      id: 'service-environment', kind: 'environment-file', target: paths.environmentPath,
      ownership: { proof: 'receipt', marker: 'version-2' },
    },
  ];
  const corruptions = (resource: InstalledResourceRecord): InstalledResourceRecord[] => [
    { ...resource, id: `${resource.id}-corrupt` },
    { ...resource, kind: resource.kind === 'other' ? 'binary' : 'other' },
    { ...resource, target: `${resource.target}.foreign` },
    { ...resource, ownership: { ...resource.ownership, proof: 'legacy-marker' } },
    { ...resource, ownership: { ...resource.ownership, marker: `${resource.ownership.marker}-corrupt` } },
  ];
  for (const resource of identities) {
    const expected = {
      id: resource.id, kind: resource.kind, target: resource.target,
      ownership: { proof: resource.ownership.proof, marker: resource.ownership.marker },
    };
    check(`${resource.id} cleanup requires complete receipt identity`,
      windowsFilesystemReceiptMatches([resource], expected)
        && corruptions(resource).every((corrupt) => !windowsFilesystemReceiptMatches([corrupt], expected))
        && !windowsFilesystemReceiptMatches([resource, resource], expected));
  }

  const prior: InstalledResourceRecord = {
    id: 'service-windows-version', kind: 'other',
    target: win32.join(paths.versionsRoot, 'version-1'),
    ownership: { proof: 'receipt', marker: 'version-1' },
  };
  check('prior-version cleanup requires complete receipt identity',
    windowsPriorVersionReceiptTarget([prior], paths.versionsRoot, paths.versionRoot) === win32.resolve(prior.target)
      && corruptions(prior).every((corrupt) => windowsPriorVersionReceiptTarget(
        [corrupt], paths.versionsRoot, paths.versionRoot,
      ) === undefined)
      && windowsPriorVersionReceiptTarget([prior, prior], paths.versionsRoot, paths.versionRoot) === undefined
      && windowsPriorVersionReceiptTarget([
        { ...prior, target: win32.join(paths.versionsRoot, 'other') },
      ], paths.versionsRoot, paths.versionRoot) === undefined);
}

{
  const sid = 'S-1-5-21-1-2-3-1001';
  let filesystemState: 'missing' | 'current' = 'missing';
  let snapshot: Record<string, unknown> = { currentUserSid: sid };
  const operations: WindowsTaskSchedulerOperation[] = [];
  const executor: WindowsTaskSchedulerExecutor = {
    execute(operation, input) {
      operations.push(operation);
      if (operation === 'current-user') return { currentUserSid: sid };
      if (operation === 'reconcile') {
        const definition = structuredClone(input.definition);
        snapshot = {
          currentUserSid: sid,
          shared: {
            path: input.sharedPath, sddl: input.expectedSddl,
            childFolders: [sid], tasks: [],
          },
          sidFolder: {
            path: input.sidFolderPath, sddl: input.expectedSddl,
            childFolders: [], tasks: [{ name: 'Broker', ownershipMarker: input.ownershipMarker }],
          },
          task: {
            path: input.taskPath, ownershipMarker: input.ownershipMarker, definition,
            taskSddl: input.expectedSddl,
            enabled: (definition as WindowsScheduledTaskDefinition).enabled ? 'enabled' : 'disabled',
            active: 'inactive', lastResult: 0, xml: '<Task/>',
          },
        };
      }
      if (operation === 'set-enabled' && snapshot.task) {
        (snapshot.task as Record<string, unknown>).enabled = input.enabled ? 'enabled' : 'disabled';
      }
      if (operation === 'run' && snapshot.task) (snapshot.task as Record<string, unknown>).active = 'active';
      if (operation === 'stop' && snapshot.task) (snapshot.task as Record<string, unknown>).active = 'inactive';
      if (operation === 'uninstall') snapshot = { currentUserSid: sid };
      if (operation === 'restore') snapshot = structuredClone(input.snapshot as Record<string, unknown>);
      return structuredClone(snapshot);
    },
  };
  const provider = new WindowsTaskSchedulerServiceProvider({
    context: { platform: 'win32' } as never,
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    installationId: 'install-provider',
    versionKey: 'version-1',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Acquisition\\cosyncing',
    acquisitionExecutablePath: 'C:\\Acquisition\\cosyncing',
    distribution: 'bun-js',
    runtimePath: 'C:\\Tools\\bun.exe',
    webDir: 'C:\\Acquisition\\web',
    environmentEntries: [['COSYNCING_HOME', 'C:\\Users\\Fixture\\.cosyncing']],
    backend: new WindowsTaskSchedulerPowerShellBackend(executor),
    environmentState: () => 'current',
    stageFiles: () => { filesystemState = 'current'; },
    filesystemState: () => filesystemState,
  });
  const before = await provider.inspect();
  await provider.installDefinition();
  const installed = await provider.inspect();
  await provider.setEnabled(false);
  const disabled = await provider.inspect();
  await provider.setEnabled(true);
  const reenabled = await provider.inspect();
  const resources = provider.installedResources();
  const environmentReceipt = resources.find((resource) => resource.id === 'service-environment');
  const captured = await provider.captureTransactionState();
  await provider.start();
  const running = await provider.inspect();
  await provider.restart();
  await provider.uninstall();
  const removed = await provider.inspect();
  await provider.restoreTransactionState(captured);
  const restored = await provider.inspect();
  check('durable Task Scheduler provider maps inspect, install, lifecycle, uninstall, and exact restore',
    before.definition === 'missing' && before.environment === 'current'
      && installed.definition === 'current' && installed.enabled === 'enabled'
      && disabled.enabled === 'disabled' && reenabled.enabled === 'enabled'
      && running.active === 'active'
      && removed.definition === 'drifted' && removed.enabled === 'disabled'
      && restored.definition === 'current' && restored.active === 'inactive'
      && resources.map((resource) => resource.id).join(',')
        === 'service-task-scheduler,service-task-scheduler-sid-folder,service-task-scheduler-shared-folder,'
          + 'service-windows-bootstrap,service-windows-active-install,service-windows-version,service-environment'
      && environmentReceipt?.ownership.installedSha256
        === createHash('sha256').update(provider.expectedEnvironment()).digest('hex'),
    operations.join(','));
  const command = provider.logsCommand({ follow: true, lines: 42 });
  check('Task Scheduler provider keeps a stable bootstrap action and delegates bounded log following to it',
    provider.expectedDefinition().includes('C:\\\\Tools\\\\bun.exe')
      && provider.expectedDefinition().includes('service\\\\windows\\\\service-bootstrap.mjs')
      && command[0] === 'C:\\Tools\\bun.exe'
      && command.slice(-4).join(',') === '--service-logs,--lines,42,--follow');
}

{
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-windows-service-logs-'));
  try {
    const serviceRoot = join(root, 'service', 'windows');
    const logs = join(root, 'logs');
    const bootstrap = join(serviceRoot, 'service-bootstrap.mjs');
    const log = join(logs, 'broker.log');
    mkdirSync(serviceRoot, { recursive: true });
    mkdirSync(logs, { recursive: true });
    writeFileSync(bootstrap, embeddedRuntimeAsset('service/windows/service-bootstrap.mjs').content!);
    writeFileSync(log, 'one\ntwo\nthree\n');
    const bounded = Bun.spawnSync(['bun', bootstrap, '--service-logs', '--lines', '2']);
    check('Windows bootstrap reads a bounded trailing log without entering broker startup',
      bounded.exitCode === 0 && bounded.stdout.toString() === 'two\nthree\n');
    const bootstrapSource = embeddedRuntimeAsset('service/windows/service-bootstrap.mjs').content!;
    check('Windows bootstrap applies the registered bounded crash-restart policy to demand starts',
      bootstrapSource.includes('const RESTART_ATTEMPTS = 3;')
        && bootstrapSource.includes('const RESTART_INTERVAL_MS = 60_000;')
        && bootstrapSource.includes('attempt <= RESTART_ATTEMPTS'));

    const follower = Bun.spawn(['bun', bootstrap, '--service-logs', '--lines', '1', '--follow'], {
      stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    });
    let followed = '';
    const output = (async () => {
      const decoder = new TextDecoder();
      const reader = follower.stdout.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          followed += decoder.decode(value, { stream: true });
        }
      } finally { reader.releaseLock(); }
    })();
    const waitForOutput = async (text: string): Promise<void> => {
      const deadline = Date.now() + 20_000;
      while (!followed.includes(text)) {
        if (follower.exitCode !== null || Date.now() >= deadline) {
          throw new Error(`log follower did not emit ${JSON.stringify(text)}: ${JSON.stringify(followed)}`);
        }
        await Bun.sleep(10);
      }
    };
    try {
      await waitForOutput('three\n');
      // React to the first output immediately: the follower must already
      // have captured the cursor for the file whose tail it just printed.
      appendFileSync(log, 'before-rotation\n');
      await waitForOutput('before-rotation\n');
      for (let generation = 1; generation <= 4; generation += 1) {
        renameSync(log, `${log}.${generation}`);
        const replacement = `after-rotation-${generation}\n`;
        writeFileSync(log, replacement);
        await waitForOutput(replacement);
        appendFileSync(log, `appended-${generation}\n`);
        await waitForOutput(`appended-${generation}\n`);
      }
    } finally {
      follower.kill('SIGTERM');
      await follower.exited;
      await output;
    }
    check('Windows bootstrap log follow reopens after rotation',
      followed === 'three\nbefore-rotation\n'
        + [1, 2, 3, 4].map((generation) => `after-rotation-${generation}\nappended-${generation}\n`).join(''),
      JSON.stringify(followed));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

{
  const manifest = windowsActiveInstallManifest('install-018f', 'version-2');
  check('active installation manifest is one strict authoritative pointer',
    parseWindowsActiveInstallManifest(manifest)?.versionKey === 'version-2'
      && parseWindowsActiveInstallManifest({ ...manifest, applicationPath: 'C:\\mutable\\cosyncing' }) === undefined);
  check('active installation rejects traversal and malformed ownership identity',
    parseWindowsActiveInstallManifest({ ...manifest, versionKey: '..' }) === undefined
      && parseWindowsActiveInstallManifest({ ...manifest, installationId: 'bad\\id' }) === undefined);
}

{
  const environment = windowsServiceEnvironment([
    ['COSYNCING_HOME', 'C:\\Users\\Fixture\\.cosyncing'],
    ['COSYNCING_WEB_DIR', 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\v1\\web'],
  ]);
  check('Windows environment JSON round-trips exact strings without systemd quoting',
    parseWindowsServiceEnvironment(environment)?.variables.COSYNCING_WEB_DIR?.endsWith('\\v1\\web') === true
      && !JSON.stringify(environment).includes('KEY="value"'));
  check('Windows environment JSON rejects unknown fields, non-strings, and newline injection',
    parseWindowsServiceEnvironment({ ...environment, extra: true }) === undefined
      && parseWindowsServiceEnvironment({ schemaVersion: 1, variables: { COSYNCING_HOME: 7 } }) === undefined
      && parseWindowsServiceEnvironment({ schemaVersion: 1, variables: { COSYNCING_HOME: 'ok\nbad' } }) === undefined);
  let duplicateRejected = false;
  try {
    windowsServiceEnvironment([['Path', 'one'], ['PATH', 'two']]);
  } catch {
    duplicateRejected = true;
  }
  check('Windows environment names are unique case-insensitively', duplicateRejected);
}

// The broker listener is not configurable, so a Windows install has no host to get wrong. These checks
// pin that: a persisted Windows config cannot smuggle a listener host in, and the URL the Windows service
// path health-checks is the derived loopback origin rather than anything an operator wrote down.
{
  const home = mkdtempSync(join(tmpdir(), 'cosyncing-windows-loopback-'));
  writeBrokerConfig({
    schemaVersion: BROKER_CONFIG_SCHEMA_VERSION,
    broker: {
      port: 17734,
      machineLabel: 'WINDOWS-FIXTURE',
      // A hostile or pre-schema-2 file. Persisting either of these is what the derived model removes.
      host: '0.0.0.0',
      internalUrl: 'http://0.0.0.0:17734',
      advertisedUrl: 'https://cosy.example.test',
    } as never,
    update: { channel: 'stable' },
  }, home);
  const persisted = JSON.parse(readFileSync(brokerConfigPath(home), 'utf8')) as {
    broker: Record<string, unknown>;
  };
  const inspected = inspectBrokerConfig(home);
  const resolved = resolveBrokerConfiguration({
    packaged: true,
    home,
    // Environment overrides are refused for a packaged install; a Windows service is always packaged.
    env: { PORT: '9', COSYNCING_MACHINE: 'other' },
  });
  check('a Windows broker configuration always resolves to the derived loopback listener',
    durableServiceProviderId('win32') === 'task-scheduler'
      && !('host' in persisted.broker) && !('internalUrl' in persisted.broker)
      && !('advertisedUrl' in persisted.broker)
      && inspected.status === 'ok'
      && inspected.config.broker.host === BROKER_LISTEN_HOST
      && inspected.config.broker.internalUrl === brokerInternalUrl(17734)
      && resolved.config.broker.host === '127.0.0.1'
      && resolved.config.broker.internalUrl === 'http://127.0.0.1:17734'
      && resolved.source.host === 'derived' && resolved.source.internalUrl === 'derived'
      && resolved.environmentOverrides.length === 0,
    `${JSON.stringify(Object.keys(persisted.broker))}:${resolved.config.broker.internalUrl}`);
  rmSync(home, { recursive: true, force: true });
}

// The Windows service environment is the only place an installed broker could be handed a listener or a
// remote origin. It carries neither: the process derives its loopback URL from the port in its own config,
// and no receipt this provider commits describes an external route.
{
  const connectivity = /tailscale|serve|advertis|tunnel|vpn|mesh|proxy/i;
  const entries = brokerServiceEnvironmentEntries({
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\v1\\cosyncing',
    runtimePath: 'C:\\Tools\\bun.exe',
    webDir: 'C:\\Users\\Fixture\\.cosyncing\\service\\windows\\versions\\v1\\web',
    platform: 'win32',
  });
  const names = entries.map(([name]) => name);
  check('the Windows service environment names no listener host, origin, or connectivity provider',
    !names.some((name) => ['HOST', 'PORT', 'COSYNCING_BROKER', 'COSYNCING_HOST'].includes(name))
      && !entries.some(([name, value]) => connectivity.test(name) || connectivity.test(value))
      && !entries.some(([, value]) => /https?:\/\//.test(value))
      && entries.some(([name, value]) => name === 'COSYNCING_HOME' && value === 'C:\\Users\\Fixture\\.cosyncing')
      && !SERVICE_RESOURCE_IDS.some((id) => connectivity.test(id)),
    names.join(','));
}

// Schema 2 is the model the rebased Windows provider has to live under: host and internal URL are derived,
// so the immutable staging transaction converges from the port alone.
{
  const home = mkdtempSync(join(tmpdir(), 'cosyncing-windows-schema2-'));
  writeBrokerConfig({
    schemaVersion: BROKER_CONFIG_SCHEMA_VERSION,
    broker: { port: 17734, machineLabel: 'WINDOWS-FIXTURE' },
    update: { channel: 'stable' },
  } as never, home);
  const effective = resolveBrokerConfiguration({ packaged: true, home });
  const sid = 'S-1-5-21-1-2-3-1001';
  let staged = false;
  let filesystemState: 'missing' | 'current' = 'missing';
  let snapshot: Record<string, unknown> = { currentUserSid: sid };
  const executed: string[] = [];
  const provider = createDurableServiceProvider({
    context: { platform: 'win32' } as never,
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    installationId: 'install-schema2',
    versionKey: 'version-schema2',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Acquisition\\cosyncing',
    acquisitionExecutablePath: 'C:\\Acquisition\\cosyncing',
    distribution: 'bun-js',
    runtimePath: 'C:\\Tools\\bun.exe',
    webDir: 'C:\\Acquisition\\web',
    backend: new WindowsTaskSchedulerPowerShellBackend({
      execute(operation, input) {
        executed.push(operation);
        if (operation === 'current-user') return { currentUserSid: sid };
        if (operation === 'reconcile') {
          snapshot = {
            currentUserSid: sid,
            shared: { path: input.sharedPath, sddl: input.expectedSddl, childFolders: [sid], tasks: [] },
            sidFolder: {
              path: input.sidFolderPath, sddl: input.expectedSddl, childFolders: [],
              tasks: [{ name: 'Broker', ownershipMarker: input.ownershipMarker }],
            },
            task: {
              path: input.taskPath, ownershipMarker: input.ownershipMarker,
              definition: structuredClone(input.definition), taskSddl: input.expectedSddl,
              enabled: 'enabled', active: 'inactive', lastResult: 0, xml: '<Task/>',
            },
          };
        }
        return structuredClone(snapshot);
      },
    }),
    environmentState: () => 'current',
    stageFiles: () => { staged = true; filesystemState = 'current'; },
    filesystemState: () => filesystemState,
  } as never);
  await provider.installDefinition();
  const installed = await provider.inspect();
  check('Task Scheduler staging converges under the derived schema-2 configuration',
    effective.config.schemaVersion === 2
      && effective.config.broker.internalUrl === brokerInternalUrl(effective.config.broker.port)
      && effective.config.broker.internalUrl.startsWith(`http://${BROKER_LISTEN_HOST}:`)
      && staged && installed.definition === 'current' && installed.environment === 'current'
      && executed.includes('reconcile'),
    `${effective.config.broker.internalUrl}:${executed.join(',')}`);
  rmSync(home, { recursive: true, force: true });
}

{
  // ---- The cached verdict may never outlive the inspection that produced it ------------------------
  //
  // The verdict used to be published as soon as the classifications existed, while the filesystem and
  // environment inspections still had to run. An exception from either then left an `owned` answer
  // standing for an inspection that never completed -- and setup reads that answer to decide whether it
  // may touch the service at all.
  const sid = 'S-1-5-21-4-5-6-1001';
  const identity = windowsScheduledTaskIdentity('install-verdict-seq', sid);
  const paths = windowsServiceInstallPaths('C:\\Users\\Fixture\\.cosyncing', 'version-1');
  let filesystemState: 'missing' | 'current' = 'missing';
  let filesystemThrows = false;
  let snapshot: Record<string, unknown> = { currentUserSid: sid };
  const executor: WindowsTaskSchedulerExecutor = {
    execute(operation, input) {
      if (operation === 'current-user') return { currentUserSid: sid };
      if (operation === 'reconcile') {
        const definition = structuredClone(input.definition);
        snapshot = {
          currentUserSid: sid,
          shared: { path: input.sharedPath, sddl: input.expectedSddl, childFolders: [sid], tasks: [] },
          sidFolder: {
            path: input.sidFolderPath, sddl: input.expectedSddl, childFolders: [],
            tasks: [{ name: 'Broker', ownershipMarker: input.ownershipMarker }],
          },
          task: {
            path: input.taskPath, ownershipMarker: input.ownershipMarker, definition,
            taskSddl: input.expectedSddl, enabled: 'enabled', active: 'active', lastResult: 0, xml: '<Task/>',
          },
        };
      }
      return structuredClone(snapshot);
    },
  };
  const provider = new WindowsTaskSchedulerServiceProvider({
    context: { platform: 'win32' } as never,
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    installationId: 'install-verdict-seq',
    versionKey: 'version-1',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Acquisition\\cosyncing',
    acquisitionExecutablePath: 'C:\\Acquisition\\cosyncing',
    distribution: 'bun-js',
    runtimePath: 'C:\\Tools\\bun.exe',
    webDir: 'C:\\Acquisition\\web',
    environmentEntries: [['COSYNCING_HOME', 'C:\\Users\\Fixture\\.cosyncing']],
    backend: new WindowsTaskSchedulerPowerShellBackend(executor),
    taskSchedulerReceiptResources: [
      { id: WINDOWS_TASK_RESOURCE_ID, kind: 'service', target: identity.taskPath,
        ownership: { proof: 'receipt', marker: identity.ownershipMarker } },
      { id: WINDOWS_SID_FOLDER_RESOURCE_ID, kind: 'other', target: identity.sidFolderPath,
        ownership: { proof: 'receipt' } },
      { id: 'service-environment', kind: 'environment-file', target: paths.environmentPath,
        ownership: { proof: 'receipt', marker: 'version-1' } },
    ],
    environmentState: () => 'current',
    stageFiles: () => { filesystemState = 'current'; },
    filesystemState: () => {
      if (filesystemThrows) throw new Error('filesystem inspection failed');
      return filesystemState;
    },
  });

  check('a provider that has not inspected yet claims nothing',
    provider.ownership().definition === 'unknown' && provider.ownership().environment === 'unknown',
    `${provider.ownership().definition}/${provider.ownership().environment}`);

  await provider.installDefinition();
  await provider.inspect();
  const afterSuccess = provider.ownership();
  check('a completed inspection publishes the verdict it derived',
    afterSuccess.definition === 'owned' && afterSuccess.environment === 'owned',
    `${afterSuccess.definition}/${afterSuccess.environment}`);

  filesystemThrows = true;
  let threw = false;
  try { await provider.inspect(); } catch { threw = true; }
  const afterFailure = provider.ownership();
  check('an inspection that throws after classifying leaves unknown, not the previous owned verdict',
    threw && afterFailure.definition === 'unknown' && afterFailure.environment === 'unknown',
    `threw=${threw} ${afterFailure.definition}/${afterFailure.environment}`);
}

// ---- Moving a live install from one version root to the next --------------------------------------
//
// `upgrade` replaces `<home>\bin\cosyncing` and restarts the service. The Scheduled Task does not exec
// that file: it execs a bootstrap that reads `active-install.json` at every start and runs the version
// root named there. These pin the three pieces an upgrade needs to move the service with the binary --
// a pointer path that does not need a version key to be resolved, the receipts that move with a root,
// and a removal that refuses anything not provably one of ours.
{
  const home = 'C:\\Users\\Fixture\\.cosyncing';
  const versionsRoot = windowsServiceInstallPaths(home, 'version-1').versionsRoot;
  check('the pointer file resolves without a version key, and to the same path the layout gives it',
    windowsServiceActiveManifestPath(home) === windowsServiceInstallPaths(home, 'version-1').activeManifestPath
      && windowsServiceActiveManifestPath(home)
        === windowsServiceInstallPaths(home, 'a-completely-different-key').activeManifestPath,
    windowsServiceActiveManifestPath(home));

  // The bootstrap and the pointer are absent on purpose: neither target carries a version key, so an
  // upgrade that activates a new root leaves both receipts exactly as setup wrote them.
  const moved = windowsServiceVersionResources(home, 'version-2');
  check('exactly the version root and its environment file move with a version key',
    moved.map((resource) => `${resource.id}:${resource.ownership.marker}`).join(',')
      === 'service-windows-version:version-2,service-environment:version-2'
      && moved[0]?.target === `${versionsRoot}\\version-2`
      && moved[1]?.target === `${versionsRoot}\\version-2\\environment.json`,
    moved.map((resource) => resource.target).join(','));

  check('a root outside the versions directory, below it, or currently active is never removed',
    !removeWindowsServiceVersionRoot({
      versionsRoot, target: `${home}\\service\\windows`, activeVersionRoot: `${versionsRoot}\\version-2`,
    })
      && !removeWindowsServiceVersionRoot({
        versionsRoot, target: `${versionsRoot}\\version-1\\web`, activeVersionRoot: `${versionsRoot}\\version-2`,
      })
      && !removeWindowsServiceVersionRoot({
        versionsRoot, target: `${versionsRoot}\\version-2`, activeVersionRoot: `${versionsRoot}\\version-2`,
      }));
}

// PR-4: stage real immutable Windows roots without installing or controlling a Scheduled Task.
if (process.platform === 'win32') {
  for (const [custom, nested, olderInstaller] of [[false, false, false], [true, false, false], [true, true, false], [false, false, true]] as const) {
    const scratch = mkdtempSync(join(tmpdir(), 'cosyncing-pr4-web-pin-'));
    try {
      const home = join(scratch, '.cosyncing');
      const old = windowsServiceInstallPaths(home, 'pr4-old');
      const from = { ...BUILD_INFO, version: '1.0.0', distribution: 'bootstrap-js' as const, packaged: true, target: 'universal' };
      const next = { ...from, version: '2.0.0', commit: '2222222' };
      const newPaths = windowsServiceInstallPaths(home, windowsServiceVersionKey(next));
      const application = join(home, 'bin', 'cosyncing');
      const candidateWeb = join(home, 'bin', 'cosyncing-web-2.0.0');
      const customWeb = nested ? join(old.versionRoot, 'custom-web') : join(scratch, 'custom-web');
      const label = nested ? 'nested custom' : custom ? 'custom' : olderInstaller ? 'older installer' : 'installer';
      for (const web of [old.webRoot, candidateWeb, customWeb]) {
        ensureOwnerOnlyDirectory(web);
        atomicWriteOwnerOnly(join(web, 'index.html'), '<html>PR4</html>');
      }
      atomicWriteOwnerOnly(application, '// scratch application');
      const pin = custom ? customWeb : olderInstaller ? join(home, 'bin', 'cosyncing-web-0.6.4') : old.webRoot;
      writeWindowsServiceEnvironment(old.environmentPath, windowsServiceEnvironment([['COSYNCING_WEB_DIR', pin]]));
      writeWindowsActiveInstall(old.activeManifestPath, windowsActiveInstallManifest('install-pr4', 'pr4-old'));
      const state = committedInstallState(new Date().toISOString());
      state.installationId = 'install-pr4';
      state.resources = [...windowsServiceVersionResources(home, 'pr4-old')];
      writeInstallState(state, home);
      writeSetupState({ serviceChoice: 'task-scheduler' }, home);
      const context = createSetupDiagnosisContext({ homeDir: scratch, env: {
        ...process.env, HOME: scratch, USERPROFILE: scratch, COSYNCING_HOME: home,
        XDG_CACHE_HOME: join(scratch, 'cache'), COSYNCING_WEB_DIR: undefined,
      } });
      const versions = createLifecycleServiceVersions({ home, context, buildInfo: from, executablePath: application, runtimePath: process.execPath });
      const activation = versions?.plan(next);
      if (!versions || !activation) throw new Error('scratch version activation missing');
      const webPlan = planServiceWebEnvironment({ state, fromRoot: join(home, 'bin', 'cosyncing-web-1.0.0'),
        toRoot: candidateWeb, versionedService: true, versionedInstallerRoot: old.webRoot });
      check(`PR4 native Windows ${label} pin checks served version only for an installer folder`, webPlan.checkServedVersion === !custom);
      await activation.apply();
      const candidateEnv = parseWindowsServiceEnvironment(JSON.parse(readFileSync(newPaths.environmentPath, 'utf8')));
      check(`PR4 native Windows ${label} pin is carried into the staged version`,
        candidateEnv?.variables.COSYNCING_WEB_DIR === (custom ? customWeb : newPaths.webRoot)
          && inspectWindowsActiveInstall(old.activeManifestPath).status === 'ok', candidateEnv?.variables.COSYNCING_WEB_DIR);
      const nextState = { ...state, resources: [...versions.resources(activation.record.toVersionKey)] };
      let nextPreflight = false;
      try {
        planServiceWebEnvironment({ state: nextState, fromRoot: candidateWeb, toRoot: join(home, 'bin', 'cosyncing-web-3.0.0'), versionedService: true });
        nextPreflight = nextState.resources.find((resource) => resource.id === 'service-environment')?.ownership.installedSha256
          === createHash('sha256').update(readFileSync(newPaths.environmentPath)).digest('hex');
      } catch { /* the assertion names a receipt which cannot authorize the next update */ }
      check(`PR4 native Windows ${label} activation records an environment receipt accepted by the next update`, nextPreflight);
      if (nested) {
        await versions.finalize(activation.record);
        check('PR4 native Windows never removes a superseded root containing the custom pin', existsSync(join(customWeb, 'index.html')));
      }
      await versions.restore(activation.record);
      const restored = inspectWindowsActiveInstall(old.activeManifestPath);
      const restoredEnv = parseWindowsServiceEnvironment(JSON.parse(readFileSync(old.environmentPath, 'utf8')));
      check(`PR4 native Windows ${label} pin and root restore on rollback`,
        restored.status === 'ok' && restored.manifest.versionKey === 'pr4-old'
          && restoredEnv?.variables.COSYNCING_WEB_DIR === pin && !existsSync(newPaths.versionRoot));
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

// The removal itself needs a real filesystem addressed by real Windows paths, which only exists here.
if (process.platform === 'win32') {
  const home = mkdtempSync(join(tmpdir(), 'cosyncing-windows-supersede-'));
  const superseded = windowsServiceInstallPaths(home, 'version-1');
  const active = windowsServiceInstallPaths(home, 'version-2');
  ensureOwnerOnlyDirectory(superseded.webRoot);
  ensureOwnerOnlyDirectory(active.webRoot);
  const removed = removeWindowsServiceVersionRoot({
    versionsRoot: superseded.versionsRoot,
    target: superseded.versionRoot,
    activeVersionRoot: active.versionRoot,
  });
  check('a superseded version root and everything under it go, and the active one stays',
    removed && !existsSync(superseded.versionRoot) && existsSync(active.webRoot),
    `${removed}/${existsSync(superseded.versionRoot)}/${existsSync(active.webRoot)}`);
  rmSync(home, { recursive: true, force: true });
}

// The lifecycle seam `upgrade` drives, against a real pointer file. Windows-only for the same reason the
// removal above is: the layout is addressed with `win32` paths, which name nothing on a POSIX filesystem.
if (process.platform === 'win32') {
  const { createLifecycleServiceVersions } = await import('../../src/installation/broker-lifecycle.ts');
  const home = mkdtempSync(join(tmpdir(), 'cosyncing-windows-versions-'));
  const candidate = {
    version: '2.0.0', commit: 'cafe1234', buildDate: '2026-09-04T00:00:00.000Z',
    target: 'universal', dirty: false, distribution: 'bootstrap-js' as const,
  };
  const options = {
    home,
    buildInfo: { version: '1.0.0' } as never,
    executablePath: join(home, 'bin', 'cosyncing'),
    context: { platform: 'win32' } as never,
  };
  const missing = createLifecycleServiceVersions(options)?.plan(candidate);
  check('no pointer means no versioned install to move, and an upgrade there is the binary swap it was',
    missing === undefined, String(missing));

  const originalPaths = windowsServiceInstallPaths(home, 'version-1');
  writeWindowsServiceEnvironment(originalPaths.environmentPath,
    windowsServiceEnvironment([['COSYNCING_WEB_DIR', originalPaths.webRoot]]));
  writeWindowsActiveInstall(
    windowsServiceActiveManifestPath(home),
    windowsActiveInstallManifest('install-live', 'version-1'),
  );
  const versions = createLifecycleServiceVersions(options);
  const activation = versions?.plan(candidate);
  check('the plan reads the live pointer and keys the candidate by the candidate own build terms',
    activation?.record.installationId === 'install-live'
      && activation?.record.fromVersionKey === 'version-1'
      && activation?.record.toVersionKey === windowsServiceVersionKey(candidate),
    JSON.stringify(activation?.record));
  let missingVersion = '';
  try { versions!.resources('version-removed'); } catch (error) { missingVersion = (error as Error).message; }
  check('a version whose root is gone is reported missing, not unsafe',
    missingVersion === 'windows-service-environment-missing', missingVersion);

  const supersededRoot = windowsServiceInstallPaths(home, 'version-1').versionRoot;
  const candidateRoot = windowsServiceInstallPaths(home, activation!.record.toVersionKey).versionRoot;
  ensureOwnerOnlyDirectory(supersededRoot);
  ensureOwnerOnlyDirectory(candidateRoot);
  writeWindowsActiveInstall(
    windowsServiceActiveManifestPath(home),
    windowsActiveInstallManifest('install-live', activation!.record.toVersionKey),
  );
  await versions!.restore(activation!.record);
  const restored = inspectWindowsActiveInstall(windowsServiceActiveManifestPath(home));
  check('restore points the service back and drops the candidate root, leaving the one it returns to',
    restored.status === 'ok' && restored.manifest.versionKey === 'version-1'
      && !existsSync(candidateRoot) && existsSync(supersededRoot),
    `${restored.status}/${existsSync(candidateRoot)}/${existsSync(supersededRoot)}`);

  ensureOwnerOnlyDirectory(candidateRoot);
  const candidatePaths = windowsServiceInstallPaths(home, activation!.record.toVersionKey);
  writeWindowsServiceEnvironment(candidatePaths.environmentPath,
    windowsServiceEnvironment([['COSYNCING_WEB_DIR', candidatePaths.webRoot]]));
  writeWindowsActiveInstall(windowsServiceActiveManifestPath(home),
    windowsActiveInstallManifest('install-live', activation!.record.toVersionKey));
  await versions!.finalize(activation!.record);
  check('finalize drops the superseded root and never the one the record moved to',
    !existsSync(supersededRoot) && existsSync(candidateRoot),
    `${existsSync(supersededRoot)}/${existsSync(candidateRoot)}`);

  const receipts = versions!.resources(activation!.record.toVersionKey);
  check('the receipts the seam commits carry the provider targets plus the environment content receipt',
    JSON.stringify(receipts.map(({ ownership, ...resource }) => ({
      ...resource, ownership: { proof: ownership.proof, marker: ownership.marker },
    }))) === JSON.stringify(windowsServiceVersionResources(home, activation!.record.toVersionKey))
      && typeof receipts.find((resource) => resource.id === 'service-environment')?.ownership.installedSha256 === 'string');
  rmSync(home, { recursive: true, force: true });
}

{
  // `upgrade` moves the service to a new version root without rewriting a scheduled task whose definition
  // has not changed. `installDefinition` still routes through the same writer, so there is one definition
  // of what a version root is rather than a private copy in the upgrade path.
  const sid = 'S-1-5-21-7-8-9-1001';
  let staged = 0;
  const operations: string[] = [];
  let snapshot: Record<string, unknown> = { currentUserSid: sid };
  const provider = new WindowsTaskSchedulerServiceProvider({
    context: { platform: 'win32' } as never,
    homeDir: 'C:\\Users\\Fixture',
    stateHome: 'C:\\Users\\Fixture\\.cosyncing',
    installationId: 'install-stage-version',
    versionKey: 'version-2',
    cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
    executablePath: 'C:\\Acquisition\\cosyncing',
    acquisitionExecutablePath: 'C:\\Acquisition\\cosyncing',
    distribution: 'bun-js',
    runtimePath: 'C:\\Tools\\bun.exe',
    webDir: 'C:\\Acquisition\\web',
    environmentEntries: [['COSYNCING_HOME', 'C:\\Users\\Fixture\\.cosyncing']],
    backend: new WindowsTaskSchedulerPowerShellBackend({
      execute(operation, input) {
        operations.push(operation);
        if (operation === 'current-user') return { currentUserSid: sid };
        if (operation === 'reconcile') {
          snapshot = {
            currentUserSid: sid,
            shared: { path: input.sharedPath, sddl: input.expectedSddl, childFolders: [sid], tasks: [] },
            sidFolder: {
              path: input.sidFolderPath, sddl: input.expectedSddl, childFolders: [],
              tasks: [{ name: 'Broker', ownershipMarker: input.ownershipMarker }],
            },
            task: {
              path: input.taskPath, ownershipMarker: input.ownershipMarker,
              definition: structuredClone(input.definition), taskSddl: input.expectedSddl,
              enabled: 'enabled', active: 'inactive', lastResult: 0, xml: '<Task/>',
            },
          };
        }
        return structuredClone(snapshot);
      },
    }),
    environmentState: () => 'current',
    stageFiles: () => { staged += 1; },
    filesystemState: () => 'current',
  });
  await provider.stageVersion();
  const stagedAlone = staged;
  const schedulerAfterStage = operations.filter((operation) => operation !== 'current-user');
  await provider.installDefinition();
  check('stageVersion writes a version root and touches no scheduler object; installDefinition uses it',
    stagedAlone === 1 && schedulerAfterStage.length === 0
      && staged === 2 && operations.includes('reconcile'),
    `staged=${stagedAlone}->${staged} scheduler=${operations.join(',')}`);
}

{
  // `cosy update` moving the service to a newer Bun: the Scheduled Task's action is the runtime, so the
  // task is reconciled to name the new one -- and nothing else. No version root is staged by this call (the
  // activation stages it first), and a task the operator disabled stays disabled.
  const sid = 'S-1-5-21-7-8-9-1001';
  const oldRuntime = 'C:\\Users\\Fixture\\.bun\\bin\\bun.exe';
  const newRuntime = 'C:\\Users\\Fixture\\.cosyncing\\runtime\\bun-1.3.20\\bun.exe';
  for (const startEnabled of [true, false]) {
    const operations: string[] = [];
    const reconciled: Array<{ definition?: { executable?: string; enabled?: boolean; arguments?: string } }> = [];
    let staged = 0;
    let snapshot: Record<string, unknown> = { currentUserSid: sid };
    const backend = new WindowsTaskSchedulerPowerShellBackend({
      execute(operation, input) {
        operations.push(operation);
        if (operation === 'current-user') return { currentUserSid: sid };
        if (operation === 'reconcile') {
          reconciled.push(structuredClone(input) as never);
          const definition = structuredClone(input.definition) as { enabled?: boolean };
          snapshot = {
            currentUserSid: sid,
            shared: { path: input.sharedPath, sddl: input.expectedSddl, childFolders: [sid], tasks: [] },
            sidFolder: {
              path: input.sidFolderPath, sddl: input.expectedSddl, childFolders: [],
              tasks: [{ name: 'Broker', ownershipMarker: input.ownershipMarker }],
            },
            task: {
              path: input.taskPath, ownershipMarker: input.ownershipMarker,
              definition, taskSddl: input.expectedSddl,
              enabled: definition.enabled === false ? 'disabled' : 'enabled', active: 'inactive', lastResult: 0, xml: '<Task/>',
            },
          };
        }
        return structuredClone(snapshot);
      },
    });
    const provider = (runtimePath: string) => new WindowsTaskSchedulerServiceProvider({
      context: { platform: 'win32' } as never,
      homeDir: 'C:\\Users\\Fixture',
      stateHome: 'C:\\Users\\Fixture\\.cosyncing',
      installationId: 'install-runtime-switch',
      versionKey: 'version-2',
      cacheRoot: 'C:\\Users\\Fixture\\AppData\\Local\\cosyncing-cache',
      executablePath: 'C:\\Users\\Fixture\\.cosyncing\\bin\\cosyncing',
      acquisitionExecutablePath: 'C:\\Users\\Fixture\\.cosyncing\\bin\\cosyncing',
      distribution: 'bootstrap-js',
      runtimePath,
      webDir: 'C:\\Users\\Fixture\\.cosyncing\\bin\\cosyncing-web-2.0.0',
      environmentEntries: [['COSYNCING_HOME', 'C:\\Users\\Fixture\\.cosyncing']],
      backend,
      environmentState: () => 'current',
      stageFiles: () => { staged += 1; },
      filesystemState: () => 'current',
    });
    await provider(oldRuntime).setEnabled(startEnabled);
    const before = reconciled.at(-1)?.definition;
    reconciled.length = 0;
    operations.length = 0;
    await provider(newRuntime).reconcileDefinition();
    const after = reconciled[0]?.definition;
    check(`a runtime switch reconciles only the task action to the new Bun (task ${startEnabled ? 'enabled' : 'disabled'})`,
      staged === 0 && reconciled.length === 1 && operations.includes('inspect')
        && before?.executable === oldRuntime && after?.executable === newRuntime
        && after?.enabled === startEnabled && after?.arguments === before?.arguments,
      `staged=${staged} ops=${operations.join(',')} ${JSON.stringify({ before, after })}`);
  }
}

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
  console.error(`\nFAIL: ${failed.length}/${results.length} Windows service installation checks failed.`);
  process.exit(1);
}
console.log(`\nPASS ${results.length}/${results.length} Windows service installation checks`);
