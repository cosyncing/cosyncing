import { t } from './i18n';
import { useState, useEffect, useRef, type ReactNode, type CSSProperties, type PointerEvent } from 'react';
import { X, LoaderCircle } from 'lucide-react';
import { errorText } from '@cosyncing/client-core';

export function localPath(path: string, cwd = '') {
  if (/^[A-Za-z]:/.test(cwd)) {
    path = path.replaceAll('\\', '/');
    cwd = cwd.replaceAll('\\', '/');
  }
  const root = cwd.replace(/\/$/, '') + '/';
  return cwd && path.startsWith(root) ? path.slice(root.length) : path.replace(/^\.\//, '');
}

export function Middle({ value }: { value: string }) {
  if (value.length <= 5) return <span title={value} className="truncate">{value}</span>;
  const chars = Array.from(value);
  const name = /[\\/][^\\/]{1,24}$/.exec(value)?.[0];
  const tail = Math.min(Math.ceil(chars.length / 2), name ? Array.from(name).length : 14);
  return <span className="middle" title={value}><span className="truncate">{chars.slice(0, -tail).join('')}</span>
    <span>{chars.slice(-tail).join('')}</span></span>;
}

const temporary = new Map<string, unknown>();
export function forgetSettings(id: string) {
  for (const key of temporary.keys()) if (key.startsWith(id + ':')) temporary.delete(key);
  for (const key of Object.keys(localStorage)) if (key.startsWith('cosy:' + id + ':')) localStorage.removeItem(key);
  if (load('active', '') === id) localStorage.removeItem('cosy:active');
}
export function load<T>(key: string, initial: T): T {
  if (key.startsWith('memory-')) return (temporary.get(key) as T | undefined) ?? initial;
  try { return JSON.parse(localStorage.getItem('cosy:' + key) ?? 'null') ?? initial; }
  catch { return initial; }
}
export function save(key: string, value: unknown) {
  if (key.startsWith('memory-')) { temporary.set(key, value); return; }
  if (value === undefined) { localStorage.removeItem('cosy:' + key); return; }
  localStorage.setItem('cosy:' + key, JSON.stringify(value));
}
export function useSaved<T>(key: string, initial: T) {
  const [value, set] = useState<T>(() => load(key, initial));
  useEffect(() => { save(key, value); }, [key, value]);
  return [value, set] as const;
}
export function download(data: Blob, name: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(data);
  link.download = name.split(/[\\/]/).pop() || 'download';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} aria-label={title} onCancel={close} onClick={e => {
    if (e.target === e.currentTarget) close();
  }}><section><header><h2>{title}</h2><button aria-label={t('Close dialog')} onClick={close}><X /></button></header>{children}</section></dialog>;
}
export function Busy() { return <div className="empty" role="status"><LoaderCircle className="spin"/>{t('Loading…')}</div>; }
export function Resource<T>({ query, children }: { query: () => Promise<T>; children: (value: T, reload: () => void) => ReactNode }) {
  const [result, set] = useState<{ value: T } | { error: string }>();
  const [epoch, setEpoch] = useState(0);
  const retry = () => setEpoch(i => i + 1);
  useEffect(() => {
    let current = true;
    set(undefined);
    void Promise.resolve().then(query).then(value => { if (current) set({ value }); }, err => { if (current) set({ error: errorText(err) }); });
    return () => { current = false; };
  }, [epoch]);
  return result ? 'error' in result ? <div role="alert">{result.error} <button onClick={retry}>{t('Retry')}</button></div> :
    children(result.value, retry) : <Busy/>;
}
export function Splitter({ left, value, set, sash }: {
  left?: boolean; value: number; set(value: number): void;
  sash?: { style: CSSProperties; vertical: boolean; min: number; max: number; length: number };
}) {
  const min = sash?.min ?? (left ? 212 : 300), max = sash?.max ?? (left ? 460 : 900);
  const direction = left || sash ? 1 : -1;
  const clamp = (value: number) => set(Math.round(Math.min(max, Math.max(min, value))));
  function start(e: PointerEvent<HTMLDivElement>) {
    const target = e.currentTarget;
    const origin = sash?.vertical ? e.clientY : e.clientX;
    target.setPointerCapture(e.pointerId);
    target.onpointermove = move => clamp(value + ((sash?.vertical ? move.clientY : move.clientX) - origin) * direction);
    target.onlostpointercapture = () => { target.onpointermove = null; };
  }
  return <div role="separator" aria-label={t(sash ? 'Resize panes' : left ? 'Session list width' : 'Panel width')}
    aria-orientation={sash?.vertical ? 'horizontal' : 'vertical'} aria-valuemin={min} aria-valuemax={max}
    aria-valuenow={value} tabIndex={0} className={sash ? 'sash' : 'splitter'} style={sash?.style} onPointerDown={start}
    onDoubleClick={() => { if (sash) set(sash.length / 2); }} onKeyDown={e => {
      if (sash && e.key === 'Enter') set(sash.length / 2);
      else if (e.key.startsWith('Arrow')) clamp(value + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 16 : -16) * direction);
      else return;
      e.preventDefault();
    }}/>;
}
