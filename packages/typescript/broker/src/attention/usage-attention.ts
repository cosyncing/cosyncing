import type { AttentionEvent, AttentionEventUpsert } from '@cosyncing/protocol';
import type { TokdashQuotaState, TokdashQuotaWarning } from '../installation/tokdash-quota.ts';

/** Tokens used in one day that are worth telling the user about, ascending. */
export const DAILY_TOKEN_MILESTONES = [200_000_000, 500_000_000, 1_000_000_000] as const;

/** At or below this much left, an open warning alerts once more. */
const CRITICAL_REMAINING_PERCENT = 10;

const AGENT_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

const QUOTA_KEY = 'usage-threshold:';
const MILESTONE_KEY = 'usage-milestone:';

/** The part of the attention service these events need. */
export interface UsageAttentionSink {
  store: {
    listActive(): AttentionEvent[];
    findByDedupeKey(key: string): AttentionEvent | undefined;
  };
  upsertEvent(input: AttentionEventUpsert): Promise<unknown>;
  resolveByDedupeKey(key: string): Promise<unknown>;
}

/** The limit as a person names it: which agent's, and which window. */
export function quotaLimitName(warning: Pick<TokdashQuotaWarning, 'provider' | 'bucket' | 'bucketLabel'>): string {
  const agent = AGENT_NAMES[warning.provider] ?? warning.provider;
  switch (warning.bucket) {
    case 'session':
    case '5h':
      return `${agent} 5-hour limit`;
    case 'weekly_all':
    case '7d':
      return `${agent} weekly limit`;
  }
  const label = warning.bucketLabel.trim() || warning.bucket;
  return warning.bucket.startsWith('weekly_scoped_') ? `${agent} ${label} weekly limit` : `${agent} ${label} limit`;
}

function quotaWarningEvent(warning: TokdashQuotaWarning, level: number): AttentionEventUpsert {
  // In the broker's zone, which is named: a device reading this may be in another one.
  const resets = warning.resetsAt === null ? undefined : new Intl.DateTimeFormat('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(Math.round(warning.resetsAt / 60) * 60_000);
  const summary = [
    resets && `Resets ${resets}.`,
    warning.estimated && 'Estimated from local data.',
  ].filter(Boolean).join(' ');
  return {
    dedupeKey: `${QUOTA_KEY}${warning.id}`,
    kind: 'usage-threshold',
    state: 'active',
    severity: 'maintenance',
    agent: warning.provider,
    title: `${quotaLimitName(warning)}: ${Math.max(0, Math.round(warning.remainingPercent))}% left`,
    ...(summary ? { summary } : {}),
    action: { kind: 'open-quota-settings' },
    presentationRevision: level,
    presentationStage: 'immediate',
  };
}

/**
 * Brings the stored quota warnings in line with one successful reading.
 *
 * A warning is written when it opens and again when it turns critical, not at every reading: each
 * write moves the row to the top of every inbox and brings back one the user dismissed. A provider
 * that reports an error said nothing about its limits, so its open warnings stay as they are.
 */
export async function reconcileQuotaWarnings(
  sink: UsageAttentionSink,
  active: readonly TokdashQuotaWarning[],
  state: TokdashQuotaState | undefined,
): Promise<void> {
  for (const warning of active) {
    const level = warning.remainingPercent <= CRITICAL_REMAINING_PERCENT ? 2 : 1;
    const existing = sink.store.findByDedupeKey(`${QUOTA_KEY}${warning.id}`);
    // A warning an older broker raised did not say which limit it was about.
    const named = existing !== undefined && existing.title !== 'Quota running low';
    if (named && existing.state === 'active' && existing.presentationRevision >= level) continue;
    await sink.upsertEvent(quotaWarningEvent(warning, level));
  }
  const activeKeys = new Set(active.map((warning) => `${QUOTA_KEY}${warning.id}`));
  const silent = state?.enabled
    ? Object.entries(state.providers)
      .filter(([, provider]) => provider.status !== 'ok')
      .map(([id]) => `${QUOTA_KEY}${encodeURIComponent(id)}:`)
    : [];
  for (const event of sink.store.listActive()) {
    if (event.kind !== 'usage-threshold' || activeKeys.has(event.dedupeKey)) continue;
    if (silent.some((prefix) => event.dedupeKey.startsWith(prefix)) && !windowReset(event)) continue;
    await sink.resolveByDedupeKey(event.dedupeKey);
  }
}

/** After a failed reading: only a warning whose window has since reset is known to be over. */
export async function expireQuotaWarnings(sink: UsageAttentionSink): Promise<void> {
  for (const event of sink.store.listActive()) {
    if (event.kind === 'usage-threshold' && windowReset(event)) await sink.resolveByDedupeKey(event.dedupeKey);
  }
}

/** Whether the window a warning's key names has reset. The key ends in its reset time. */
function windowReset(event: AttentionEvent): boolean {
  const resetsAt = Number(event.dedupeKey.slice(event.dedupeKey.lastIndexOf(':') + 1));
  return Number.isFinite(resetsAt) && resetsAt * 1000 <= Date.now();
}

/**
 * Records the highest milestone [tokens] has passed on [day], once. A day already past several when
 * first read raises only the highest, and a total that is later corrected down raises nothing.
 */
export async function reconcileDailyTokenMilestone(
  sink: UsageAttentionSink,
  day: string,
  tokens: number,
): Promise<void> {
  const reached = DAILY_TOKEN_MILESTONES.filter((milestone) => tokens >= milestone).at(-1);
  if (reached === undefined) return;
  const known = DAILY_TOKEN_MILESTONES.some((milestone) =>
    milestone >= reached && sink.store.findByDedupeKey(`${MILESTONE_KEY}${day}:${milestone}`));
  if (known) return;
  await sink.upsertEvent({
    dedupeKey: `${MILESTONE_KEY}${day}:${reached}`,
    kind: 'usage-milestone',
    state: 'resolved',
    severity: 'informational',
    title: `${formatTokens(reached)} tokens in one day`,
    summary: `${formatTokens(tokens)} tokens used across your agents on ${day} so far.`,
    action: { kind: 'open-usage-report' },
    presentationRevision: 1,
    presentationStage: 'immediate',
  });
}

/** `512.3M`, `1B`, `1.24B`: cut, not rounded, so a total never reads as a milestone it has not passed. */
function formatTokens(tokens: number): string {
  const [unit, suffix, digits] = tokens >= 1e9 ? [1e9, 'B', 100] as const : [1e6, 'M', 10] as const;
  return `${Math.floor((tokens / unit) * digits) / digits}${suffix}`;
}
