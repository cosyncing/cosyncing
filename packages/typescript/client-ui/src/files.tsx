import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, Maximize2, Minimize2, PanelLeft, X } from 'lucide-react';
import type { Client, Ref } from '@cosyncing/broker-client';
import { errorText, type Row } from '@cosyncing/client-core';
import { Busy, Middle, useAnswers, download, localPath, outsideProject } from './common';
import { changedFiles, type Attachment } from './panels';
import { fileId, openFiles, showFile, type FileTab, type Leaf } from './layout';
import { FileTree } from './file-tree';
import { Reader } from './viewers';
import { deliveredFile, mediaType, readError, readFile, type ReaderFile, type Position } from './file-data';
import { t } from './i18n';

export type FileLocation = { path?: string; line?: number; hash?: string; folder?: string };
const positions = new Map<string, Position>();

export function Files({ pane, set, account, client, target, rows, cwd, location, anchor, expanded, expand,
  openHtml, transfers, quote, remember, dock }: {
  pane: Leaf; set(values: Partial<Leaf>): void; account: string; client: Client; target: Ref; rows: Row[]; cwd?: string;
  location?: FileLocation; anchor(to?: FileLocation): void; expanded: boolean; expand(value: boolean): void;
  openHtml?: (text: string) => Promise<void>; transfers: ReturnType<typeof import('./transfers').useTransfers>;
  quote(text: string): void; remember(path: string): void; dock?: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const uid = useId();
  const previewClick = useRef(false);
  const tabs = openFiles(pane);
  const index = pane.file ? tabs.findIndex(tab => fileId(tab) === pane.file) : tabs.length - 1;
  const tab = tabs[index];
  const selected = tab && fileId(tab);
  const [tree, toggle] = useState(!tab);
  const [head, place] = useState<HTMLElement | null>(null);
  const [reveal, show] = useState<{ path: string }>();
  const [find, search] = useState(0);
  const cache = useAnswers();
  const fileKey = JSON.stringify(['file', pane.active, selected]);
  const [current, store] = useState<{ key: string; file: ReaderFile }>();
  const [error, fail] = useState('');
  const [pending, offer] = useState(false);
  const [revision, reload] = useState(0);
  const position = useMemo(() => {
    const key = JSON.stringify([account, pane.active, selected]);
    const saved = positions.get(key) ?? {};
    if (selected) positions.set(key, saved);
    return saved;
  }, [account, pane.active, selected]);
  const { attachments, delivered, changes } = useMemo(() => {
    const attachments = new Map<string, Attachment>();
    for (const { message } of rows) {
      if (message.type === 'file-artifact') attachments.set(message.artifactKey ?? message.path, message);
    }
    const delivered = [...attachments].flatMap(([artifact, item]) =>
      !item.userMessageKey && !item.removedAt && item.fetchUrl ? [{ artifact, path: item.name }] : []).reverse();
    const changes = new Map([...changedFiles(rows)].map(([path, file]) => [localPath(path, cwd), file]));
    return { attachments, delivered, changes };
  }, [rows, cwd]);
  const artifact = tab?.artifact ? attachments.get(tab.artifact) : undefined;
  const url = !artifact?.removedAt && artifact?.fetchUrl;
  const file = tab?.artifact && !url ? undefined : current?.key === fileKey ? current.file : cache.get(fileKey) as ReaderFile | undefined;
  const last = selected ? changes.get(selected)?.items.at(-1) : undefined;
  const transfer = transfers.list.find(j => j.source.path === selected && j.source.id === target.id && j.source.tool === target.tool);
  function focusTab() {
    const root = panel.current;
    (root?.querySelector<HTMLElement>('[role=tab][aria-selected=true]') ?? root?.querySelector('input'))?.focus();
  }
  useLayoutEffect(() => {
    search(0);
    if (!tab) toggle(true);
    else {
      if (!tab.artifact) remember(tab.path);
      panel.current?.querySelector('[aria-selected=true][role=tab]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
    if (!panel.current?.contains(document.activeElement) && panel.current?.closest('.pane.focus')) focusTab();
  }, [selected]);
  useLayoutEffect(() => {
    if (location?.folder !== undefined) { toggle(true); show({ path: location.folder }); }
    else if (location && panel.current!.clientWidth < 620) { toggle(false); focusTab(); }
  }, [location]);
  useEffect(() => {
    let current = true;
    fail(''); offer(false);
    if (!tab || !selected) return;
    if (tab.artifact && (!artifact || !url)) { cache.delete(fileKey); store(undefined); fail(t('Attachment unavailable.')); return; }
    function hasSelection() {
      const selection = window.getSelection();
      return file && selection && !selection.isCollapsed && panel.current?.querySelector('.reader')?.contains(selection.anchorNode);
    }
    if (hasSelection()) { offer(true); return; }
    const request = artifact && url ? client.request('artifact', { ...target, url }).then(data => deliveredFile(artifact, data)) :
      readFile(client, target, tab.path);
    void request.then(value => {
      if (!current) return;
      if (hasSelection()) offer(true);
      else {
        store({ key: fileKey, file: value });
        // Keep the last few files for a quick return, but nothing large.
        cache.delete(fileKey);
        if ((value.size ?? value.data.length) <= 2 * 1024 * 1024) cache.set(fileKey, value);
        for (const old of [...cache.keys()].filter(key => key.startsWith('["file"')).slice(0, -12)) cache.delete(old);
      }
    }, e => { if (current) fail(readError(e)); });
    return () => { current = false; };
  }, [selected, url, last?.key, last?.diff, revision]);
  function open(next: FileTab, to?: FileLocation) {
    set(showFile(pane, next));
    anchor(to && { ...to, path: next.path });
    if (panel.current!.clientWidth < 620) {
      previewClick.current = !!next.preview;
      toggle(false);
      panel.current!.focus();
    }
  }
  function remove(at: number) {
    const next = tabs.filter((_, i) => i !== at);
    const neighbor = next[Math.min(at, next.length - 1)];
    set({ fileTabs: { ...pane.fileTabs, [pane.active]: next },
      file: at !== index ? selected : neighbor && fileId(neighbor) });
    if (at === index) anchor();
    requestAnimationFrame(focusTab);
  }
  const save = () => {
    if (file?.attachment) download(file.attachment, tab!.path);
    else if (tab && !tab.artifact) transfers.start({ ...target, path: tab.path });
  };
  const canSave = !!tab && (tab.artifact ? !!url && !!file?.attachment : !transfers.full);
  const visible = tree || !tab;
  return <aside className="panel file-panel" aria-label={t('Files')}>
    <div className={'files' + (expanded ? ' expanded' : '')} tabIndex={-1} ref={panel}
      onClickCapture={e => {
        // In the narrow layout the first click has already hidden the tree.
        if (previewClick.current && e.detail === 2 && tab?.preview) {
          e.stopPropagation(); e.preventDefault();
          set(showFile(pane, { ...tab, preview: false }));
        }
        previewClick.current = false;
      }}
      onKeyDownCapture={e => {
        if (e.key === 'Escape' && expanded && !(e.target as Element).closest('.source-tools.search,option')) {
          e.stopPropagation(); e.preventDefault(); expand(false);
        }
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.defaultPrevented) return;
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
        if (e.key.toLowerCase() === 'w') {
          e.preventDefault();
          if (tab) remove(index);
          else set({ side: undefined });
        } else if (e.key.toLowerCase() === 'f') {
          e.preventDefault();
          if (tab && file && (file.encoding === 'utf8' || /\.pdf$/i.test(file.path) && !file.truncated) && !mediaType(file) && !file.downloadOnly) {
            if (panel.current!.clientWidth < 620) toggle(false);
            search(i => i + 1);
          } else {
            toggle(true);
            requestAnimationFrame(() => panel.current?.querySelector('input')?.focus());
          }
        }
      }}>
      <header className="file-head">
        {!tab ? <div className="slot" ref={place}/> : <><button title={t('File tree')} aria-pressed={visible} onClick={() => {
          toggle(!tree);
          if (!tree) show({ path: tab.artifact || outsideProject(tab.path) ? '' : tab.path.split('/').slice(0, -1).join('/') });
        }}><PanelLeft/></button>
        <div role="tablist" aria-label={t('Open files')} onKeyDown={e => {
          let to = index;
          switch (e.key) {
            case 'ArrowLeft': to = (index - 1 + tabs.length) % tabs.length; break;
            case 'ArrowRight': to = (index + 1) % tabs.length; break;
            case 'Home': to = 0; break;
            case 'End': to = tabs.length - 1; break;
            case 'Delete': remove(index); e.preventDefault(); return;
            default: return;
          }
          e.preventDefault();
          open(tabs[to]!);
          requestAnimationFrame(focusTab);
        }}>
          {tabs.map((item, i) => <div key={fileId(item)} className="file-tab"
            onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
            onAuxClick={e => { if (e.button === 1) remove(i); }}>
            <button role="tab" id={uid + '-' + i} aria-selected={i === index} tabIndex={i === index ? 0 : -1}
              aria-controls={i === index ? uid : undefined} title={item.path} aria-label={item.path.split('/').pop()!}
              onClick={e => open(e.detail === 2 ? { ...item, preview: false } : item)}
              className={item.preview ? 'unpin' : undefined}><Middle value={item.path.split('/').pop()!}/></button>
            {i === index && <button tabIndex={-1} title={t('Close file')} onClick={() => remove(i)}><X/></button>}
          </div>)}
        </div>
        {canSave && <button title={t('Download')} onClick={save}><Download/></button>}</>}
        {!expanded && dock}
        <button title={t(expanded ? 'Return to conversation' : 'Expand reader')} data-dock={expanded || undefined}
          onClick={() => expand(!expanded)}>{expanded ? <Minimize2/> : <Maximize2/>}</button>
        <button aria-label={t('Close panel')} onClick={() => set({ side: undefined })}><X/></button>
      </header>
      <div className={'file-split' + (visible ? ' with-tree' : '')}>
        <FileTree client={client} target={target} selected={selected} changes={changes}
          reveal={reveal} delivered={delivered} open={open} head={tab ? null : head}/>
        {tab && <div className="reader" role="tabpanel" id={uid} aria-labelledby={uid + '-' + index} tabIndex={0}>
          {(pending || error) && <div role="alert" className="refresh-error">{error || t('This file has changed.')}
            <button onClick={() => { window.getSelection()?.removeAllRanges(); reload(n => n + 1); }}>{t(pending ? 'Reload' : 'Retry')}</button></div>}
          {file ? <Reader key={selected} file={file} position={position} cwd={cwd} location={location?.path === tab.path ? location : undefined} find={find}
            client={client} target={target} open={(path, to) => open({ path }, to)} quote={quote}
            folder={path => { show({ path }); toggle(true); }} save={canSave ? save : undefined}
            openHtml={openHtml && (text => openHtml(text).catch(e => fail(errorText(e))))}/> : !error && <Busy shape="list"/>}
          {transfer && <small role="status">{transfer.error || t(transfer.status)}</small>}
        </div>}
      </div>
    </div>
  </aside>;
}
