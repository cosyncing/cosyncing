import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { version, description, license } from '../../package.json';
import { name, main, devDependencies } from '../../apps/desktop/package.json';
import { desktopClientHost } from '../../packages/typescript/broker/src/updates/desktop-client.ts';
import { windowsSystemTar } from '../../packages/typescript/broker/src/updates/desktop-client-archive.ts';
import { desktopClientAssetName } from '../../packages/typescript/broker/src/updates/desktop-client-types.ts';

// Windows PowerShell cannot load its modules from the path PowerShell 7 passes on.
delete process.env.PSModulePath;
const host = desktopClientHost({ home: '' });
if (!host) throw Error('Build on Linux x64, Windows x64 or Apple Silicon macOS.');
const windows = host === 'windows-x64';
const mac = host === 'macos-arm64';
const output = resolve('output/desktop');
const release = resolve('output/client-release');
const project = join(output, 'stage');
const desktop = resolve('apps/desktop');
const electronDist = join(desktop, 'node_modules/electron/dist');
const undici = await realpath(join(desktop, 'node_modules/undici'));
const hooks = resolve('scripts/desktop/package-hooks.cjs');
const folder = `cosyncing-client-${version}-${host}`;
const archive = join(release, desktopClientAssetName(host, version));
const setup = folder + '-unsigned-Setup.exe';
const docs = join(project, 'notices');
await mkdir(docs, { recursive: true });
await copyFile('LICENSE', join(docs, 'LICENSE.txt'));
await copyFile('NOTICE', join(docs, 'NOTICE'));
await copyFile('docs/release/client-release-notes.md', join(docs, 'README.md'));

// Bun leaves undici external. The reader also ships fonts, CMaps and decoders.
const dirs: string[] = await Bun.file(join(output, 'packages.json')).json();
for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
  if (!Bun.file(join(electronDist, file)).size) throw Error('Missing Electron runtime notice: ' + file);
}
const notices = [];
for (const dir of [...dirs, undici]) {
  const { name, version, license } = await Bun.file(join(dir, 'package.json')).json();
  const id = name + '@' + version;
  const file = (await readdir(dir)).find(f => /^licen[cs]e(\.md|\.txt)?$/i.test(f));
  let text = file && await Bun.file(join(dir, file)).text();
  // These versions publish the attribution in their READMEs and use the
  // same MIT terms as KaTeX in the reader notices.
  if (!file && license === 'MIT' && ['remark-math@6.0.0', 'rehype-katex@7.0.1'].includes(id)) {
    const readme = await Bun.file(join(dir, 'readme.md')).text();
    const author = readme.match(/^\[MIT\]\[license\] © \[([^\]]+)\]\[author\]/m)?.[1];
    const mit = await Bun.file('packages/typescript/client-ui/node_modules/katex/LICENSE').text();
    if (author && mit.includes('Permission is hereby granted')) text = mit.replace(/^Copyright .+$/m, 'Copyright ' + author);
  }
  if (!text?.trim()) throw Error('Missing licence text for ' + id);
  notices.push(id + '\n' + text);
}
notices.push(await Bun.file('apps/client/assets/fonts/OFL.txt').text(),
  'Reader resources\n' + await Bun.file(join(desktop, 'dist/reader-licenses.txt')).text());
await writeFile(join(docs, 'THIRD-PARTY-LICENSES.txt'), notices.join('\n\n'));

// Stage only the compiled workspace and its one external module.
await writeFile(join(project, 'package.json'), JSON.stringify({
  name, version, description, license, main, author: 'cosyncing', productName: 'Cosyncing',
  build: {
    appId: 'com.cosyncing.client',
    electronVersion: devDependencies.electron, electronDist,
    directories: { output },
    beforeBuild: hooks, afterPack: mac ? hooks : undefined,
    files: ['package.json', { from: join(desktop, 'dist'), to: 'dist' },
      { from: undici, to: 'node_modules/undici' }],
    // Speech.exe is launched with spawn, which needs an ordinary file.
    asar: false,
    linux: { executableName: 'cosyncing' },
    win: {
      target: 'nsis', executableName: 'cosyncing', icon: join(desktop, 'dist/app.ico'),
      signExecutable: false, artifactName: setup, extraFiles: [{ from: docs, to: '.' }],
    },
    nsis: {
      script: join(desktop, 'installer.nsi'), packElevateHelper: false,
      differentialPackage: false, useZip: true, preCompressedFileExtensions: [],
      installerLanguages: ['en_US', 'zh_CN', 'ja_JP', 'ko_KR', 'es_ES'],
    },
    mac: {
      icon: resolve('apps/client/macos/Runner/Assets.xcassets/AppIcon.appiconset/app_icon_1024.png'),
      identity: null, notarize: false,
      // With a local runtime the builder copies only Electron.app.
      extraResources: [{ from: docs, to: '.' },
        { from: join(electronDist, 'LICENSE'), to: 'LICENSE.electron.txt' },
        { from: join(electronDist, 'LICENSES.chromium.html'), to: 'LICENSES.chromium.html' }],
    },
  },
}));
execFileSync('node', [join(desktop, 'node_modules/electron-builder/cli.js'), '--projectDir', project,
  ...(windows ? ['--win', '--x64'] : ['--dir']), '--publish', 'never'], {
  stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    CSC_LINK: undefined, WIN_CSC_LINK: undefined, CSC_NAME: undefined },
});

const stage = join(output, folder);
await rm(stage, { recursive: true, force: true });
await mkdir(release, { recursive: true });
if (windows) {
  await rename(join(output, 'win-unpacked'), stage);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    foreach ($file in $env:APP_EXE, $env:SETUP) {
      if ((Get-AuthenticodeSignature -LiteralPath $file).Status -ne 'NotSigned') { throw "Expected unsigned $file" }
    }`], { stdio: 'inherit', env: { ...process.env, APP_EXE: join(stage, 'cosyncing.exe'), SETUP: join(output, setup) } });
  execFileSync(windowsSystemTar(), ['-acf', archive, '-C', output, folder], { stdio: 'inherit' });
  await rename(join(output, setup), join(release, setup));
} else {
  await mkdir(stage);
  for (const file of await readdir(docs)) await copyFile(join(docs, file), join(stage, file));
  if (mac) {
    const app = join(stage, 'Cosyncing.app');
    await rename(join(output, 'mac-arm64/Cosyncing.app'), app);
    const signature = spawnSync('codesign', ['-dv', '--verbose=4', app], { encoding: 'utf8' });
    if (signature.status !== 0 || !/^Signature=adhoc$/m.test(signature.stderr)) throw Error(signature.stderr);
    await symlink('/Applications', join(stage, 'Applications'));
    execFileSync('ditto', ['-c', '-k', '--norsrc', '--keepParent', app, archive], { stdio: 'inherit' });
    execFileSync('hdiutil', ['create', '-volname', 'Cosyncing ' + version, '-srcfolder', stage,
      '-ov', '-format', 'UDZO', archive.replace(/\.zip$/, '.dmg')], { stdio: 'inherit' });
  } else {
    await rename(join(output, 'linux-unpacked'), join(stage, 'app'));
    await copyFile('scripts/desktop/cosyncing', join(stage, 'cosyncing'));
    await chmod(join(stage, 'cosyncing'), 0o755);
    execFileSync('tar', ['-czf', archive, '-C', output, folder], { stdio: 'inherit' });
  }
}
