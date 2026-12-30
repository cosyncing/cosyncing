import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Link } from 'lucide-react';
import { readError, type Position } from './file-data';
import { formatMessage, t } from './i18n';
import { useRows } from './rows';
import { Source } from './source';

type Entry = { parent: number; depth: number; name: string; start: number; end: number; count: number; next: number };

// Keep the original ranges, including number spellings, for display and copy.
// A stack of parent indices also works with deeply nested files.
function parse(text: string, lines: boolean) {
  const entries: Entry[] = [];
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\[{}\]]/y;
  let parent = -1, at = 0, records = 0;
  function space() {
    const start = at;
    const whitespace = lines && parent >= 0 ? ' \t' : ' \t\r\n';
    while (at < text.length && whitespace.includes(text[at]!)) at++;
    return at - start;
  }
  function error() {
    const before = text.slice(0, at);
    return { line: before.split('\n').length, column: at - before.lastIndexOf('\n') };
  }
  function read() {
    token.lastIndex = at;
    return token.exec(text)?.[0];
  }
  while (true) {
    const gap = space();
    const group = entries[parent];
    const object = group && text[group.start] === '{';
    if (group) {
      if (text[at] === (object ? '}' : ']')) {
        group.end = ++at;
        group.next = entries.length;
        parent = group.parent;
        continue;
      }
      if (group.count) {
        if (text[at] !== ',') return error();
        at++;
        space();
      }
    } else if (at === text.length && (lines || records)) break;
    else if (records && (!lines || !text.slice(at - gap, at).includes('\n'))) return error();
    let name = String(group ? group.count++ : records++);
    if (object) {
      const key = read();
      if (!key?.startsWith('"')) return error();
      name = JSON.parse(key);
      at += key.length;
      space();
      if (text[at] !== ':') return error();
      at++;
      space();
    }
    const value = read();
    if (!value || value === '}' || value === ']') return error();
    const depth = group ? group.depth + 1 : lines ? 0 : -1;
    entries.push({ parent, depth, name, start: at, end: at + value.length, count: 0, next: entries.length + 1 });
    at += value.length;
    if (value === '{' || value === '[') parent = entries.length - 1;
  }
  return { entries, records };
}

function count(text: string, entry: Entry) {
  const n = entry.count;
  return formatMessage(text[entry.start] === '[' ? n === 1 ? '1 item' : '{count} items' :
    n === 1 ? '1 field' : '{count} fields', { count: n.toLocaleString() });
}

export default function Json({ text, path, position, quote, find }: {
  text: string; path: string; position: Position; quote(text: string): void; find: number;
}) {
  const lines = !/\.json$/i.test(path);
  const tree = useMemo(() => parse(text, lines), [text, lines]);
  if ('line' in tree) return <>
    <p role="alert">{formatMessage('Invalid JSON at line {line}, column {column}.', { line: tree.line, column: tree.column })}</p>
    <Source text={text} path={path} position={position} quote={quote} find={find} location={{ line: tree.line }}/>
  </>;
  return <Tree text={text} entries={tree.entries} records={lines ? tree.records : undefined} position={position}/>;
}

function Tree({ text, entries, records, position }: { text: string; entries: Entry[]; records?: number; position: Position }) {
  const saved = position.json ??= { top: 0, depth: records === undefined ? 1 : 0, toggled: new Set() };
  const [depth, expand] = useState(saved.depth);
  const [toggled, set] = useState(saved.toggled);
  function all(depth: number) {
    expand(saved.depth = depth);
    set(saved.toggled = new Set());
  }
  const [copied, mark] = useState('');
  const [error, fail] = useState('');
  const { view, top, height } = useRows(saved.top);
  const root = !records && entries[0]?.count ? entries[0] : undefined;
  const open = (i: number) => (entries[i]!.depth < depth) !== toggled.has(i);
  const rows = useMemo(() => {
    const result = [];
    for (let i = root ? 1 : 0; i < entries.length;) {
      result.push(i);
      i = open(i) ? i + 1 : entries[i]!.next;
    }
    return result;
  }, [entries, depth, toggled]);
  function path(i: number) {
    const parts = [];
    for (let n = entries[i]; n && (records || n.parent >= 0); n = entries[n.parent]) {
      parts.push(n.parent < 0 || text[entries[n.parent]!.start] === '[' ? '[' + n.name + ']' :
        /^[\w$]+$/.test(n.name) && !/^\d/.test(n.name) ? '.' + n.name : '[' + JSON.stringify(n.name) + ']');
    }
    return '$' + parts.reverse().join('');
  }
  function summary(i: number) {
    const parts = [];
    for (let j = i + 1; j < entries[i]!.next && parts.length < 6; j = entries[j]!.next) {
      const child = entries[j]!;
      parts.push((text[entries[i]!.start] === '{' ? child.name + ' ' : '') +
        (child.count ? count(text, child) : text.slice(child.start, Math.min(child.end, child.start + 48))));
    }
    return parts.join(', ') + (entries[i]!.count > 6 ? ', …' : '');
  }
  const visible = [];
  for (let row = Math.floor(top / 24); row < rows.length && row * 24 < top + height + 48; row++) {
    const i = rows[row]!, n = entries[i]!;
    const name = n.depth < 0 ? '$' : n.name;
    const kind = text[n.start] === '"' ? 'string' : /[-\d]/.test(text[n.start]!) ? 'number' : 'literal';
    const label = <span className="syntax-name">{name || '""'}</span>;
    visible.push(<div key={i} style={{ top: row * 24, paddingLeft: 12 + Math.max(0, n.depth) * 18 }}>
      {n.count ? <button aria-expanded={open(i)} onClick={() => {
        const next = new Set(toggled);
        if (!next.delete(i)) next.add(i);
        set(saved.toggled = next);
      }}>{open(i) ? <ChevronDown/> : <ChevronRight/>}{label} {count(text, n)}
        {!open(i) && <span className="truncate">{summary(i)}</span>}</button> :
        <span>{label} <span className={'syntax-' + kind}>{text.slice(n.start, n.end)}</span></span>}
      <span>{[t('Copy value'), t('Copy path')].map((title, j) =>
        <button key={title} title={title} onBlur={() => mark('')} onClick={() => {
          fail('');
          void navigator.clipboard.writeText(j ? path(i) : text.slice(n.start, n.end))
            .then(() => mark(title + i), e => fail(readError(e)));
        }}>{copied === title + i ? <Check/> : j ? <Link/> : <Copy/>}</button>)}</span>
    </div>);
  }
  return <>
    <div className="source-tools">
      <span className="spacer table-facts">{root ? count(text, root) : records !== undefined && formatMessage(records === 1 ? '1 item' : '{count} items', { count: records.toLocaleString() })}</span>
      <button onClick={() => all(Infinity)}>{t('Expand all')}</button>
      <button onClick={() => all(0)}>{t('Fold all')}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="json-tree" ref={view} tabIndex={0} onScroll={e => { if (e.currentTarget.clientWidth) saved.top = e.currentTarget.scrollTop; }}>
      <div style={{ height: rows.length * 24 }}>{visible}</div>
    </div>
  </>;
}
