import { useEffect, useState } from 'react';
import { ArrowLeft, Check, X } from 'lucide-react';
import type { Account, Host, RouteEdit, RouteStatus } from '@cosyncing/client-core';
import { errorText } from '@cosyncing/client-core';
import { Dialog } from './common';
import { t } from './i18n';

export function Addresses({ account, edit, back, close }: {
  account: Account; edit: NonNullable<Host['routes']>; back(): void; close(): void;
}) {
  const [status, update] = useState<RouteStatus>();
  const [error, fail] = useState('');
  const [busy, pending] = useState(false);
  async function change(input: RouteEdit, form?: HTMLFormElement) {
    pending(true);
    fail('');
    try {
      update(await edit(account.id, input));
      form?.reset();
    } catch (e) { fail(errorText(e).replace(/^Error invoking remote method '[^']+': Error: /, '')); }
    finally { pending(false); }
  }
  useEffect(() => { void change({ action: 'list' }); }, [account.id]);
  return <Dialog title={t('Connection routes')} close={close}>
    <button onClick={back}><ArrowLeft/>{t('Servers')}</button>
    <div className="form routes">
      {status?.origins.map(({ origin, ms, proxy }) => <div key={origin}>
        <div className="bar"><strong>{origin}</strong>{ms !== undefined && <small>{ms} ms</small>}</div>
        {proxy && <small>{t('Proxy')} · {proxy}</small>}
        <div className="bar">
          {status.active === origin && <small>{t('Active address')}</small>}
          {status.origins.length > 1 && <button aria-pressed={status.fixed === origin} disabled={busy || status.fixed === origin}
            onClick={() => change({ action: 'select', origin })}>{status.fixed === origin && <Check/>}{t('Use only this address')}</button>}
          {origin !== account.origin && <button title={t('Remove address')} disabled={busy}
            onClick={() => change({ action: 'remove', origin })}><X/></button>}
        </div>
      </div>)}
      {status && status.origins.length > 1 && <button disabled={busy || !status.fixed} aria-pressed={!status.fixed}
        onClick={() => change({ action: 'automatic' })}>{!status.fixed && <Check/>}{t('Automatic recovery')}</button>}
      {error && <div role="alert">{t(error)}</div>}
      {status && (!status.key ? <button className="primary" disabled={busy}
        onClick={() => change({ action: 'verify' })}>{t('Verify original server')}</button> :
        <form className="form" onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const read = (key: string) => String(fields.get(key) || '');
          void change({ action: 'add', key: status.key!, origin: read('origin').trim(), proxy: read('proxy').trim(),
            username: read('username'), password: read('password') }, form);
        }}>
          <small>{t('Server public key')}</small><code>{status.key}</code>
          <label><input type="checkbox" required/>{t('I verified this key with the server owner')}</label>
          <label>{t('Alternate address')}<input type="url" required name="origin" placeholder="https://…"/></label>
          <details><summary>{t('Proxy')}</summary>
            <label>{t('Proxy address')}<input type="url" name="proxy" placeholder="https://…"/></label>
            <label>{t('Username')}<input name="username" autoComplete="off"/></label>
            <label>{t('Password')}<input type="password" name="password" autoComplete="off"/></label>
          </details>
          <button disabled={busy} className="primary">{t('Verify and add')}</button>
        </form>)}
    </div>
  </Dialog>;
}
