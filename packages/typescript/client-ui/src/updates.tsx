import { formatMessage, t } from './i18n';
import { useState } from 'react';
import { isUpdateJobTerminal, type UpdateAcknowledgement, type UpdateCheckResponse, type UpdateInventory,
  type UpdateJob, type UpdatePlan } from '@cosyncing/protocol';
import { type Account, type Host, errorText, newId } from '@cosyncing/client-core';
import { Resource, load, save } from './common';

function ServerUpdates({ account, host }: { account: Account; host: Host }) {
  const local = account.id + ':prepared';
  const [inventory, show] = useState<UpdateInventory>();
  const [check, checked] = useState<UpdateCheckResponse>();
  const [plan, review] = useState<UpdatePlan>();
  const [accepted, acknowledge] = useState<UpdateAcknowledgement[]>([]);
  const [job, setJob] = useState<UpdateJob>();
  const [pending, busy] = useState(false);
  const [error, fail] = useState('');
  const [history, expand] = useState(false);
  const broker = inventory?.components.find(c => c.component === 'broker');
  const release = check?.components.find(c => c.component === 'broker')?.available;
  const hostName = new URL(account.origin).host;
  const changed = t('The server or its update plan changed. Check for updates again.');
  async function run(action: () => Promise<void>) {
    if (pending) return;
    busy(true); fail('');
    try { await action(); } catch (e) { fail(errorText(e)); } finally { busy(false); }
  }
  async function refresh() {
    review(undefined); checked(undefined); show(undefined); setJob(undefined); acknowledge([]);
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
  return <section><h3>{account.origin}</h3>
    <div className="bar"><button disabled={pending} onClick={() => run(refresh)}>{t('Check for updates')}</button>
      <button onClick={() => expand(!history)}>{t('Update history')}</button></div>
    {history && <Resource query={() => host.client(account.id).request('updateHistory', null)}>{({ history }) =>
      history.length ? history.map(h => <p key={h.jobId}>{h.releaseId} · {h.result} · {new Date(h.finishedAt).toLocaleString()}</p>) :
        <p>{t('No past updates.')}</p>}</Resource>}
    {error && <p role="alert">{error}</p>}
    {pending && <p role="status">{t('Waiting for')} {hostName}…</p>}
    {broker && inventory && <>
      <p>{t('Running')} {broker.running.version ?? 'unknown'} · {broker.platform} · {broker.ownership}</p>
      <p>{inventory.busy.activeTurns} {t('active turns')} · {inventory.busy.pendingApprovals} {t('pending decisions')}</p>
      {broker.blockers.map((b, i) => <p key={i}>{b.detail} {b.guidance}</p>)}
      {check && <p>{check.status} {release?.version} · {check.detailCode}</p>}
      {!job && broker.canPlan && check?.status === 'update-available' && release?.releaseId && release.version &&
        <button disabled={pending} onClick={() => run(async () => { acknowledge([]); review(await requestPlan([])); })}>{t('Review broker update')}</button>}
      {plan && <section><strong>{broker.running.version} → {release?.version}</strong>
        <p>{plan.compatibility?.final.reason}</p>
        {plan.blockers.map((b, i) => <p key={i}>{b.detail} {b.guidance}</p>)}
        {plan.requiredAcknowledgements.map(item => <label key={item}><input type="checkbox" checked={accepted.includes(item)}
          onChange={e => acknowledge(e.target.checked ? [...accepted, item] : accepted.filter(a => a !== item))}/>
          {t('I understand')} · {item.replaceAll('-', ' ')}</label>)}
        <button disabled={pending || !!plan.blockers.length || !plan.requiredAcknowledgements.every(a => accepted.includes(a))}
          onClick={() => run(prepare)}>{t('Prepare update')}</button></section>}
      {job && <section><p>{job.releaseId} · {job.phase} · {job.events.at(-1)?.detailCode}</p>
        <div className="bar"><button disabled={pending} onClick={() => run(() => operate('status'))}>{t('Refresh status')}</button>
          {broker.canCancel && !isUpdateJobTerminal(job.phase) &&
            <button disabled={pending} onClick={() => run(() => operate('cancel'))}>{t('Cancel update')}</button>}
          {broker.canApply && job.phase === 'ready' && prepared.job === job.jobId && prepared.key &&
            <button disabled={pending} onClick={() => run(() => operate('apply'))}>{t('Apply broker update')}</button>}</div></section>}
    </>}
  </section>;
}
export function Updates({ host, accounts }: { host: Host; accounts: Account[] }) {
  return <><h2>{t('Updates')}</h2><p>{t('This source preview has no application updater. Each server manages its own installation.')}</p>
    {accounts.map(account => <ServerUpdates host={host} account={account} key={account.id}/>)}</>;
}
