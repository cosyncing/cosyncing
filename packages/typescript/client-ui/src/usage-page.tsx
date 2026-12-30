import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Folder, RefreshCw, Share2 } from 'lucide-react';
import type { Report, Totals } from '@cosyncing/broker-client';
import type { Account, Host } from '@cosyncing/client-core';
import { Count, compactCount, elapsed } from './counts';
import { Resource } from './common';
import { formatMessage, t, tr } from './i18n';
import { AgentMark } from './session-list';
import { serverName, type Names } from './servers';
import { calendar, combine, dayMs, distinct, distribution, hourRange, money, periods, rangeLabel, shades,
  timeline, weekday, weekdays, windowOf, type Period, type ReportWindow } from './usage';
import { ShareUsage } from './usage-share';
import type { Quota } from './quota';
import { Limits } from './reports';

type Metric = keyof Totals;
type Activity = { report: Report; metric: Metric };
const metrics = ['tokens', 'cost', 'requests'] as const;
const metricName = (metric: Metric) => metric === 'cost' ? t('Estimated cost') : metric === 'requests' ? t('Messages') : t('Tokens');
const reading = (n: number | null | undefined, metric: Metric, full = false) => n == null ? '—' :
  metric === 'cost' ? full || n < 1000 ? money(n) : money(Math.round(n)).replace(/[.,]00(?=\D*$)/, '') : full ? n.toLocaleString(document.documentElement.lang) : compactCount(n);

// A share is a part of a whole, so it is drawn as one.
function Share({ part }: { part: number }) {
  const percent = part * 100;
  return <span className="share"><i style={{ background: `conic-gradient(var(--working) ${percent}%, var(--active) 0)` }}/>
    {percent > 0 && percent < 1 ? '<1%' : Math.round(percent) + '%'}</span>;
}
function Change({ percent }: { percent?: number | null }) {
  if (percent == null) return null;
  return <small title={t('Compared with the period before')}>{(percent > 0 ? '+' : '') + percent.toLocaleString(document.documentElement.lang,
    { maximumFractionDigits: Math.abs(percent) < 10 ? 1 : 0 }) + '%'}</small>;
}

type Bar = { key: string; label: string; tick?: string; value: number | null; open?(): void };
function Bars({ bars, metric, height }: { bars: Bar[]; metric: Metric; height: number }) {
  const max = Math.max(0, ...bars.map(b => b.value ?? 0));
  const peak = max ? bars.findIndex(b => b.value === max) : -1;
  const [focus, move] = useState<number>();
  // A server without daily figures still has totals. Say nothing about the days then.
  if (!bars.length) return null;
  if (!max) return <p className="hint">{tr('usageEnhancementNoReading')}</p>;
  return <div className="timeline" style={{ gridTemplateColumns: `repeat(${bars.length},minmax(0,1fr))` }}>
    <small className="maximum">{reading(max, metric)}</small>
    {bars.map((bar, i) => <div key={bar.key} className={'hour' + (i >= bars.length / 2 ? ' late' : '')} role={bar.open ? 'button' : 'group'} style={{ height }}
      aria-label={bar.label + ' · ' + reading(bar.value, metric, true) + ' ' + metricName(metric)}
      tabIndex={i === (focus ?? Math.max(0, peak)) ? 0 : -1} onFocus={() => move(i)} onClick={bar.open}
      onKeyDown={e => {
        const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (step) (e.currentTarget.parentElement!.querySelectorAll<HTMLElement>('.hour')[i + step])?.focus();
        else if (bar.open && (e.key === 'Enter' || e.key === ' ')) bar.open();
        else return;
        e.preventDefault();
      }}>
      {!!bar.value && <i className={i === peak ? 'peak' : undefined} style={{ height: Math.max(1.5, bar.value / max * 100) + '%' }}/>}
      <div className="hour-tip" aria-hidden="true"><b>{bar.label}</b>{reading(bar.value, metric)}</div>
    </div>)}
    {bars.map(bar => <small key={bar.key} aria-hidden="true">{bar.tick}</small>)}
  </div>;
}

type Line = Record<Metric, number | null> & { key: string; name: string; mark?: ReactNode; note?: string };
function Table({ title, name, lines, report, metric, measure, rest, hint }: Activity & {
  title: string; name: string; lines: Line[]; measure(metric: Metric): void; rest?: string; hint?: string;
}) {
  const [all, show] = useState(false);
  const sorted = [...lines].sort((a, b) => (b[metric] ?? -1) - (a[metric] ?? -1));
  const total = report.totals[metric];
  const sum = (m: Metric) => lines.reduce((n, line) => n + (line[m] ?? 0), 0);
  // Not every source names what it worked on. Say how much that leaves out.
  const left = { tokens: report.totals.tokens - sum('tokens'), cost: report.totals.cost - sum('cost'), requests: report.totals.requests - sum('requests') };
  const row = (line: Line, className?: string) => <tr key={line.key} className={className}>
    <th scope="row"><span>{line.mark}<span className="truncate" title={line.name}>{line.name}</span></span>{line.note && <small>{line.note}</small>}</th>
    {metrics.map(m => <td key={m} data-metric={m} aria-current={m === metric || undefined} title={reading(line[m], m, true)}>{reading(line[m], m)}</td>)}
    <td><Share part={total > 0 ? (line[metric] ?? 0) / total : 0}/></td></tr>;
  return <section className="breakdown" aria-label={title}>
    <table><thead><tr><th scope="col"><h3>{title}</h3></th>
      {metrics.map(m => <th key={m} scope="col" data-metric={m} aria-sort={m === metric ? 'descending' : undefined}>
        <button aria-pressed={m === metric} onClick={() => measure(m)}>{m === 'cost' ? t('Cost') : metricName(m)}</button></th>)}
      <th scope="col">%</th></tr></thead>
      <tbody>{sorted.slice(0, all ? undefined : 8).map(line => row(line))}
        {rest && total > 0 && left[metric] / total > .005 && row({ key: 'rest', name: rest, ...left }, 'rest')}</tbody></table>
    {!lines.length && <p className="hint">{hint ?? tr('usageEnhancementNoReading')}</p>}
    {sorted.length > 8 && <button className="more" aria-label={name} onClick={() => show(!all)}>{all ? t('Show less') :
      formatMessage('Show all {count}', { count: sorted.length })}</button>}
  </section>;
}

function Kinds({ report }: { report: Report }) {
  const { tokensIn, tokensOut, tokensCache } = report.totals;
  if (tokensIn == null || tokensOut == null || tokensCache == null) return null;
  const parts = [[t('Read from cache'), tokensCache, 0], [t('Input'), tokensIn, 1], [t('Output'), tokensOut, 2]] as const;
  const sum = parts.reduce((n, part) => n + part[1], 0);
  if (!sum) return null;
  let from = 0;
  return <section className="kinds" aria-label={t('Kinds of tokens')}><h3>{t('Kinds of tokens')}</h3><div>
    <svg viewBox="0 0 100 100" aria-hidden="true">{parts.map(([name, value, color]) => {
      const length = value / sum * 100;
      const arc = <circle key={name} className={'arc-' + color} cx="50" cy="50" r="41" pathLength="100"
        strokeDasharray={Math.max(0, length - 1.2) + ' 100'} strokeDashoffset={-from}/>;
      from += length;
      return arc;
    })}</svg>
    <dl>{parts.map(([name, value, color]) => <div key={name}><dt><i className={'series-' + color}/>{name}</dt>
      <dd><Count value={value}/></dd><dd>{value / sum < .01 && value ? '<1%' : Math.round(value / sum * 100) + '%'}</dd></div>)}</dl>
  </div></section>;
}

const fill = (shade: number) => 'color-mix(in srgb, var(--working) ' + shade * 100 + '%, var(--active))';
function Heatmap({ report, metric, period, range, open }: Activity & ReportWindow & { open(date: string): void }) {
  const cells = useMemo(() => {
    const dates = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium', timeZone: 'UTC' });
    const full = new Intl.NumberFormat(document.documentElement.lang);
    return calendar(report, period, range, metric).map(cell => {
      const { date, day } = cell;
      // The page shows short numbers and screen readers get the full ones.
      const lines = (count: (n: number) => string) => [dates.format(Date.parse(date)), ...day ? [
        count(day.tokens) + ' ' + t('tokens'), count(day.requests) + ' ' + t('requests'),
        ...metric === 'cost' ? [money(day.cost)] : [],
      ] : [tr('usageEnhancementNoReading')]];
      return { ...cell, label: lines(full.format).join(' · '), lines: lines(compactCount) };
    });
  }, [report, period, range, metric]);
  const [focus, move] = useState(() => Math.max(0, cells.findLastIndex(c => c.day)));
  const [hover, point] = useState<number>();
  const current = cells[hover ?? focus];
  if (!report.daily || !current) return null;
  return <section className="calendar">
    <h3>{tr('usageEnhancementActivity')}</h3>
    <div className="weeks" onMouseLeave={() => point(undefined)}>
      {weekdays.map(i => <small key={i} style={{ gridRow: i + 1, gridColumn: 1 }}>{weekday(i)}</small>)}
      {cells.map((cell, i) => <button key={cell.date} aria-label={cell.label} disabled={cell.future}
        tabIndex={focus === i ? 0 : -1} style={{ gridRow: cell.row + 1, gridColumn: cell.column + 2, backgroundColor: fill(cell.shade) }}
        onMouseEnter={() => point(cell.future ? undefined : i)} onFocus={() => { move(i); point(undefined); }} onClick={() => open(cell.date)}
        onKeyDown={e => {
          const step = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }[e.key];
          if (!step) return;
          e.preventDefault();
          e.currentTarget.parentElement!.querySelectorAll('button')[i + step]?.focus();
        }}/>)}
    </div>
    <div className="calendar-detail">
      <small>{current.lines.map((line, i) => <span key={i}>{line}</span>)}</small>
      <small className="heat-scale">{tr('usageLegendLess')}{shades.map(shade =>
        <i key={shade} style={{ backgroundColor: fill(shade) }}/>)}{tr('usageLegendMore')}</small></div>
  </section>;
}

function Rhythm({ report, metric, hourly }: Activity & { hourly: boolean }) {
  const { data, peak } = distribution(report, metric, hourly);
  if (peak < 0) return null;
  const label = (i: number) => hourly ? hourRange(i) : weekday(i, 'long');
  return <section><h4>{hourly ? tr('usageWhenPeakHour') : tr('usageWhenPeakDay')}<strong>{label(peak)}</strong></h4>
    <Bars metric={metric} height={84} bars={data.map((value, i) => ({ key: String(i), label: label(i), value,
      tick: hourly ? i % 6 ? undefined : String(i).padStart(2, '0') : weekday(i) }))}/></section>;
}

function ReportView({ report, period, range, metric, measure, open, share }: ReportWindow & {
  report: Report; metric: Metric; measure(metric: Metric): void; open(date: string): void; share?: ReactNode;
}) {
  if (!report.totals) return <p>{t('Totals unavailable for this period.')}</p>;
  const { activeTime, comparison } = report;
  const time = activeTime?.activeMsSum ?? activeTime?.activeMs;
  const agents: Line[] = (report.tools ?? []).map(x => ({ ...x, key: x.tool, name: x.label || x.tool, mark: <AgentMark tool={x.tool}/>,
    note: [x.activeMs && elapsed(x.activeMs),
      x.sessions && formatMessage('{count} sessions', { count: x.sessions.toLocaleString(document.documentElement.lang) })].filter(Boolean).join(' · ') }));
  const models = new Map<string, Line>();
  for (const x of [...report.topModelsByTokens ?? [], ...report.topModelsByCost ?? []]) models.set(x.name, { ...x, key: x.name });
  const projects: Line[] = (report.projects?.rows ?? []).map(x => ({ ...x, key: x.project, name: x.project, mark: <Folder/> }));
  const table = { report, metric, measure };
  return <>
    <div className="report-summary">
      <div className="metrics">{metrics.map(m => <button key={m} aria-pressed={metric === m} onClick={() => measure(m)}>
        <span>{metricName(m)}</span><b>{m === 'cost' ? money(report.totals[m]) : <Count value={report.totals[m]}/>}</b>
        <Change percent={comparison?.[(m + 'Pct') as 'tokensPct']}/></button>)}
        {time != null && <div><span>{t('Agent time')}</span><b>{elapsed(time)}</b><Change percent={activeTime?.activeMsPct}/></div>}</div>
      {share}
    </div>
    <section className="over-time" aria-label={metricName(metric)}>
      <Bars metric={metric} height={132} bars={timeline(report, period, range, metric).map(bar => ({ ...bar,
        open: bar.date ? () => open(bar.date!) : undefined }))}/></section>
    <div className="breakdowns">
      <Table {...table} title={t('Agents')} name={t('All agents')} lines={agents}/>
      <Table {...table} title={t('Models')} name={t('All models')} lines={[...models.values()]} rest={t('Other models')}/>
      <Table {...table} title={t('Projects')} name={t('All projects')} lines={projects} rest={projects.length ? t('Without a project') : undefined}
        hint={report.projectsUnavailable ? t('Project names are shown only to the owner of the server.') : undefined}/>
      <Kinds report={report}/>
    </div>
    <div className="rhythm">
      {period !== 'day' && <Rhythm report={report} metric={metric} hourly/>}
      {(period === 'month' || period === 'year' || period === 'all') && <Rhythm report={report} metric={metric} hourly={false}/>}
    </div>
    {(period === 'year' || period === 'all') && <Heatmap key={metric} report={report} period={period} metric={metric} range={range} open={open}/>}
    {!!report.sourceErrors?.length && <p role="alert">{t('Some sources could not be included.')}</p>}
  </>;
}

export function Usage({ host, accounts, account, all, scope, names, quota }: {
  host: Host; accounts: Account[]; account: Account; all: boolean; scope: ReactNode; names: Names; quota(id: string): Quota | null | undefined;
}) {
  const [period, choose] = useState<Period>('week');
  const [back, step] = useState(0);
  // Held here, so it survives the report being replaced for another period.
  const [metric, measure] = useState<Metric>('tokens');
  const [sharing, share] = useState(false);
  const day = useRef<HTMLButtonElement>(null);
  const range = useMemo(() => windowOf(period, back), [period, back]);
  const targets = all ? [...new Map([...accounts, account].map(a => [a.origin, a])).values()] : [account];
  function open(date: string) {
    step((Date.parse(windowOf('day').from) - Date.parse(date)) / dayMs);
    choose('day');
    day.current?.focus();
    day.current?.scrollIntoView({ block: 'nearest' });
  }
  async function query(window: ReportWindow['range']) {
    const answers = await Promise.allSettled(targets.map(a => host.client(a.id).request('usage', window)));
    const results = answers.flatMap(a => a.status === 'fulfilled' ? [a.value] : []);
    const failed = answers.find(a => a.status === 'rejected');
    if (!results.length) throw failed?.reason;
    const readings = answers.flatMap((a, i) => a.status === 'fulfilled' && a.value.data.totals ? [{ name: serverName(targets[i]!, names), report: a.value.data }] : []);
    const sources = distinct(readings, !!window.from && window.from === window.to);
    return { data: sources.length > 1 ? combine(sources.map(s => s.report)) : sources[0]?.report ?? results[0]!.data,
      shared: sources.filter(s => s.names.length > 1).map(s => s.names.join(' · ')), cachedAt: Math.min(...results.map(r => r.cachedAt)),
      recapUrl: targets.length > 1 ? undefined : results[0]!.recapUrl,
      missing: targets.filter((_, i) => answers[i]!.status === 'rejected').map(a => serverName(a, names)) };
  }
  const id = (all ? 'usage:all:' : 'usage:') + JSON.stringify(range);
  return <div className="usage-report"><header className="usage-head"><h2>{tr('usageHubTileTitle')}</h2>{scope}</header>
    <Limits key={String(all)} id={account.id} sources={targets.map(a => ({ name: serverName(a, names), quota: quota(a.id) }))}/>
    <div className="bar usage-range">
      <div className="segments">{periods.map(([id, label]) =>
        <button key={id} ref={id === 'day' ? day : undefined} aria-pressed={period === id} onClick={() => { choose(id); step(0); }}>{tr(label)}</button>)}</div>
      {period !== 'all' && <div className="usage-dates"><button title={t('Previous period')} onClick={() => step(back + 1)}><ChevronLeft/></button>
        <small>{rangeLabel(range)}</small>
        <button title={t('Next period')} disabled={!back} onClick={() => step(back - 1)}><ChevronRight/></button></div>}
    </div>
    <Resource name={id} key={id} query={() => query(range)}>{(result, retry) => <>
      {!!result.missing.length && <p className="hint" role="status">{formatMessage('Without {servers}, which did not answer.', { servers: result.missing.join(', ') })}</p>}
      <ReportView metric={metric} measure={measure} report={result.data} period={period} range={range} open={open}
        share={<button className="outline" onClick={() => share(true)}><Share2/>{tr('usageShareTitle')}</button>}/>
      {sharing && <ShareUsage host={host} load={window => query(window).then(r => r.data)} scope={all ? 'all' : ''}
        report={result.data} period={period} range={range} close={() => share(false)}/>}
      <footer className="bar"><small>{formatMessage('Updated {time}', { time: new Date(result.cachedAt).toLocaleString(document.documentElement.lang) })}
        {result.data.timezone && ' · ' + tr('usageWhenTz', { zone: result.data.timezone })}
        {!!result.shared.length && <><br/>{formatMessage('Counted once, because it is the same usage: {servers}', { servers: result.shared.join('; ') })}</>}</small>
        {result.recapUrl && /^https?:\/\//i.test(result.recapUrl) && <a target="_blank" rel="noopener noreferrer" href={result.recapUrl}>{t('Tokdash recap')}</a>}
        <button onClick={retry} title={t('Refresh report')}><RefreshCw/></button></footer>
    </>}</Resource>
  </div>;
}
