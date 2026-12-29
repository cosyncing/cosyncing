import { useState } from 'react';
import { ArrowDownToLine, Bell, Bot, CalendarClock, ChartNoAxesColumn, HardDrive, Keyboard, LayoutPanelLeft,
  Monitor, Palette, Pencil, Plus, Route, Settings2, SquareArrowUp, Trash2 } from 'lucide-react';
import type { Client, Health } from '@cosyncing/broker-client';
import { errorText, type Account, type Host } from '@cosyncing/client-core';
import { changeLanguage, languages, msg, t, tr } from './i18n';
import { Resource } from './common';
import { Choice, Copy, Go, Group, Toggle } from './fields';
import { AppearanceImport } from './appearance';
import type { Quota } from './quota';
import { AgentSettings } from './reports';
import { Usage } from './usage-page';
import { Devices } from './tools';
import { Storage } from './storage';
import { ProxyProfiles } from './routes';
import { VoiceSettings } from './voice';
import { alertRule, alertTypes, densities, displayDefaults, spacings, textSizes, type Alerts, type Display } from './preferences';
import { serverName, type Names } from './servers';

const categories = [
  ['Display', Palette, msg('settingsCategoryDisplayTitle')], ['Notifications', Bell, msg('settingsCategoryNotificationsTitle')],
  ['Servers', Monitor, msg('settingsCategoryBrokerTitle')], ['Connections', Route, 'Connections'],
  ['Storage', HardDrive, msg('storageTitle')], ['Agents', Bot, msg('settingsEnhancementAgentsQuota')],
  ['Usage', ChartNoAxesColumn, msg('usageHubTileTitle')], ['General', Settings2, msg('settingsCategoryGeneralTitle')],
] as const;
export type Category = typeof categories[number][0];
export type Destination = 'Updates' | 'Keyboard shortcuts' | 'Scheduled sends' | 'Transfers';

function DisplaySettings({ display, change, locale, relocate, overrides, resetOverrides, host, hidden, showHidden }: {
  display: Display; change(patch: Partial<Display>): void; locale: string; relocate(value: string): void;
  overrides: number; resetOverrides(): void; host: Host; hidden: boolean; showHidden(value: boolean): void;
}) {
  const language = (value: string) => { changeLanguage(value); relocate(value); };
  const sizes: [number, string][] = textSizes.map(([size, id]) => [size, tr(id)]);
  // Zooming with the keyboard can land between two named sizes.
  if (!sizes.some(([size]) => size === display.scale)) sizes.push([display.scale, display.scale + ' px']);
  return <>
    <Group title={t('Appearance')}>
      <Choice title={tr('themeModeLabel')} value={display.theme} change={theme => change({ theme })}
        options={[['system', tr('themeModeSystem')], ['light', tr('themeModeLight')], ['dark', tr('themeModeDark')]]}/>
      <Choice title={tr('textSizeLabel')} value={display.scale} change={scale => change({ scale })}
        options={sizes.sort((a, b) => a[0] - b[0])}/>
      <Choice title={tr('densityLabel')} value={display.density} change={density => change({ density })}
        options={densities.map(([id, label]) => [id, tr(label)] as const)}/>
      <Choice title={tr('languageLabel')} value={locale} change={language}
        options={[['', tr('languageSystem')], ...Object.entries(languages)]}/>
    </Group>
    <Group title={tr('settingsEnhancementConversation')}>
      <Choice title={tr('settingsEnhancementMessageText')} value={display.message} change={message => change({ message })}
        options={[14, 15, 17, 19].map(size => [size, tr('settingsEnhancementFontSize', { size })] as const)}/>
      <Choice title={tr('settingsEnhancementMessageSpacing')} value={display.spacing} change={spacing => change({ spacing })}
        options={spacings.map(([size, label]) => [size, tr(label)] as const)}/>
      <Choice title={t('Conversation width')} value={display.conversationWidth} change={conversationWidth => change({ conversationWidth })}
        options={[['full', t('Full')], ['comfortable', t('Comfortable')], ['narrow', t('Narrow')]]}/>
      <Toggle title={tr('toolsHideDefault')} hint={tr('toolsHideDefaultHint')}
        checked={display.hideTools} change={hideTools => change({ hideTools })}/>
      {overrides > 0 && <div className="setting"><Copy title={tr('toolsOverridesCount', { count: overrides })}/>
        <button onClick={resetOverrides}>{tr('toolsResetOverrides')}</button></div>}
      <Choice title={tr('toolsAssistantMessages')} value={display.finalOnly ? 'final' : 'all'}
        change={value => change({ finalOnly: value === 'final' })}
        options={[['all', tr('toolsAssistantAll')], ['final', tr('toolDisplayFinalTitle')]]}/>
    </Group>
    <Group title={tr('settingsSessionVisibilityTitle')}>
      <Toggle title={tr('settingsShowBackgroundSessionsTitle')} hint={t('Show automated runs and subagents without a parent session. Linked subagents always appear under their parent.')}
        checked={display.background} change={background => change({ background })}/>
      <Toggle title={tr('settingsShowVscodeSessionsTitle')} hint={tr('settingsShowVscodeSessionsSubtitle')}
        checked={display.ide} change={ide => change({ ide })}/>
      <Toggle title={t('Include hidden sessions')} checked={hidden} change={showHidden}/>
    </Group>
    <div className="setting-actions">
      <button className="outline" onClick={() => change({ theme: displayDefaults.theme, scale: displayDefaults.scale,
        density: displayDefaults.density, message: displayDefaults.message, spacing: displayDefaults.spacing,
        conversationWidth: displayDefaults.conversationWidth })}>{t('Reset appearance')}</button>
      {host.importAppearance && <AppearanceImport review={host.importAppearance}
        current={{ language: locale, theme: display.theme, scale: display.scale, compact: display.density === 'compact' }}
        apply={values => {
          if (values.language !== undefined) language(values.language);
          change({ ...(values.theme !== undefined && { theme: values.theme }), ...(values.scale !== undefined && { scale: values.scale }),
            ...(values.compact !== undefined && { density: values.compact ? 'compact' : 'comfortable' }) });
        }}/>}
    </div>
  </>;
}

function NotificationSettings({ alerts, change, host, accounts, names }: {
  alerts: Alerts; change(patch: Partial<Alerts>): void; host: Host; accounts: Account[]; names: Names;
}) {
  const [last, record] = useState('');
  const [refused, refuse] = useState(false);
  const rule = (id: string, patch: object) => change({ types: { ...alerts.types, [id]: { ...alerts.types[id], ...patch } } });
  async function permitted() {
    if (host.desktop) return true;
    const allowed = 'Notification' in window && await Notification.requestPermission() === 'granted';
    refuse(!allowed);
    return allowed;
  }
  async function test() {
    if (!await permitted()) return;
    const result = await host.notify({ id: accounts[0]?.id ?? '', tag: 'test', title: 'cosyncing', body: t('Test notification'), silent: false }, () => {});
    record(result === 'shown' ? tr('settingsNotificationDeliveryShown') : t('Your system did not show it. Check its notification settings.'));
  }
  return <>
    <Group>
      <Toggle title={tr('settingsSystemNotificationsTitle')} hint={tr('settingsSystemNotificationsSubtitle')} checked={alerts.enabled}
        change={async enabled => { if (!enabled || await permitted()) change({ enabled }); }}/>
      {refused && <p role="alert">{tr('settingsNotificationDeniedHelpWeb')}</p>}
      {host.keepRunning && <Resource name="keepRunning" query={() => host.keepRunning!()}>{(value, reload) =>
        <Toggle title={tr('desktopKeepRunningTitle')} checked={value} change={next => { void host.keepRunning!(next).then(reload); }}
          hint={navigator.userAgent.includes('Mac') ? tr('desktopKeepRunningSubtitleMacos') : tr('desktopKeepRunningSubtitleWindows')}/>}</Resource>}
      <div className="setting-actions"><button className="outline" onClick={() => void test()}>{tr('settingsNotificationSendTest')}</button>
        {last && <small role="status">{tr('settingsNotificationLastDelivery', { status: last })}</small>}</div>
    </Group>
    <Group title={tr('settingsNotificationTypesTitle')} hint={tr('settingsNotificationTypesHint')}>
      {alertTypes.map((type, i) => {
        const value = alertRule(alerts, type.id);
        return <div key={type.id}>
          {type.family !== alertTypes[i - 1]?.family && <h4>{tr(type.family)}</h4>}
          <Toggle title={tr(type.name)} hint={tr(type.about)} checked={value.enabled} change={enabled => rule(type.id, { enabled })}/>
          {value.enabled && <div className="setting-options">
            <label><input type="checkbox" checked={value.sound} onChange={e => rule(type.id, { sound: e.target.checked })}/>{tr('settingsNotificationTypeSound')}</label>
            <label><input type="checkbox" checked={value.title} onChange={e => rule(type.id, { title: e.target.checked })}/>{tr('settingsNotificationTypeShowTitle')}</label>
          </div>}
        </div>;
      })}
    </Group>
    <Group title={tr('settingsSectionAttentionDelivery')} hint={tr('settingsAttentionDeliveryDescription')}>
      {accounts.map(account => <Toggle key={account.id} title={serverName(account, names)} hint={account.origin}
        checked={!alerts.muted.includes(account.id)} change={on =>
          change({ muted: on ? alerts.muted.filter(id => id !== account.id) : [...alerts.muted, account.id] })}/>)}
    </Group>
  </>;
}

const healthText = (status?: string) => status === 'healthy' ? tr('settingsBrokerHealthHealthy') :
  status === 'degraded' ? tr('settingsBrokerHealthDegraded') : status === 'critical' ? tr('settingsBrokerHealthCritical') : tr('settingsBrokerHealthUnknown');
function ServerSettings({ accounts, account, names, rename, choose, add, routes, forget, client, navigate }: {
  accounts: Account[]; account: Account; names: Names; rename(id: string, name: string): void; choose(account: Account): void;
  add(): void; routes?(account: Account): void; forget(id: string): void; client?: Client; navigate(page: Destination): void;
}) {
  const [editing, edit] = useState<string>();
  const [problem, fail] = useState('');
  return <>
    <Group title={tr('settingsBrokerProfilesTitle')}>
      {accounts.map(item => editing === item.id ? <form key={item.id} className="setting" onSubmit={e => {
        e.preventDefault();
        rename(item.id, String(new FormData(e.currentTarget).get('name')).trim());
        edit(undefined);
      }}><input name="name" autoFocus aria-label={t('Name')} maxLength={80} defaultValue={serverName(item, names)}/>
        <button type="button" onClick={() => edit(undefined)}>{t('Cancel')}</button><button className="primary">{t('Save')}</button></form> :
        <div className="setting server-row" key={item.id}><button className="go" aria-current={item.id === account.id || undefined} onClick={() => choose(item)}>
          <Monitor/><Copy title={serverName(item, names)} hint={item.origin}/>
          {item.id === account.id && <em>{tr('brokerProfileActive')}</em>}</button>
          <button title={t('Rename')} onClick={() => edit(item.id)}><Pencil/></button>
          {routes && <button title={t('Connection routes')} onClick={() => routes(item)}><Route/></button>}
          <button title={t('Forget server')} onClick={() => {
            if (confirm(serverName(item, names) + '\n' + t('Remove this server and its local drafts?'))) forget(item.id);
          }}><Trash2/></button></div>)}
      <div className="setting-actions"><button className="primary" onClick={add}><Plus/>{tr('serversAddTitle')}</button></div>
    </Group>
    {client && <Resource name="health" query={() => Promise.all([client.request('health', null) as Promise<Health>, client.request('version', null)])}>
      {([health, build], reload) => {
        const owner = health.principal?.kind !== 'peer';
        const browsing = health.features?.httpWorkspaceBrowsing;
        return <>
          <Group title={tr('settingsBrokerAndUpdateSection')}>
            <div className="setting"><Copy title={tr('settingsBrokerHealthTitle')} hint={healthText(health.status)}/>
              <i className={health.status === 'healthy' ? 'ok' : 'needs-input'}/></div>
            <Go icon={<SquareArrowUp/>} title={tr('settingsBrokerVersionTitle', { version: build.version ?? tr('settingsBrokerVersionUnknown') })}
              hint={t('Check for updates')} open={() => navigate('Updates')}/>
          </Group>
          {browsing !== undefined && <Group title={tr('settingsWorkspaceBrowsingSection')}>
            <Toggle title={tr('settingsWorkspaceBrowsingTitle')} checked={browsing} disabled={!owner}
              hint={!owner ? tr('settingsWorkspaceBrowsingOwnerOnly') : browsing ? tr('settingsWorkspaceBrowsingOn') : tr('settingsWorkspaceBrowsingOff')}
              change={enabled => {
                if (!confirm(enabled ? tr('settingsWorkspaceBrowsingEnableTitle') + '\n\n' + tr('settingsWorkspaceBrowsingEnableBody') :
                  tr('settingsWorkspaceBrowsingDisableTitle') + '\n\n' + tr('settingsWorkspaceBrowsingDisableBody'))) return;
                fail('');
                void client.request('browsing', enabled).then(reload, e => fail(errorText(e)));
              }}/>
            {problem && <p role="alert">{problem}</p>}
          </Group>}
          {owner && <Devices client={client} origin={account.origin}/>}
        </>;
      }}</Resource>}
  </>;
}

export type SettingsProps = {
  category: Category; select(value: Category): void; navigate(page: Destination): void;
  host: Host; account: Account; accounts: Account[]; client?: Client; owner: boolean; quota?: Quota | null;
  display: Display; change(patch: Partial<Display>): void; locale: string; relocate(value: string): void;
  hidden: boolean; showHidden(value: boolean): void; overrides: number; resetOverrides(): void;
  alerts: Alerts; changeAlerts(patch: Partial<Alerts>): void;
  names: Names; rename(id: string, name: string): void; choose(account: Account): void; add(): void;
  routes?(account: Account): void; forget(id: string): void;
  layouts: { name: string }[]; saveLayout(): void; restore(name: string): void; drop(name: string): void;
  clearHistory(): void; historyEmpty: boolean;
};
export function Preferences(p: SettingsProps) {
  const { category, client, host, account, accounts } = p;
  const offline = <p className="hint">{tr('settingsConnectToInspectBroker')}</p>;
  return <section className="preferences">
    <h2>{t('Settings')}</h2>
    <div className="settings-layout">
      <div className="settings-index" role="group" aria-label={t('Settings')}>
        {categories.filter(([name]) => name !== 'Connections' || host.proxies).map(([name, Icon, id]) =>
          <button key={name} aria-current={category === name ? 'page' : undefined} onClick={() => p.select(name)}><Icon/>{tr(id)}</button>)}
      </div>
      <div className="settings-panel" key={category}>
        {category !== 'Usage' && <h2>{tr(categories.find(([name]) => name === category)![2])}</h2>}
        {category === 'Display' && <DisplaySettings {...p}/>}
        {category === 'Notifications' && <NotificationSettings alerts={p.alerts} change={p.changeAlerts} host={host} accounts={accounts} names={p.names}/>}
        {category === 'Servers' && <ServerSettings {...p} client={client}/>}
        {category === 'Connections' && host.proxies && <>
          <Group title={tr('routesTitle')}>
            {accounts.map(item => <Go key={item.id} icon={<Route/>} title={serverName(item, p.names)} hint={item.origin}
              open={() => p.routes?.(item)}/>)}
          </Group>
          <ProxyProfiles edit={host.proxies}/>
        </>}
        {category === 'Storage' && <Storage {...p}/>}
        {category === 'Agents' && (client ? <AgentSettings client={client} owner={p.owner} id={account.id} quota={p.quota}/> : offline)}
        {category === 'Usage' && (client ? <Usage host={host} account={account} accounts={accounts} names={p.names}/> : offline)}
        {category === 'General' && <>
          <Group>
            <Go icon={<SquareArrowUp/>} title={tr('updatesTitle')} hint={t('Check and update your saved servers')} open={() => p.navigate('Updates')}/>
            <Go icon={<Keyboard/>} title={tr('keyboardShortcutsTitle')} hint={tr('settingsKeyboardShortcutsSubtitle')} open={() => p.navigate('Keyboard shortcuts')}/>
          </Group>
          <Group title={tr('settingsGroupActivity')}>
            <Go icon={<CalendarClock/>} title={tr('settingsScheduledSendsTitle')} hint={tr('settingsScheduledSendsSubtitle')} open={() => p.navigate('Scheduled sends')}/>
            <Go icon={<ArrowDownToLine/>} title={tr('settingsTransfersTitle')} hint={tr('settingsTransfersSubtitle')} open={() => p.navigate('Transfers')}/>
          </Group>
          <VoiceSettings key={p.locale} check={host.speechAvailable}/>
          <Group title={t('Saved layouts')}>
            {p.layouts.map(l => <div key={l.name} className="setting server-row"><button className="go" onClick={() => p.restore(l.name)}>
              <LayoutPanelLeft/><Copy title={l.name}/></button>
              <button title={t('Delete layout')} onClick={() => { if (confirm(t('Delete this saved layout?'))) p.drop(l.name); }}><Trash2/></button></div>)}
            <div className="setting-actions"><button className="outline" onClick={p.saveLayout}><Plus/>{t('Save layout')}</button></div>
          </Group>
          <Group title={tr('storageTitle')}>
            <div className="setting"><HardDrive/><Copy title={t('Local search history')}
              hint={t('Clear the search index and recent file shortcuts in this window. Keeps drafts and conversations.')}/>
              <button disabled={p.historyEmpty} onClick={p.clearHistory}>{t('Clear local search history')}</button></div>
          </Group>
          <Group><Toggle title={tr('settingsShowDebugViewsTitle')} hint={tr('settingsShowDebugViewsSubtitle')}
            checked={p.display.debug} change={debug => p.change({ debug })}/></Group>
        </>}
      </div>
    </div>
  </section>;
}
