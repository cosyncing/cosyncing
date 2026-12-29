import { useLayoutEffect, useMemo, useRef } from 'react';
import { Code } from './code';
import type { Position } from './file-data';
import { t } from './i18n';
import { RichText } from './panels';
import { HtmlPreview } from './viewers';

type Data = Record<string, unknown>;
type Output = { text?: unknown; traceback?: unknown; ename?: unknown; evalue?: unknown; data?: Data; name?: string };
type Cell = { source?: unknown; cell_type?: string; execution_count?: number; outputs?: Output[]; attachments?: Record<string, Data> };

function lines(value: unknown, separator = '') {
  return typeof value === 'string' ? value : Array.isArray(value) ? value.filter(line => typeof line === 'string').join(separator) : '';
}
function picture(data?: Data) {
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']) {
    const value = lines(data?.[type]);
    if (value) return type === 'image/svg+xml' ? 'data:image/svg+xml,' + encodeURIComponent(value) :
      'data:' + type + ';base64,' + value.replace(/\s/g, '');
  }
}

function Result({ output }: { output: Output }) {
  const { data, text, traceback, ename, evalue } = output;
  const image = picture(data);
  if (image) return <img loading="lazy" src={image} alt={lines(data?.['text/plain']) || t('Output')}/>;
  const html = lines(data?.['text/html']);
  if (html) return <HtmlPreview inert data={html}/>;
  const rich = lines(data?.['text/markdown']) || lines(data?.['text/latex']);
  if (rich) return <div><RichText source={rich}/></div>;
  const error = lines(traceback, '\n') || [lines(ename), lines(evalue)].filter(Boolean).join(': ');
  const content = error || lines(text) || lines(data?.['text/plain']);
  return content ? <pre className={error || output.name === 'stderr' ? 'failed' : undefined}>
    {content.replace(/\x1b\[[0-9;]*m/g, '')}</pre> : null;
}

export default function Notebook({ text, position }: { text: string; position: Position }) {
  const root = useRef<HTMLElement>(null);
  const notebook = useMemo(() => {
    try {
      const book = JSON.parse(text);
      if (Array.isArray(book?.cells) && book.cells.every((cell: unknown) => cell && typeof cell === 'object')) {
        const language = book.metadata?.language_info?.name ?? book.metadata?.kernelspec?.language;
        return { cells: book.cells as Cell[], language: typeof language === 'string' ? language : 'python' };
      }
    } catch { return; }
  }, [text]);
  useLayoutEffect(() => {
    if (root.current) root.current.scrollTop = position.notebook ?? 0;
  }, [text]);
  if (!notebook) return <p role="alert">{t('Cannot read this notebook.')}</p>;
  return <article className="notebook" ref={root} onScroll={e => { position.notebook = e.currentTarget.scrollTop; }}>
    <div>{notebook.cells.map((cell, i) => {
      const source = lines(cell.source);
      if (cell.cell_type === 'markdown') {
        const pictures: Record<string, string> = {};
        for (const [name, data] of Object.entries(cell.attachments ?? {})) {
          const url = picture(data);
          if (url) pictures['attachment:' + name] = url;
        }
        return <section key={i}><RichText source={source} pictures={pictures}/></section>;
      }
      if (cell.cell_type !== 'code') return <pre key={i}>{source}</pre>;
      return <section key={i} className="notebook-code">
        <small>[{typeof cell.execution_count === 'number' ? cell.execution_count : ' '}]</small>
        <pre><Code text={source} language={notebook.language}/></pre>
        {Array.isArray(cell.outputs) && cell.outputs.map((output, j) => output && <Result key={j} output={output}/>)}
      </section>;
    })}</div>
  </article>;
}
