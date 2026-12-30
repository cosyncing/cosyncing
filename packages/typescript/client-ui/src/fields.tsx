import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

// One row format for every setting: what it is, what it does, its control.
export function Group({ title, hint, children }: { title?: string; hint?: string; children: ReactNode }) {
  return <section className="group" aria-label={title}>{title && <h3>{title}</h3>}{hint && <p className="hint">{hint}</p>}<div className="card">{children}</div></section>;
}
export function Copy({ title, hint }: { title: string; hint?: string }) {
  return <span className="setting-copy">{title}{hint && <small>{hint}</small>}</span>;
}
export function Toggle({ title, hint, checked, change, disabled }: {
  title: string; hint?: string; checked: boolean; change(value: boolean): void; disabled?: boolean;
}) {
  return <label className="setting"><Copy title={title} hint={hint}/>
    <input type="checkbox" role="switch" aria-label={title} checked={checked} disabled={disabled} onChange={e => change(e.target.checked)}/></label>;
}
export function Choice<T extends string | number>({ title, hint, value, options, change, disabled }: {
  title: string; hint?: string; value: T; options: readonly (readonly [T, string])[]; change(value: T): void; disabled?: boolean;
}) {
  return <label className="setting"><Copy title={title} hint={hint}/>
    <select aria-label={title} value={String(value)} disabled={disabled}
      onChange={e => { const next = options.find(([id]) => String(id) === e.target.value); if (next) change(next[0]); }}>
      {options.map(([id, label]) => <option key={id} value={String(id)}>{label}</option>)}</select></label>;
}
// The closed field of a list whose titles can be too long for their place.
export const Chosen = ({ text }: { text: string }) => <button type="button">{text}</button>;
export function Go({ icon, title, hint, open }: { icon: ReactNode; title: string; hint?: string; open(): void }) {
  return <button className="setting go" aria-label={title} onClick={open}>{icon}<Copy title={title} hint={hint}/><ChevronRight/></button>;
}
