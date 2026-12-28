// Use the same decimal units as the Flutter usage report and transcript.
// Intl compact notation alone would switch units (e.g. to 万) with locale.
const units = ['', 'K', 'M', 'B', 'T'];
export function compactCount(value: number, session = false) {
  if (!Number.isFinite(value)) return '—';
  let tier = 0;
  let amount = value;
  while (Math.abs(amount) >= 1000 && tier < units.length - 1) {
    tier++;
    amount /= 1000;
  }
  if (!tier) return value.toLocaleString(document.documentElement.lang);
  if (Math.abs(amount) >= (session ? 999.95 : 999.5) && tier < units.length - 1) {
    amount = Math.sign(amount);
    tier++;
  }
  const suffix = session && tier === 1 ? 'k' : units[tier];
  return amount.toLocaleString(document.documentElement.lang, {
    minimumFractionDigits: session || Math.abs(amount) >= 100 ? 0 : 1,
    maximumFractionDigits: session || Math.abs(amount) < 100 ? 1 : 0,
  }) + suffix;
}

export function Count({ value, session = false }: { value: number; session?: boolean }) {
  const full = value.toLocaleString(document.documentElement.lang);
  return <data value={value} title={full} aria-label={full}>{compactCount(value, session)}</data>;
}

// A running clock: whole seconds, then minutes with seconds, then hours.
export function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const part = (value: number, unit: string) => value.toLocaleString(document.documentElement.lang,
    { style: 'unit', unit, unitDisplay: 'narrow' });
  if (seconds < 60) return part(seconds, 'second');
  const minutes = Math.floor(seconds / 60);
  return seconds < 3600 ? part(minutes, 'minute') + ' ' + part(seconds % 60, 'second') :
    part(Math.floor(minutes / 60), 'hour') + ' ' + part(minutes % 60, 'minute');
}

export function elapsed(ms: number) {
  const minutes = Math.round(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const unit = (value: number, unit: string) => value.toLocaleString(document.documentElement.lang,
    { style: 'unit', unit, unitDisplay: 'narrow', maximumFractionDigits: 1 });
  if (ms < 60000) return unit(ms / 1000, 'second');
  return [hours && unit(hours, 'hour'), minutes % 60 && unit(minutes % 60, 'minute')].filter(Boolean).join(' ');
}
