import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, Paperclip, Search, X } from 'lucide-react';
import type { Client, Ref } from '@cosyncing/broker-client';
import { errorText } from '@cosyncing/client-core';
import { Busy, Middle, useAnswers } from './common';
import { fileId, type FileTab } from './layout';
import { t, tr } from './i18n';

type Entry = FileTab & { folder?: boolean; parent?: string; level: number };
const deliveries = '\0';
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export function FileTree({ client, target, delivered, selected, changes, reveal, open, head }: {
  client: Client; target: Ref; delivered: FileTab[]; selected?: string; changes: Map<string, { added?: boolean }>;
  reveal?: { path: string }; open(tab: FileTab): void;
  // The panel's head, while no file is open there.
  head?: HTMLElement | null;
}) {
  const [query, search] = useState('');
  const [matches, found] = useState<{ query: string; paths: string[]; whole: boolean }>();
  const [error, fail] = useState('');
  const [retry, retryFolder] = useState<string>();
  const cache = useAnswers();
  const key = JSON.stringify(['folders', target.tool, target.id]);
  const [folders, setFolders] = useState(() => cache.get(key) as Map<string, Entry[]> ?? new Map<string, Entry[]>());
  useEffect(() => { cache.set(key, folders); }, [folders]);
  const [expanded, expand] = useState(new Set([deliveries, '']));
  const [cursor, select] = useState('');
  const tree = useRef<HTMLDivElement>(null);
  const loading = useRef(new Set<string>());
  const focus = useRef<string | undefined>(undefined);
  function load(path: string) {
    if (loading.current.has(path)) return;
    loading.current.add(path);
    fail('');
    void client.request('files', { ...target, path }).then(({ entries }) => {
      const children = (entries ?? []).map(item => ({
        path: path ? path + '/' + item.name : item.name, parent: path, folder: item.type === 'directory',
        level: path ? path.split('/').length + 1 : 1,
      })).sort((a, b) => Number(b.folder) - Number(a.folder));
      setFolders(prev => new Map(prev).set(path, children));
    }, e => { fail(errorText(e)); retryFolder(path); }).finally(() => loading.current.delete(path));
  }
  useEffect(() => { load(''); }, []);
  const previous = useRef(changes);
  useEffect(() => {
    const refresh = new Set<string>();
    for (const path of changes.keys()) {
      const folder = parentOf(path);
      if (!previous.current.has(path) && folders.has(folder)) refresh.add(folder);
    }
    previous.current = changes;
    refresh.forEach(load);
  }, [changes]);
  useEffect(() => {
    if (!query) return;
    retryFolder(undefined);
    let current = true;
    fail('');
    const timer = setTimeout(() => {
      void client.request('findFiles', { ...target, query, partial: true }).then(({ matches, partial }) => {
        if (current) found({ query, paths: matches.map(item => item.path), whole: !partial });
      }, e => { if (current) fail(errorText(e)); });
    }, 180);
    return () => { current = false; clearTimeout(timer); };
  }, [query]);
  useLayoutEffect(() => {
    if (!reveal) return;
    search('');
    const next = new Set(expanded);
    for (let path = reveal.path; path; path = parentOf(path)) {
      next.add(path);
      if (!folders.has(path)) load(path);
    }
    expand(next);
    focus.current = reveal.path;
  }, [reveal]);
  const items: Entry[] = [];
  function append(path: string) {
    for (const item of folders.get(path) ?? []) {
      items.push(item);
      if (item.folder && expanded.has(item.path)) append(item.path);
    }
  }
  if (query) {
    // Filter the folders already open at once. Older servers find complete
    // names only, so this is also what makes parts of a name work there.
    const needle = query.toLowerCase();
    const paths = new Set(matches?.query === query ? matches.paths : []);
    for (const children of folders.values()) {
      for (const { folder, path } of children) if (!folder && (needle.includes('/') ? path : path.split('/').pop()!).toLowerCase().includes(needle)) paths.add(path);
    }
    for (const path of paths) items.push({ path, level: 1 });
  } else {
    if (delivered.length) {
      items.push({ path: deliveries, level: 1, parent: '', folder: true });
      if (expanded.has(deliveries)) items.push(...delivered.map(tab => ({ ...tab, parent: deliveries, level: 2 })));
    }
    append('');
  }
  useLayoutEffect(() => {
    if (focus.current === undefined || query) return;
    const i = focus.current ? items.findIndex(item => fileId(item) === focus.current) : 0;
    const row = tree.current?.querySelectorAll<HTMLElement>('[role=treeitem]')[i];
    if (row) { row.focus(); row.scrollIntoView({ block: 'nearest' }); focus.current = undefined; }
  });
  const siblings = new Map<string | undefined, number>();
  const places = items.map(item => {
    const place = (siblings.get(item.parent) ?? 0) + 1;
    siblings.set(item.parent, place);
    return place;
  });
  const current = Math.max(0, items.findIndex(item => fileId(item) === cursor));
  function activate(item: Entry, keep: boolean) {
    const { path, artifact } = item;
    if (!item.folder) { open({ path, artifact, preview: !keep }); return; }
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      if (path !== deliveries) load(path);
    }
    expand(next);
  }
  const field = <div className="search"><Search/><input aria-label={t('Find a file')} placeholder={t('Find a file')} value={query}
      onChange={e => search(e.target.value)} onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'Enter') {
          e.preventDefault();
          tree.current?.querySelector<HTMLElement>('[role=treeitem]')?.focus();
        } else if (e.key === 'Escape' && query) { search(''); e.preventDefault(); }
      }}/>
      {query && <button title={t('Close results')} onClick={() => search('')}><X/></button>}
    </div>;
  return <div className="file-tree">
    {head ? createPortal(field, head) : field}
    {error && <small role="alert">{error}
      {!query && retry !== undefined && <button onClick={() => load(retry)}>{t('Retry')}</button>}</small>}
    {!query && !error && !items.length && !folders.has('') && <Busy shape="list"/>}
    <div role="tree" ref={tree} aria-label={t('Files')} onKeyDown={e => {
      const item = items[current];
      if (!item) return;
      let to = current;
      const opened = expanded.has(item.path);
      switch (e.key) {
        case 'ArrowDown': to++; break;
        case 'ArrowUp': to--; break;
        case 'Home': to = 0; break;
        case 'End': to = items.length - 1; break;
        case 'ArrowRight':
          if (item.folder && !opened) activate(item, false);
          else if (items[current + 1]?.parent === item.path) to++;
          break;
        case 'ArrowLeft':
          if (item.folder && opened) activate(item, false);
          else to = items.findIndex(row => row.path === item.parent);
          break;
        case 'Enter': case ' ': activate(item, e.key === 'Enter'); break;
        default: return;
      }
      e.preventDefault();
      if (to !== current) tree.current?.querySelectorAll<HTMLElement>('[role=treeitem]')[to]?.focus();
    }}>
      {items.map((item, i) => {
        const { path, folder, artifact, level } = item;
        const id = fileId(item);
        const expandedFolder = expanded.has(path);
        const name = path === deliveries ? t('Files from this session') : path.split('/').pop()!;
        const change = !folder && !artifact && changes.get(path);
        return <div key={id} role="treeitem" tabIndex={current === i ? 0 : -1} aria-level={level}
          aria-posinset={places[i]} aria-setsize={siblings.get(item.parent)}
          aria-expanded={folder ? expandedFolder : undefined} aria-selected={selected === id}
          aria-label={query ? path : name} aria-description={change ? change.added ?
            tr('toolRowCreated', { name }) : tr('toolRowEdited', { name }) : undefined}
          title={path === deliveries ? name : path} onFocus={() => select(id)}
          style={{ paddingLeft: 7 + Math.min(6, level - 1) * 15 }}
          onClick={e => { if (!folder || e.detail < 2) activate(item, e.detail === 2); }}>
          {folder ? <>{expandedFolder ? <ChevronDown/> : <ChevronRight/>}{expandedFolder ? <FolderOpen/> : <Folder/>}</> :
            artifact ? <Paperclip/> : <FileText/>}
          <span><Middle value={name}/>{query && parentOf(path) && <small><Middle value={parentOf(path)}/></small>}</span>
          {change && <b className={change.added ? 'added' : undefined}>{change.added ? 'A' : 'M'}</b>}
        </div>;
      })}
    </div>
    {!items.length && (query ? matches?.query === query : folders.has('')) && <small>{t(!query ? 'Empty folder' : matches?.whole ? 'No matching files. This server finds complete names only.' : 'No matching files')}</small>}
  </div>;
}
