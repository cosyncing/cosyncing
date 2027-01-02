import type { AgentMessage } from '@cosyncing/protocol';

export type Activity = Extract<AgentMessage, { type: 'agent-activity' }>;
export type Goal = Extract<AgentMessage, { type: 'goal-state' }>;
export type TaskList = Extract<AgentMessage, { type: 'task-list-state' }>;

export type LiveState = {
  retryDetail?: string;
  // The last prompt when it started. Another one means that it is over.
  compact?: { startedAt: number; id?: string; prompt?: string };
  goals: Goal[]; tasks: TaskList[]; activities: Activity[];
  // Frame ordinals, not clock times. Replay and live delivery assign them in
  // the same order, and no adapter has to report a start or end time.
  order: Record<string, { seen: number; ended?: number }>;
  next: number;
};
export const emptyLive: LiveState = { goals: [], tasks: [], activities: [], order: {}, next: 0 };
export const compactTimeout = 5 * 60_000;

export function endTurn(state: LiveState): LiveState {
  return state.retryDetail || state.compact ? { ...state, retryDetail: undefined, compact: undefined } : state;
}

const runningSnapshot = 'codex.background-running-snapshot';
export function isLiveMessage(m: AgentMessage) {
  return m.type === 'goal-state' || m.type === 'task-list-state' || m.type === 'agent-activity' ||
    m.type === 'event' && m.name === runningSnapshot;
}
// A swept agent keeps its place in case it reports again. Bound the rest.
const orderSlack = 64;

function upsert<T>(list: T[], same: (item: T) => boolean, next?: T) {
  const i = list.findIndex(same);
  if (!next) return i < 0 ? list : list.filter((_, n) => n !== i);
  return i < 0 ? [...list, next] : list.map((item, n) => n === i ? next : item);
}
function without(order: LiveState['order'], keys: string[]) {
  const rest = { ...order };
  for (const key of keys) delete rest[key];
  return rest;
}

// Goals, tasks and activities describe the session now. They replace by key
// and never accumulate as chronological rows. Paged history must not reach
// here: an old page would bring finished work back as running.
export function applyLive(state: LiveState, m: AgentMessage, tool?: string): LiveState {
  if (m.type === 'error' || m.type === 'history-reset' || m.type === 'notice' && m.semantic?.kind === 'interruption' ||
      m.type === 'run-summary' && m.status !== 'running' && !m.turnContinues) return endTurn(state);
  if (m.type === 'user-message' && !m.queued && !m.steeringId) {
    if (tool !== 'claude' || !/^\/compact(?:\s|$)/.test(m.text)) return endTurn(state);
    // Claude records slash commands as timestamped user echoes.
    const startedAt = m.sentAt ?? m.createdAt;
    if (!state.compact?.id && typeof startedAt === 'number' && startedAt <= Date.now() && Date.now() - startedAt < compactTimeout)
      return { ...state, compact: { startedAt } };
  }
  const output = m.type === 'model-output' || m.type === 'thinking' || m.type === 'tool-call' || m.type === 'tool-result';
  if (state.compact && !state.compact.id && (output || m.type === 'notice')) return endTurn(state);
  if (state.retryDetail && (output || m.type === 'agent-activity')) state = { ...state, retryDetail: undefined };
  // The end of a turn retires agents whose last frame was missed. A background
  // command outlives its turn, which is why it is shown at all.
  if (m.type === 'status') {
    // Only OpenCode uses running detail for provider retries. Keep its prose opaque.
    const retryDetail = tool === 'opencode' && m.status === 'running' && typeof m.detail === 'string'
      ? m.detail.trim() || undefined : undefined;
    if (retryDetail !== state.retryDetail) state = { ...state, retryDetail };
    if (m.status === 'idle' || m.status === 'error' || m.status === 'stopped') state = endTurn(state);
    if (m.status !== 'idle') return state;
    const activities = state.activities.filter(a => a.status !== 'running' || a.kind === 'command');
    return activities.length === state.activities.length ? state : { ...state, activities };
  }
  if (m.type === 'event') {
    if (m.name !== runningSnapshot) return state;
    // A bounded broker ledger can forget withdrawals, so reconcile only
    // running Codex commands. Outcomes stay until the reader dismisses them.
    const keys = (m.payload as { keys?: unknown } | undefined)?.keys;
    if (!Array.isArray(keys) || keys.length > 128 ||
        !keys.every(key => typeof key === 'string' && key.startsWith('cmd:codex:'))) return state;
    const forgotten = state.activities.filter(a => a.key.startsWith('cmd:codex:') && a.kind === 'command' &&
      a.status === 'running' && !keys.includes(a.key)).map(a => a.key);
    return forgotten.length ? { ...state, activities: state.activities.filter(a => !forgotten.includes(a.key)),
      order: without(state.order, forgotten) } : state;
  }
  if (m.type === 'goal-state') {
    const key = m.key ?? 'current';
    const kept = m.status === 'active' || m.status === 'paused' || m.status === 'blocked';
    return { ...state, goals: upsert(state.goals, g => (g.key ?? 'current') === key, kept ? m : undefined) };
  }
  if (m.type === 'task-list-state') {
    const kept = m.status === 'running' || m.status === 'done';
    return { ...state, tasks: upsert(state.tasks, t => t.key === m.key, kept ? m : undefined) };
  }
  if (m.type !== 'agent-activity') return state;
  // `retired` is a withdrawal, not an outcome. An unknown later value gets the
  // same treatment, so a stale card can never keep claiming to run.
  if (m.status !== 'running' && m.status !== 'done' && m.status !== 'error') {
    return { ...state, activities: upsert(state.activities, a => a.key === m.key), order: without(state.order, [m.key]) };
  }
  let next = state.next;
  const previous = state.order[m.key];
  const seen = previous?.seen ?? next++;
  const ended = m.status === 'running' ? undefined : previous?.ended ?? next++;
  const activities = upsert(state.activities, a => a.key === m.key, m);
  let order = { ...state.order, [m.key]: { seen, ended } };
  const excess = Object.keys(order).length - activities.length - orderSlack;
  if (excess > 0) {
    const live = new Set(activities.map(a => a.key));
    order = without(order, Object.keys(order).filter(key => !live.has(key))
      .sort((a, b) => order[a]!.seen - order[b]!.seen).slice(0, excess));
  }
  return { ...state, activities, order, next };
}

export type Phase = 'needs-input' | 'running' | 'paused' | 'failed' | 'done';
export type LiveItem = {
  id: string;
  // Dismissing hides this identity. A running card comes back with its outcome.
  identity: string;
  phase: Phase; title?: string; done?: number; total?: number;
} & ({ kind: 'activity'; value: Activity } | { kind: 'goal'; value: Goal } | { kind: 'tasks'; value: TaskList });

const phases: Record<Activity['status'], Phase> = { running: 'running', error: 'failed', done: 'done', retired: 'done' };
export const finished = (item: LiveItem) => item.phase === 'failed' || item.phase === 'done';
// Known only from what the agent measured, never from when its report came in.
export const endedAt = ({ status, startedAtMs, elapsedMs }: Activity) =>
  status !== 'running' && startedAtMs !== undefined && elapsedMs !== undefined ? startedAtMs + elapsedMs : undefined;
function rank(item: LiveItem) {
  if (item.phase === 'needs-input') return 0;
  if (item.phase === 'failed') return 3;
  if (item.phase === 'done') return 4;
  return item.kind === 'activity' && item.value.kind === 'command' ? 2 : 1;
}
const nullsLast = (a: number | undefined, b: number | undefined) =>
  a === undefined || b === undefined ? +(a === undefined) - +(b === undefined) : a - b;

// Whatever needs an answer, then live work oldest first so a new card joins
// the end, then outcomes newest first.
export function liveItems({ activities, goals, tasks, order }: LiveState): LiveItem[] {
  const items: LiveItem[] = [
    ...activities.map((value): LiveItem => ({
      kind: 'activity', value, id: 'activity:' + value.key, title: value.title, phase: phases[value.status],
      identity: [value.key, value.startedAtMs, value.title, value.status === 'running' ? 'running' : 'ended'].join('|'),
      // A lone agent's "0/1" only restates its status.
      ...((value.agentsTotal ?? 0) > 1 && { done: value.agentsDone ?? 0, total: value.agentsTotal }),
    })),
    ...goals.map((value): LiveItem => ({
      kind: 'goal', value, id: 'goal:' + (value.key ?? 'current'), title: value.title,
      identity: [value.key, value.startedAt, value.title].join('|'),
      phase: value.status === 'blocked' ? 'needs-input' : value.status === 'paused' ? 'paused' : 'running',
    })),
    ...tasks.map((value): LiveItem => ({
      kind: 'tasks', value, id: 'tasks:' + value.key, identity: value.key,
      title: (value.items.find(i => i.status === 'in-progress') ?? value.items.find(i => i.status === 'open'))?.title ?? value.title,
      phase: value.semantic?.state === 'proposed' ? 'needs-input' : value.status === 'done' ? 'done' : 'running',
      done: value.items.filter(i => i.status === 'done').length, total: value.items.length,
    })),
  ];
  const place = (item: LiveItem) => item.kind === 'activity' ? order[item.value.key] : undefined;
  const started = (item: LiveItem) => item.kind === 'activity' ? item.value.startedAtMs : undefined;
  // The order of arrival stands in where no end is known: a session just opened
  // gets its outcomes in any order. A finished task list has neither and goes last.
  const newest = (at?: number) => at === undefined ? undefined : -at;
  const ended = (item: LiveItem) => newest(item.kind === 'activity' ? endedAt(item.value) : undefined);
  const recent = (item: LiveItem) => newest(place(item)?.ended);
  return items.sort((a, b) => rank(a) - rank(b) || (finished(a) ? nullsLast(ended(a), ended(b)) || nullsLast(recent(a), recent(b)) :
    nullsLast(started(a), started(b)) || nullsLast(place(a)?.seen, place(b)?.seen)));
}
