import { t } from './i18n';
import { createContext, useContext, useState, useEffect, useRef, type ReactNode, type CSSProperties, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import { errorText, type Account } from '@cosyncing/client-core';

export function localPath(path: string, cwd = '') {
  if (/^[A-Za-z]:/.test(cwd)) {
    path = path.replaceAll('\\', '/');
    cwd = cwd.replaceAll('\\', '/');
  }
  const root = cwd.replace(/\/$/, '') + '/';
  return cwd && path.startsWith(root) ? path.slice(root.length) : path.replace(/^\.\//, '');
}

// The server names a file outside the workspace by its whole path.
export const outsideProject = (path: string) => /^(?:[\\/]|[a-z]:)/i.test(path);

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
  const names = load<Record<string, string>>('names', {});
  delete names[id];
  delete names['machine:' + id];
  save('names', names);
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
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // The browser picks the first control, the close button. Start in the field.
    dialog.querySelector<HTMLElement>('input:not([type=checkbox],[type=radio],[type=file]),textarea')?.focus();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={close} onClick={e => {
    if (e.target === e.currentTarget) close();
  }}><section><header><h2>{title}</h2><button aria-label={t('Close dialog')} onClick={close}><X /></button></header>{children}</section></dialog>;
}
const shapes = {
  'chat-lines': [46, 88, 81, 54, 30, 37, 100, 76, 62],
  list: [48, 84, 66, 42, 75, 89, 55, 80],
  chart: [76, 100],
  report: [80, 26, 100, 64, 92, 71],
  quota: [42, 86, 70],
  lines: [42, 78, 60, 84, 52],
  line: [66],
};
export function Busy({ shape = 'lines', delay = 150 }: { shape?: keyof typeof shapes; delay?: number }) {
  const [visible, show] = useState(!delay);
  useEffect(() => {
    if (!delay) return;
    const timer = setTimeout(() => show(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  return <div className={'skeleton ' + shape} role="status" aria-label={t('Loading…')} style={{ visibility: visible ? 'visible' : 'hidden' }}>
    {shapes[shape].map((width, i) => <i key={i} style={{ width: width + '%' }}/>)}
  </div>;
}

const answers = new WeakMap<Account, Map<string, unknown>>();
export const Server = createContext<Account | undefined>(undefined);
export function useAnswers(server?: Account) {
  const active = useContext(Server);
  return answersFor(server ?? active!);
}
export function answersFor(account: Account) {
  let items = answers.get(account);
  if (!items) answers.set(account, items = new Map());
  return items;
}
export function forgetAnswers(account: Account) {
  answers.get(account)?.clear();
  answers.delete(account);
}

export function Resource<T>({ name, server, query, children }: {
  name: string; server?: Account; query: () => Promise<T>; children: (value: T, reload: () => void) => ReactNode;
}) {
  const cache = useAnswers(server);
  const [epoch, setEpoch] = useState(0);
  const [error, fail] = useState('');
  const [, changed] = useState(0);
  const retry = () => setEpoch(i => i + 1);
  useEffect(() => {
    let current = true;
    fail('');
    void Promise.resolve().then(query).then(value => {
      if (!current) return;
      cache.set(name, value);
      changed(i => i + 1);
    }, err => { if (current) fail(errorText(err)); });
    return () => { current = false; };
  }, [cache, name, epoch]);
  const shape = name.startsWith('usage:') ? 'report' :
    ['health', 'peers', 'runtimes', 'schedules', 'updateHistory'].includes(name) ? 'lines' : 'line';
  return <>
    {error && <div className="refresh-error" role="alert"><span className="truncate" title={error}>{error}</span>
      <button onClick={retry}>{t('Retry')}</button></div>}
    {cache.has(name) ? children(cache.get(name) as T, retry) : !error && <Busy shape={shape}/>}
  </>;
}
export function Splitter({ left, below, max: limit, value, set, sash }: {
  left?: boolean; below?: boolean; max?: number; value: number; set(value: number): void;
  sash?: { style: CSSProperties; vertical: boolean; min: number; max: number; length: number };
}) {
  const min = sash?.min ?? (left ? 212 : below ? 200 : 255), max = Math.max(min, sash?.max ?? limit ?? (left ? 460 : 900));
  const vertical = below || sash?.vertical;
  const direction = left || sash ? 1 : -1;
  const clamp = (value: number) => set(Math.round(Math.min(max, Math.max(min, value))));
  function start(e: PointerEvent<HTMLDivElement>) {
    const target = e.currentTarget;
    const origin = vertical ? e.clientY : e.clientX;
    target.setPointerCapture(e.pointerId);
    target.onpointermove = move => clamp(value + ((vertical ? move.clientY : move.clientX) - origin) * direction);
    target.onlostpointercapture = () => { target.onpointermove = null; };
  }
  return <div role="separator" aria-label={t(sash ? 'Resize panes' : left ? 'Session list width' : below ? 'Panel height' : 'Panel width')}
    aria-orientation={vertical ? 'horizontal' : 'vertical'} aria-valuemin={min} aria-valuemax={max}
    aria-valuenow={value} tabIndex={0} className={sash ? sash.style.top === 0 ? 'sash top' : 'sash' : below ? 'splitter below' : 'splitter'} style={sash?.style} onPointerDown={start}
    onDoubleClick={() => { if (sash) set(sash.length / 2); }} onKeyDown={e => {
      if (sash && e.key === 'Enter') set(sash.length / 2);
      else if (e.key.startsWith('Arrow')) clamp(value + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 16 : -16) * direction);
      else return;
      e.preventDefault();
    }}/>;
}
