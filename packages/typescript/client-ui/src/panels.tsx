import { t } from './i18n';
import { useEffect, useState, useMemo, useRef, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Download, FileText, Folder, SquareArrowOutUpRight, X } from 'lucide-react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import type { Ref, Client, BrowserFile } from '@cosyncing/broker-client';
import type { AgentMessage, DiffBodyRef } from '@cosyncing/protocol';
import { type Row, type Snapshot, words, errorText } from '@cosyncing/client-core';
import { Resource, download } from './common';

export function RichText({ source }: { source: string }) {
  return <Markdown remarkPlugins={[gfm]} components={{
    img: ({ alt }) => <span>{alt}</span>,
    a: ({ href, children }) => href && /^https?:\/\//i.test(href) ?
      <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  }}>{source}</Markdown>;
}
function HtmlPreview({ data }: { data: string }) {
  const [visible, set] = useState(!document.hidden);
  const sent = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const onVisibility = () => set(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  return visible ? <iframe title="HTML preview" sandbox="allow-scripts" src="./preview.html"
    referrerPolicy="no-referrer" onLoad={event => {
      if (sent.current !== event.currentTarget) {
        sent.current = event.currentTarget;
        event.currentTarget.contentWindow?.postMessage({ documentText: data }, '*');
      }
    }}/> : null;
}
function Media({ blob, name }: { blob: Blob; name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let active = '';
    function sync() {
      if (active) URL.revokeObjectURL(active);
      active = document.hidden ? '' : URL.createObjectURL(blob);
      setUrl(active);
    }
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => { document.removeEventListener('visibilitychange', sync); if (active) URL.revokeObjectURL(active); };
  }, [blob]);
  if (!url) return null;
  if (blob.type.startsWith('image/')) return <img alt={name} src={url}/>;
  if (blob.type.startsWith('video/')) return <video aria-label={name} src={url} controls/>;
  if (blob.type.startsWith('audio/')) return <audio aria-label={name} src={url} controls/>;
  return <p>Download to view this file.</p>;
}
function Reader({ file }: { file: BrowserFile }) {
  const [source, setSource] = useState(false);
  const isHtml = /\.html?$/i.test(file.path);
  const rendered = !file.truncated && file.encoding === 'utf8' && (isHtml || /\.(md|markdown|json)$/i.test(file.path));
  let output: ReactNode;
  if (file.encoding === 'base64' && !file.truncated && /^(image|video|audio)\//.test(file.mimeType)) {
    const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    output = <Media blob={new Blob([bytes], { type: file.mimeType })} name={file.path}/>;
  } else if (file.encoding !== 'utf8') output = <p>Binary file. Download to open.</p>;
  else if (!rendered || source) output = <pre>{file.data}</pre>;
  else if (isHtml) output = <HtmlPreview data={file.data}/>;
  else if (/\.json$/i.test(file.path)) {
    let text = file.data;
    try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Preserve malformed source. */ }
    output = <pre>{text}</pre>;
  } else output = <article><RichText source={file.data}/></article>;
  return <>{rendered && <button onClick={() => setSource(!source)}>{source ? 'Rendered' : 'Source'}</button>}
    {file.truncated && <p>Preview shortened. Download the original for the full file.</p>}{output}</>;
}
export type Attachment = Extract<AgentMessage, { type: 'file-artifact' }>;
function Delivered({ file, bytes }: { file: Attachment; bytes: Uint8Array }) {
  const blob = useMemo(() => new Blob([new Uint8Array(bytes)], { type: file.mimeType }), [bytes, file.mimeType]);
  const text = /^(text\/|application\/(json|xml))/.test(file.mimeType);
  return <>
    <button onClick={() => download(blob, file.name)}><Download/>Download {file.name}</button>
    {file.deliveryClass === 'export-attachment' ? <p>{file.redactionSummary || 'Download only'}</p> :
      text ? <Reader file={{ encoding: 'utf8', data: new TextDecoder().decode(bytes.slice(0, 2 ** 21)),
        mimeType: file.mimeType, truncated: bytes.length > 2 ** 21, path: file.name }}/> :
      <Media blob={blob} name={file.name}/>}
  </>;
}
export function Files({ client, target, initial, opened, artifact }: {
  artifact?: Attachment;
  client: Client; target: Ref; initial?: string; opened: (path: string) => void;
}) {
  const [path, set] = useState(initial ?? '');
  const [query, search] = useState('');
  const [error, fail] = useState('');
  async function get() {
    try {
      const bytes = await client.request('download', { ...target, path });
      download(new Blob([new Uint8Array(bytes)]), path);
    } catch (e) { fail(errorText(e)); }
  }
  if (artifact) {
    if (artifact.removedAt || !artifact.fetchUrl) return <p>Attachment unavailable.</p>;
    return <Resource query={() => client.request('artifact', { ...target, url: artifact.fetchUrl! })}>
      {bytes => <Delivered file={artifact} bytes={bytes}/>}</Resource>;
  }
  return <div className="files">
    <form className="search" onSubmit={e => {
      e.preventDefault(); search(String(new FormData(e.currentTarget).get('file') ?? '').trim());
    }}><input placeholder="Find a file" name="file" aria-label="Find a file"/><button>Search</button></form>
    {query && <Resource key={'search:' + query} query={() => client.request('findFiles', { ...target, query })}>
      {({ matches }) => <div className="file-list">{matches.map(item =>
        <button key={item.path} onClick={() => { search(''); set(item.path); opened(item.path); }}>{item.path}</button>)}
        {!matches.length && <p>No matching files</p>}<button onClick={() => search('')}>Close results</button></div>}</Resource>}
    <div className="bar">
    <button disabled={!path} aria-label="Up one folder" onClick={() => set(path.split('/').slice(0, -1).join('/'))}><ArrowLeft/></button>
    <strong className="truncate" title={path}>{path || 'Workspace'}</strong></div>
    {error && <p role="alert">{error}</p>}
    <Resource key={path} query={() => client.request('files', { ...target, path })}>{directory => {
      if (directory.entries) return <div className="file-list">{directory.entries.map(item => {
        const name = [path, item.name].filter(Boolean).join('/');
        return <button key={name} onClick={() => { set(name); if (item.type === 'file') opened(name); }}>
          {item.type === 'directory' ? <Folder/> : <FileText/>}{item.name}</button>;
      })}{!directory.entries.length && <p>Empty folder</p>}</div>;
      return <><button onClick={get}><Download/>{t('Download')}</button>
        <Resource query={() => client.request('read', { ...target, path })}>{file => <Reader file={file}/>}</Resource></>;
    }}</Resource></div>;
}

function turns(rows: Row[]) {
  const groups: { title: string; rows: Row[] }[] = [];
  for (const item of rows) {
    if (!groups.length || item.message.type === 'user-message') {
      groups.push({ title: words(item.message).slice(0, 100) || 'Earlier turn', rows: [] });
    }
    groups.at(-1)!.rows.push(item);
  }
  return groups;
}
function Lines({ diff }: { diff: string }) {
  const unified = diff.includes('@@');
  return <pre>{diff.split('\n').map((line, n) => <div key={n}
    className={line.startsWith('+') ? 'addition' : line.startsWith('-') ? 'deletion' : ''}
    data-hunk={line.startsWith('@@') || n === 0 && !unified ? true : undefined}>{line || ' '}</div>)}</pre>;
}
export function Changes({ rows, jump, client, target }: {
  rows: Row[]; jump: (key: string) => void; client: Client; target: Ref;
}) {
  const groups = useMemo(() => turns(rows).reverse(), [rows]);
  const [index, select] = useState(0);
  const [hunk, go] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const files = new Map<string, { key: string; diff?: string; ref?: DiffBodyRef }[]>();
  for (const { message: m, key } of groups[index]?.rows ?? []) {
    if (m.type !== 'tool-result' && m.type !== 'fs-edit') continue;
    const changes = m.type === 'tool-result' && m.fileChanges?.length ? m.fileChanges :
      m.diff || (m.type === 'tool-result' && m.diffRef) ? [{ path: m.path ?? 'Changes', diff: m.diff }] : [];
    for (const file of changes) {
      const list = files.get(file.path) ?? [];
      list.push({ key, diff: file.diff, ref: m.type === 'tool-result' ? m.diffRef : undefined });
      files.set(file.path, list);
    }
  }
  function step(by: number) {
    const hunks = panel.current!.querySelectorAll('[data-hunk]');
    if (!hunks.length) return;
    const i = (hunk + by + hunks.length) % hunks.length;
    go(i);
    hunks[i]?.scrollIntoView({ block: 'center' });
  }
  return <div className="changes" ref={panel}>
    <select aria-label="Conversation turn" value={index} onChange={e => { select(+e.target.value); go(0); }}>
      {groups.map((group, i) => <option key={i} value={i}>{group.title}</option>)}</select>
    <p>Changes in loaded messages only</p>
    {!files.size ? <p>No changes in this turn.</p> : <div className="bar"><button onClick={() => step(-1)}>Previous hunk</button>
      <button onClick={() => step(1)}>Next hunk</button></div>}
    {[...files].map(([path, items]) => <section key={path}><h3>{path}</h3>
      {items.map(({ key, diff, ref }, i) => <div key={key + i}><button onClick={() => jump(key)}><SquareArrowOutUpRight/>Show in chat</button>
        {diff ? <Lines diff={diff}/> : ref ? <Resource key={ref.contentHash} query={() => client.request('artifact', { ...target, url: ref.fetchUrl })}>
          {bytes => <>{ref.truncated && <p>Diff truncated</p>}<Lines diff={new TextDecoder().decode(bytes)}/></>}</Resource> :
          <p>Diff body unavailable in this window.</p>}</div>)}</section>)}
  </div>;
}
export function Diagnostics({ state, latency }: { state: Snapshot; latency: number }) {
  const [frames, setFrames] = useState({ stalls: 0, longest: 0 });
  useEffect(() => {
    let previous = performance.now(), raf = 0;
    const sample = (now: number) => {
      const elapsed = Math.round(now - previous);
      if (elapsed > 50 && !document.hidden) setFrames(f => ({ stalls: f.stalls + 1, longest: Math.max(f.longest, elapsed) }));
      previous = now;
      raf = requestAnimationFrame(sample);
    };
    raf = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(raf);
  }, []);
  const report = { 'Roster request (ms)': Math.round(latency), 'Retained messages': state.rows.length,
    Reconnects: state.reconnects, 'Frames over 50 ms': frames.stalls, 'Longest stall (ms)': frames.longest };
  return <section><p>Local measurements since opening this panel. Only the numbers shown here are exported.</p>
    <dl>{Object.entries(report).map(([label, value]) => <div className="bar" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <button onClick={() => download(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), 'performance.json')}>
      <Download/>Export measurements</button></section>;
}
export function Panel({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  return <aside className="panel"><header><ChevronRight/><strong>{title}</strong><button aria-label="Close panel" onClick={close}><X/></button></header>
    <div className="panel-content">{children}</div></aside>;
}
