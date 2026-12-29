import { useEffect, useRef, useState } from 'react';
import type { Client } from '@cosyncing/broker-client';
import { errorText, newId, sessionKey, type Account, type Host } from '@cosyncing/client-core';
import type { StorageCleanupJob, StorageCleanupPlan, StorageInventory, StorageReviewItem } from '@cosyncing/protocol';
import { Busy, load, save, useAnswers } from './common';
import { Choice, Copy, Group } from './fields';
import { formatMessage, msg, t, tr } from './i18n';
import { saveNow } from './saved';
import { serverName, type Names } from './servers';

type Category = 'stored-files' | 'staging';
type Review = { plan: StorageCleanupPlan; items: StorageReviewItem[]; category: Category };
type Receipt = { server: string; planId: string; idempotencyKey: string; jobId?: string; finished?: boolean };
const finished = (job: StorageCleanupJob) => ['completed', 'partial', 'canceled'].includes(job.state);
const units = [msg('fileSizeKilobytes'), msg('fileSizeMegabytes'), msg('fileSizeGigabytes'), msg('fileSizeTerabytes')];
export function bytes(size: number | null) {
  if (size === null) return tr('storageUnavailable');
  if (size < 1000) return tr('bytesCount', { count: size });
  let unit = 0;
  size /= 1000;
  while (size >= 999.95 && unit < units.length - 1) { size /= 1000; unit++; }
  return tr(units[unit]!, { value: size.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 1 }) });
}

export function Storage({ host, account, accounts, names }: {
  host: Host; account: Account; accounts: Account[]; names: Names;
}) {
  const [id, choose] = useState(account.id);
  const selected = accounts.find(item => item.id === id) ?? account;
  const name = serverName(selected, names);
  return <>
    {accounts.length > 1 && <Choice<string> title={tr('storageServer')} value={selected.id} change={choose}
      options={accounts.map(item => [item.id, serverName(item, names)] as const)}/>}
    <ServerStorage key={selected.id} name={name} host={host} account={selected} client={host.client(selected.id)}/>
  </>;
}

function ServerStorage({ account, host, name, client }: { account: Account; host: Host; name: string; client: Client }) {
  const { id } = account;
  const cache = useAnswers(account);
  const [size, setSize] = useState<number | null>();
  useEffect(() => {
    const { readingId } = account;
    if (!readingId) return;
    saveNow(account);
    const channel = new BroadcastChannel('readings:' + readingId);
    function update() {
      void host.content(readingId!, 'size').then(result => setSize(result.size), () => setSize(null));
    }
    channel.onmessage = update;
    update();
    return () => channel.close();
  }, [account.readingId]);
  const key = id + ':cleanup';
  const [inventory, measure] = useState(cache.get('storage') as StorageInventory | undefined);
  useEffect(() => { if (inventory) cache.set('storage', inventory); }, [inventory]);
  const [selected, select] = useState<Category[]>([]);
  const [reviews, show] = useState<Review[]>([]);
  const [sessions, title] = useState(new Map<string, string>());
  const [job, report] = useState<StorageCleanupJob>();
  const [loading, pending] = useState(false);
  const [canceling, stop] = useState(false);
  const [error, fail] = useState('');
  const [restricted, restrict] = useState(false);
  const mounted = useRef(true);
  const running = job && !finished(job);
  const busy = loading || !!running;
  const categories = inventory?.categories ?? [];
  const partial = inventory?.status === 'partial' || categories.some(c => c.bytes === null || c.eligibleBytes === null);
  const total = categories.some(c => c.bytes !== null) ? categories.reduce((n, c) => n + (c.bytes ?? 0), 0) : null;
  const removable = partial ? null : categories.reduce((n, c) => n + (c.eligibleBytes ?? 0), 0);
  const titles = {
    'stored-files': tr('storageFiles'), staging: tr('storageTemporary'),
    protected: tr('storageProtected'), rebuildable: tr('storageCacheTitle'),
  };

  async function run(action: () => Promise<void>) {
    pending(true);
    fail('');
    try { await action(); }
    catch (e) {
      const message = errorText(e);
      show([]);
      if (message === 'Storage 403') {
        restrict(true);
        report(undefined);
        // Some servers also restrict the read-only inventory.
        const sizes = await client.request('storage', null).catch(() => undefined);
        if (sizes?.capability === 'storage-v1') measure(sizes);
      } else fail(message === 'Storage 404' && !inventory ? tr('storageUpdateServer') : tr('storageFailed'));
    } finally { pending(false); }
  }
  async function scan() {
    let result = await client.request('storageScan', null);
    while (mounted.current && result.state === 'running') result = await client.request('storageScan', result.scanId);
    if (!mounted.current || result.state !== 'completed') throw Error();
    const snapshot = await client.request('storage', null);
    if (snapshot.capability !== 'storage-v1' || snapshot.inventoryId !== result.inventoryId) throw Error();
    measure(snapshot);
    restrict(!snapshot.actions.length);
    return snapshot;
  }
  async function follow(receipt: Receipt, rescan: boolean) {
    // A lost response can only be reconciled with the original plan and key.
    let current: StorageCleanupJob;
    try {
      current = receipt.jobId ? await client.request('cleanupJob', receipt.jobId) : await client.request('cleanup', receipt);
    } catch (e) {
      if (['Storage 404', 'Storage 409'].includes(errorText(e))) {
        if (load<Receipt | null>(key, null)?.planId === receipt.planId) save(key, null);
        report(undefined);
        if (receipt.jobId) return;
      }
      throw e;
    }
    if (current.planId !== receipt.planId) throw Error();
    if (!receipt.jobId && load<Receipt | null>(key, null)?.planId === receipt.planId) {
      save(key, { ...receipt, jobId: current.jobId });
    }
    report(current);
    while (mounted.current && !finished(current)) {
      current = await client.request('cleanupJob', current.jobId);
      report(current);
    }
    if (finished(current) && !receipt.finished && load<Receipt | null>(key, null)?.planId === receipt.planId) {
      save(key, { ...receipt, jobId: current.jobId, finished: true });
    }
    if (rescan && mounted.current) {
      const updated = await scan();
      if (updated.serverIdentity !== receipt.server) throw Error();
    }
  }
  function refresh() {
    show([]);
    select([]);
    void run(async () => {
      const snapshot = await scan();
      const receipt = load<Receipt | null>(key, null);
      if (receipt?.server === snapshot.serverIdentity && snapshot.actions.length) await follow(receipt, !receipt.finished);
    });
  }
  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => { mounted.current = false; };
  }, []);

  function review(failedJob?: string) {
    if (!inventory) return;
    const { inventoryId } = inventory;
    void run(async () => {
      const results: Review[] = [];
      // A session of the last week has a title. An older one goes unnamed.
      const roster = await client.request('roster', false).catch(() => null);
      title(new Map(roster?.sessions.flatMap(s => s.title ? [[sessionKey(s), s.title] as const] : [])));
      const choices: Category[] = failedJob ? ['stored-files'] : selected;
      for (const category of choices) {
        const filter = { category, failedJob };
        // Plans summarize the eligible rows of this immutable inventory and filter.
        const items: StorageReviewItem[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.request('storageItems', { inventoryId, ...filter, cursor });
          if (!mounted.current) return;
          items.push(...page.items.filter(item => item.eligible));
          cursor = page.nextCursor;
        } while (cursor);
        const plan = await client.request('storagePlan', { inventoryId, filter });
        if (plan.inventoryId !== inventoryId || plan.itemCount !== items.length ||
            new Set(items.map(item => item.id)).size !== items.length) throw Error();
        results.push({ plan, items, category });
      }
      show(results);
    });
  }
  function confirm(plan: StorageCleanupPlan) {
    if (!inventory || plan.inventoryId !== inventory.inventoryId || busy) return;
    void run(async () => {
      if (plan.expiresAt <= Date.now()) throw Error();
      const remaining = reviews.filter(r => r.plan !== plan);
      const receipt = { server: inventory.serverIdentity, planId: plan.planId, idempotencyKey: newId() };
      save(key, receipt);
      select([]);
      show(remaining);
      report(undefined);
      await follow(receipt, !remaining.length);
    });
  }
  async function cancel(job: StorageCleanupJob) {
    stop(true);
    try { await client.request('cancelCleanup', job.jobId); }
    catch { fail(tr('storageFailed')); }
    finally { stop(false); }
  }
  return <div className="storage">
    {account.readingId && <Group><div className="setting">
      <Copy title={t('Saved on this device')} hint={size === undefined ? '—' : bytes(size)}/>
      <button disabled={size === undefined || size === 0} onClick={() => {
        setSize(undefined);
        void host.content(account.readingId!, 'clear').then(() => setSize(0), () => { setSize(null); fail(tr('storageFailed')); });
      }}>{tr('clear')}</button>
    </div></Group>}
    <Group>
      <div className="setting"><Copy title={name} hint={inventory && tr('storageMeasuredAt', {
        time: new Date(inventory.measuredAt).toLocaleString(document.documentElement.lang),
      })}/><button disabled={loading} onClick={refresh}>{tr('refresh')}</button></div>
      {restricted && <p className="hint">{tr('storageOwnerRequired')}</p>}
      {error && <div role="alert" className="refresh-error">{error}<button onClick={refresh}>{t('Retry')}</button></div>}
      {inventory && <>
        <strong className="storage-total">{tr(partial ? msg('storagePartialSummary') : msg('storageSummary'),
          { bytes: bytes(total), removable: bytes(removable) })}</strong>
        {categories.map(c => {
          const category = c.id;
          const selectable = category === 'stored-files' || category === 'staging';
          return <label className="setting" key={category}>
            {!restricted && selectable && <input type="checkbox" aria-label={titles[category]} checked={selected.includes(category)}
              disabled={busy || !!error || !!reviews.length || !c.eligibleCount || !inventory.actions.includes(category === 'staging' ? 'cache' : 'stored-files')}
              onChange={event => select(event.target.checked ? [...selected, category] : selected.filter(id => id !== category))}/>}
            <Copy title={titles[category]} hint={tr('storageUsage', { bytes: bytes(c.bytes), count: c.itemCount, removable: bytes(c.eligibleBytes) })}/>
          </label>;
        })}
        {!restricted && !reviews.length && <div className="setting-actions">
          <button className="primary" disabled={!selected.length || busy || !!error} onClick={() => review()}>{t('Review cleanup')}</button>
        </div>}
      </>}
      {loading && !running && !inventory && <Busy/>}
    </Group>
    {job && <Group>
      <div role="status">
        {running && <div className="setting"><progress aria-label={tr('storageRemoving')} max={job.total} value={job.processed}/>
          {job.processed} / {job.total}</div>}
        {job.state === 'canceled' && <p>{tr('canceled')}</p>}
        {tr('storageResult', { removed: job.removed, missing: job.missing, skipped: job.skipped, failed: job.failed, bytes: bytes(job.reclaimedBytes) })}
      </div>
      <div className="setting-actions">
        {running && <button disabled={canceling} onClick={() => cancel(job)}>{tr('storageCancelRemaining')}</button>}
        {!busy && !reviews.length && !error && !restricted && job.failed > 0 &&
          <button onClick={() => review(job.jobId)}>{tr('storageRetryFailed')}</button>}
      </div>
    </Group>}
    {reviews.map(({ plan, items, category }) => <Group key={plan.planId} title={titles[category]}>
      {items.length ? <>
        <p>{tr('storageServerConfirm', { count: plan.itemCount, server: name, sessions: plan.affectedSessions, bytes: bytes(plan.reclaimableBytes) })}</p>
        <ul tabIndex={0} aria-label={titles[category]}>{items.map(item => <li className="setting" key={item.id}>
          <Copy title={item.label} hint={[item.tool && item.sessionId && sessions.get(sessionKey({ tool: item.tool, id: item.sessionId })) || item.tool,
            new Date(item.createdAt).toLocaleString(document.documentElement.lang)].filter(Boolean).join(' · ')}/>
          {bytes(item.size)}</li>)}</ul>
      </> : <p>{tr('storageEmpty')}</p>}
      <div className="setting-actions">
        <button disabled={busy} onClick={refresh}>{tr('cancel')}</button>
        {!!items.length && <button className="outline danger" disabled={busy} onClick={() => confirm(plan)}>
          {formatMessage('Remove {size}', { size: bytes(plan.reclaimableBytes ?? plan.logicalBytes) })}</button>}
      </div>
    </Group>)}
  </div>;
}
