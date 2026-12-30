import { app, dialog, safeStorage, type BrowserWindow } from 'electron';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { secret } from './secret-service';
import { output, powershell } from './system';

const bundle = 'com.cosyncing.client';

export async function database(window?: BrowserWindow) {
  if (window) {
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'], filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db'] }],
    });
    return result.filePaths[0];
  }
  const home = app.getPath('home');
  const support = join(app.getPath('appData'), bundle);
  const folders = process.platform === 'darwin' ? [
    support, join(home, 'Library/Containers', bundle, 'Data/Documents'), join(support, 'unmigrated'),
    // Without a configured documents folder, xdg-user-dir answers with the home folder.
  ] : [app.getPath('documents'), join(home, 'Documents'), home];
  for (const folder of new Set(folders)) {
    const path = join(folder, 'cosyncing_client.sqlite');
    if (await info(path)) return path;
  }
}

async function info(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

// Copy the main file and committed WAL together. A checkpoint, replacement or
// write during the copy invalidates the whole snapshot. SQLite rebuilds the
// shared-memory index in our private directory.
export async function snapshot<T>(path: string, automatic: boolean, read: (db: DatabaseSync) => T) {
  const suffixes = ['', '-wal', '-journal'];
  const stats = () => Promise.all(suffixes.map(s => info(path + s)));
  const before = await stats();
  if (before[2]?.size) throw Error('busy');
  if (!before[0]?.size || before.some(file => file && (!file.isFile() || file.size > 16n * 1024n ** 3n))) throw Error();
  const uid = process.getuid?.();
  if (automatic && uid !== undefined && before.some(file => file &&
      (file.uid !== BigInt(uid) || (file.mode & 0o002n)))) throw Error();
  if (automatic && process.platform === 'win32') await powershell(`
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($path in @($env:COSY_INPUT, ($env:COSY_INPUT + '-wal'))) {
      if ([IO.File]::Exists($path) -and [IO.File]::GetAccessControl($path).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { exit 1 }
    }
  `, path);
  const folder = await mkdtemp(join(app.getPath('userData'), 'import-'));
  try {
    if (process.platform === 'win32') await powershell(`
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $acl = [IO.Directory]::GetAccessControl($env:COSY_INPUT)
      $acl.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$sid)", 'Access')
      [IO.Directory]::SetAccessControl($env:COSY_INPUT, $acl)
    `, folder);
    const copy = join(folder, 'client.sqlite');
    for (const [i, suffix] of suffixes.entries()) if (before[i]?.size) {
      await pipeline(createReadStream(path + suffix, { end: Number(before[i]!.size) - 1 }),
        createWriteStream(copy + suffix, { mode: 0o600, flags: 'wx' }));
    }
    const after = await stats();
    if (before.some((file, i) => file?.dev !== after[i]?.dev || file?.ino !== after[i]?.ino ||
        file?.size !== after[i]?.size || file?.mtimeNs !== after[i]?.mtimeNs || file?.ctimeNs !== after[i]?.ctimeNs)) {
      throw Error('busy');
    }
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(copy, { readOnly: true, allowExtension: false, defensive: true });
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY');
      return read(db);
    } finally { db.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}

// flutter_secure_storage keeps one JSON map on Windows and Linux. On macOS
// each account is a separate login keychain decision.
export async function credentials(keys: Set<string>) {
  const result = new Map<string, string>();
  if (!keys.size) return result;
  if (process.platform === 'darwin') {
    for (const key of keys) {
      const value = await output('/usr/bin/security', ['find-generic-password',
        '-s', 'flutter_secure_storage_service', '-a', key, '-w']).catch(() => undefined);
      if (value) result.set(key, value);
    }
  } else {
    // The sign-ins are saved in this app's own vault next. Opening it asks
    // once to unlock the store that also holds the previous ones.
    if (process.platform === 'linux') await safeStorage.isAsyncEncryptionAvailable();
    const raw = process.platform === 'win32' ? await powershell(`
      Add-Type -AssemblyName System.Security
      $bytes = [IO.File]::ReadAllBytes($env:COSY_INPUT)
      $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
      [Console]::OpenStandardOutput().Write($plain, 0, $plain.Length)
    `, join(app.getPath('appData'), 'cosyncing/Cosyncing/flutter_secure_storage.dat')) :
      await secret({ account: bundle + '.secureStorage' });
    const values = JSON.parse(raw);
    for (const key of keys) if (typeof values[key] === 'string') result.set(key, values[key]);
  }
  return result;
}
