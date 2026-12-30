import { app } from 'electron';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { originOf } from '@cosyncing/broker-client';
import { parseQrPairingPayload } from '@cosyncing/crypto';
import { output, powershell, run, windowsShell } from './system';
import { redeem } from './pairing';

// The fixture is both the download directory and the isolated launcher home.
export const fixture = app.isPackaged ? undefined : process.env.COSYNCING_TEST_INSTALLER;
if (fixture && (!isAbsolute(fixture) || fixture !== process.env.COSYNCING_HOME)) throw Error('Invalid test home.');
const override = process.env.COSYNCING_HOME?.trim();
export const home = override && isAbsolute(override) ? override : join(homedir(), '.cosyncing');
const pending = join(home, 'client-pairing.json');
const windows = process.platform === 'win32';
const bin = join(home, 'bin', windows ? 'cosy.cmd' : 'cosy');
const launcher = windows ? bin : join(home, 'shell-bin/cosy');

type Save = (access: Awaited<ReturnType<typeof redeem>>) => Promise<void>;

function listener(url: string) {
  const origin = originOf(url);
  if (!/^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) throw Error();
  return origin;
}

function offer(raw: string, expected?: string) {
  const { schemaVersion, brokerUrl, expiresAt, qr } = JSON.parse(raw);
  const origin = listener(brokerUrl);
  const left = Date.parse(expiresAt) - Date.now();
  if (schemaVersion !== 1 || expected && expected !== origin || !(left > 0 && left <= 305000)) throw Error();
  const payload = parseQrPairingPayload(qr);
  if (payload.version !== 3 || payload.transport.kind !== 'broker-url' ||
      !payload.transport.url || originOf(payload.transport.url) !== origin) throw Error();
  return { origin, qr };
}

async function privatePath(path: string, directory: boolean, signal?: AbortSignal) {
  const file = await lstat(path);
  if (directory ? !file.isDirectory() : !file.isFile() || file.nlink !== 1) throw Error();
  if (windows) {
    await powershell(`
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $type = [Security.Principal.SecurityIdentifier]
      $acl = if ([IO.Directory]::Exists($env:COSY_INPUT)) {
        [IO.Directory]::GetAccessControl($env:COSY_INPUT)
      } else { [IO.File]::GetAccessControl($env:COSY_INPUT) }
      if ($acl.GetOwner($type).Value -ne $sid -or !$acl.AreAccessRulesProtected) { exit 1 }
      $allowed = $false
      foreach ($rule in $acl.GetAccessRules($true,$true,$type)) {
        if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
            $rule.IdentityReference.Value -notin @($sid,'S-1-5-18','S-1-5-32-544')) { exit 1 }
        if ($rule.IdentityReference.Value -eq $sid) { $allowed = $true }
      }
      if (!$allowed) { exit 1 }
    `, path, signal);
  } else if (file.uid !== process.getuid!() || (file.mode & 0o077)) throw Error();
  return file;
}

export async function receive(ready: () => Promise<void>, save: Save) {
  try {
    const file = await lstat(pending);
    const age = Date.now() - file.mtimeMs;
    if (age < -5000 || age > 300000 || file.size > 32768 || !file.size) return;
    await privatePath(home, true);
    await privatePath(pending, false);
    const raw = await readFile(pending, 'utf8');
    const { origin, qr } = offer(raw);
    await ready();
    const response = await fetch(origin + '/api/health', { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000) });
    const health = await response.json() as { ok: boolean; product: string };
    if (!response.ok || !health.ok || health.product !== 'cosyncing') return;
    // Race Flutter's rename to .claimed. Only the winner can redeem.
    // Never replay an ambiguous acceptance after a crash.
    const latest = await lstat(pending);
    if (file.ino !== latest.ino || file.mtimeMs !== latest.mtimeMs) return;
    const claim = pending + '.desktop-' + randomUUID();
    await rename(pending, claim);
    try {
      const current = await privatePath(claim, false);
      if (file.ino !== current.ino || file.dev !== current.dev || file.mtimeMs !== current.mtimeMs) return;
      offer(raw, origin);
      await save(await redeem(origin, qr));
    } finally { await unlink(claim); }
  } catch { /* A lost race or unavailable keyring must not prevent startup. */ }
}

export function watchInstaller(receiveOffer: () => void) {
  let watcher: FSWatcher | undefined;
  function listen(folder: string) {
    watcher?.close();
    try {
      watcher = watch(folder, { persistent: false }, (_event, name) => {
        if (folder !== home) {
          if (name && name !== basename(home)) return;
          listen(home);
        } else if (name && name !== basename(pending)) return;
        receiveOffer();
      });
      watcher.on('error', () => watcher?.close());
    } catch {
      if (folder === home) listen(dirname(home));
    }
  }
  listen(home);
}

type Command = (args: string[]) => Promise<string>;
export type LocalServer = { origin: string; command: Command };
export async function ready(command: Command): Promise<LocalServer> {
  const report = JSON.parse(await command(['status', '--json', '--readiness']));
  if (report.product !== 'cosyncing' || report.listener?.ready !== true) throw Error();
  return { origin: listener(report.listener.url), command };
}

// Setup has finished here before. Files alone, placed by the installer or by an
// attempt that was stopped, can still be set up.
async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

export async function look() {
  const found = !!await installed();
  const supported = windows ? process.arch === 'x64' && !app.runningUnderARM64Translation :
    process.platform === 'darwin' ? process.arch === 'arm64' :
    process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
  const files = ['install-state.json', 'setup-state.json'].map(name => join(home, name));
  return { found, canInstall: supported && !found && !(await Promise.all(files.map(present))).some(Boolean) };
}

export async function command(signal: AbortSignal, line?: (text: string) => void): Promise<Command> {
  await privatePath(home, true, signal);
  const cosy = await present(launcher) ? launcher : bin;
  if (windows || cosy !== bin) await privatePath(cosy, false, signal);
  return args => {
    const capture = args[0] !== 'setup';
    if (!windows) return run(cosy, args, signal, { capture, line });
    return run(windowsShell(), ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $params = ConvertFrom-Json $env:COSY_ARGS; & $env:COSY_INPUT @params; exit $LASTEXITCODE"],
      signal, { capture, line, env: { ...process.env, COSY_INPUT: cosy, COSY_ARGS: JSON.stringify(args) } });
  };
}

async function installed() {
  try {
    return await ready(await command(AbortSignal.timeout(20000)));
  } catch { /* A Windows loopback listener can also belong to WSL. */ }
  if (!windows || fixture) return;
  const wsl = join(process.env.SystemRoot!, 'System32/wsl.exe');
  const relay = await powershell(`
    Get-NetTCPConnection -LocalPort 7734 -State Listen | ForEach-Object {
      if ((Get-Process -Id $_.OwningProcess).Name -in @('wslrelay','wslservice')) { 'relay' }
    }`, '').catch(() => '');
  if (!relay) return;
  const running = await output(wsl, ['--list', '--running', '--quiet']).catch(() => '');
  for (const distro of running.replaceAll('\0', '').split(/\r?\n/)) {
    if (!/^[\w.-]+$/.test(distro)) continue;
    const server = await ready(args => output(wsl, ['--distribution', distro, '--exec', '/bin/sh',
      '-c', 'cd "$HOME/.cosyncing" || exit 1; if [ -x shell-bin/cosy ]; then exec shell-bin/cosy "$@"; fi; exec bin/cosy "$@"', 'cosy', ...args])).catch(() => undefined);
    if (server?.origin === 'http://127.0.0.1:7734') return server;
  }
}

export async function pairLocal(save: Save, local?: LocalServer, signal?: AbortSignal) {
  const server = local ?? await installed();
  if (!server) throw Error();
  const raw = await server.command(['pair', '--json', '--broker-url', server.origin]);
  const { origin, qr } = offer(raw, server.origin);
  const access = await redeem(origin, qr, undefined, signal);
  signal?.throwIfAborted();
  await save(access);
}
