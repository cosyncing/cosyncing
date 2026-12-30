import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Quote, Search, WrapText, X } from 'lucide-react';
import { Code, languageOf, multiline } from './code';
import { t, tr } from './i18n';
import type { Position } from './file-data';
import type { FileLocation } from './files';

export function indexAt(starts: ArrayLike<number>, offset: number) {
  let lo = 0, hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Keep one offset per page of results even when every character matches.
function matches(text: string, query: string) {
  const pages: number[] = [];
  let count = 0;
  const source = query ? text.toLowerCase() : '';
  const needle = query.toLowerCase();
  if (needle) {
    for (let i = source.indexOf(needle); i >= 0; i = source.indexOf(needle, i + needle.length)) {
      if (count++ % 1024 === 0) pages.push(i);
    }
  }
  return { count, at(n: number) {
    if (n >= count) return -1;
    let i = pages[n >>> 10]!;
    for (let j = n % 1024; j; j--) i = source.indexOf(needle, i + needle.length);
    return i;
  } };
}

export function FindTools({ children, find, query, change, count, hit, step, focus }: {
  children: ReactNode; find: number; query: string; change(value: string): void;
  count: number; hit: number; step(delta: number): void; focus(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [search, show] = useState(!!find);
  useLayoutEffect(() => {
    if (find) { show(true); input.current?.select(); }
  }, [find]);
  function close() { show(false); change(''); focus(); }
  return <>
    <div className="source-tools">
      {children}
      <button title={t('Find in file')} onClick={() => { show(true); input.current?.select(); }}><Search/></button>
    </div>
    {search && <div className="source-tools search">
      <input autoFocus ref={input} aria-label={t('Find in file')} value={query} onChange={e => change(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') step(e.shiftKey ? -1 : 1);
          else if (e.key === 'Escape') close();
          else return;
          e.preventDefault();
        }}/>
      <small role="status">{count ? hit + 1 : 0}/{count}</small>
      <button title={t('Previous match')} disabled={!count} onClick={() => step(-1)}><ArrowUp/></button>
      <button title={t('Next match')} disabled={!count} onClick={() => step(1)}><ArrowDown/></button>
      <button title={t('Close')} onClick={close}><X/></button>
    </div>}
  </>;
}

const height = 21;
export function Source({ text, path, location, position, find, quote }: {
  text: string; path: string; location?: FileLocation; position: Position; find: number; quote(text: string): void;
}) {
  const view = useRef<HTMLPreElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const [wrap, toggle] = useState(!!position.wrap);
  const [dimensions, resize] = useState({ width: 0, height: 0, ch: 8 });
  const [offset, scroll] = useState({ top: position.top ?? 0, left: position.left ?? 0 });
  const [line, mark] = useState(location?.line);
  const [query, setQuery] = useState('');
  const [hit, select] = useState(0);
  const [selection, selected] = useState<{ label: string; text: string }>();
  const language = useMemo(() => languageOf(path, text), [path, text]);
  const context = useMemo(() => multiline(text, language), [text, language]);
  const { starts, longest } = useMemo(() => {
    const starts = [0];
    let longest = 0;
    for (let i = 0; i < text.length;) {
      const end = text.indexOf('\n', i);
      longest = Math.max(longest, (end < 0 ? text.length : end) - i);
      if (end < 0 || end + 1 === text.length) break;
      starts.push(i = end + 1);
    }
    return { starts, longest };
  }, [text]);
  const gutter = Math.ceil(String(starts.length).length * dimensions.ch) + 28;
  const cols = Math.max(12, Math.floor((dimensions.width - gutter - 12) / dimensions.ch));
  const width = wrap ? cols : Infinity;
  const rows = useMemo(() => {
    if (!wrap) return;
    const rows = [0];
    for (let i = 0; i < starts.length; i++) {
      const length = (starts[i + 1] ?? text.length + 1) - starts[i]! - 1;
      rows.push(rows[i]! + Math.max(1, Math.ceil(length / width)));
    }
    return rows;
  }, [width, starts, text]);
  const keep = useRef<number>(undefined);
  useLayoutEffect(() => {
    if (keep.current !== undefined) {
      view.current!.scrollTop = (rows?.[keep.current] ?? keep.current) * height;
      keep.current = undefined;
    }
  }, [rows]);
  const total = rows?.at(-1) ?? starts.length;
  const results = useMemo(() => matches(text, query), [text, query]);
  const match = results.at(hit);
  function go(n: number, column = 0) {
    const el = view.current!;
    const row = rows ? rows[n]! + Math.floor(column / cols) : n;
    el.scrollTop = row * height - (el.clientHeight - height) / 2;
    el.scrollLeft = wrap ? 0 : Math.max(0, column - cols / 2) * dimensions.ch;
    mark(n + 1);
  }
  useLayoutEffect(() => {
    const el = view.current!;
    const measure = () => {
      if (el.clientWidth) resize({ width: el.clientWidth, height: el.clientHeight, ch: ruler.current!.getBoundingClientRect().width / 10 });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!dimensions.width) return;
    const el = view.current!;
    el.scrollTop = position.top ?? 0;
    el.scrollLeft = position.left ?? 0;
    if (location?.line) go(Math.min(starts.length, location.line) - 1);
  }, [!!dimensions.width, location]);
  useLayoutEffect(() => {
    if (match >= 0) {
      const n = indexAt(starts, match);
      go(n, match - starts[n]!);
    }
  }, [match, query]);
  useLayoutEffect(() => {
    function read() {
      const range = window.getSelection();
      const row = (node: Node | null) => node?.parentElement?.closest<HTMLElement>('[data-line]');
      const first = range && row(range.anchorNode), last = range && row(range.focusNode);
      if (!range || range.isCollapsed || !first || !last || !view.current?.contains(first) || !view.current.contains(last)) {
        selected(undefined); return;
      }
      const a = Number(first.dataset.line), b = Number(last.dataset.line);
      const label = path + ':' + Math.min(a, b) + (a === b ? '' : '-' + Math.max(a, b));
      const span = range.getRangeAt(0);
      function offset(node: Node, end: number) {
        const line = row(node)!;
        const part = document.createRange();
        part.selectNodeContents(line.lastElementChild!);
        part.setEnd(node, end);
        return Number(line.dataset.offset) + part.toString().length;
      }
      selected({ label, text: text.slice(offset(span.startContainer, span.startOffset), offset(span.endContainer, span.endOffset)) });
    }
    document.addEventListener('selectionchange', read);
    return () => document.removeEventListener('selectionchange', read);
  }, [path, text]);
  function step(delta: number) {
    if (results.count === 1) {
      const n = indexAt(starts, match);
      go(n, match - starts[n]!);
    } else if (results.count) select((hit + delta + results.count) % results.count);
  }
  const first = Math.max(0, Math.floor(offset.top / height) - 4);
  const last = Math.min(total, first + Math.ceil(dimensions.height / height) + 10);
  const visible = [];
  for (let row = first; row < last; row++) {
    const n = rows ? indexAt(rows, row) : row;
    const start = starts[n]!;
    const end = starts[n + 1] === undefined ? text.length : starts[n + 1]! - 1;
    const long = end - start > 2048;
    const column = rows ? (row - rows[n]!) * cols : long ? Math.max(0, Math.floor(offset.left / dimensions.ch) - 64) : 0;
    const from = start + column;
    const value = text.slice(from, Math.min(end, from + (wrap ? cols : long ? cols + 128 : Infinity))).replace(/[\r\n]+$/, '');
    const at = match - from;
    visible.push(<div key={row} data-line={n + 1} data-offset={from} style={{ top: row * height, height }}>
      {line === n + 1 && <mark aria-hidden/>}
      <span className="lines" aria-hidden style={{ width: gutter }}>{!wrap || !column ? n + 1 : ''}</span>
      <span style={{ marginLeft: wrap ? 0 : column * dimensions.ch }}>{match >= 0 && at < value.length && at + query.length > 0 ?
        <>{value.slice(0, Math.max(0, at))}<strong>{value.slice(Math.max(0, at), at + query.length)}</strong>{value.slice(at + query.length)}</> :
        <Code text={value} language={language} prefix={context(from)}/>}</span>
    </div>);
  }
  return <>
    <FindTools find={find} query={query} change={value => { select(0); setQuery(value); }} count={results.count}
      hit={hit} step={step} focus={() => view.current?.focus()}>
      <form onSubmit={e => { e.preventDefault(); go(Number(new FormData(e.currentTarget).get('line')) - 1); view.current?.focus(); }}>
        <input type="number" required name="line" min={1} max={starts.length} aria-label={t('Go to line')} placeholder={t('Go to line')}/>
      </form>
      <button title={tr('fileViewerWrap')} aria-pressed={wrap} onClick={() => {
        const top = Math.floor(offset.top / height);
        keep.current = rows ? indexAt(rows, top) : top;
        toggle(position.wrap = !wrap);
      }}><WrapText/></button>
    </FindTools>
    {selection && <button className="quote-lines" onMouseDown={e => e.preventDefault()} onClick={() => {
      window.getSelection()?.removeAllRanges();
      quote(selection.label + '\n' + selection.text);
    }}>
      <Quote/>{t('Quote in message')}</button>}
    <pre className="source file-source" ref={view} tabIndex={0} onCopy={e => {
      if (selection) { e.clipboardData.setData('text/plain', selection.text); e.preventDefault(); }
    }} onScroll={e => {
      if (!e.currentTarget.clientWidth) return;
      const { scrollTop: top, scrollLeft: left } = e.currentTarget;
      position.top = top; position.left = left;
      scroll({ top, left });
    }}>
      <span ref={ruler} aria-hidden>0000000000</span>
      <div style={{ height: total * height, width: wrap ? '100%' : gutter + longest * dimensions.ch + 12 }}>{visible}</div>
    </pre>
  </>;
}
