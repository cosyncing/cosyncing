import { useEffect, useId, useState } from 'react';
import type { FolderListing } from '@cosyncing/protocol';
import type { Client } from '@cosyncing/broker-client';
import { CornerLeftUp, Folder, FolderGit2 } from 'lucide-react';
import { folderName } from './session-list';
import { Middle } from './common';
import { t, tr } from './i18n';

// A path up to its last separator, and what follows it.
const split = (text: string) => {
  const end = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1;
  return [text.slice(0, end), text.slice(end)] as const;
};
const starts = (name: string, typed: string) => name.toLowerCase().startsWith(typed.toLowerCase());
const raise = (list: HTMLElement | null) => list?.showPopover();
type Entry = { path: string; label: string; kind: 'up' | 'project' | 'folder' };

/** Where a session starts: the projects of this server, then the folders of its computer. */
export function FolderField({ client, projects, initial = '' }: {
  client: Client; projects: string[]; initial?: string;
}) {
  const id = useId();
  const [text, type] = useState(initial);
  const [open, show] = useState(false);
  const [marked, mark] = useState(-1);
  const [answer, hear] = useState<{ folder: string } & Partial<FolderListing>>();
  const [folder, name] = split(text === '~' ? '~/' : text);
  useEffect(() => {
    let stale = false;
    const hold = (listing?: FolderListing) => { if (!stale) hear({ folder, ...listing }); };
    // An older server cannot say. The projects are offered all the same.
    client.request('folders', folder).then(hold, () => hold());
    return () => { stale = true; };
  }, [client, folder]);

  const here = answer?.folder === folder ? answer : undefined;
  const slash = here?.path?.includes('\\') ? '\\' : '/';
  const under = (parent: string) => /[\\/]$/.test(parent) ? parent : parent + slash;
  const inside = here?.folders?.filter(f => starts(f, name) && (name.startsWith('.') || !f.startsWith('.'))) ?? [];
  const entries: Entry[] = [];
  if (folder && !name && here?.parent) {
    // Keeps the reader's own spelling, such as ~, as long as that is possible.
    const above = /^(.*[\\/])(?!\.\.?[\\/]|~[\\/])[^\\/]+[\\/]$/.exec(folder)?.[1];
    entries.push({ kind: 'up', path: above ?? under(here.parent), label: tr('newSessionFolderUp') });
  }
  // A project in the typed folder is one of its folders.
  const listedHere = new Set(folder ? inside.map(f => under(here!.path!) + f) : []);
  const known = folder && !name ? [] :
    projects.filter(p => p !== text && !listedHere.has(p) && p.toLowerCase().includes(text.toLowerCase())).slice(0, 8);
  for (const path of known) entries.push({ kind: 'project', path, label: folderName(path) });
  for (const f of inside) entries.push({ kind: 'folder', path: (folder || '~' + slash) + f + slash, label: f });
  const missing = here?.path !== undefined && !here.truncated && (name ? !here.folders!.some(f => starts(f, name)) : !here.exists);
  const listed = open && entries.length > 0;
  const choose = ({ path, kind }: Entry) => { type(path); mark(-1); show(kind !== 'project'); };
  return <div className="folder-field">
    <label>{t('Project directory')}<input name="directory" value={text} placeholder={tr('newSessionDirectoryHint')} autoComplete="off" spellCheck={false}
      role="combobox" aria-expanded={listed} aria-controls={id} aria-autocomplete="list" aria-activedescendant={listed && marked >= 0 ? id + marked : undefined}
      aria-describedby={id + 'hint'} onChange={e => { type(e.target.value); mark(-1); show(true); }} onClick={() => show(true)} onBlur={() => show(false)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
        // Tab completes what is typed, as in a terminal. With nothing to complete it goes to the next field.
        const entry = entries[marked] ?? (e.key === 'Tab' && name ? entries.find(entry => entry.kind === 'folder') : undefined);
        if (step) {
          show(true);
          if (entries.length) mark(listed ? (marked + step + entries.length + (marked < 0 && step < 0 ? 1 : 0)) % entries.length : 0);
        } else if (listed && e.key === 'Escape') show(false);
        else if (listed && entry && !e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) choose(entry);
        else return;
        e.preventDefault();
      }}/></label>
    <small id={id + 'hint'} data-missing={missing || undefined}>{missing ? tr('newSessionFolderMissing') :
      here?.path && <Middle value={name ? under(here.path) + name : here.path}/>}</small>
    {listed && <div id={id} className="folder-list" role="listbox" aria-label={t('Project directory')} popover="manual" ref={raise} onMouseDown={e => e.preventDefault()}>
      {entries.map((entry, i) => <div key={entry.kind + entry.path} id={id + i} role="option" aria-selected={i === marked}
        ref={i === marked ? row => row?.scrollIntoView({ block: 'nearest' }) : undefined} onClick={() => choose(entry)}>
        {entry.kind === 'up' ? <CornerLeftUp/> : entry.kind === 'project' ? <FolderGit2/> : <Folder/>}
        <span className="truncate">{entry.label}</span>{entry.kind === 'project' && <small><Middle value={entry.path}/></small>}
      </div>)}
      {here?.truncated && <p className="hint">{tr('newSessionFolderMore')}</p>}
    </div>}
  </div>;
}
