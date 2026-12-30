import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstallProgress } from '@cosyncing/client-core';
import { command, fixture, look } from './local-server';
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
  pair: (signal: AbortSignal, line: (text: string) => void) => Promise<void>) {
  if (active) return;
  const controller = new AbortController();
  active = controller;
  const limit = (ms: number) => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]);
  let step: InstallProgress['step'] = 'download';
  let detail = '';
  function report(state: InstallProgress['state']) {
    current = { step, state, detail: detail || undefined };
    progress(current);
  }
  function line(raw: string) {
    const text = plain(raw);
    if (!text) return;
    lines.push(text);
    if (lines.length > 200) lines.shift();
    detail = text;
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
    if (retry !== 'pair') {
      step = 'setup';
      detail = '';
      report('running');
      const cosy = await command(limit(600000), line);
      await cosy(['setup', '--yes', '--accept-managed-runtime-ownership']);
    }
    step = 'pair';
    detail = '';
    report('running');
    await pair(limit(60000), line);
    report('done');
    current = undefined;
    lines.length = 0;
  } catch { report(controller.signal.aborted ? 'stopped' : 'failed'); }
  finally { active = undefined; }
}
