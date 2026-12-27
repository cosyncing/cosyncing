import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow } from 'electron';

// Windows PowerShell ships with .NET Framework's local SAPI recognizer.
// No command text, file path or transcript is accepted from the renderer.
const recognize = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$engineType = [System.Speech.Recognition.SpeechRecognitionEngine]
$language = $env:COSY_SPEECH_LANGUAGE
$voice = $engineType::InstalledRecognizers() | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $language } | Select-Object -First 1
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
export function stopCapture(sender: number, key?: string) {
  if (capture?.sender === sender && (key === undefined || capture.key === key)) capture.abort();
}
export async function dictate(window: BrowserWindow, key: string, language: string) {
  if (process.platform !== 'win32' || !window.isFocused() || !process.env.SystemRoot || capture ||
      !/^[a-f0-9-]{36}$/.test(key) || !['en', 'zh', 'ko', 'es', 'ja'].includes(language)) throw Error('Dictation unavailable.');
  const sender = window.webContents.id;
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', recognize], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, COSY_SPEECH_LANGUAGE: language },
  });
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
