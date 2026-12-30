import { useEffect, useState, useSyncExternalStore } from 'react';
import { CircleAlert, X } from 'lucide-react';
import { t } from './i18n';

// `kind` names a notice that replaces the one before it, such as the zoom.
type Options = { failed?: boolean; about?: string; kind?: string; ms?: number; action?: { label: string; run(): void } };
type Toast = Options & { id: number; text: string };
let list: Toast[] = [];
let count = 0;
const listeners = new Set<() => void>();
function publish(next: Toast[]) {
  list = next;
  listeners.forEach(listener => listener());
}

// For what just happened. A state that lasts belongs where it applies.
export function toast(text: string, options: Options = {}) {
  const id = ++count;
  publish([...list.filter(item => options.kind ? item.kind !== options.kind : item.text !== text || item.about !== options.about).slice(-2), { ...options, text, id }]);
  return () => publish(list.filter(item => item.id !== id));
}
export const fail = (text: string) => { toast(text, { failed: true }); };

export function Toasts() {
  const items = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => list);
  // Nothing leaves while someone reads it, or before anyone could.
  const [held, hold] = useState(false);
  const [away, leave] = useState(document.hidden);
  useEffect(() => {
    const seen = () => leave(document.hidden);
    document.addEventListener('visibilitychange', seen);
    return () => document.removeEventListener('visibilitychange', seen);
  }, []);
  useEffect(() => { if (!items.length) hold(false); }, [items]);
  return <div className="toasts" onPointerEnter={() => hold(true)} onPointerLeave={() => hold(false)}
    onFocus={() => hold(true)} onBlur={() => hold(false)}>
    {items.map(item => <Item key={item.id} item={item} paused={held || away}/>)}</div>;
}
function Item({ item, paused }: { item: Toast; paused: boolean }) {
  const { failed, about, text, action, ms = failed ? 8000 : 4000 } = item;
  const close = () => publish(list.filter(other => other !== item));
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(close, ms);
    return () => clearTimeout(timer);
  }, [paused]);
  return <div className="toast" role={failed ? 'alert' : 'status'}>{failed && <CircleAlert/>}
    <span>{about && <strong className="truncate">{about}</strong>}<span>{text}</span></span>
    {action && <button className="outline" onClick={() => { close(); action.run(); }}>{action.label}</button>}
    <button title={t('Dismiss')} onClick={close}><X/></button></div>;
}
