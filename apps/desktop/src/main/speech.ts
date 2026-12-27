import { execFile, spawn } from 'node:child_process';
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
function speechCommand(language: string, command: string) {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (process.platform !== 'win32' || !root || !['en', 'zh', 'ko', 'es', 'ja'].includes(language)) throw Error('Dictation unavailable.');
  return {
    executable: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    // PowerShell and SAPI resolve system modules, user language packs and
    // temporary files from these paths. Keep unrelated app secrets out.
    env: { SystemRoot: root, WINDIR: root, COSY_SPEECH_LANGUAGE: language,
      USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: process.env.TEMP, TMP: process.env.TMP, ProgramData: process.env.ProgramData,
      ProgramFiles: process.env.ProgramFiles, SystemDrive: process.env.SystemDrive,
      PATH: join(root, 'System32'), PSModulePath: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') },
  };
}
export async function speechAvailable(language: string) {
  const { executable, args, env } = speechCommand(language, findLanguage +
    "if ($null -eq $voice) { [Console]::WriteLine('missing') } else { [Console]::WriteLine('installed') }");
  return new Promise<boolean>((resolve, reject) => {
    execFile(executable, args, { env, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 4096 },
      (error, stdout) => {
        if (!error && stdout.trim() === 'installed') return resolve(true);
        if (!error && stdout.trim() === 'missing') return resolve(false);
        // Keep command text, stderr and user paths private.
        const stage = error?.code === 11 ? 'assembly' : error?.code === 12 ? 'recognizers' :
          error?.killed ? 'timeout' : error ? 'process' : 'output';
        reject(Error('Speech discovery failed (' + stage + ').'));
      });
  });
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
