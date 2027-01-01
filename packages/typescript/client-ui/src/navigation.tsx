import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsUpDown, Layers, Monitor, Plus, RefreshCw, Search, Settings, SlidersHorizontal } from 'lucide-react';
import type { Roster } from '@cosyncing/broker-client';
import type { SessionInfo } from '@cosyncing/protocol';
import { errorText, project, sessionKey, withHistory, rosterLineage, type Account, type Host } from '@cosyncing/client-core';
import { formatMessage, t, tr } from './i18n';
import { SessionMark, StatusMark, filterRows, lastActive, ownSessions, sessionVisible, type Visibility } from './session-list';
import { Keys } from './keys';
import { useLens } from './glass';
import { Applied, FilterMenu, filtering, noFilters, reachesBack, span, type Criteria } from './filters';
import { useAnswers } from './common';
import { Group } from './fields';
import { identities } from './saved';
import { serverName, type Names } from './servers';

type OpenResult = (target: { account: Account; key: string; title: string }) => void;
type View = { host: Host; names: Names; reload(to: Account): Promise<void>; open: OpenResult; choose(to: Account): void; manage(id: string): void;
  locked: Set<string>; signIn(to: Account): void; background: boolean; ide: boolean };

function useServerHistory(host: Host, account: Account, enabled: boolean) {
  const { id } = account;
  const cache = useAnswers(account);
  const [roster, setRoster] = useState(cache.get('history') as Roster | undefined);
  const [error, fail] = useState('');
  const [pending, loading] = useState(false);
  const [revision, retry] = useState(0);
  // One scan serves the whole visit, also after the search or filter is cleared.
  const wanted = useRef(false);
  wanted.current ||= enabled;
  useEffect(() => {
    if (!wanted.current) return;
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
  }, [host, id, wanted.current, revision]);
  return { roster, pending, error, refresh: () => retry(n => n + 1) };
}

const order = ['needs-input', 'working', 'idle'];
function ServerSessions({ account, current, snapshot, unread, host, names, reload, open, choose, manage, locked, signIn, needle, searched, hidden, criteria, background, ide }: View & {
  account: Account; current: boolean; snapshot?: Roster | null; unread?: Set<string>; needle: string; searched: boolean; hidden: boolean; criteria: Criteria;
}) {
  const older = needle ? searched : reachesBack(criteria);
  const full = useServerHistory(host, account, older);
  const [loading, setLoading] = useState(false);
  const [limit, more] = useState(6);
  const pending = older ? full.pending : loading || snapshot === undefined;
  const history = older ? full.roster : undefined;
  const offline = snapshot === null;
  const refused = offline && locked.has(account.id);
  const shown = useMemo(() => withHistory(snapshot?.sessions ?? [], history?.sessions), [snapshot?.sessions, history]);
  function refresh() {
    if (older) return full.refresh();
    setLoading(true);
    void reload(account).finally(() => setLoading(false));
  }
  const results = useMemo(() => {
    const [start, end] = span(criteria);
    return [...rosterLineage(shown, hidden).values()].flatMap(({ session: s, status, parent, active }) => {
      const at = s.updatedAt ?? s.createdAt ?? 0;
      return (!criteria.status.length || criteria.status.includes(status)) && (!criteria.agent.length || criteria.agent.includes(s.tool)) &&
        at >= start && at < end && (parent && (active || needle) || sessionVisible(s, { hidden, background, ide })) &&
        (!needle || [s.title, s.id, s.tool, s.cwd, project(s)].some(term => term?.toLowerCase().includes(needle))) ? [{ s, status, at }] : [];
    }).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.at - a.at);
  }, [shown, hidden, background, ide, criteria, needle]);
  const count = useMemo(() => snapshot && countSessions(snapshot.sessions, { hidden, background, ide }), [snapshot, hidden, background, ide]);
  const name = serverName(account, names);
  const narrowed = !!needle || filtering(criteria);
  const next = Math.max(50, limit * 3);
  const now = Date.now();
  return <section className="server-sessions" aria-label={name}><header>
    <i className={offline ? 'off' : snapshot ? 'ok' : ''} role="img" aria-label={offline ? t('Offline') : snapshot ? t('Online') : t('Loading…')}/>
    <h3 className="truncate">{name}</h3>
    <small className="truncate" title={account.origin}>{refused ? <em>{t('Needs you to sign in')}</em> : offline ? <em>{t('Offline')}</em> : count && [count.running && tr('liveStateRunningCount', { count: count.running }),
      count.waiting && formatMessage('{count} waiting', { count: count.waiting }), !count.running && !count.waiting && tr('sessionRosterStatusIdle')].filter(Boolean).join(' · ')}</small>
    {narrowed && !!results.length && <small>{formatMessage('{count} found', { count: results.length.toLocaleString(document.documentElement.lang) })}</small>}
    {pending && <small role="status">{t('Loading…')}</small>}
    <span className="spacer"/>
    {refused && <button className="outline" onClick={() => signIn(account)}>{t('Sign in again')}</button>}
    {current ? <small>{t('In use')}</small> : <button className="outline" onClick={() => choose(account)}>{t('Switch')}</button>}
    <button title={t('Refresh')} disabled={pending} onClick={refresh}><RefreshCw/></button>
    <button title={t('Server settings')} onClick={() => manage(account.id)}><Settings/></button></header>
    {older && full.error && <p role="alert">{full.error} <button onClick={refresh}>{t('Retry')}</button></p>}
    {results.slice(0, limit).map(({ s, status, at }) => <button key={sessionKey(s)} className="session-entry" title={s.cwd}
      onClick={() => open({ account, key: sessionKey(s), title: s.title || s.id })}>
      <SessionMark tool={s.tool} status={status} unread={unread?.has(sessionKey(s))}/><strong className="truncate">{s.title || s.id}</strong><span className="truncate">{project(s)}</span>
      {lastActive(at || undefined, now) ?? <time/>}</button>)}
    {results.length > limit && <button className="more" onClick={() => more(next)}>
      {formatMessage('Show {count} more', { count: Math.min(results.length, next) - limit })}</button>}
    {!results.length && !pending && !offline && <p className="hint">{t(narrowed ? 'No matching sessions' : 'No sessions in the last seven days.')}</p>}
    {(history ?? snapshot)?.complete === false && !pending && <p className="hint">{t('Incomplete list')}</p>}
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
  const [criteria, apply] = useState(noFilters);
  const needle = query.trim().toLowerCase();
  const roster = (account: Account) => account.id === active ? recent : others.get(account.id);
  const { background, ide } = view;
  const rows = useMemo(() => accounts.flatMap(account => filterRows(rosterLineage(roster(account)?.sessions ?? [], hidden), { hidden, background, ide }, needle)),
    [accounts, active, recent, others, hidden, background, ide, needle]);
  return <section className="all-servers"><header className="page-title"><h2>{t('All servers')}</h2></header>
    <div className="finder"><div className="search"><Search/><input autoFocus aria-label={t('Search all servers')} type="search"
      placeholder={t('Search title, agent or project')} value={query} onChange={e => {
        search(e.target.value);
        if (e.target.value.trim()) setSearched(true);
      }}/></div>
      <FilterMenu rows={rows} partial={needle ? searched : reachesBack(criteria)} value={criteria} change={apply} hidden={{ value: hidden, change: include }} label={t('Filters')}/>
      <Applied value={criteria} change={apply}/></div>
    {accounts.map(account => <ServerSessions key={account.id} account={account} current={account.id === active} {...view}
      snapshot={roster(account)} unread={account.id === active ? unread : otherUnread.get(account.id)}
      needle={needle} searched={searched} hidden={hidden} criteria={criteria}/>)}
  </section>;
}
export function ShortcutHelp({ desktop }: { desktop: boolean }) {
  const [query, search] = useState('');
  const groups: [string, [string, string][]][] = [
    ['Go to', [
      ['Sessions', 'Ctrl 1'], ['Notifications', 'Ctrl 2'], ['Servers', 'Ctrl 3'], ['Settings', 'Ctrl 4 | Ctrl ,'],
      [tr('settingsTransfersTitle'), 'Ctrl 5'], ['Keyboard shortcuts', 'F1'], ['Back or forward', 'Alt ← | Alt →'],
      [tr('brokerGateSwitchServer'), 'Ctrl Shift 1…9'], ['Next pending decision', 'Alt N'],
    ]],
    ['Find', [
      ['Switch session or file', 'Ctrl P'], ['Command palette', 'Ctrl Shift P'], ['Find in session', desktop ? 'Ctrl F' : 'Ctrl Alt F'],
      ['Search session list', '/ | Ctrl Shift F'], ['Refresh sessions', 'F5 | Ctrl R'],
    ]],
    ['Conversation', [
      ['New session', desktop ? 'Ctrl N | Ctrl T' : 'Ctrl Alt N'], ['Focus composer', 'Ctrl K'],
      ['Send a prompt', desktop ? 'Ctrl Enter' : 'Enter'], ['New line', desktop ? 'Enter' : 'Shift Enter'], ['Stop', 'Esc'],
      ['Previous or next user message', 'Alt ↑ | Alt ↓'], ['Choose an option', '1…9'], ['Send answers', 'Enter'],
    ]],
    ['Tabs and panes', [
      ['Previous or next tab', '[ | ]'], ['First eight tabs', '1…8'], ['Last tab', '9'], ['Close selected tabs', desktop ? 'Ctrl W' : 'Ctrl Alt W'],
      ['Select tabs', 'Ctrl Click | Shift Click'], ['Split right', 'Ctrl \\'], ['Split down', 'Ctrl Shift \\'], ['Next pane', 'F6'],
      ...(desktop ? [['Move to new window', 'Ctrl Shift N'] as [string, string]] : []),
    ]],
    ['View', [
      ['Toggle sidebar', 'Ctrl B'],
      ...(desktop ? [['Zoom in or out', 'Ctrl + | Ctrl −'], ['Reset zoom', 'Ctrl 0'], ['Zoom', 'Ctrl Wheel']] as [string, string][] : []),
    ]],
    [tr('settingsTransfersTitle'), [
      ['Select all', 'Ctrl A'], ['Invert selection', 'Ctrl I'], ['Cancel selection', 'Delete'], ['Clear search or selection', 'Esc'],
    ]],
  ];
  const needle = query.trim().toLowerCase().replace(/\+(?=.)/g, ' ');
  const found = groups.map(([group, entries]) => [group, entries.filter(([label, keys]) =>
    (t(label) + ' ' + keys + ' ' + label).toLowerCase().includes(needle))] as const).filter(([, entries]) => entries.length);
  return <><div className="search shortcut-search"><Search/><input type="search" aria-label={t('Search shortcuts')} placeholder={t('Search by action or key')}
      value={query} onChange={e => search(e.target.value)}/></div>
    <div className="shortcuts">{found.map(([group, entries]) => <Group key={group} title={t(group)}>
      {entries.map(([label, keys]) => <div className="binding" key={label}><span>{t(label)}</span><Keys of={keys} wide/></div>)}
    </Group>)}</div>
    {!found.length ? <p className="hint">{t('No matching shortcuts')}</p> : <p className="hint">{t('Keys without a modifier work while you are not typing.')}</p>}</>;
}

export function serverShortcut(index: number) {
  return index < 9 ? 'Ctrl Shift ' + (index + 1) : '';
}

export function countSessions(rows: SessionInfo[], visibility: Visibility) {
  let running = 0, waiting = 0;
  for (const n of ownSessions(rosterLineage(rows, visibility.hidden), visibility)) {
    if (n.status === 'working') running++;
    if (n.status === 'needs-input') waiting++;
  }
  return { running, waiting };
}
export function ServerSwitcher({ accounts, account, names, sessions, others, locked, choose, all, add, manage, hidden, background, ide }: Visibility & {
  accounts: Account[]; account: Account; names: Names; sessions?: SessionInfo[] | null; others: Map<string, Roster | null>; locked: Set<string>;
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
  useLens(menu, open);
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
            {!count ? t(count !== null ? 'Loading…' : locked.has(to.id) ? 'Sign in again' : 'Offline') : <>
              {count.running ? tr('liveStateRunningCount', { count: count.running }) : !count.waiting && tr('sessionRosterStatusIdle')}
              {!!count.waiting && <>{!!count.running && ' · '}<em>{formatMessage('{count} waiting', { count: count.waiting })}</em></>}
            </>}
          </small></span>
          {i < 9 && <Keys of={serverShortcut(i)}/>}
        </button>;
      })}
      <button role="menuitem" tabIndex={-1} onClick={all}><Layers/>{tr('serverScopeAll')}</button>
      <button role="menuitem" tabIndex={-1} onClick={add}><Plus/>{tr('serversAddTitle')}</button>
      <button role="menuitem" tabIndex={-1} onClick={manage}><SlidersHorizontal/>{tr('workspaceServerManage')}</button>
    </div>}
  </>;
}
