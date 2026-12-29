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
  // Only token quartiles are served. Equal readings share the same upper rank.
  const values = metric === 'tokens' ? [] : [...days.values()].map(d => d[metric]).filter(n => n > 0).sort((a, b) => a - b);
  const ranks = new Map(values.map((n, i) => [n, Math.ceil(4 * (i + 1) / values.length)]));
  return Array.from({ length: 1 + (end.getTime() - start) / dayMs }, (_, i) => {
    const date = iso(start + i * dayMs);
    const day = days.get(date);
    const rank = day && (metric === 'tokens' ? day.intensity : ranks.get(day[metric]));
    return { date, day, future: date > range.to, row: (offset + i) % 7, column: Math.floor((offset + i) / 7),
      shade: shades[rank ?? 0] ?? 0 };
  });
}
