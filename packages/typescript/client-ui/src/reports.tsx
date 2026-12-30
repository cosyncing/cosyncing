import { formatMessage, t, tr, msg } from './i18n';
import { useEffect, useState } from 'react';
import { ChevronRight, Clock, RefreshCw, RotateCcw } from 'lucide-react';
import { compactCount, Count, elapsed } from './counts';
import type { AgentRuntimeUpdateStatus } from '@cosyncing/protocol';
import type { Client, Report, Totals } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { quotaCards, type Bucket, type Quota } from './quota';
import { quotaSelection } from './preferences';
import { Busy, Resource, save } from './common';
import { saveLater } from './saved';
import { when } from './tools';
import { AgentMark } from './session-list';
import { Choice, Group, Toggle } from './fields';
import { distinct, distribution, hourRange, hours, money, sameDay, windowOf } from './usage';

export type Reading = {
  day: string; usage?: Report | null; quota?: Quota | null;
  pending: Map<'usage' | 'quota', Promise<void>>; saved?: boolean; failed?: boolean;
};

// Keep in-flight reads across server switches. Each response can paint on its own.
// The Usage page loads its own figures and only needs the limits.
export function useReports(host: Host, accounts: Account[], cache: Map<string, Reading>, wanted: 'all' | 'quota' | undefined, revision: number) {
  const [, update] = useState(0);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    function scan() {
      const range = windowOf('day');
      for (const account of accounts) {
        const { id } = account;
        let reading = cache.get(id);
        if (!reading || reading.day !== range.from) {
          reading = { day: range.from, pending: new Map(), quota: reading?.quota };
          cache.set(id, reading);
        }
        const client = host.client(id);
        if (!reading.pending.size) reading.failed = false;
        if (wanted === 'all' && !reading.pending.has('usage'))
          reading.pending.set('usage', client.request('usage', range).then(({ data }) => {
            reading.usage = data;
            if (cache.get(id) === reading) saveLater(host, account, 'usage', () => ({ day: range.from, usage: data }));
          }, () => { reading.usage ??= null; reading.failed = true; }));
        if (!reading.pending.has('quota'))
          reading.pending.set('quota', client.request('quota', null).then(({ data }) => {
            reading.quota = data;
            if (cache.get(id) === reading) saveLater(host, account, 'quota', () => ({ quota: data }));
          }, () => { reading.quota ??= null; reading.failed = true; }));
        for (const [kind, request] of reading.pending) void request.then(() => {
          if (reading.pending.get(kind) === request) reading.pending.delete(kind);
          if (!reading.pending.size && wanted === 'all') reading.saved = false;
          if (active) update(n => n + 1);
        });
      }
    }
    scan();
    const timer = setInterval(() => { if (!document.hidden) scan(); }, 60000);
    return () => { active = false; clearInterval(timer); };
  }, [wanted, revision, accounts, host, cache]);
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
function Reset({ seconds, compact }: { seconds?: number | null; compact?: boolean }) {
  const at = new Date((seconds ?? NaN) * 1000);
  if (!seconds || !Number.isFinite(at.getTime())) return null;
  const minutes = Math.ceil((at.getTime() - Date.now()) / 60000);
  const text = minutes < 1 ? at.toLocaleDateString(document.documentElement.lang) : minutes < 60 ? tr('settingsQuotaResetsInMinutes', { count: minutes }) :
    minutes < 1440 ? tr('settingsQuotaResetsInHours', { count: Math.round(minutes / 60) }) :
      tr('settingsQuotaResetsInDays', { count: Math.round(minutes / 1440) });
  if (compact && minutes > 0) {
    const count = minutes < 60 ? minutes : Math.round(minutes / (minutes < 1440 ? 60 : 1440));
    const unit = minutes < 60 ? 'minute' : minutes < 1440 ? 'hour' : 'day';
    const name = new Intl.NumberFormat(document.documentElement.lang, { style: 'unit', unit, unitDisplay: 'narrow' })
      .formatToParts(count).find(part => part.type === 'unit')?.value;
    const short = count.toLocaleString(document.documentElement.lang) + ' ' + name;
    return <time dateTime={at.toISOString()} title={text} aria-label={text}>{short}</time>;
  }
  return <time dateTime={at.toISOString()} title={at.toLocaleString(document.documentElement.lang)}>{text}</time>;
}
const providerName = (id: string) => providers[id] ?? title(id);
export function Quotas({ sources, compact }: { compact?: boolean; sources: { name: string; quota?: Quota | null; selected?: string[] }[] }) {
  const { recent, old } = quotaCards(sources, Date.now() / 1000);
  const missing = sources.filter(s => s.quota === null).length;
  function grid(cards: typeof recent) {
    return <div className="quotas">{cards.map(({ reading, servers }, i) => <section key={i} aria-label={providerName(reading.id)}>
      <h4><AgentMark tool={reading.id}/>{providerName(reading.id)}<small>{reading.plan}</small>
        {reading.failed && !!reading.captured && <small className="captured" title={t('Could not update. This is the last reading.')}>
          <Clock/>{when(reading.captured * 1000)}</small>}</h4>
      <div className="gauges">{reading.buckets.map(bucket => {
        const left = bucket.remaining_percent;
        const name = windowName(reading.id, bucket);
        const known = !bucket.unlimited && left != null;
        const text = bucket.unlimited ? t('Unlimited') : left == null ? '—' : tr('settingsQuotaPercentRemaining', { percent: Math.round(left) });
        return <div className="quota" key={bucket.bucket}>
          <span className="gauge" role={known ? 'meter' : 'img'} aria-label={name} {...known && { 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': left }}
            aria-valuetext={text} title={text} data-low={!known ? undefined : left <= 10 ? 'critical' : left <= 25 ? 'low' : undefined}>
            <svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17.5"/>
              {(known || bucket.unlimited) && <circle cx="20" cy="20" r="17.5" pathLength="100" strokeDasharray={(bucket.unlimited ? 100 : left) + ' 100'}/>}</svg>
            <b>{bucket.unlimited ? '∞' : left == null ? '—' : Math.round(left)}{known && <small>%</small>}</b></span>
          <span className="truncate" title={name}>{name}</span><small><Reset compact={compact} seconds={bucket.resets_at}/></small></div>;
      })}</div>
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
    {!recent.length && !old.length && !missing && (sources.some(s => s.quota === undefined) ?
      <Busy shape="quota"/> : <p className="hint">{sources.some(s => s.quota?.enabled) ? tr('settingsQuotaNoReadings') : tr('settingsQuotaMonitoringOff')}</p>)}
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
// What each account has left, with the choice of what Overview shows.
export function Limits({ sources, id }: { sources: { name: string; quota?: Quota | null }[]; id: string }) {
  const [selected, select] = useState(() => quotaSelection(id));
  const options = [...new Set([...sources.flatMap(s => Object.keys(s.quota?.providers ?? {})), ...(selected ?? [])])];
  return <section className="limits"><h3>{tr('settingsQuotaPanelTitle')}</h3>
    <Quotas sources={sources}/>
    {sources.some(s => s.quota?.enabled) && !!options.length && <details className="older"><summary><ChevronRight/>{t('Overview')} · {tr('overviewQuotaChoose')}</summary>
      {options.map(key => <label className="bar" key={key}><input type="checkbox" checked={!selected || selected.includes(key)}
        onChange={e => {
          const next = e.target.checked ? [...(selected ?? []), key] : (selected ?? options).filter(k => k !== key);
          save(id + ':quota', next);
          select(next);
        }}/>{providerName(key)}</label>)}</details>}
  </section>;
}
export function AgentSettings({ client, owner }: { client: Client; owner: boolean }) {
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
      <Resource name="runtimes" key={fresh} query={() => client.request('runtimes', fresh ? 'fresh' : null)}>{({ updates }) => <>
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
      {owner && <Resource name="policy" query={() => client.request('policy', null)}>{(data, reload) =>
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
  </>;
}

export function Today({ sources, usage }: {
  sources: { name: string; color: number; usage?: Report | null }[]; usage(): void;
}) {
  const [metric, measure] = useState<keyof Totals>('tokens');
  const now = new Date();
  const day = windowOf('day', 0, now).from;
  const readings = sources.flatMap(({ name, color, usage: report }) => {
    const range = report?.range;
    if (!report?.totals || range && (!range.recognized || range.from !== day || range.to !== day)) return [];
    return [{ name, color, report, aligned: sources.length === 1 || sameDay(report, now) }];
  });
  const reports = distinct(readings, true);
  const sum = (field: keyof Totals) => reports.reduce((n, r) => n + r.report.totals[field], 0);
  const times = reports.map(r => r.report.activeTime?.activeMsSum ?? r.report.activeTime?.activeMs);
  const labels = { tokens: t('Tokens'), cost: t('Estimated cost'), requests: t('Messages'), time: t('Agent time') };
  const format = (n: number) => metric === 'cost' ? money(n) : metric === 'tokens' ? compactCount(n) : n.toLocaleString(document.documentElement.lang);
  // Filter before grouping shared readings so a remote name or bucket cannot enter a local series.
  const local = readings.filter(r => r.aligned);
  const hourly = local.length === readings.length ? reports : distinct(local, true);
  // Counted in the totals, so the legend says where the rest of them is.
  const elsewhere = reports.filter(({ aligned, report: { totals } }) => !aligned && (totals.tokens || totals.requests || totals.cost));
  const series = hourly.map(({ name, color, report }) => {
    const { data } = distribution(report, metric, true);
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
    const label = hourRange(h);
    return { h, label, future, known, parts, total };
  });
  const max = Math.max(...columns.map(c => c.total));
  const available = series.length > 0 && series.every(s => s.data.some(n => n != null));
  const loading = sources.some(s => s.usage === undefined);
  return <section className="activity">
    <header><h3>{tr('workspaceToday')}</h3>
      {sources.length > 1 && <small>{tr('serverReporting', { count: readings.length, total: sources.length })}</small>}
      <button onClick={usage}>{tr('workspaceUsageDetails')}<ChevronRight/></button></header>
    {!reports.length ? loading ? <Busy shape="chart"/> : <p className="hint">{t('Totals unavailable for this period.')}</p> : <>
      <div className="figures">{(['tokens', 'time', 'cost', 'requests'] as const).map(key =>
        key === 'time' ? <div key={key}><small>{labels.time}</small><strong>{times.some(ms => ms == null) ? '—' :
          elapsed(times.reduce<number>((n, ms) => n + ms!, 0))}</strong></div> :
          <button key={key} aria-pressed={metric === key} onClick={() => measure(key)}><small>{labels[key]}</small>
            <strong>{key === 'cost' ? money(sum(key)) : key === 'tokens' ? <Count value={sum(key)}/> :
              sum(key).toLocaleString(document.documentElement.lang)}</strong></button>)}</div>
      {available ? <>
        <div className="hours">
          {columns.map(({ h, label, known, parts, total, future }) => <div key={h}
            className={future || known ? 'hour' : 'hour unknown'} tabIndex={0} role="group"
            aria-label={label} aria-describedby={'hour-' + h}>
            {parts.slice().reverse().map(r => <i className={'series-' + r.color} key={r.color}
              style={{ height: Math.max(1, (111 * total / max - 2 * (parts.length - 1)) * r.data[h]! / total) + 'px' }}/>)}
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
      </> : <p className="hint">{series.length ? t('Hourly data is unavailable.') : t('Different day boundaries prevent an hourly comparison.')}</p>}
      {sources.length > 1 && <div className="legend">{stacks.map(r => r.color < 4 ?
        <span key={r.color}><i className={'series-' + r.color}/>{r.name}<b>{format(r.total)}</b></span> :
        <details key={r.color}><summary><i className="series-4"/>{r.name}<b>{format(r.total)}</b><ChevronRight/></summary>
          {other.map(s => <span key={s.color}>{s.name}<b>{format(s.total)}</b></span>)}</details>)}
        {series.length > 0 && elsewhere.map(({ name, report }) => <span key={name} className="elsewhere"><i/>{name}<b>{format(report.totals[metric])}</b>
          <small>{t('Another time zone, not in the chart')}</small></span>)}</div>}
      {reports.some(r => r.report.sourceErrors?.length) && <p role="alert">{t('Some sources could not be included.')}</p>}
    </>}
  </section>;
}
