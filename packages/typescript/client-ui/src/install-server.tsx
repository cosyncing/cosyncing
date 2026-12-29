import { useState } from 'react';
import { Check, ChevronRight, Circle, CircleAlert, HardDriveDownload, LoaderCircle } from 'lucide-react';
import type { Host, InstallProgress } from '@cosyncing/client-core';
import { Copy, Group } from './fields';
import { t, tr } from './i18n';

const steps = [
  ['download', 'Download from cosyncing.com'], ['files', 'Install the server'],
  ['setup', 'Start it and prepare the agents'], ['pair', 'Connect this app'],
] as const;

export function InstallServer({ local, progress }: { local: NonNullable<Host['localServer']>; progress?: InstallProgress }) {
  const [copied, copy] = useState(false);
  function start() { copy(false); void local.install(); }
  if (!progress) return <Group>
    <div className="setting"><HardDriveDownload/><Copy title={t('Set up this computer')}
      hint={t('Installs the cosyncing server, so you can follow the agents that run here from any device.')}/>
      <button className="primary" onClick={start}>{t('Set up')}</button></div>
    <div className="terms"><p>{t('The server runs in the background from then on. It may start and restart the shared agent programs, and stop those it started. Other running programs stay untouched.')}</p>
      <details className="older"><summary><ChevronRight/>{t('What runs')}</summary>
        <pre>{(document.documentElement.dataset.platform === 'win32' ? 'irm https://cosyncing.com/install-server.ps1 | iex' :
          'curl -fsSL https://cosyncing.com/install-server.sh | sh') + '\ncosy setup --yes --accept-managed-runtime-ownership\ncosy pair'}</pre>
        <p>{t('Setup also adds the cosyncing skill for your agents and, where it is supported, the Claude Code mod.')}</p></details></div>
  </Group>;
  const at = steps.findIndex(([step]) => step === progress.step);
  const { state } = progress;
  const over = state === 'failed' || state === 'stopped';
  const hint = state === 'stopped' ? t('Stopped') : state === 'failed' && progress.step === 'pair' ?
    t('Could not pair. Check the local server and unlock credential storage.') : progress.detail ?? (over ? t('This step did not finish.') : undefined);
  return <Group>
    <ol className="steps" role="status">{steps.map(([step, label], i) => {
      const done = i < at || i === at && state === 'done';
      return <li key={step} className={done ? 'done' : i === at ? state : undefined}>
        {done ? <Check/> : i !== at ? <Circle/> : over ? <CircleAlert/> : <LoaderCircle className="spin"/>}
        <Copy title={t(label)} hint={i === at && !done ? hint : undefined}/></li>;
    })}</ol>
    {over ? <div className="setting-actions"><button className="primary" onClick={start}>{tr('retry')}</button>
      {state === 'failed' && <button className="outline" onClick={() => void local.copyDetails().then(() => copy(true))}>
        {t(copied ? 'Details copied' : 'Copy details')}</button>}</div> :
      state === 'running' && progress.step !== 'setup' && <div className="setting-actions">
        <button className="outline" onClick={() => void local.cancel()}>{tr('cancel')}</button></div>}
  </Group>;
}
