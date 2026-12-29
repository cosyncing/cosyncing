import { useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import type { SessionInfo } from '@cosyncing/protocol';
import { t, tr } from './i18n';
import { AgentMark, StatusMark } from './session-list';

const day = 86400000;
const spans = [['', 'Any time'], ['hour', 'Last hour'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['3', 'Last 3 days'],
  ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['range', 'Choose dates']] as const;
export type Criteria = { status: string; agent: string; since: typeof spans[number][0]; from: string; to: string };
export const noFilters: Criteria = { status: '', agent: '', since: '', from: '', to: '' };
export const filtering = ({ status, agent, since, from, to }: Criteria) => !!(status || agent || (since === 'range' ? from || to : since));

// Both ends in milliseconds. Days start at midnight here.
export function span({ since, from, to }: Criteria, now = Date.now()): [number, number] {
  const midnight = (offset: number) => { const date = new Date(now); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() + offset); return date.getTime(); };
  if (since === 'hour') return [now - 3600000, Infinity];
  if (since === 'today') return [midnight(0), Infinity];
  if (since === 'yesterday') return [midnight(-1), midnight(0)];
  if (since === 'range') {
    const end = to ? new Date(to + 'T00:00') : undefined;
    end?.setDate(end.getDate() + 1);
    return [from ? new Date(from + 'T00:00').getTime() : 0, end?.getTime() ?? Infinity];
  }
  return [since ? now - Number(since) * day : 0, Infinity];
}
// The list normally holds a week. Anything earlier needs all of it.
export const reachesBack = (criteria: Criteria) => filtering(criteria) && !!criteria.since && span(criteria)[0] < Date.now() - 7 * day - 60000;

const states = [['', 'All'], ['working', 'Working'], ['needs-input', 'Waiting for you'], ['idle', 'Idle']] as const;
const date = (text: string) => new Date(text + 'T00:00').toLocaleDateString(document.documentElement.lang, { month: 'short', day: 'numeric' });
function spanLabel({ since, from, to }: Criteria) {
  if (since !== 'range') return t(spans.find(([id]) => id === since)![1]);
  return from && to ? date(from) + ' – ' + date(to) : from ? t('From') + ' ' + date(from) : t('Until') + ' ' + date(to);
}

export function Filters({ sessions, value, change, close }: {
  sessions: SessionInfo[]; value: Criteria; change(value: Criteria): void; close(): void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const agents = useMemo(() => [...new Set([...sessions.map(s => s.tool), ...value.agent ? [value.agent] : []])].sort(), [sessions, value.agent]);
  useEffect(() => {
    panel.current!.querySelector<HTMLElement>('input:checked')?.focus();
    const outside = (e: PointerEvent) => {
      const target = e.target as Element;
      if (!panel.current?.contains(target) && !target.closest('[aria-controls=roster-filters]')) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  const chip = (name: 'status' | 'agent' | 'since', id: string, label: React.ReactNode) => <label key={id} className="chip">
    <input type="radio" name={name} checked={value[name] === id} onChange={() => change({ ...value, [name]: id })}/>{label}</label>;
  return <div className="filter-panel" id="roster-filters" role="dialog" aria-label={t('Filters')} ref={panel} onKeyDown={e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  }}>
    <fieldset><legend>{t('Status')}</legend>{states.map(([id, label]) => chip('status', id, <>{id && id !== 'idle' && <StatusMark status={id}/>}{t(label)}</>))}</fieldset>
    <fieldset><legend>{tr('newSessionAgentLabel')}</legend>{chip('agent', '', t('All'))}{agents.map(agent => chip('agent', agent, <><AgentMark tool={agent}/>{agent}</>))}</fieldset>
    <fieldset><legend>{t('Last active')}</legend>{spans.map(([id, label]) => chip('since', id, t(label)))}
      {value.since === 'range' && <div className="dates">
        <label>{t('From')}<input type="date" value={value.from} max={value.to || undefined} onChange={e => change({ ...value, from: e.target.value })}/></label>
        <label>{t('Until')}<input type="date" value={value.to} min={value.from || undefined} onChange={e => change({ ...value, to: e.target.value })}/></label></div>}
    </fieldset>
    <footer><button disabled={!filtering(value)} onClick={() => change(noFilters)}>{t('Clear filters')}</button>
      <button className="primary" onClick={close}>{t('Done')}</button></footer>
  </div>;
}

export function Applied({ value, change }: { value: Criteria; change(value: Criteria): void }) {
  const chips = [
    value.status && [t(states.find(([id]) => id === value.status)![1]), { status: '' }],
    value.agent && [value.agent, { agent: '' }],
    value.since && (value.since !== 'range' || value.from || value.to) && [spanLabel(value), { since: '', from: '', to: '' }],
  ].filter(item => !!item) as [string, Partial<Criteria>][];
  return <div className="applied-filters">{chips.map(([label, without]) => <button key={label} title={t('Clear filters') + ' · ' + label}
    onClick={() => change({ ...value, ...without })}><span className="truncate">{label}</span><X/></button>)}</div>;
}
