/**
 * The Windows process snapshot read through the FFI layer instead of a PowerShell `Win32_Process` and
 * `Get-NetTCPConnection` query.
 *
 * Everywhere: the pure pieces (a `FILETIME` as the snapshot's start string, in full and in the
 * microsecond form stored identities hold, the pid-reuse rule, one `PROCESSENTRY32W`, one listener
 * table) and the snapshots built from a table. On Windows also the real table and snapshot: this
 * process, a child and listeners it starts, ancestry and listener attribution through the shared
 * provider's default, and the snapshot against the PowerShell one it replaces, process by process and
 * listener by listener.
 */
import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import {
  captureWindowsProcessSnapshotAsync,
  captureWindowsProcessSnapshotNative,
  captureWindowsProcessTable,
  HostProcessProvider,
  readProcessEntry32W,
  readTcpListenerTable,
  windowsFfi,
  windowsFileTimeIso,
  windowsFileTimeIsoMicroseconds,
  windowsProcessStart,
  type WindowsProcessSnapshot,
  type WindowsProcessTableEntry,
} from '../src/index.ts';

const EPOCH = 116_444_736_000_000_000n;
const fileTime = (iso: string, ticks = 0n) => BigInt(Date.parse(iso)) * 10_000n + EPOCH + ticks;

describe('the start string', () => {
  test('is UTC in the seven-digit round-trip form, and orders like the time it names', () => {
    expect(windowsFileTimeIso(fileTime('2026-10-15T10:00:00.000Z', 1_234_567n))).toBe('2026-10-15T10:00:00.1234567Z');
    expect(windowsFileTimeIso(fileTime('2026-10-15T10:00:00.000Z', 42n))).toBe('2026-10-15T10:00:00.0000042Z');
    expect(windowsFileTimeIso(fileTime('2026-10-15T10:00:00.999Z', 9_999n))).toBe('2026-10-15T10:00:00.9999999Z');
    expect(windowsFileTimeIso(EPOCH)).toBe('1970-01-01T00:00:00.0000000Z');
    expect(windowsFileTimeIso(EPOCH - 1n)).toBe('');
    // The same shape PowerShell writes, so a table's starts compare as strings exactly as the ticks do.
    const ticks = [0n, 1n, 9n, 10n, 9_999_999n, 10_000_000n, 36_000_000_000n].map((step) => fileTime('2026-10-15T09:59:59.000Z', step));
    for (const a of ticks) {
      for (const b of ticks) {
        expect(windowsFileTimeIso(a) > windowsFileTimeIso(b)).toBe(a > b);
        expect(windowsFileTimeIso(a) === windowsFileTimeIso(b)).toBe(a === b);
      }
    }
  });

  test('is withheld for an unknown creation time and for a process created after the list was taken', () => {
    const listedAt = fileTime('2026-10-15T10:00:00.000Z');
    expect(windowsProcessStart(listedAt - 1n, listedAt)).toBe('2026-10-15T09:59:59.9999999Z');
    expect(windowsProcessStart(listedAt, listedAt)).toBe('2026-10-15T10:00:00.0000000Z');
    // The listed process exited and its pid went to a newer one: that start belongs to someone else.
    expect(windowsProcessStart(listedAt + 1n, listedAt)).toBe('');
    expect(windowsProcessStart(0n, listedAt)).toBe('');
  });

  test('for a stored identity is truncated to the microsecond, as WMI writes CreationDate, and never rounded', () => {
    expect(windowsFileTimeIsoMicroseconds(fileTime('2026-10-15T10:00:00.000Z', 1_234_567n))).toBe('2026-10-15T10:00:00.1234560Z');
    expect(windowsFileTimeIsoMicroseconds(fileTime('2026-12-19T01:16:24.000Z', 240_219n))).toBe('2026-12-19T01:16:24.0240210Z');
    expect(windowsFileTimeIsoMicroseconds(fileTime('2026-10-15T10:00:00.000Z', 9n))).toBe('2026-10-15T10:00:00.0000000Z');
    // The last tick of a second stays in that second.
    expect(windowsFileTimeIsoMicroseconds(fileTime('2026-10-15T10:00:00.999Z', 9_999n))).toBe('2026-10-15T10:00:00.9999990Z');
    expect(windowsFileTimeIsoMicroseconds(fileTime('2026-10-15T10:00:00.000Z', 1_234_560n)))
      .toBe(windowsFileTimeIso(fileTime('2026-10-15T10:00:00.000Z', 1_234_560n)));
    expect(windowsFileTimeIsoMicroseconds(EPOCH - 1n)).toBe('');
    // The pid-reuse rule still reads the kernel's ticks: one tick after the list is withheld, although
    // it falls in the same microsecond.
    const listedAt = fileTime('2026-10-15T10:00:00.000Z', 1_234_560n);
    expect(windowsProcessStart(listedAt, listedAt, windowsFileTimeIsoMicroseconds)).toBe('2026-10-15T10:00:00.1234560Z');
    expect(windowsProcessStart(listedAt + 1n, listedAt, windowsFileTimeIsoMicroseconds)).toBe('');
  });
});

describe('one PROCESSENTRY32W', () => {
  const entryOf = (pid: number, parentPid: number, name: string) => {
    const bytes = new Uint8Array(568);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 568, true);
    view.setUint32(8, pid, true);
    view.setBigUint64(16, 0xdead_beefn, true);
    view.setUint32(28, 7, true);
    view.setUint32(32, parentPid, true);
    view.setInt32(36, 8, true);
    bytes.set(Buffer.from(name, 'utf16le'), 44);
    return bytes;
  };

  test('reads the pid, the parent pid and the image name up to its NUL', () => {
    expect(readProcessEntry32W(entryOf(4_242, 600, 'codex.exe'))).toEqual({ pid: 4_242, parentPid: 600, name: 'codex.exe' });
    expect(readProcessEntry32W(entryOf(0xffff_fffc, 0, '[System Process]'))).toEqual({ pid: 0xffff_fffc, parentPid: 0, name: '[System Process]' });
    // A name filling all of MAX_PATH has no NUL inside the field (the padding after it is not zero
    // either); the read stops at the field's end.
    expect(readProcessEntry32W(entryOf(5, 4, 'x'.repeat(262))).name).toBe('x'.repeat(260));
    expect(() => readProcessEntry32W(new Uint8Array(556))).toThrow();
  });
});

describe('one TCP listener table', () => {
  type Row = (view: DataView, bytes: Uint8Array, at: number) => void;
  // A table as GetExtendedTcpTable fills it, in a larger buffer, with junk in every byte it leaves
  // undefined: the remote half, the upper half of each port DWORD, and the space after the last row.
  const tableOf = (rowSize: number, rows: Row[]) => {
    const bytes = new Uint8Array(4 + (rows.length + 2) * rowSize).fill(0xa5);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, rows.length, true);
    rows.forEach((write, index) => write(view, bytes, 4 + index * rowSize));
    return bytes;
  };
  // MIB_TCPROW_OWNER_PID: state, local address at 4, local port at 8 (network order), pid at 20.
  const ipv4 = (address: number[], port: number, pid: number): Row => (view, bytes, at) => {
    view.setUint32(at, 2, true);
    bytes.set(address, at + 4);
    view.setUint16(at + 8, port, false);
    view.setUint32(at + 20, pid, true);
  };
  // MIB_TCP6ROW_OWNER_PID: local address, scope id at 16 (junk here), local port at 20, state at 48,
  // pid at 52.
  const ipv6 = (groups: number[], port: number, pid: number): Row => (view, _bytes, at) => {
    groups.forEach((group, index) => view.setUint16(at + index * 2, group, false));
    view.setUint16(at + 20, port, false);
    view.setUint32(at + 48, 2, true);
    view.setUint32(at + 52, pid, true);
  };

  test('reads each port in network byte order, its owning pid and its address, leaving out unowned rows', () => {
    expect(readTcpListenerTable(tableOf(24, [
      ipv4([127, 0, 0, 1], 7734, 4242),
      ipv4([0, 0, 0, 0], 135, 1100),
      ipv4([0, 0, 0, 0], 445, 0),
      ipv4([10, 0, 0, 5], 0, 77),
      ipv4([192, 168, 1, 20], 50_443, 8),
    ]), 'ipv4')).toEqual([
      { port: 7734, pid: 4242, address: '127.0.0.1' },
      { port: 135, pid: 1100, address: '0.0.0.0' },
      { port: 50_443, pid: 8, address: '192.168.1.20' },
    ]);
    expect(readTcpListenerTable(tableOf(56, [
      ipv6([0, 0, 0, 0, 0, 0, 0, 0], 135, 1100),
      ipv6([0, 0, 0, 0, 0, 0, 0, 1], 7734, 4242),
      ipv6([0xfe80, 0, 0, 0, 0, 0, 0, 1], 5353, 2000),
      // Two equally long zero runs: the first is the one compressed.
      ipv6([0x2001, 0xdb8, 0, 0, 1, 0, 0, 1], 443, 3000),
      // A single zero group is written out.
      ipv6([0x2001, 0xdb8, 0, 1, 1, 1, 1, 1], 50_443, 3001),
      ipv6([0, 0, 0, 0, 0, 0, 0, 1], 0, 9),
      ipv6([0, 0, 0, 0, 0, 0, 0, 1], 80, 0),
    ]), 'ipv6')).toEqual([
      { port: 135, pid: 1100, address: '::' },
      { port: 7734, pid: 4242, address: '::1' },
      { port: 5353, pid: 2000, address: 'fe80::1' },
      { port: 443, pid: 3000, address: '2001:db8::1:0:0:1' },
      { port: 50_443, pid: 3001, address: '2001:db8:0:1:1:1:1:1' },
    ]);
    expect(readTcpListenerTable(tableOf(56, []), 'ipv6')).toEqual([]);
  });

  test('refuses a table that claims more rows than its bytes hold', () => {
    expect(() => readTcpListenerTable(new Uint8Array(3), 'ipv4')).toThrow();
    const short = tableOf(24, [ipv4([127, 0, 0, 1], 7734, 4242)]).subarray(0, 4 + 24);
    new DataView(short.buffer).setUint32(0, 2, true);
    expect(() => readTcpListenerTable(short, 'ipv4')).toThrow();
  });
});

describe('the snapshot built from the table', () => {
  const table: WindowsProcessTableEntry[] = [
    { pid: 600, parentPid: 4, name: 'explorer.exe', start: '2026-10-15T10:00:00.0000000Z', executable: 'C:\\Windows\\explorer.exe' },
    { pid: 700, parentPid: 600, name: 'bun.exe', start: '2026-10-15T10:00:01.0000000Z', executable: 'C:\\Users\\dev\\.bun\\bin\\bun.exe' },
    { pid: 710, parentPid: 700, name: 'codex.exe', start: '2026-10-15T10:00:02.0000000Z', executable: 'C:\\Users\\dev\\codex.exe' },
    // A pid the list named, reused before its start was read.
    { pid: 720, parentPid: 700, name: 'codex.exe', start: '', executable: null },
  ];

  test('carries processes for ancestry, and claims neither listeners nor executables', () => {
    const snapshot = captureWindowsProcessTable(() => table);
    expect(snapshot).toEqual({
      processesOk: true,
      listenersOk: false,
      processes: table.map((entry) => ({ ...entry, executable: null })),
      listeners: [],
    });
    const tree = new HostProcessProvider({ platform: 'win32', runWindowsSnapshot: () => snapshot });
    expect(tree.descendsFrom(710, 700)).toBe('yes');
    expect(tree.descendsFrom(710, 600)).toBe('yes');
    expect(tree.descendsFrom(720, 700)).toBe('unknown');
    // No executable is a partial identity, and a partial identity never authorizes anything.
    expect(tree.liveProcess(710)).toEqual({ state: 'unknown' });
    expect(tree.listener(4096)).toEqual({ state: 'unknown' });
  });

  test('is null when the table cannot be read', () => {
    expect(captureWindowsProcessTable(() => undefined)).toBeNull();
    expect(captureWindowsProcessTable(() => { throw new Error('the process list stopped early'); })).toBeNull();
    if (process.platform !== 'win32') expect(captureWindowsProcessTable()).toBeNull();
  });
});

describe('the full native snapshot', () => {
  const rows: WindowsProcessTableEntry[] = [
    { pid: 700, parentPid: 600, name: 'bun.exe', start: '2026-10-15T10:00:01.0000010Z', executable: 'C:\\Users\\dev\\.bun\\bin\\bun.exe' },
    { pid: 710, parentPid: 700, name: 'opencode.exe', start: '2026-10-15T10:00:02.1234560Z', executable: 'C:\\Users\\dev\\opencode.exe' },
    // Another user's process: listed, but its start and image withheld.
    { pid: 720, parentPid: 4, name: 'svchost.exe', start: '', executable: null },
  ];
  const listeners = [
    { port: 4096, pid: 710, address: '127.0.0.1' },
    { port: 4096, pid: 710, address: '::1' },
    { port: 135, pid: 720, address: '::' },
  ];

  test('asks for stored-identity starts, keeps executables and listeners, and gives the provider whole identities', () => {
    const asked: Array<string | undefined> = [];
    const snapshot = captureWindowsProcessSnapshotNative({
      processTable: (precision) => { asked.push(precision); return rows; },
      tcpListeners: () => listeners,
    });
    expect(asked).toEqual(['microsecond']);
    expect(snapshot).toEqual({ processesOk: true, listenersOk: true, processes: rows, listeners });
    const provider = new HostProcessProvider({ platform: 'win32', runWindowsSnapshot: () => snapshot });
    expect(provider.liveProcess(710)).toEqual({
      state: 'running',
      identity: { pid: 710, start: '2026-10-15T10:00:02.1234560Z', boot: '', comm: 'opencode.exe', executable: 'C:\\Users\\dev\\opencode.exe' },
    });
    expect(provider.liveProcess(720)).toEqual({ state: 'unknown' });
    expect(provider.descendsFrom(710, 700)).toBe('yes');
    expect(provider.listener(4096)).toEqual({ state: 'identified', pid: 710 });
    expect(provider.listener(135)).toEqual({ state: 'identified', pid: 720 });
    expect(provider.listener(8080)).toEqual({ state: 'absent' });
  });

  test('reports a half it cannot read on its own, and is null only without the FFI layer', () => {
    const failed = (): never => { throw new Error('the ipv6 listener table could not be read (Windows error 87)'); };
    const noListeners = captureWindowsProcessSnapshotNative({ processTable: () => rows, tcpListeners: failed });
    expect(noListeners).toEqual({ processesOk: true, listenersOk: false, processes: rows, listeners: [] });
    const provider = new HostProcessProvider({ platform: 'win32', runWindowsSnapshot: () => noListeners });
    expect(provider.listener(4096)).toEqual({ state: 'unknown' });
    expect(provider.liveProcess(710).state).toBe('running');
    expect(captureWindowsProcessSnapshotNative({ processTable: failed, tcpListeners: () => listeners }))
      .toEqual({ processesOk: false, listenersOk: true, processes: [], listeners });
    if (process.platform !== 'win32') expect(captureWindowsProcessSnapshotNative()).toBeNull();
  });
});

describe.skipIf(process.platform !== 'win32')('the real table and snapshot on Windows', () => {
  test('lists this process and a child it starts, each with its start, parent first', async () => {
    const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    try {
      const table = windowsFfi()!.processTable();
      const self = table.find((entry) => entry.pid === process.pid);
      const started = table.find((entry) => entry.pid === child.pid);
      expect(self).toMatchObject({ parentPid: process.ppid });
      expect(self!.name.toLowerCase()).toBe(process.execPath.split(/[\\/]/).pop()!.toLowerCase());
      expect(started).toMatchObject({ parentPid: process.pid, name: self!.name });
      expect(self!.start).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/);
      expect(started!.start > self!.start).toBe(true);
      expect(started!.start <= new Date().toISOString().replace('Z', '9999Z')).toBe(true);
      expect(table.some((entry) => entry.pid === 0)).toBe(false);
      expect(new Set(table.map((entry) => entry.pid)).size).toBe(table.length);

      const tree = new HostProcessProvider({ platform: 'win32', runWindowsSnapshot: () => captureWindowsProcessTable() });
      expect(tree.descendsFrom(child.pid, process.pid)).toBe('yes');
      // Walking up from this process never reaches the child; where the walk ends depends on the host.
      expect(tree.descendsFrom(process.pid, child.pid)).not.toBe('yes');
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test('a process just ended is read as itself or as gone, never as unreadable', async () => {
    const native = windowsFfi()!;
    const children = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }));
    try {
      for (const child of children) {
        const running = native.processExecutablePath(child.pid);
        expect(running).not.toBeNull();
        expect(native.terminateProcessIfImage(child.pid, (image) => image === running)).toBe('terminated');
        // `cosy update` asks this straight after a force quit, while Windows is still tearing it down.
        expect([null, running]).toContain(native.processExecutablePath(child.pid));
      }
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
    }
  });

  test('the full snapshot holds this process with its executable and the listeners it opens, and is the provider default', () => {
    const v4 = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const v6 = Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } });
    try {
      const snapshot = captureWindowsProcessSnapshotNative();
      expect(snapshot).toMatchObject({ processesOk: true, listenersOk: true });
      const self = snapshot!.processes.find((entry) => entry.pid === process.pid);
      expect(self?.start).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}0Z$/);
      expect(typeof self?.executable).toBe('string');
      expect(realpathSync.native(self!.executable!).toLowerCase()).toBe(realpathSync.native(process.execPath).toLowerCase());
      expect(snapshot!.listeners).toContainEqual({ port: v4.port, pid: process.pid, address: '127.0.0.1' });
      expect(snapshot!.listeners).toContainEqual({ port: v6.port, pid: process.pid, address: '::1' });

      // No snapshot handed in: what every broker provider reads.
      const provider = new HostProcessProvider({ platform: 'win32' });
      expect(provider.liveProcess(process.pid)).toEqual({
        state: 'running',
        identity: { pid: process.pid, start: self!.start, boot: '', comm: self!.name, executable: self!.executable! },
      });
      expect(provider.listener(v4.port)).toEqual({ state: 'identified', pid: process.pid });
      expect(provider.listener(v6.port)).toEqual({ state: 'identified', pid: process.pid });
    } finally {
      v4.stop(true);
      v6.stop(true);
    }
  });

  test('agrees with the PowerShell snapshot it replaces on every process and listener alive across both', async () => {
    // One listener of this process's own per family, up through all three reads.
    const v4 = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const v6 = Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } });
    try {
      const before = captureWindowsProcessSnapshotNative()!;
      const powershell = (await captureWindowsProcessSnapshotAsync(30_000))!;
      const after = captureWindowsProcessSnapshotNative()!;
      for (const snapshot of [before, powershell, after]) {
        expect(snapshot).toMatchObject({ processesOk: true, listenersOk: true });
      }

      // A process whose start reads the same before and after the PowerShell query lived through it,
      // so PowerShell saw that same process under that pid. A start the native read withholds (a
      // process this user may not open) claims nothing, so there is nothing to compare.
      const earlier = new Map(before.processes.map((entry) => [entry.pid, entry]));
      const reported = new Map(powershell.processes.map((entry) => [entry.pid, entry]));
      let compared = 0;
      for (const entry of after.processes) {
        const theirs = reported.get(entry.pid);
        if (!entry.start || earlier.get(entry.pid)?.start !== entry.start || !theirs?.start) continue;
        compared += 1;
        // The exact string, not merely the same microsecond: stored identities compare it as one.
        expect({ pid: entry.pid, parentPid: entry.parentPid, name: entry.name, start: entry.start })
          .toEqual({ pid: theirs.pid, parentPid: theirs.parentPid, name: theirs.name, start: theirs.start });
        // WMI reports the path as the process was launched, so a process started through a `\\?\` path
        // (wmiadap.exe on a hosted runner) keeps that prefix there; the image name query gives the plain
        // Win32 path of the same file. No ownership proof compares executables, so the spelling is
        // compared without the prefix and without case.
        if (theirs.executable) {
          const plain = (path: string | null | undefined) => path?.replace(/^\\\\\?\\/, '').toLowerCase();
          expect({ pid: entry.pid, executable: plain(entry.executable) })
            .toEqual({ pid: theirs.pid, executable: plain(theirs.executable) });
        }
      }
      expect(compared).toBeGreaterThan(0);
      expect(compared).toBeGreaterThanOrEqual(after.processes.filter((entry) => entry.start).length / 2);

      // This process's own two listeners, each in its family, in both native reads.
      const own = (snapshot: WindowsProcessSnapshot) => new Set(snapshot.listeners
        .filter((entry) => entry.pid === process.pid)
        .map((entry) => `${entry.port}/${entry.address.includes(':') ? 'ipv6' : 'ipv4'}`));
      for (const snapshot of [before, after]) {
        expect([...own(snapshot)]).toEqual(expect.arrayContaining([`${v4.port}/ipv4`, `${v6.port}/ipv6`]));
      }

      // Listeners as port and pid -- what every caller asks -- of pids every read lists. One the native reads
      // hold before and after the PowerShell query was up through it, so PowerShell lists it; one PowerShell
      // lists was up during it, so a native read around it holds it. Not by family: `Get-NetTCPConnection`
      // reports a System (pid 4) listener on every IPv4 and IPv6 address only as `::`, where the kernel's
      // table, as `netstat` prints it, also holds its `0.0.0.0` row (445, and http.sys's 80/5985/47001 on a
      // hosted runner).
      const listed = new Set(after.processes.map((entry) => entry.pid).filter((pid) => earlier.has(pid) && reported.has(pid)));
      const rows = (snapshot: WindowsProcessSnapshot) => new Set(snapshot.listeners
        .filter((entry) => listed.has(entry.pid))
        .map((entry) => `${entry.port}/${entry.pid}`));
      const [beforeRows, reportedRows, afterRows] = [rows(before), rows(powershell), rows(after)];
      const stood = [...beforeRows].filter((row) => afterRows.has(row));
      expect(stood).toContain(`${v4.port}/${process.pid}`);
      expect(stood).toContain(`${v6.port}/${process.pid}`);
      expect(stood.filter((row) => !reportedRows.has(row))).toEqual([]);
      expect([...reportedRows].filter((row) => !beforeRows.has(row) && !afterRows.has(row))).toEqual([]);
    } finally {
      v4.stop(true);
      v6.stop(true);
    }
  }, 60_000);
});
