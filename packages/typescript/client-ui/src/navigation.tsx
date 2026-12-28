import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { Roster } from '@cosyncing/broker-client';
import type { SessionInfo } from '@cosyncing/protocol';
import { errorText, project, sessionKey, type Account, type Host } from '@cosyncing/client-core';
import { t, tr } from './i18n';
import { AgentMark, sessionVisible, VirtualRows } from './session-list';

type OpenResult = (target: { account: Account; key: string; title: string }) => void;
type View = { host: Host; open: OpenResult; background: boolean; ide: boolean; scale: number };

function useServerRoster(host: Host, id: string, window: '7d' | 'all', enabled: boolean) {
  const [roster, setRoster] = useState<Roster>();
  const [error, fail] = useState('');
  const [pending, loading] = useState(false);
  const [revision, retry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    async function read() {
      loading(true);
      fail('');
      try {
        const result = await host.client(id).request('roster', { window, refresh: window === 'all' || revision > 0 });
        if (current && result) setRoster(result);
      } catch (e) {
        if (current) fail(errorText(e));
      } finally { if (current) loading(false); }
    }
    void read();
    return () => { current = false; };
  }, [host, id, window, enabled, revision]);
  return { roster, pending, error, refresh: () => retry(n => n + 1) };
}

function ServerResults({ account, host, open, needle, searched, hidden, status, background, ide, scale }: View & {
  account: Account; needle: string; searched: boolean; hidden: boolean; status: string;
}) {
  const recent = useServerRoster(host, account.id, '7d', true);
  const full = useServerRoster(host, account.id, 'all', searched);
  const { roster, pending, error, refresh } = needle ? full : recent;
  const shown = roster ?? recent.roster;
  const results = useMemo(() => shown?.sessions.filter(s => sessionVisible(s, { hidden, background, ide }) &&
    (!status || s.status === status) &&
    (!needle || [s.title, s.id, s.tool, s.cwd, project(s)].some(term => term?.toLowerCase().includes(needle)))) ?? [],
    [shown, hidden, background, ide, status, needle]);
  return <section><h3>{account.origin}</h3>
    <div className="bar"><small>{results.length} / {shown?.sessions.length ?? 0} {shown?.complete === false && ' · ' + t('Incomplete list')}</small>
      {pending && <small role="status">{t('Loading…')}</small>}
      <button title={t('Refresh')} disabled={pending} onClick={refresh}><RefreshCw/></button></div>
    {error && <div role="alert">{error} <button onClick={refresh}>{t('Retry')}</button></div>}
    <VirtualRows<SessionInfo> className="server-results" label={account.origin} rows={results} rowKey={sessionKey}
      estimate={27 + Math.ceil(scale * 1.35)} scale={scale} filter={JSON.stringify([needle, status, hidden])}>
      {s => <button className="overview-row" onClick={() => open({ account, key: sessionKey(s), title: s.title || s.id })}>
        <AgentMark tool={s.tool}/><span className="truncate">{s.title || s.id}</span>
        {s.status !== 'idle' && <i className={s.status}/>}<small>{project(s)}</small></button>}
    </VirtualRows>
  </section>;
}

export function AllServers({ accounts, ...view }: View & { accounts: Account[] }) {
  const [query, search] = useState('');
  // Start each full scan once per visit. Clearing the input changes the
  // displayed range without discarding a pending or completed scan.
  const [searched, setSearched] = useState(false);
  const [hidden, include] = useState(false);
  const [status, filter] = useState('');
  const needle = query.trim().toLowerCase();
  return <section><div className="search"><input autoFocus aria-label={t('Search all servers')} type="search"
    placeholder={t('Search title, agent or project')} value={query} onChange={e => {
      search(e.target.value);
      if (e.target.value.trim()) setSearched(true);
    }}/>
    <select aria-label={t('Session status')} value={status} onChange={e => filter(e.target.value)}>
      <option value="">{t('All statuses')}</option><option value="needs-input">{t('Waiting for you')}</option>
      <option value="working">{t('Working')}</option><option value="idle">{t('Idle')}</option>
    </select></div>
    <label><input type="checkbox" checked={hidden} onChange={e => include(e.target.checked)}/>{t('Include hidden sessions')}</label>
    {accounts.map(account => <ServerResults key={account.id} account={account} {...view}
      needle={needle} searched={searched} hidden={hidden} status={status}/>)}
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
      ['Stop', 'Esc'], ['Choose an option', '1…9'], ['Send answers', 'Enter'],
    ]],
    ['Transfers', [
      ['Select all', 'Ctrl A'], ['Invert selection', 'Ctrl I'], ['Cancel selection', 'Delete'], ['Clear search or selection', 'Esc'],
    ]],
  ] as const;
  return <><h2>{tr('keyboardShortcutsTitle')}</h2><p>{t('Use ⌘ on macOS. Single-key navigation pauses while typing.')}</p>
    {groups.map(([group, entries]) => <section key={group}><h3>{t(group)}</h3>
      {entries.map(([label, keys]) => <div className="binding bar" key={label}><span>{t(label)}</span><kbd>{keys}</kbd></div>)}
    </section>)}</>;
}
