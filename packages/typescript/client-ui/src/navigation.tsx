import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsUpDown, Layers, Monitor, Plus, RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { Roster } from '@cosyncing/broker-client';
import type { SessionInfo } from '@cosyncing/protocol';
import { errorText, project, sessionKey, withHistory, rosterLineage, type Account, type Host } from '@cosyncing/client-core';
import { formatMessage, t, tr } from './i18n';
import { AgentMark, StatusMark, ownSessions, sessionVisible, VirtualRows, type Visibility } from './session-list';
import { useAnswers } from './common';
import { Group } from './fields';
import { identities } from './saved';
import { serverName, type Names } from './servers';

type OpenResult = (target: { account: Account; key: string; title: string }) => void;
type View = { host: Host; reload(to: Account): Promise<void>; open: OpenResult; background: boolean; ide: boolean; scale: number };

function useServerHistory(host: Host, account: Account, enabled: boolean) {
  const { id } = account;
  const cache = useAnswers(account);
  const [roster, setRoster] = useState(cache.get('history') as Roster | undefined);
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
        const result = await host.client(id).request('roster', { window: 'all', refresh: true });
        if (current && result) {
          cache.set('history', { sessions: identities(result.sessions) });
          setRoster(result);
        }
      } catch (e) {
        if (current) fail(errorText(e));
      } finally { if (current) loading(false); }
    }
    void read();
    return () => { current = false; };
  }, [host, id, enabled, revision]);
  return { roster, pending, error, refresh: () => retry(n => n + 1) };
}

function ServerResults({ account, snapshot, unread, host, reload, open, needle, searched, hidden, status, background, ide, scale }: View & {
  account: Account; snapshot?: Roster | null; unread?: Set<string>; needle: string; searched: boolean; hidden: boolean; status: string;
}) {
  const full = useServerHistory(host, account, searched);
  const [loading, setLoading] = useState(false);
  const pending = needle ? full.pending : loading || snapshot === undefined;
  const error = needle ? full.error : snapshot === null && t('Offline');
  const history = needle ? full.roster : undefined;
  const shown = useMemo(() => withHistory(snapshot?.sessions ?? [], history?.sessions), [snapshot?.sessions, history]);
  function refresh() {
    if (needle) return full.refresh();
    setLoading(true);
    void reload(account).finally(() => setLoading(false));
  }
  const results = useMemo(() => [...rosterLineage(shown, hidden).values()]
    .filter(n => (!status || n.status === status) &&
      (n.parent && (n.active || needle) || sessionVisible(n.session, { hidden, background, ide })))
    .map(n => n.status === n.session.status ? n.session : { ...n.session, status: n.status })
    .filter(s => !needle || [s.title, s.id, s.tool, s.cwd, project(s)].some(term => term?.toLowerCase().includes(needle))),
    [shown, hidden, background, ide, status, needle]);
  return <section><h3>{account.origin}</h3>
    <div className="bar"><small>{results.length} / {shown.length} {(history ?? snapshot)?.complete === false && ' · ' + t('Incomplete list')}</small>
      {pending && <small role="status">{t('Loading…')}</small>}
      <button title={t('Refresh')} disabled={pending} onClick={refresh}><RefreshCw/></button></div>
    {error && <div role="alert">{error} <button onClick={refresh}>{t('Retry')}</button></div>}
    <VirtualRows<SessionInfo> className="server-results" label={account.origin} rows={results} rowKey={sessionKey}
      estimate={27 + Math.ceil(scale * 1.35)} scale={scale} filter={JSON.stringify([needle, status, hidden])}>
      {s => <button className="overview-row" onClick={() => open({ account, key: sessionKey(s), title: s.title || s.id })}>
        <AgentMark tool={s.tool}/><span className="truncate">{s.title || s.id}</span>
        <StatusMark status={s.status} unread={unread?.has(sessionKey(s))}/><small>{project(s)}</small></button>}
    </VirtualRows>
  </section>;
}

export function AllServers({ accounts, active, recent, others, unread, otherUnread, ...view }: View & {
  accounts: Account[]; active: string; recent: Roster | null; others: Map<string, Roster | null>;
  unread: Set<string>; otherUnread: Map<string, Set<string>>;
}) {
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
      snapshot={account.id === active ? recent : others.get(account.id)} unread={account.id === active ? unread : otherUnread.get(account.id)}
      needle={needle} searched={searched} hidden={hidden} status={status}/>)}
  </section>;
}
export function ShortcutHelp({ desktop }: { desktop: boolean }) {
  const groups = [
    ['Navigation', [
      ['Sessions, notifications, servers, settings, transfers', 'Ctrl 1…5'],
      [tr('brokerGateSwitchServer'), serverShortcut(0) + '…9'],
      ['Refresh sessions', 'F5 / Ctrl R'], ['Search session list', 'Ctrl Shift F / /'],
      ['Find in session', desktop ? 'Ctrl F' : 'Ctrl Alt F'], ['Focus composer', 'Ctrl K'],
      ['Switch session or file', 'Ctrl P'], ['Command palette', 'Ctrl Shift P'], ['Next pending decision', 'Alt N'],
      ['Back or forward', 'Alt ← / →'], ['Keyboard shortcuts', 'F1'],
    ]],
    ['Workspace', [
      ['New session', desktop ? 'Ctrl T' : 'Ctrl Alt N'], ['Close selected tabs', desktop ? 'Ctrl W' : 'Ctrl Alt W'],
      ['First eight tabs, last tab', '1…8, 9'], ['Previous or next tab', '[ / ]'],
      ['Split right', 'Ctrl \\'], ['Split down', 'Ctrl Shift \\'], ['Next pane', 'F6'],
      ...(desktop ? [['Move to new window', 'Ctrl Shift N'] as const] : []),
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
  return <><p className="hint">{t('Use ⌘ on macOS. Single-key navigation pauses while typing.')}</p>
    {groups.map(([group, entries]) => <Group key={group} title={t(group)}>
      {entries.map(([label, keys]) => <div className="binding" key={label}><span>{t(label)}</span><kbd>{keys}</kbd></div>)}
    </Group>)}</>;
}

export function serverShortcut(index: number) {
  return index < 9 ? (/Mac/.test(navigator.platform) ? '⌘ ⇧ ' : 'Ctrl ⇧ ') + (index + 1) : '';
}

export function countSessions(rows: SessionInfo[], visibility: Visibility) {
  let running = 0, waiting = 0;
  for (const n of ownSessions(rosterLineage(rows, visibility.hidden), visibility)) {
    if (n.status === 'working') running++;
    if (n.status === 'needs-input') waiting++;
  }
  return { running, waiting };
}
export function ServerSwitcher({ accounts, account, names, sessions, others, choose, all, add, manage, hidden, background, ide }: Visibility & {
  accounts: Account[]; account: Account; names: Names; sessions?: SessionInfo[] | null; others: Map<string, Roster | null>;
  choose(to: Account): void; all(): void; add(): void; manage(): void;
}) {
  const [open, show] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const counts = useMemo(() => accounts.map(a => {
    const other = others.get(a.id);
    const rows = a.id === account.id ? sessions : other && other.sessions;
    return rows && countSessions(rows, { hidden, background, ide });
  }), [accounts, account, sessions, others, hidden, background, ide]);
  const waiting = counts.some((c, i) => accounts[i]?.id !== account.id && c?.waiting);
  function close() {
    show(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus();
    function outside(e: PointerEvent) {
      if (!menu.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) close();
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <>
    <button ref={trigger} title={account.origin} aria-haspopup="menu" aria-expanded={open} onClick={() => show(!open)}
      onKeyDown={e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); show(true); } }}>
      <Monitor/><span className="truncate">{serverName(account, names)}</span>
      {waiting && <StatusMark status="needs-input" title={t('Another server needs input')}/>}<ChevronsUpDown/>
    </button>
    {open && <div className="server-menu" role="menu" aria-label={t('Servers')} ref={menu}
      onClick={e => { if ((e.target as Element).closest('button')) close(); }}
      onKeyDown={e => {
        if (e.key === 'Tab') { close(); return; }
        const items = [...e.currentTarget.querySelectorAll('button')];
        const i = items.indexOf(e.target as HTMLButtonElement);
        if (e.key === 'Escape') close();
        else if (e.key === 'Home') items[0]?.focus();
        else if (e.key === 'End') items.at(-1)?.focus();
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}>
      <small>{t('Servers')}</small>
      {accounts.map((to, i) => {
        const count = counts[i];
        return <button role="menuitemradio" key={to.id} aria-checked={to.id === account.id} tabIndex={-1}
          title={to.origin} onClick={() => {
            choose(to);
            if (to.id !== account.id) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.server > [aria-haspopup=menu]')?.focus());
          }}>
          <i className={count ? 'ok' : 'off'} role="img" aria-label={count ? t('Online') : count === null ? t('Offline') : t('Loading…')}/>
          <span><strong className="truncate">{serverName(to, names)}</strong><small>
            {!count ? count === null ? t('Offline') : t('Loading…') : <>
              {count.running ? tr('liveStateRunningCount', { count: count.running }) : !count.waiting && tr('sessionRosterStatusIdle')}
              {!!count.waiting && <>{!!count.running && ' · '}<em>{formatMessage('{count} waiting', { count: count.waiting })}</em></>}
            </>}
          </small></span>
          {i < 9 && <kbd>{serverShortcut(i)}</kbd>}
        </button>;
      })}
      <button role="menuitem" tabIndex={-1} onClick={all}><Layers/>{tr('serverScopeAll')}</button>
      <button role="menuitem" tabIndex={-1} onClick={add}><Plus/>{tr('serversAddTitle')}</button>
      <button role="menuitem" tabIndex={-1} onClick={manage}><SlidersHorizontal/>{tr('workspaceServerManage')}</button>
    </div>}
  </>;
}
