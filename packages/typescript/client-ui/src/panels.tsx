import { Code, Source } from './code';
import { formatMessage, t, tr } from './i18n';
import { memo, useEffect, useState, useMemo, useRef, type ReactNode } from 'react';
import { Paperclip, ArrowLeft, Copy, GitFork, Undo2, Redo2, ChevronRight, Download, FileText, Folder, SquareArrowOutUpRight, X } from 'lucide-react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import type { Ref, Client, BrowserFile } from '@cosyncing/broker-client';
import type { AgentMessage, DiffBodyRef, FileChange, SessionInfo } from '@cosyncing/protocol';
import { type Conversation, type Row, type Snapshot, words, errorText } from '@cosyncing/client-core';
import { Resource, download } from './common';

export function TerminalOutput({ rows }: { rows: Row[] }) {
  const [all, show] = useState(false);
  const [result, say] = useState('');
  const messages = rows.flatMap(({ message }) => message.type === 'terminal-output' ? [message.data] : []);
  const text = (all ? messages : messages.slice(-30)).join('');
  return <section><div className="bar">
    <button onClick={() => show(!all)}>{all ? t('Recent') : t('All loaded output')}</button>
    <button disabled={!text} onClick={() => navigator.clipboard.writeText(text).then(() => say('Copied'), () => say('Copy unavailable'))}>{t('Copy')}</button>
    <small>{result}</small></div><pre>{text || t('No output')}</pre></section>;
}

export function SessionActions({ client, session, conversation, opened, disabled }: {
  client: Client; session: SessionInfo; conversation: Conversation; opened: (s: SessionInfo) => void; disabled?: string;
}) {
  const [error, fail] = useState('');
  const [working, set] = useState(false);
  const ref = conversation.ref;
  const info = conversation.snapshot();
  async function run(action: string, label: string) {
    if (working) return;
    fail(''); set(true);
    try {
      if (action === 'export') {
        const { nonce, confirm: card } = await client.request('prepareExport', ref);
        if (card.tool !== ref.tool || card.sessionId !== ref.id || !nonce) throw Error(t('Export confirmation mismatch.'));
        if (!confirm(formatMessage('Export {session} as {format}?', { session: card.sessionTitle || ref.id, format: card.format }) +
          '\n' + card.redactionMode + ' · ' + card.tier + ' · ' +
          formatMessage('{minutes} min retention · {size} MiB maximum. Review the file for sensitive content before sharing.',
            { minutes: card.retentionMinutes, size: numberOfMiB(card.sizeCapBytes) }))) return;
        const { artifact } = await client.request('exportTranscript', { ...ref, nonce });
        if (artifact.deliveryClass !== 'export-attachment' || !artifact.fetchUrl) throw Error(t('No export file returned.'));
        const bytes = await client.request('artifact', { ...ref, url: artifact.fetchUrl });
        download(new Blob([new Uint8Array(bytes)]), artifact.name);
      } else {
        if (!confirm(formatMessage('Confirm {action} for {session}?', { action: label, session: session.title || session.id }))) return;
        if (action === 'fork' || action === 'clone') {
          const result = await client.request(action, ref);
          if (result.session) opened(result.session);
        } else await conversation.act({ kind: 'command', name: action });
      }
    } catch (e) { fail(errorText(e)); }
    finally { set(false); }
  }
  function action(name: string, label: string, icon: ReactNode) {
    const reason = working ? t('Action in progress') : name === 'export' ? undefined : disabled;
    return <button className="outline" key={name} title={reason} disabled={!!reason}
      aria-description={reason} onClick={() => run(name, label)}>{icon}{label}</button>;
  }
  return <>
    <div className="bar" role="group" aria-label={t('Session actions')}>
      <Resource query={() => client.request('agents', null)}>{({ agents }) => {
        const features = agents.find(a => a.id === ref.tool);
        return <>{features?.canFork && action('fork', t('Fork'), <GitFork/>)}
          {features?.canClone && action('clone', t('Clone'), <Copy/>)}
          {features?.canTranscriptExport && action('export', tr('export'), <Download/>)}</>;
      }}</Resource>
      {['undo', 'redo'].map(name => {
        const command = info.commands.find(c => c.name.replace(/^\//, '') === name);
        return command && (name === 'undo' ? action(command.name, tr('inboxEnhancementUndo'), <Undo2/>) :
          action(command.name, t('Redo'), <Redo2/>));
      })}
    </div>
    {working && <small role="status">{t('Action in progress')}</small>}
    {error && <p role="alert">{error}</p>}
  </>;
}
const numberOfMiB = (bytes: number) => (bytes / 1048576).toFixed(1);

export function RichText({ source }: { source: string }) {
  return <Markdown remarkPlugins={[gfm]} components={{
    code: ({ className, children }) => {
      const language = /language-(\S+)/.exec(className ?? '')?.[1];
      return language && typeof children === 'string' ? <Code text={children} language={language}/> : <code>{children}</code>;
    },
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
  return visible ? <iframe title={t('HTML preview')} sandbox="allow-scripts" src="./preview.html"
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
  return <p>{t('Download to view this file.')}</p>;
}
function Reader({ file, line }: { file: BrowserFile; line?: number }) {
  const [source, setSource] = useState(!!line);
  const isHtml = /\.html?$/i.test(file.path);
  const rendered = !file.truncated && file.encoding === 'utf8' && (isHtml || /\.(md|markdown|json)$/i.test(file.path));
  let output: ReactNode;
  if (file.encoding === 'base64' && !file.truncated && /^(image|video|audio)\//.test(file.mimeType)) {
    const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    output = <Media blob={new Blob([bytes], { type: file.mimeType })} name={file.path}/>;
  } else if (file.encoding !== 'utf8') output = <p>{t('Binary file. Download to open.')}</p>;
  else if (!rendered || source) output = <Source text={file.data} path={file.path} line={line}/>;
  else if (isHtml) output = <HtmlPreview data={file.data}/>;
  else if (/\.json$/i.test(file.path)) {
    let text = file.data;
    try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Preserve malformed source. */ }
    output = <Source text={text} path={file.path}/>;
  } else output = <article><RichText source={file.data}/></article>;
  return <>{rendered && <button onClick={() => setSource(!source)}>{source ? t('Rendered') : t('Source')}</button>}
    {file.truncated && <p>{t('Preview shortened. Download the original for the full file.')}</p>}{output}</>;
}
export type Attachment = Extract<AgentMessage, { type: 'file-artifact' }>;
function Delivered({ file, bytes }: { file: Attachment; bytes: Uint8Array }) {
  const blob = useMemo(() => new Blob([new Uint8Array(bytes)], { type: file.mimeType }), [bytes, file.mimeType]);
  const text = /^(text\/|application\/(json|xml))/.test(file.mimeType);
  return <>
    <button onClick={() => download(blob, file.name)}><Download/>{t('Download')} {file.name}</button>
    {file.deliveryClass === 'export-attachment' ? <p>{file.redactionSummary || 'Download only'}</p> :
      text ? <Reader file={{ encoding: 'utf8', data: new TextDecoder().decode(bytes.slice(0, 2 ** 21)),
        mimeType: file.mimeType, truncated: bytes.length > 2 ** 21, path: file.name }}/> :
      <Media blob={blob} name={file.name}/>}
  </>;
}
export function Files({ client, target, initial, line, opened, artifact, delivered, show, openHtml, transfers }: {
  // Everything the agent handed over, including files whose message is not loaded.
  delivered: Attachment[]; show: (file: Attachment) => void;
  line?: number;
  transfers: ReturnType<typeof import('./transfers').useTransfers>;
  openHtml?: (text: string) => Promise<void>;
  artifact?: Attachment;
  client: Client; target: Ref; initial?: string; opened: (path: string) => void;
}) {
  const [path, set] = useState(initial ?? '');
  const [query, search] = useState('');
  const [error, fail] = useState('');
  const latest = transfers.list.find(j => j.source.path === path && j.source.id === target.id);
  if (artifact) {
    if (artifact.removedAt || !artifact.fetchUrl) return <p>{t('Attachment unavailable.')}</p>;
    return <Resource query={() => client.request('artifact', { ...target, url: artifact.fetchUrl! })}>
      {bytes => <Delivered file={artifact} bytes={bytes}/>}</Resource>;
  }
  return <div className="files">
    {!path && !query && delivered.length > 0 && <details open><summary>{t('Files from this session')}</summary><div className="file-list">{delivered.map(file =>
      <button key={file.artifactKey ?? file.path} onClick={() => show(file)}><Paperclip/><span className="truncate">{file.name}</span></button>)}</div></details>}
    <form className="search" onSubmit={e => {
      e.preventDefault(); search(String(new FormData(e.currentTarget).get('file') ?? '').trim());
    }}><input placeholder={t('Find a file')} name="file" aria-label={t('Find a file')}/><button>{t('Search')}</button></form>
    {query && <Resource key={'search:' + query} query={() => client.request('findFiles', { ...target, query })}>
      {({ matches }) => <div className="file-list">{matches.map(item =>
        <button key={item.path} onClick={() => { search(''); set(item.path); opened(item.path); }}>{item.path}</button>)}
        {!matches.length && <p>{t('No matching files')}</p>}<button onClick={() => search('')}>{t('Close results')}</button></div>}</Resource>}
    <div className="bar">
    <button disabled={!path} aria-label={t('Up one folder')} onClick={() =>
      set(/^(?:[\\/~]|[A-Za-z]:)/.test(path) ? '' : path.split('/').slice(0, -1).join('/'))}><ArrowLeft/></button>
    <strong className="truncate" title={path}>{path || 'Workspace'}</strong></div>
    {error && <p role="alert">{error}</p>}
    <Resource key={path} query={() => client.request('files', { ...target, path })}>{directory => {
      if (directory.entries) return <div className="file-list">{directory.entries.map(item => {
        const name = [path, item.name].filter(Boolean).join('/');
        return <button key={name} onClick={() => { set(name); if (item.type === 'file') opened(name); }}>
          {item.type === 'directory' ? <Folder/> : <FileText/>}{item.name}</button>;
      })}{!directory.entries.length && <p>{t('Empty folder')}</p>}</div>;
      return <><button disabled={transfers.full} onClick={() => transfers.start({ ...target, path })}><Download/>{t('Download')}</button>
        {latest && <small>{latest.error || latest.status}</small>}
        <Resource query={() => client.request('read', { ...target, path })}>{file => <>
          {openHtml && !file.truncated && file.encoding === 'utf8' && /\.html?$/i.test(file.path) &&
            <button onClick={() => openHtml(file.data).catch(e => fail(errorText(e)))}>{t('Open in browser')}</button>}
          <Reader file={file} line={path === initial ? line : undefined}/></>}</Resource></>;
    }}</Resource></div>;
}

function turns(rows: Row[]) {
  const groups: { key: string; title: string; rows: Row[] }[] = [];
  let turn: string | undefined;
  for (const item of rows) {
    const m = item.message;
    if (!groups.length || m.type === 'user-message' && !m.queued && !m.steeringId && (!m.turnId || m.turnId !== turn)) {
      turn = m.type === 'user-message' ? m.turnId : undefined;
      groups.push({ key: item.key, title: words(item.message).slice(0, 100) || 'Earlier turn', rows: [] });
    }
    groups.at(-1)!.rows.push(item);
  }
  return groups;
}
export const Lines = memo(function Lines({ diff }: { diff: string }) {
  const rows = useMemo(() => diff.split('\n'), [diff]);
  const [limit, set] = useState(500);
  const unified = /^@@/m.test(diff);
  return <><pre>{rows.slice(0, limit).map((line, n) => <div key={n}
    className={line.startsWith('+') ? 'addition' : line.startsWith('-') ? 'deletion' : ''}
    data-hunk={line.startsWith('@@') || n === 0 && !unified ? true : undefined}>{line || ' '}</div>)}</pre>
    {rows.length > limit && <button onClick={() => set(limit + 500)}>{t('More lines')} · {limit} of {rows.length} shown</button>}</>;
});
export function DiffReference({ body, client, target }: { body: DiffBodyRef; client: Client; target: Ref }) {
  const [opened, show] = useState(false);
  if (!opened) return <button onClick={() => show(true)}>{t('Load full tool diff')} · {Math.ceil(body.byteSize / 1024)} KiB</button>;
  return <Resource query={() => client.request('artifact', { ...target, url: body.fetchUrl })}>{bytes =>
    <>{body.truncated && <p>{t('Diff truncated')}</p>}<Lines diff={new TextDecoder().decode(bytes)}/></>}</Resource>;
}
export function changedFiles(rows: Row[]) {
  const files = new Map<string, { items: { key: string; diff?: string; ref?: DiffBodyRef; truncated?: boolean; binary?: boolean }[];
    additions?: number; deletions?: number }>();
  for (const { message: m, key } of rows) {
    if (m.type !== 'tool-result' && m.type !== 'fs-edit') continue;
    const result = m.type === 'tool-result' ? m : undefined;
    const changes: Omit<FileChange, 'operation'>[] = result?.fileChanges?.length ? result.fileChanges :
      m.type === 'fs-edit' || m.diff || result?.diffRef ?
        [{ path: m.path || t('Changes'), diff: m.diff, truncated: result?.truncated }] : [];
    for (const file of changes) {
      const group = files.get(file.path) ?? { items: [] };
      group.items.push({ key, diff: file.diff, ref: result?.diffRef, truncated: file.truncated, binary: file.binary });
      let { additions, deletions } = file;
      if (changes.length === 1) {
        additions ??= result?.additions;
        deletions ??= result?.deletions;
      }
      if (file.diff && !file.binary && !file.truncated && (additions == null || deletions == null)) {
        const patch = file.diff.slice(Math.max(0, file.diff.search(/^@@/m)));
        additions ??= patch.match(/^\+/gm)?.length;
        deletions ??= patch.match(/^-/gm)?.length;
      }
      if (additions != null) group.additions = (group.additions ?? 0) + additions;
      if (deletions != null) group.deletions = (group.deletions ?? 0) + deletions;
      files.set(file.path, group);
    }
  }
  return files;
}
export function ChangeCount({ additions, deletions }: { additions?: number; deletions?: number }) {
  return <span className="change-count">{!!additions && <span>+{additions}</span>}
    {!!deletions && <span className="deletions">−{deletions}</span>}</span>;
}
export function Changes({ rows, jump, client, target, initial }: {
  initial?: string; rows: Row[]; jump: (key: string) => void; client: Client; target: Ref;
}) {
  const groups = useMemo(() => [...turns(rows).reverse(), { key: 'all', title: t('All loaded turns'), rows }], [rows]);
  const [selection, select] = useState(initial === undefined ? '' : 'all');
  const index = Math.max(0, groups.findIndex(g => g.key === selection));
  const [hunk, go] = useState(-1);
  const panel = useRef<HTMLDivElement>(null);
  const files = useMemo(() => changedFiles(groups[index]!.rows), [groups, index]);
  const selected = useRef<HTMLElement>(null);
  useEffect(() => { selected.current?.scrollIntoView({ block: 'start' }); }, []);
  function step(by: number) {
    const hunks = panel.current!.querySelectorAll('[data-hunk]');
    if (!hunks.length) return;
    const i = (hunk < 0 && by < 0 ? hunks.length - 1 : (hunk + by + hunks.length) % hunks.length);
    go(i);
    hunks[i]?.scrollIntoView({ block: 'center' });
  }
  return <div className="changes" ref={panel}>
    <select aria-label={t('Conversation turn')} value={groups[index]?.key ?? ''} onChange={e => { select(e.target.value); go(-1); }}>
      {groups.map(group => <option key={group.key} value={group.key}>{group.title}</option>)}</select>
    <p>{t('Changes in loaded messages only')}</p>
    {!files.size ? <p>{t('No changes in this turn.')}</p> : <div className="bar"><button onClick={() => step(-1)}>{t('Previous hunk')}</button>
      <button onClick={() => step(1)}>{t('Next hunk')}</button></div>}
    {[...files].map(([path, { items, additions, deletions }]) =>
      <section key={path} ref={path === initial ? selected : undefined}>
      <h3>{path} <ChangeCount additions={additions} deletions={deletions}/></h3>
      {items.map(({ key, diff, ref, truncated, binary }, i) => <div key={key + i}><button onClick={() => jump(key)}><SquareArrowOutUpRight/>{t('Show in chat')}</button>
        {truncated && <p>{t('Partial diff')}</p>}
        {binary ? <p>{t('Binary change')}</p> : diff ? <Lines diff={diff}/> : ref ?
          <DiffReference key={ref.contentHash} body={ref} client={client} target={target}/> :
          <p>{t('Diff body unavailable in this window.')}</p>}</div>)}</section>)}
  </div>;
}
// One fixed-size buffer per window. Keep no input text, timestamps or session identifiers.
const inputFrames: number[] = [];
let inputIndex = 0;
export function measureInput(start: number) {
  if (document.hidden) return;
  requestAnimationFrame(() => {
    if (!document.hidden) inputFrames[inputIndex++ % 200] = Math.round(Math.max(0, performance.now() - start) * 10) / 10;
  });
}
export function Diagnostics({ state, latency }: { state: Snapshot; latency: number }) {
  const [frames, setFrames] = useState({ stalls: 0, longest: 0, count: 0, median: 0, p95: 0 });
  useEffect(() => {
    let previous = 0, raf = 0, stalls = 0, longest = 0, count = 0;
    const samples: number[] = [];
    const sample = (now: number) => {
      if (previous && !document.hidden) {
        const elapsed = Math.round((now - previous) * 10) / 10;
        if (elapsed > 50) stalls++;
        longest = Math.max(longest, elapsed);
        samples[count++ % 600] = elapsed;
      }
      previous = now;
      raf = requestAnimationFrame(sample);
    };
    const reset = () => { previous = 0; };
    document.addEventListener('visibilitychange', reset);
    const timer = setInterval(() => {
      if (!samples.length || document.hidden) return;
      const sorted = samples.slice().sort((a, b) => a - b);
      const quantile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
      setFrames({ count, stalls, longest, median: quantile(.5), p95: quantile(.95) });
    }, 1000);
    raf = requestAnimationFrame(sample);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reset);
    };
  }, []);
  const inputs = inputFrames.slice().sort((a, b) => a - b);
  const report = { 'Roster request (ms)': Math.round(latency), 'First history (ms)': state.historyMs ?? 0,
    'Input samples': inputs.length, 'Input to frame p50 (ms)': inputs[Math.ceil(inputs.length * .5) - 1] ?? 0,
    'Input to frame p95 (ms)': inputs[Math.ceil(inputs.length * .95) - 1] ?? 0, 'Retained messages': state.rows.length,
    'Retained bytes (estimate)': state.rows.reduce((sum, row) => sum + row.bytes, 0), 'Sampled frames': frames.count,
    'Frame interval p50 (ms)': frames.median, 'Frame interval p95 (ms)': frames.p95,
    Reconnects: state.reconnects, 'Frames over 50 ms': frames.stalls, 'Longest stall (ms)': frames.longest };
  return <section><p>{t('Frame timing covers up to 600 frames while this panel is open.')}{' '}
    {t('Input timing covers the last 200 edits in this window until the next animation frame.')}</p>
    <dl>{Object.entries(report).map(([label, value]) => <div className="bar" key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}</dl>
    <button onClick={() => { inputFrames.length = 0; inputIndex = 0; setFrames({ ...frames }); }}>{t('Reset input samples')}</button>
    <button onClick={() => download(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), 'performance.json')}>
      <Download/>{t('Export measurements')}</button></section>;
}
export function Panel({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  return <aside className="panel"><header><ChevronRight/><strong>{title}</strong><button aria-label={t('Close panel')} onClick={close}><X/></button></header>
    <div className="panel-content">{children}</div></aside>;
}
