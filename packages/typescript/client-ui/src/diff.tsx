import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, SquareArrowOutUpRight, WrapText } from 'lucide-react';
import type { Client, Ref } from '@cosyncing/broker-client';
import type { DiffBodyRef } from '@cosyncing/protocol';
import { type Row, words } from '@cosyncing/client-core';
import { Middle, Resource, localPath, useSaved } from './common';
import { Code, languageOf } from './code';
import { changedFiles, ChangeCount } from './panels';
import { formatMessage, t } from './i18n';
import type { Position } from './file-data';
import { Chosen } from './fields';

function turns(rows: Row[]) {
  const groups: { key: string; title: string; rows: Row[] }[] = [];
  let turn: string | undefined;
  for (const item of rows) {
    const m = item.message;
    if (!groups.length || m.type === 'user-message' && !m.queued && !m.steeringId && (!m.turnId || m.turnId !== turn)) {
      turn = m.type === 'user-message' ? m.turnId : undefined;
      groups.push({ key: item.key, title: words(item.message).slice(0, 100) || t('Earlier turn'), rows: [] });
    }
    groups.at(-1)!.rows.push(item);
  }
  return groups;
}

type Line = { old?: number; current?: number; text: string };
type Hunk = { label: string; lines: Line[] };
type FileDiff = { path: string; hunks: Hunk[]; additions: number; deletions: number; binary?: boolean };
function parse(diff: string, fallback: string, cwd?: string) {
  const files: FileDiff[] = [];
  const rows = diff.split(/\r?\n/);
  let file: FileDiff | undefined, hunk: Hunk | undefined;
  // Lines the hunk still owes. Its text may look like a file header.
  let left = 0;
  let old = 1, current = 1;
  // A header for a file outside a repository loses its first slash.
  const local = (path: string) => localPath(cwd?.startsWith('/') && ('/' + path).startsWith(cwd + '/') ? '/' + path : path, cwd);
  function start(path: string): FileDiff {
    const next = { path: local(path), hunks: [], additions: 0, deletions: 0 };
    files.push(next);
    hunk = undefined;
    old = current = 1;
    left = 0;
    return next;
  }
  function add(row: string) {
    const plus = row[0] === '+', minus = row[0] === '-';
    if (plus) file!.additions++;
    if (minus) file!.deletions++;
    left -= plus || minus ? 1 : 2;
    hunk!.lines.push({ old: plus ? undefined : old++, current: minus ? undefined : current++, text: row.replace(/^[-+ ]/, '') });
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (hunk && left > 0 && /^(?:[-+ ]|$)/.test(row)) { add(row); continue; }
    if (row.startsWith('diff --git ')) {
      const target = row.lastIndexOf(' b/');
      file = start(target < 0 ? fallback : row.slice(target + 3));
      continue;
    }
    if (row.startsWith('--- ') && rows[i + 1]?.startsWith('+++ ')) {
      const to = rows[++i]!.slice(4).split('\t')[0]!;
      const path = (to === '/dev/null' ? row.slice(4).split('\t')[0]! : to).replace(/^[ab]\//, '');
      if (file && !file.hunks.length) file.path = local(path);
      else file = start(path);
      continue;
    }
    if (/^(?:index |new file |deleted file |old mode |new mode |similarity |rename |\\ No newline)/.test(row)) continue;
    if (!row && !hunk) continue;
    file ??= start(fallback);
    if (/^(?:Binary files |GIT binary patch)/.test(row)) { file.binary = true; continue; }
    if (file.binary) continue;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s*(.*)$/.exec(row);
    if (header) {
      old = Number(header[1]); current = Number(header[3]);
      left = Number(header[2] ?? 1) + Number(header[4] ?? 1);
      const first = header[4] === '0' ? old : current;
      const count = Number((header[4] === '0' ? header[2] : header[4]) ?? 1);
      hunk = { label: formatMessage('Lines {start}–{end}', { start: first, end: first + Math.max(0, count - 1) }) +
        (header[5] ? ' · ' + header[5] : ''), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (row.startsWith('@@') || !row && i === rows.length - 1) continue;
    if (!hunk) { hunk = { label: '', lines: [] }; file.hunks.push(hunk); }
    add(row);
  }
  return files;
}

function HunkRows({ hunk, language, split }: { hunk: Hunk; language: string; split: boolean }) {
  const [limit, set] = useState(500);
  function cell(line: Line | undefined, right = false) {
    if (!line) return <div/>;
    const { old, current, text } = line;
    return <div className={'patch-line' + (!old ? ' plus' : !current ? ' minus' : '')}>
      {(!split || !right) && <i data-number={old} aria-hidden/>}
      {(!split || right) && <i data-number={current} aria-hidden/>}
      <i aria-hidden data-sign={!old ? '+' : !current ? '−' : ''}/><Code text={text} language={language}/>
    </div>;
  }
  const rows: ReactNode[] = [];
  const lines = hunk.lines.slice(0, limit);
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (split && (!line.old || !line.current)) {
      let left = i;
      while (lines[i] && !lines[i]!.current) i++;
      const middle = i;
      let right = i;
      while (lines[i] && !lines[i]!.old) i++;
      while (left < middle || right < i) rows.push(<div key={left + ':' + right}>
        {cell(left < middle ? lines[left++] : undefined)}{cell(right < i ? lines[right++] : undefined, true)}</div>);
    } else rows.push(<div key={i++}>{cell(line)}{split && cell(line, true)}</div>);
  }
  return <div data-hunk="true">
    {hunk.label && <div className="patch-range">{hunk.label}</div>}
    <div className={split ? 'side-by-side' : undefined}>{rows}</div>
    {limit < hunk.lines.length && <button onClick={() => set(limit + 500)}>{t('More lines')}</button>}
  </div>;
}

export const Lines = memo(function Lines({ diff }: { diff: string }) {
  const [limit, set] = useState(500);
  const rows = useMemo(() => diff.split('\n'), [diff]);
  return <><pre>{rows.slice(0, limit).map((line, n) => <div key={n}
    className={line.startsWith('+') ? 'addition' : line.startsWith('-') ? 'deletion' : ''}>{line || ' '}</div>)}</pre>
    {rows.length > limit && <button onClick={() => set(limit + 500)}>{t('More lines')}</button>}</>;
});
export function DiffReference({ body, client, target, render }: {
  body: DiffBodyRef; client: Client; target: Ref; render?: (text: string) => ReactNode;
}) {
  const [opened, show] = useState(false);
  if (!opened) return <button onClick={() => show(true)}>{t('Load full tool diff')} · {Math.ceil(body.byteSize / 1024)} KiB</button>;
  return <Resource name={JSON.stringify([target.tool, target.id, body.fetchUrl])} query={() => client.request('artifact', { ...target, url: body.fetchUrl })}>{bytes => {
    const diff = new TextDecoder().decode(bytes);
    return <>{body.truncated && <p>{t('Diff truncated')}</p>}{render ? render(diff) : <Lines diff={diff}/>}</>;
  }}</Resource>;
}

const Hunks = memo(function Hunks({ file, split }: { file: FileDiff; split: boolean }) {
  const first = file.hunks[0]?.lines[0];
  const language = languageOf(file.path, first?.current === 1 || first?.old === 1 ? first.text : '');
  return file.binary ? <p>{t('Binary change')}</p> :
    file.hunks.map((hunk, i) => <HunkRows key={i} hunk={hunk} split={split} language={language}/>);
});

function DiffView({ children, initial, position, chooser }: {
  children(split: boolean): ReactNode; initial?: string; position?: Position; chooser?: ReactNode;
}) {
  const view = useRef<HTMLDivElement>(null);
  const [wide, set] = useState(false);
  const [wrap, fold] = useSaved('wrap-changes', true);
  // Two columns have no room for lines at full length.
  const split = wide && wrap;
  const current = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = view.current!;
    const observer = new ResizeObserver(() => set(el.offsetWidth >= 900));
    observer.observe(el);
    el.scrollTop = position?.patch ?? 0;
    const selected = [...el.querySelectorAll('details')].find(node => node.dataset.path === initial);
    selected?.scrollIntoView({ block: 'start' });
    return () => observer.disconnect();
  }, []);
  function step(by: number) {
    const hunks = [...view.current!.querySelectorAll<HTMLElement>('[data-hunk]')];
    const index = current.current && hunks.indexOf(current.current);
    const next = index == null || index < 0 ? by > 0 ? 0 : hunks.length - 1 : (index + by + hunks.length) % hunks.length;
    const node = hunks[next];
    if (!node) return;
    current.current?.removeAttribute('aria-current');
    current.current = node;
    node.setAttribute('aria-current', 'true');
    node.closest('details')!.open = true;
    node.scrollIntoView({ block: 'start' });
  }
  return <div className="changes">
    <div className="patch-tools">{chooser}
      <button title={t('Wrap lines')} aria-pressed={wrap} onClick={() => fold(!wrap)}><WrapText/></button>
      <button title={t('Previous change')} onClick={() => step(-1)}><ArrowUp/></button>
      <button title={t('Next change')} onClick={() => step(1)}><ArrowDown/></button>
    </div>
    <div className={wrap ? 'patch wrap' : 'patch'} ref={view} onScroll={e => { if (position) position.patch = e.currentTarget.scrollTop; }}>
      {children(split)}
    </div>
  </div>;
}

function FileSummary({ path, additions, deletions }: { path: string; additions?: number; deletions?: number }) {
  return <summary><ChevronDown/><Middle value={path}/><ChangeCount additions={additions} deletions={deletions}/></summary>;
}
export function Patch({ text, cwd, position }: { text: string; cwd?: string; position: Position }) {
  const files = useMemo(() => parse(text, t('Changes'), cwd), [text, cwd]);
  const total = (key: 'additions' | 'deletions') => files.reduce((n, file) => n + file[key], 0);
  return <DiffView position={position} chooser={<small>{t('Files changed')} {files.length} {' '}
    <ChangeCount additions={total('additions')} deletions={total('deletions')}/></small>}>{split => files.map((file, i) =>
    <details open key={i}><FileSummary {...file}/><Hunks file={file} split={split}/></details>)}</DiffView>;
}

const Body = memo(function Body({ path, diff, split, cwd }: { path: string; diff: string; split: boolean; cwd?: string }) {
  const files = useMemo(() => parse(diff, path, cwd), [path, diff, cwd]);
  const match = files.find(file => file.path === path);
  return (match ? [match] : files).map((file, i) => <div key={i}>
    {!match && files.length > 1 && <Middle value={file.path}/>}<Hunks file={file} split={split}/></div>);
});

export function Changes({ rows, jump, client, target, initial, cwd }: {
  initial?: string; cwd?: string; rows: Row[]; jump: (key: string) => void; client: Client; target: Ref;
}) {
  const groups = useMemo(() => [...turns(rows).reverse(), { key: 'all', title: t('All loaded turns'), rows }], [rows]);
  const [selection, select] = useState(initial === undefined ? '' : 'all');
  const group = groups.find(g => g.key === selection) ?? groups[0]!;
  const files = useMemo(() => changedFiles(group.rows), [group]);
  return <DiffView key={group.key} initial={initial} chooser={
    <select aria-label={t('Conversation turn')} value={group.key} title={t('Changes in loaded messages only')} onChange={e => select(e.target.value)}>
      <Chosen text={group.title}/>{groups.map(group => <option key={group.key} value={group.key}>{group.title}</option>)}</select>}>
    {split => !files.size ? <p>{t('No changes in this turn.')}</p> : [...files].map(([path, file]) => {
      const local = localPath(path, cwd);
      return <details open key={path} data-path={path}><FileSummary path={local} {...file}/>
        {file.items.map(({ key, diff, ref, truncated, binary }, i) => {
          const render = (text: string) => <Body diff={text} path={local} split={split} cwd={cwd}/>;
          return <div key={key + i}>
            {truncated && <p>{t('Partial diff')}</p>}
            {binary ? <p>{t('Binary change')}</p> : diff ? render(diff) : ref ?
              <DiffReference key={ref.contentHash} body={ref} client={client} target={target} render={render}/> :
              <p>{t('Diff body unavailable in this window.')}</p>}
            <button className="show-chat" onClick={() => jump(key)}><SquareArrowOutUpRight/>{t('Show in chat')}</button>
          </div>;
        })}
      </details>;
    })}
  </DiffView>;
}
