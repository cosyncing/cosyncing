import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react';
import { AnnotationMode, AnnotationType, getDocument, PasswordException, PDFWorker, TextLayer,
  type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import { fileBlob, type Position, type ReaderFile } from './file-data';
import { t } from './i18n';
import { FindTools, indexAt } from './source';
import { useRows } from './rows';

class PdfData {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const asset = kind === 'cMapUrl' ? './cmaps.js' : './standard_fonts.js';
    const files = (await import(asset)).default;
    if (!Object.hasOwn(files, filename)) throw Error('Missing PDF resource');
    return Uint8Array.from(atob(files[filename]), c => c.charCodeAt(0));
  }
}

export default function Pdf({ file, position, find }: { file: ReaderFile; position: Position; find: number }) {
  const [pdf, show] = useState<PDFDocumentProxy>();
  const [error, fail] = useState('');
  useEffect(() => {
    let closed = false, port: Worker | undefined, worker: PDFWorker | undefined, task: PDFDocumentLoadingTask | undefined;
    show(undefined);
    fail('');
    void fileBlob(file).arrayBuffer().then(data => {
      if (closed) return;
      // Pass a local port directly. PDF.js otherwise wraps file URLs in a blob.
      port = new Worker('./pdf-worker.js', { type: 'module' });
      port.onerror = () => {
        port?.terminate();
        if (!closed) fail(t('Cannot load the PDF reader.'));
      };
      worker = PDFWorker.create({ port });
      task = getDocument({ data, worker, useWasm: false, wasmUrl: new URL('.', document.baseURI).href,
        disableWorkerRendering: true, useSystemFonts: false, useWorkerFetch: false, BinaryDataFactory: PdfData,
        enableXfa: false, stopAtErrors: true });
      return task.promise;
    }).then(doc => { if (!closed) show(doc); }).catch(reason => {
      if (!closed) fail(reason instanceof PasswordException ? t('This PDF needs a password.') : t('This PDF is damaged or incomplete.'));
    });
    return () => {
      closed = true;
      if (task) void task.destroy().catch(() => {}).finally(() => { worker?.destroy(); port?.terminate(); });
      else port?.terminate();
    };
  }, [file]);
  if (error) return <p role="alert">{error}</p>;
  return pdf ? <Pages pdf={pdf} position={position} find={find}/> : null;
}

type Hit = { page: number; offset: number; length: number };

function Pages({ pdf, position, find }: { pdf: PDFDocumentProxy; position: Position; find: number }) {
  const { view, top, width, height } = useRows(0);
  const [chosen, setZoom] = useState(position.zoom);
  // A page as wide as an expanded pane is too large to read.
  const zoom = chosen ?? Math.min(1, 880 / Math.max(1, width - 48));
  const [ratios, resize] = useState(new Map<number, number>());
  const [query, change] = useState('');
  const [searchFailed, warn] = useState(false);
  const [matches, found] = useState<Hit[]>([]);
  const [hit, select] = useState(0);
  const texts = useRef<string[]>([]);
  const size = Math.max(1, Math.floor((width - 48) * zoom));
  const measure = useCallback((i: number, ratio: number) => {
    resize(old => old.get(i) === ratio ? old : new Map(old).set(i, ratio));
  }, []);
  const tops = useMemo(() => {
    const heights = [0];
    for (let i = 0; i < pdf.numPages; i++) {
      heights.push(heights[i]! + Math.ceil(size * (ratios.get(i) ?? ratios.get(0) ?? 1.414)) + 16);
    }
    return heights;
  }, [size, ratios]);
  const pageAt = (y: number) => Math.min(pdf.numPages - 1, indexAt(tops, y + 8));
  const current = pageAt(top);
  function go(i: number) {
    const page = Math.max(0, Math.min(pdf.numPages - 1, i));
    view.current!.scrollTop = tops[page]!;
    position.page = page;
    position.pageOffset = 0;
  }
  const jump = useRef(go);
  jump.current = go;
  useLayoutEffect(() => {
    if (!width) return;
    const i = Math.min(position.page ?? 0, pdf.numPages - 1);
    view.current!.scrollTop = tops[i]! + (position.pageOffset ?? 0) * size;
  }, [tops]);
  useEffect(() => {
    let closed = false;
    warn(false);
    found([]);
    if (!query) return;
    const needle = query.toLowerCase();
    async function search() {
      const hits: Hit[] = [];
      for (let i = 0; i < pdf.numPages && !closed; i++) {
        if (texts.current[i] === undefined) {
          const page = await pdf.getPage(i + 1);
          const content = await page.getTextContent();
          texts.current[i] = content.items.map(item => 'str' in item ? item.str : '').join('').toLowerCase();
          page.cleanup();
        }
        const text = texts.current[i]!;
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
          hits.push({ page: i, offset: at, length: needle.length });
        }
      }
      if (!closed) found(hits);
    }
    void search().catch(() => { if (!closed) warn(true); });
    return () => { closed = true; };
  }, [query, pdf]);
  const match = matches[hit];
  useLayoutEffect(() => { if (match) go(match.page); }, [match]);
  const visible = [];
  for (let i = Math.max(0, current - 1); width && i < pdf.numPages && tops[i]! < top + height + 300; i++) {
    visible.push(<Page key={i + "-" + size} pdf={pdf} index={i} width={size} top={tops[i]! + 16} measure={measure} jump={jump}
      match={match?.page === i ? match : undefined}/>);
  }
  function scale(value: number) { setZoom(position.zoom = Math.min(5, Math.max(.25, value))); }
  return <>
    <FindTools find={find} query={query} change={value => { select(0); change(value); }} count={matches.length} hit={hit}
      step={delta => {
        if (match && matches.length === 1) go(match.page);
        else select((hit + delta + matches.length) % matches.length);
      }} focus={() => view.current?.focus()}>
      <button title={t('Previous page')} disabled={!current} onClick={() => go(current - 1)}><ChevronLeft/></button>
      <form className="page-number" onSubmit={e => {
        e.preventDefault();
        go(Number(new FormData(e.currentTarget).get('page')) - 1);
      }}>
        <input key={current} type="number" name="page" aria-label={t('Page')} min={1} max={pdf.numPages} required
          defaultValue={current + 1} style={{ width: String(pdf.numPages).length + 2 + 'ch' }}/> / {pdf.numPages}
      </form>
      <button title={t('Next page')} disabled={current + 1 >= pdf.numPages} onClick={() => go(current + 1)}><ChevronRight/></button>
      <span className="spacer"/>
      <button title={t('Zoom out')} disabled={zoom <= .25} onClick={() => scale(zoom / 1.25)}><Minus/></button>
      <button onClick={() => scale(1)}>{t('Fit width')}</button>
      <button title={t('Zoom in')} disabled={zoom >= 5} onClick={() => scale(zoom * 1.25)}><Plus/></button>
    </FindTools>
    {searchFailed && <p role="alert">{t('This PDF is damaged or incomplete.')}</p>}
    <div className="pdf" ref={view} tabIndex={0} onScroll={e => {
      if (!e.currentTarget.clientWidth) return;
      const y = e.currentTarget.scrollTop;
      position.page = pageAt(y);
      position.pageOffset = (y - tops[position.page]!) / size;
    }}>
      <div style={{ height: Math.max(tops.at(-1)! + 16, tops[pdf.numPages - 1]! + height), width: size + 32 }}>{visible}</div>
    </div>
  </>;
}

function Page({ pdf, index, width, top, measure, jump, match }: {
  pdf: PDFDocumentProxy; index: number; width: number; top: number; measure(i: number, ratio: number): void;
  jump: RefObject<(page: number) => void>; match?: Hit;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<TextLayer>();
  const [links, setLinks] = useState<React.ReactNode[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let closed = false, page: PDFPageProxy | undefined, render: RenderTask | undefined, content: TextLayer | undefined;
    const container = layer.current!, surface = canvas.current!;
    async function draw() {
      page = await pdf.getPage(index + 1);
      if (closed) return;
      const natural = page.getViewport({ scale: 1 });
      measure(index, natural.height / natural.width);
      const viewport = page.getViewport({ scale: width / natural.width });
      const ratio = Math.min(devicePixelRatio, Math.sqrt(16_000_000 / (width * viewport.height)));
      surface.width = Math.ceil(width * ratio);
      surface.height = Math.ceil(viewport.height * ratio);
      surface.style.height = viewport.height + 'px';
      render = page.render({ canvas: surface, viewport, transform: [ratio, 0, 0, ratio, 0, 0], annotationMode: AnnotationMode.DISABLE });
      container.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
      content = new TextLayer({ container, viewport, textContentSource: page.streamTextContent() });
      await Promise.all([render.promise, content.render()]);
      if (closed) return;
      setText(content);
      // Web links and links to a page. Ignore actions and forms.
      const annotations = await page.getAnnotations().catch(() => []);
      if (closed) return;
      setLinks(annotations.flatMap(({ annotationType, url, dest, rect, id }) => {
        if (annotationType !== AnnotationType.LINK || !rect || !dest && !/^https?:\/\//i.test(url)) return [];
        const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
        const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
        const style = { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
        return dest ? <a key={id} href="#" style={style} onClick={e => {
          e.preventDefault();
          void (async () => {
            const target = (typeof dest === 'string' ? await pdf.getDestination(dest) : dest)?.[0];
            if (target !== undefined) jump.current(typeof target === 'number' ? target : await pdf.getPageIndex(target));
          })().catch(() => {});
        }}/> : <a key={id} href={url} title={url} target="_blank" rel="noopener noreferrer" style={style}/>;
      }));
    }
    void draw().catch(() => { if (!closed) fail(true); });
    return () => {
      closed = true;
      render?.cancel();
      content?.cancel();
      container.replaceChildren();
      surface.width = surface.height = 0;
      page?.cleanup();
    };
  }, [pdf, index, width]);
  useLayoutEffect(() => {
    if (!text || !match) return;
    let offset = 0;
    const marks: HTMLElement[] = [];
    for (const [i, span] of text.textDivs.entries()) {
      const value = text.textContentItemsStr[i]!;
      const start = Math.max(0, match.offset - offset);
      const end = Math.min(value.length, match.offset + match.length - offset);
      offset += value.length;
      if (end <= start) continue;
      const mark = document.createElement('mark');
      mark.textContent = value.slice(start, end);
      span.replaceChildren(value.slice(0, start), mark, value.slice(end));
      marks.push(mark);
    }
    marks[0]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return () => { for (const mark of marks) mark.replaceWith(mark.textContent ?? ''); };
  }, [text, match]);
  return <div className="pdf-page" aria-busy={!text && !failed} style={{ top, width }}>
    {failed && <p role="alert">{t('This PDF is damaged or incomplete.')}</p>}
    <canvas ref={canvas}/><div ref={layer} className="pdf-text"/>{links}
  </div>;
}
