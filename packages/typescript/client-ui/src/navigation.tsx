import { useState } from 'react';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { project, sessionKey, type Account, type Host } from '@cosyncing/client-core';
import { Resource } from './common';
import { t } from './i18n';

export function AllServers({ accounts, host, open }: {
  accounts: Account[]; host: Host; open: (target: { account: Account; key: string }) => void;
}) {
  const [query, search] = useState('');
  const [hidden, include] = useState(false);
  const [status, filter] = useState('');
  const needle = query.trim().toLowerCase();
  return <section><div className="search"><input autoFocus aria-label={t('Search all servers')} type="search"
    placeholder={t('Search title, agent or project')} value={query} onChange={e => search(e.target.value)}/>
    <select aria-label={t('Session status')} value={status} onChange={e => filter(e.target.value)}>
      <option value="">{t('All statuses')}</option><option value="needs-input">{t('Waiting for you')}</option>
      <option value="working">{t('Working')}</option><option value="idle">{t('Idle')}</option>
    </select></div>
    <label><input type="checkbox" checked={hidden} onChange={e => include(e.target.checked)}/>{t('Include hidden sessions')}</label>
    {accounts.map(account => <section key={account.id}><h3>{account.origin}</h3>
      <Resource key={needle ? 'all' : '7d'} query={() => host.client(account.id).request('roster',
        { window: needle ? 'all' : '7d', refresh: !!needle })}>{(result, refresh) => {
        if (!result) return null;
        const { sessions, complete } = result;
        const results = sessions.filter(s => (hidden || !(s.appHidden || s.appHiddenByAncestor)) &&
          (!status || s.status === status) &&
          [s.title, s.id, s.tool, s.cwd, project(s)].some(term => term?.toLowerCase().includes(needle)));
        return <>
          <div className="bar"><small>{results.length} / {sessions.length} {complete === false && ' · ' + t('Incomplete list')}</small>
            <button title={t('Refresh')} onClick={refresh}><RefreshCw/></button></div>
          {results.map(s => <button key={sessionKey(s)} className="overview-row"
            onClick={() => open({ account, key: sessionKey(s) })}>
            <i className={s.status}/><span className="truncate">{s.title || s.id}</span>
            <small>{project(s)} · {s.tool}</small><ArrowRight/></button>)}
        </>;
      }}</Resource></section>)}
  </section>;
}
export function ShortcutHelp({ desktop }: { desktop: boolean }) {
  const groups = [
    ['Navigation', [
      ['Sessions, notifications, servers, settings, transfers', 'Ctrl 1…5'],
      ['Refresh sessions', 'F5 / Ctrl R'], ['Search session list', 'Ctrl Shift F / /'],
      ['Find in session', desktop ? 'Ctrl F' : 'Ctrl Alt F'], ['Focus composer', 'Ctrl K'],
      ['Switch session or file', 'Ctrl P'], ['Command palette', 'Ctrl Shift P'], ['Next pending decision', 'Alt N'],
      ['Back or forward', 'Alt ← / →'], ['Keyboard shortcuts', 'F1'],
    ]],
    ['Workspace', [
      ['New session', desktop ? 'Ctrl T' : 'Ctrl Alt N'], ['Close selected tabs', desktop ? 'Ctrl W' : 'Ctrl Alt W'],
      ['First eight tabs, last tab', '1…8, 9'], ['Previous or next tab', '[ / ]'],
      ['Toggle sidebar', 'Ctrl B'], ['Select tabs', 'Ctrl or Shift + click'],
      ['Text size and reset', 'Ctrl + / − / 0'], ['Zoom', 'Ctrl + wheel'],
    ]],
    ['Conversation', [
      ['Send a prompt', desktop ? 'Ctrl Enter' : 'Enter'], ['New line', desktop ? 'Enter' : 'Shift Enter'],
      ['Choose an option', '1…9'], ['Send answers', 'Enter'],
    ]],
    ['Transfers', [
      ['Select all', 'Ctrl A'], ['Invert selection', 'Ctrl I'], ['Cancel selection', 'Delete'], ['Clear search or selection', 'Esc'],
    ]],
  ] as const;
  return <><h2>{t('Keyboard shortcuts')}</h2><p>{t('Use ⌘ on macOS. Single-key navigation pauses while typing.')}</p>
    {groups.map(([group, entries]) => <section key={group}><h3>{t(group)}</h3>
      {entries.map(([label, keys]) => <div className="binding bar" key={label}><span>{t(label)}</span><kbd>{keys}</kbd></div>)}
    </section>)}</>;
}
