import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { app, type BrowserWindow } from 'electron';

let capture: { sender: number; key: string; abort(): void } | undefined;
function startSpeech(language: string, operation: 'check' | 'dictate') {
  if (process.platform !== 'win32' || !['en', 'zh', 'ko', 'es', 'ja'].includes(language)) throw Error('Dictation unavailable.');
  return spawn(join(app.getAppPath(), 'dist', 'Speech.exe'), [operation, language], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}
export async function speechAvailable(language: string) {
  const child = startSpeech(language, 'check');
  let output = '';
  const timeout = setTimeout(() => child.kill(), 8000);
  try {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output = (output + chunk).slice(0, 256); });
    const status = await new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    if (status === 0 && output.trim() === 'installed') return true;
    if (status === 0 && output.trim() === 'missing') return false;
    const stage = status === 12 ? 'recognizers' :
      child.killed ? 'timeout' : status !== 0 ? 'process' : 'output';
    throw Error('Speech discovery failed (' + stage + ').');
  } finally { clearTimeout(timeout); }
}
export function stopCapture(sender: number, key?: string) {
  if (capture?.sender === sender && (key === undefined || capture.key === key)) capture.abort();
}
export async function dictate(window: BrowserWindow, key: string, language: string) {
  if (!window.isFocused() || capture || !/^[a-f0-9-]{36}$/.test(key)) throw Error('Dictation unavailable.');
  const sender = window.webContents.id;
  const child = startSpeech(language, 'dictate');
  const lines = createInterface({ input: child.stdout });
  let transcript = '';
  let cancelled = false;
  const abort = () => { cancelled = true; child.kill(); };
  capture = { sender, key, abort };
  const timeout = setTimeout(() => child.kill(), 25000);
  try {
    lines.on('line', line => {
      if (cancelled || window.isDestroyed() || !window.isFocused()) return;
      const value = Number(line);
      if (Number.isInteger(value) && value >= 0 && value <= 100) window.webContents.send('level-' + key, value);
      else if (line.startsWith('text ')) transcript = Buffer.from(line.slice(5), 'base64').toString('utf8').trim().slice(0, 4096);
    });
    const status = await new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    if (cancelled || window.isDestroyed() || !window.isFocused()) return '';
    if (status !== 0) throw Error('Dictation unavailable.');
    return transcript;
  } finally { clearTimeout(timeout); lines.close(); capture = undefined; }
}
