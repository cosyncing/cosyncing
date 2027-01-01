import { safeStorage } from 'electron';
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { home } from './identity';
import { run } from './system';

// Where sign-ins are encrypted. Linux and Windows leave it to Chromium.
//
// A Mac ties a secret to the very program that saved it, unless Apple signed
// that program. Every update is another program, so the system asked for the
// login password again. Its own command-line tool stays the same one: it keeps
// our key, and the sign-ins are encrypted with that.
const mac = process.platform === 'darwin';
const mark = 'mac1:';
const tool = '/usr/bin/security';
const entry = ['-s', 'cosyncing desktop sign-ins', '-a', 'cosyncing'];
const missing = 44;
const locked = () => Error('Unlock OS credential storage.');

let key: Promise<Buffer> | undefined;
// A locked keychain asks for its password, so leave time to type one.
const read = () => new Promise<Buffer | undefined>((resolve, reject) => {
  execFile(tool, ['find-generic-password', ...entry, '-w'], { timeout: 120000 }, (error, stdout) => {
    if (error?.code === missing) return resolve(undefined);
    const found = Buffer.from(stdout.trim(), 'hex');
    // Anything else than "not there" must never lead to a second key.
    if (error || found.length !== 32) reject(locked());
    else resolve(found);
  });
});
function macKey(create: boolean) {
  key ??= (async () => {
    const found = await read();
    if (found) return found;
    if (!create) {
      key = undefined;
      throw locked();
    }
    // By stdin, so that no other program sees it among the arguments.
    await run(tool, ['-i'], AbortSignal.timeout(20000), { capture: true,
      input: ['add-generic-password', ...entry.map(text => `"${text}"`), '-w', randomBytes(32).toString('hex')].join(' ') + '\n' });
    const saved = await read();
    if (!saved) throw locked();
    return saved;
  })();
  // Several sign-ins are read in a row. One refusal answers for all of them.
  key.catch(() => setTimeout(() => { key = undefined; }, 3000));
  return key;
}

// Whether there is a credential store at all. Only Linux may have none. This
// must not open the store: an older sign-in on a Mac makes the system ask.
export const hasVault = () => process.platform !== 'linux' ||
  !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());

export async function vaultAvailable() {
  if (mac) return macKey(true).then(() => true, () => false);
  return hasVault() && await safeStorage.isAsyncEncryptionAvailable();
}

// Sign-ins of earlier versions on a Mac. Reading one asks a last time.
export const outdated = (sealed?: string) => mac && !!sealed && !sealed.startsWith(mark);

export async function seal(value: string) {
  if (!await vaultAvailable()) throw Error('Unlock OS credential storage or uncheck Remember.');
  if (!mac) return (await safeStorage.encryptStringAsync(value)).toString('base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await macKey(true), iv);
  const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return mark + Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64');
}

export async function unseal(sealed: string) {
  if (sealed.startsWith(mark)) {
    const data = Buffer.from(sealed.slice(mark.length), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', await macKey(false), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  }
  if (!hasVault() || !await safeStorage.isAsyncEncryptionAvailable()) throw locked();
  return (await safeStorage.decryptStringAsync(Buffer.from(sealed, 'base64'))).result;
}

// Chromium makes its key on Windows with the first secret and writes it to disk
// about ten seconds later. Until then a crash leaves a sign-in nobody can open,
// so the key is made when the app starts and a sign-in waits for it.
async function onDisk() {
  try { return !!JSON.parse(await readFile(join(home, 'Local State'), 'utf8')).os_crypt.encrypted_key; } catch { return false; }
}
let lasting: Promise<void> | undefined;
export function prepareVault() {
  if (process.platform !== 'win32') return Promise.resolve();
  return lasting ??= (async () => {
    if (await onDisk()) return;
    await safeStorage.encryptStringAsync('cosyncing');
    for (let tries = 0; tries < 60; tries++) {
      if (await onDisk()) return;
      await sleep(500);
    }
    // Saved with a delay again, as in earlier versions, is better than never.
    console.warn('The key for sign-ins is not on disk yet.');
  })().catch(() => { lasting = undefined; });
}
