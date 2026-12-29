import { useLayoutEffect, useRef, useState } from 'react';
import { Copy, Download } from 'lucide-react';
import type { Report } from '@cosyncing/broker-client';
import type { Host } from '@cosyncing/client-core';
import { Dialog, download, Resource } from './common';
import { Choice, Toggle } from './fields';
import { compactCount, elapsed } from './counts';
import { t, tr } from './i18n';
import { calendar, distribution, hourRange, money, periods, rangeLabel, weekday, type ReportWindow, windowOf } from './usage';

type Options = ReportWindow & { card: 'overview' | 'when'; dark: boolean; cost: boolean };

// Only local labels, calendar dates and numeric readings go on the canvas.
function draw(canvas: HTMLCanvasElement, report: Report, { period, range, card, dark, cost }: Options) {
  const ctx = canvas.getContext('2d')!;
  const ink = dark ? '#fff' : '#0a0a0a', muted = dark ? '#aaa' : '#666';
  const surface = dark ? '#292929' : '#e8e8e8', accent = dark ? '#60a5fa' : '#257de0';
  const description: string[] = [];
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.fillStyle = dark ? '#101010' : '#fcfcfc';
  ctx.fillRect(0, 0, 360, 640);
  function text(value: string, y: number, size = 14, color = ink, x = 24, align: CanvasTextAlign = 'left', width = 312) {
    description.push(value);
    ctx.font = (color === muted ? '400 ' : '700 ') + size + 'px Lato, system-ui';
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(value, x, y, width);
  }
  function block(x: number, y: number, w: number, h: number, color: string) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.min(3, w / 4));
    ctx.fill();
  }
  function stat(title: string, value: string, y: number) {
    text(title, y, 14, muted, 24, 'left', 152);
    text(value, y, 16, ink, 336, 'right', 152);
  }
  function bars(data: (number | null)[], labels: string[], y: number) {
    if (data.every(n => n == null)) {
      text(tr('usageEnhancementNoReading'), y - 36, 14, muted, 180, 'center');
      return;
    }
    const max = Math.max(...data.map(n => n ?? 0));
    const peak = data.indexOf(max);
    const step = 312 / data.length, width = Math.min(26, step * .7);
    data.forEach((value, i) => {
      if (value) {
        const height = Math.max(2, value / max * 86);
        block(24 + (i + .5) * step - width / 2, y - height, width, height, i === peak ? accent : muted);
      }
      if (labels[i]) text(labels[i]!, y + 20, 12, muted, 24 + (i + .5) * step, 'center', Math.max(28, step - 2));
    });
    block(24, y, 312, 1, surface);
  }
  const { totals, activeTime, streaks } = report;
  const hourly = distribution(report, 'tokens', true), weekly = distribution(report, 'tokens', false);
  const hour = hourly.peak < 0 ? '—' : hourRange(hourly.peak);
  const day = weekly.peak < 0 ? '—' : weekday(weekly.peak, 'long');
  const hours = hourly.data.map((_, i) => i % 6 && i !== 23 ? '' : String(i).padStart(2, '0'));
  text('cosyncing', 41, 18);
  text(card === 'overview' ? tr('usageShareTierOverviewChip') : tr('usageWhenTitle'), 41, 14, muted, 336, 'right', 206);
  text(period === 'all' ? tr('usagePeriodAllTime') : rangeLabel(range), 88, 18);
  text(t('Tokens'), 135, 14, muted);
  text(compactCount(totals.tokens), 189, 52, accent);
  stat(t('Requests'), compactCount(totals.requests), 230);
  if (cost) stat(t('Estimated cost'), money(totals.cost), 260);
  if (card === 'when') {
    stat(tr('usageWhenPeakHour'), hour, 307);
    bars(hourly.data, hours, 410);
    stat(tr('usageWhenPeakDay'), day, 486);
    bars(weekly.data, weekly.data.map((_, i) => weekday(i)), 589);
  } else {
    const time = activeTime?.activeMsSum ?? activeTime?.activeMs;
    const top = cost ? 290 : 274;
    stat(tr('sessionsTitle'), compactCount(activeTime?.sessions ?? NaN), top);
    stat(t('Agent time'), time == null ? '—' : elapsed(time), top + 28);
    if (period !== 'day') {
      stat(tr('usageActiveDaysTitle'), compactCount(streaks?.activeDays ?? NaN), top + 56);
      stat(tr('usageStatStreak'), compactCount(streaks?.currentStreak ?? NaN), top + 84);
    }
    const cells = calendar(report, period, range, 'tokens');
    if (period === 'day' || !cells.length || !report.daily) {
      bars(hourly.data, hours, 519);
    } else if (period === 'week') {
      bars(cells.map(c => c.day?.tokens ?? null), cells.map(c => weekday(c.row)), 519);
    } else {
      const columns = cells.at(-1)!.column + 1;
      // A year in one strip is too small to read. Fold it into two.
      const folds = columns > 30 ? 2 : 1, width = Math.ceil(columns / folds);
      const step = folds > 1 ? 10 : Math.min(17, 312 / width);
      for (const { column, row, shade } of cells) {
        const fold = Math.floor(column / width);
        const x = 180 + (column % width - width / 2) * step;
        const y = 480 + (row - 3.5) * step + (folds > 1 ? (fold - .5) * 78 : 0);
        block(x, y, step * .8, step * .8, surface);
        ctx.globalAlpha = shade;
        block(x, y, step * .8, step * .8, accent);
        ctx.globalAlpha = 1;
      }
    }
    stat(tr('usageWhenPeakHour'), hour, 586);
    if (period !== 'day') stat(tr('usageWhenPeakDay'), day, 614);
  }
  canvas.setAttribute('aria-label', description.join(' · '));
}

export function ShareUsage({ host, load, scope, report, period, range, close }: ReportWindow & {
  host: Host; load(range: ReportWindow['range']): Promise<Report>; scope: string; report: Report; close(): void;
}) {
  const theme = document.documentElement.dataset.theme;
  const [options, set] = useState<Options>({ period, range, card: 'overview', cost: false,
    dark: theme === 'dark' || theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches });
  const [status, message] = useState('');
  const [busy, writing] = useState(false);
  function change(update: Partial<Options>) {
    set({ ...options, ...update });
    message('');
  }
  function preview(data: Report) {
    return <Card host={host} report={data} options={options} busy={busy} writing={writing} message={message}/>;
  }
  return <Dialog title={tr('usageShareTitle')} close={close}>
    <p className="hint">{t('No server, project or account names, paths or email addresses.')}</p>
    <div className="usage-share">
      {options.period === period ? preview(report) :
        <Resource name={'share:' + scope + JSON.stringify(options.range)} key={options.period} query={() => load(options.range)}>{preview}</Resource>}
      <div className="share-options">
        <Choice title={t('Card')} value={options.card} disabled={busy} change={card => change({ card })}
          options={[['overview', tr('usageShareTierOverviewChip')], ['when', tr('usageWhenTitle')]]}/>
        <Choice title={t('Period')} value={options.period} disabled={busy} options={periods.map(([id, label]) => [id, tr(label)] as const)}
          change={id => change({ period: id, range: id === period ? range : windowOf(id) })}/>
        <Choice title={tr('appearanceTitle')} value={options.dark ? 'dark' : 'light'} disabled={busy}
          options={[['light', tr('themeModeLight')], ['dark', tr('themeModeDark')]]} change={id => change({ dark: id === 'dark' })}/>
        <Toggle title={t('Show cost')} checked={options.cost} disabled={busy} change={cost => change({ cost })}/>
      </div>
      <small role="status">{status}</small>
    </div>
  </Dialog>;
}

function Card({ host, report, options, busy, writing, message }: {
  host: Host; report: Report; options: Options; busy: boolean; writing(value: boolean): void; message(text: string): void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => { if (ref.current) draw(ref.current, report, options); }, [report, options]);
  async function write(action: 'save' | 'copy') {
    writing(true);
    message('');
    try {
      const blob = await new Promise<Blob | null>(resolve => ref.current!.toBlob(resolve));
      if (!blob) throw Error();
      if (host.usageImage) {
        if (!await host.usageImage(action, await blob.arrayBuffer())) return;
      } else if (action === 'save') download(blob, 'cosyncing-usage.png');
      else await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      message(action === 'copy' ? t('Image copied') : host.desktop ? t('Image saved') : t('Sent to downloads'));
    } catch { message(tr('usageExportFailed')); }
    finally { writing(false); }
  }
  if (!report.totals) return <p>{t('Totals unavailable for this period.')}</p>;
  return <>
    <canvas ref={ref} role="img" width={720} height={1280}/>
    <div className="bar">
      <button className="primary" disabled={busy} onClick={() => write('save')}><Download/>{t('Save image')}</button>
      <button disabled={busy} onClick={() => write('copy')}><Copy/>{t('Copy image')}</button>
    </div>
  </>;
}
