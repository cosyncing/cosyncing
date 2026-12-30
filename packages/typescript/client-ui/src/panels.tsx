import { Code } from './code';
import { formatMessage, t, tr } from './i18n';
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { Copy, GitFork, Undo2, Redo2, ChevronRight, Download, X } from 'lucide-react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import { CodeName, FileName, linkedFile, WebLink } from './links';
import { useMarkdown } from './markdown';
import type { Client } from '@cosyncing/broker-client';
import type { AgentMessage, DiffBodyRef, FileChange, SessionInfo } from '@cosyncing/protocol';
import { type Conversation, type Row, type Snapshot, errorText } from '@cosyncing/client-core';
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
      <Resource name="agents" query={() => client.request('agents', null)}>{({ agents }) => {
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

type Rich = { source: string; typed?: boolean; pictures?: Record<string, string> };
export function RichText(props: Rich) {
  // Show the formula's source until its renderer has loaded.
  return <Suspense fallback={<Rendered {...props} plain/>}><Rendered {...props}/></Suspense>;
}
function Rendered({ source, typed, pictures, plain }: Rich & { plain?: boolean }) {
  return <Markdown {...useMarkdown(source, plain, typed)} urlTransform={(url, key) => key === 'href' || pictures ? url : defaultUrlTransform(url)} components={{
    code: ({ className, children }) => {
      const language = /language-(\S+)/.exec(className ?? '')?.[1];
      if (typeof children !== 'string') return <code>{children}</code>;
      // A block of code ends its last line. A code mark has none.
      return language ? <Code text={children} language={language}/> : children.includes('\n') ? <code>{children}</code> : <CodeName text={children}/>;
    },
    img: ({ src, alt }) => {
      if (!pictures || typeof src !== 'string') return <span>{alt}</span>;
      const url = /^data:image\/(?:png|gif|webp|jpeg|svg\+xml)[;,]/i.test(src) ? src : Object.hasOwn(pictures, src) && pictures[src];
      return url ? <img src={url} alt={alt}/> : <span>{alt}</span>;
    },
    a: ({ href, children, node }) => {
      const web = href && /^https?:\/\//i.test(href);
      const file = href && !web ? linkedFile(href) : undefined;
      return <span data-md={node?.properties['data-md']} data-link={href}>{web ? <WebLink href={href}>{children}</WebLink> :
        file ? <FileName file={file} label={children !== file.path}>{children}</FileName> : children}</span>;
    },
  }}/>;
}
export type Attachment = Extract<AgentMessage, { type: 'file-artifact' }>;
export function changedFiles(rows: Row[]) {
  const files = new Map<string, { items: { key: string; diff?: string; ref?: DiffBodyRef; truncated?: boolean; binary?: boolean }[];
    additions?: number; deletions?: number; added?: boolean }>();
  for (const { message: m, key } of rows) {
    if (m.type !== 'tool-result' && m.type !== 'fs-edit') continue;
    const result = m.type === 'tool-result' ? m : undefined;
    const changes: (Partial<FileChange> & { path: string })[] = result?.fileChanges?.length ? result.fileChanges :
      m.type === 'fs-edit' || m.diff || result?.diffRef ?
        [{ path: m.path || t('Changes'), diff: m.diff, truncated: result?.truncated }] : [];
    for (const file of changes) {
      const group = files.get(file.path) ?? { items: [], added: file.operation === 'create' || /^--- \/dev\/null$/m.test(file.diff ?? '') };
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
export function Panel({ title, children, dock, close }: { title: string; children: ReactNode; dock?: ReactNode; close: () => void }) {
  return <aside className="panel"><header><ChevronRight/><strong>{title}</strong>{dock}<button aria-label={t('Close panel')} onClick={close}><X/></button></header>
    <div className="panel-content">{children}</div></aside>;
}
