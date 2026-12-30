import type { Report, Totals } from '@cosyncing/broker-client';
import { msg, tr } from './i18n';

export const money = (n: number) => Number.isFinite(n) ? n.toLocaleString(document.documentElement.lang,
  { style: 'currency', currency: 'USD', maximumFractionDigits: n && Math.abs(n) < .01 ? 4 : 2 }) : '—';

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

// Older brokers only supplied the zone name. Prefer both midnights, even on a DST change.
export function sameDay({ day, timezone }: Report, now: Date) {
  if (day) return day.start === new Date(now).setHours(0, 0, 0, 0) && day.end === new Date(now).setHours(24, 0, 0, 0);
  const zone = (name: string) => /^(Etc\/)?(GMT|UTC)$/.test(name) ? 'UTC' : name;
  return !!timezone && zone(timezone) === zone(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

export const hourLabel = (hour: number) => String(hour).padStart(2, '0') + ':00';
export const hours = Array.from({ length: 24 }, (_, i) => i);
export const hourRange = (hour: number) => tr('usageHourRange', { from: hourLabel(hour), to: hourLabel(hour + 1) });
export const weekdays = [0, 1, 2, 3, 4, 5, 6];
export const weekday = (index: number, style: 'short' | 'long' = 'short') =>
  new Date(2024, 0, index + 1).toLocaleDateString(document.documentElement.lang, { weekday: style });
const dayLabel = (date: string) => new Date(date + 'T00:00:00').toLocaleDateString(document.documentElement.lang,
  { day: 'numeric', month: 'short', year: 'numeric' });

export function distribution(report: Report, metric: keyof Totals, byHour: boolean) {
  const values = new Map<number, number | null>();
  for (const b of (byHour ? report.hourly : report.weekday)?.buckets ?? []) {
    const index = 'hour' in b ? b.hour : b.weekday;
    const value = b[metric];
    values.set(index, values.has(index) || !Number.isFinite(value) || value < 0 ? null : value);
  }
  const data = (byHour ? hours : weekdays).map(i => values.get(i) ?? null);
  const max = Math.max(...data.map(n => n ?? 0));
  return { data, max, peak: max ? data.indexOf(max) : -1 };
}

export type ReportWindow = { period: Period; range: ReturnType<typeof windowOf> };
export function rangeLabel({ from, to }: ReportWindow['range']) {
  return from === to ? dayLabel(from) : tr('usageCardRange', { from: dayLabel(from), to: dayLabel(to) });
}

export const dayMs = 86400000;
export const shades = [0, .4, .6, .8, 1];

export function calendar(report: Report, period: Period, range: ReportWindow['range'], metric: keyof Totals) {
  const days = new Map(report.daily?.filter(d => d.date >= range.from && d.date <= range.to).map(d => [d.date, d]));
  const first = period === 'all' ? [...days.keys()].sort()[0] : range.from;
  if (!first) return [];
  const start = Date.parse(first);
  const end = new Date(range.to);
  if (period === 'week') end.setUTCDate(end.getUTCDate() + (7 - end.getUTCDay()) % 7);
  if (period === 'month') end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const offset = (new Date(start).getUTCDay() + 6) % 7;
  // One server ranks its own days by tokens. Equal readings share the same upper rank.
  const served = metric === 'tokens' && [...days.values()].some(d => d.intensity != null);
  const values = served ? [] : [...days.values()].map(d => d[metric]).filter(n => n > 0).sort((a, b) => a - b);
  const ranks = new Map(values.map((n, i) => [n, Math.ceil(4 * (i + 1) / values.length)]));
  return Array.from({ length: 1 + (end.getTime() - start) / dayMs }, (_, i) => {
    const date = iso(start + i * dayMs);
    const day = days.get(date);
    const rank = day && (served ? day.intensity : ranks.get(day[metric]));
    return { date, day, future: date > range.to, row: (offset + i) % 7, column: Math.floor((offset + i) / 7),
      shade: shades[rank ?? 0] ?? 0 };
  });
}

// The one chart of time: hours of a day, days of a week or month, months of a year.
export function timeline(report: Report, period: Period, range: ReportWindow['range'], metric: keyof Totals) {
  const lang = document.documentElement.lang;
  if (period === 'day') return distribution(report, metric, true).data.map((value, h) =>
    ({ key: String(h), label: hourRange(h), tick: h % 3 ? undefined : String(h).padStart(2, '0'), value, date: undefined }));
  const cells = report.daily ? calendar(report, period, range, metric) : [];
  if (period === 'week' || period === 'month') {
    const name = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'UTC' });
    return cells.map(({ date, day, row, future }) => ({ key: date, label: name.format(Date.parse(date)),
      value: future ? null : day?.[metric] ?? 0, date: future ? undefined : date,
      tick: period === 'week' ? weekday(row) : Number(date.slice(8)) % 7 === 1 ? String(Number(date.slice(8))) : undefined }));
  }
  const months = Map.groupBy(cells.filter(c => !c.future), c => c.date.slice(0, 7));
  const long = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const short = new Intl.DateTimeFormat(lang, { month: 'short', timeZone: 'UTC' });
  return [...months].map(([month, days]) => ({ key: month, label: long.format(Date.parse(month)), date: undefined,
    tick: months.size <= 12 || month.endsWith('-01') ? months.size > 12 ? month.slice(0, 4) : short.format(Date.parse(month)) : undefined,
    value: days.reduce((n, c) => n + (c.day?.[metric] ?? 0), 0) }));
}

const add = (a?: number | null, b?: number | null) => a == null && b == null ? null : (a ?? 0) + (b ?? 0);
function merge<T extends Totals>(lists: (T[] | null | undefined)[], key: (row: T) => string | number, extra?: (sum: T, row: T) => object) {
  const rows = new Map<string | number, T>();
  for (const row of lists.flatMap(list => list ?? [])) {
    const id = key(row), sum = rows.get(id);
    rows.set(id, sum ? { ...sum, tokens: sum.tokens + row.tokens, cost: sum.cost + row.cost, requests: add(sum.requests, row.requests)!,
      ...extra?.(sum, row) } : { ...row });
  }
  return [...rows.values()];
}
// Servers can read the same Tokdash, for example on Windows and in WSL. What
// has ended is then the same in every hour or day. Only the last one can
// differ, because each server keeps its report for some minutes.
function sameSource(a: Report, b: Report, oneDay: boolean) {
  const hours = [a, b].map(r => r.hourly?.buckets.map(row => ({ ...row, at: row.hour })));
  // In a longer period every hour adds up its days, also the one still running.
  const days = [a, b].map(r => r.daily?.map(row => ({ ...row, at: Date.parse(row.date) })));
  for (const pair of oneDay ? [hours] : [days, hours]) {
    const [x, y] = pair.map(rows => (rows ?? []).filter(r => r.tokens || r.requests).sort((p, q) => p.at - q.at));
    const last = Math.min(x!.at(-1)?.at ?? 0, y!.at(-1)?.at ?? 0);
    const [p, q] = [x!, y!].map(rows => rows.filter(r => r.at < last).map(r => [r.at, r.tokens, r.requests]).join());
    if (p || q) return p === q;
  }
  return a.totals.tokens > 0 && a.totals.tokens === b.totals.tokens && a.totals.requests === b.totals.requests;
}
export function distinct<T extends { name: string; report: Report }>(readings: T[], oneDay: boolean) {
  const sources: (T & { names: string[] })[] = [];
  for (const reading of readings) {
    const i = sources.findIndex(s => sameSource(s.report, reading.report, oneDay));
    const known = sources[i];
    if (!known) { sources.push({ ...reading, names: [reading.name] }); continue; }
    const names = [...known.names, reading.name];
    sources[i] = { ...known, name: names.join(' · '), names,
      report: reading.report.totals.tokens > known.report.totals.tokens ? reading.report : known.report };
  }
  return sources;
}

// Several servers as one report. Each counts its own hours and days.
export function combine(reports: Report[]): Report {
  const sum = (of: (report: Report) => number | null | undefined) => reports.map(of).reduce<number | null>((n, value) => add(n, value), null);
  const totals = { tokens: sum(r => r.totals.tokens)!, cost: sum(r => r.totals.cost)!, requests: sum(r => r.totals.requests)!,
    tokensIn: sum(r => r.totals.tokensIn), tokensOut: sum(r => r.totals.tokensOut), tokensCache: sum(r => r.totals.tokensCache) };
  const change = (now: number, before: (report: Report) => number | null | undefined) => {
    const previous = reports.every(r => before(r) != null) ? sum(before) : null;
    return previous ? (now - previous) / previous * 100 : null;
  };
  const zones = new Set(reports.map(r => r.timezone));
  type Rows<T> = (Totals & T)[];
  return { totals, timezone: zones.size === 1 ? reports[0]!.timezone : undefined,
    comparison: { tokensPct: change(totals.tokens, r => r.comparison?.tokensPrev), costPct: change(totals.cost, r => r.comparison?.costPrev),
      requestsPct: change(totals.requests, r => r.comparison?.requestsPrev) },
    activeTime: { activeMs: null, activeMsSum: sum(r => r.activeTime?.activeMsSum ?? r.activeTime?.activeMs), sessions: sum(r => r.activeTime?.sessions) },
    tools: merge(reports.map(r => r.tools as Rows<NonNullable<Report['tools']>[number]>), x => x.tool, (a, b) =>
      ({ sessions: add(a.sessions, b.sessions), activeMs: add(a.activeMs, b.activeMs) })),
    topModelsByTokens: merge(reports.map(r => [...new Map([...r.topModelsByTokens ?? [], ...r.topModelsByCost ?? []]
      .map(m => [m.name, m as Totals & { name: string }])).values()]), x => x.name),
    projects: { rows: merge(reports.map(r => r.projects?.rows), x => x.project) },
    projectsUnavailable: reports.every(r => r.projectsUnavailable) ? 'owner-only' : null,
    hourly: { buckets: merge(reports.map(r => r.hourly?.buckets), x => x.hour) },
    weekday: { buckets: merge(reports.map(r => r.weekday?.buckets), x => x.weekday) },
    daily: merge(reports.map(r => r.daily), x => x.date, () => ({ intensity: null })).map(day => reports.length > 1 ? { ...day, intensity: null } : day),
    sourceErrors: reports.flatMap(r => r.sourceErrors ?? []) };
}
