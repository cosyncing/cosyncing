import { formatMessage, msg, t, tr } from './i18n';
import { useEffect, useState } from 'react';
import { Check, ChevronRight, Copy as Duplicate, Download } from 'lucide-react';
import { isUpdateJobTerminal, type UpdateAcknowledgement, type UpdateCheckResponse, type UpdateInventory,
  type UpdateJob, type UpdatePlan } from '@cosyncing/protocol';
import { type Account, type AppRelease, type Host, errorText, newId } from '@cosyncing/client-core';
import { Resource, load, save, useAnswers } from './common';
import { Copy, Group } from './fields';
import { serverName, type Names } from './servers';
import { fail as report } from './toasts';

const phases: Record<UpdateJob['phase'], string> = {
  accepted: msg('updatesPreparing'), preparing: msg('updatesPreparing'), ready: msg('updatesReady'), applying: msg('updatesApplying'),
  verifying: msg('updatesVerifying'), succeeded: msg('updatesSucceeded'), failed: msg('updatesFailed'), rolled_back: msg('updatesRolledBack'),
  needs_attention: msg('updatesNeedsAttention'), cancelled: msg('sessionTurnStatusCancelled'),
};

export function ServerUpdates({ account, host, name: hostName, title }: { account: Account; host: Host; name: string; title?: string }) {
  const local = account.id + ':prepared';
  const cache = useAnswers(account);
  const [inventory, show] = useState(cache.get('updates') as UpdateInventory | undefined);
  useEffect(() => { if (inventory) cache.set('updates', inventory); }, [inventory]);
  const [check, checked] = useState<UpdateCheckResponse>();
  const [plan, review] = useState<UpdatePlan>();
  const [accepted, acknowledge] = useState<UpdateAcknowledgement[]>([]);
  const [job, setJob] = useState<UpdateJob>();
  const [pending, busy] = useState(false);
  const [error, fail] = useState('');
  const [history, expand] = useState(false);
  const broker = inventory?.components.find(c => c.component === 'broker');
  const release = check?.components.find(c => c.component === 'broker')?.available;
  const changed = t('The server or its update plan changed. Check for updates again.');
  async function run(action: () => Promise<void>) {
    if (pending) return;
    busy(true); fail('');
    try { await action(); } catch (e) {
      const reason = errorText(e);
      // Servers from before in-app updates do not have the route at all.
      fail(/\(404\)|^not found/i.test(reason) ? tr('updatesLegacy') : reason);
    } finally { busy(false); }
  }
  async function refresh() {
    review(undefined); checked(undefined); setJob(undefined); acknowledge([]);
    const api = host.client(account.id);
    const { inventory } = await api.request('updates', true);
    show(inventory);
    const active = inventory.components.find(c => c.component === 'broker')?.activeJobId;
    if (active) {
      const result = await api.request('updateJob', active);
      if (result.job.installationId !== inventory.installationId) throw Error(changed);
      setJob(result.job);
    }
    if (inventory.components.some(c => c.component === 'broker' && c.canCheck)) {
      checked((await api.request('checkUpdates', null)).check);
    }
  }
  async function requestPlan(acknowledgements: UpdateAcknowledgement[]) {
    if (!broker || !inventory || !release?.releaseId) throw Error(changed);
    const { plan } = await host.client(account.id).request('updatePlan', {
      expected: broker.running, releaseId: release.releaseId, acknowledgements,
    });
    if (plan.installationId !== inventory.installationId || plan.installationGeneration !== inventory.installationGeneration ||
        plan.releaseId !== release.releaseId || plan.components.length !== 1 || plan.components[0]?.component !== 'broker' ||
        plan.components[0].to.version !== release.version || plan.components[0].from.version !== broker.running.version ||
        !(Date.parse(plan.expiresAt) > Date.now())) throw Error(changed);
    return plan;
  }
  async function prepare() {
    if (!plan) return;
    const updated = await requestPlan(accepted);
    if (updated.blockers.length || updated.outstandingAcknowledgements.length ||
        updated.requiredAcknowledgements.some(item => !accepted.includes(item))) throw Error(changed);
    const { job } = await host.client(account.id).request('prepareUpdate', { planId: updated.planId, idempotencyKey: newId() });
    if (job.installationId !== updated.installationId || job.planId !== updated.planId ||
        job.releaseId !== updated.releaseId || job.installationGeneration !== updated.installationGeneration) throw Error(changed);
    save(local, { job: job.jobId, key: newId() });
    setJob(job); review(undefined);
    const result = await host.client(account.id).request('updates', false);
    if (result.inventory.installationId === updated.installationId) show(result.inventory);
  }
  const prepared = load(local, { job: '', key: '' });
  async function operate(action: 'apply' | 'cancel' | 'status') {
    if (!job) return;
    const api = host.client(account.id);
    if (action !== 'status' && !confirm(action === 'apply' ?
        formatMessage('Apply {release} to {server}? This can interrupt work and disconnect clients.',
          { release: job.releaseId, server: hostName }) :
        formatMessage('Cancel the update on {server}?', { server: hostName }))) return;
    const result = action === 'status' ? await api.request('updateJob', job.jobId) :
      action === 'apply' ? await api.request('applyUpdate', { id: job.jobId, idempotencyKey: prepared.key }) :
        await api.request('cancelUpdate', job.jobId);
    if (result.job.jobId !== job.jobId || result.job.installationId !== job.installationId ||
        result.job.releaseId !== job.releaseId || result.job.sequence < job.sequence) throw Error(changed);
    setJob(result.job);
  }
  useEffect(() => { void run(refresh); }, []);
  const state = job ? tr(phases[job.phase]) : check?.status === 'update-available' ? tr('updatesAvailableBadge') + ' · ' + (release?.version ?? '') :
    check?.status === 'current' ? tr('updatesCurrent') : check ? tr('updatesCheckFailed') : '';
  return <Group title={title ?? tr('updatesTitle')}>
    <div className="setting"><Copy title={broker ? tr('settingsBrokerVersionTitle', { version: broker.running.version ?? tr('settingsBrokerVersionUnknown') }) : tr('updatesTitle')}
        hint={state || (pending ? tr('connectionCheckingTitle') : undefined)}/>
      <button className="outline" disabled={pending} onClick={() => run(refresh)}>{t('Check for updates')}</button></div>
    {error && <div role="alert" className="refresh-error">{error}<button onClick={() => run(refresh)}>{t('Retry')}</button></div>}
    {broker && inventory && <>
      {!pending && !error && (inventory.busy.activeTurns > 0 || inventory.busy.pendingApprovals > 0) &&
        <p className="hint">{inventory.busy.activeTurns} {t('active turns')} · {inventory.busy.pendingApprovals} {t('pending decisions')}</p>}
      {broker.blockers.map((b, i) => <p className="hint" key={i}>{b.detail} {b.guidance}</p>)}
      {!job && !plan && broker.canPlan && check?.status === 'update-available' && release?.releaseId && release.version && <div className="setting-actions">
        <button className="primary" disabled={pending} onClick={() => run(async () => { acknowledge([]); review(await requestPlan([])); })}>{t('Review broker update')}</button></div>}
      {plan && <div className="setting-form"><strong>{broker.running.version} → {release?.version}</strong>
        <p>{plan.compatibility?.final.reason}</p>
        {plan.blockers.map((b, i) => <p key={i}>{b.detail} {b.guidance}</p>)}
        {plan.requiredAcknowledgements.map(item => <label key={item}><input type="checkbox" checked={accepted.includes(item)}
          onChange={e => acknowledge(e.target.checked ? [...accepted, item] : accepted.filter(a => a !== item))}/>
          {t('I understand')} · {item.replaceAll('-', ' ')}</label>)}
        <button className="primary" disabled={pending || !!plan.blockers.length || !plan.requiredAcknowledgements.every(a => accepted.includes(a))}
          onClick={() => run(prepare)}>{t('Prepare update')}</button></div>}
      {job && <div className="setting"><Copy title={job.releaseId} hint={tr(phases[job.phase])}/>
        <button disabled={pending} onClick={() => run(() => operate('status'))}>{t('Refresh status')}</button>
        {broker.canCancel && !isUpdateJobTerminal(job.phase) &&
          <button disabled={pending} onClick={() => run(() => operate('cancel'))}>{t('Cancel update')}</button>}
        {broker.canApply && job.phase === 'ready' && prepared.job === job.jobId && prepared.key &&
          <button className="primary" disabled={pending} onClick={() => run(() => operate('apply'))}>{t('Apply broker update')}</button>}</div>}
    </>}
    <details className="more-rows" onToggle={e => expand(e.currentTarget.open)}><summary>{t('Update history')}<ChevronRight/></summary>
      {history && <Resource name="updateHistory" server={account} query={() => host.client(account.id).request('updateHistory', null)}>{({ history }) =>
        history.length ? history.map(h => <p className="hint" key={h.jobId}>{h.releaseId} · {h.result} · {new Date(h.finishedAt).toLocaleString(document.documentElement.lang)}</p>) :
          <p className="hint">{t('No past updates.')}</p>}</Resource>}</details>
  </Group>;
}
const command = 'cosy update';
function ThisApp({ release }: { release: NonNullable<Host['release']> }) {
  const [found, set] = useState<AppRelease | 'failed'>();
  const [copied, mark] = useState(false);
  function look() {
    set(undefined);
    release.check().then(set, () => set('failed'));
  }
  useEffect(look, []);
  const next = found && found !== 'failed' && found.latest;
  return <Group title={tr('updatesThisApp')}>
    <div className="setting"><Copy title={'cosyncing ' + release.version} hint={!found ? tr('connectionCheckingTitle') :
        found === 'failed' ? tr('updatesCheckFailed') : next ? tr('updatesAvailableBadge') + ' · ' + next : tr('updatesCurrent')}/>
      <button className="outline" disabled={!found} onClick={look}>{t('Check for updates')}</button></div>
    {next && (found.managed ? <div className="setting"><Copy title={tr('updatesInstalledWithServer')}/>
      <code>{command}</code><button className="outline" title={t('Copy')} onClick={() =>
        navigator.clipboard.writeText(command).then(() => mark(true), e => report(errorText(e)))}>{copied ? <Check/> : <Duplicate/>}</button></div> :
      <div className="setting"><Copy title={tr('updatesDownloadNotice')}/>
        <button className="primary" onClick={release.download}><Download/>{tr('updatesDownload')}</button></div>)}
  </Group>;
}
export function Updates({ host, accounts, names }: { host: Host; accounts: Account[]; names: Names }) {
  return <><h2>{t('Updates')}</h2>
    {host.release && <ThisApp release={host.release}/>}
    {accounts.map(account => <ServerUpdates host={host} account={account} name={serverName(account, names)} title={serverName(account, names)} key={account.id}/>)}</>;
}
