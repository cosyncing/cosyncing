import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstallProgress } from '@cosyncing/client-core';
import { command, fixture, look, ready, type LocalServer } from './local-server';
import { run, windowsShell } from './system';

const windows = process.platform === 'win32';
const script = windows ? 'install-server.ps1' : 'install-server.sh';
const shell = ['-NoProfile', '-NonInteractive', '-Command'];
const lines: string[] = [];
export let current: InstallProgress | undefined;
let active: AbortController | undefined;

// Stopping "cosy setup" half-way would leave its recovery to the next run.
export const settingUp = () => current?.step === 'setup' && current.state === 'running';
export function cancel() {
  if (!settingUp()) active?.abort();
}

export function details() {
  if (current) return lines.join('\n') || current.step + ' ' + current.state;
}

// Ignore a sensitive line altogether. A label can be separated from the
// value by quotes, whitespace or terminal formatting.
function plain(raw: string) {
  const text = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim();
  if (/token|credential|secret|pass(?:word|wd|phrase)|bearer|auth(?:ori[sz]ation)?\b|cookie|(?:api|private|access).?key|pairing|cosyncing:|:\/\/|@|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)|[a-z0-9_+\/=-]{32,}/i.test(text)) return '';
  return text.slice(0, 512);
}

// The caller has shown what setup adds and what it may manage. Trying again
// continues with the step that did not finish.
export async function install(progress: (value?: InstallProgress) => void,
  pair: (server: LocalServer, signal: AbortSignal) => Promise<void>) {
  if (active) return;
  const controller = new AbortController();
  active = controller;
  const limit = (ms: number) => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]);
  let step: InstallProgress['step'] = 'download';
  let detail = '';
  let setupFailed = false;
  let reason = '';
  function report(state: InstallProgress['state']) {
    current = { step, state, detail: detail || undefined };
    progress(current);
  }
  function line(raw: string) {
    const text = plain(raw);
    // Keep the reason when the next line gives the diagnostic path.
    // Even a redacted failure still counts.
    if (step === 'setup' && /^\[(failed|failure|blocked|declined|cancelled|error)\]/.test(raw)) {
      setupFailed = true;
      if (text.startsWith('[failure] reason=')) reason = text.slice('[failure] reason='.length);
      else if (!reason && text && !text.startsWith('[failure]')) reason = text.replace(/^\[\w+\]\s*/, '');
    }
    if (!text) return;
    lines.push(text);
    if (lines.length > 200) lines.shift();
    detail = reason || text;
    report('running');
  }
  try {
    const retry = current?.step;
    if (retry !== 'pair' && retry !== 'setup') {
      // Something else set the computer up meanwhile. Let the page look again.
      if (!retry && !(await look()).canInstall) return progress();
      lines.length = 0;
      report('running');
      controller.signal.throwIfAborted();
      const download = limit(60000);
      const input = fixture ? await readFile(join(fixture, script), { encoding: 'utf8', signal: download }) :
        windows ? await run(windowsShell(), [...shell,
          // The bootstrapper sets TLS 1.2 for its downloads. Windows PowerShell may need it to fetch the script itself.
          "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
          "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; " +
          "Invoke-RestMethod -UseBasicParsing https://cosyncing.com/install-server.ps1"],
          download, { capture: true, line }) :
        await run('curl', ['--proto', '=https', '--tlsv1.2', '-fsSL', 'https://cosyncing.com/install-server.sh'],
          download, { capture: true, line });
      if (!input.trim()) throw Error();
      step = 'files';
      detail = '';
      report('running');
      const files = limit(600000);
      if (windows) await run(windowsShell(), [...shell,
        "$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; iex ([Console]::In.ReadToEnd())"],
        files, { input, line });
      else await run('/bin/sh', [], files, { input, line });
    }
    step = retry === 'pair' ? 'pair' : 'setup';
    detail = '';
    report('running');
    if (step === 'setup') {
      const cosy = await command(limit(600000), line);
      await cosy(['setup', '--yes', '--accept-managed-runtime-ownership']);
      if (setupFailed) {
        line('Setup reported failure but exited with code 0.');
        throw Error();
      }
    }
    // Verify the local listener before ticking setup, even on a zero exit.
    const signal = limit(60000);
    detail = '';
    const server = await command(signal, line).then(ready).catch(error => {
      if (controller.signal.aborted) throw error;
      step = 'setup';
      if (!detail) line('The local server did not become ready.');
      throw error;
    });
    step = 'pair';
    detail = '';
    report('running');
    await pair(server, signal);
    report('done');
    current = undefined;
    lines.length = 0;
  } catch { report(controller.signal.aborted ? 'stopped' : 'failed'); }
  finally { active = undefined; }
}
