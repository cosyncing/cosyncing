# cosyncing standalone client update helper, format 1 (Windows).
#
# The app runs this with powershell.exe -EncodedCommand after setting
# $PayloadPath, so no execution policy applies and no script file is executed.
# The payload (helper.json in the job directory) is data only: job, appPid,
# root, candidate, retired, executable, safe, version, exitWait, startWait.
# It proves the app exited, swaps the two trees with renames in one directory
# (retrying the brief sharing violations Windows has after an exit), reopens the
# app and accepts the update only when the new build reports its own start.
$ErrorActionPreference = 'Stop'
$p = [IO.File]::ReadAllText($PayloadPath) | ConvertFrom-Json
$state = [IO.Path]::Combine($p.job, 'helper.state')
$ack = [IO.Path]::Combine($p.job, 'startup.ack')
$parent = [IO.Path]::GetDirectoryName($p.root)
$failedTree = [IO.Path]::Combine($parent, '.cosyncing-client.failed-' + [IO.Path]::GetFileName($p.job))
$exe = [IO.Path]::Combine($p.root, $p.executable)

function Say([string] $phase, [string] $detail) {
  $tmp = "$state.tmp"
  [IO.File]::WriteAllText($tmp, "phase=$phase`ndetail=$detail`nhelperPid=$PID`n")
  if ([IO.File]::Exists($state)) { [IO.File]::Replace($tmp, $state, $null) } else { [IO.File]::Move($tmp, $state) }
}

trap {
  try { Say 'needs_attention' 'helper-error' } catch { }
  exit 1
}

# Start identity, so a reused pid is never mistaken for the app that asked.
function StartOf([int] $id) {
  try { return (Get-Process -Id $id -ErrorAction Stop).StartTime.ToUniversalTime().Ticks } catch { return $null }
}

function InRoot {
  $prefix = $p.root.TrimEnd('\') + '\'
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $path = $null
    try { $path = $_.Path } catch { }
    $path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  })
}

function MoveTree([string] $from, [string] $to) {
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ($true) {
    try { [IO.Directory]::Move($from, $to); return $true }
    catch [IO.IOException], [UnauthorizedAccessException] {
      if ([DateTime]::UtcNow -ge $deadline) { return $false }
      Start-Sleep -Milliseconds 250
    }
  }
}

function Launch {
  $env:COSYNCING_STANDALONE_UPDATE_JOB = $p.job
  try { $null = Start-Process -FilePath $exe -WorkingDirectory $p.root } catch { }
}

# Ask the candidate to close once and wait a bounded time.
function StopRoot {
  foreach ($proc in InRoot) { try { $null = $proc.CloseMainWindow() } catch { } }
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while ((InRoot).Count -gt 0) {
    if ([DateTime]::UtcNow -ge $deadline) { return $false }
    Start-Sleep -Milliseconds 200
  }
  return $true
}

$appStart = StartOf $p.appPid
if ($null -eq $appStart) { Say 'failed' 'app-not-running'; exit 1 }
Say 'waiting-for-exit' 'runner-ready'

$deadline = [DateTime]::UtcNow.AddSeconds($p.exitWait)
while ((StartOf $p.appPid) -eq $appStart) {
  if ([DateTime]::UtcNow -ge $deadline) { Say 'failed' 'app-did-not-exit'; exit 1 }
  Start-Sleep -Milliseconds 200
}

# Another window of the same copy keeps its files open; it is not ours to end.
if ((InRoot).Count -gt 0) { Say 'failed' 'client-still-running'; exit 1 }

Say 'replacing' 'swap-started'
if (-not (MoveTree $p.root $p.retired)) { Say 'failed' 'swap-refused'; Launch; exit 1 }
if (-not (MoveTree $p.candidate $p.root)) {
  if (MoveTree $p.retired $p.root) { Say 'rolled_back' 'swap-incomplete'; Launch }
  else { Say 'needs_attention' 'swap-restore-failed' }
  exit 1
}

if ([IO.File]::Exists($ack)) { [IO.File]::Delete($ack) }
Say 'verifying' 'opening-app'
Launch
$deadline = [DateTime]::UtcNow.AddSeconds($p.startWait)
while ($true) {
  if ([IO.File]::Exists($ack)) {
    try {
      $fields = ([IO.File]::ReadAllText($ack)).Trim() -split '\s+'
      if ($fields.Count -eq 2 -and $fields[1] -eq $p.version) {
        $proc = Get-Process -Id ([int] $fields[0]) -ErrorAction Stop
        if ($proc.Path -and [string]::Equals($proc.Path, $exe, [StringComparison]::OrdinalIgnoreCase)) {
          try { [IO.Directory]::Delete($p.retired, $true) } catch { }
          Say 'succeeded' 'app-updated-and-running'
          exit 0
        }
      }
    } catch { }
  }
  if ([DateTime]::UtcNow -ge $deadline) { break }
  Start-Sleep -Milliseconds 200
}

# No startup proof. The old build may come back only when the signed release
# says it can run against whatever the new one may have written, and only after
# the candidate has stopped.
if (-not $p.safe) { Say 'needs_attention' 'startup-unconfirmed'; exit 1 }
if (-not (StopRoot)) { Say 'needs_attention' 'candidate-still-running'; exit 1 }
if (MoveTree $p.root $failedTree) {
  if (MoveTree $p.retired $p.root) {
    try { [IO.Directory]::Delete($failedTree, $true) } catch { }
    Say 'rolled_back' 'startup-unconfirmed'
    Launch
    exit 1
  }
  # Never leave the install path empty: put the candidate back where it was.
  $null = MoveTree $failedTree $p.root
}
Say 'needs_attention' 'rollback-incomplete'
exit 1
