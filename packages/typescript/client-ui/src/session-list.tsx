import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import type { SessionInfo } from '@cosyncing/protocol';
import { project, sessionKey } from '@cosyncing/client-core';
import { Busy } from './common';
import { t } from './i18n';

type Item = { key: string; folder: string; label: string; expanded: boolean } | { key: string; session: SessionInfo };

export function SessionList({ groups, filter, folded, fold, selected, open, compact, scale, loading }: {
  groups: Map<string, SessionInfo[]>; filter: string; folded: string[]; fold(keys: string[]): void;
  selected?: string; open(key: string): void; compact: boolean; scale: number; loading: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => {
    const items: Item[] = [];
    const collapsed = new Set(folded);
    for (const [folder, group] of groups) {
      const expanded = !!filter || !collapsed.has(folder);
      items.push({ key: 'folder:' + folder, folder, label: project(group[0]!), expanded });
      if (expanded) for (const session of group) items.push({ key: sessionKey(session), session });
    }
    return items;
  }, [groups, folded, filter]);
  const getItemKey = useCallback((i: number) => rows[i]!.key, [rows]);
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => container.current, getItemKey,
    estimateSize: () => compact ? 27 : 35, overscan: 4,
  });
  useLayoutEffect(() => { list.measure(); }, [list, compact, scale]);
  useLayoutEffect(() => { container.current!.scrollTop = 0; }, [filter]);
  return <div className="roster" ref={container} onKeyDown={e => {
    const current = Number((e.target as HTMLElement).closest('[data-index]')?.getAttribute('data-index'));
    if (!Number.isInteger(current) || !rows.length) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 :
      e.key === 'ArrowDown' ? current + 1 : e.key === 'ArrowUp' ? current - 1 : -1;
    if (next < 0 || next >= rows.length) return;
    e.preventDefault();
    list.scrollToIndex(next, { align: 'auto' });
    requestAnimationFrame(() => container.current?.querySelector<HTMLButtonElement>('[data-index="' + next + '"] button')?.focus());
  }}>
    <div className="roster-items" style={{ height: list.getTotalSize() }}>{list.getVirtualItems().map(item => {
      const row = rows[item.index]!;
      return <div className="roster-row" key={row.key} data-index={item.index} ref={list.measureElement}
        style={{ transform: 'translateY(' + item.start + 'px)' }}>
        {'folder' in row ? <button className="folder" title={row.folder} aria-expanded={row.expanded}
          onClick={() => fold(folded.includes(row.folder) ? folded.filter(n => n !== row.folder) : [...folded, row.folder])}>
          {row.expanded ? <ChevronDown/> : <ChevronRight/>}<Folder/><strong>{row.label}</strong></button> :
          <button className={'session' + (selected === row.key ? ' selected' : '')} title={row.session.title}
            onClick={() => open(row.key)}><i className={row.session.status}/><span className="truncate">{row.session.title || row.session.id}</span>
            <small>{row.session.tool}</small></button>}
      </div>;
    })}</div>
    {!rows.length && (loading ? <Busy/> : <p>{t('No matching sessions')}</p>)}
  </div>;
}
