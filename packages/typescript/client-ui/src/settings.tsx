import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDownToLine, Bell, CalendarClock, ChartNoAxesColumn, HardDrive, Info, Keyboard, LayoutPanelLeft,
  MessageSquareText, Monitor, Palette, Minus, Plus, Search, Settings2, SquareArrowUp, Trash2 } from 'lucide-react';
import type { Client } from '@cosyncing/broker-client';
import type { Account, Host } from '@cosyncing/client-core';
import { changeLanguage, languages, msg, t, tr } from './i18n';
import { Resource } from './common';
import { Choice, Copy, Go, Group, Toggle } from './fields';
import { PreviousApp } from './previous';
import { ShortcutHelp } from './navigation';
import type { Quota } from './quota';
import { ServerList, ServerPage, type ServerTab } from './server-page';
import { Usage } from './usage-page';
import { DeviceStorage } from './storage';
import { VoiceSettings } from './voice';
import { alertRule, alertTypes, densities, displayDefaults, spacings, stateColors, stateNames, textSizes, type Alerts, type Display } from './preferences';
import { SessionMark } from './session-list';
import type { Names } from './servers';

const categories = [
  ['General', Settings2, msg('settingsCategoryGeneralTitle')], ['Appearance', Palette, msg('appearanceTitle')],
  ['Conversation', MessageSquareText, msg('settingsEnhancementConversation')], ['Notifications', Bell, msg('settingsCategoryNotificationsTitle')],
  ['Shortcuts', Keyboard, msg('keyboardShortcutsTitle')],
  ['Servers', Monitor, msg('settingsCategoryBrokerTitle')], ['Usage', ChartNoAxesColumn, msg('usageHubTileTitle')],
  ['Storage', HardDrive, msg('storageTitle')], ['About', Info, 'About'],
] as const;
export type Category = typeof categories[number][0];
export type Destination = 'Updates' | 'Scheduled sends' | 'Transfers';
// Where the search finds each setting. A server's own settings name its tab.
const places: [Category, string, ServerTab?][] = [
  ['General', msg('languageLabel')], ['General', msg('desktopKeepRunningTitle')], ['General', 'Saved layouts'],
  ['General', msg('settingsScheduledSendsTitle')], ['General', msg('settingsTransfersTitle')], ['General', 'Continue from the previous app'],
  ['Appearance', msg('themeModeLabel')], ['Appearance', msg('textSizeLabel')], ['Appearance', msg('densityLabel')],
  ['Appearance', 'Zoom'], ['Appearance', 'Session state'], ['Appearance', 'Liquid glass'], ['Appearance', msg('settingsEnhancementMessageSpacing')], ['Appearance', 'Conversation width'],
  ['Conversation', msg('toolsHideDefault')], ['Conversation', msg('toolsAssistantMessages')],
  ['Conversation', msg('settingsShowBackgroundSessionsTitle')], ['Conversation', msg('settingsShowVscodeSessionsTitle')],
  ['Conversation', 'Include hidden sessions'], ['Conversation', msg('settingsReadAloudTitle')], ['Conversation', 'Dictate'],
  ['Notifications', msg('settingsSystemNotificationsTitle')], ...alertTypes.map(type => ['Notifications', type.name] as [Category, string]),
  ['Servers', msg('proxyLabel')],
  ['Servers', msg('updatesTitle'), 'General'], ['Servers', msg('routesTitle'), 'General'], ['Servers', msg('settingsWorkspaceBrowsingTitle'), 'General'],
  ['Servers', msg('settingsQuotaWarningsTitle'), 'General'], ['Servers', 'Forget server', 'General'],
  ['Servers', msg('settingsManagedAgentRuntimesTitle'), 'Agents'], ['Servers', msg('settingsAutomaticUpdatePolicyLabel'), 'Agents'],
  ['Servers', 'Paired devices', 'Devices'], ['Servers', msg('storageFiles'), 'Storage'],
  ['Usage', msg('settingsQuotaPanelTitle')], ['Usage', 'Agents'], ['Usage', 'Models'], ['Usage', 'Projects'],
  ['Storage', 'Conversations saved on this device'], ['Storage', 'Local search history'], ['About', msg('settingsShowDebugViewsTitle')],
];

function General(p: SettingsProps) {
  const { host } = p;
  const language = (value: string) => { changeLanguage(value); p.relocate(value); };
  return <>
    <Group>
      <Choice title={tr('languageLabel')} value={p.locale} change={language} options={[['', tr('languageSystem')], ...Object.entries(languages)]}/>
      {host.keepRunning && <Resource name="keepRunning" query={() => host.keepRunning!()}>{(value, reload) =>
        <Toggle title={tr('desktopKeepRunningTitle')} checked={value} change={next => { void host.keepRunning!(next).then(reload); }}
          hint={navigator.userAgent.includes('Mac') ? tr('desktopKeepRunningSubtitleMacos') : tr('desktopKeepRunningSubtitleWindows')}/>}</Resource>}
    </Group>
    <Group title={tr('settingsGroupActivity')}>
      <Go icon={<CalendarClock/>} title={tr('settingsScheduledSendsTitle')} hint={tr('settingsScheduledSendsSubtitle')} open={() => p.navigate('Scheduled sends')}/>
      <Go icon={<ArrowDownToLine/>} title={tr('settingsTransfersTitle')} hint={tr('settingsTransfersSubtitle')} open={() => p.navigate('Transfers')}/>
    </Group>
    <Group title={t('Saved layouts')}>
      {p.layouts.map(l => <div key={l.name} className="setting server-row"><button className="go" onClick={() => p.restore(l.name)}>
        <LayoutPanelLeft/><Copy title={l.name}/></button>
        <button title={t('Delete layout')} onClick={() => { if (confirm(t('Delete this saved layout?'))) p.drop(l.name); }}><Trash2/></button></div>)}
      <div className="setting"><Copy title={t('The open tabs and panes')}/><button className="outline" onClick={p.saveLayout}><Plus/>{t('Save layout')}</button></div>
    </Group>
    {host.previousApp && <PreviousApp previous={host.previousApp}/>}
  </>;
}

function Zoom({ windows }: { windows: NonNullable<Host['windows']> }) {
  const [factor, show] = useState(1);
  useEffect(() => windows.zoom(change => show(change.factor)), []);
  return <div className="setting"><Copy title={t('Zoom')} hint={t('Makes everything in the window larger or smaller.')}/>
    {factor !== 1 && <button className="quiet" onClick={() => windows.setZoom(1)}>{t('Reset')}</button>}
    <span className="stepper"><button title={t('Zoom out')} disabled={factor <= .5} onClick={() => windows.setZoom('out')}><Minus/></button>
      <output>{Math.round(factor * 100)}%</output>
      <button title={t('Zoom in')} disabled={factor >= 2} onClick={() => windows.setZoom('in')}><Plus/></button></span></div>;
}

const themes = [['system', msg('themeModeSystem')], ['light', msg('themeModeLight')], ['dark', msg('themeModeDark')]] as const;
function Appearance({ display, change, host }: SettingsProps) {
  return <>
    <Group>
      <fieldset className="setting themes"><legend>{tr('themeModeLabel')}</legend>{themes.map(([id, label]) => <label key={id}>
        <input type="radio" name="theme" checked={display.theme === id} onChange={() => change({ theme: id })}/>
        <span className={'mini ' + id} aria-hidden="true"><i/><b/><b/><b/></span>{tr(label)}</label>)}</fieldset>
      <Choice title={tr('textSizeLabel')} value={display.scale} change={scale => change({ scale })}
        options={textSizes.map(([size, id]) => [size, tr(id)] as const)}/>
      {host.windows && <Zoom windows={host.windows}/>}
      <Choice title={tr('densityLabel')} value={display.density} change={density => change({ density })}
        options={densities.map(([id, label]) => [id, tr(label)] as const)}/>
      <Choice title={t(host.windows?.glass ? 'Sidebar and menus' : 'Menus')} value={display.glass} change={glass => change({ glass })}
        options={[['liquid', t('Liquid glass')], ['frosted', t('Frosted glass')], ['solid', t('Solid')]]}/>
    </Group>
    <Group title={t('Session state')} hint={t('A dot on the agent’s logo. Without a color, the logo stays as it is.')}>
      {([['working', tr('sessionRosterStatusWorking'), 'working'], ['unread', tr('sessionRosterReadyToReview'), 'unread'], ['input', tr('sessionRosterStatusNeedsInput'), 'needs-input']] as const).map(([state, label, status]) =>
        <fieldset className="setting swatches" key={state} aria-label={label}><legend><SessionMark tool="codex" status={status}/>{label}</legend>{stateNames.map(([name, title]) =>
          <label key={name} title={t(title)}><input type="radio" name={'state-' + state} aria-label={t(title)} checked={display.marks[state] === name}
            onChange={() => change({ marks: { ...display.marks, [state]: name } })}/>
            {stateColors[name] ? <i style={{ background: 'light-dark(' + stateColors[name] + ')' }}/> : t(title)}</label>)}</fieldset>)}
    </Group>
    <Group title={tr('settingsEnhancementConversation')}>
      <div className="sample" style={{ gap: display.spacing }} aria-hidden="true">
        <p>{t('Where is the date shown on the invoice?')}</p><p>{t('At the top right, next to the number. I can move it.')}</p></div>
      <Choice title={tr('settingsEnhancementMessageSpacing')} value={display.spacing} change={spacing => change({ spacing })}
        options={spacings.map(([size, label]) => [size, tr(label)] as const)}/>
      <Choice title={t('Conversation width')} value={display.conversationWidth} change={conversationWidth => change({ conversationWidth })}
        options={[['full', t('Full')], ['comfortable', t('Comfortable')], ['narrow', t('Narrow')]]}/>
    </Group>
    <div className="setting-actions"><button className="outline" onClick={() => change({ theme: displayDefaults.theme, scale: displayDefaults.scale,
      density: displayDefaults.density, spacing: displayDefaults.spacing, marks: displayDefaults.marks, glass: displayDefaults.glass,
      conversationWidth: displayDefaults.conversationWidth })}>{t('Reset appearance')}</button></div>
  </>;
}

function Conversation({ display, change, overrides, resetOverrides, hidden, showHidden, host, locale }: SettingsProps) {
  return <>
    <Group title={t('What a conversation shows')}>
      <Toggle title={tr('toolsHideDefault')} hint={tr('toolsHideDefaultHint')}
        checked={display.hideTools} change={hideTools => change({ hideTools })}/>
      {overrides > 0 && <div className="setting"><Copy title={tr('toolsOverridesCount', { count: overrides })}/>
        <button className="outline" onClick={resetOverrides}>{tr('toolsResetOverrides')}</button></div>}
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
    <VoiceSettings key={locale} check={host.speechAvailable}/>
  </>;
}

function Notifications({ alerts, changeAlerts: change, host, accounts, select }: SettingsProps) {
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
      <div className="setting"><span className="setting-copy">{tr('settingsNotificationSendTest')}
        {last && <small role="status">{tr('settingsNotificationLastDelivery', { status: last })}</small>}</span>
        <button className="outline" onClick={() => void test()}>{t('Send')}</button></div>
      {accounts.length > 1 && <Go icon={<Monitor/>} title={t('Choose by server')} open={() => select('Servers')}/>}
    </Group>
    <Group title={tr('settingsNotificationTypesTitle')} hint={tr('settingsNotificationTypesHint')}>
      <table className="alert-types"><thead><tr><th/><th scope="col">{tr('settingsNotificationTypeSound')}</th>
        <th scope="col">{tr('settingsNotificationTypeShowTitle')}</th><th scope="col">{t('Notify')}</th></tr></thead>
        {[...new Set(alertTypes.map(type => type.family))].map(family => <tbody key={family}><tr><th colSpan={4} scope="rowgroup">{tr(family)}</th></tr>
          {alertTypes.filter(type => type.family === family).map(type => {
            const value = alertRule(alerts, type.id), name = tr(type.name);
            return <tr key={type.id}><td><Copy title={name} hint={tr(type.about)}/></td>
              {([['sound', msg('settingsNotificationTypeSound')], ['title', msg('settingsNotificationTypeShowTitle')]] as const).map(([field, label]) =>
                <td key={field}><input type="checkbox" aria-label={name + ' · ' + tr(label)} disabled={!value.enabled} checked={value.enabled && value[field]}
                  onChange={e => rule(type.id, { [field]: e.target.checked })}/></td>)}
              <td><input type="checkbox" role="switch" aria-label={name} checked={value.enabled} onChange={e => rule(type.id, { enabled: e.target.checked })}/></td></tr>;
          })}</tbody>)}</table>
    </Group>
  </>;
}

export type SettingsProps = {
  category: Category; select(value: Category, server?: string): void; navigate(page: Destination): void;
  server?: string; host: Host; account: Account; accounts: Account[]; client?: Client; quota(id: string): Quota | null | undefined; scope: ReactNode; all: boolean;
  running: Map<string, number>; display: Display; change(patch: Partial<Display>): void; locale: string; relocate(value: string): void;
  hidden: boolean; showHidden(value: boolean): void; overrides: number; resetOverrides(): void;
  alerts: Alerts; changeAlerts(patch: Partial<Alerts>): void;
  names: Names; rename(id: string, name: string): void; choose(account: Account): void; add(): void; forget(id: string): void;
  layouts: { name: string }[]; saveLayout(): void; restore(name: string): void; drop(name: string): void;
  clearHistory(): void; historyEmpty: boolean;
};
export function Preferences(p: SettingsProps) {
  const { category, client, host, account, accounts, select } = p;
  const [query, search] = useState('');
  const [tab, show] = useState<ServerTab>('General');
  const [target, seek] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const name = ([, , id]: typeof categories[number]) => tr(id);
  const found = needle ? places.filter(([, label]) => tr(label).toLowerCase().includes(needle)).slice(0, 12) : [];
  const server = category === 'Servers' ? accounts.find(a => a.id === p.server) : undefined;
  // Some rows arrive with an answer from the server, so look for a moment.
  useEffect(() => {
    if (!target) return;
    let tries = 20;
    const timer = setInterval(() => {
      const label = [...panel.current?.querySelectorAll('.setting-copy, h3, legend, button') ?? []].find(node => node.textContent!.startsWith(target));
      const row = label?.closest('.setting, tr') ?? label;
      if (row) {
        row.scrollIntoView({ block: 'center' });
        row.classList.add('found');
        row.addEventListener('animationend', () => row.classList.remove('found'), { once: true });
      }
      if (row || !--tries) { clearInterval(timer); seek(''); }
    }, 100);
    return () => clearInterval(timer);
  }, [target]);
  return <section className="preferences"><div className="settings-layout">
    <div className="settings-side"><h2>{t('Settings')}</h2>
      <div className="search"><Search/><input type="search" aria-label={t('Search settings')} placeholder={t('Search settings')} value={query}
        onChange={e => search(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && query) { e.stopPropagation(); search(''); } }}/></div>
      <div className="settings-index" role="group" aria-label={t('Settings')}>
        {needle ? found.length ? found.map(([where, label, part]) => <button key={where + label} className="hit" onClick={() => {
          select(where, part && account.id);
          if (part) show(part);
          seek(tr(label));
        }}><span>{tr(label)}<small>{name(categories.find(([id]) => id === where)!)}</small></span></button>) : <p className="hint">{t('Nothing found')}</p> :
          categories.map(item => { const [id, Icon] = item; return <button key={id} title={name(item)} className={id === 'Servers' || id === 'About' ? 'apart' : undefined}
            aria-current={category === id ? 'page' : undefined} onClick={() => select(id)}><Icon/>{name(item)}</button>; })}
      </div></div>
    <div className={category === 'Usage' ? 'settings-panel wide' : 'settings-panel'} key={category + (server?.id ?? '')} ref={panel}>
      {category !== 'Usage' && !server && <h2>{name(categories.find(([id]) => id === category)!)}</h2>}
      {category === 'General' && <General {...p}/>}
      {category === 'Appearance' && <Appearance {...p}/>}
      {category === 'Conversation' && <Conversation {...p}/>}
      {category === 'Notifications' && <Notifications {...p}/>}
      {category === 'Shortcuts' && <ShortcutHelp desktop={host.desktop}/>}
      {category === 'Servers' && (server ? <ServerPage host={host} account={server} active={server.id === account.id} names={p.names} rename={p.rename}
        choose={() => p.choose(server)} back={() => select('Servers')} tab={tab} show={show} alerts={p.alerts} changeAlerts={p.changeAlerts}
        forget={id => { select('Servers'); p.forget(id); }}/> :
        <ServerList host={host} accounts={accounts} account={account} names={p.names} running={p.running}
          open={id => { show('General'); select('Servers', id); }} add={p.add} updates={() => p.navigate('Updates')}/>)}
      {category === 'Usage' && (client ? <Usage host={host} account={account} accounts={accounts} all={p.all} scope={p.scope} names={p.names} quota={p.quota}/> :
        <p className="hint">{tr('settingsConnectToInspectBroker')}</p>)}
      {category === 'Storage' && <>
        <DeviceStorage host={host} accounts={accounts} names={p.names}/>
        <Group><div className="setting"><Copy title={t('Local search history')}
          hint={t('Clear the search index and recent file shortcuts in this window. Keeps drafts and conversations.')}/>
          <button className="outline" disabled={p.historyEmpty} onClick={p.clearHistory}>{t('Clear local search history')}</button></div>
          <Go icon={<Monitor/>} title={t('Files on a server')} hint={t('Each server shows and cleans up its own files.')} open={() => select('Servers')}/></Group>
      </>}
      {category === 'About' && <>
        <Group><div className="setting"><Copy title={host.desktop ? t('cosyncing desktop preview') : 'cosyncing'}
          hint={host.desktop ? t('This preview app does not update itself yet. Servers are updated here.') : undefined}/></div>
          <Go icon={<SquareArrowUp/>} title={t('Update servers')} hint={t('Check and update your saved servers')} open={() => p.navigate('Updates')}/></Group>
        <Group><Toggle title={tr('settingsShowDebugViewsTitle')} hint={tr('settingsShowDebugViewsSubtitle')}
          checked={p.display.debug} change={debug => p.change({ debug })}/></Group>
      </>}
    </div>
  </div></section>;
}
