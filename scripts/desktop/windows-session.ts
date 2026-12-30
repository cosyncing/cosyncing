/** The upgrade trial in a signed-in session of an ordinary Windows user. Hosted machines only. */
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw Error('Hosted Windows only.');
const results = resolve('output/upgrade-trial');
mkdirSync(results, { recursive: true });
const stage = mkdtempSync(join(process.env.ProgramData!, 'Desktop Upgrade '));
copyFileSync(process.execPath, join(stage, 'bun.exe'));
copyFileSync(resolve('scripts/desktop/upgrade-trial.ts'), join(stage, 'upgrade-trial.ts'));
if (!process.env.TRIAL_TO) cpSync(resolve('output/built'), join(stage, 'built'), { recursive: true });

// Hosted jobs are elevated. The released installer rightly refuses that account.
// Keep the new user's password in memory and give it write access only to the results.
const launch = String.raw`
$ErrorActionPreference = 'Stop'
$password = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name 'Upgrade Trial' -Password $password
$users = Get-LocalGroup -SID 'S-1-5-32-545'
if ($user.SID -notin (Get-LocalGroupMember -Group $users).SID) { Add-LocalGroupMember -Group $users -Member $user }
Add-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-555') -Member $user
icacls.exe $env:STAGE /grant ("*" + $user.SID + ':(OI)(CI)RX') | Out-Null
if ($LASTEXITCODE) { throw 'Could not share the trial.' }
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
$action.Arguments = '-NoProfile -STA -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $env:STAGE + '\session.ps1" "' + $env:RESULTS + '"'
$name = 'Desktop upgrade trial'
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
  throw 'Upgrade trial timed out.'
} finally {
  $form.Dispose()
  Set-ItemProperty $terminal fDenyTSConnections $deny
  $block | Remove-NetFirewallRule
  $root.DeleteTask($name, 0)
}
`;

writeFileSync(join(stage, 'session.ps1'), `param([string] $results)
$env:TRIAL_SESSION = '1'; $env:TRIAL_FROM = '${process.env.TRIAL_FROM}'; $env:TRIAL_TO = '${process.env.TRIAL_TO}'; $env:TRIAL_RESULTS = $results
$env:TRIAL_END = '${process.env.TRIAL_END ?? ''}'
$env:TRIAL_MODE = '${process.env.TRIAL_MODE}'
$env:TRIAL_PLACED = '${process.env.TRIAL_PLACED ?? ''}'
$env:TRIAL_BUILT = "$PSScriptRoot\\built"
Set-Location $env:USERPROFILE
& "$PSScriptRoot\\bun.exe" "$PSScriptRoot\\upgrade-trial.ts" *> "$results\\session.log"
exit $LASTEXITCODE
`);
const run = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', launch], {
  env: { ...process.env, STAGE: stage, RESULTS: results }, stdio: 'inherit',
});
if (run.status !== 0) throw Error('The upgrade trial failed. See its summary and pictures.');
