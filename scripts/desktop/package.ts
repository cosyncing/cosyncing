import { execFileSync } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { version, description, license } from '../../package.json';
import { name, main, devDependencies } from '../../apps/desktop/package.json';

const unpacked = process.argv.includes('--dir');
const windows = process.platform === 'win32' && process.arch === 'x64';
if (!unpacked && !windows && !(process.platform === 'darwin' && process.arch === 'arm64')) {
  throw Error('Build on Windows x64 or Apple Silicon macOS.');
}

// Stage just the bundle and its one external module. The workspace packages
// are already compiled into dist and must not be resolved again by npm.
const project = resolve('output/desktop/stage');
const desktop = resolve('apps/desktop');
const hooks = resolve('scripts/desktop/package-hooks.cjs');
await mkdir(project, { recursive: true });
await writeFile(resolve(project, 'package.json'), JSON.stringify({
  name, version, description, license,
  main, author: 'cosyncing',
  build: {
    productName: 'cosyncing Desktop Preview',
    appId: 'com.cosyncing.desktop.preview',
    electronVersion: devDependencies.electron,
    electronDist: resolve(desktop, 'node_modules/electron/dist'),
    directories: { output: resolve('output/desktop') },
    beforeBuild: hooks,
    afterPack: process.platform === 'darwin' ? hooks : undefined,
    files: ['package.json', { from: resolve(desktop, 'dist'), to: 'dist' },
      { from: await realpath(resolve(desktop, 'node_modules/undici')), to: 'node_modules/undici' }],
    // Speech.exe is launched with spawn, which needs an ordinary file.
    asar: false,
    win: {
      target: 'nsis', icon: resolve(desktop, 'dist/tray.ico'),
      artifactName: 'cosyncing-${version}-windows-x64-unsigned-Setup.exe',
    },
    nsis: {
      script: resolve(desktop, 'installer.nsi'), packElevateHelper: false,
      differentialPackage: false, useZip: true, preCompressedFileExtensions: [],
      installerLanguages: ['en_US', 'zh_CN', 'ja_JP', 'ko_KR', 'es_ES'],
    },
    mac: {
      target: 'dmg', icon: resolve('apps/client/macos/Runner/Assets.xcassets/AppIcon.appiconset/app_icon_1024.png'),
      artifactName: 'cosyncing-${version}-macos-arm64-unsigned.dmg',
      identity: null, notarize: false,
    },
    dmg: { sign: false },
  },
}));
execFileSync('node', [resolve(desktop, 'node_modules/electron-builder/cli.js'), '--projectDir', project,
  ...(unpacked ? ['--dir'] : windows ? ['--win', '--x64'] : ['--mac', '--arm64']), '--publish', 'never'], {
  stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    CSC_LINK: undefined, WIN_CSC_LINK: undefined, CSC_NAME: undefined },
});
