#!/usr/bin/env bun
/**
 * omp runtime readiness: Bun-flavored gate. Fake bun shims + a fake @oh-my-pi/pi-coding-agent
 * package on POSIX, plus described-Windows launcher fixtures. No broker imports — the adapter
 * package is self-contained (the doctor-context half of the pi readiness test lives in the broker
 * suite; the omp doctor path is exercised through diagnoseOmpSetup's own fixture-free unit surface).
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SetupDiagnosisContext } from '@cosyncing/adapter-api';
import { createPiFamilyVersionProbe, PI_FAMILY_VERSION_FAILURE_TTL_MS } from '@cosyncing/pi-engine';
import {
  diagnoseOmpBunRuntime,
  inspectOmpRuntimeReadiness,
  isOmpVerifiedVersion,
  OMP_DEFAULT_BUN_MINIMUM_VERSION,
  OMP_MINIMUM_SUPPORTED_VERSION,
  OMP_VERIFIED_VERSION_BUN_FLOOR,
  ompIdentityVersion,
  ompInstallAdvice,
  ompSupportsRpcFork,
  type OmpRuntimeHost,
} from '../src/index.ts';

const root = mkdtempSync(join(tmpdir(), 'cosyncing-omp-runtime-'));
const makeExecutable = (path: string, content: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
};

function makeBun(version: string, name: string): string {
  return makeExecutable(join(root, name, 'bun'), `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
}

function makeOmpPackage(name: string, opts: { version?: string; bunEngine?: string; shebang?: string; paddingBytes?: number } = {}): {
  executable: string;
  binDir: string;
} {
  const packageRoot = join(root, name, 'lib', 'node_modules', '@oh-my-pi', 'pi-coding-agent');
  const executable = makeExecutable(
    join(packageRoot, 'dist', 'cli.js'),
    `${opts.shebang ?? '#!/usr/bin/env bun'}\n// fixture\n${'x'.repeat(opts.paddingBytes ?? 0)}`,
  );
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: '@oh-my-pi/pi-coding-agent',
    version: opts.version ?? '17.4.2',
    engines: { bun: opts.bunEngine ?? `>=${OMP_DEFAULT_BUN_MINIMUM_VERSION}` },
  }));
  const binDir = join(root, name, 'bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(executable, join(binDir, 'omp'));
  return { executable, binDir };
}

try {
  const oldBun = makeBun('1.3.8', 'bun-old');
  const floorBun = makeBun('1.3.14', 'bun-floor');
  const newerBun = makeBun('1.4.0', 'bun-newer');
  const pathOmp = makeOmpPackage('path-omp');

  const old = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(oldBun)}:${pathOmp.binDir}`,
  });
  assert.equal(old.ready, false);
  assert.equal(old.detailCode, 'omp-bun-version-below-minimum');
  assert.equal(old.bunVersion, '1.3.8');
  assert.equal(old.requiredBunVersion, OMP_DEFAULT_BUN_MINIMUM_VERSION);
  assert.match(old.message, /effective interpreter is Bun 1\.3\.8/);

  const floor = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(floorBun)}:${pathOmp.binDir}`,
  });
  assert.equal(floor.ready, true);
  assert.equal(floor.detailCode, 'omp-bun-runtime-supported');
  assert.equal(floor.bunVersion, '1.3.14');
  assert.equal(floor.executable, pathOmp.executable, 'PATH symlink must resolve to the package launcher');
  assert.equal(floor.packageVersion, '17.4.2');

  const newer = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(newerBun)}:${pathOmp.binDir}`,
  });
  assert.equal(newer.ready, true);

  const futureOmp = makeOmpPackage('future-omp', { version: '17.4.3' });
  const futurePackage = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(floorBun)}:${futureOmp.binDir}`,
  });
  assert.equal(futurePackage.ready, false, 'an uncaptured future RPC surface must not be writable');
  assert.equal(futurePackage.detailCode, 'omp-package-version-above-verified');
  assert.equal('blocksSessionAccess' in futurePackage, false,
    'an uncaptured future version remains eligible for read-only store discovery');

  // Doctor needs only the shebang prefix. A real omp bundle is much larger
  // than the old whole-file ceiling, and PATH exposes it through a symlink.
  const largeOmp = makeOmpPackage('large-doctor-omp', { paddingBytes: 9 * 1024 * 1024 });
  let prefixBytes = 0;
  const doctorContext: SetupDiagnosisContext = {
    effects: 'forbidden', platform: 'linux', arch: 'x64',
    env: { PATH: `${dirname(floorBun)}:${largeOmp.binDir}` }, homeDir: root,
    resolveExecutable: (command) => command === 'bun' ? floorBun : undefined,
    inspectPath: (path) => ({ status: 'file', readable: true, displayPath: path }),
    readText: (path, maxBytes = 256 * 1024) => {
      try {
        const size = statSync(path).size;
        return size > maxBytes
          ? { ok: false as const, reason: 'too-large' as const }
          : { ok: true as const, text: readFileSync(path, 'utf8') };
      } catch {
        return { ok: false as const, reason: 'missing' as const };
      }
    },
    readTextPrefix: (path, maxBytes) => {
      prefixBytes = maxBytes;
      return { ok: true, text: readFileSync(path).subarray(0, maxBytes).toString('utf8') };
    },
    listDirectory: () => ({ ok: false, reason: 'missing' }),
    processAlive: () => false,
    readPackageVersion: () => undefined,
    runReadOnly: async () => ({ status: 'ok', exitCode: 0, stdout: '1.3.14\n', stderr: '' }),
    fetchJson: async () => ({ status: 'unreachable' }),
    probeTcp: async () => 'closed',
    displayPath: (path) => path,
  };
  const doctorRuntime = await diagnoseOmpBunRuntime(doctorContext, join(largeOmp.binDir, 'omp'));
  assert.equal(doctorRuntime.status, 'pass');
  assert.equal(doctorRuntime.detailCode, 'bun-runtime-supported');
  assert.equal(prefixBytes, 4096, 'doctor reads only the bounded launcher prefix');

  const oldOmp = makeOmpPackage('old-version-omp', { version: '17.4.1' });
  const oldOmpResult = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(newerBun)}:${oldOmp.binDir}`,
  });
  assert.equal(oldOmpResult.ready, false,
    'a POSIX Bun launcher must not pass on Bun compatibility when the omp package is below floor');
  assert.equal(oldOmpResult.detailCode, 'omp-package-version-below-minimum');
  assert.equal(oldOmpResult.packageVersion, '17.4.1');
  assert.match(oldOmpResult.message, new RegExp(OMP_MINIMUM_SUPPORTED_VERSION.replaceAll('.', '\\.')));

  // The installed package's own engines.bun RAISES the floor above the built-in default.
  const strictEngine = makeOmpPackage('strict-engine-omp', { bunEngine: '>=1.4.0' });
  const strict = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(floorBun)}:${strictEngine.binDir}`,
  });
  assert.equal(strict.ready, false, 'the package engines.bun floor governs over the built-in default');
  assert.equal(strict.requiredBunVersion, '1.4.0');
  const strictOk = await inspectOmpRuntimeReadiness({
    PATH: `${dirname(newerBun)}:${strictEngine.binDir}`,
  });
  assert.equal(strictOk.ready, true);

  // COSYNCING_OMP_BIN with a DIRECT bun shebang binds the interpreter to that exact bun.
  const override = makeExecutable(join(root, 'override', 'omp-custom'), `#!${newerBun}\n// custom fixture\n`);
  const explicit = await inspectOmpRuntimeReadiness({
    PATH: '/usr/bin:/bin',
    COSYNCING_OMP_BIN: override,
  }, {
    probeVersionOutput: (invocation) => ({
      output: invocation.originalPath === override ? '17.4.2' : '1.4.0',
    }),
  });
  assert.equal(explicit.ready, true);
  assert.equal(explicit.bunExecutable, newerBun);
  assert.equal(explicit.requiredBunVersion, OMP_DEFAULT_BUN_MINIMUM_VERSION);
  assert.equal(explicit.packageVersion, '17.4.2');

  const unverifiedOverride = await inspectOmpRuntimeReadiness({
    PATH: '/usr/bin:/bin',
    COSYNCING_OMP_BIN: override,
  }, {
    probeVersionOutput: (invocation) => ({
      output: invocation.originalPath === override ? 'unrelated Bun tool' : '1.4.0',
    }),
  });
  assert.equal(unverifiedOverride.ready, false,
    'a package-less POSIX Bun launcher must prove it is omp before Bun qualification');
  assert.equal(unverifiedOverride.detailCode, 'omp-posix-identity-unverified');

  // Doctor identifies a package-less Bun launcher exactly as readiness does: by its own bounded
  // `--version` answer, which must be the verified omp. It used to fail every such launcher as
  // `bun-runtime-package-version-unverified` while readiness drove the same omp.
  for (const [answer, ready, status, detailCode] of [
    ['17.4.2\n', true, 'pass', 'bun-runtime-supported'],
    ['17.4.3\n', false, 'fail', 'bun-runtime-launcher-above-verified'],
    ['17.4.1\n', false, 'fail', 'bun-runtime-launcher-below-minimum'],
    ['unrelated Bun tool\n', false, 'fail', 'bun-runtime-launcher-identity-unverified'],
  ] as const) {
    const readiness = await inspectOmpRuntimeReadiness({
      PATH: '/usr/bin:/bin',
      COSYNCING_OMP_BIN: override,
    }, {
      probeVersionOutput: (invocation) => ({ output: invocation.originalPath === override ? answer : '1.4.0' }),
    });
    assert.equal(readiness.ready, ready, `readiness for a launcher answering ${JSON.stringify(answer)}`);
    const doctor = await diagnoseOmpBunRuntime({
      ...doctorContext,
      env: { PATH: '/usr/bin:/bin', COSYNCING_OMP_BIN: override },
      resolveExecutable: (command) => command === newerBun ? newerBun : undefined,
      readTextPrefix: (path, maxBytes) => ({ ok: true, text: readFileSync(path).subarray(0, maxBytes).toString('utf8') }),
      runReadOnly: async (executable) => ({
        status: 'ok', exitCode: 0, stdout: executable === override ? answer : '1.4.0\n', stderr: '',
      }),
    }, override);
    assert.deepEqual({ status: doctor.status, detailCode: doctor.detailCode }, { status, detailCode },
      `doctor for a launcher answering ${JSON.stringify(answer)}`);
  }

  // omp 19.1.0 is the second captured build. Its package declares `engines.bun >=1.4.4` (measured),
  // so the same Bun that drives 17.4.2 is refused for it, and a release between the two captured
  // ones stays Observe-only.
  const bun144 = makeBun('1.4.4', 'bun-1.4.4');
  const omp19 = makeOmpPackage('omp-19', { version: '19.1.0', bunEngine: `>=${OMP_VERIFIED_VERSION_BUN_FLOOR}` });
  const omp19OldBun = await inspectOmpRuntimeReadiness({ PATH: `${dirname(floorBun)}:${omp19.binDir}` });
  assert.equal(omp19OldBun.ready, false, 'omp 19.1.0 needs the Bun its package declares');
  assert.equal(omp19OldBun.detailCode, 'omp-bun-version-below-minimum');
  assert.equal(omp19OldBun.requiredBunVersion, '1.4.4');
  const omp19Ready = await inspectOmpRuntimeReadiness({ PATH: `${dirname(bun144)}:${omp19.binDir}` });
  assert.equal(omp19Ready.ready, true, 'omp 19.1.0 on Bun 1.4.4 is a verified runtime');
  assert.equal(omp19Ready.packageVersion, '19.1.0');
  const between = makeOmpPackage('omp-between', { version: '18.2.0', bunEngine: `>=${OMP_VERIFIED_VERSION_BUN_FLOOR}` });
  const betweenResult = await inspectOmpRuntimeReadiness({ PATH: `${dirname(bun144)}:${between.binDir}` });
  assert.equal(betweenResult.ready, false, 'a release between two captured builds is not captured');
  assert.equal(betweenResult.detailCode, 'omp-package-version-above-verified');
  assert.match(betweenResult.message, /verified only for omp 17\.4\.2 and 19\.1\.0/);
  assert.match(betweenResult.message, /Bun 1\.4\.4/, 'the refusal names the Bun omp 19.1.0 needs');
  const futureNineteen = makeOmpPackage('omp-19-next', { version: '19.2.0', bunEngine: `>=${OMP_VERIFIED_VERSION_BUN_FLOOR}` });
  assert.equal(
    (await inspectOmpRuntimeReadiness({ PATH: `${dirname(bun144)}:${futureNineteen.binDir}` })).detailCode,
    'omp-package-version-above-verified',
  );

  // omp 19.1.0 answers `--version` as `omp/19.1.0` (captured stdout); 17.4.2 answers a bare version.
  assert.equal(ompIdentityVersion('omp/19.1.0\n'), '19.1.0');
  assert.equal(ompIdentityVersion('17.4.2\n'), '17.4.2');
  assert.equal(ompIdentityVersion('other/19.1.0\n'), undefined, "a version beside another tool's name is not omp");
  const native19 = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: makeExecutable(join(root, 'native-19', 'omp'), 'native fixture — no shebang\n'), PATH: '' },
    { probeVersionOutput: () => ({ output: 'omp/19.1.0\n' }) },
  );
  assert.equal(native19.ready, true, 'the captured omp 19.1.0 version answer identifies omp');
  assert.equal(native19.packageVersion, '19.1.0');

  assert.deepEqual(['17.4.2', '19.1.0', '18.2.0', '19.1.1', '17.4.1'].map(isOmpVerifiedVersion), [true, true, false, false, false]);
  assert.deepEqual(['17.4.2', '19.1.0', '18.2.0', undefined].map(ompSupportsRpcFork), [false, true, false, false],
    'only a captured build whose RPC has fork offers it');

  // Doctor reads a version list too: 19.1.0 passes, a release between the captured ones does not.
  // Its fix is the captured omp the detected Bun can run: omp 19.1.0 does not start below Bun
  // 1.4.4, so on Bun 1.4.0 the runnable command is omp 17.4.2, with Bun's upgrade named first.
  for (const [answer, bunAnswer, status, detailCode, command, message] of [
    ['omp/19.1.0\n', '1.4.0\n', 'pass', 'bun-runtime-supported', undefined, undefined],
    ['18.2.0\n', '1.4.0\n', 'fail', 'bun-runtime-launcher-above-verified',
      'bun install -g @oh-my-pi/pi-coding-agent@17.4.2',
      /Install omp 17\.4\.2, which runs on Bun 1\.4\.0 \(omp 19\.1\.0 needs Bun 1\.4\.4 or newer, so upgrade Bun first to use it\)/],
    ['18.2.0\n', '1.4.4\n', 'fail', 'bun-runtime-launcher-above-verified',
      'bun install -g @oh-my-pi/pi-coding-agent@19.1.0',
      /Install omp 19\.1\.0, which Bun 1\.4\.4 runs/],
  ] as const) {
    const doctor = await diagnoseOmpBunRuntime({
      ...doctorContext,
      env: { PATH: '/usr/bin:/bin', COSYNCING_OMP_BIN: override },
      resolveExecutable: (candidate) => candidate === newerBun ? newerBun : undefined,
      readTextPrefix: (path, maxBytes) => ({ ok: true, text: readFileSync(path).subarray(0, maxBytes).toString('utf8') }),
      runReadOnly: async (executable) => ({
        status: 'ok', exitCode: 0, stdout: executable === override ? answer : bunAnswer, stderr: '',
      }),
    }, override);
    assert.deepEqual({ status: doctor.status, detailCode: doctor.detailCode }, { status, detailCode },
      `doctor for a launcher answering ${JSON.stringify(answer)} on Bun ${bunAnswer.trim()}`);
    if (status === 'fail') {
      assert.match(doctor.summary, /verified only for omp 17\.4\.2 and 19\.1\.0/);
      assert.equal(doctor.remediation?.kind, 'command');
      assert.equal(doctor.remediation?.command, command, `install command on Bun ${bunAnswer.trim()}`);
      assert.match(doctor.remediation?.message ?? '', message!);
    }
  }
  // The same choice where doctor reads only omp's own version check (no Bun answer).
  assert.deepEqual(ompInstallAdvice('1.4.4').command, 'bun install -g @oh-my-pi/pi-coding-agent@19.1.0');
  assert.deepEqual(ompInstallAdvice('1.3.14').command, 'bun install -g @oh-my-pi/pi-coding-agent@17.4.2');
  assert.deepEqual(ompInstallAdvice(undefined).command, 'bun install -g @oh-my-pi/pi-coding-agent@17.4.2',
    'an unknown Bun gets the omp that runs on the default floor');

  const missing = await inspectOmpRuntimeReadiness({ PATH: join(root, 'empty') });
  assert.equal(missing.ready, false);
  assert.equal(missing.detailCode, 'omp-binary-missing');

  // A non-Bun shebang is not a supported omp launcher.
  const nodeShebang = makeExecutable(join(root, 'node-shebang', 'omp'), '#!/usr/bin/env node\n// fixture\n');
  const unresolved = await inspectOmpRuntimeReadiness({ COSYNCING_OMP_BIN: nodeShebang, PATH: process.env.PATH });
  assert.equal(unresolved.ready, false);
  assert.equal(unresolved.detailCode, 'omp-bun-interpreter-unresolved');

  // Native (no-shebang) launchers: the identity comes from the bounded --version answer alone.
  // omp 17.4.2 prints a BARE version (`17.4.2\n`) — no name token — so that exact shape must pass.
  const nativeBin = makeExecutable(join(root, 'native', 'omp'), 'native fixture — no shebang\n');
  const nativeProbe = (output: string | undefined): Partial<OmpRuntimeHost> => ({
    probeVersionOutput: () => (output === undefined ? {} : { output }),
  });
  const nativeBare = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe('17.4.2'),
  );
  assert.equal(nativeBare.ready, true, "omp's bare `--version` answer is its identity");
  assert.equal(nativeBare.detailCode, 'omp-native-runtime-ready');
  assert.equal(nativeBare.packageVersion, '17.4.2');

  const nativeNamed = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe('oh-my-pi 17.4.2'),
  );
  assert.equal(nativeNamed.ready, true, 'a name-line identity is equally accepted');

  const nativeBelow = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe('17.3.9'),
  );
  assert.equal(nativeBelow.ready, false);
  assert.equal(nativeBelow.detailCode, 'omp-native-version-below-minimum');
  assert.equal(nativeBelow.packageVersion, '17.3.9');

  const nativeFuture = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe('17.4.3'),
  );
  assert.equal(nativeFuture.ready, false);
  assert.equal(nativeFuture.detailCode, 'omp-native-version-above-verified');

  const nativeForeign = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe('unrelated-tool 17.4.2'),
  );
  assert.equal(nativeForeign.ready, false, "a version inside another tool's output is not omp");
  assert.equal(nativeForeign.detailCode, 'omp-native-identity-unverified');

  const nativeSilent = await inspectOmpRuntimeReadiness(
    { COSYNCING_OMP_BIN: nativeBin, PATH: '' },
    nativeProbe(undefined),
  );
  assert.equal(nativeSilent.ready, false);
  assert.equal(nativeSilent.detailCode, 'omp-native-identity-unverified');

  // -------------------------------------------------------------------------
  // Described Windows launchers: a `.cmd`-style shim with the package installed beside it and the
  // interpreter (`bun.exe`) in the same prefix. Same described-host rule as the pi gate.
  // -------------------------------------------------------------------------
  const BUN_PREFIX = 'C:\\Users\\dev\\.bun\\bin';
  const OMP_PACKAGE = '@oh-my-pi/pi-coding-agent';
  const SHIM = `${BUN_PREFIX}\\omp.CMD`;
  const BUN_EXE = `${BUN_PREFIX}\\bun.exe`;
  const packageJsonPath = `${BUN_PREFIX}\\node_modules\\@oh-my-pi\\pi-coding-agent\\package.json`;
  const ompPackageJson = (version: unknown = '17.4.2'): string => JSON.stringify({
    name: OMP_PACKAGE,
    version,
    engines: { bun: `>=${OMP_DEFAULT_BUN_MINIMUM_VERSION}` },
  });

  interface DescribedWindowsHost {
    executables?: readonly string[];
    files?: Record<string, string>;
    versions?: Record<string, string>;
  }

  function describeWindowsHost(fixture: DescribedWindowsHost): { host: Partial<OmpRuntimeHost>; probed: string[] } {
    const fold = (path: string): string => path.toLowerCase();
    const executables = new Set((fixture.executables ?? []).map(fold));
    const files = new Map(Object.entries(fixture.files ?? {}).map(([key, value]) => [fold(key), value]));
    const versions = new Map(Object.entries(fixture.versions ?? {}).map(([key, value]) => [fold(key), value]));
    const realCase = new Map<string, string>();
    for (const path of [...(fixture.executables ?? []), ...Object.keys(fixture.files ?? {})]) {
      realCase.set(fold(path), path);
    }
    const probed: string[] = [];
    return {
      probed,
      host: {
        platform: 'win32',
        isExecutableFile: (path) => executables.has(fold(path)),
        canonicalize: (path) => realCase.get(fold(path)) ?? path,
        readLauncherPrefix: (path) => {
          throw new Error(`readiness must not read this launcher's contents: ${path}`);
        },
        readBoundedText: (path, maxBytes) => {
          const text = files.get(fold(path));
          if (text === undefined) return { ok: false, reason: 'missing' };
          if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, reason: 'too-large' };
          return { ok: true, text };
        },
        probeVersionOutput: (invocation) => {
          probed.push(invocation.originalPath);
          const output = versions.get(fold(invocation.originalPath));
          return output === undefined ? {} : { output };
        },
      },
    };
  }

  const windowsEnv = (pathValue: string): NodeJS.ProcessEnv => ({
    Path: pathValue,
    PathExt: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  });
  const PREFIX_ON_PATH = windowsEnv(`C:\\Windows\\System32;${BUN_PREFIX.toLowerCase()}`);

  const supportedShim = describeWindowsHost({
    executables: [SHIM, BUN_EXE],
    files: { [packageJsonPath]: ompPackageJson() },
    versions: { [SHIM]: '17.4.2', [BUN_EXE]: '1.4.0' },
  });
  const shimReady = await inspectOmpRuntimeReadiness(PREFIX_ON_PATH, supportedShim.host);
  assert.equal(shimReady.ready, true, 'a Windows shim beside its package is a Bun launcher');
  assert.equal(shimReady.detailCode, 'omp-bun-runtime-supported');
  assert.equal(shimReady.executable, SHIM);
  assert.equal(shimReady.bunExecutable, BUN_EXE);
  assert.equal(shimReady.bunVersion, '1.4.0');
  assert.equal(shimReady.packageVersion, '17.4.2');
  assert.deepEqual(supportedShim.probed, [SHIM, BUN_EXE],
    'the resolved shim is asked what it is, and only then is the interpreter probed');

  const oldPackage = describeWindowsHost({
    executables: [SHIM, BUN_EXE],
    files: { [packageJsonPath]: ompPackageJson('17.0.0') },
    versions: { [SHIM]: '17.0.0', [BUN_EXE]: '1.4.0' },
  });
  const belowFloor = await inspectOmpRuntimeReadiness(PREFIX_ON_PATH, oldPackage.host);
  assert.equal(belowFloor.ready, false, 'the adapter floor applies to a batch launcher too');
  assert.equal(belowFloor.detailCode, 'omp-batch-version-below-minimum');
  assert.equal(belowFloor.packageVersion, '17.0.0');
  assert.match(belowFloor.message, new RegExp(OMP_MINIMUM_SUPPORTED_VERSION.replaceAll('.', '\\.')));

  const futureWindowsPackage = describeWindowsHost({
    executables: [SHIM, BUN_EXE],
    files: { [packageJsonPath]: ompPackageJson('18.0.0') },
    versions: { [SHIM]: '18.0.0', [BUN_EXE]: '1.4.0' },
  });
  const futureWindows = await inspectOmpRuntimeReadiness(PREFIX_ON_PATH, futureWindowsPackage.host);
  assert.equal(futureWindows.ready, false);
  assert.equal(futureWindows.detailCode, 'omp-batch-version-above-verified');

  const replacedShim = describeWindowsHost({
    executables: [SHIM, BUN_EXE],
    files: { [packageJsonPath]: ompPackageJson() },
    versions: { [SHIM]: 'other-tool 1.2.3', [BUN_EXE]: '1.4.0' },
  });
  const replaced = await inspectOmpRuntimeReadiness(PREFIX_ON_PATH, replacedShim.host);
  assert.equal(replaced.ready, false,
    "a shim replaced beside a legitimate omp installation must not pass on its neighbour's evidence");
  assert.equal(replaced.detailCode, 'omp-batch-identity-mismatch');

  const noPackage = describeWindowsHost({
    executables: [SHIM, BUN_EXE],
    versions: { [SHIM]: '17.4.2', [BUN_EXE]: '1.4.0' },
  });
  const missingPackage = await inspectOmpRuntimeReadiness(PREFIX_ON_PATH, noPackage.host);
  assert.equal(missingPackage.ready, false, 'a shim with no package beside it proves no omp identity');
  assert.equal(missingPackage.detailCode, 'omp-package-identity-missing');

  // -------------------------------------------------------------------------
  // The Bun probe runs beside the broker's event loop, never in front of it, and is shared per
  // interpreter identity. The interpreters are shell fakes that log each start.
  // -------------------------------------------------------------------------
  const spawnLog = (name: string): string => join(root, `${name}.spawns`);
  const spawnCount = (name: string): number => {
    try {
      return readFileSync(spawnLog(name), 'utf8').length;
    } catch {
      return 0;
    }
  };
  const makeLoggedBun = (name: string, body: string): string =>
    makeExecutable(join(root, name, 'bun'), `#!/bin/sh\nprintf x >> '${spawnLog(name)}'\n${body}\n`);
  const probedOmp = makeOmpPackage('probed-omp');
  const envFor = (bun: string): NodeJS.ProcessEnv => ({ PATH: `${dirname(bun)}:${probedOmp.binDir}` });

  /** Runs `work` while a 10 ms interval keeps time, and reports the longest gap between its ticks. */
  async function watchEventLoop<T>(work: () => Promise<T>): Promise<{ value: T; elapsedMs: number; maxGapMs: number }> {
    let last = performance.now();
    let maxGapMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGapMs = Math.max(maxGapMs, now - last);
      last = now;
    }, 10);
    try {
      const started = performance.now();
      const value = await work();
      const elapsedMs = performance.now() - started;
      // A few more turns, so a stall that ended together with the work is measured too.
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { value, elapsedMs, maxGapMs };
    } finally {
      clearInterval(timer);
    }
  }

  const slowBun = makeLoggedBun('bun-slow', `/bin/sleep 2\nprintf '%s\\n' '1.3.14'`);
  const slow = await watchEventLoop(() => inspectOmpRuntimeReadiness(envFor(slowBun)));
  assert.equal(slow.value.ready, true, 'a slow Bun still qualifies once it answers');
  assert.equal(slow.value.bunVersion, '1.3.14');
  assert.ok(slow.elapsedMs >= 1_900, `readiness waited for Bun's answer (${Math.round(slow.elapsedMs)} ms)`);
  // Ten times below the two seconds a blocked loop would show, with room for a busy CI runner.
  assert.ok(slow.maxGapMs < 200,
    `the event loop kept turning while Bun answered (longest gap ${Math.round(slow.maxGapMs)} ms)`);
  assert.equal(spawnCount('bun-slow'), 1);

  const sharedBun = makeLoggedBun('bun-shared', `printf '%s\\n' '1.3.14'`);
  const [sharedFirst, sharedSecond] = await Promise.all([
    inspectOmpRuntimeReadiness(envFor(sharedBun)),
    inspectOmpRuntimeReadiness(envFor(sharedBun)),
  ]);
  assert.equal(sharedFirst.ready && sharedSecond.ready, true);
  assert.equal(spawnCount('bun-shared'), 1, 'two callers asking at once share one Bun probe');

  let clockMs = 1_000_000;
  const probingHost: Partial<OmpRuntimeHost> = {
    probeVersionOutput: createPiFamilyVersionProbe({ clock: () => clockMs, timeoutMs: 300 }),
  };
  const failingBun = makeLoggedBun('bun-failing', 'exit 3');
  assert.equal((await inspectOmpRuntimeReadiness(envFor(failingBun), probingHost)).detailCode,
    'omp-bun-version-unavailable');
  clockMs += PI_FAMILY_VERSION_FAILURE_TTL_MS - 1;
  assert.equal((await inspectOmpRuntimeReadiness(envFor(failingBun), probingHost)).detailCode,
    'omp-bun-version-unavailable');
  assert.equal(spawnCount('bun-failing'), 1, 'a failed Bun probe is not spawned again within its window');
  clockMs += 1;
  await inspectOmpRuntimeReadiness(envFor(failingBun), probingHost);
  assert.equal(spawnCount('bun-failing'), 2, 'Bun is asked again once that window has passed');

  const changingBun = makeLoggedBun('bun-changing', `printf '%s\\n' '1.3.14'`);
  await inspectOmpRuntimeReadiness(envFor(changingBun), probingHost);
  await inspectOmpRuntimeReadiness(envFor(changingBun), probingHost);
  assert.equal(spawnCount('bun-changing'), 1, 'an answer is held while the Bun file is unchanged');
  const touched = new Date(Date.now() + 60_000);
  utimesSync(changingBun, touched, touched);
  await inspectOmpRuntimeReadiness(envFor(changingBun), probingHost);
  assert.equal(spawnCount('bun-changing'), 2, 'a changed mtime is asked again');

  console.log('PASS: omp readiness qualifies the effective Bun launcher on POSIX shebangs, native bare-version executables, and Windows shims');
} finally {
  rmSync(root, { recursive: true, force: true });
}
