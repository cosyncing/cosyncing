import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Download, ExternalLink, FileArchive, List, Minus, Plus } from 'lucide-react';
import type { Client, Ref } from '@cosyncing/broker-client';
import { fileBlob, mediaType, type ReaderFile, type Position, type Transform } from './file-data';
import { Busy, localPath, Middle, outsideProject } from './common';
import { formatMessage, t, tr } from './i18n';
import { bytes } from './storage';
import { Document, type Heading } from './document';
import { Patch } from './diff';
import { Source } from './source';
import type { FileLocation } from './files';

const Table = lazy(() => import('./table'));
const Json = lazy(() => import('./json'));
const Notebook = lazy(() => import('./notebook'));
const Pdf = lazy(() => import('./pdf'));

export function HtmlPreview({ data, inert }: { data: string; inert?: boolean }) {
  const [visible, set] = useState(!document.hidden);
  const [height, resize] = useState<number>();
  const sent = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    if (sent.current) {
      sent.current.src = './preview.html';
      sent.current = null;
    }
  }, [data]);
  useEffect(() => {
    const onVisibility = () => set(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  useEffect(() => {
    if (!inert) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source === sent.current?.contentWindow && typeof e.data?.height === 'number') resize(Math.min(600, Math.max(24, e.data.height)));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [inert]);
  return visible ? <iframe style={{ height }} title={t('HTML preview')} sandbox="allow-scripts" src="./preview.html"
    referrerPolicy="no-referrer" onLoad={event => {
      if (sent.current !== event.currentTarget) {
        sent.current = event.currentTarget;
        event.currentTarget.contentWindow?.postMessage({ documentText: data, static: inert }, '*');
      }
    }}/> : null;
}

function ImageView({ url, name, size, position }: { url: string; name: string; size: number; position: Position }) {
  const area = useRef<HTMLDivElement>(null);
  const [natural, measure] = useState({ width: 0, height: 0 });
  const [fit, resize] = useState(1);
  const [manual, set] = useState(position.image);
  const { scale, x, y } = manual ?? { scale: fit, x: 0, y: 0 };
  function change(to?: Transform) { set(position.image = to); }
  function zoom(by: number, left = 0, top = 0) {
    const next = Math.max(Math.min(.05, fit), Math.min(32, scale * by));
    change({ scale: next, x: left + (x - left) * next / scale, y: top + (y - top) * next / scale });
  }
  useLayoutEffect(() => {
    if (!natural.width) return;
    const el = area.current!;
    const observer = new ResizeObserver(() => {
      resize(Math.max(.001, Math.min(1, (el.clientWidth - 32) / natural.width, (el.clientHeight - 32) / natural.height)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [natural]);
  useEffect(() => {
    const el = area.current!;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY / 500), e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2);
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });
  return <>
    <div className="image-tools">
      <small title={tr('bytesCount', { count: size })}>{natural.width} × {natural.height} · {bytes(size)}</small>
      <div className="segments scope">
        <button aria-pressed={!manual} onClick={() => change()}>{t('Fit')}</button>
        <button aria-pressed={!!manual && scale === 1} onClick={() => change({ scale: 1, x: 0, y: 0 })}>100%</button>
      </div>
      <button title={t('Zoom out')} onClick={() => zoom(.8)}><Minus/></button>
      <button title={t('Zoom in')} onClick={() => zoom(1.25)}><Plus/></button>
    </div>
    <div className="picture" ref={area} tabIndex={0} aria-label={name} onPointerDown={e => {
      const el = e.currentTarget;
      el.setPointerCapture(e.pointerId);
      el.onpointermove = move => change({ scale, x: x + move.clientX - e.clientX, y: y + move.clientY - e.clientY });
      el.onlostpointercapture = () => { el.onpointermove = null; };
    }} onKeyDown={e => {
      const dx = e.key === 'ArrowLeft' ? 40 : e.key === 'ArrowRight' ? -40 : 0;
      const dy = e.key === 'ArrowUp' ? 40 : e.key === 'ArrowDown' ? -40 : 0;
      if (dx || dy) { e.preventDefault(); change({ scale, x: x + dx, y: y + dy }); }
    }}>
      <img alt={name} src={url} draggable={false} onLoad={e => measure({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
        style={{ width: natural.width * scale, height: natural.height * scale, transform: 'translate(' + x + 'px,' + y + 'px)' }}/>
    </div>
  </>;
}
function Media({ file, position }: { file: ReaderFile; position: Position }) {
  const blob = useMemo(() => fileBlob(file), [file]);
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
  if (blob.type.startsWith('image/')) return <ImageView url={url} size={blob.size} position={position} name={file.path}/>;
  if (blob.type.startsWith('video/')) return <video aria-label={file.path} src={url} controls/>;
  return <audio aria-label={file.path} src={url} controls/>;
}

type ReaderProps = {
  file: ReaderFile; cwd?: string; position: Position; location?: FileLocation; find: number;
  client: Client; target: Ref; open(path: string, to?: FileLocation): void; quote(text: string): void;
  folder(path: string): void; save?: () => void; openHtml?: (text: string) => void;
};
type Viewer = { views: string[]; render(): ReactNode };
export function Reader({ file, cwd, position, location, find, client, target, open, quote, folder, save, openHtml }: ReaderProps) {
  const [headings, outline] = useState<Heading[]>([]);
  const [choice, choose] = useState(location?.line ? 'Source' : position.view);
  const change = (view: string) => choose(position.view = view);
  const { path, data, truncated, size } = file;
  const extension = /\.(\w{1,8})$/.exec(path)?.[1];
  const text = file.encoding === 'utf8';
  useLayoutEffect(() => {
    if (location?.line) change('Source');
    else if (location) change('Preview');
  }, [location]);
  function viewer(): Viewer {
    if (!truncated && !file.downloadOnly) {
      if (/\.pdf$/i.test(path)) return {
        views: ['Preview'], render: () => <Pdf file={file} position={position} find={find}/>,
      };
      if (text && /\.(csv|tsv)$/i.test(path)) return {
        views: ['Table', 'Source'], render: () => <Table file={file} position={position} find={find}/>,
      };
      if (text && /\.(jsonl?|ndjson)$/i.test(path)) return {
        views: ['Tree', 'Source'], render: () => <Json text={data} path={path} position={position} quote={quote} find={find}/>,
      };
      if (text && /\.ipynb$/i.test(path)) return {
        views: ['Preview', 'Source'], render: () => <Notebook text={data} position={position}/>,
      };
      if (mediaType(file)) return {
        views: ['Preview'], render: () => <Media file={file} position={position}/>,
      };
      if (text && /\.(md|markdown)$/i.test(path)) return {
        views: ['Preview', 'Source'], render: () => <Document text={data} path={localPath(file.originalPath ?? path, cwd)} position={position} headings={outline}
          client={client} target={target} open={open} hash={location?.hash}/>,
      };
      if (text && /\.(diff|patch)$/i.test(path)) return {
        views: ['Preview', 'Source'], render: () => <Patch text={data} cwd={cwd} position={position}/>,
      };
      if (text && /\.html?$/i.test(path)) return {
        views: ['Preview', 'Source'], render: () => <HtmlPreview data={data}/>,
      };
    }
    if (text && !file.downloadOnly && !mediaType(file) && !/\.pdf$/i.test(path)) return { views: ['Source'], render: () => null };
    return { views: [], render: () => <div className="unavailable">
      <FileArchive/><strong><Middle value={path.split('/').pop()!}/></strong>
      <small>{/\.zip$/i.test(path) ? t('ZIP archive') : extension ? formatMessage('{type} file', { type: extension.toUpperCase() }) : t('File')}{size != null && ' · ' + bytes(size)}</small>
      {file.summary && <small>{file.summary}</small>}
      <button className="outline" disabled={!save} onClick={save}><Download/>{t('Download')}</button>
    </div> };
  }
  const { views, render } = viewer();
  const view = choice && views.includes(choice) ? choice : views[0];
  useLayoutEffect(() => {
    if (find && view !== 'Table' && views.includes('Source')) change('Source');
  }, [find]);
  const parts = localPath(path, cwd).split('/');
  const name = parts.pop()!;
  const root = cwd?.split(/[\\/]/).filter(Boolean).pop() || t('Workspace');
  return <>
    <div className="crumb">
      <div>{outsideProject(path) ? <span><Middle value={path.slice(0, -name.length)}/></span> : [file.attachment ? t('Files from this session') : root, ...parts].map((part, i) =>
        <span key={i}><button aria-label={part} onClick={() => folder(parts.slice(0, i).join('/'))}><Middle value={part}/></button><ChevronRight/></span>)}
        <strong><Middle value={name}/></strong></div>
      {headings.length >= 3 && <label className="outline-list" title={t('Document outline')}><List/>
        <select aria-label={t('Document outline')} value="" onChange={e => headings[Number(e.target.value)]?.node.scrollIntoView({ block: 'start' })}>
          <option disabled hidden value="">{t('Document outline')}</option>
          {headings.map(({ title, level }, i) => <option key={i} value={i}>{'　'.repeat(level - 1)}{title}</option>)}
        </select></label>}
      {openHtml && !file.attachment && !truncated && text && /\.html?$/i.test(path) &&
        <button title={t('Open in browser')} onClick={() => openHtml(data)}><ExternalLink/></button>}
      {views.length > 1 && <div className="segments scope">{views.map(v =>
        <button key={v} aria-pressed={view === v} onClick={() => change(v)}>{v === 'Preview' ? tr('preview') : t(v)}</button>)}</div>}
    </div>
    {truncated && <small>{view === 'Source' ? formatMessage('Showing the first {size}.', { size: bytes(file.limit ?? new Blob([data]).size) }) :
      t('Preview shortened. Download the original for the full file.')}</small>}
    {view === 'Source' ? <Source text={data} path={path} location={location} find={find} position={position} quote={quote}/> :
      <Suspense fallback={<Busy shape="list"/>}>{render()}</Suspense>}
  </>;
}
