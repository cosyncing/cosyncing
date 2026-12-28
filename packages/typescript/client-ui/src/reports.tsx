import { formatMessage, t } from './i18n';
import { useState } from 'react';
import { Activity, ArrowUpRight, ChevronDown, Download, RefreshCw } from 'lucide-react';
import { compactCount, Count, elapsed } from './counts';
import type { Client, Report, Totals } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { Resource, download } from './common';

const date = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const money = (n: number) => Number.isFinite(n) ? n.toLocaleString(document.documentElement.lang,
  { style: 'currency', currency: 'USD', maximumFractionDigits: n && Math.abs(n) < .01 ? 4 : 2 }) : '—';
const delta = (n?: number | null) => n == null ? '' : (n > 0 ? '+' : '') + n + '%';
function png(data: Report, includeCost: boolean, range: string) {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 630;
  const ctx = canvas.getContext('2d')!;
  function line(text: string, y: number, size: number, color = '#eff7eb') {
    ctx.fillStyle = color;
    ctx.font = size + 'px system-ui';
    ctx.fillText(text, 80, y, 1040);
  }
  ctx.fillStyle = '#12392f';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  line('cosyncing   /   ' + range, 105, 30, '#bce2cc');
  line(compactCount(data.totals.tokens), 245, 100);
  line('tokens across ' + compactCount(data.totals.requests) + ' requests', 306, 36);
  const days = data.daily ?? [];
  const max = Math.max(1, ...days.map(d => d.tokens));
  ctx.fillStyle = '#96d4ae';
  days.forEach((d, i) => {
    const w = 1040 / days.length, h = d.tokens / max * 115;
    ctx.fillRect(80 + i * w, 485 - h, w * .85, h);
  });
  line(includeCost ? 'Estimated cost  ' + money(data.totals.cost) : 'Daily tokens', 560, 26, '#bce2cc');
  canvas.toBlob(blob => { if (blob) download(blob, 'usage.png'); });
}
function Breakdown({ report, range }: { report: Report; range: string }) {
  const [cost, include] = useState(false);
  const [group, choose] = useState('day');
  const [metric, measure] = useState<keyof Totals>('tokens');
  if (!report.totals) return <p>{t('Totals unavailable for this period.')}</p>;
  const rows = group === 'hour' ? report.hourly?.buckets.map(x =>
    ({ key: x.hour, label: String(x.hour).padStart(2, '0') + ':00', value: x[metric] })) :
    group === 'tool' ? report.tools?.map(x => ({ key: x.tool, label: x.label || x.tool, value: x[metric] })) :
      report.daily?.map(x => ({ key: x.date, label: x.date, value: x[metric] }));
  const max = Math.max(1, ...(rows?.map(x => x.value ?? 0) ?? []));
  return <>
    <div className="metrics">{(['tokens', 'requests', 'cost'] as const).map(m => <button key={m} aria-pressed={metric === m}
      onClick={() => measure(m)}><b>{m === 'cost' ? money(report.totals[m]) : <Count value={report.totals[m]}/>}</b>
      {m === 'cost' ? t('Estimated cost') : t(m)}<small>{delta(report.comparison?.[(m + 'Pct') as keyof NonNullable<Report['comparison']>])}</small>
    </button>)}</div>
    <div className="bar"><select aria-label={t('View by')} value={group} onChange={e => choose(e.target.value)}>
      <option value="day">{t('By day')}</option><option value="hour">{t('By hour')}</option><option value="tool">{t('By agent')}</option>
    </select><small>{report.timezone} {report.activeTime?.activeMs != null && ' · ' + elapsed(report.activeTime.activeMs)}</small></div>
    <div className="bars">{rows?.map(({ key, label, value }) => <div key={key}><span>{label}</span>
      {value == null ? <span/> : <meter aria-label={label} min={0} max={max} value={value}/>}
      <span>{value == null ? '—' : metric === 'cost' ? money(value) : <Count value={value}/>}</span></div>)}</div>
    {!!report.sourceErrors?.length && <p role="alert">{t('Some sources could not be included.')}</p>}
    <div className="bar"><button onClick={() => png(report, cost, range)}><Download/>{t('Save PNG')}</button>
      <label><input type="checkbox" checked={cost} onChange={e => include(e.target.checked)}/>{t('Include cost in image')}</label></div>
  </>;
}
function ServerReport({ client, from, to }: { client: Client; from: string; to: string }) {
  return <Resource query={() => client.request('usage', { from, to })}>{(result, retry) => <>
    <div className="bar"><small>{result.servedFromCache ? 'Cached ' : 'Updated '}{new Date(result.cachedAt).toLocaleString()}</small>
      <button onClick={retry} title={t('Refresh report')}><RefreshCw/></button>
      {result.recapUrl && /^https?:\/\//i.test(result.recapUrl) && <a target="_blank" rel="noopener noreferrer" href={result.recapUrl}>{t('Tokdash recap')}</a>}</div>
    <Breakdown report={result.data} range={from + ' – ' + to}/>
  </>}</Resource>;
}
export function Usage({ host, accounts, account }: { host: Host; accounts: Account[]; account: Account }) {
  const [all, setAll] = useState(false);
  const [range, set] = useState({ from: date(6), to: date(0) });
  const targets = all ? [...new Map([...accounts, account].map(a => [a.origin, a])).values()] : [account];
  return <><h2>{t('Usage and quota')}</h2>
    <form className="bar" onSubmit={e => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      set({ from: String(f.get('from')), to: String(f.get('to')) });
    }}>
      <input type="date" name="from" aria-label={t('Start date')} required defaultValue={range.from}/>
      <input type="date" name="to" aria-label={t('End date')} required defaultValue={range.to}/>
      <button className="primary">{t('Apply')}</button>
      <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)}/>{t('All servers')}</label>
    </form>
    {targets.map(a => <section key={a.id}><h3>{new URL(a.origin).host}</h3>
      <ServerReport key={range.from + range.to} client={host.client(a.id)} {...range}/>
      <h3>{t('Quota')}</h3><Resource query={() => host.client(a.id).request('quota', null)}>{({ data }) =>
        !data.enabled ? <p>{t('Quota monitoring is off.')}</p> : Object.entries(data.providers ?? {}).map(([name, p]) =>
          <section key={name}><strong>{name}</strong> · {p.status}
            {p.buckets?.map(b => <p key={b.bucket}>{b.bucket_label || b.bucket} · {b.remaining_percent ?? '—'}% remaining
              {b.resets_at != null && <> · <QuotaReset seconds={b.resets_at}/></>}</p>)}</section>)}</Resource>
    </section>)}</>;
}

function QuotaReset({ seconds }: { seconds: number }) {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function RuntimeSettings({ client }: { client: Client }) {
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  async function change(action: () => Promise<unknown>, reload: () => void) {
    fail(''); setBusy(true);
    try { await action(); reload(); } catch (e) { fail(errorText(e)); } finally { setBusy(false); }
  }
  return <><h3>{t('Managed agents')}</h3>
    {error && <p role="alert">{error}</p>}
    <Resource query={() => client.request('runtimes', null)}>{({ updates }, reload) => <>
      <button onClick={reload}><RefreshCw/>{t('Refresh')}</button>
      {updates.map(r => <section key={r.agent}><strong>{r.displayName}</strong> · {r.state}
        <small> · {r.managed ? t('Broker managed') : t('External')}</small>
        <p>{t('Running')} {r.runningVersion || '—'} · Installed {r.installedVersion || '—'} · {r.blockers || 0} blockers</p>
        {r.detail && <p>{r.detail}</p>}
        {r.blockerDetails?.map(b => <p key={b.id}>{b.id} · {b.status} {b.detail}</p>)}
        {r.managed && r.updateAvailable && <button disabled={busy} onClick={() => {
          if (confirm((r.restartWarning || t('This may interrupt active sessions.')) + ' ' +
              formatMessage('Restart {agent}?', { agent: r.displayName }))) {
            void change(() => client.request('restart', r.agent), reload);
          }
        }}>{t('Restart agent')}</button>}
      </section>)}
    </>}</Resource>
    <Resource query={() => client.request('policy', null)}>{(data, reload) =>
      <label>{t('Codex automatic restart')}<select value={data.codexUpdatePolicy} disabled={busy} onChange={e => {
        const policy = e.target.value === 'when-idle' ? 'when-idle' : 'when-detached';
        if (confirm(t('Changing this policy may restart the managed runtime. Continue?'))) void change(() => client.request('policy', policy), reload);
      }}><option value="when-detached">{t('When detached')}</option><option value="when-idle">{t('When idle')}</option></select></label>}</Resource>
    <Resource query={() => client.request('warnings', null)}>{(data, reload) => <label>
      <input type="checkbox" disabled={busy} checked={data.enabled} onChange={() =>
        change(() => client.request('warnings', !data.enabled), reload)}/>{t('Quota warnings')}</label>}</Resource>
  </>;
}

// A report window may start a full scan on the server. Request it only
// after expansion, then retain it when the section is collapsed.
export function Today({ client, usage }: { client: Client; usage(): void }) {
  const [requested, request] = useState(false);
  return <section className="activity">
    <details onToggle={e => { if (e.currentTarget.open) request(true); }}>
      <summary><Activity/>{t('Today’s activity')}<ChevronDown/></summary>
      {requested && <Resource query={() => {
        const today = date(0);
        return client.request('usage', { from: today, to: today });
      }}>{({ data, cachedAt }, reload) => <>
        {data.totals ? <div className="figures">
          <div>{t('Tokens')}<strong><Count value={data.totals.tokens}/></strong></div>
          <div>{t('requests')}<strong><Count value={data.totals.requests}/></strong></div>
          <div>{t('Estimated cost')}<strong>{money(data.totals.cost)}</strong></div>
          {data.activeTime?.activeMs != null && <div>{t('Time')}<strong>{elapsed(data.activeTime.activeMs)}</strong></div>}
        </div> : <p>{t('Totals unavailable for this period.')}</p>}
        {!!data.sourceErrors?.length && <p role="alert">{t('Some sources could not be included.')}</p>}
        <small>{new Date(cachedAt).toLocaleString()} {data.timezone}</small>
        <button onClick={reload} title={t('Refresh report')}><RefreshCw/></button>
      </>}</Resource>}
    </details>
    <button onClick={usage}>{t('Usage and quota')}<ArrowUpRight/></button>
  </section>;
}
