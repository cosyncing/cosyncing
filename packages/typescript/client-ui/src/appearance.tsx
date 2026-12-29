import { useEffect, useState } from 'react';
import type { Host, PreviousChoices, PreviousResult, PreviousSummary } from '@cosyncing/client-core';
import { t, tr } from './i18n';

const reasons = { existing: 'Already here', missing: 'Server missing', full: 'Storage full', unselected: 'Not selected' };
const issues = {
  busy: 'The previous app was saving changes. Try again.',
  newer: 'This file needs a newer version of the desktop app.',
  unreadable: 'Could not read this file. Choose an undamaged database from the previous app.',
};
export function PreviousApp({ host }: { host: Host }) {
  const [preview, show] = useState<PreviousSummary>();
  const [result, finish] = useState<PreviousResult>();
  const [choices, select] = useState<PreviousChoices>({ servers: true, settings: true, drafts: true });
  const [local, found] = useState(false);
  const [busy, pending] = useState(false);
  const [error, fail] = useState('');
  const previous = host.previousApp;
  async function look(file = false) {
    pending(true);
    fail('');
    try {
      const data = await previous?.look(file ? 'file' : undefined);
      if (data || !file) show(data);
    } catch { fail(issues.unreadable); }
    finally { pending(false); }
  }
  useEffect(() => {
    void look();
    void host.localServer?.look().then(found, () => found(false));
  }, [host]);
  if (!previous && !host.localServer) return null;
  const data = result ?? preview;
  const groups = { servers: t('Servers'), settings: tr('settingsTitle'), drafts: t('Drafts') };
  const counts = { servers: data?.servers.length ?? 0, settings: data?.settings ?? 0, drafts: data?.drafts ?? 0 };
  return <section className="form">
    {local && !result && <button disabled={busy} className="outline" onClick={async () => {
      pending(true);
      try { await host.localServer!.connect(); }
      catch { fail('Could not pair. Check the local server and unlock credential storage.'); }
      finally { pending(false); }
    }}>{t('Connect to this computer')}</button>}
    {previous && <strong>{t('Continue from the previous app')}</strong>}
    {data?.issue && <p role="alert">{t(issues[data.issue])}</p>}
    {result && <strong role="status">{t('Imported')}</strong>}
    {data && !data.issue && <>
      {(Object.keys(groups) as (keyof PreviousChoices)[]).map(key => <label key={key}>
        {!result && <input type="checkbox" checked={choices[key]} disabled={busy}
          onChange={e => select({ ...choices, [key]: e.target.checked })}/>}
        {groups[key]} · {counts[key]}{key === 'servers' && !!data.proxies && <> · {t('Proxies')} · {data.proxies}</>}
      </label>)}
      {result ? result.servers.map((s, i) => <div key={i}>
        {s.name} · {t(s.needsSignIn ? 'Sign in again' : s.signedIn ? 'With sign-in' : 'No saved sign-in')}
      </div>) : data.servers.map((s, i) => <div key={i}>{s.name}</div>)}
      {!result && <button className="primary" disabled={busy || !Object.values(choices).some(Boolean)}
        onClick={async () => {
          pending(true);
          try { finish(await previous!.take(choices)); }
          catch { fail('Could not save the import. Check available space.'); }
          finally { pending(false); }
        }}>{t('Import selected items')}</button>}
    </>}
    {result ? <>
      {!!result.existing.length && <p>{t('Already here')} · {result.existing.join(', ')}</p>}
      {!!result.blockedProxies.length && <p>{t('Proxy sign-in required')} · {result.blockedProxies.join(', ')}</p>}
      {!!result.skippedAddresses && <p>{t('Disabled or unsupported addresses')} · {result.skippedAddresses}</p>}
      {!!result.conflicts.length && <p>{t('Server identity mismatch.')} {result.conflicts.join(', ')}</p>}
      {result.skipped.map(({ group, reason, count }) => <p key={group + reason}>{groups[group]} · {count} · {t(reasons[reason])}</p>)}
      <button className="primary" onClick={() => location.reload()}>{tr('done')}</button>
    </> : previous && <div className="bar">
      {preview?.issue && <button disabled={busy} onClick={() => void look()}>{t('Retry')}</button>}
      <button className="outline" disabled={busy} onClick={() => void look(true)}>{t('Choose the file')}</button>
    </div>}
    {error && <p role="alert">{t(error)}</p>}
  </section>;
}
