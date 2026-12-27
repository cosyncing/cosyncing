import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow } from 'electron';

// Windows PowerShell ships with .NET Framework's local SAPI recognizer.
// No command text, file path or transcript is accepted from the renderer.
const findLanguage = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { Add-Type -AssemblyName System.Speech } catch { exit 11 }
try {
  $voice = $null
  foreach ($candidate in [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()) {
    if ($candidate.Culture.TwoLetterISOLanguageName -eq $env:COSY_SPEECH_LANGUAGE) {
      $voice = $candidate
      break
    }
  }
} catch { exit 12 }
`;
const recognize = findLanguage + `
if (!$voice) { exit 2 }
$recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::new($voice)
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
function startSpeech(language: string, command: string) {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (process.platform !== 'win32' || !root || !['en', 'zh', 'ko', 'es', 'ja'].includes(language)) throw Error('Dictation unavailable.');
  const executable = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
  return spawn(executable, args, {
    // PowerShell can wait for end-of-input even with a complete command.
    // Both discovery and recognition have no input channel.
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    // PowerShell and SAPI resolve system modules, user language packs and
    // temporary files from these paths. Keep unrelated app secrets out.
    env: { SystemRoot: root, WINDIR: root, COSY_SPEECH_LANGUAGE: language,
      USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: process.env.TEMP, TMP: process.env.TMP, ProgramData: process.env.ProgramData,
      ProgramFiles: process.env.ProgramFiles, SystemDrive: process.env.SystemDrive,
      PATH: join(root, 'System32'), PSModulePath: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') },
  });
}
export async function speechAvailable(language: string) {
  const child = startSpeech(language, findLanguage +
    "if ($null -eq $voice) { [Console]::WriteLine('missing') } else { [Console]::WriteLine('installed') }");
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
    const stage = status === 11 ? 'assembly' : status === 12 ? 'recognizers' :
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
  const child = startSpeech(language, recognize);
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
