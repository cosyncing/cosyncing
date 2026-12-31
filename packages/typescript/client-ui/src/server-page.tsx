import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, Monitor, Pencil, Plus, SquareArrowUp } from 'lucide-react';
import type { Client, Health } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { Busy, Resource, Server, answersFor } from './common';
import { Copy, Go, Group, Toggle } from './fields';
import { formatMessage, t, tr } from './i18n';
import type { Alerts } from './preferences';
import { AgentSettings } from './reports';
import { Addresses, ProxyProfiles } from './routes';
import { hostOf, serverName, type Names } from './servers';
import { ServerStorage } from './storage';
import { LocalServer } from './previous';
import { Devices } from './tools';
import { ServerUpdates } from './updates';

export const serverTabs = ['General', 'Agents', 'Devices', 'Storage'] as const;
export type ServerTab = typeof serverTabs[number];
type Facts = [Health, { version?: string | null }];

function useServer(host: Host, account: Account) {
  const cache = answersFor(account);
  const [facts, learn] = useState(cache.get('health') as Facts | undefined);
  const [error, fail] = useState('');
  const [revision, ask] = useState(0);
  useEffect(() => {
    let current = true;
    const client = host.client(account.id);
    void Promise.all([client.request('health', null) as Promise<Health>, client.request('version', null)]).then(answer => {
      cache.set('health', answer);
      if (current) { learn(answer); fail(''); }
    }, e => { if (current) fail(errorText(e)); });
    return () => { current = false; };
  }, [host, account, revision]);
  return { facts, error, reload: () => ask(n => n + 1) };
}
const healthText = (status?: string) => status === 'healthy' ? tr('settingsBrokerHealthHealthy') :
  status === 'degraded' ? tr('settingsBrokerHealthDegraded') : status === 'critical' ? tr('settingsBrokerHealthCritical') : tr('settingsBrokerHealthUnknown');
function State({ facts, error }: { facts?: Facts; error: string }) {
  if (error.includes('rejected the credential')) return <span title={error}><i className="needs-input"/>{t('Sign in again')}</span>;
  if (error) return <span title={error}><i className="offline"/>{t('Not answering')}</span>;
  if (!facts) return <span>{tr('connectionCheckingTitle')}</span>;
  const fine = facts[0].status === 'healthy';
  return <span title={healthText(facts[0].status)}><i className={fine ? 'ok' : 'needs-input'}/>{fine ? t('Online') : tr('updatesNeedsAttention')}</span>;
}

function Row({ host, account, active, name, running, open }: {
  host: Host; account: Account; active: boolean; name: string; running?: number; open(): void;
}) {
  const { facts, error } = useServer(host, account);
  return <button className="setting go" aria-label={name} onClick={open}><Monitor/><Copy title={name} hint={account.origin}/>
    <span className="server-facts"><State facts={facts} error={error}/>
      <small>{[active && tr('routesInUse'), !!running && formatMessage('{count} running', { count: running }), facts?.[1].version].filter(Boolean).join(' · ')}</small></span>
    <ChevronRight/></button>;
}
export function ServerList({ host, accounts, account, names, running, open, add, updates }: {
  host: Host; accounts: Account[]; account: Account; names: Names; running: Map<string, number>;
  open(id: string): void; add(): void; updates(): void;
}) {
  return <>
    <Group>
      {accounts.map(item => <Row key={item.id} host={host} account={item} active={item.id === account.id}
        name={serverName(item, names)} running={running.get(item.id)} open={() => open(item.id)}/>)}
    </Group>
    {host.localServer && <LocalServer local={host.localServer} known={accounts.some(a => /^http:\/\/(127\.0\.0\.1|localhost)[:/]?/.test(a.origin))}/>}
    <div className="setting-actions"><button className="primary" onClick={add}><Plus/>{tr('serversAddTitle')}</button>
      {accounts.length > 1 && <button className="outline" onClick={updates}><SquareArrowUp/>{t('Update servers')}</button>}</div>
    {host.proxies && <ProxyProfiles edit={host.proxies}/>}
  </>;
}

function General({ host, account, name, client, facts, reload, alerts, changeAlerts, forget }: {
  host: Host; account: Account; name: string; client: Client; facts?: Facts; reload(): void;
  alerts: Alerts; changeAlerts(patch: Partial<Alerts>): void; forget(id: string): void;
}) {
  const [problem, fail] = useState('');
  const health = facts?.[0];
  const owner = !!health && health.principal?.kind !== 'peer';
  const browsing = health?.features?.httpWorkspaceBrowsing, anywhere = health?.features?.httpFilesOutsideWorkspace;
  return <>
    {facts && <ServerUpdates host={host} account={account} name={name}/>}
    {host.routes && <Addresses account={account} edit={host.routes} proxies={host.proxies}/>}
    {browsing !== undefined && <Group title={tr('settingsWorkspaceBrowsingSection')}>
      <Toggle title={tr('settingsWorkspaceBrowsingTitle')} checked={browsing} disabled={!owner}
        hint={!owner ? tr('settingsWorkspaceBrowsingOwnerOnly') : browsing ? tr(anywhere ? 'settingsWorkspaceBrowsingOnAnywhere' : 'settingsWorkspaceBrowsingOn') : tr('settingsWorkspaceBrowsingOff')}
        change={enabled => {
          if (!confirm(enabled ? tr('settingsWorkspaceBrowsingEnableTitle') + '\n\n' + tr('settingsWorkspaceBrowsingEnableBody') +
              (anywhere ? '\n\n' + tr('settingsWorkspaceBrowsingEnableAnywhere') : '') :
            tr('settingsWorkspaceBrowsingDisableTitle') + '\n\n' + tr('settingsWorkspaceBrowsingDisableBody'))) return;
          fail('');
          void client.request('browsing', enabled).then(reload, e => fail(errorText(e)));
        }}/>
      {problem && <p role="alert">{problem}</p>}
    </Group>}
    <Group title={tr('settingsCategoryNotificationsTitle')}>
      <Toggle title={t('Notify me about this server')} checked={!alerts.muted.includes(account.id)} change={on =>
        changeAlerts({ muted: on ? alerts.muted.filter(id => id !== account.id) : [...alerts.muted, account.id] })}/>
      {owner && <Resource name="warnings" query={() => client.request('warnings', null)}>{(data, again) =>
        <Toggle title={tr('settingsQuotaWarningsTitle')} hint={tr('settingsQuotaWarningsSubtitle')} checked={data.enabled}
          change={value => { fail(''); void client.request('warnings', value).then(again, e => fail(errorText(e))); }}/>}</Resource>}
    </Group>
    <div className="setting-actions"><button className="danger outline" onClick={() => {
      if (confirm(name + '\n' + t('Remove this server and its local drafts?'))) forget(account.id);
    }}>{t('Forget server')}</button></div>
  </>;
}

export function ServerPage({ host, account, active, names, rename, choose, back, tab, show, ...rest }: {
  host: Host; account: Account; active: boolean; names: Names; rename(id: string, name: string): void; choose(): void;
  back(): void; tab: ServerTab; show(tab: ServerTab): void;
  alerts: Alerts; changeAlerts(patch: Partial<Alerts>): void; forget(id: string): void;
}) {
  const [editing, edit] = useState(false);
  const { facts, error, reload } = useServer(host, account);
  const client = host.client(account.id);
  const owner = !!facts && facts[0].principal?.kind !== 'peer';
  const name = serverName(account, names);
  return <Server.Provider value={account}>
    <button className="back" onClick={back}><ArrowLeft/>{tr('settingsCategoryBrokerTitle')}</button>
    <header className="server-head">
      {editing ? <form onSubmit={e => {
        e.preventDefault();
        rename(account.id, String(new FormData(e.currentTarget).get('name')).trim());
        edit(false);
      }}><input name="name" autoFocus aria-label={t('Name')} maxLength={80} defaultValue={name}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); edit(false); } }}/>
        <button className="primary">{t('Save')}</button><button type="button" onClick={() => edit(false)}>{t('Cancel')}</button></form> :
        <h2><span className="truncate">{name}</span><button title={t('Rename')} onClick={() => edit(true)}><Pencil/></button></h2>}
      <span className="server-facts"><State facts={facts} error={error}/></span>
      {active ? <small>{tr('routesInUse')}</small> : <button className="outline" onClick={choose}>{t('Switch to this server')}</button>}
      <small>{hostOf(account)}</small>
    </header>
    <div className="segments">{serverTabs.map(id => <button key={id} aria-pressed={tab === id} onClick={() => show(id)}>
      {id === 'General' ? tr('settingsCategoryGeneralTitle') : id === 'Storage' ? tr('storageTitle') : t(id)}</button>)}</div>
    {!error && facts && facts[0].status !== 'healthy' && <p className="hint">{healthText(facts[0].status)}</p>}
    {error && <div className="refresh-error" role="alert"><span className="truncate" title={error}>{error}</span>
      <button onClick={reload}>{t('Retry')}</button></div>}
    {tab === 'General' ? <General {...rest} host={host} account={account} name={name} client={client} facts={facts} reload={reload}/> :
      !facts ? !error && <Busy shape="lines"/> :
      tab === 'Agents' ? <AgentSettings client={client} owner={owner}/> :
      tab === 'Storage' ? <ServerStorage name={name} account={account} client={client}/> :
      owner ? <Devices client={client} origin={account.origin} anywhere={!!facts[0].features?.httpWorkspaceBrowsing && !!facts[0].features.httpFilesOutsideWorkspace}/> : <p className="hint">{t('Only the owner of the server can manage its devices.')}</p>}
  </Server.Provider>;
}
