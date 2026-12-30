import { app, session } from 'electron';
import { createPublicKey, verify } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { AppRelease } from '@cosyncing/client-core';
import pem from '../../../../docs/release/release-public-key.txt' with { type: 'text' };
import { home } from './local-server';

// Both hold the same signed bytes. The mirror also answers where GitHub is slow or blocked.
const sources = ['https://dl.cosyncing.com/latest/', 'https://github.com/cosyncing/cosyncing/releases/latest/download/'];
const file = ({ win32: 'windows-x64-unsigned-Setup.exe', darwin: 'macos-arm64-unsigned.dmg' } as Record<string, string>)[process.platform] ??
  'linux-x64.tar.gz';
let latest: string | undefined;

// The pages' own session lets nothing out. This one also follows the system's proxy.
async function get(url: string, limit: number) {
  const response = await session.fromPartition('releases').fetch(url,
    { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body) throw Error();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > limit) throw Error();
    parts.push(part);
  }
  return Buffer.concat(parts);
}

const numbers = (version: string) => version.split('.').map(Number);
function newer(version: string, than: string) {
  const a = numbers(version), b = numbers(than);
  const i = a.findIndex((n, i) => n !== b[i]);
  return i >= 0 && a[i]! > b[i]!;
}

// The one-line installer records the app it placed. "cosy update" replaces that
// one, so a download would only add a second app beside it.
async function placedByInstaller() {
  try {
    const path = /^path=(.+)$/m.exec(await readFile(join(home, 'client-receipt'), 'utf8'))![1]!.trim();
    return (await realpath(process.execPath)).startsWith(await realpath(path) + sep);
  } catch { return false; }
}

export async function checkRelease(): Promise<AppRelease> {
  let found: string | undefined;
  for (const source of sources) {
    try {
      const manifest = await get(source + 'release-manifest.json', 256 * 1024);
      const signature = await get(source + 'release-manifest.json.sig', 64);
      if (!verify(null, manifest, createPublicKey(pem), signature)) continue;
      const { version } = JSON.parse(manifest.toString('utf8'));
      if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) continue;
      found = version;
      break;
    } catch { /* Ask the other one. */ }
  }
  if (!found) throw Error('Could not check for updates');
  latest = newer(found, app.getVersion()) ? found : undefined;
  return { latest, managed: await placedByInstaller() };
}

export const downloadPage = () => latest &&
  `https://github.com/cosyncing/cosyncing/releases/download/client-v${latest}/cosyncing-client-${latest}-${file}`;
