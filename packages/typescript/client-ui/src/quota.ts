import type { Result } from '@cosyncing/broker-client';

export type Quota = Result<'quota'>['data'];
export type Bucket = NonNullable<NonNullable<Quota['providers']>[string]['buckets']>[number];
type Reading = { id: string; account: string; plan?: string | null; captured: number; failed: boolean; buckets: Bucket[] };
type Card = { reading: Reading; servers: string[] };

const pools = [['Gemini', /gemini/i], ['Claude/GPT', /claude|gpt|oss/i]] as const;
const expired = (bucket: Bucket, now: number) => !!bucket.resets_at && bucket.resets_at <= now;
const remaining = (bucket: Bucket) => bucket.unlimited ? Infinity : bucket.remaining_percent ?? Infinity;

function pooled(buckets: Bucket[], now: number) {
  const rows: Bucket[] = [];
  for (const [label, pattern] of pools) {
    const matches = buckets.filter(b => pattern.test(b.bucket + ' ' + (b.bucket_label ?? '')));
    const current = matches.filter(b => !expired(b, now));
    const lowest = (current.length ? current : matches).sort((a, b) => remaining(a) - remaining(b))[0];
    if (lowest) rows.push({ ...lowest, bucket: label, bucket_label: label });
  }
  return rows.length ? rows : buckets;
}

function sameAccount(a: Reading, b: Reading) {
  if (a.account !== 'default' && a.account === b.account) return true;
  let match = false;
  for (const window of a.buckets) {
    const reset = b.buckets.find(other => other.bucket === window.bucket)?.resets_at;
    // The older reading can still show a window that has started again since.
    if (!reset || !window.resets_at || Math.min(reset, window.resets_at) <= Math.max(a.captured, b.captured)) continue;
    if (Math.abs(reset - window.resets_at) > 60) return false;
    match = true;
  }
  return match;
}

export function quotaCards(sources: { name: string; quota?: Quota | null; selected?: string[] }[], now: number) {
  const providers = new Map<string, Card[]>();
  for (const { name, quota, selected } of sources) {
    if (!quota?.enabled) continue;
    for (const [id, provider] of Object.entries(quota.providers ?? {})) {
      if (selected && !selected.includes(id)) continue;
      const accounts = Map.groupBy(provider.buckets ?? [], bucket => bucket.account || 'default');
      const cards = providers.get(id) ?? [];
      for (const [account, rows] of accounts) {
        const buckets = id.toLowerCase() === 'antigravity' ? pooled(rows, now) : rows;
        // A failed attempt can update the provider without capturing any new numbers.
        const reading = { id, account, plan: provider.plan, failed: provider.status !== 'ok', buckets,
          captured: Math.max(...rows.map(b => b.captured_at ?? 0)) };
        const card = cards.find(c => sameAccount(c.reading, reading));
        if (!card) cards.push({ reading, servers: [name] });
        else {
          if (!card.servers.includes(name)) card.servers.push(name);
          if (reading.captured > card.reading.captured ||
            reading.captured === card.reading.captured && card.reading.failed) card.reading = reading;
        }
      }
      providers.set(id, cards);
    }
  }
  const recent: Card[] = [], old: Card[] = [];
  for (const cards of providers.values()) for (const { reading, servers } of cards) {
    // A window that is still running keeps its last reading for a day when the
    // provider stops answering, such as after its sign-in expires.
    const failed = (b: Bucket) => reading.failed || !!b.status && b.status !== 'ok';
    const stale = (b: Bucket) => expired(b, now) || failed(b) && !(b.resets_at && now - reading.captured < 86400);
    const current = reading.buckets.filter(b => !stale(b));
    const previous = reading.buckets.filter(stale);
    if (current.length) recent.push({ reading: { ...reading, buckets: current }, servers });
    if (previous.length) old.push({ reading: { ...reading, buckets: previous }, servers });
  }
  return { recent, old };
}
