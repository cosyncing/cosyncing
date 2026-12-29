import { useCallback, useLayoutEffect, useMemo, useRef, useState, useEffect, type DragEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bot, ChevronRight, Folder, FolderOpen, Plus } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import { project, sessionKey, type RosterNode } from '@cosyncing/client-core';
import { Busy } from './common';
import { elapsed } from './counts';
import type { Density } from './preferences';
import { t, tr } from './i18n';

declare const WORKSPACE_MARKS: string[];
const marks = new Set(WORKSPACE_MARKS);
export function AgentMark({ tool }: { tool: string }) {
  const file = (tool === 'pi' ? 'pi_agent' : tool === 'antigravity' ? 'antigravity_cli' : tool.replaceAll('-', '_')) + '.png';
  return marks.has(file) ? <img className="agent-mark" alt={tool} title={tool} src={'agent-' + file}/> :
    <Bot className="agent-mark" aria-label={tool}/>;
}

export function unreadCompletions(events: AttentionEventView[]) {
  const keys = new Set<string>();
  for (const e of events) {
    if (!e.readAt && !e.dismissedAt && (e.kind === 'run-finished' || e.kind === 'goal-finished') && e.action.kind === 'open-session') {
      keys.add(sessionKey({ tool: e.action.tool, id: e.action.sessionId }));
    }
  }
  return keys;
}

type Status = SessionInfo['status'] | 'unread' | 'failed';
export function StatusMark({ status, unread, words, title }: { status?: Status; unread?: boolean; words?: boolean; title?: string }) {
  if (!status) return null;
  const state = status === 'idle' && unread ? 'unread' : status;
  const label = title ?? (state === 'failed' ? t('Failed') : state === 'working' ? tr('sessionRosterStatusWorking') : state === 'needs-input' ? tr('sessionRosterStatusNeedsInput') :
    state === 'unread' ? tr('sessionRosterReadyToReview') : tr('sessionRosterStatusIdle'));
  return <>{state !== 'idle' && <i className={'status-mark ' + state} title={label} role="img" aria-label={label} aria-hidden={words}>
    {state === 'working' ? <><b/><b/><b/></> : state === 'needs-input' ? '?' : state === 'failed' ? '!' : null}
  </i>}{words && label}</>;
}

function lastActive(timestamp: number | undefined, now: number) {
  if (!timestamp) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const minutes = Math.floor((now - timestamp) / 60000);
  const locale = document.documentElement.lang;
  const text = minutes < 1 ? tr('newSessionStartNow') : minutes < 60 ? elapsed(minutes * 60000) :
    minutes < 1440 ? elapsed(Math.floor(minutes / 60) * 3600000) :
    date.toLocaleDateString(locale, minutes < 10080 ? { weekday: 'short' } : { month: 'short', day: 'numeric' });
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>{text}</time>;
}

export const noFilters = { status: '', agent: '', today: false };
export function RosterFilters({ sessions, value, change }: {
  sessions: SessionInfo[]; value: typeof noFilters; change(value: typeof noFilters): void;
}) {
  const agents = useMemo(() => [...new Set(sessions.map(s => s.tool))].sort(), [sessions]);
  return <section className="roster-filters">
    <select aria-label={t('Session status')} value={value.status} onChange={e => change({ ...value, status: e.target.value })}>
      <option value="">{t('All statuses')}</option><option value="working">{t('Working')}</option>
      <option value="needs-input">{t('Waiting for you')}</option><option value="idle">{t('Idle')}</option>
    </select>
    <select aria-label={t('Agent')} value={value.agent} onChange={e => change({ ...value, agent: e.target.value })}>
      <option value="">{t('All agents')}</option>
      {value.agent && !agents.includes(value.agent) && <option>{value.agent}</option>}
      {agents.map(agent => <option key={agent}>{agent}</option>)}
    </select>
    <label><input type="checkbox" checked={value.today} onChange={e => change({ ...value, today: e.target.checked })}/>{t('Active today')}</label>
    <button onClick={() => change(noFilters)}>{t('Reset')}</button>
  </section>;
}

type Item = { key: string; folder: string; directory?: string; label: string; expanded: boolean; count: number; status?: Status } | RosterNode;
const itemKey = (item: Item) => item.key;

export type Visibility = { hidden: boolean; background: boolean; ide: boolean };
export function sessionVisible(s: SessionInfo, { hidden, background, ide }: Visibility) {
  if (!hidden && (s.appHidden || s.appHiddenByAncestor)) return false;
  if (s.status === 'needs-input') return true;
  if (s.origin === 'subagent' || s.origin === 'exec') return background;
  if (s.origin === 'vscode') return ide;
  return true;
}

export function VirtualRows<T>({ className, label, rows, rowKey, estimate, scale, filter, reveal, children }: {
  className: string; label: string; rows: T[]; rowKey(row: T): string;
  estimate: number | ((row: T) => number); scale: number; filter: string; reveal?: string; children(row: T): ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number>(undefined);
  const getItemKey = useCallback((i: number) => rowKey(rows[i]!), [rows, rowKey]);
  const list = useVirtualizer({
    initialRect: { width: window.innerWidth, height: window.innerHeight },
    count: rows.length, getScrollElement: () => container.current, getItemKey,
    estimateSize: i => typeof estimate === 'number' ? estimate : estimate(rows[i]!), overscan: 4,
  });
  useLayoutEffect(() => { list.measure(); }, [list, estimate, scale]);
  useLayoutEffect(() => { pendingFocus.current = undefined; container.current!.scrollTop = 0; }, [filter]);
  const scrolled = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!reveal) { scrolled.current = undefined; return; }
    if (scrolled.current === reveal) return;
    const index = rows.findIndex(row => rowKey(row) === reveal);
    if (index < 0) return;
    scrolled.current = reveal;
    list.scrollToIndex(index, { align: 'auto' });
  }, [list, reveal, rows, rowKey]);
  // Arrow keys can target an existing button. Home and End may first
  // need the virtualizer to mount a different range.
  function focusRow() {
    if (pendingFocus.current === undefined) return;
    const button = container.current?.querySelector<HTMLButtonElement>('[data-index="' + pendingFocus.current + '"] button');
    if (!button) return;
    pendingFocus.current = undefined;
    button.focus();
  }
  useLayoutEffect(focusRow);
  return <div className={className} ref={container} role="list" aria-label={label} onKeyDown={e => {
    const current = Number((e.target as HTMLElement).closest('[data-index]')?.getAttribute('data-index'));
    if (!Number.isInteger(current) || !rows.length || e.ctrlKey || e.metaKey || e.altKey) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 :
      e.key === 'ArrowDown' ? current + 1 : e.key === 'ArrowUp' ? current - 1 : -1;
    if (next < 0 || next >= rows.length) return;
    e.preventDefault();
    pendingFocus.current = next;
    list.scrollToIndex(next, { align: 'auto' });
    focusRow();
  }}>
    <div className="roster-items" style={{ height: list.getTotalSize() }}>{list.getVirtualItems().map(item =>
      <div className="roster-row" key={item.key} data-index={item.index} ref={list.measureElement}
        role="listitem" aria-posinset={item.index + 1} aria-setsize={rows.length}
        style={{ transform: 'translateY(' + item.start + 'px)' }}>{children(rows[item.index]!)}</div>
    )}</div>
  </div>;
}

// What the reader started. Overview and the server switcher count these alike:
// work by a subagent shows as its parent working.
export const ownSessions = (lineage: Map<string, RosterNode>, visibility: Visibility) => [...lineage.values()]
  .filter(n => !n.parent && n.session.origin !== 'subagent' && sessionVisible(n.session, visibility));

export function groupRoster(nodes: Map<string, RosterNode>, visibility: Visibility, query: string, criteria: typeof noFilters) {
  const lower = query.trim().toLowerCase();
  const dayStart = criteria.today ? new Date().setHours(0, 0, 0, 0) : 0;
  const groups = new Map<string, RosterNode[]>();
  const kept = new Set<RosterNode>();
  for (const node of nodes.values()) {
    const { session: s, status } = node;
    if (criteria.status && status !== criteria.status || criteria.agent && s.tool !== criteria.agent ||
        criteria.today && (s.updatedAt ?? 0) < dayStart) continue;
    if (lower && ![s.title, s.id, s.cwd, project(s), s.tool, status].some(term => term?.toLowerCase().includes(lower))) continue;
    for (let n: RosterNode | undefined = node; n && !kept.has(n); n = n.parent) kept.add(n);
  }
  for (const node of nodes.values()) {
    if (node.parent || !kept.has(node) || !sessionVisible(node.session, visibility)) continue;
    const name = node.session.cwd || project(node.session);
    const group = groups.get(name) ?? [];
    const stack = [node];
    while (stack.length) {
      const row = stack.pop()!;
      group.push(row);
      for (let i = row.children.length - 1; i >= 0; i--) stack.push(row.children[i]!);
    }
    groups.set(name, group);
  }
  return { groups, kept };
}

export function SessionList({ groups, kept, filter, folded, fold, selected, visible, open, menu, lift, settle, create, density, scale, loading, empty, unread }: {
  groups: Map<string, RosterNode[]>; kept: Set<RosterNode>; filter: string; folded: string[]; fold(keys: string[]): void; unread: Set<string>;
  selected?: string; visible: string[]; open(key: string, beside: boolean): void; menu(key: string, x: number, y: number): void; lift(e: DragEvent, key: string): void; settle(e: DragEvent): void; create?(path: string): void; density: Density; scale: number; loading: boolean; empty: string;
}) {
  const [expanded, expand] = useState(new Set<string>());
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const revealed = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!selected) { revealed.current = undefined; return; }
    if (revealed.current === selected) return;
    for (const [folder, group] of groups) {
      const node = group.find(n => n.key === selected);
      if (!node) continue;
      revealed.current = selected;
      if (!node.parent) break;
      if (folded.includes(folder)) fold(folded.filter(f => f !== folder));
      const next = new Set(expanded);
      for (let n: RosterNode | undefined = node.parent; n; n = n.parent) next.add(n.key);
      expand(next);
      break;
    }
  }, [selected, groups]);
  const rows = useMemo(() => {
    const items: Item[] = [];
    const collapsed = new Set(folded);
    for (const [folder, group] of groups) {
      const first = group[0]!.session;
      const show = !!filter || !collapsed.has(folder);
      items.push({ key: 'folder:' + folder, folder, directory: first.cwd, label: project(first), expanded: show, count: group.length,
        status: group.some(n => n.status === 'needs-input') ? 'needs-input' : group.some(n => n.status === 'working') ? 'working' : undefined });
      if (!show) continue;
      let depth = 0;
      for (const node of group) {
        if (node.depth > depth) continue;
        depth = node.depth;
        if (node.parent && !expanded.has(node.parent.key) && !(filter ? kept.has(node) : node.active)) continue;
        items.push(node);
        depth++;
      }
    }
    return items;
  }, [groups, kept, folded, filter, expanded]);
  const estimate = useCallback((row: Item) => {
    const child = 'depth' in row && row.depth > 0;
    const min = { compact: 27, comfortable: 32, spacious: 41 }[density] - (child ? 4 : 0);
    return Math.max(min, Math.ceil(scale * (child ? .88 : .93) * 1.35) + (density === 'compact' ? 4 : child ? 8 : 10));
  }, [density, scale]);
  if (!rows.length) return <div className="roster">{loading ? <Busy shape="list"/> : <p className="hint">{empty}</p>}</div>;
  return <VirtualRows className="roster" label={t('Projects')} rows={rows} rowKey={itemKey}
    estimate={estimate} scale={scale} filter={filter} reveal={selected}>{row => {
    if ('folder' in row) return <><button className="folder" title={row.folder} aria-expanded={row.expanded}
      onClick={() => fold(folded.includes(row.folder) ? folded.filter(n => n !== row.folder) : [...folded, row.folder])}>
      {row.expanded ? <FolderOpen/> : <Folder/>}<strong>{row.label}</strong>
      {!row.expanded && <><StatusMark status={row.status}/><small>{row.count}</small></>}</button>
      {row.directory && create && <button className="folder-add" title={tr('sessionRosterNewInProject', { project: row.label })}
        onClick={() => create(row.directory!)}><Plus/></button>}</>;
    const { session, key, status, depth, children } = row;
    const count = children.length;
    const shown = expanded.has(key);
    const label = !count ? undefined : shown ? tr('sessionRosterHideChildren', { count }) : tr('sessionRosterShowChildren', { count });
    return <div className={'session-line' + (depth ? ' child' : '') + (status === 'idle' ? ' idle' : '') + (selected === key ? ' selected' : visible.includes(key) ? ' visible' : '')}
      onContextMenu={e => { e.preventDefault(); menu(key, e.clientX, e.clientY); }}
      draggable onDragStart={e => lift(e, key)} onDragEnd={settle}
      style={depth ? { paddingLeft: 38 + Math.min(depth - 1, 4) * 12 } : undefined}>
      <button className="session" title={session.title} aria-current={selected === key || undefined}
        onClick={e => open(key, e.ctrlKey || e.metaKey)}>{!depth && <AgentMark tool={session.tool}/>}<span className="truncate">{session.title || session.id}</span></button>
      {!!count && <button className="kids" title={label} aria-label={label} aria-expanded={shown} onClick={() => {
        const next = new Set(expanded);
        if (shown) next.delete(key); else next.add(key);
        expand(next);
      }}><ChevronRight/>{count}</button>}
      {status === 'idle' && !unread.has(key) ? lastActive(session.updatedAt ?? session.createdAt, now) : <StatusMark status={status} unread={unread.has(key)}/>}
    </div>;
  }}</VirtualRows>;
}
