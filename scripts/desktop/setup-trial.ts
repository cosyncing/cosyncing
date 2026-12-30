import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { version } from '../../package.json';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.TRIAL_RUNNER !== 'github-hosted' ||
    process.platform !== 'win32' || process.env.GITHUB_REF !== 'refs/heads/agent/desktop-setup-trial') {
  throw Error('Run only in the hosted Windows setup trial.');
}

const date = process.env.TRIAL_DATE;
if (!date || !/^\d{8}$/.test(date)) throw Error('Missing workflow date.');
const results = resolve('output', date + '-desktop-setup-trial');
mkdirSync(results, { recursive: true });
const summary = join(results, date + '-summary.json');
const start = { time: new Date().toISOString(), step: 'prepare' };
writeFileSync(summary, JSON.stringify([start]));
const stage = mkdtempSync(join(process.env.ProgramData!, 'Desktop Setup '));
copyFileSync(resolve('output/desktop/cosyncing-' + version + '-windows-x64-unsigned-Setup.exe'), join(stage, 'Setup.exe'));

// Hosted jobs are elevated. The released bootstrapper rightly refuses that account.
// Keep the new user's password in memory and give it write access only to the results.
const launch = String.raw`
$ErrorActionPreference = 'Stop'
$password = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name 'Setup Trial' -Password $password
$users = Get-LocalGroup -SID 'S-1-5-32-545'
if ($user.SID -notin (Get-LocalGroupMember -Group $users).SID) { Add-LocalGroupMember -Group $users -Member $user }
$credential = [PSCredential]::new("$env:COMPUTERNAME\$($user.Name)", $password)
icacls.exe $env:STAGE /grant ("*" + $user.SID + ':(OI)(CI)RX') | Out-Null
if ($LASTEXITCODE) { throw 'Could not share the installer.' }
icacls.exe $env:RESULTS /grant ("*" + $user.SID + ':(OI)(CI)M') | Out-Null
if ($LASTEXITCODE) { throw 'Could not share the results folder.' }
$argsForUser = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $env:STAGE + '\trial.ps1" "' + $env:RESULTS + '"'
$trial = Start-Process "$PSHOME\powershell.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $env:STAGE -ArgumentList $argsForUser -PassThru
if (!$trial.WaitForExit(1320000)) { throw 'Setup trial timed out.' }
exit $trial.ExitCode
`;

// Drive the installed windows from the same interactive desktop. No debugging
// switches, fixture downloads, or changes to the packaged app.
const trial = String.raw`
param([string] $results)
$ErrorActionPreference = 'Stop'
$events = [Collections.Generic.List[object]]::new()
$events.Add(@{ time = '${start.time}'; step = 'prepare' })
$step = 'prepare'
$clock = [Diagnostics.Stopwatch]::StartNew()
function Record-Step($name, $observed = @{}) {
  $script:step = $name
  $events.Add([ordered]@{ time = [DateTime]::UtcNow.ToString('o'); step = $name; observed = $observed })
  $json = ConvertTo-Json -InputObject $events.ToArray() -Depth 4
  [IO.File]::WriteAllText((Join-Path $results '${date}-summary.json'), $json)
}
function Save-Picture($window) {
  $bounds = $window.Current.BoundingRectangle
  $bitmap = [Drawing.Bitmap]::new([int]$bounds.Width, [int]$bounds.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen([int]$bounds.X, [int]$bounds.Y, 0, 0, $bitmap.Size)
    $name = '${date}-{0:D3}-{1}.png' -f $events.Count, $step
    $bitmap.Save((Join-Path $results $name), [Drawing.Imaging.ImageFormat]::Png)
    return $name
  } finally { $graphics.Dispose(); $bitmap.Dispose() }
}
function Find-Control($window, $name) {
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $name)
  $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
}
function Press($control) {
  $control.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Read-State($path) {
  if (Test-Path -LiteralPath $path) { return (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path))) }
}
function Listening {
  7734 -in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port
}
function Observe($window) {
  $install = Read-State "$server\install-state.json"
  $setup = Read-State "$server\setup-state.json"
  $saved = @(Read-State "$profileDir\servers.json")
  $paired = $saved.Count -eq 1 -and $saved[0].origin -eq 'http://127.0.0.1:7734' -and !$saved[0].needsSignIn -and !!$saved[0].sealed
  $state = [ordered]@{
    preview = $app.Id
    powershell = @(Get-Process powershell -ErrorAction SilentlyContinue | Where-Object Id -ne $PID).Count
    bun = @(Get-Process bun -ErrorAction SilentlyContinue).Count
    installed = $install.product -eq 'cosyncing' -and $install.setup.status -eq 'committed'
    scheduled = $setup.serviceChoice -eq 'task-scheduler'
    listening = Listening
    servers = $saved.Count
    localSignInSaved = $paired
    overview = $false
    authorized = $false
  }
  if ($window) {
    $state.picture = Save-Picture $window
    $state.overview = (Find-Control $window 'Your day, in sync.').Current.IsOffscreen -eq $false
    # This button is enabled only after an authenticated roster request.
    $state.authorized = (Find-Control $window 'New session').Current.IsEnabled -eq $true
    $state.setupFailed = $null -ne (Find-Control $window 'Copy details')
  }
  Record-Step $step $state
  if ($state.setupFailed) { throw 'The preview reported a setup failure.' }
  return $state
}
function Wait-Window($process, $seconds, $ready) {
  $until = $clock.Elapsed.TotalSeconds + $seconds
  do {
    $process.Refresh()
    if ($process.HasExited) { throw 'Window process exited.' }
    $window = $null
    if ($process.MainWindowHandle -ne 0) {
      $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    }
    if (& $ready $window) { return $window }
    $null = $process.WaitForExit(250)
  } while ($clock.Elapsed.TotalSeconds -lt $until)
  if ($window) { Record-Step 'timeout' @{ waitingFor = $step; picture = Save-Picture $window } }
  throw 'Window did not reach the expected state.'
}
function Confirm-Page($process, $choice, $expected) {
  $window = Wait-Window $process 60 { param($w) $w -and (Find-Control $w $choice) }
  # The managed automation client has no patterns for these plain controls.
  $box = [IntPtr](Find-Control $window $choice).Current.NativeWindowHandle
  $checked = [Native.Buttons]::SendMessage($box, 0xF0, [IntPtr]::Zero, [IntPtr]::Zero) -eq 1
  Record-Step $step @{ checked = $checked; picture = Save-Picture $window }
  if ($checked -ne $expected) { throw 'Unexpected installer default.' }
  # NSIS assigns IDOK to the forward button on both pages.
  $button = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, '1')
  $next = [IntPtr]$window.FindFirst([Windows.Automation.TreeScope]::Children, $button).Current.NativeWindowHandle
  $null = [Native.Buttons]::PostMessage($next, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
  if (!$process.WaitForExit(120000) -or $process.ExitCode -ne 0) { throw 'Installer failed.' }
}
function Check-Health {
  $receipt = [IO.File]::ReadAllLines("$server\bootstrap-receipt")
  $release = @($receipt -match '^version=\d+\.\d+\.\d+$')
  if ($release.Count -ne 1 -or 'distribution=bootstrap-js' -notin $receipt -or
      !(Test-Path "$server\bin\cosyncing") -or !(Test-Path "$server\runtime\bun-*\bun.exe")) { throw 'Missing release.' }
  $health = Invoke-RestMethod -UseBasicParsing -Uri 'http://127.0.0.1:7734/api/health' -MaximumRedirection 0 -TimeoutSec 15
  if (!$health.ok -or $health.product -ne 'cosyncing' -or "version=$($health.version)" -ne $release[0]) { throw 'Unexpected listener.' }
  Record-Step 'healthy' @{ port = 7734; version = $release[0].Substring(8) }
}
try {
  Record-Step 'profile'
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ($identity.Name -ne "$([Environment]::MachineName)\Setup Trial" -or
      [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Expected an ordinary user.'
  }
  # A fresh environment block lacks SystemRoot, and PowerShell cannot start
  # without it. Start from the job's and keep only what Windows itself sets.
  Get-ChildItem env: | Where-Object Name -notmatch '^(SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|OS|PUBLIC|COMPUTERNAME|ProgramData|ALLUSERSPROFILE|(Common)?Program(Files|W6432).*|(NUMBER_OF_)?PROCESSOR.*|PSModulePath|DriverData)$' |
    ForEach-Object { Remove-Item -LiteralPath "env:$($_.Name)" }
  $env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
  $env:APPDATA = [Environment]::GetFolderPath('ApplicationData', 'Create')
  $env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData', 'Create')
  $env:TEMP = $env:TMP = Join-Path $env:LOCALAPPDATA 'Temp'
  $null = [IO.Directory]::CreateDirectory($env:TEMP)
  $env:USERNAME = 'Setup Trial'
  $env:HOME = $env:USERPROFILE
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\Wbem;$PSHOME"
  $env:BUN_INSTALL = $null
  $server = Join-Path $env:USERPROFILE '.cosyncing'
  $profileDir = Join-Path $env:APPDATA 'cosyncing-desktop-preview'
  $folder = Join-Path $env:LOCALAPPDATA 'Programs\cosyncing-desktop-preview'
  $exe = "$folder\app\cosyncing Desktop Preview.exe"
  $shortcut = Join-Path ([Environment]::GetFolderPath('Programs', 'Create')) 'cosyncing Desktop Preview.lnk'
  if ($env:COSYNCING_HOME -or (Test-Path $server) -or (Test-Path $folder) -or (Test-Path $profileDir) -or
      (Test-Path $shortcut) -or (Listening) -or (Get-Command bun,node,git -ErrorAction SilentlyContinue)) { throw 'Expected a clean machine.' }
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes, WindowsBase
  Add-Type -Namespace Native -Name Buttons -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr a, IntPtr b);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int message, IntPtr a, IntPtr b);'
  Record-Step 'install' @{ standardUser = $true; cleanProfile = $true; portFree = $true }
  $installer = Start-Process "$PSScriptRoot\Setup.exe" -PassThru
  Confirm-Page $installer 'Also set up the cosyncing server on this computer' $true

  foreach ($first in $true, $false) {
    if ($first) { Record-Step 'automatic-launch' }
    else {
      Record-Step 'start-menu'
      Start-Process -FilePath $shortcut
    }
    $main = @(Get-CimInstance Win32_Process -Filter "Name='cosyncing Desktop Preview.exe'" |
      Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=' })
    $flag = $main.Count -eq 1 -and $main[0].CommandLine -match '\s--set-up-server(\s|$)'
    $fromInstaller = $main.Count -eq 1 -and $main[0].ParentProcessId -eq $installer.Id
    Record-Step $step @{ processes = $main.Count; setupFlag = $flag; fromInstaller = $fromInstaller }
    if ($main.Count -ne 1 -or $flag -ne $first -or ($first -and !$fromInstaller)) { throw 'Unexpected launch.' }
    $app = Get-Process -Id $main[0].ProcessId
    $nextPicture = 0
    $seconds = if ($first) { 1140 } else { 60 }
    $window = Wait-Window $app $seconds {
      param($w)
      if ($clock.ElapsedMilliseconds -lt $nextPicture) { return $false }
      $script:nextPicture = $clock.ElapsedMilliseconds + 3000
      $seen = Observe $w
      $seen.installed -and $seen.scheduled -and $seen.listening -and $seen.localSignInSaved -and $seen.overview -and $seen.authorized
    }
    Check-Health
    # Close normally, including the notification-area process.
    Record-Step 'close' @{ pid = $app.Id }
    if ($first) {
      Press (Find-Control $window 'Settings')
      $toggle = 'Keep running when closed'
      $window = Wait-Window $app 15 { param($w) $w -and (Find-Control $w $toggle) }
      (Find-Control $window $toggle).GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
      $window = Wait-Window $app 15 { param($w) (Read-State "$profileDir\desktop.json").staying -eq $false }
      Press (Find-Control $window 'Overview')
    }
    if (!$app.CloseMainWindow() -or !$app.WaitForExit(20000)) { throw 'Preview did not quit.' }
  }
  Record-Step 'uninstall'
  # As in the package check, wait for the real remover, not its self-copying stub.
  Copy-Item "$folder\Uninstall.exe" "$env:TEMP\Remove.exe"
  $remove = Start-Process "$env:TEMP\Remove.exe" -ArgumentList "_?=$folder" -PassThru
  Confirm-Page $remove "Also delete the preview$([char]0x2019)s saved connections, settings and drafts" $false
  if ((Test-Path $folder) -or (Test-Path $shortcut)) { throw 'Removal failed.' }
  Record-Step 'removed'
  Check-Health
  Record-Step 'passed'
} catch {
  Record-Step 'failed' @{ during = $step; line = $_.InvocationInfo.ScriptLineNumber; error = $_.Exception.Message; code = $_.Exception.HResult }
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
  [Drawing.Graphics]::FromImage($bitmap).CopyFromScreen(0, 0, 0, 0, $bitmap.Size)
  $bitmap.Save((Join-Path $results '${date}-999-failed.png'), [Drawing.Imaging.ImageFormat]::Png)
  exit 1
}
`;

writeFileSync(join(stage, 'trial.ps1'), trial);
const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launch], {
  env: { ...process.env, STAGE: stage, RESULTS: results }, stdio: 'inherit',
});
const last = JSON.parse(readFileSync(summary, 'utf8')).at(-1);
if (run.status !== 0 || last?.step !== 'passed') throw Error('Desktop setup trial failed. See the summary and pictures.');
