import { formatMessage, t, tr, msg } from './i18n';
import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Clock, Download, RefreshCw, RotateCcw } from 'lucide-react';
import { compactCount, Count, elapsed } from './counts';
import type { AgentRuntimeUpdateStatus } from '@cosyncing/protocol';
import type { Client, Report, Totals } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { quotaCards, type Bucket, type Quota } from './quota';
import { quotaSelection } from './preferences';
import { Resource, download, save } from './common';
import { when } from './tools';
import { AgentMark } from './session-list';
import { serverName, type Names } from './servers';
import { Choice, Group, Toggle } from './fields';

const money = (n: number) => Number.isFinite(n) ? n.toLocaleString(document.documentElement.lang,
  { style: 'currency', currency: 'USD', maximumFractionDigits: n && Math.abs(n) < .01 ? 4 : 2 }) : '—';
const delta = (n?: number | null) => n == null ? '' : (n > 0 ? '+' : '') + n + '%';

// Calendar arithmetic runs on UTC midnights built from the local date, so a
// daylight-saving change can never move a boundary by a day.
export const periods = [['day', msg('usageEnhancementDay')], ['week', msg('usagePeriodWeek')], ['month', msg('usagePeriodMonth')],
  ['year', msg('usagePeriodYear')], ['all', msg('usagePeriodAllTime')]] as const;
export type Period = typeof periods[number][0];
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
export function windowOf(period: Period, back = 0, now = new Date()) {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const today = Date.UTC(y, m, d);
  const until = (end: number) => iso(Math.min(end, today));
  if (period === 'day') return { from: iso(Date.UTC(y, m, d - back)), to: iso(Date.UTC(y, m, d - back)) };
  if (period === 'week') {
    const monday = d - (now.getDay() + 6) % 7 - 7 * back;
    return { from: iso(Date.UTC(y, m, monday)), to: until(Date.UTC(y, m, monday + 6)) };
  }
  if (period === 'month') return { from: iso(Date.UTC(y, m - back, 1)), to: until(Date.UTC(y, m - back + 1, 0)) };
  if (period === 'year') return { from: iso(Date.UTC(y - back, 0, 1)), to: until(Date.UTC(y - back, 11, 31)) };
  return { from: '2000-01-01', to: iso(today) };
}
function png(data: Report, includeCost: boolean, range: string) {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 630;
  const ctx = canvas.getContext('2d')!;
  function line(text: string, y: number, size: number, color = '#ffffff') {
    ctx.fillStyle = color;
    ctx.font = size + 'px Lato, system-ui';
    ctx.fillText(text, 80, y, 1040);
  }
  ctx.fillStyle = '#0a0a0a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  line('cosyncing   /   ' + range, 105, 30, '#a3a3a3');
  line(compactCount(data.totals.tokens), 245, 100);
  line('tokens across ' + compactCount(data.totals.requests) + ' requests', 306, 36);
  const days = data.daily ?? [];
  const max = Math.max(1, ...days.map(d => d.tokens));
  ctx.fillStyle = '#60a5fa';
  days.forEach((d, i) => {
    const w = 1040 / days.length, h = d.tokens / max * 115;
    ctx.fillRect(80 + i * w, 485 - h, w * .85, h);
  });
  line(includeCost ? 'Estimated cost  ' + money(data.totals.cost) : 'Daily tokens', 560, 26, '#a3a3a3');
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
      <span>{m === 'cost' ? t('Estimated cost') : t(m)}</span><small>{delta(report.comparison?.[(m + 'Pct') as keyof NonNullable<Report['comparison']>])}</small>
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
    <Breakdown report={result.data} range={from === to ? from : from + ' – ' + to}/>
    <div className="bar"><small>{formatMessage('Updated {time}', { time: new Date(result.cachedAt).toLocaleString(document.documentElement.lang) })}</small>
      {result.recapUrl && /^https?:\/\//i.test(result.recapUrl) && <a target="_blank" rel="noopener noreferrer" href={result.recapUrl}>{t('Tokdash recap')}</a>}
      <span className="spacer"/><button onClick={retry} title={t('Refresh report')}><RefreshCw/></button></div>
  </>}</Resource>;
}
export function Usage({ host, accounts, account, names }: { host: Host; accounts: Account[]; account: Account; names: Names }) {
  const [all, setAll] = useState(false);
  const [period, choose] = useState<Period>('week');
  const [back, step] = useState(0);
  const range = useMemo(() => windowOf(period, back), [period, back]);
  const targets = all ? [...new Map([...accounts, account].map(a => [a.origin, a])).values()] : [account];
  const day = (value: string) => new Date(value + 'T00:00:00').toLocaleDateString(document.documentElement.lang,
    { day: 'numeric', month: 'short', year: 'numeric' });
  return <><h2>{tr('usageHubTileTitle')}</h2>
    <div className="bar usage-range">
      <div className="segments">{periods.map(([id, label]) =>
        <button key={id} aria-pressed={period === id} onClick={() => { choose(id); step(0); }}>{tr(label)}</button>)}</div>
      {period !== 'all' && <><button title={t('Previous period')} onClick={() => step(back + 1)}><ChevronLeft/></button>
        <small>{range.from === range.to ? day(range.from) : day(range.from) + ' – ' + day(range.to)}</small>
        <button title={t('Next period')} disabled={!back} onClick={() => step(back - 1)}><ChevronRight/></button></>}
      <span className="spacer"/>
      {accounts.length > 1 && <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)}/>{t('All servers')}</label>}
    </div>
    {targets.map(a => <section key={a.id}>{all && <h3>{serverName(a, names)}</h3>}
      <ServerReport key={range.from + range.to} client={host.client(a.id)} {...range}/></section>)}</>;
}

export type Reading = {
  day: string; at: number; usage?: Report | null; quota?: Quota | null;
  pending: Set<Promise<void>>;
};

// Keep in-flight reads across server switches. Each response can paint on its own.
export function useReports(host: Host, accounts: Account[], cache: Map<string, Reading>, enabled: boolean, revision: number) {
  const [, update] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    function scan() {
      const range = windowOf('day');
      for (const { id } of accounts) {
        let reading = cache.get(id);
        if (!reading || reading.day !== range.from) {
          reading = { day: range.from, at: 0, pending: new Set(), quota: reading?.quota };
          cache.set(id, reading);
        }
        if (!reading.pending.size && Date.now() - reading.at >= 60000) {
          reading.at = Date.now();
          const client = host.client(id);
          reading.pending.add(client.request('usage', range).then(({ data }) => { reading.usage = data; }, () => { reading.usage = null; }));
          reading.pending.add(client.request('quota', null).then(({ data }) => { reading.quota = data; }, () => { reading.quota = null; }));
        }
        for (const request of reading.pending) void request.then(() => {
          reading.pending.delete(request);
          if (active) update(n => n + 1);
        });
      }
    }
    scan();
    const timer = setInterval(() => { if (!document.hidden) scan(); }, 60000);
    return () => { active = false; clearInterval(timer); };
  }, [enabled, revision, accounts, host, cache]);
}

const providers: Record<string, string> = { minimax: 'MiniMax', commandcode: 'Command Code', zai: 'Z.ai', opencode_go: 'OpenCode Go' };
const scopes: Record<string, string> = { bengalfox: 'Sparks' };
const title = (id: string) => id.slice(0, 1).toUpperCase() + id.slice(1);
// Scoped pools carry the model in their id. Name it, or two rows read alike.
function windowName(provider: string, { bucket, bucket_label: label = '' }: Bucket) {
  const id = bucket.toLowerCase();
  const scoped = provider === 'codex' ? /^codex_(.+)_(5h|7d)$/.exec(id) : provider === 'claude' ? /^weekly_scoped_(.+)$/.exec(id) : null;
  if (scoped) {
    const model = scopes[scoped[1]!] ?? (label.includes(' · ') ? label.split(' · ')[0]! : title(scoped[1]!));
    return tr(scoped[2] === '5h' ? msg('settingsQuotaWindowScopedFiveHour') : msg('settingsQuotaWindowScopedWeekly'), { model });
  }
  if (['5h', 'five_hour', 'session'].includes(id) || id.endsWith('_5h') || /(?<![\w.])5\s*-?\s*h/i.test(label)) return tr('settingsQuotaWindowFiveHour');
  if (['7d', 'seven_day', 'plan', 'weekly', 'weekly_all'].includes(id) || id.endsWith('_7d')) return tr('settingsQuotaWindowWeekly');
  return label || bucket || tr('settingsQuotaWindowGeneric');
}
function Reset({ seconds }: { seconds?: number | null }) {
  const at = new Date((seconds ?? NaN) * 1000);
  if (!seconds || !Number.isFinite(at.getTime())) return null;
  const minutes = Math.ceil((at.getTime() - Date.now()) / 60000);
  const text = minutes < 1 ? at.toLocaleDateString(document.documentElement.lang) : minutes < 60 ? tr('settingsQuotaResetsInMinutes', { count: minutes }) :
    minutes < 1440 ? tr('settingsQuotaResetsInHours', { count: Math.round(minutes / 60) }) :
      tr('settingsQuotaResetsInDays', { count: Math.round(minutes / 1440) });
  return <time dateTime={at.toISOString()} title={at.toLocaleString(document.documentElement.lang)}>{text}</time>;
}
const providerName = (id: string) => providers[id] ?? title(id);
export function Quotas({ sources }: { sources: { name: string; quota?: Quota | null; selected?: string[] }[] }) {
  const { recent, old } = quotaCards(sources, Date.now() / 1000);
  const missing = sources.filter(s => s.quota === null).length;
  function grid(cards: typeof recent) {
    return <div className="quotas">{cards.map(({ reading, servers }, i) => <section key={i}>
      <h4><AgentMark tool={reading.id}/>{providerName(reading.id)}<small>{reading.plan}</small>
        {reading.failed && !!reading.captured && <small className="captured" title={t('Could not update. This is the last reading.')}>
          <Clock/>{when(reading.captured * 1000)}</small>}</h4>
      {reading.buckets.map(bucket => {
        const left = bucket.remaining_percent;
        const name = windowName(reading.id, bucket);
        const percent = left == null ? '—' : Math.round(left) + '%';
        return <div className="quota" key={bucket.bucket}><span>{name}</span>
          {bucket.unlimited ? <b className="unlimited">{t('Unlimited')}</b> : <>
            {left == null ? <span/> : <meter aria-label={name} min={0} max={100} value={left}
              aria-valuetext={tr('settingsQuotaPercentRemaining', { percent: Math.round(left) })}
              data-low={left <= 10 ? 'critical' : left <= 25 ? 'low' : undefined}/>}
            <b>{percent}</b></>}
          <small><Reset seconds={bucket.resets_at}/></small></div>;
      })}
      {sources.length > 1 && <small>{servers.join(', ')}</small>}
    </section>)}</div>;
  }
  return <>
    {!!recent.length && grid(recent)}
    {!!old.length && <details className="older"><summary><ChevronRight/>
      {old.length === 1 ? t('1 agent without a recent reading') :
        formatMessage('{count} agents without a recent reading', { count: old.length })}
      <small>{[...new Set(old.map(c => providerName(c.reading.id)))].join(', ')}</small></summary>{grid(old)}</details>}
    {missing > 0 && <p className="hint">{sources.length === 1 ? tr('settingsQuotaUnavailable') :
      tr('serverReporting', { count: sources.filter(s => s.quota).length, total: sources.length })}</p>}
    {!recent.length && !old.length && !missing && <p className="hint">{sources.some(s => s.quota === undefined) ?
      tr('settingsQuotaLoading') : sources.some(s => s.quota?.enabled) ? tr('settingsQuotaNoReadings') : tr('settingsQuotaMonitoringOff')}</p>}
  </>;
}

function versions(r: AgentRuntimeUpdateStatus) {
  const unknown = tr('settingsRuntimeVersionUnknown');
  const text = tr('settingsRuntimeVersionsRow', { running: r.runningVersion || unknown, installed: r.installedVersion || unknown });
  return r.pendingChanges?.includes('configuration') ? tr('settingsRuntimeVersionsRowConfigChanged', { versions: text }) : text;
}
function blockers(r: AgentRuntimeUpdateStatus) {
  if (r.blockerComposition) return tr('settingsRuntimeBlockersComposition', r.blockerComposition);
  if (r.blockers !== undefined) return tr('settingsRuntimeBlockersCount', { count: r.blockers });
  if (r.state === 'current') return tr('settingsRuntimeNoRestartNeeded');
  return r.autoRestartReady ? tr('settingsRuntimeNoBlockingSessions') : tr('settingsRuntimeActivityUnavailable');
}
export function AgentSettings({ client, owner, id, quota }: { client: Client; owner: boolean; id: string; quota?: Quota | null }) {
  const [selected, select] = useState(() => quotaSelection(id));
  const options = [...new Set([...Object.keys(quota?.providers ?? {}), ...(selected ?? [])])];
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [fresh, probe] = useState(0);
  async function change(action: () => Promise<unknown>, reload: () => void) {
    fail(''); setBusy(true);
    try { await action(); reload(); } catch (e) { fail(tr('settingsRuntimeActionFailed', { detail: errorText(e) })); } finally { setBusy(false); }
  }
  return <>
    {error && <p role="alert">{error}</p>}
    <Group title={tr('settingsManagedAgentRuntimesTitle')} hint={tr('settingsRuntimeOwnershipNotice')}>
      <Resource key={fresh} query={() => client.request('runtimes', fresh ? 'fresh' : null)}>{({ updates }) => <>
        {updates.map(r => {
          const pending = r.updateAvailable || r.state === 'pending' || !!r.pendingChanges?.length;
          return <div key={r.agent} className="setting"><AgentMark tool={r.agent}/>
            <span className="setting-copy"><span>{r.displayName}{pending && <em>{tr('settingsUpdateReady')}</em>}</span>
              <small>{versions(r)}</small><small>{blockers(r)}</small></span>
            {r.managed && owner && <button className={pending ? 'outline' : 'danger'} disabled={busy} onClick={() => {
              const [heading, body] = pending ?
                [tr('settingsRestartRuntimeConfirmTitle', { agentName: r.displayName }), r.restartWarning || tr('settingsRestartRuntimeConfirmBody')] :
                [tr('settingsForceRestartRuntimeConfirmTitle', { agentName: r.displayName }), tr('settingsForceRestartRuntimeConfirmBody')];
              if (confirm(heading + '\n\n' + body)) void change(() => client.request('restart', r.agent), () => probe(n => n + 1));
            }}>{pending ? tr('settingsRestartNow') : tr('settingsForceRestartRuntimeAction')}</button>}
          </div>;
        })}
        {!updates.length && <p className="hint">{t('This server manages no agent runtimes.')}</p>}
      </>}</Resource>
      {owner && <Resource query={() => client.request('policy', null)}>{(data, reload) =>
        <Choice title={tr('settingsAutomaticUpdatePolicyLabel')} hint={tr('settingsAutomaticUpdatePolicyHint')} disabled={busy}
          value={data.codexUpdatePolicy} options={[['when-detached', tr('settingsPolicyWhenDetached')], ['when-idle', tr('settingsPolicyWhenIdle')]]}
          change={policy => {
            if (policy === 'when-idle' && !confirm(tr('settingsIdleTerminalsDisconnectTitle') + '\n\n' + tr('settingsIdleTerminalsDisconnectBody'))) return;
            void change(() => client.request('policy', policy), reload);
          }}/>}</Resource>}
      <div className="setting-actions"><button className="outline" disabled={busy} onClick={() => probe(n => n + 1)}><RefreshCw/>{t('Check for updates')}</button>
        {owner && <button className="danger" disabled={busy} onClick={() => {
          if (confirm(tr('settingsRestartEverythingConfirmTitle') + '\n\n' + tr('settingsRestartEverythingConfirmBody')))
            void change(() => client.request('restartAll', null), () => {});
        }}><RotateCcw/>{tr('settingsRestartEverythingAction')}</button>}</div>
    </Group>
    <Group title={tr('settingsQuotaPanelTitle')} hint={tr('settingsQuotaReadOnlyNote')}>
      <Quotas sources={[{ name: '', quota }]}/>
      {quota?.enabled && !!options.length && <details className="older"><summary><ChevronRight/>{t('Overview')} · {tr('overviewQuotaChoose')}</summary>
        {options.map(key => <label className="bar" key={key}><input type="checkbox" checked={!selected || selected.includes(key)}
          onChange={e => {
            const next = e.target.checked ? [...(selected ?? []), key] : (selected ?? options).filter(k => k !== key);
            save(id + ':quota', next);
            select(next);
          }}/>{providerName(key)}</label>)}</details>}
      {owner && <Resource query={() => client.request('warnings', null)}>{(data, reload) =>
        <Toggle title={tr('settingsQuotaWarningsTitle')} hint={tr('settingsQuotaWarningsSubtitle')} checked={data.enabled} disabled={busy}
          change={value => void change(() => client.request('warnings', value), reload)}/>}</Resource>}
    </Group>
  </>;
}

function sameDay(report: Report, now: Date) {
  const { day, timezone } = report;
  if (day) return day.start === new Date(now).setHours(0, 0, 0, 0) && day.end === new Date(now).setHours(24, 0, 0, 0);
  const zone = (name?: string | null) => /^(Etc\/)?(GMT|UTC)$/.test(name ?? '') ? 'UTC' : name;
  return !!timezone && zone(timezone) === zone(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

const hourLabel = (hour: number) => String(hour).padStart(2, '0') + ':00';
const hours = Array.from({ length: 24 }, (_, i) => i);

export function Today({ sources, usage }: {
  sources: { name: string; color: number; usage?: Report | null }[]; usage(): void;
}) {
  const [metric, measure] = useState<keyof Totals>('tokens');
  const now = new Date();
  const day = windowOf('day', 0, now).from;
  const reports = sources.flatMap(({ name, color, usage: report }) => {
    const range = report?.range;
    if (!report?.totals || range && (!range.recognized || range.from !== day || range.to !== day)) return [];
    return [{ name, color, report }];
  });
  const sum = (field: keyof Totals) => reports.reduce((n, r) => n + r.report.totals[field], 0);
  const times = reports.map(r => r.report.activeTime?.activeMsSum ?? r.report.activeTime?.activeMs);
  const labels = { tokens: t('Tokens'), cost: t('Estimated cost'), requests: t('Messages'), time: t('Agent time') };
  const format = (n: number) => metric === 'cost' ? money(n) : metric === 'tokens' ? compactCount(n) : n.toLocaleString(document.documentElement.lang);
  const aligned = sources.length === 1 || reports.every(r => sameDay(r.report, now));
  const series = reports.map(({ name, color, report }) => {
    const values = new Map<number, number | null>();
    for (const b of report.hourly?.buckets ?? []) values.set(b.hour, values.has(b.hour) ? null : b[metric]);
    const data = hours.map(h => {
      const n = values.get(h);
      return n != null && Number.isFinite(n) && n >= 0 ? n : null;
    });
    return { name, color, total: report.totals[metric], data };
  });
  // Keep the first four saved positions even when a server is offline.
  const other = series.filter(s => s.color >= 4);
  const stacks = series.filter(s => s.color < 4);
  if (other.length) stacks.push({ name: t('Other'), color: 4, total: other.reduce((n, r) => n + r.total, 0),
    data: hours.map(h => other.some(r => r.data[h] == null) ? null : other.reduce((n, r) => n + r.data[h]!, 0)) });
  const columns = hours.map(h => {
    const future = h > now.getHours();
    const known = stacks.every(r => r.data[h] != null);
    const parts = future || !known ? [] : stacks.filter(r => r.data[h]! > 0);
    const total = parts.reduce((n, r) => n + r.data[h]!, 0);
    const label = hourLabel(h) + ' – ' + hourLabel(h + 1);
    return { h, label, future, known, parts, total };
  });
  const max = Math.max(...columns.map(c => c.total));
  const available = aligned && series.every(s => s.data.some(n => n != null));
  const loading = sources.some(s => s.usage === undefined);
  return <section className="activity">
    <header><h3>{tr('workspaceToday')}</h3>
      {sources.length > 1 && <small>{tr('serverReporting', { count: reports.length, total: sources.length })}</small>}
      <button onClick={usage}>{tr('workspaceUsageDetails')}<ChevronRight/></button></header>
    {!reports.length ? <p className="hint">{loading ? t('Loading…') : t('Totals unavailable for this period.')}</p> : <>
      <div className="figures">{(['tokens', 'time', 'cost', 'requests'] as const).map(key =>
        key === 'time' ? <div key={key}><small>{labels.time}</small><strong>{times.some(ms => ms == null) ? '—' :
          elapsed(times.reduce<number>((n, ms) => n + ms!, 0))}</strong></div> :
          <button key={key} aria-pressed={metric === key} onClick={() => measure(key)}><small>{labels[key]}</small>
            <strong>{key === 'cost' ? money(sum(key)) : key === 'tokens' ? <Count value={sum(key)}/> :
              sum(key).toLocaleString(document.documentElement.lang)}</strong></button>)}</div>
      {available ? <>
        <div className="hours">
          <small className="maximum">{format(max)}</small>
          {columns.map(({ h, label, known, parts, total, future }) => <div key={h}
            className={future || known ? 'hour' : 'hour unknown'} tabIndex={0} role="group"
            aria-label={label} aria-describedby={'hour-' + h}>
            {parts.slice().reverse().map(r => <i className={'series-' + r.color} key={r.color}
              style={{ height: Math.max(1, (127 * total / max - 2 * (parts.length - 1)) * r.data[h]! / total) + 'px' }}/>)}
            <div className="hour-tip" id={'hour-' + h} role="tooltip"><b>{label}</b>
              {future ? '—' : stacks.map(r => <span key={r.color}><i className={'series-' + r.color}/>{r.name}
                <em>{r.data[h] == null ? t('Unknown') : format(r.data[h])}</em></span>)}</div>
          </div>)}
        </div>
        <div className="axis" aria-hidden="true">{['00', '06', '12', '18', '23'].map(h => <small key={h}>{h}</small>)}</div>
        <table className="hour-table"><caption>{tr('workspaceToday')} · {labels[metric]}</caption>
          <thead><tr><th>{t('Time')}</th>{series.map(s => <th key={s.color}>{s.name}</th>)}</tr></thead>
          <tbody>{columns.map(({ h, label, future }) => <tr key={h}><th>{label}</th>
            {series.map(s => <td key={s.color}>{future ? '—' : s.data[h] == null ? t('Unknown') :
              metric === 'cost' ? money(s.data[h]) : s.data[h].toLocaleString(document.documentElement.lang)}</td>)}</tr>)}</tbody>
        </table>
      </> : <p className="hint">{aligned ? t('Hourly data is unavailable.') : t('Different day boundaries prevent an hourly comparison.')}</p>}
      <div className="legend">{stacks.map(r => r.color < 4 ?
        <span key={r.color}><i className={'series-' + r.color}/>{r.name}<b>{format(r.total)}</b></span> :
        <details key={r.color}><summary><i className="series-4"/>{r.name}<b>{format(r.total)}</b><ChevronRight/></summary>
          {other.map(s => <span key={s.color}>{s.name}<b>{format(s.total)}</b></span>)}</details>)}</div>
      {reports.some(r => r.report.sourceErrors?.length) && <p role="alert">{t('Some sources could not be included.')}</p>}
    </>}
  </section>;
}
