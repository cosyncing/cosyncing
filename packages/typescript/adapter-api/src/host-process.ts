import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { windowsFfi, type WindowsFfi, type WindowsProcessTableEntry } from './windows-ffi.ts';

const WINDOWS_SNAPSHOT_TTL_MS = 250;
/** Budget for a probe that READS something (an ACL, a process table). Exported so a claim can hold
 *  the machine probe's own budget above it rather than restating a number. */
export const PROBE_TIMEOUT_MS = 5_000;

const WINDOWS_MAX_BUFFER = 4 * 1024 * 1024;

export interface HostProcessIdentity {
  pid: number;
  start: string;
  boot: string;
  comm: string;
  /** Live executable evidence when the OS exposes it; required by the Windows provider. */
  executable?: string;
}

export type HostProcessRead =
  | { state: 'running'; identity: HostProcessIdentity }
  | { state: 'absent' }
  | { state: 'unknown' };

export type HostListenerRead =
  | { state: 'identified'; pid: number }
  | { state: 'absent' }
  | { state: 'unknown' };

export interface WindowsProcessEntry {
  pid: number;
  /** 0 when the OS did not report one. Only meaningful together with `start`: a parent pid can be
   *  reused, so a "parent" that started after its child is not that child's parent. */
  parentPid: number;
  start: string;
  name: string;
  executable: string | null;
}

export interface WindowsListenerEntry {
  port: number;
  pid: number;
  address: string;
}

export interface WindowsProcessSnapshot {
  processesOk: boolean;
  listenersOk: boolean;
  processes: WindowsProcessEntry[];
  listeners: WindowsListenerEntry[];
}

const WINDOWS_SNAPSHOT_SOURCE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Do not spend a bounded probe discovering modules on a fresh profile.
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
$processesOk = $true
try {
  Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1" -ErrorAction Stop
  $processes = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.ProcessId -gt 0 } | ForEach-Object {
    $created = $null
    if ($null -ne $_.CreationDate) {
      $created = $_.CreationDate.ToUniversalTime().ToString('o', [System.Globalization.CultureInfo]::InvariantCulture)
    }
    [ordered]@{
      pid = [int]$_.ProcessId
      parentPid = [int]$_.ParentProcessId
      start = $created
      name = [string]$_.Name
      executable = if ($null -eq $_.ExecutablePath) { $null } else { [string]$_.ExecutablePath }
    }
  })
} catch { $processesOk = $false; $processes = @() }
$listenersOk = $true
try {
  Import-Module "$PSHOME\Modules\NetTCPIP\NetTCPIP.psd1" -ErrorAction Stop
  $listeners = @(Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -gt 0 -and $_.LocalPort -gt 0 } | ForEach-Object {
    [ordered]@{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess; address = [string]$_.LocalAddress }
  })
} catch { $listenersOk = $false; $listeners = @() }
[ordered]@{
  processesOk = $processesOk
  listenersOk = $listenersOk
  processes = $processes
  listeners = $listeners
} | ConvertTo-Json -Compress -Depth 5
`;

const ENCODED_WINDOWS_SNAPSHOT = Buffer.from(WINDOWS_SNAPSHOT_SOURCE, 'utf16le').toString('base64');

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function parseWindowsProcessSnapshot(raw: string): WindowsProcessSnapshot | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.processesOk !== 'boolean' || typeof record.listenersOk !== 'boolean') return null;
    if (!Array.isArray(record.processes) || !Array.isArray(record.listeners)) return null;
    const processes: WindowsProcessEntry[] = [];
    for (const item of record.processes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      if (!positiveInteger(entry.pid)) return null;
      if (typeof entry.parentPid !== 'number' || !Number.isInteger(entry.parentPid) || entry.parentPid < 0) return null;
      if (entry.start !== null && typeof entry.start !== 'string') return null;
      if (typeof entry.name !== 'string') return null;
      if (entry.executable !== null && typeof entry.executable !== 'string') return null;
      processes.push({
        pid: entry.pid,
        parentPid: entry.parentPid,
        start: entry.start ?? '',
        name: entry.name,
        executable: entry.executable,
      });
    }
    const listeners: WindowsListenerEntry[] = [];
    for (const item of record.listeners) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      if (!positiveInteger(entry.pid) || !positiveInteger(entry.port) || entry.port > 65_535) return null;
      if (typeof entry.address !== 'string' || entry.address.length === 0) return null;
      listeners.push({ port: entry.port, pid: entry.pid, address: entry.address });
    }
    return { processesOk: record.processesOk, listenersOk: record.listenersOk, processes, listeners };
  } catch {
    return null;
  }
}

export type WindowsProcessSnapshotRunner = () => WindowsProcessSnapshot | null;

function windowsExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT;
  return systemRoot ? join(systemRoot, 'System32', name) : null;
}

/**
 * The environment for a Windows PowerShell 5.1 child, with its module path pinned to the system store.
 *
 * Every PowerShell spawn in this repository names 5.1 explicitly, by absolute path. A host with
 * PowerShell 7 installed -- every GitHub-hosted Windows runner, and most developer machines --
 * exports a `PSModulePath` naming 7's module roots, and 5.1 inheriting that cannot auto-load its own
 * `Microsoft.PowerShell.Security`. `Get-Acl` then does not resolve, the probe that needed it exits
 * non-zero, and a caller that requires a definite answer about who owns a file gets `unknown` and
 * declines. Pinning the system store additionally stops a user-writable module directory from
 * shadowing a cmdlet whose whole job is deciding who may read a secret.
 *
 * Every module these probes use -- Security, Utility, CimCmdlets, NetTCPIP, ScheduledTasks -- ships in
 * that one directory, so pinning it costs nothing any of them needs.
 *
 * Returns a plain copy when `SystemRoot` is absent: a caller that cannot name the system store is in
 * no position to pin it, and the executable lookup above has already failed for the same reason.
 */
export function windowsPowerShellChildEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT;
  if (!systemRoot) return { ...env };
  return {
    ...env,
    PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
  };
}

export function captureWindowsProcessSnapshot(): WindowsProcessSnapshot | null {
  const executable = windowsExecutable(join('WindowsPowerShell', 'v1.0', 'powershell.exe'), process.env);
  if (!executable) return null;
  const result = spawnSync(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_WINDOWS_SNAPSHOT],
    {
      encoding: 'utf8', env: windowsPowerShellChildEnvironment(), maxBuffer: WINDOWS_MAX_BUFFER,
      timeout: PROBE_TIMEOUT_MS, windowsHide: true,
    },
  );
  if (result.error || result.status !== 0 || result.signal !== null) return null;
  return parseWindowsProcessSnapshot(result.stdout.trim());
}

/**
 * The same snapshot without blocking the event loop, for a request path. Bounded: past `timeoutMs`
 * the PowerShell child is killed and the answer is null, and its output is read only up to the
 * synchronous probe's buffer limit. Null means the machine did not say, never "no processes".
 */
export async function captureWindowsProcessSnapshotAsync(timeoutMs = PROBE_TIMEOUT_MS): Promise<WindowsProcessSnapshot | null> {
  const executable = windowsExecutable(join('WindowsPowerShell', 'v1.0', 'powershell.exe'), process.env);
  if (!executable) return null;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(
      [executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_WINDOWS_SNAPSHOT],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: windowsPowerShellChildEnvironment(), windowsHide: true },
    );
  } catch {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already exited */ }
      resolve(null);
    }, timeoutMs);
  });
  const answered = (async (): Promise<WindowsProcessSnapshot | null> => {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const chunk = next.value;
      bytes += chunk.byteLength;
      if (bytes > WINDOWS_MAX_BUFFER) {
        try { child.kill(); } catch { /* already exited */ }
        return null;
      }
      chunks.push(chunk);
    }
    if (await child.exited !== 0 || child.signalCode) return null;
    return parseWindowsProcessSnapshot(Buffer.concat(chunks).toString('utf8').trim());
  })().catch(() => null);
  try {
    return await Promise.race([answered, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The process half of the snapshot, read through the Windows API instead of a PowerShell process: a
 * median 21 ms against 2.07 s on a Windows 11 host with 567 processes, and no child process at all.
 * Enough for ancestry (pid, parent pid, start, image name). Listeners are not read (`listenersOk` is
 * false), and `executable` is null, which `liveProcess` already treats as a partial identity that
 * proves nothing. It stays null although the table now reads it: these starts keep the kernel's full
 * 100 ns, which is not the form stored identities hold, so this snapshot must never yield one. The
 * full snapshot is `captureWindowsProcessSnapshotNative`.
 *
 * Null when the table cannot be read: not Windows, no FFI, or a list that did not reach its end.
 */
export function captureWindowsProcessTable(
  readTable: () => WindowsProcessTableEntry[] | undefined = () => windowsFfi()?.processTable(),
): WindowsProcessSnapshot | null {
  let table: WindowsProcessTableEntry[] | undefined;
  try {
    table = readTable();
  } catch {
    return null;
  }
  if (!table) return null;
  return {
    processesOk: true,
    listenersOk: false,
    processes: table.map((entry) => ({
      pid: entry.pid, parentPid: entry.parentPid, start: entry.start, name: entry.name, executable: null,
    })),
    listeners: [],
  };
}

/**
 * The full snapshot -- processes with starts and executables, and TCP listeners -- read through the
 * Windows API rather than a PowerShell process. Each PowerShell spawn blocked the event loop: 1.9 s on
 * a fast host, 4.2 s on a slow one (`Get-NetTCPConnection` alone 3.7 s), with every provider taking
 * its own. This costs milliseconds.
 *
 * Same shape and rules as `captureWindowsProcessSnapshot`: starts in the microsecond form WMI's
 * `CreationDate` gives (`windowsFileTimeIsoMicroseconds`), so identities recorded from either one
 * compare equal; a start or executable the process will not give is withheld; and each half reports
 * its own failure (`processesOk`, `listenersOk`). One difference: WMI can report a start for a
 * process this user may not open, and here that start is withheld. That only ever withholds an
 * identity, never claims a wrong one.
 *
 * Null only when the FFI layer is unavailable: not Windows, or the library would not load.
 */
export function captureWindowsProcessSnapshotNative(
  native: Pick<WindowsFfi, 'processTable' | 'tcpListeners'> | undefined = windowsFfi(),
): WindowsProcessSnapshot | null {
  if (!native) return null;
  let processesOk = true;
  let processes: WindowsProcessEntry[] = [];
  try {
    processes = native.processTable('microsecond').map(({ pid, parentPid, start, name, executable }) => ({
      pid, parentPid, start, name, executable,
    }));
  } catch {
    processesOk = false;
  }
  let listenersOk = true;
  let listeners: WindowsListenerEntry[] = [];
  try {
    listeners = native.tcpListeners().map(({ port, pid, address }) => ({ port, pid, address }));
  } catch {
    listenersOk = false;
  }
  return { processesOk, listenersOk, processes, listeners };
}

/**
 * The snapshot the broker reads: native, and the PowerShell one only where the FFI layer is
 * unavailable. A native half that fails stays failed, as a PowerShell half that fails does; it is
 * not retried through a process that blocks for seconds.
 */
export function captureWindowsProcessSnapshotPreferNative(): WindowsProcessSnapshot | null {
  return captureWindowsProcessSnapshotNative() ?? captureWindowsProcessSnapshot();
}

export interface HostProcessProviderOptions {
  platform?: NodeJS.Platform;
  runWindowsSnapshot?: WindowsProcessSnapshotRunner;
  /** Test seam for Linux `/proc/<pid>/stat`: null means absent, undefined unreadable. */
  readLinuxStat?: (pid: number) => string | null | undefined;
  /** Test seam for macOS `ps` ancestry: null means absent, undefined unreadable. */
  readPosixProcess?: (pid: number) => LinuxProcessStat | null | undefined;
  now?: () => number;
  windowsSnapshotTtlMs?: number;
  /** Test seam for POSIX executable discovery. */
  resolveExecutable?: (name: string) => string | null;
  /** Test seam for the bounded asynchronous listener probe. */
  posixListenerTimeoutMs?: number;
}

export interface LinuxProcessStat {
  parentPid: number;
  start: string;
}

/** Parse only the identity fields needed for fail-closed Linux ancestry. */
export function parseLinuxProcessStat(raw: string): LinuxProcessStat | null {
  const rparen = raw.lastIndexOf(')');
  if (rparen < 0) return null;
  const fields = raw.slice(rparen + 1).trim().split(/\s+/);
  const parentPid = Number(fields[1]);
  const start = fields[19];
  return Number.isInteger(parentPid) && parentPid >= 0 && typeof start === 'string' && /^\d+$/.test(start)
    ? { parentPid, start }
    : null;
}

/** A POSIX process state of a process that has exited: Z (zombie), or X (dead). */
function exitedProcessState(state: string | undefined): boolean {
  return state !== undefined && /^[ZX]/.test(state);
}

/** Shared, fail-closed process identity and listener attribution provider. */
export class HostProcessProvider {
  private readonly platform: NodeJS.Platform;
  private readonly runWindowsSnapshot: WindowsProcessSnapshotRunner;
  private readonly readLinuxStat: (pid: number) => string | null | undefined;
  private readonly readPosixProcess: (pid: number) => LinuxProcessStat | null | undefined;
  private readonly now: () => number;
  private readonly windowsSnapshotTtlMs: number;
  private readonly resolveExecutable: (name: string) => string | null;
  private readonly posixListenerTimeoutMs: number;
  private windowsCache: { at: number; value: WindowsProcessSnapshot | null } | null = null;
  private bootId: string | undefined;

  constructor(options: HostProcessProviderOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runWindowsSnapshot = options.runWindowsSnapshot ?? captureWindowsProcessSnapshotPreferNative;
    this.readLinuxStat = options.readLinuxStat ?? ((pid) => {
      try { return readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
        return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? null : undefined;
      }
    });
    this.readPosixProcess = options.readPosixProcess ?? ((pid) => {
      const ps = Bun.which('ps');
      if (!ps) return undefined;
      try {
        const result = Bun.spawnSync([ps, '-o', 'ppid=', '-o', 'lstart=', '-p', String(pid)], {
          stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 3_000,
        });
        const value = new TextDecoder().decode(result.stdout).trim();
        const noise = new TextDecoder().decode(result.stderr).trim();
        if (result.exitCode === 1 && !value && !noise) return null;
        if (result.exitCode !== 0 || !value || noise) return undefined;
        const match = /^(\d+)\s+(.+)$/.exec(value);
        if (!match || !positiveInteger(Number(match[1])) || !Number.isFinite(Date.parse(match[2]!))) return undefined;
        return { parentPid: Number(match[1]), start: match[2]! };
      } catch {
        return undefined;
      }
    });
    this.now = options.now ?? (() => Date.now());
    this.windowsSnapshotTtlMs = options.windowsSnapshotTtlMs ?? WINDOWS_SNAPSHOT_TTL_MS;
    this.resolveExecutable = options.resolveExecutable ?? ((name) => Bun.which(name));
    this.posixListenerTimeoutMs = options.posixListenerTimeoutMs ?? 3_000;
  }

  private windowsSnapshot(fresh: boolean): WindowsProcessSnapshot | null {
    const at = this.now();
    if (!fresh && this.windowsCache && at - this.windowsCache.at <= this.windowsSnapshotTtlMs) {
      return this.windowsCache.value;
    }
    // One retry. An unanswered snapshot is indistinguishable from "this machine will not say" — which
    // makes a broker preserve a serve it could have proven, and abandon a reclaim it was entitled to
    // make. Observed exactly that on a loaded host, when this was a PowerShell spawn. The native read
    // takes milliseconds, so the retry is cheap; a half can still fail transiently (a list cut short,
    // a listener table that kept growing). A genuinely unavailable snapshot still reports unknown; it
    // just is not decided by one lost race.
    let value = this.runWindowsSnapshot();
    if (!value || !value.processesOk || !value.listenersOk) {
      const retried = this.runWindowsSnapshot();
      if (retried && retried.processesOk && retried.listenersOk) value = retried;
      else value = value ?? retried;
    }
    this.windowsCache = { at: this.now(), value };
    return value;
  }

  private readBootId(): string {
    if (this.bootId !== undefined) return this.bootId;
    try { this.bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { this.bootId = ''; }
    return this.bootId;
  }

  /**
   * Whether `pid` is a running process, and its identity (pid + start token + boot id). A zombie
   * (POSIX state Z, or X) has exited and is waiting only for its parent to reap it: it is `absent`,
   * like a process that is gone, so no caller waits on, adopts, or signals a dead process. The
   * identity of a running process is read exactly as before.
   */
  liveProcess(pid: number, options: { fresh?: boolean } = {}): HostProcessRead {
    if (!positiveInteger(pid)) return { state: 'unknown' };
    if (this.platform === 'win32') {
      const snapshot = this.windowsSnapshot(options.fresh === true);
      if (!snapshot || !snapshot.processesOk) return { state: 'unknown' };
      const matches = snapshot.processes.filter((entry) => entry.pid === pid);
      if (matches.length === 0) return { state: 'absent' };
      if (matches.length !== 1) return { state: 'unknown' };
      const entry = matches[0]!;
      // ExecutablePath may be withheld. A partial identity never authorizes termination.
      if (!entry.start || !entry.name || !entry.executable) return { state: 'unknown' };
      return {
        state: 'running',
        identity: { pid, start: entry.start, boot: '', comm: entry.name, executable: entry.executable },
      };
    }
    if (this.platform === 'linux') {
      const boot = this.readBootId();
      if (!boot) return { state: 'unknown' };
      const raw = this.readLinuxStat(pid);
      if (raw === null) return { state: 'absent' };
      if (raw === undefined) return { state: 'unknown' };
      if (exitedProcessState(raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)[0])) return { state: 'absent' };
      const stat = parseLinuxProcessStat(raw);
      let comm = '';
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { /* classified below */ }
      return stat && comm
        ? { state: 'running', identity: { pid, start: stat.start, boot, comm } }
        : { state: 'unknown' };
    }
    const ps = Bun.which('ps');
    if (!ps) return { state: 'unknown' };
    const field = (format: string): { value?: string; absent: boolean } => {
      try {
        const result = Bun.spawnSync([ps, '-o', format, '-p', String(pid)], {
          stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 3_000,
        });
        const value = new TextDecoder().decode(result.stdout).trim();
        const noise = new TextDecoder().decode(result.stderr).trim();
        return result.exitCode === 0 && value
          ? { value, absent: false }
          : { absent: result.exitCode === 1 && !value && !noise };
      } catch { return { absent: false }; }
    };
    const start = field('lstart=');
    if (!start.value) return start.absent ? { state: 'absent' } : { state: 'unknown' };
    const state = field('stat=');
    if (!state.value) return state.absent ? { state: 'absent' } : { state: 'unknown' };
    if (exitedProcessState(state.value)) return { state: 'absent' };
    const comm = field('comm=');
    if (!comm.value) return comm.absent ? { state: 'absent' } : { state: 'unknown' };
    return { state: 'running', identity: { pid, start: start.value, boot: '', comm: comm.value } };
  }

  /**
   * Is `pid` a descendant of `ancestorPid`? Answers 'unknown' rather than guessing, because the only
   * caller uses this to decide whether a process may later be SIGNALLED, and an unproven yes is how
   * a broker ends up killing something that was never its own.
   *
   * A Windows npm launcher is a batch shim: the broker spawns `cmd.exe`, which CALLS the real
   * executable, so the process holding a port is the spawned shell's child rather than the shell.
   * Ancestry is what connects the two.
   *
   * Each hop must resolve, and each parent must have started no LATER than its child: parent pids
   * are reused, and a recycled pid that started afterwards is not the parent it appears to be.
   */
  descendsFrom(pid: number, ancestorPid: number, options: { fresh?: boolean } = {}): 'yes' | 'no' | 'unknown' {
    if (!positiveInteger(pid) || !positiveInteger(ancestorPid)) return 'unknown';
    if (pid === ancestorPid) return 'yes';
    if (this.platform === 'linux') {
      let currentPid = pid;
      let expectedStart: string | null = null;
      const seen = new Set<number>();
      for (let hop = 0; hop < 32; hop += 1) {
        if (seen.has(currentPid)) return 'unknown';
        seen.add(currentPid);
        const raw = this.readLinuxStat(currentPid);
        if (raw === null || raw === undefined) return 'unknown';
        const current = parseLinuxProcessStat(raw);
        if (!current) return 'unknown';
        // The preceding hop already read this process as its parent. Re-read it
        // before following the next edge and require the same start token. This
        // prevents an ancestry proof from being spliced through a recycled pid.
        if (expectedStart !== null && current.start !== expectedStart) return 'unknown';
        if (!positiveInteger(current.parentPid)) return 'no';
        const parentRaw = this.readLinuxStat(current.parentPid);
        if (parentRaw === null || parentRaw === undefined) return 'unknown';
        const parent = parseLinuxProcessStat(parentRaw);
        if (!parent) return 'unknown';
        try {
          if (BigInt(parent.start) > BigInt(current.start)) return 'no';
        } catch {
          return 'unknown';
        }
        if (current.parentPid === ancestorPid) return 'yes';
        expectedStart = parent.start;
        currentPid = current.parentPid;
      }
      return 'unknown';
    }
    if (this.platform === 'darwin') {
      let currentPid = pid;
      let expectedStart: string | null = null;
      const seen = new Set<number>();
      for (let hop = 0; hop < 32; hop += 1) {
        if (seen.has(currentPid)) return 'unknown';
        seen.add(currentPid);
        const current = this.readPosixProcess(currentPid);
        if (!current) return 'unknown';
        // `lstart` is the macOS process identity token. As on Linux, every
        // parent is re-read at the next hop and must still be the same process.
        if (expectedStart !== null && current.start !== expectedStart) return 'unknown';
        if (!positiveInteger(current.parentPid)) return 'no';
        const parent = this.readPosixProcess(current.parentPid);
        if (!parent) return 'unknown';
        const parentStart = Date.parse(parent.start);
        const currentStart = Date.parse(current.start);
        if (!Number.isFinite(parentStart) || !Number.isFinite(currentStart)) return 'unknown';
        if (parentStart > currentStart) return 'no';
        if (current.parentPid === ancestorPid) return 'yes';
        expectedStart = parent.start;
        currentPid = current.parentPid;
      }
      return 'unknown';
    }
    if (this.platform !== 'win32') return 'unknown';
    const snapshot = this.windowsSnapshot(options.fresh === true);
    if (!snapshot || !snapshot.processesOk) return 'unknown';
    const byPid = new Map<number, WindowsProcessEntry>();
    for (const entry of snapshot.processes) {
      // A pid appearing twice in one snapshot makes every answer about it indeterminate.
      if (byPid.has(entry.pid)) return 'unknown';
      byPid.set(entry.pid, entry);
    }
    let current = byPid.get(pid);
    if (!current) return 'unknown';
    // Bounded: a cycle or a pathological chain must not spin.
    for (let hop = 0; hop < 32; hop += 1) {
      if (!current.parentPid) return 'no';
      const parent = byPid.get(current.parentPid);
      // The parent is gone: this process has been reparented, so nothing can be proven about it.
      if (!parent) return 'unknown';
      if (!parent.start || !current.start) return 'unknown';
      if (parent.start > current.start) return 'no';
      if (parent.pid === ancestorPid) return 'yes';
      current = parent;
    }
    return 'unknown';
  }

  listener(port: number, options: { fresh?: boolean } = {}): HostListenerRead {
    if (!positiveInteger(port) || port > 65_535) return { state: 'unknown' };
    if (this.platform === 'win32') {
      const snapshot = this.windowsSnapshot(options.fresh === true);
      if (!snapshot || !snapshot.listenersOk) return { state: 'unknown' };
      const pids = new Set(snapshot.listeners.filter((entry) => entry.port === port).map((entry) => entry.pid));
      if (pids.size === 0) return { state: 'absent' };
      return pids.size === 1 ? { state: 'identified', pid: [...pids][0]! } : { state: 'unknown' };
    }
    const lsof = this.resolveExecutable('lsof');
    if (!lsof) return { state: 'unknown' };
    try {
      const result = Bun.spawnSync([lsof, '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env }, timeout: 3_000,
      });
      const pids = new Set(new TextDecoder().decode(result.stdout).trim().split(/\s+/)
        .filter(Boolean).map(Number).filter(positiveInteger));
      const noise = new TextDecoder().decode(result.stderr).trim();
      if (result.exitCode !== 0) {
        return result.exitCode === 1 && pids.size === 0 && !noise ? { state: 'absent' } : { state: 'unknown' };
      }
      return pids.size === 1 ? { state: 'identified', pid: [...pids][0]! } : { state: 'unknown' };
    } catch { return { state: 'unknown' }; }
  }

  /**
   * The listener proof used from request-serving paths. `lsof` can take seconds
   * on a loaded machine, so the synchronous compatibility method above must not
   * run on the broker event loop during roster discovery.
   */
  async listenerAsync(port: number, options: { fresh?: boolean } = {}): Promise<HostListenerRead> {
    if (!positiveInteger(port) || port > 65_535) return { state: 'unknown' };
    if (this.platform === 'win32') return this.listener(port, options);
    const lsof = this.resolveExecutable('lsof');
    if (!lsof) return { state: 'unknown' };
    try {
      const child = Bun.spawn([lsof, '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env },
      });
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* the probe already exited */ }
      }, this.posixListenerTimeoutMs);
      timeout.unref?.();
      const exitCode = await child.exited;
      clearTimeout(timeout);
      const [value, noise] = await Promise.all([stdout, stderr]);
      if (timedOut) return { state: 'unknown' };
      const pids = new Set(value.trim().split(/\s+/)
        .filter(Boolean).map(Number).filter(positiveInteger));
      if (exitCode !== 0) {
        return exitCode === 1 && pids.size === 0 && !noise.trim()
          ? { state: 'absent' }
          : { state: 'unknown' };
      }
      return pids.size === 1 ? { state: 'identified', pid: [...pids][0]! } : { state: 'unknown' };
    } catch { return { state: 'unknown' }; }
  }
}

/** Terminate one proven PID tree without a shell; the caller must re-prove identity first. */
export function terminateHostProcessTree(pid: number, force: boolean): void {
  if (!positiveInteger(pid)) return;
  if (process.platform === 'win32') {
    const executable = windowsExecutable('taskkill.exe', process.env);
    if (!executable) return;
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    try {
      spawnSync(executable, args, {
        encoding: 'utf8', env: { ...process.env }, maxBuffer: 64 * 1024,
        timeout: PROBE_TIMEOUT_MS, windowsHide: true,
      });
    } catch { /* the caller verifies the result */ }
    return;
  }
  try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
}

/**
 * Whether a path's owner is the user this process is running as.
 *
 * The Windows counterpart of the `stat.uid === process.getuid()` check that
 * guards every file the product is willing to modify or delete. `process.getuid`
 * does not exist on Windows, so callers that only had the POSIX test were not
 * failing there — they were SKIPPING the ownership question entirely and then
 * treating a file of unknown provenance as their own. That is the fail-open
 * direction, on exactly the check that exists to prevent touching somebody
 * else's file.
 *
 * Compared by SID, never by account name: names are localized and renameable,
 * SIDs are neither. This is deliberately NOT the owner-only-DACL inspection used
 * for secret material — an ordinary rc file or shell script inherits its ACL and
 * would fail that test while being perfectly, unremarkably the user's own. The
 * question here is only "is this mine".
 *
 * Returns 'unknown' when the machine will not answer, which callers must treat
 * as "not proven mine" rather than as "not mine" or "mine".
 */
export function windowsPathOwnedByCurrentUser(target: string): 'yes' | 'no' | 'unknown' {
  if (process.platform !== 'win32') return 'unknown';
  if (typeof target !== 'string' || target.length === 0) return 'unknown';
  const ffi = windowsFfi();
  if (!ffi) return 'unknown';
  try {
    return ffi.pathOwnerSid(target) === ffi.currentUserSid() ? 'yes' : 'no';
  } catch {
    // A path that cannot be read is not a path we can claim. 'unknown' is not 'yes'.
    return 'unknown';
  }
}

/**
 * The architecture of the MACHINE, as distinct from the architecture of this process.
 *
 * Windows on ARM64 runs x64 binaries under emulation, and an emulated process describes itself as x64
 * everywhere a program would normally look: `process.arch` reports the binary's architecture, and
 * `PROCESSOR_ARCHITECTURE` reports the emulated one. `PROCESSOR_ARCHITEW6432` does carry the native
 * answer, but it is ordinary process environment data that any parent can set, so it is evidence and a
 * test fixture — never the gate. `IsWow64Process2` is the documented kernel answer and reports both
 * machines in one call, which is why the question is asked of the OS rather than of the environment.
 *
 * Returns 'unknown' when the machine will not answer. Callers must treat that as unproven rather than as
 * either answer: the whole point of asking is that a host we cannot identify is not one we have qualified.
 */
/**
 * The reader, separated from the decision so the policy can be exercised on any host.
 *
 * Returns the machine word `IsWow64Process2` reported, or undefined where the machine would not say.
 */
export type WindowsMachineReader = () => number | undefined;

/**
 * The classification, given a machine word.
 *
 * The constants are the ones `IsWow64Process2` documents: 0x8664 AMD64, 0xAA64 ARM64. Anything else
 * that is a real answer is 'other' -- a machine that named itself and is not one we have qualified is
 * not the same as one that could not be asked, and neither is qualified. `IMAGE_FILE_MACHINE_UNKNOWN`
 * and an absent reading are 'unknown': unproven, rather than either answer.
 */
export function classifyWindowsMachine(word: number | undefined): 'x64' | 'arm64' | 'other' | 'unknown' {
  if (word === undefined || !Number.isInteger(word) || word === 0x0000) return 'unknown';
  if (word === 0x8664) return 'x64';
  if (word === 0xaa64) return 'arm64';
  return 'other';
}

export function windowsNativeMachineArchitecture(
  readMachine?: WindowsMachineReader,
): 'x64' | 'arm64' | 'other' | 'unknown' {
  if (readMachine) return classifyWindowsMachine(readMachine());
  if (process.platform !== 'win32') return 'unknown';
  const ffi = windowsFfi();
  // A machine that cannot be asked is unproven, exactly as one that refuses to answer is. This used
  // to spawn PowerShell to compile C# at runtime to reach the same kernel export -- 332ms measured
  // where the direct call costs 0.003ms, and on a host with a cold module-analysis cache it blocked
  // past twenty seconds and refused a supported machine at broker startup.
  return ffi ? ffi.nativeMachine() : 'unknown';
}
