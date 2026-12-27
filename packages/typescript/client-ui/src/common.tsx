import { t } from './i18n';
import { useState, useEffect, useRef, type ReactNode, type PointerEvent } from 'react';
import { X, LoaderCircle } from 'lucide-react';
import { errorText } from '@cosyncing/client-core';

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
export function Splitter({ left, value, set }: { left?: boolean; value: number; set: (width: number) => void }) {
  const clamp = (width: number) => set(Math.round(Math.min(left ? 460 : 900, Math.max(212, width))));
  function start(e: PointerEvent<HTMLDivElement>) {
    const target = e.currentTarget;
    const rect = target.getBoundingClientRect();
    target.setPointerCapture(e.pointerId);
    target.onpointermove = move => clamp(value + (move.clientX - rect.x) * (left ? 1 : -1));
    target.onlostpointercapture = () => { target.onpointermove = null; };
  }
  return <div role="separator" aria-label={left ? 'Session list width' : 'Panel width'} aria-orientation="vertical"
    aria-valuenow={value} tabIndex={0} className="splitter" onPointerDown={start}
    onKeyDown={e => { if (e.key.startsWith('Arrow')) clamp(value + (e.key === 'ArrowRight' ? 16 : -16) * (left ? 1 : -1)); }}/>;
}
