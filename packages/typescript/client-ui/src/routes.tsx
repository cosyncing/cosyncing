import { useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { Account, Host, ProxyEdit, ProxyProfile, RouteEdit, RouteStatus } from '@cosyncing/client-core';
import { errorText } from '@cosyncing/client-core';
import { Dialog } from './common';
import { t, tr } from './i18n';
import { Choice, Copy, Group } from './fields';

export function Addresses({ account, edit, proxies }: { account: Account; edit: NonNullable<Host['routes']>; proxies: Host['proxies'] }) {
  const [profiles, list] = useState<ProxyProfile[]>([]);
  const [status, update] = useState<RouteStatus>();
  const [error, fail] = useState('');
  const [busy, pending] = useState(false);
  const [adding, add] = useState(false);
  async function change(input: RouteEdit) {
    pending(true);
    fail('');
    try {
      update(await edit(account.id, input));
      if (['add', 'proxy', 'remove'].includes(input.action)) window.dispatchEvent(new Event('proxy-usage'));
      if (input.action === 'add') add(false);
    } catch (e) { fail(errorText(e)); }
    finally { pending(false); }
  }
  useEffect(() => {
    void change({ action: 'list' });
    void proxies?.({ action: 'list' }).then(list, e => fail(errorText(e)));
  }, [account.id]);
  const several = !!status && status.origins.length > 1;
  return <Group title={tr('routesTitle')}>
    {status?.origins.map(({ origin, ms, proxyId }) => <div key={origin} className="setting address">
      <Copy title={origin} hint={[status.active === origin && t('Active address'), ms !== undefined && ms + ' ms'].filter(Boolean).join(' · ')}/>
      {status.key && (profiles.length > 0 || proxyId) && <select aria-label={tr('proxyLabel') + ' · ' + origin} disabled={busy} value={proxyId ?? ''}
        onChange={event => change({ action: 'proxy', origin, proxyId: event.target.value })}>
        <option value="">{tr('proxyDirect')}</option>
        {profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        {proxyId && !profiles.some(p => p.id === proxyId) && <option disabled value={proxyId}>{tr('proxyMissing')}</option>}</select>}
      {origin !== account.origin && <button title={t('Remove address')} disabled={busy}
        onClick={() => change({ action: 'remove', origin })}><X/></button>}
    </div>)}
    {several && <Choice<string> title={tr('routesMode')} disabled={busy} value={status.fixed ?? ''}
      options={[['', tr('routesAutomatic')], ...status.origins.map(o => [o.origin, o.origin] as const)]}
      change={origin => change(origin ? { action: 'select', origin } : { action: 'automatic' })}/>}
    {error && <p role="alert">{t(error)}</p>}
    {status && !adding && <div className="setting-actions"><button className="outline" disabled={busy}
      onClick={() => { add(true); if (!status.key) void change({ action: 'verify' }); }}><Plus/>{tr('routesAdd')}</button></div>}
    {adding && status?.key && <form className="setting-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const read = (key: string) => String(fields.get(key) || '');
      void change({ action: 'add', key: status.key!, origin: read('origin').trim(), proxyId: read('proxyId') });
    }}>
      <label>{t('Alternate address')}<input type="url" autoFocus required name="origin" placeholder="https://…"/></label>
      {profiles.length > 0 && <label>{tr('proxyLabel')}<select name="proxyId"><option value="">{tr('proxyDirect')}</option>
        {profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
      <small>{t('Server public key')}</small><code>{status.key}</code>
      <label><input type="checkbox" required/>{t('I verified this key with the server owner')}</label>
      <div className="bar"><button disabled={busy} className="primary">{t('Verify and add')}</button>
        <button type="button" onClick={() => add(false)}>{t('Cancel')}</button></div>
    </form>}
  </Group>;
}

export function ProxyProfiles({ edit }: { edit: NonNullable<Host['proxies']> }) {
  const [profiles, list] = useState<ProxyProfile[]>([]);
  const [editing, open] = useState<ProxyProfile | null>();
  const [busy, pending] = useState(false);
  const [error, fail] = useState('');
  async function change(input: ProxyEdit) {
    pending(true);
    fail('');
    try {
      list(await edit(input));
      open(undefined);
    } catch (e) { fail(t(errorText(e))); }
    finally { pending(false); }
  }
  useEffect(() => {
    const refresh = () => { void change({ action: 'list' }); };
    refresh();
    window.addEventListener('proxy-usage', refresh);
    return () => window.removeEventListener('proxy-usage', refresh);
  }, []);
  return <Group title={tr('proxyLabel')} hint={tr('proxyDeviceOnly')}>
    {profiles.map(p => <div key={p.id} className="setting server-row">
      <button className="go" disabled={busy} onClick={() => { fail(''); open(p); }}>
        <Copy title={p.name} hint={[p.origin, p.authenticated && tr('proxyAuthentication'),
          p.addresses.length > 0 && tr('proxyAffected') + ' · ' + p.addresses.join(', ')].filter(Boolean).join(' · ')}/>
      </button>
      <button disabled={busy || p.addresses.length > 0} title={tr('proxyRemove')} onClick={() => {
        if (confirm(tr('proxyRemove') + ' · ' + p.name + '?')) void change({ action: 'remove', id: p.id });
      }}><Trash2/></button>
    </div>)}
    {editing === undefined ? <div className="setting-actions">
      <button className="outline" disabled={busy} onClick={() => { fail(''); open(null); }}><Plus/>{tr('proxyAdd')}</button>
      {error && <p role="alert">{error}</p>}
    </div> : <Dialog title={editing ? tr('edit') : tr('proxyAdd')} close={() => { fail(''); open(undefined); }}>
      <form className="form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const read = (key: string) => String(fields.get(key) || '');
        const origin = read('origin').trim(), username = read('username'), password = read('password'), clear = fields.has('clear');
        if (editing?.addresses.length && (origin !== editing.origin || username || password || clear) && !confirm(tr('routesDisconnect'))) return;
        void change({ action: 'save', id: editing?.id, name: read('name'), origin, username, password, clear });
      }}>
        <label>{tr('proxyName')}<input required maxLength={80} name="name" defaultValue={editing?.name}/></label>
        <label>{t('Proxy address')}<input type="url" required name="origin" placeholder="https://…" defaultValue={editing?.origin}/></label>
        <label>{tr('proxyUsername')}<input name="username" autoComplete="off"/></label>
        <label>{tr('proxyPassword')}<input type="password" name="password" autoComplete="new-password"/></label>
        {editing?.authenticated && <>
          <small>{t('Leave both fields blank to keep the saved sign-in.')}</small>
          <label><input type="checkbox" name="clear"/>{t('Remove saved sign-in')}</label>
        </>}
        {!!editing?.addresses.length && <small>{tr('proxyAffected')} · {editing.addresses.join(', ')}</small>}
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} className="primary">{tr('save')}</button>
      </form>
    </Dialog>}
  </Group>;
}
