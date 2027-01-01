import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Bot, Check, ChevronRight, CircleDashed, Clock, SlidersHorizontal, X } from 'lucide-react';
import { t, tr } from './i18n';
import { AgentMark, StatusMark } from './session-list';
import { useLens } from './glass';

const day = 86400000;
const spans = [['', 'Any time'], ['hour', 'Last hour'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['3', 'Last 3 days'],
  ['7', 'Last 7 days'], ['range', 'Choose dates']] as const;
export type Criteria = { status: string[]; agent: string[]; since: typeof spans[number][0]; from: string; to: string };
export const noFilters: Criteria = { status: [], agent: [], since: '', from: '', to: '' };
export const filtering = ({ status, agent, since, from, to }: Criteria) => !!(status.length || agent.length || (since === 'range' ? from || to : since));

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

const states = [['working', 'Working'], ['needs-input', 'Waiting for you'], ['idle', 'Idle']] as const;
const date = (text: string) => new Date(text + 'T00:00').toLocaleDateString(document.documentElement.lang, { month: 'short', day: 'numeric' });
function chosen({ status, agent, since, from, to }: Criteria) {
  return {
    status: states.filter(([id]) => status.includes(id)).map(([, label]) => t(label)).join(', '),
    agent: agent.join(', '),
    since: since !== 'range' ? since && t(spans.find(([id]) => id === since)![1]) :
      from && to ? date(from) + ' – ' + date(to) : from ? t('From') + ' ' + date(from) : to && t('Until') + ' ' + date(to),
  };
}
type Row = { tool: string; status: string; at: number };
const sections = [['status', 'Status', CircleDashed], ['agent', 'Agent', Bot], ['since', 'Last active', Clock]] as const;
type Section = typeof sections[number][0];

// A menu, as desktop programs have it. Every choice applies at once.
export function FilterMenu({ rows, partial, value, change, hidden, label }: {
  // Partial rows name the agents, but are too few to count.
  rows: Row[]; partial?: boolean; value: Criteria; change(value: Criteria): void;
  hidden?: { value: boolean; change(value: boolean): void }; label?: string;
}) {
  const [open, show] = useState(false);
  const [section, enter] = useState<Section>();
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const part = useRef<HTMLDivElement>(null);
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  const byKeyboard = useRef(false);
  const count = useMemo(() => {
    const counts = new Map<string, number>(), [start, end] = span(value);
    const add = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
    // A state counts under the chosen agents, an agent under the chosen states.
    for (const { status, tool, at } of rows) {
      if (at < start || at >= end) continue;
      if (!value.agent.length || value.agent.includes(tool)) add('status:' + status);
      if (!value.status.length || value.status.includes(status)) add('agent:' + tool);
    }
    return (id: string) => partial ? undefined : counts.get(id) ?? 0;
  }, [rows, partial, value]);
  const agents = useMemo(() => [...new Set([...rows.map(row => row.tool), ...value.agent])].sort(), [rows, value.agent]);
  const names = chosen(value);
  useLens(menu, open);
  useLens(part, open && section);
  function close(back = true) {
    clearTimeout(waiting.current);
    show(false);
    enter(undefined);
    if (back) trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current!.contains(e.target as Node)) close(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const from = trigger.current!.getBoundingClientRect(), el = menu.current!;
    el.style.left = Math.max(4, Math.min(from.left, innerWidth - el.offsetWidth - 4)) + 'px';
    el.style.top = Math.max(4, Math.min(from.bottom + 5, innerHeight - el.offsetHeight - 4)) + 'px';
    el.querySelector<HTMLElement>('button')!.focus();
  }, [open]);
  useLayoutEffect(() => {
    const el = part.current;
    if (!section || !el) return;
    const row = menu.current!.querySelector('[aria-expanded=true]')!.getBoundingClientRect();
    const right = row.right + 7;
    el.style.left = (right + el.offsetWidth < innerWidth - 4 ? right : Math.max(4, row.left - el.offsetWidth - 7)) + 'px';
    el.style.top = Math.max(4, Math.min(row.top - 6, innerHeight - el.offsetHeight - 4)) + 'px';
    if (byKeyboard.current) (el.querySelector<HTMLElement>('[aria-checked=true]') ?? el.querySelector<HTMLElement>('button'))?.focus();
    byKeyboard.current = false;
  }, [section, value.since === 'range']);
  // The way to an open part leads across other rows.
  function point(next?: Section) {
    clearTimeout(waiting.current);
    if (section) waiting.current = setTimeout(() => enter(next), 160);
    else enter(next);
  }
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && e.key !== 'Escape') return;
    const inside = !!part.current?.contains(target);
    const rows = [...(inside ? part.current! : menu.current!).querySelectorAll<HTMLElement>('button:enabled')];
    const back = () => { menu.current!.querySelector<HTMLElement>('[aria-expanded=true]')?.focus(); enter(undefined); };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') rows[(rows.indexOf(target) + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
    else if (e.key === 'Home' || e.key === 'End') rows.at(e.key === 'Home' ? 0 : -1)?.focus();
    else if (e.key === 'ArrowRight' && !inside && target.dataset.section) { byKeyboard.current = true; enter(target.dataset.section as Section); }
    else if (e.key === 'ArrowLeft' && inside) back();
    else if (e.key === 'Escape') inside ? back() : close();
    else if (e.key === 'Tab') close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const option = (id: string, on: boolean, text: string, pick: () => void, mark?: ReactNode, number?: number, single?: boolean) =>
    <button key={id} role={single ? 'menuitemradio' : 'menuitemcheckbox'} aria-checked={on} onClick={pick}>
      <Check/>{mark}<span>{text}</span>{number !== undefined && <small>{number}</small>}</button>;
  const several = (field: 'status' | 'agent', id: string) => () =>
    change({ ...value, [field]: value[field].includes(id) ? value[field].filter(item => item !== id) : [...value[field], id] });
  return <div className="filter" ref={root} onKeyDown={open ? keys : undefined}>
    <button ref={trigger} title={label ? undefined : t('Filters')} aria-haspopup="menu" aria-expanded={open}
      className={(label ? 'outline' : '') + (filtering(value) ? ' applied' : '')} onClick={() => open ? close() : show(true)}><SlidersHorizontal/>{label}</button>
    {open && <div className="tab-menu filter-menu" role="menu" aria-label={t('Filters')} ref={menu}>
      {sections.map(([id, title, Icon]) => <button key={id} role="menuitem" data-section={id} aria-haspopup="menu" aria-expanded={section === id}
        onPointerEnter={e => { if (e.pointerType === 'mouse') point(id); }}
        onClick={e => { clearTimeout(waiting.current); byKeyboard.current = !e.detail; enter(id); }}>
        <Icon/><span>{id === 'agent' ? tr('newSessionAgentLabel') : t(title)}</span><small className="truncate">{names[id]}</small><ChevronRight/></button>)}
      {hidden && <button className="divided" role="menuitemcheckbox" aria-checked={hidden.value} onPointerEnter={() => point()}
        onClick={() => hidden.change(!hidden.value)}><Check/><span>{t('Include hidden sessions')}</span></button>}
      <button className={hidden ? undefined : 'divided'} role="menuitem" disabled={!filtering(value)} onPointerEnter={() => point()}
        onClick={() => { change(noFilters); close(); }}><X/><span>{t('Clear filters')}</span></button>
    </div>}
    {open && section && <div className="tab-menu filter-menu part" role="menu" ref={part} aria-label={t(sections.find(([id]) => id === section)![1])}
      onPointerEnter={() => clearTimeout(waiting.current)}>
      {section === 'status' && states.map(([id, text]) => option(id, value.status.includes(id), t(text), several('status', id),
        id === 'idle' ? <i className="status-mark"/> : <StatusMark status={id}/>, count('status:' + id)))}
      {section === 'agent' && agents.map(id => option(id, value.agent.includes(id), id, several('agent', id), <AgentMark tool={id}/>, count('agent:' + id)))}
      {section === 'since' && <>{spans.map(([id, text]) => option(id, value.since === id, t(text), () => {
        change({ ...value, since: id });
        if (id !== 'range') close();
      }, undefined, undefined, true))}
        {value.since === 'range' && <div className="dates">
          <label>{t('From')}<input type="date" value={value.from} max={value.to || undefined} onChange={e => change({ ...value, from: e.target.value })}/></label>
          <label>{t('Until')}<input type="date" value={value.to} min={value.from || undefined} onChange={e => change({ ...value, to: e.target.value })}/></label></div>}</>}
    </div>}
  </div>;
}

export function Applied({ value, change }: { value: Criteria; change(value: Criteria): void }) {
  const names = chosen(value);
  const none = { status: { status: [] }, agent: { agent: [] }, since: { since: '', from: '', to: '' } } as const;
  if (!filtering(value)) return null;
  return <div className="applied-filters">{sections.map(([id]) => names[id] && <button key={id} title={t('Clear filters') + ' · ' + names[id]}
    onClick={() => change({ ...value, ...none[id] } as Criteria)}><span className="truncate">{names[id]}</span><X/></button>)}</div>;
}
