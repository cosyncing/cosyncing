import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync,
  rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { _electron } from 'playwright-core';
import { version } from '../../package.json';
import { ensureOwnerOnlyDirectory } from '../../packages/typescript/broker/src/security/secure-files.ts';
import { desktopClientExecutable, desktopClientHost, desktopClientIsRunning, expectedDesktopClientPath,
  validateDesktopClientTree } from '../../packages/typescript/broker/src/updates/desktop-client.ts';
import { extractDesktopArchive } from '../../packages/typescript/broker/src/updates/desktop-client-archive.ts';
import { desktopClientAssetName } from '../../packages/typescript/broker/src/updates/desktop-client-types.ts';

// Windows PowerShell cannot load its modules from the path PowerShell 7 passes on.
delete process.env.PSModulePath;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-check-')));
const folder = join(root, 'cosyncing');
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
  COSYNCING_HOME: join(root, '.cosyncing'), COSYNCING_TEST_INSTALLER: join(root, 'unused'),
  APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local') };
const context = { home: env.COSYNCING_HOME, env };
const host = desktopClientHost(context)!;
const installed = expectedDesktopClientPath(context);
if (!host || !installed) throw Error('Unsupported desktop host.');
const archive = resolve('output/client-release', desktopClientAssetName(host, version));
const options = { env, timeout: 120000, stdio: 'inherit' } as const;

async function openApp(path: string) {
  const linux = host === 'linux-x64';
  const resources = host === 'macos-arm64' ? join(path, 'Contents/Resources') : path;
  const runtime = linux ? join(path, 'app') : resources;
  for (const file of [join(runtime, 'LICENSE.electron.txt'), join(runtime, 'LICENSES.chromium.html'),
    join(resources, 'THIRD-PARTY-LICENSES.txt'), join(resources, 'LICENSE.txt'), join(resources, 'README.md')]) {
    if (!statSync(file).size) throw Error('Empty notice: ' + file);
  }
  const launcher = desktopClientExecutable({ host, path });
  const executablePath = linux ? join(root, 'shortcut') : launcher;
  if (linux) symlinkSync(launcher, executablePath);
  const app = await _electron.launch({ executablePath, args: ['--lang=en-US', '--disable-gpu'],
    chromiumSandbox: true, env, timeout: 30000 });
  try {
    const page = await app.firstWindow({ timeout: 15000 });
    await page.getByLabel('Server address').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Set up', exact: true }).waitFor({ timeout: 20000 });
    if (!await app.evaluate(({ app }) => app.isPackaged)) throw Error('Expected a packaged app.');
    if (!desktopClientIsRunning(path)) throw Error('Updater missed the running app.');
    if (linux) {
      const pids = execFileSync('pgrep', ['-f', launcher], { encoding: 'utf8' }).trim().split('\n');
      if (!pids.includes(String(app.process().pid))) throw Error('Installer missed the running app.');
    }
  } finally { await app.close(); }
  if (desktopClientIsRunning(path)) throw Error('App still running after quit.');
}

// NSIS takes an unquoted directory through the end of the command line.
function silent(file: string, destination: string, expected = 0) {
  const result = spawnSync(file, ['/S', destination + folder], { ...options, windowsVerbatimArguments: true });
  if (result.status !== expected) throw result.error ?? Error('Installer exited with ' + result.status);
}
// Only a reader sees the page that asks about the server. A silent install skips it.
const page = String.raw`
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms
  Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Page {
  delegate bool Each(IntPtr child, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr unused);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, int message, IntPtr a, IntPtr b);
  // -1 without the question, otherwise whether it is on.
  public static int Choice(IntPtr window) {
    int state = -1;
    EnumChildWindows(window, delegate(IntPtr child, IntPtr unused) {
      StringBuilder text = new StringBuilder(200);
      GetWindowText(child, text, 200);
      if (text.ToString().StartsWith("Also set up the cosyncing server")) state = (int)SendMessage(child, 0xF0, IntPtr.Zero, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return state;
  }
}
'@
  $setup = Start-Process $env:SETUP -PassThru
  try {
    $choice = -1
    foreach ($i in 1..100) {
      Start-Sleep -Milliseconds 300
      $setup.Refresh()
      if ($setup.HasExited) { throw 'The installer ended by itself: ' + $setup.ExitCode }
      if ($setup.MainWindowHandle -ne 0) { $choice = [Page]::Choice($setup.MainWindowHandle) }
      if ($choice -ge 0) { break }
    }
    $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $picture = New-Object Drawing.Bitmap $screen.Width, $screen.Height
    [Drawing.Graphics]::FromImage($picture).CopyFromScreen(0, 0, 0, 0, $picture.Size)
    $picture.Save($env:PICTURE)
    if ($choice -ne 1) { throw 'The installer should offer the server on a new computer: ' + $choice }
  } finally { if (!$setup.HasExited) { Stop-Process -Id $setup.Id -Force } }`;
try {
  if (statSync(archive).size > 256 * 1024 * 1024) throw Error('Desktop archive exceeds 256 MiB.');
  const unpack = join(root, 'unpack');
  ensureOwnerOnlyDirectory(unpack);
  // The broker enforces the 768 MiB expanded limit during extraction.
  await extractDesktopArchive(archive, unpack, host);
  const roots = readdirSync(unpack);
  const expected = host === 'macos-arm64' ? 'Cosyncing.app' : `cosyncing-client-${version}-${host}`;
  if (roots.length !== 1 || roots[0] !== expected) throw Error('Unexpected archive layout: ' + roots);
  const candidate = join(unpack, expected);
  validateDesktopClientTree(candidate, host, true);
  ensureOwnerOnlyDirectory(dirname(installed));
  renameSync(candidate, installed);
  await openApp(installed);

  if (host === 'windows-x64') {
    const artifact = archive.replace(/\.zip$/, '-Setup.exe');
    // NSIS resolves $PROFILE through the Windows shell on the disposable runner.
    const state = join(homedir(), '.cosyncing');
    mkdirSync(state);
    const receipt = join(state, 'client-receipt');
    try {
      writeFileSync(receipt, '', { flag: 'wx' });
      try { silent(artifact, '/D=', 1); }
      finally { unlinkSync(receipt); }
      if (existsSync(folder)) throw Error('Setup ignored the installed client.');
    } finally { rmdirSync(state); }

    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', page],
      { ...options, env: { ...env, SETUP: artifact, PICTURE: resolve('output/desktop/installer-page.png') } });
    silent(artifact, '/D=');
    try {
      if (!existsSync(join(folder, 'app/resources/app/dist/Speech.exe'))) throw Error('Missing speech helper.');
      await openApp(join(folder, 'app'));
    } finally {
      // Run the copy synchronously so the uninstaller cannot return before removal.
      const uninstall = join(root, 'Remove.exe');
      copyFileSync(join(folder, 'Uninstall.exe'), uninstall);
      silent(uninstall, '_?=');
    }
    if (existsSync(folder)) throw Error('Files left after uninstall.');
  } else if (host === 'macos-arm64') {
    const mount = join(root, 'volume');
    execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, archive.replace(/\.zip$/, '.dmg')], options);
    const app = join(root, 'Cosyncing.app');
    try { execFileSync('ditto', [join(mount, 'Cosyncing.app'), app], options); }
    finally { execFileSync('hdiutil', ['detach', mount], options); }
    await openApp(app);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
