import { useState } from 'react';
import type { Appearance, Host } from '@cosyncing/client-core';
import { useSaved } from './common';
import { languages, t } from './i18n';

const names = { theme: 'Appearance', language: 'Language', scale: 'Text size', compact: 'Compact sidebar' };
type Setting = keyof Appearance;
function display(key: Setting, value: Appearance[Setting]) {
  if (key === 'scale') return value + ' px';
  if (key === 'language') return languages[value as keyof typeof languages] || t('System');
  if (key === 'compact') return t(value ? 'On' : 'Off');
  return t(value === 'light' ? 'Light' : value === 'dark' ? 'Dark' : 'System');
}
export function AppearanceImport({ current, apply, review }: {
  current: Appearance; apply(values: Partial<Appearance>): void; review: NonNullable<Host['importAppearance']>;
}) {
  const [backup, remember] = useSaved<Partial<Appearance> | null>('previousAppearance', null);
  const [preview, show] = useState<Partial<Appearance>>();
  const [selected, select] = useState<Setting[]>([]);
  const [failed, fail] = useState(false);
  const [busy, pending] = useState(false);
  function confirm() {
    const subset = (source: Partial<Appearance>) => Object.fromEntries(selected.map(key => [key, source[key]]));
    remember(subset(current));
    apply(subset(preview!));
    show(undefined);
  }
  return <section>
    <div className="bar"><button disabled={busy} onClick={async () => {
      pending(true);
      fail(false);
      try {
        const values = await review();
        if (values) { select(Object.keys(values) as Setting[]); show(values); }
      } catch { fail(true); }
      finally { pending(false); }
    }}>{t('Import Flutter appearance')}</button>
      {backup && <button onClick={() => { apply(backup); remember(null); show(undefined); }}>{t('Undo import')}</button>}
    </div>
    {failed && <div role="alert">{t('Close Flutter and select a standalone settings database up to 64 MiB.')}</div>}
    {preview && <div className="form">
      {(Object.keys(preview) as Setting[]).map(key => <label key={key}>
        <input type="checkbox" checked={selected.includes(key)} onChange={e =>
          select(e.target.checked ? [...selected, key] : selected.filter(item => key !== item))}/>
        {t(names[key])} · {display(key, current[key])} → {display(key, preview[key]!)}
      </label>)}
      <div className="bar"><button onClick={() => show(undefined)}>{t('Cancel')}</button>
        <button className="primary" disabled={!selected.length} onClick={confirm}>{t('Apply selected settings')}</button></div>
    </div>}
  </section>;
}
