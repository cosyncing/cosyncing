import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bot, Folder, FolderOpen, Plus } from 'lucide-react';
import type { SessionInfo } from '@cosyncing/protocol';
import { project, sessionKey } from '@cosyncing/client-core';
import { Busy } from './common';
import type { Density } from './preferences';
import { formatMessage, t } from './i18n';

declare const WORKSPACE_MARKS: string[];
const marks = new Set(WORKSPACE_MARKS);
export function AgentMark({ tool }: { tool: string }) {
  const file = (tool === 'pi' ? 'pi_agent' : tool.replaceAll('-', '_')) + '.png';
  return marks.has(file) ? <img className="agent-mark" alt={tool} title={tool} src={'agent-' + file}/> :
    <Bot className="agent-mark" aria-label={tool}/>;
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

type Item = { key: string; folder: string; directory?: string; label: string; expanded: boolean; count: number; status?: string } | { key: string; session: SessionInfo };
const itemKey = (item: Item) => item.key;

export type Visibility = { hidden: boolean; background: boolean; ide: boolean };
export function sessionVisible(s: SessionInfo, { hidden, background, ide }: Visibility) {
  if (!hidden && (s.appHidden || s.appHiddenByAncestor)) return false;
  if (s.status === 'needs-input') return true;
  if (s.origin === 'subagent' || s.origin === 'exec') return background;
  if (s.origin === 'vscode') return ide;
  return true;
}

export function VirtualRows<T>({ className, label, rows, rowKey, estimate, scale, filter, children }: {
  className: string; label: string; rows: T[]; rowKey(row: T): string;
  estimate: number; scale: number; filter: string; children(row: T): ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number>(undefined);
  const getItemKey = useCallback((i: number) => rowKey(rows[i]!), [rows, rowKey]);
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => container.current, getItemKey,
    estimateSize: () => estimate, overscan: 4,
  });
  useLayoutEffect(() => { list.measure(); }, [list, estimate, scale]);
  useLayoutEffect(() => { pendingFocus.current = undefined; container.current!.scrollTop = 0; }, [filter]);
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
    if (!Number.isInteger(current) || !rows.length) return;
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

export function SessionList({ groups, filter, folded, fold, selected, open, create, density, scale, loading, empty }: {
  groups: Map<string, SessionInfo[]>; filter: string; folded: string[]; fold(keys: string[]): void;
  selected?: string; open(key: string): void; create(path: string): void; density: Density; scale: number; loading: boolean; empty: string;
}) {
  // One line per folder says how much is under it and whether any of it runs.
  const rows = useMemo(() => {
    const items: Item[] = [];
    const collapsed = new Set(folded);
    for (const [folder, group] of groups) {
      const expanded = !!filter || !collapsed.has(folder);
      items.push({ key: 'folder:' + folder, folder, directory: group[0]!.cwd, label: project(group[0]!), expanded, count: group.length,
        status: group.some(s => s.status === 'needs-input') ? 'needs-input' : group.some(s => s.status === 'working') ? 'working' : undefined });
      if (expanded) for (const session of group) items.push({ key: sessionKey(session), session });
    }
    return items;
  }, [groups, folded, filter]);
  if (!rows.length) return <div className="roster">{loading ? <Busy/> : <p className="hint">{empty}</p>}</div>;
  return <VirtualRows className="roster" label={t('Projects')} rows={rows} rowKey={itemKey}
    estimate={{ compact: 28, comfortable: 34, spacious: 42 }[density]} scale={scale} filter={filter}>{row =>
    'folder' in row ? <><button className="folder" title={row.folder} aria-expanded={row.expanded}
      onClick={() => fold(folded.includes(row.folder) ? folded.filter(n => n !== row.folder) : [...folded, row.folder])}>
      {row.expanded ? <FolderOpen/> : <Folder/>}<strong>{row.label}</strong>
      {!row.expanded && <>{row.status && <i className={row.status}/>}<small>{row.count}</small></>}</button>
      {row.directory && <button className="folder-add" title={formatMessage('New session in {project}', { project: row.label })}
        onClick={() => create(row.directory!)}><Plus/></button>}</> :
      <button className={'session' + (selected === row.key ? ' selected' : '')} title={row.session.title} aria-current={selected === row.key || undefined}
        onClick={() => open(row.key)}><AgentMark tool={row.session.tool}/><span className="truncate">{row.session.title || row.session.id}</span>
        {row.session.status !== 'idle' && <i className={row.session.status}/>}</button>}
  </VirtualRows>;
}
