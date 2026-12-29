import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { Position, ReaderFile, Sort } from './file-data';
import { formatMessage, t } from './i18n';
import { useRows } from './rows';
import { FindTools, indexAt } from './source';
import { bytes } from './storage';
import { cell, type Grid, type Order, type Results } from './csv';

export default function Table({ file, position, find }: { file: ReaderFile; position: Position; find: number }) {
  const saved = position.table ??= { top: 0, left: 0 };
  const { view, left, top, width, height } = useRows(saved.top, saved.left);
  const worker = useRef<Worker>(null);
  const [grid, setGrid] = useState<Grid>();
  const [order, setOrder] = useState<Order>();
  const [results, setResults] = useState<Results>();
  const [query, change] = useState('');
  const [hit, select] = useState(0);
  const [sort, arrange] = useState<Sort | undefined>(saved.sort);
  const [error, fail] = useState(false);
  useEffect(() => {
    const w = worker.current = new Worker('./table-worker.js', { type: 'module' });
    setOrder(undefined);
    fail(false);
    w.onerror = () => fail(true);
    w.onmessage = ({ data }: MessageEvent<Grid | Order | Results>) => {
      if ('rows' in data) setOrder(data);
      else if ('matches' in data) setResults(data);
      else setGrid(data);
    };
    w.postMessage({ text: file.data, tab: /\.tsv$/i.test(file.path), sort: saved.sort });
    return () => w.terminate();
  }, [file]);
  useEffect(() => { worker.current?.postMessage({ query }); }, [file, sort, query]);
  useLayoutEffect(() => {
    if (order) view.current!.scrollTo(saved.left, saved.top);
  }, [order]);
  const matches = results?.query === query ? results.matches : undefined;
  const count = (matches?.length ?? 0) / 2;
  const match = matches?.[2 * hit], column = matches?.[2 * hit + 1];
  // Room for the largest row number.
  const gutter = Math.max(60, 32 + String(order?.rows.length ?? 0).length * 9);
  const edges = useMemo(() => {
    const available = width - gutter;
    const total = grid?.widths.reduce((sum, w) => sum + w, 0) ?? 0;
    const offsets = [0];
    for (const w of grid?.widths ?? []) offsets.push(offsets.at(-1)! + Math.max(w, w * available / total));
    return offsets;
  }, [grid, width, gutter]);
  const columns = [];
  for (let j = Math.max(0, indexAt(edges, left) - 1); j < edges.length - 1 && edges[j]! < left + width + 120; j++) {
    columns.push({ j, style: { width: edges[j + 1]! - edges[j]!, marginLeft: columns.length ? 0 : edges[j]! } });
  }
  function go() {
    if (match === undefined || column === undefined || !order) return;
    const center = (edges[column]! + edges[column + 1]!) / 2;
    view.current!.scrollTo(Math.max(0, center - (width - gutter) / 2), order.tops[match]! - height / 2);
  }
  useLayoutEffect(go, [match, column, results]);
  const visible = [];
  if (grid && order) {
    const { rows, tops } = order;
    for (let i = indexAt(tops, top); i < rows.length && tops[i]! < top + height + 40; i++) {
      const row = rows[i]!;
      visible.push(<div key={row} role="row" style={{ top: tops[i], height: tops[i + 1]! - tops[i]! }}>
        <span role="rowheader" style={{ width: gutter }}>{row}</span>
        {columns.map(({ j, style }) => <span key={j} role="cell" className={grid.numeric[j] ? 'numeric' : ''}
          data-hit={i === match && j === column || undefined} style={style}>{cell(file.data, grid, row, j)}</span>)}
      </div>);
    }
  }
  return <>
    <FindTools find={find} query={query} change={q => { select(0); change(q); }} count={count} hit={hit}
      step={delta => count === 1 ? go() : select((hit + count + delta) % count)} focus={() => view.current?.focus()}>
      <span className="spacer table-facts">{order && <>
        <span>{formatMessage(order.rows.length === 1 ? '1 row' : '{count} rows', { count: order.rows.length.toLocaleString() })}</span>
        <span>{formatMessage(edges.length === 2 ? '1 column' : '{count} columns', { count: (edges.length - 1).toLocaleString() })}</span>
        <span>{bytes(file.size ?? file.data.length)}</span>
      </>}</span>
    </FindTools>
    {error && <p role="alert">{t('Cannot read this table.')}</p>}
    <div ref={view} className="data-grid" role="table" tabIndex={0} aria-label={file.path} onScroll={e => {
      if (!e.currentTarget.clientWidth) return;
      saved.top = e.currentTarget.scrollTop;
      saved.left = e.currentTarget.scrollLeft;
    }}>
      {grid && order && <div style={{ width: edges.at(-1)! + gutter }}>
        <div role="row">
          <span role="columnheader" style={{ width: gutter }}/>
          {columns.map(({ j, style }) => <span key={j} role="columnheader" style={style}
            aria-sort={sort?.column !== j ? 'none' : sort.descending ? 'descending' : 'ascending'}>
            <button aria-label={cell(file.data, grid, 0, j) || String(j + 1)} className={grid.numeric[j] ? 'numeric' : ''} onClick={() => {
              const next = { column: j, descending: sort?.column === j && !sort.descending };
              saved.top = 0;
              select(0);
              arrange(saved.sort = next);
              worker.current!.postMessage({ sort: next });
            }}>{cell(file.data, grid, 0, j)}{sort?.column === j && (sort.descending ? <ArrowDown/> : <ArrowUp/>)}</button>
          </span>)}
        </div>
        <div role="rowgroup" style={{ height: order.tops.at(-1) }}>{visible}</div>
      </div>}
    </div>
  </>;
}
