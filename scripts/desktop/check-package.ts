import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright-core';
import { version } from '../../package.json';

const root = mkdtempSync(join(tmpdir(), 'desktop-check-'));
const folder = join(root, 'preview');
const name = 'cosyncing Desktop Preview';
const windows = process.platform === 'win32';
const artifact = resolve('output/desktop/cosyncing-' + version +
  (windows ? '-windows-x64-unsigned-Setup.exe' : '-macos-arm64-unsigned.dmg'));
// An unpackaged app rejects this mismatched fixture and server home. A package ignores it.
const env = { ...process.env, HOME: root, COSYNCING_HOME: join(root, 'server'),
  COSYNCING_TEST_INSTALLER: join(root, 'unused'), APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local') };
const options = { env, timeout: 120000, stdio: 'inherit' } as const;
// NSIS takes an unquoted directory through the end of the command line.
function silent(file: string, destination: string) {
  const result = spawnSync(file, ['/S', destination + folder], { ...options, windowsVerbatimArguments: true });
  if (result.status !== 0) throw result.error ?? Error('Installer exited with ' + result.status);
}
// Only a reader sees the page that asks about the server. A silent install skips it.
const page = String.raw`
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
  $element = [Windows.Automation.AutomationElement]
  $setup = Start-Process $env:SETUP -PassThru
  function Picture($area) {
    $picture = New-Object Drawing.Bitmap ([int]$area.Width), ([int]$area.Height)
    [Drawing.Graphics]::FromImage($picture).CopyFromScreen([int]$area.X, [int]$area.Y, 0, 0, $picture.Size)
    $picture.Save($env:PICTURE)
  }
  try {
    $choice = New-Object Windows.Automation.PropertyCondition ($element::ControlTypeProperty), ([Windows.Automation.ControlType]::CheckBox)
    foreach ($i in 1..100) {
      Start-Sleep -Milliseconds 300
      $setup.Refresh()
      if ($setup.HasExited) { throw 'The installer ended by itself: ' + $setup.ExitCode }
      if ($setup.MainWindowHandle -eq 0) { continue }
      $window = $element::FromHandle($setup.MainWindowHandle)
      $box = $window.FindFirst('Descendants', $choice)
      if ($box) { break }
    }
    if (!$box) {
      Picture ([Windows.Forms.Screen]::PrimaryScreen.Bounds)
      $names = if ($window) { $window.FindAll('Subtree', [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.ClassName + ' ' + $_.Current.Name } }
      throw 'The installer did not ask about the server. It shows: ' + ($names -join '; ')
    }
    Start-Sleep -Milliseconds 500
    Picture $window.Current.BoundingRectangle
    if ($box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne 'On') {
      throw 'A new computer should offer the server.'
    }
  } finally { if (!$setup.HasExited) { Stop-Process -Id $setup.Id -Force } }`;
try {
  if (windows) {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', page],
      { ...options, env: { ...env, SETUP: artifact, PICTURE: resolve('output/desktop/installer-page.png') } });
    silent(artifact, '/D=');
    if (!existsSync(join(folder, 'app/resources/app/dist/Speech.exe'))) throw Error('Missing speech helper.');
  } else {
    const mount = join(root, 'volume');
    execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, artifact], options);
    try { execFileSync('ditto', [join(mount, name + '.app'), folder + '.app'], options); }
    finally { execFileSync('hdiutil', ['detach', mount], options); }
  }
  const executablePath = windows ? join(folder, 'app', name + '.exe') : join(folder + '.app', 'Contents/MacOS', name);
  const app = await _electron.launch({ executablePath, args: ['--lang=en-US', '--disable-gpu'], env, timeout: 30000 });
  try {
    const page = await app.firstWindow({ timeout: 15000 });
    await page.getByLabel('Server address').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Set up', exact: true }).waitFor({ timeout: 20000 });
    if (!await app.evaluate(({ app }) => app.isPackaged)) throw Error('Expected a packaged app.');
  } finally { await app.close(); }
  if (windows) {
    // Run the copy synchronously so the uninstaller cannot return before removal.
    const uninstall = join(root, 'Remove.exe');
    copyFileSync(join(folder, 'Uninstall.exe'), uninstall);
    silent(uninstall, '_?=');
    if (existsSync(folder)) throw Error('Preview files left after uninstall.');
  }
} finally { rmSync(root, { recursive: true, force: true }); }
