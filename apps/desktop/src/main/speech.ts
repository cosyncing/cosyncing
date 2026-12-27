import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow } from 'electron';

// Windows PowerShell ships with .NET Framework's local SAPI recognizer.
// No command text, file path or transcript is accepted from the renderer.
const findLanguage = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$engineType = [System.Speech.Recognition.SpeechRecognitionEngine]
$language = $env:COSY_SPEECH_LANGUAGE
$voice = $engineType::InstalledRecognizers() | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $language } | Select-Object -First 1
`;
const recognize = findLanguage + `
if (!$voice) { exit 2 }
$recognizer = $engineType::new($voice)
try {
  $recognizer.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
  $recognizer.SetInputToDefaultAudioDevice()
  Register-ObjectEvent $recognizer AudioLevelUpdated -SourceIdentifier level
  Register-ObjectEvent $recognizer RecognizeCompleted -SourceIdentifier done
  $recognizer.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Single)
  while ($true) {
    $event = Wait-Event -Timeout 1
    if (!$event) { continue }
    Remove-Event -EventIdentifier $event.EventIdentifier
    if ($event.SourceIdentifier -eq 'done') {
      if ($event.SourceEventArgs.Error) { exit 3 }
      [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{ text = [string]$event.SourceEventArgs.Result.Text }))
      break
    }
    [Console]::WriteLine([int]$event.SourceEventArgs.AudioLevel)
  }
} finally {
  $recognizer.Dispose()
}
`;

let capture: { sender: number; key: string; abort(): void } | undefined;
function speechCommand(language: string, command: string) {
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || !root || !['en', 'zh', 'ko', 'es', 'ja'].includes(language)) throw Error('Dictation unavailable.');
  return {
    executable: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    env: { SystemRoot: root, WINDIR: root, COSY_SPEECH_LANGUAGE: language },
  };
}
export async function speechAvailable(language: string) {
  const { executable, args, env } = speechCommand(language, findLanguage + '[Console]::WriteLine([bool]$voice)');
  try {
    const { stdout } = await promisify(execFile)(executable, args, { env, windowsHide: true, timeout: 8000, maxBuffer: 4096 });
    if (stdout.trim() === 'True') return true;
    if (stdout.trim() === 'False') return false;
  } catch { /* Do not forward process details to the renderer. */ }
  throw Error('Could not check installed speech recognition.');
}
export function stopCapture(sender: number, key?: string) {
  if (capture?.sender === sender && (key === undefined || capture.key === key)) capture.abort();
}
export async function dictate(window: BrowserWindow, key: string, language: string) {
  if (!window.isFocused() || capture || !/^[a-f0-9-]{36}$/.test(key)) throw Error('Dictation unavailable.');
  const sender = window.webContents.id;
  const { executable, args, env } = speechCommand(language, recognize);
  const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env });
  const lines = createInterface({ input: child.stdout });
  let transcript = '';
  let cancelled = false;
  const abort = () => { cancelled = true; child.kill(); };
  capture = { sender, key, abort };
  const timeout = setTimeout(() => child.kill(), 25000);
  try {
    lines.on('line', line => {
      if (cancelled || window.isDestroyed() || !window.isFocused()) return;
      try {
        const value = JSON.parse(line);
        if (Number.isInteger(value) && value >= 0 && value <= 100) window.webContents.send('level-' + key, value);
        else if (typeof value?.text === 'string') transcript = value.text.trim().slice(0, 4096);
      } catch { /* Discard unrecognized output. */ }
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
