import { useCallback, useLayoutEffect, useMemo, useRef, useState, useEffect, type DragEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bot, ChevronRight, Folder, FolderOpen, Pin as PinIcon, PinOff, Plus } from 'lucide-react';
import type { Pin } from '@cosyncing/broker-client';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import { project, sessionKey, type RosterNode } from '@cosyncing/client-core';
import { Busy } from './common';
import type { Density } from './preferences';
import { t, tr } from './i18n';
import { filtering, span, type Criteria } from './filters';
import { moveTo, pinKey, projectPin, sessionPin, without } from './pins';

import { fullTitle } from './moving';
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
    {state === 'needs-input' ? '?' : state === 'failed' ? '!' : null}
  </i>}{words && label}</>;
}

// The state sits on the agent's logo, and leaves the end of a row to the time.
export function SessionMark({ tool, ...state }: { tool: string; status?: Status; unread?: boolean }) {
  return <span className="who"><AgentMark tool={tool}/><StatusMark {...state}/></span>;
}

export function lastActive(timestamp: number | undefined, now: number) {
  if (!timestamp) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const minutes = Math.floor((now - timestamp) / 60000);
  const locale = document.documentElement.lang;
  const text = minutes < 1 ? tr('newSessionStartNow') : minutes < 60 ? tr('sessionRosterMinutesAgo', { count: minutes }) :
    minutes < 1440 ? tr('sessionRosterHoursAgo', { count: Math.floor(minutes / 60) }) :
    date.toLocaleDateString(locale, minutes < 10080 ? { weekday: 'short' } : { month: 'short', day: 'numeric' });
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>{text}</time>;
}

type Item = { key: string; section: 'pinned' | 'projects' } | { key: string; note: string; pin?: Pin } |
  { key: string; folder: string; directory?: string; label: string; expanded: boolean; count: number; status?: Status; pin?: Pin } |
  // Depth counts from the row that heads this tree. A pin heads its own.
  { key: string; node: RosterNode; depth: number; pin?: Pin };
const itemKey = (item: Item) => item.key;
const nothing = new Map<string, boolean>();
const none: string[] = [];
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export type Visibility = { hidden: boolean; background: boolean; ide: boolean };
export function sessionVisible(s: SessionInfo, { hidden, background, ide }: Visibility) {
  if (!hidden && (s.appHidden || s.appHiddenByAncestor)) return false;
  if (s.status === 'needs-input') return true;
  if (s.origin === 'subagent' || s.origin === 'exec') return background;
  if (s.origin === 'vscode') return ide;
  return true;
}

export function VirtualRows<T>({ className, label, rows, rowKey, estimate, scale, filter, reveal, still, children }: {
  className: string; label: string; rows: T[]; rowKey(row: T): string;
  estimate: number | ((row: T) => number); scale: number; filter: string; reveal?: string; still?(row: T): boolean; children(row: T): ReactNode;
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
    let next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 :
      e.key === 'ArrowDown' ? current + 1 : e.key === 'ArrowUp' ? current - 1 : -1;
    // Headings and notes hold nothing to focus.
    while (rows[next] && still?.(rows[next]!)) next += e.key === 'ArrowUp' || e.key === 'End' ? -1 : 1;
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

const finds = ({ session: s, status }: RosterNode, text: string) =>
  [s.title, s.id, s.cwd, project(s), s.tool, status].some(term => term?.toLowerCase().includes(text));
// What the filter menu counts: a session once, whatever its subagents add.
export function filterRows(nodes: Map<string, RosterNode>, visibility: Visibility, query: string) {
  const text = query.trim().toLowerCase();
  return [...nodes.values()].filter(node => !node.parent && sessionVisible(node.session, visibility) && (!text || finds(node, text)))
    .map(({ session: s, status }) => ({ tool: s.tool, status, at: s.updatedAt ?? s.createdAt ?? 0 }));
}

export function groupRoster(nodes: Map<string, RosterNode>, visibility: Visibility, query: string, criteria: Criteria, pins: Pin[]) {
  const lower = query.trim().toLowerCase();
  const [start, end] = span(criteria);
  const timed = start > 0 || end < Infinity, narrowed = filtering(criteria);
  const pinned = new Map<string, RosterNode[]>(pins.map(pin => [pinKey(pin), []]));
  const groups = new Map<string, RosterNode[]>();
  const kept = new Set<RosterNode>(), matched = new Set<RosterNode>(), unfolded = new Set<RosterNode>();
  // The pin a session appears under: itself, a parent, or its project.
  function place(node: RosterNode) {
    let n = node;
    while (!pinned.has(n.key) && n.parent) n = n.parent;
    return pinned.has(n.key) ? n.key : n.session.cwd && pinned.has('folder:' + n.session.cwd) ? 'folder:' + n.session.cwd : undefined;
  }
  for (const node of nodes.values()) {
    const { session: s, status } = node;
    // Pins stay whatever the filters say. Only typing narrows them.
    if (narrowed && !(pins.length && place(node))) {
      // A row is judged by what it shows. Of its subagents only those at work count, or those typed for.
      if (node.parent && !node.active && !lower) continue;
      const at = s.updatedAt ?? s.createdAt ?? 0;
      if (criteria.status.length && !criteria.status.includes(status) || criteria.agent.length && !criteria.agent.includes(s.tool) || timed && !(at >= start && at < end)) continue;
    }
    if (lower && !finds(node, lower)) continue;
    matched.add(node);
    for (let n: RosterNode | undefined = node; n && !kept.has(n); n = pinned.has(n.key) ? undefined : n.parent) kept.add(n);
  }
  // A list opens by itself for the subagents at work, and when typing names one or finds only the subagent.
  for (const node of matched) {
    const typed = lower && (!matched.has(node.parent!) || [node.session.title, node.session.id].some(name => name?.toLowerCase().includes(lower)));
    if (node.active || typed) for (let n: RosterNode | undefined = node; n?.parent && !unfolded.has(n); n = n.parent) unfolded.add(n);
  }
  for (const node of nodes.values()) {
    const own = pinned.has(node.key);
    if (node.parent && !own || !kept.has(node)) continue;
    const under = pins.length ? place(node) : undefined;
    if (!sessionVisible(node.session, under ? { hidden: visibility.hidden, background: true, ide: true } : visibility)) continue;
    const name = node.session.cwd || project(node.session);
    const group = under ? pinned.get(under)! : groups.get(name) ?? [];
    const stack = [node];
    while (stack.length) {
      const row = stack.pop()!;
      group.push(row);
      for (let i = row.children.length - 1; i >= 0; i--) if (!pinned.has(row.children[i]!.key)) stack.push(row.children[i]!);
    }
    if (!under) groups.set(name, group);
  }
  // A project without recent sessions stays, so a new one can start there.
  for (const pin of pins) if (lower && !pinned.get(pinKey(pin))!.length && !(pin.kind === 'project' && pin.path.toLowerCase().includes(lower))) pinned.delete(pinKey(pin));
  return { groups, kept, unfolded, pinned };
}

export function SessionList({ groups, unfolded, pinned, pins, pin, settled, heading, filter, folded, fold, selected, visible, open, menu, lift, settle, create, density, scale, loading, empty, unread }: {
  groups: Map<string, RosterNode[]>; unfolded: Set<RosterNode>; pinned: Map<string, RosterNode[]>; pins: Pin[]; pin?(edit: (items: Pin[]) => Pin[]): void;
  // Every session is known, so a pin that finds none has lost it.
  settled: boolean; heading: ReactNode;
  filter: string; folded: string[]; fold(keys: string[]): void; unread: Set<string>;
  selected?: string; visible: string[]; open(key: string, beside: boolean): void; menu(target: { key: string; folder?: string }, x: number, y: number): void;
  lift(e: DragEvent, key: string): void; settle(e: DragEvent): void; create?(path: string): void; density: Density; scale: number; loading: boolean; empty: string;
}) {
  // Subagents show while they work, and when typing finds them. Opening or closing the list by hand counts from then on.
  const [lists, setLists] = useState({ filter: '', open: new Map<string, boolean>() });
  const [now, tick] = useState(Date.now);
  // The pin being dragged, and the edge it would land on.
  const carried = useRef<Pin>(undefined);
  const [landing, land] = useState<{ key: string; after: boolean }>();
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  // A filter starts with every project open. What is folded then lasts as long as the filter.
  const [narrowed, narrow] = useState({ filter, paths: [] as string[] });
  const shut = !filter ? folded : narrowed.filter === filter ? narrowed.paths : none;
  function turn(path: string) {
    const paths = shut.includes(path) ? shut.filter(p => p !== path) : [...shut, path];
    if (filter) narrow({ filter, paths }); else fold(paths);
  }
  // The lists closed during a search are open again after it, and the search opens those it needs.
  const [filtered, setFiltered] = useState(lists);
  const expanded = !filter ? lists.open : filtered.filter === filter ? filtered.open : nothing;
  const expand = (open: Map<string, boolean>) => (filter ? setFiltered : setLists)({ filter, open });
  // A press that slips a few pixels becomes a drag, but was meant as a click.
  const grip = useRef({ x: 0, y: 0 });
  const slipped = (e: DragEvent) => e.dataTransfer.dropEffect === 'none' &&
    Math.hypot(e.clientX - grip.current.x, e.clientY - grip.current.y) < 12;
  const revealed = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!selected) { revealed.current = undefined; return; }
    if (revealed.current === selected) return;
    for (const [folder, group] of [...groups, ...pinned]) {
      const node = group.find(n => n.key === selected);
      if (!node) continue;
      revealed.current = selected;
      if (!node.parent) break;
      const path = folder.replace(/^folder:/, '');
      if (shut.includes(path)) turn(path);
      const next = new Map(expanded);
      for (let n: RosterNode | undefined = node.parent; n; n = n.parent) next.set(n.key, true);
      expand(next);
      break;
    }
  }, [selected, groups, pinned]);
  const rows = useMemo(() => {
    const items: Item[] = [];
    const collapsed = new Set(shut);
    function tree(group: RosterNode[], pin?: Pin) {
      let depth = 0;
      const base = pin ? group[0]!.depth : 0;
      for (const node of group) {
        const level = node.depth - base;
        if (level > depth) continue;
        depth = level;
        if (level && !(expanded.get(node.parent!.key) ?? unfolded.has(node))) continue;
        items.push({ key: node.key, node, depth: level, pin: level ? undefined : pin });
        depth++;
      }
    }
    function folder(path: string, group: RosterNode[], pin?: Pin) {
      const first = group[0]?.session;
      const show = !collapsed.has(path);
      items.push({ key: 'folder:' + path, folder: path, directory: pin ? path : first!.cwd, label: first ? project(first) : folderName(path), expanded: show, count: group.length, pin,
        status: group.some(n => n.status === 'needs-input') ? 'needs-input' : group.some(n => n.status === 'working') ? 'working' : undefined });
      if (!show) return;
      if (group.length) tree(group);
      else items.push({ key: 'none:' + path, note: tr('sessionsEmptyWindowTitle') });
    }
    if (pinned.size) items.push({ key: 'pinned', section: 'pinned' });
    for (const pin of pins) {
      const key = pinKey(pin), group = pinned.get(key);
      if (!group) continue;
      if (pin.kind === 'project') folder(pin.path, group, pin);
      else if (group.length) tree(group, pin);
      else if (settled) items.push({ key, note: t('This session no longer exists.'), pin });
    }
    items.push({ key: 'projects', section: 'projects' });
    for (const [path, group] of groups) folder(path, group);
    if (!groups.size && !loading && !(pinned.size && !filter)) items.push({ key: 'empty', note: empty });
    return items;
  }, [groups, unfolded, pinned, pins, settled, shut, filter, expanded, loading, empty]);
  const estimate = useCallback((row: Item) => {
    if ('section' in row) return 34;
    const child = 'depth' in row && row.depth > 0;
    const min = { compact: 27, comfortable: 32, spacious: 41 }[density] - (child ? 4 : 0);
    return Math.max(min, Math.ceil(scale * (child ? .88 : .93) * 1.35) + (density === 'compact' ? 4 : child ? 8 : 10));
  }, [density, scale]);
  if (!groups.size && !pinned.size) return <div className="roster">{heading}{loading ? <Busy shape="list"/> : <p className="hint">{empty}</p>}</div>;
  const target = (row: Item) => !pin || !('pin' in row && row.pin) ? undefined : {
    onDragOver(e: DragEvent<HTMLElement>) {
      if (!carried.current || pinKey(carried.current) === row.key) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const box = e.currentTarget.getBoundingClientRect(), after = e.clientY > box.top + box.height / 2;
      if (landing?.key !== row.key || landing.after !== after) land({ key: row.key, after });
    },
    onDragLeave() { land(undefined); },
    onDrop(e: DragEvent) {
      if (!carried.current || !landing) return;
      e.preventDefault();
      e.stopPropagation();
      pin(moveTo(carried.current, landing.key, landing.after));
      land(undefined);
    },
  };
  const edge = (row: Item) => landing?.key === row.key ? landing.after ? ' land-after' : ' land-before' : '';
  const toggle = (item: Pin, held: boolean) => pin && <button className="pin" title={t(held ? 'Unpin' : 'Pin')}
    onClick={() => pin(held ? without(pinKey(item)) : moveTo(item))}>{held ? <PinOff/> : <PinIcon/>}</button>;
  return <VirtualRows className="roster" label={t('Projects')} rows={rows} rowKey={itemKey} still={row => row.key === 'pinned' || 'note' in row && !row.pin}
    estimate={estimate} scale={scale} filter={filter} reveal={selected}>{row => {
    if ('section' in row) return row.section === 'projects' ? heading : <div className="section-label"><small>{tr('filePinned')}</small></div>;
    if ('note' in row) return <div className={'note' + edge(row)} {...target(row)}><span className="truncate">{row.note}</span>{row.pin && toggle(row.pin, true)}</div>;
    if ('folder' in row) {
      const item = row.directory ? projectPin(row.directory) : undefined;
      return <div className={'folder-line' + edge(row)} {...target(row)} draggable={!!pin && !!item} onDragStart={e => {
        carried.current = item;
        grip.current = { x: e.clientX, y: e.clientY };
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', row.folder);
      }} onDragEnd={e => { carried.current = undefined; land(undefined); if (slipped(e)) turn(row.folder); }}
        onContextMenu={e => { if (!item) return; e.preventDefault(); menu({ key: '', folder: row.directory }, e.clientX, e.clientY); }}>
        <button className="folder" title={row.folder} aria-expanded={row.expanded}
          onClick={() => turn(row.folder)}>
          {row.expanded ? <FolderOpen/> : <Folder/>}<strong>{row.label}</strong>
          {!row.expanded && <><StatusMark status={row.status}/><small>{row.count}</small></>}</button>
        <span className="row-tools">{item && toggle(item, !!row.pin)}
          {row.directory && create && <button title={tr('sessionRosterNewInProject', { project: row.label })}
            onClick={() => create(row.directory!)}><Plus/></button>}</span></div>;
    }
    const { node: { session, key, status, children }, depth } = row;
    const own = children.filter(child => !pinned.has(child.key));
    const count = own.length;
    const shown = expanded.get(key) ?? own.some(child => unfolded.has(child));
    const label = !count ? undefined : shown ? tr('sessionRosterHideChildren', { count }) : tr('sessionRosterShowChildren', { count });
    return <div className={'session-line' + (depth ? ' child' : row.pin ? ' top' : '') + (status === 'idle' ? ' idle' : '') + (selected === key ? ' selected' : visible.includes(key) ? ' visible' : '') + edge(row)}
      onContextMenu={e => { e.preventDefault(); menu({ key }, e.clientX, e.clientY); }} {...target(row)}
      draggable onDragStart={e => { carried.current = sessionPin(key); grip.current = { x: e.clientX, y: e.clientY }; lift(e, key); }}
      onDragEnd={e => { carried.current = undefined; land(undefined); settle(e); if (slipped(e)) open(key, e.ctrlKey || e.metaKey); }}
      style={depth ? { paddingLeft: 38 + Math.min(depth - 1, 4) * 12 } : undefined}>
      <button className="session" title={fullTitle(session.title)} aria-current={selected === key || undefined}
        onClick={e => open(key, e.ctrlKey || e.metaKey)}>{depth ? <StatusMark status={status} unread={unread.has(key)}/> : <SessionMark tool={session.tool} status={status} unread={unread.has(key)}/>}<span className="truncate">{session.title || session.id}</span></button>
      {!!count && <button className="kids" title={label} aria-label={label} aria-expanded={shown} onClick={() => expand(new Map(expanded).set(key, !shown))}><ChevronRight/>{count}</button>}
      {row.pin && <small className="of truncate" title={session.cwd}>{project(session)}</small>}
      {!row.pin && lastActive(session.updatedAt ?? session.createdAt, now)}
      {!depth && <span className="row-tools">{toggle(sessionPin(key), !!row.pin)}</span>}
    </div>;
  }}</VirtualRows>;
}
