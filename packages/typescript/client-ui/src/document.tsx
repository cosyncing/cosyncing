import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, Link } from 'lucide-react';
import type { Client, Ref } from '@cosyncing/broker-client';
import Markdown, { type ExtraProps } from 'react-markdown';
import { copyMarkdown, markdownSource } from './copy-markdown';
import { useMarkdown } from './markdown';
import { Code } from './code';
import { t } from './i18n';
import type { FileLocation } from './files';
import { fileBlob, mediaType, readError, readFile, type Position } from './file-data';

export type Heading = { title: string; level: number; slug: string; node: HTMLElement };
function relative(path: string, href: string) {
  let part: string;
  try { part = decodeURIComponent(href.split(/[?#]/)[0]!); } catch { return; }
  if (!part || /^(?:[\\/]|[a-z][\w+.-]*:)|[\0\r\n]/i.test(part.trim())) return;
  const parts = path.split('/').slice(0, -1);
  for (const segment of part.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function pictures(client: Client, target: Ref) {
  const queue: (() => void)[] = [];
  let running = 0;
  function next() {
    while (running < 3 && queue.length) queue.shift()!();
  }
  return function read(path: string, done: (url: string, error?: string) => void) {
    let closed = false, url = '';
    queue.push(() => {
      if (closed) return;
      running++;
      void readFile(client, target, path).then(file => {
        if (closed) return;
        if (file.truncated || !mediaType(file)?.startsWith('image/')) throw Error(t('Picture unavailable.'));
        url = URL.createObjectURL(fileBlob(file));
        done(url);
      }).catch(e => { if (!closed) done('', readError(e)); }).finally(() => { running--; next(); });
    });
    next();
    return () => { closed = true; if (url) URL.revokeObjectURL(url); };
  };
}
function Picture({ path, alt, read }: { path: string; alt: string; read: ReturnType<typeof pictures> }) {
  const [url, set] = useState('');
  const [error, fail] = useState('');
  useEffect(() => read(path, (value, error) => { set(value); fail(error ?? ''); }), [read, path]);
  return url && !error ? <img src={url} alt={alt} onError={() => fail(t('Picture unavailable.'))}/> :
    <span>{alt}{error && <small> · {error}</small>}</span>;
}
function Block({ children, node }: { children?: ReactNode } & ExtraProps) {
  const pre = useRef<HTMLPreElement>(null);
  const [copied, set] = useState(false);
  const [error, fail] = useState('');
  return <div className="doc-code"><pre ref={pre} data-md={node?.properties['data-md']}>{children}</pre>
    {error && <small role="alert">{error}</small>}
    <button aria-label={t('Copy')} onBlur={() => { set(false); fail(''); }} onClick={() =>
      navigator.clipboard.writeText(pre.current!.textContent).then(() => set(true), e => fail(readError(e)))}>
      {copied ? <Check/> : <Copy/>}{t('Copy')}</button></div>;
}
export const Document = memo(function Document({ path, text, client, target, open, headings, position, hash }: {
  path: string; text: string; client: Client; target: Ref; open(path: string, to?: FileLocation): void;
  headings(items: Heading[]): void; position: Position; hash?: string;
}) {
  const root = useRef<HTMLElement>(null);
  const id = useId();
  const links = useRef<Heading[]>([]);
  const opener = useRef(open);
  opener.current = open;
  const read = useMemo(() => pictures(client, target), [client, target.tool, target.id]);
  function follow(hash: string) {
    let slug = hash;
    try { slug = decodeURIComponent(hash); } catch { return; }
    links.current.find(item => item.slug === slug)?.node.scrollIntoView({ block: 'start' });
  }
  useLayoutEffect(() => {
    const el = root.current!;
    const used = new Set<string>();
    links.current = [...el.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')].map(node => {
      const title = node.textContent ?? '';
      const base = title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-') || 'section';
      let slug = base, n = 0;
      while (used.has(slug)) slug = base + '-' + ++n;
      used.add(slug);
      node.id = id + '-' + slug;
      node.querySelector('a.heading-link')?.setAttribute('href', '#' + node.id);
      return { title, slug, level: Number(node.tagName[1]), node };
    });
    headings(links.current);
    el.scrollTop = position.document ?? 0;
    return () => headings([]);
  }, [text]);
  useLayoutEffect(() => { if (hash) follow(hash); }, [hash]);
  const frontMatter = useMemo(() => {
    const front = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
    const lines = front?.[1]?.split(/\r?\n/);
    const fields = lines?.map(row => /^([^:#\s][^:]*):\s*(.*)$/.exec(row));
    const table = front && fields?.some(Boolean);
    return { lines, fields, table, body: table ? text.slice(front[0].length) : text };
  }, [text]);
  const markdown = useMarkdown(frontMatter.body);
  const content = useMemo(() => {
    const { lines, fields, table } = frontMatter;
    const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => ({ children, node }: { children?: ReactNode } & ExtraProps) =>
      <Tag data-md={node?.properties['data-md']}>{children}<a className="heading-link" aria-label={t('Heading link')} href="#" onClick={e => {
        e.preventDefault();
        e.currentTarget.parentElement?.scrollIntoView({ block: 'start' });
      }}><Link/></a></Tag>;
    return <>
      {table && <div className="doc-table"><table className="front"><tbody>{fields!.map((field, i) =>
        <tr key={i}><th>{field?.[1]}</th><td>{field?.[2] ?? lines![i]}</td></tr>)}</tbody></table></div>}
      <Markdown {...markdown} skipHtml urlTransform={url => url} components={{
        h1: heading('h1'), h2: heading('h2'), h3: heading('h3'), h4: heading('h4'), h5: heading('h5'), h6: heading('h6'),
        table: ({ children, node }) => <div className="doc-table"><table data-md={node?.properties['data-md']}>{children}</table></div>,
        pre: Block,
        code: ({ className, children }) => typeof children === 'string' ?
          <Code text={children} language={/language-(\S+)/.exec(className ?? '')?.[1]}/> : <code>{children}</code>,
        img: ({ src, alt }) => {
          const address = typeof src === 'string' ? src : '';
          if (/^data:image\//i.test(address)) return <img src={address} alt={alt}/>;
          const file = relative(path, address);
          return file ? <Picture path={file} alt={alt || file} read={read}/> :
            <span className="blocked">{alt} · {address}</span>;
        },
        a: ({ href, children, node }) => {
          const link = { 'data-md': node?.properties['data-md'], 'data-link': href };
          if (!href) return <span {...link}>{children}</span>;
          if (/^https?:\/\//i.test(href)) return <a {...link} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
          const hash = href.split('#')[1];
          const file = relative(path, href.replace(/:\d+(?::\d+)?$/, ''));
          if (!file && !href.startsWith('#')) return <span {...link}>{children}</span>;
          const line = /(?:#L|:)(\d+)(?:[-:].*)?$/i.exec(href)?.[1];
          return <a {...link} href={href.startsWith('#') ? href : '#'} onClick={e => {
            e.preventDefault();
            if (!file && !line) follow(hash ?? '');
            else opener.current(file ?? path, line ? { line: Number(line) } : { hash });
          }}>{children}</a>;
        },
      }}/>
    </>;
  }, [text, path, read]);
  return <article ref={root} className="document" onCopy={copyMarkdown} onScroll={e => { position.document = e.currentTarget.scrollTop; }}>
    <div ref={markdownSource(frontMatter.body)}>{content}</div></article>;
});
