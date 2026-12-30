import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, FolderOpen, RefreshCw, X } from 'lucide-react';
import type { Ref, Client } from '@cosyncing/broker-client';
import { errorText, newId } from '@cosyncing/client-core';
import { download, load, save } from './common';
import { t } from './i18n';

type Source = Ref & { path: string };
type Job = { source: Source; id: string; received: number; total: number;
  status: 'Downloading' | 'Sent to downloads' | 'Canceled' | 'Failed'; error?: string; saved?: string };
export function useTransfers(client: Client, account: string, windowKey: string) {
  const key = account + ':transfers:' + windowKey;
  const [list, set] = useState<Job[]>(() => load<Job[]>(key, []).map(job =>
    job.status === 'Downloading' ? { ...job, status: 'Canceled' } : job));
  // Store bounded metadata only. File paths returned by the OS, reveal
  // tickets, payloads and transport errors never enter the saved history.
  const revision = list.map(j => j.id + j.status).join(',');
  useEffect(() => {
    save(key, list.slice(0, 100).map(({ source, id, status, received, total }) =>
      ({ source, id, status, received, total })));
  }, [key, revision]);
  const active = useRef(new Set<string>());
  const stopped = useRef(false);
  function patch(id: string, values: Partial<Job>) {
    set(jobs => jobs.map(j => j.id === id ? { ...j, ...values } : j));
  }
  useEffect(() => {
    stopped.current = false;
    const ids = active.current;
    return () => {
      stopped.current = true;
      for (const id of ids) void client.request('cancelDownload', id).catch(() => {});
      ids.clear();
    };
  }, [client]);
  function cancel(id: string) {
    if (!active.current.delete(id)) return;
    patch(id, { status: 'Canceled' });
    void client.request('cancelDownload', id).catch(() => {});
  }
  function start(source: Source) {
    if (active.current.size >= 3) return;
    const id = newId();
    active.current.add(id);
    set(prior => [{ id, source, status: 'Downloading' as const, received: 0, total: 0 },
      ...prior.filter((job, i) => i < 99 || job.status === 'Downloading')]);
    const timer = setInterval(() => {
      void client.request('downloadProgress', id).then(result => {
        if (result && active.current.has(id)) patch(id, result);
      }, () => {});
    }, 500);
    void client.request('download', { ...source, transfer: id }).then(bytes => {
      if (stopped.current || !active.current.has(id)) return;
      if ('saved' in bytes) {
        patch(id, { status: 'Sent to downloads', received: bytes.size, total: bytes.size, saved: bytes.saved });
      } else {
        download(new Blob([new Uint8Array(bytes)]), source.path);
        patch(id, { status: 'Sent to downloads', received: bytes.length, total: bytes.length });
      }
    }).catch(error => {
      if (active.current.has(id)) patch(id, { status: 'Failed', error: errorText(error) });
    }).finally(() => { clearInterval(timer); active.current.delete(id); });
  }
  const clear = (ids: string[]) => set(jobs => jobs.filter(job => !ids.includes(job.id) || active.current.has(job.id)));
  const pending = list.filter(j => j.status === 'Downloading').length;
  const reveal = (job: Job) => job.saved && client.request('revealDownload', job.saved)
    .catch(e => patch(job.id, { error: errorText(e) }));
  return { list, cancel, start, clear, reveal, pending, full: pending >= 3 };
}
const size = (n: number) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MiB' : Math.ceil(n / 1024) + ' KiB';
export function Transfers({ manager, focused }: { manager: ReturnType<typeof useTransfers>; focused: boolean }) {
  const { list, cancel, clear, start, full } = manager;
  const [filter, search] = useState('');
  const [status, choose] = useState('');
  const [selected, select] = useState<string[]>([]);
  const visible = list.filter(j => (!status || j.status === status) && j.source.path.toLowerCase().includes(filter.toLowerCase()));
  const all = () => select(visible.map(j => j.id));
  const invert = () => select(visible.map(j => j.id).filter(id => !selected.includes(id)));
  useEffect(() => {
    if (!focused) return;
    function key(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      if (e.target instanceof HTMLInputElement && e.target.type === 'search' && e.key !== 'Escape') return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'a') all();
      else if ((e.ctrlKey || e.metaKey) && e.key === 'i') invert();
      else if (e.key === 'Delete') selected.forEach(cancel);
      else if (e.key === 'Escape' && (selected.length || filter)) { select([]); search(''); }
      else return;
      e.preventDefault(); e.stopImmediatePropagation();
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  return <section><h2>{t('Transfers')}</h2>
    <div className="search"><input type="search" value={filter} placeholder={t('Filter downloads')} onChange={e => search(e.target.value)}/>
      <select value={status} aria-label={t('Transfer status')} onChange={e => choose(e.target.value)}><option value="">{t('All')}</option>
        {['Downloading', 'Sent to downloads', 'Failed', 'Canceled'].map(s => <option key={s} value={s}>{t(s)}</option>)}</select></div>
    <div className="bar"><button disabled={!visible.length} onClick={all}>{t('Select all')}</button><button disabled={!visible.length} onClick={invert}>{t('Invert')}</button>
      <button disabled={!list.some(j => selected.includes(j.id) && j.status === 'Downloading')} onClick={() => selected.forEach(cancel)}>{t('Cancel selected')}</button>
      <button onClick={() => { clear(selected); select([]); }}>{t('Clear finished')}</button></div>
    {!visible.length && <div className="empty"><ArrowDownToLine/>{t('No matching downloads in this window.')}</div>}
    {visible.map(j => <section key={j.id}><div className="bar notice">
      <input type="checkbox" aria-label={j.source.path} checked={selected.includes(j.id)} onChange={e =>
        select(e.target.checked ? [...selected, j.id] : selected.filter(id => id !== j.id))}/>
      <ArrowDownToLine/><span className="truncate">{j.source.path}</span><small>{t(j.status)} · {size(j.received)}</small>
      {j.saved && <button title={t('Show in folder')} onClick={() => manager.reveal(j)}><FolderOpen/></button>}
      {j.status === 'Downloading' ? <button title={t('Cancel download')} onClick={() => cancel(j.id)}><X/></button> :
        <button title={t('Download again')} disabled={full} onClick={() => start(j.source)}><RefreshCw/></button>}</div>
      {j.status === 'Downloading' && <progress max={j.total || 1} value={j.total ? j.received : undefined}/>}
      {j.error && <p role="alert">{j.error}</p>}</section>)}
  </section>;
}
