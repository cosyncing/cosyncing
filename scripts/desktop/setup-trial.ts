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
Add-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-555') -Member $user
icacls.exe $env:STAGE /grant ("*" + $user.SID + ':(OI)(CI)RX') | Out-Null
if ($LASTEXITCODE) { throw 'Could not share the installer.' }
icacls.exe $env:RESULTS /grant ("*" + $user.SID + ':(OI)(CI)M') | Out-Null
if ($LASTEXITCODE) { throw 'Could not share the results folder.' }

# The broker needs an interactive token. Start the driver at this user's
# logon, on the very desktop on which Task Scheduler will start the broker.
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$root = $scheduler.GetFolder('\')
$task = $scheduler.NewTask(0)
$task.Principal.UserId = $user.SID.Value
$task.Principal.LogonType = 3
$task.Principal.RunLevel = 0
$trigger = $task.Triggers.Create(9)
$trigger.UserId = $user.SID.Value
$trigger.Delay = 'PT10S'
$action = $task.Actions.Create(0)
$action.Path = "$PSHOME\powershell.exe"
$action.WorkingDirectory = $env:STAGE
$action.Arguments = '-NoProfile -STA -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $env:STAGE + '\trial.ps1" "' + $env:RESULTS + '"'
$name = 'Desktop setup trial'
$registered = $root.RegisterTaskDefinition($name, $task, 2, $user.SID.Value, $null, 3, $null)
$before = $registered.LastRunTime

# Host the Windows Remote Desktop control so no password goes on a command
# line or into Credential Manager. Keep the runner's clipboard out of the session.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System,System.Windows.Forms,System.Drawing -TypeDefinition @'
public class TrialDesktop : System.Windows.Forms.AxHost {
  public TrialDesktop() : base("8B918B82-7985-4C24-89DF-C33AD2BBFBCD") {}
}
'@
$form = [Windows.Forms.Form]::new()
$desktop = [TrialDesktop]::new()
$desktop.Dock = 'Fill'
$form.Controls.Add($desktop)
$form.Show()
$client = $desktop.GetOcx()
$client.Server = '127.0.0.2'
$client.Domain = $env:COMPUTERNAME
$client.UserName = $user.Name
$client.DesktopWidth = 1440
$client.DesktopHeight = 1000
$settings = $client.AdvancedSettings9
$settings.RedirectClipboard = $false
$settings.EnableCredSspSupport = $true
$settings.AuthenticationLevel = 0
$settings.ClearTextPassword = [Net.NetworkCredential]::new('', $password).Password

$terminal = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$deny = Get-ItemPropertyValue $terminal fDenyTSConnections
# An IPv6 address of one network card ends in %number, which a rule refuses.
$addresses = @((Get-NetIPAddress).IPAddress -notmatch '^(127\.|::1$)' -replace '%.*$', '' | Select-Object -Unique)
$block = New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Block -Service TermService -LocalAddress $addresses
try {
  Set-ItemProperty $terminal fDenyTSConnections 0
  Start-Service TermService
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while (3389 -notin [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) {
    if ($clock.Elapsed.TotalSeconds -gt 30) { throw 'Remote Desktop did not start.' }
    Start-Sleep -Milliseconds 250
  }
  $client.Connect()
  do {
    [Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 100
    $driver = $root.GetTask($name)
    if ($driver.LastRunTime -ne $before) {
      if ($driver.State -eq 3) { exit $driver.LastTaskResult }
    } elseif ($clock.Elapsed.TotalSeconds -gt 120) {
      throw "No interactive logon task. RDP state $($client.Connected), reason $($client.ExtendedDisconnectReason)."
    }
  } while ($clock.Elapsed.TotalMinutes -lt 21)
  throw 'Setup trial timed out.'
} finally {
  $form.Dispose()
  Set-ItemProperty $terminal fDenyTSConnections $deny
  $block | Remove-NetFirewallRule
  $root.DeleteTask($name, 0)
}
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
function Find-Control($window, $name, $pattern) {
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $name)
  if ($pattern) {
    $available = [Windows.Automation.PropertyCondition]::new($pattern, $true)
    $condition = [Windows.Automation.AndCondition]::new($condition, $available)
  }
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
function Read-BrokerTask {
  try {
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $task = $scheduler.GetFolder("\Cosyncing\$($identity.User.Value)").GetTask('Broker')
    return @{ state = @('unknown','disabled','queued','ready','running')[[int]$task.State]; lastResult = $task.LastTaskResult }
  } catch {
    $code = $_.Exception.GetBaseException().HResult
    if ($code -in -2147024894,-2147024893) { return @{ state = 'missing' } }
    return @{ state = 'unavailable'; code = $code }
  }
}
function Safe-Log([string] $text) {
  $lines = foreach ($raw in ($text -split '\r?\n')) {
    $line = ($raw -replace '\x1b\[[0-?]*[ -/]*[@-~]', '') -replace '[\p{C}\p{Zl}\p{Zp}]', ''
    if ($line -match 'token|credential|secret|pass(word|wd|phrase)|bearer|auth(ori[sz]ation)?\b|cookie|(?:api|private|access).?key|pairing|cosyncing:|://|@|\b(sk-|gh[pousr]_|github_pat_|AKIA)|[a-z0-9_+/=-]{32,}') {
      '[redacted]'
    } else {
      $line.Replace($env:USERPROFILE, '<profile>').Replace($env:COMPUTERNAME, '<machine>').Replace($env:USERNAME, '<user>')
    }
  }
  $lines -join [Environment]::NewLine
}
function Save-Details {
  if (!$app -or $app.HasExited) { return }
  $app.Refresh()
  $window = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
  $copy = Find-Control $window 'Copy details' $invoke
  if (!$copy) { return }
  [Windows.Forms.Clipboard]::Clear()
  Press $copy
  foreach ($attempt in 1..50) {
    Start-Sleep -Milliseconds 100
    if (Find-Control $window 'Details copied') {
      $text = [Windows.Forms.Clipboard]::GetText()
      if ($text) {
        [IO.File]::WriteAllText((Join-Path $results '${date}-details.log'), (Safe-Log $text))
        return
      }
    }
  }
  throw 'Copy details did not reach the clipboard.'
}
function Save-ServerLogs {
  if (!$server) { return }
  foreach ($name in 'broker.log', 'broker.log.1', 'broker.log.2', 'broker.log.3') {
    $path = "$server\logs\$name"
    if (!(Test-Path -LiteralPath $path)) { continue }
    try {
      $target = $name -replace '\.log(\.\d)?$', '$1.log'
      $text = Get-Content -LiteralPath $path -Raw -Encoding UTF8
      [IO.File]::WriteAllText((Join-Path $results "${date}-$target"), (Safe-Log $text))
    } catch { Write-Warning "Could not read $name." }
  }
  $failure = Read-State "$server\logs\last-setup-failure.json"
  if ($failure) {
    $report = $failure | Select-Object stage, actionId, code, rollback, detail | Format-List | Out-String -Width 4096
    [IO.File]::WriteAllText((Join-Path $results '${date}-last-setup-failure.log'), (Safe-Log $report))
  }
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
    # Rollback can delete the task before the app shows the error.
    task = Read-BrokerTask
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
    $state.authorized = (Find-Control $window 'New session' $invoke).Current.IsEnabled -eq $true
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
  # Removal ends on a page of its own, whose Close button is the same control.
  $until = $clock.Elapsed.TotalSeconds + 120
  while (!$process.WaitForExit(1000) -and $clock.Elapsed.TotalSeconds -lt $until) {
    if (!$expected -and [Native.Buttons]::IsWindowEnabled($next)) {
      Record-Step $step @{ closing = $true; picture = Save-Picture $window }
      $null = [Native.Buttons]::PostMessage($next, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
    }
  }
  if (!$process.HasExited -or $process.ExitCode -ne 0) { throw 'Installer failed.' }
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
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes, WindowsBase
  $invoke = [Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty
  if (![Windows.Forms.SystemInformation]::TerminalServerSession) { throw 'Expected a Remote Desktop session.' }
  # Hide the hosted image's developer tools from the installer.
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
  Add-Type -Namespace Native -Name Buttons -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr a, IntPtr b);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int message, IntPtr a, IntPtr b);'
  Record-Step 'install' @{ standardUser = $true; remoteDesktop = $true; cleanProfile = $true; portFree = $true }
  $installer = Start-Process "$PSScriptRoot\Setup.exe" -PassThru
  Confirm-Page $installer 'Also set up the cosyncing server on this computer' $true

  foreach ($first in $true, $false) {
    if ($first) { Record-Step 'automatic-launch' }
    else {
      Record-Step 'start-menu'
      Start-Process -FilePath $shortcut
    }
    # Opening a shortcut can return before the shell starts its target.
    $until = $clock.Elapsed.TotalSeconds + 15
    do {
      $main = @(Get-CimInstance Win32_Process -Filter "Name='cosyncing Desktop Preview.exe'" |
        Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=' })
      if ($main.Count) { break }
      Start-Sleep -Milliseconds 250
    } while ($clock.Elapsed.TotalSeconds -lt $until)
    $flag = $main.Count -eq 1 -and $main[0].CommandLine -match '\s--set-up-server(\s|$)'
    $fromInstaller = $main.Count -eq 1 -and $main[0].ParentProcessId -eq $installer.Id
    Record-Step $step @{ processes = $main.Count; setupFlag = $flag; fromInstaller = $fromInstaller }
    if ($main.Count -ne 1 -or $flag -ne $first -or ($first -and !$fromInstaller)) { throw 'Unexpected launch.' }
    $app = Get-Process -Id $main[0].ProcessId
    $nextPicture = 0
    $seconds = if ($first) { 900 } else { 60 }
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
      Press (Find-Control $window 'Settings' $invoke)
      $toggle = 'Keep running when closed'
      # The label and the switch have the same accessible name.
      $pattern = [Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty
      $window = Wait-Window $app 15 { param($w) $w -and (Find-Control $w $toggle $pattern) }
      (Find-Control $window $toggle $pattern).GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
      $window = Wait-Window $app 15 { param($w) (Read-State "$profileDir\desktop.json").staying -eq $false }
      Press (Find-Control $window 'Overview' $invoke)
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
  Record-Step 'failed' @{ during = $step; line = $_.InvocationInfo.ScriptLineNumber; error = Safe-Log $_.Exception.Message; code = $_.Exception.HResult; task = Read-BrokerTask }
  try { Save-Details } catch { Write-Warning 'Could not copy setup details.' }
  try { Save-ServerLogs } catch { Write-Warning 'Could not read all the server logs.' }
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
  [Drawing.Graphics]::FromImage($bitmap).CopyFromScreen(0, 0, 0, 0, $bitmap.Size)
  $bitmap.Save((Join-Path $results '${date}-999-failed.png'), [Drawing.Imaging.ImageFormat]::Png)
  exit 1
}
`;

writeFileSync(join(stage, 'trial.ps1'), trial);
const run = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', launch], {
  env: { ...process.env, STAGE: stage, RESULTS: results }, stdio: 'inherit',
});
const last = JSON.parse(readFileSync(summary, 'utf8')).at(-1);
if (run.status !== 0 || last?.step !== 'passed') throw Error('Desktop setup trial failed. See the summary and pictures.');
