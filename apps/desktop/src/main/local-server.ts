import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { originOf } from '@cosyncing/broker-client';
import { parseQrPairingPayload } from '@cosyncing/crypto';
import { output, powershell } from './system';
import { redeem } from './pairing';

const override = process.env.COSYNCING_HOME?.trim();
const home = override && isAbsolute(override) ? override : join(homedir(), '.cosyncing');
const pending = join(home, 'client-pairing.json');
const windows = process.platform === 'win32';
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

async function privatePath(path: string, directory: boolean) {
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
    `, path);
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
async function ready(command: Command) {
  const report = JSON.parse(await command(['status', '--json', '--readiness']));
  if (report.product !== 'cosyncing' || report.listener?.ready !== true) throw Error();
  return { origin: listener(report.listener.url), command };
}

export async function installed() {
  try {
    await privatePath(home, true);
    const cosy = join(home, 'bin', windows ? 'cosy.cmd' : 'cosy');
    if (windows) await privatePath(cosy, false);
    return await ready(args => windows ? powershell('& $env:COSY_INPUT ' + args.join(' '), cosy) : output(cosy, args));
  } catch { /* A Windows loopback listener can also belong to WSL. */ }
  if (!windows) return;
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
      '-c', 'exec "$HOME/.cosyncing/bin/cosy" "$@"', 'cosy', ...args])).catch(() => undefined);
    if (server?.origin === 'http://127.0.0.1:7734') return server;
  }
}

export async function pairLocal(save: Save) {
  const server = await installed();
  if (!server) throw Error();
  const raw = await server.command(['pair', '--json', '--broker-url', server.origin]);
  const { origin, qr } = offer(raw, server.origin);
  await save(await redeem(origin, qr));
}
