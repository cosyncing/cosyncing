import { formatMessage, t, tr, msg } from './i18n';
import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, RefreshCw, RotateCcw } from 'lucide-react';
import { compactCount, Count, elapsed } from './counts';
import type { AgentRuntimeUpdateStatus } from '@cosyncing/protocol';
import type { Client, Report, Result, Totals } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { Resource, download } from './common';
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

type Providers = NonNullable<Result<'quota'>['data']['providers']>;
type Bucket = NonNullable<Providers[string]['buckets']>[number];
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
  return label || tr('settingsQuotaWindowGeneric');
}
function Reset({ seconds }: { seconds?: number | null }) {
  const at = new Date((seconds ?? NaN) * 1000);
  if (!seconds || !Number.isFinite(at.getTime())) return null;
  const minutes = Math.ceil((at.getTime() - Date.now()) / 60000);
  const text = minutes < 1 ? tr('settingsQuotaResetsSoon') : minutes < 60 ? tr('settingsQuotaResetsInMinutes', { count: minutes }) :
    minutes < 1440 ? tr('settingsQuotaResetsInHours', { count: Math.round(minutes / 60) }) :
      tr('settingsQuotaResetsInDays', { count: Math.round(minutes / 1440) });
  return <time dateTime={at.toISOString()} title={at.toLocaleString(document.documentElement.lang)}>{text}</time>;
}
export function Quotas({ client }: { client: Client }) {
  return <Resource query={() => client.request('quota', null)}>{({ data }) => {
    if (!data.enabled) return <p className="hint">{tr('settingsQuotaMonitoringOff')}</p>;
    const rows = Object.entries(data.providers ?? {}).filter(([, p]) => p.buckets?.length);
    if (!rows.length) return <p className="hint">{tr('settingsQuotaNoReadings')}</p>;
    return <div className="quotas">{rows.map(([id, provider]) => <section key={id}>
      <h4><AgentMark tool={id}/>{providers[id] ?? title(id)}</h4>
      {provider.buckets!.map(bucket => {
        const left = bucket.remaining_percent;
        const name = windowName(id, bucket);
        return <div className="quota" key={bucket.bucket}><span>{name}</span>
          {left == null ? <span/> : <meter aria-label={name} min={0} max={100} value={left} data-low={left <= 10 ? 'critical' : left <= 25 ? 'low' : undefined}/>}
          <span>{left == null ? '—' : tr('settingsQuotaPercentRemaining', { percent: Math.round(left) })}</span>
          <small><Reset seconds={bucket.resets_at}/></small></div>;
      })}</section>)}</div>;
  }}</Resource>;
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
      <Quotas client={client}/>
      {owner && <Resource query={() => client.request('warnings', null)}>{(data, reload) =>
        <Toggle title={tr('settingsQuotaWarningsTitle')} hint={tr('settingsQuotaWarningsSubtitle')} checked={data.enabled} disabled={busy}
          change={value => void change(() => client.request('warnings', value), reload)}/>}</Resource>}
    </Group>
  </>;
}

// The overview shows one day. Reading it can start a scan on the server, so
// it loads beside the session list and never holds it back.
export function Today({ client }: { client: Client }) {
  return <Resource query={() => client.request('usage', windowOf('day'))}>{({ data }) => <>
    {data.totals ? <div className="figures">
      {data.activeTime?.activeMs != null && <div>{t('Time')}<strong>{elapsed(data.activeTime.activeMs)}</strong></div>}
      <div>{t('Tokens')}<strong><Count value={data.totals.tokens}/></strong></div>
      <div>{t('Estimated cost')}<strong>{money(data.totals.cost)}</strong></div>
      <div>{t('requests')}<strong><Count value={data.totals.requests}/></strong></div>
    </div> : <p className="hint">{t('Totals unavailable for this period.')}</p>}
    {!!data.sourceErrors?.length && <p role="alert">{t('Some sources could not be included.')}</p>}
  </>}</Resource>;
}
