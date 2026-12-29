import { language, t, tr } from './i18n';
import { Count } from './counts';
import { Component, useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, Bell, CalendarClock, Command, Files as FilesIcon, Folder, GitCompare, LayoutPanelLeft, MessageSquare, Monitor, MoreHorizontal,
  PanelLeft, PanelsTopLeft, Plus, RefreshCw, Search, Settings, SlidersHorizontal, SquarePen, Terminal, X } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import type { Attach, Roster } from '@cosyncing/broker-client';
import { type Account, type Host, type Row, Conversation, sessionKey, project, errorText, newId, withHistory, rosterLineage, rosterChanges, applyRosterChanges } from '@cosyncing/client-core';
import { Dialog, Busy, Splitter, load, save, useSaved, forgetSettings } from './common';
import { Panel, Files, Changes, Diagnostics, SessionActions, TerminalOutput, type Attachment } from './panels';
import { Composer, Transcript, type Mode } from './conversation';
import { LiveBand } from './live-band';
import { forgetFiles } from './uploads';
import { Transfers, useTransfers } from './transfers';
import { Playback, stopReading } from './voice';
import { Updates } from './updates';
import { Addresses } from './routes';
import { AlertFeed, quotaSelection, useAlerts, useDisplay } from './preferences';
import { serverName, useNames } from './servers';
import { AllServers, ShortcutHelp, ServerSwitcher, serverShortcut } from './navigation';
import { useReports, type Reading } from './reports';
import { Overview } from './overview';
import { Preferences, type Category } from './settings';
import { SessionList, groupRoster, noFilters, RosterFilters, StatusMark, unreadCompletions } from './session-list';
import { Servers, Palette, Launch, SearchHistory, Schedules, Inbox, type Notice, type Action } from './tools';

type Page = 'Overview' | 'Notifications' | 'Scheduled sends' | 'Settings' | 'Transfers' | 'Updates' |
  'Keyboard shortcuts' | 'All servers';
type Pop = 'Commands' | 'Switch session' | 'Find' | 'Search' | 'New' | 'Schedule' | 'Schedule new' | 'Rename' | 'Save layout';
type Side = 'Files' | 'Changes' | 'Diagnostics' | 'Terminal' | 'Status';
type Layout = { name: string; tabs: string[]; titles?: Record<string, string>; active: string; sidebar: number; width: number; collapsed: boolean;
  side?: Side; bounds?: import('@cosyncing/client-core').Bounds; file?: string };
const empty: Layout = { name: '', tabs: [], active: '', sidebar: 258, width: 402, collapsed: false };
type Destination = { account: Account; key: string; row?: string; title?: string };
type Target = Destination | { account: Account; page: Page; category?: Category };
function deviceId(id: string) {
  const key = id + ':client';
  const existing = load<string>(key, '');
  if (existing) return existing;
  const value = newId();
  save(key, value);
  return value;
}
function initialWindow(): [string, string] | undefined {
  try {
    const target = JSON.parse(decodeURIComponent(location.hash.slice(1)));
    if (Array.isArray(target) && target.length === 2 &&
        typeof target[0] === 'string' && typeof target[1] === 'string') {
      const ref = JSON.parse(target[1]);
      if (Array.isArray(ref) && ref.length === 2 && ref.every(s => typeof s === 'string' && !!s)) {
        return [target[0], target[1]];
      }
    }
  } catch { /* Standard workspace */ }
}
const initial = location.protocol === 'file:' ? initialWindow() : undefined;
// One faulty message must not take the whole window with it.
class Guard extends Component<{ children: ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};
  static getDerivedStateFromError(error: unknown) { return { error }; }
  override render() {
    return this.state.error ? <div className="empty problem" role="alert"><strong>{t('This view could not be shown.')}</strong>
      <p>{errorText(this.state.error)}</p><button className="outline" onClick={() => this.setState({ error: undefined })}>{t('Retry')}</button></div> :
      this.props.children;
  }
}
export function mount(host: Host) {
  createRoot(document.getElementById('root')!).render(<App host={host}/>);
}
function App({ host }: { host: Host }) {
  const [reports] = useState(() => new Map<string, Reading>());
  const [rosters] = useState(() => new Map<string, Roster>());
  const [accounts, list] = useState<Account[]>();
  const [active, pick] = useState(initial?.[0] ?? load('active', ''));
  const [adding, show] = useState<{ renew?: Account }>();
  const [destination, target] = useState<Target>();
  const [epoch, reload] = useState(0);
  const [error, fail] = useState('');
  useEffect(() => {
    void host.list().then(accounts => {
      list(accounts);
      if (!host.desktop || initial) return;
      // Temporary profiles can share drafts with detached windows until the
      // last process exits. Reap only profiles the native host no longer owns.
      const stale = new Set(Object.keys(localStorage).map(key => /^cosy:(temporary-[a-f0-9-]+):/.exec(key)?.[1]));
      for (const id of stale) if (id && !accounts.some(account => account.id === id)) {
        void forgetFiles(id).then(() => forgetSettings(id), () => {
          alert(t('Some temporary attachments could not be cleared. Check local storage.'));
        });
      }
    }, err => fail(errorText(err)));
  }, []);
  const account = accounts?.find(a => a.id === active) ?? (initial ? undefined : accounts?.[0]);
  const choose = (a: Account, next?: Target) => {
    if (adding?.renew) reports.delete(a.id);
    target(next);
    list(prev => prev?.some(x => x.id === a.id) ? prev : [...(prev ?? []), a]);
    pick(a.id);
    if (!initial && !a.id.startsWith('memory-')) save('active', a.id);
    reload(n => n + 1);
    show(undefined);
  };
  async function forget(id: string) {
    const cleanup = forgetFiles(id).catch(() => false);
    rosters.delete(id);
    reports.delete(id);
    forgetSettings(id);
    await host.remove(id);
    list(await host.list());
    if (await cleanup === false) alert(t('Server removed. Local attachment cleanup failed. Clear application storage before sharing this device.'));
  }
  if (error) return <p role="alert">{error}</p>;
  if (!accounts) return <Busy/>;
  if (!account) return <Servers host={host} choose={choose}/>;
  return <><div className="workspace"><Workspace reports={reports} rosters={rosters} key={account.id + ':' + epoch} account={account} host={host} accounts={accounts}
    choose={(to, next) => choose(to, next)} destination={destination} servers={renew => show({ renew })}
    forget={id => void forget(id).catch(e => fail(errorText(e)))}/></div>
    {adding && <Servers host={host} renew={adding.renew} choose={choose} close={() => show(undefined)}/>}</>;
}
// The broker names the rows an app may join as a second writer. Claude keeps
// that fact in its terminal-sync state when a reader is already attached.
function offersLive(s?: SessionInfo) {
  const sync = s?.control?.terminalSync;
  return s?.attachMode === 'live' || s?.tool === 'claude' && !!sync?.supported && !!sync.active && sync.input !== 'answer-only';
}
function Workspace({ host, reports, rosters, account, servers, accounts, choose, forget, destination }: {
  host: Host; reports: Map<string, Reading>; rosters: Map<string, Roster>; account: Account; servers: (renew?: Account) => void; accounts: Account[];
  choose: (account: Account, to?: Target) => void; forget(id: string): void; destination?: Target;
}) {
  const { id } = account;
  const client = useMemo(() => host.client(id), [host, id]);
  const detached = initial?.[0] === id ? initial[1] : '';
  const transfers = useTransfers(client, id, detached || 'main');
  const [layout, update] = useSaved<Layout>(id + (detached ? ':window:' + detached : ':layout'),
    detached ? { ...empty, tabs: [detached], active: detached, collapsed: true } : empty);
  const [layouts, setLayouts] = useSaved<Layout[]>(id + ':saved', []);
  const [display, change] = useDisplay();
  const { scale, density, background, ide } = display;
  const [locale, setLocale] = useState(language);
  const [filters, setFilters] = useSaved<Record<string, Mode>>(id + ':filters', {});
  const { names, rename, learn } = useNames(accounts);
  const [clientId] = useState(() => deviceId(id));
  // Answers in a row that arrived before every agent had reported.
  const [partial, setPartial] = useState(0);
  const complete = !partial;
  const [sessions, setSessions] = useState<SessionInfo[]>(() => rosters.get(id)?.sessions ?? []);
  const recentTag = useRef(rosters.get(id)?.etag);
  const [baseline, setBaseline] = useState<Roster>();
  const [reachable, setReachable] = useState<boolean>();
  const cursor = useRef<number>(undefined);
  const live = useRef(false);
  const unsupported = useRef(false);
  const [full, setFull] = useState<Roster>();
  const [older, showOlder] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState('');
  const fullRequest = useRef(0);
  const [events, setEvents] = useState<AttentionEventView[]>([]);
  const [alerts, changeAlerts] = useAlerts();
  const [owner, own] = useState(false);
  const [routing, manage] = useState<Account>();
  const [clearing, clear] = useState<Notice[]>([]);
  const [all, setAll] = useSaved('allServers', false);
  const [revision, rescan] = useState(0);
  const feeds = useRef(new Map<string, AlertFeed>());
  const clickEvent = useRef<(e: AttentionEventView, from: Account) => void>(() => {});
  const [latency, setLatency] = useState(0);
  const [loading, pending] = useState(true);
  const [authorized, authorize] = useState(false);
  const [error, fail] = useState('');
  const [pop, modal] = useState<Pop>();
  const [directory, prefill] = useState<string>();
  function launch(path?: string) {
    prefill(path);
    modal('New');
  }
  const [page, visit] = useState<Page>();
  const [category, selectCategory] = useState<Category>('Display');
  const [filter, search] = useState('');
  const [refining, refine] = useState(false);
  const [criteria, apply] = useState(noFilters);
  const filtered = !!(criteria.status || criteria.agent || criteria.today);
  const [showHidden, hidden] = useSaved(id + ':hidden', false);
  const [folded, fold] = useState<string[]>([]);
  const [jump, locate] = useState<{ key: string; text?: string }>();
  const [quoted, addQuote] = useState<{ text: string }>();
  const [file, inspect] = useState<string>();
  const [delivered, view] = useState<Attachment>();
  const [intent, attach] = useState<Attach>();
  const [undo, backup] = useState<Layout>();
  const [selected, select] = useState<string[]>([]);
  const [narrow, resize] = useState(window.innerWidth < 810);
  const [drawer, toggle] = useState(false);
  const { active, tabs, side } = layout;
  const home = page === 'Overview' || !page && !active;
  const multi = accounts.length > 1;
  const aggregate = all && multi;
  useReports(host, accounts, reports, home && (authorized || multi) || authorized && page === 'Settings' && category === 'Agents', revision);
  const previousRoute = useRef('');
  const restoringRoute = useRef(false);
  const cache = useRef(new Map<string, { title: string; rows: Row[] }>());
  const [recent, remember] = useState<{ path: string; key: string }[]>([]);
  const searchBox = useRef<HTMLInputElement>(null);
  const expanded = older || !!filter.trim() || (searching && (pop === 'Switch session' || pop === 'Commands'));
  const byKey = useMemo(() => new Map(sessions.map(s => [sessionKey(s), s])), [sessions]);
  // Retain names for open tabs and back/forward navigation after search
  // closes. Fresh seven-day rows always take precedence over a past scan.
  const allByKey = useMemo(() => new Map(full?.sessions.map(s => [sessionKey(s), s])), [full]);
  const activeSession = byKey.get(active) ?? allByKey.get(active);
  const listed = useMemo(() => withHistory(sessions, expanded ? full?.sessions : undefined), [sessions, expanded, full]);
  // Keep the last few conversations, so returning to a tab shows it at once
  // while the stream reconnects. Only the visible one holds a connection.
  const pool = useRef(new Map<string, Conversation>());
  const conversation = useMemo(() => {
    const [tool, session] = active ? JSON.parse(active) : ['', ''];
    const found = pool.current.get(active) ?? new Conversation(client, { tool, id: session });
    pool.current.delete(active);
    pool.current.set(active, found);
    if (pool.current.size > 6) pool.current.delete(pool.current.keys().next().value!);
    return found;
  }, [active, client]);
  const state = useSyncExternalStore(conversation.subscribe, conversation.snapshot);
  const searchWindow = state.findPage ?? state;
  const delivery = delivered && state.rows.find(({ message }) =>
    message.type === 'file-artifact' && message.artifactKey === delivered.artifactKey &&
    message.name === delivered.name)?.message as Attachment | undefined;
  const session = state.session?.info ?? activeSession;
  // Persist only the open tabs' labels. A restored inactive tab may be
  // outside the recent window and will have no live stream to supply one.
  const titles = useMemo(() => {
    const names: Record<string, string> = {};
    for (const key of tabs) {
      const row = byKey.get(key) ?? allByKey.get(key);
      const title = (key === active && session?.title) || row?.title || layout.titles?.[key] || row?.id;
      if (title) names[key] = title;
    }
    return names;
  }, [tabs, active, session?.title, byKey, allByKey, layout.titles]);
  useEffect(() => {
    if (Object.keys(titles).length === Object.keys(layout.titles ?? {}).length &&
        tabs.every(key => titles[key] === layout.titles?.[key])) return;
    update(current => current.tabs === tabs ? { ...current, titles } : current);
  }, [titles, tabs, layout.titles]);
  const actionsAllowed = state.compatible && state.session?.authority?.canMutate;
  const ready = !!active && !!session;
  const closing = useRef(false);
  const inFlight = useRef<symbol>(undefined);
  const looking = useRef(false);
  const set = (patch: Partial<Layout>) => update(l => ({ ...l, ...patch }));
  useEffect(() => {
    if (!authorized) return;
    const route = { id, active, page, category: page === 'Settings' ? category : undefined, side, file: delivery ? undefined : file };
    const key = JSON.stringify(route);
    if (previousRoute.current !== key) {
      if (!previousRoute.current || restoringRoute.current) history.replaceState(route, '');
      else history.pushState(route, '');
      previousRoute.current = key;
      restoringRoute.current = false;
    }
    function popstate(event: PopStateEvent) {
      const state = event.state;
      if (state?.id !== id || typeof state.active !== 'string') return;
      if (state.active && !byKey.has(state.active) && !allByKey.has(state.active) && !tabs.includes(state.active)) return;
      restoringRoute.current = true;
      modal(undefined); view(undefined); locate(undefined); attach(undefined); inspect(state.file);
      visit(state.page);
      if (state.category) selectCategory(state.category);
      set({ active: state.active, side: state.side,
        tabs: !state.active || tabs.includes(state.active) ? tabs : [...tabs, state.active] });
    }
    window.addEventListener('popstate', popstate);
    return () => window.removeEventListener('popstate', popstate);
  }, [authorized, active, page, category, side, file, delivery, byKey, allByKey, tabs]);
  function listFailure(error: unknown) {
    const message = errorText(error);
    if (message.includes('rejected the credential')) {
      setReachable(false);
      rosters.delete(id);
      reports.delete(id);
      recentTag.current = undefined;
      cursor.current = undefined;
      setBaseline(undefined);
      inFlight.current = undefined;
      fullRequest.current++;
      setLoadingFull(false);
      authorize(false);
      setFull(undefined);
      setSessions([]);
      setEvents([]);
      cache.current.clear();
      pool.current.clear();
    }
    fail(message);
  }
  async function loadFull(force = false) {
    const generation = ++fullRequest.current;
    setLoadingFull(true);
    setFullError('');
    try {
      // Wait for a complete first sweep. A cold read can otherwise return
      // before the adapter containing the search match has reported.
      const result = await client.request('roster', { window: 'all', refresh: force || !full?.etag, etag: full?.etag });
      if (generation === fullRequest.current && result) setFull(result);
    } catch (e) {
      if (generation !== fullRequest.current) return;
      if (errorText(e).includes('rejected the credential')) listFailure(e);
      else setFullError(errorText(e));
    } finally { if (generation === fullRequest.current) setLoadingFull(false); }
  }
  useEffect(() => {
    if (authorized && expanded) void loadFull();
    return () => { fullRequest.current++; };
  }, [authorized, expanded]);
  async function refresh(force = false, periodic = false) {
    if (force) {
      for (const reading of reports.values()) reading.at = 0;
      rescan(n => n + 1);
    }
    if (force && authorized && expanded && !loadingFull) void loadFull(true);
    if (inFlight.current) return;
    const request = inFlight.current = Symbol();
    const current = () => !closing.current && request === inFlight.current;
    const start = performance.now();
    try {
      if (!periodic || !live.current) {
        const before = cursor.current;
        const result = await client.request('roster', { window: '7d', refresh: force, etag: recentTag.current })
          .catch(e => { if (current()) setReachable(false); throw e; });
        if (!current()) return;
        setLatency(performance.now() - start);
        setReachable(true);
        authorize(true);
        // A delta can overtake a snapshot while the latter is in transit.
        const snapshot = result ?? (before === undefined ? rosters.get(id) : undefined);
        if (snapshot && (before === cursor.current || (snapshot.revision ?? 0) >= (cursor.current ?? 0))) {
          recentTag.current = snapshot.etag;
          cursor.current = snapshot.revision;
          setBaseline(snapshot);
          setPartial(n => snapshot.complete === false ? n + 1 : 0);
          setSessions(snapshot.sessions);
        }
      }
      fail('');
      const attention = await client.request('attention', { clientId });
      if (current()) setEvents(attention.events.filter(e => !e.dismissedAt).reverse());
    } catch (e) {
      if (current()) listFailure(e);
    } finally {
      if (current()) inFlight.current = undefined;
      if (!closing.current && !inFlight.current) pending(false);
    }
  }
  useEffect(() => {
    if (authorized) rosters.set(id, { sessions, complete, etag: recentTag.current, revision: cursor.current });
  }, [authorized, sessions, complete]);
  useEffect(() => {
    if (!baseline || !Number.isSafeInteger(baseline.revision) || unsupported.current) return;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout>;
    let cancel: (() => void) | undefined;
    let delay = 1000;
    async function listen(run: number) {
      while (run === generation && cursor.current !== undefined) {
        const after = cursor.current;
        try {
          const wait = client.waitForDeltas(after);
          cancel = wait.cancel;
          const batch = await wait.result;
          if (run !== generation || after !== cursor.current) return;
          if (!batch) { unsupported.current = true; live.current = false; return; }
          const changes = rosterChanges(after, batch);
          if (!changes) {
            live.current = false;
            recentTag.current = undefined;
            cursor.current = undefined;
            inFlight.current = undefined;
            void refresh();
            return;
          }
          live.current = baseline?.complete !== false;
          setReachable(true);
          delay = 1000;
          if (!changes.size) continue;
          cursor.current = batch.revision;
          setSessions(rows => applyRosterChanges(rows, changes));
          if (batch.deltas.some(d => d.session?.status === 'idle' && d.changedFields?.includes('status'))) {
            void refresh(false, true);
          }
        } catch (e) {
          if (run !== generation) return;
          live.current = false;
          if (errorText(e).includes('rejected the credential')) { listFailure(e); return; }
          timer = setTimeout(() => void listen(run), delay);
          delay = Math.min(15000, delay * 2);
          return;
        }
      }
    }
    function stop() {
      generation++;
      live.current = false;
      clearTimeout(timer);
      cancel?.();
    }
    function visibility() {
      stop();
      if (!document.hidden && !unsupported.current) void listen(generation);
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => { stop(); document.removeEventListener('visibilitychange', visibility); };
  }, [baseline]);
  // A server answers its first request while agents are still reporting. Look
  // again soon. An agent that never reports leaves it to the usual refresh.
  useEffect(() => {
    if (!partial || partial > 4) return;
    const timer = setTimeout(() => void refresh(), 500 * 2 ** partial);
    return () => clearTimeout(timer);
  }, [partial]);
  useEffect(() => {
    if (destination?.account.id === id) {
      if ('page' in destination) navigate(destination.page, destination.category);
      else go(destination);
    }
    void refresh();
    let ticks = 0;
    const timer = setInterval(() => {
      // Read the whole list once a minute, so a missed change cannot stay.
      if (!document.hidden || !detached && load('notify', { enabled: false }).enabled) void refresh(false, ++ticks % 4 !== 0);
    }, 15000);
    const onFocus = () => void refresh();
    const onResize = () => resize(window.innerWidth < 810);
    window.addEventListener('focus', onFocus);
    window.addEventListener('resize', onResize);
    return () => {
      closing.current = true;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('resize', onResize);
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!active || !authorized) return;
    conversation.open(intent ?? (offersLive(activeSession) ? { mode: 'live' } : undefined));
    return () => { conversation.close(); stopReading(); };
  }, [conversation, authorized]);
  useEffect(() => {
    if (!active || !authorized || page || !state.session?.restoreDrive) return;
    const restore = () => { if (!document.hidden) conversation.restoreOfferedDrive(); };
    restore();
    document.addEventListener('visibilitychange', restore);
    return () => document.removeEventListener('visibilitychange', restore);
  }, [conversation, authorized, active, page, state.session, state.compatible]);
  useEffect(() => {
    if (!active || !state.rows.length) return;
    cache.current.delete(active);
    const searchable = state.rows.filter(({ message: m }) => m.type === 'user-message' || m.type === 'model-output');
    cache.current.set(active, { title: session?.title || 'Session', rows: searchable });
    if (cache.current.size > 10) cache.current.delete(cache.current.keys().next().value!);
  }, [active, state.rows]);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = display.theme;
    root.dataset.density = density;
    root.dataset.reading = display.conversationWidth;
    root.style.fontSize = scale + 'px';
    root.style.setProperty('--message', display.message / 15 + 'rem');
    root.style.setProperty('--gap', display.spacing + 'px');
  }, [display]);
  useEffect(() => {
    if (!authorized) return;
    void client.request('health', null).then(health => {
      own(health.principal?.kind !== 'peer');
      if (typeof health.machine === 'string') learn(id, health.machine);
    }, () => {});
  }, [authorized]);
  const quote = useCallback((text: string) => addQuote({ text }), []);
  function open(key: string, options?: Attach, title?: string) {
    select([]);
    attach(options);
    if (key !== active) { inspect(undefined); locate(undefined); view(undefined); }
    set({ active: key, tabs: tabs.includes(key) ? tabs : [...tabs, key],
      ...(title && { titles: { ...titles, [key]: title } }) });
    visit(undefined);
    modal(undefined);
    toggle(false);
  }
  function restoreLayout(l: Layout) {
    visit(undefined); attach(undefined); view(undefined); inspect(l.file); update(l);
    if (l.bounds) void host.placement?.(l.bounds).catch(e => fail(errorText(e)));
  }
  function closeTab(key: string, together = false) {
    const removing = together && selected.length ? selected : [key];
    if (removing.includes(active)) { view(undefined); inspect(undefined); locate(undefined); }
    const rest = tabs.filter(t => !removing.includes(t));
    select([]);
    backup(layout);
    attach(undefined);
    set({ tabs: rest, active: removing.includes(active) ? rest.at(-1) ?? '' : active });
  }
  function navigate(where: Page, section: Category = 'Display') {
    if (where === 'Settings') selectCategory(section);
    modal(undefined); toggle(false); visit(where);
  }
  function panel(name: Side) {
    if (name === 'Files') view(undefined);
    set({ side: side === name ? undefined : name });
    visit(undefined);
  }
  const [line, anchor] = useState<number>();
  const handed = useMemo(() => [...new Map(state.rows.flatMap(({ message: m }) => m.type === 'file-artifact' && !m.userMessageKey &&
    !m.removedAt && m.fetchUrl ? [[m.artifactKey ?? m.path, m] as const] : [])).values()].reverse(), [state.rows]);
  function openFile(path: string, attachment?: Attachment, line?: number) {
    // Many agents report absolute paths. Inside the workspace a relative one
    // keeps the folder buttons working. Only the server can judge the rest.
    const cwd = session?.cwd ?? '';
    const flat = (value: string) => /^[A-Za-z]:/.test(cwd) ? value.replaceAll('\\', '/') : value;
    const root = flat(cwd).replace(/\/$/, '') + '/';
    inspect(!attachment && cwd && flat(path).startsWith(root) ? flat(path).slice(root.length) : path);
    view(attachment); anchor(line); set({ side: 'Files' });
  }
  function chooseEvent(event: AttentionEventView, from: Account) {
    const action = event.action;
    if (action.kind === 'open-session') {
      const type = event.kind === 'permission-required' ? 'permission-request' : event.kind === 'question-required' ? 'question-request' : undefined;
      go({ account: from, key: sessionKey({ id: action.sessionId, tool: action.tool }), title: event.sessionTitle,
        row: type && event.requestId && JSON.stringify([type, event.requestId]) });
      return;
    }
    const page = action.kind === 'open-attention-inbox' ? 'Notifications' : 'Settings';
    const category = action.kind === 'open-usage-report' ? 'Usage' : action.kind === 'open-broker-health' ? 'Servers' : 'Agents';
    if (from.id === id) navigate(page, category);
    else choose(from, { account: from, page, category });
  }
  function markEvent({ account: from, event }: Notice, dismiss: boolean) {
    void host.client(from.id).request('event', { clientId: deviceId(from.id), id: event.id, revision: event.revision, dismiss })
      .then(() => {
        if (closing.current) return;
        if (from.id === id) void refresh();
        else void readAttention(from);
      }, e => fail(errorText(e)));
    if (!dismiss) chooseEvent(event, from);
  }
  clickEvent.current = chooseEvent;
  function announce(from: Account, list: AttentionEventView[]) {
    const feed = feeds.current.get(from.id) ?? new AlertFeed();
    feeds.current.set(from.id, feed);
    for (const { event, type, tag, rule } of feed.take(list, alerts, document.hasFocus() || alerts.muted.includes(from.id))) {
      const about = event.action.kind === 'open-session' ? event.sessionTitle || t('Session') : event.title;
      void host.notify({ id: from.id, tag, title: tr(type.title), silent: !rule.sound,
        body: [rule.title && about, accounts.length > 1 && serverName(from, names)].filter(Boolean).join(' · ') }, () => {
        if (!closing.current) clickEvent.current(event, from);
      });
    }
  }
  useEffect(() => { if (!detached && !loading) announce(account, events); }, [events, loading]);
  const announcing = useRef(announce);
  announcing.current = announce;
  const reads = useRef(new Map<string, symbol>());
  const [others, setOthers] = useState(new Map<string, Roster | null>());
  const [otherEvents, setOtherEvents] = useState(new Map<string, AttentionEventView[] | null>());
  const otherUnread = useMemo(() => new Map([...otherEvents].map(([key, list]) => [key, unreadCompletions(list ?? [])])), [otherEvents]);
  const attentionReads = useRef(new Map<string, symbol>());
  async function readAttention(other: Account, notify = false) {
    const key = other.id;
    const request = Symbol();
    attentionReads.current.set(key, request);
    const current = () => !closing.current && attentionReads.current.get(key) === request;
    try {
      const { events } = await host.client(key).request('attention', { clientId: deviceId(key) });
      if (!current()) return;
      const list = events.filter(e => !e.dismissedAt);
      setOtherEvents(prev => new Map(prev).set(key, list));
      if (notify) announcing.current(other, list);
    } catch {
      if (current()) setOtherEvents(prev => new Map(prev).set(key, null));
    } finally { if (current()) attentionReads.current.delete(key); }
  }
  async function readOther(other: Account, force = false) {
    const key = other.id;
    const cached = rosters.get(key);
    const request = Symbol();
    reads.current.set(key, request);
    const current = () => !closing.current && reads.current.get(key) === request;
    try {
      const result = await host.client(key).request('roster', { window: '7d', refresh: force, etag: cached?.etag });
      const roster = result ?? cached;
      if (!current() || !roster) return;
      rosters.set(key, roster);
      setOthers(prev => new Map(prev).set(key, roster));
    } catch (e) {
      if (!current()) return;
      if (errorText(e).includes('rejected the credential')) { rosters.delete(key); reports.delete(key); }
      setOthers(prev => new Map(prev).set(key, null));
    } finally { if (current()) reads.current.delete(key); }
  }
  const followAttention = home || page === 'Notifications' || page === 'All servers';
  useEffect(() => {
    const saved = accounts.filter(a => a.id !== id);
    if (!saved.length) return;
    function poll() {
      for (const other of saved) {
        if (!document.hidden && !reads.current.has(other.id)) void readOther(other);
        const notify = !detached && alerts.enabled && !alerts.muted.includes(other.id);
        if ((notify || followAttention && !document.hidden) && !attentionReads.current.has(other.id)) void readAttention(other, notify);
      }
    }
    poll();
    const timer = setInterval(poll, 30000);
    return () => clearInterval(timer);
  }, [alerts.enabled, alerts.muted, accounts, followAttention, revision]);
  useEffect(() => {
    if (!clearing.length) return;
    const timer = setTimeout(() => {
      const groups = Map.groupBy(clearing, n => n.account.id);
      for (const [key, rows] of groups) {
        void host.client(key).request('clearEvents', { clientId: deviceId(key),
          events: rows.map(({ event }) => ({ eventId: event.id, revision: event.revision })) })
          .then(() => key === id ? refresh() : readAttention(rows[0]!.account), e => fail(errorText(e)))
          .finally(() => {
            groups.delete(key);
            if (!groups.size) clear(current => current === clearing ? [] : current);
          });
      }
    }, 6000);
    return () => clearTimeout(timer);
  }, [clearing]);
  const waiting = useMemo(() => sessions.filter(s => s.status === 'needs-input'), [sessions]);
  function go(to: Destination) {
    if (to.account.id !== id) { choose(to.account, to); return; }
    open(to.key, undefined, to.title);
    if (to.row) locate({ key: to.row });
  }
  async function next() {
    if (looking.current) return;
    looking.current = true;
    try {
      const results = await Promise.allSettled(accounts.map(async account => {
        const api = host.client(account.id);
        const inbox = await api.request('attention', { clientId: deviceId(account.id) });
        const decisions: Destination[] = [];
        for (const e of inbox.events) {
          if (e.action.kind !== 'open-session' || e.state !== 'active' ||
              !['permission-required', 'question-required'].includes(e.kind)) continue;
          const type = e.kind === 'permission-required' ? 'permission-request' : 'question-request';
          decisions.push({ account, key: sessionKey({ id: e.action.sessionId, tool: e.action.tool }),
            row: e.requestId && JSON.stringify([type, e.requestId]) });
        }
        return decisions;
      }));
      if (closing.current) return;
      const queue = results.flatMap(r => r.status === 'fulfilled' ? r.value : []);
      for (const s of waiting) {
        if (!queue.some(t => t.key === sessionKey(s) && t.account.id === id)) queue.push({ account, key: sessionKey(s) });
      }
      if (!queue.length) {
        fail(results.some(r => r.status === 'rejected') ? t('No pending decisions on reachable servers. Check server access.') : t('No pending decisions.'));
        return;
      }
      const i = queue.findIndex(t => t.key === active && t.account.id === id && (!jump || t.row === jump.key));
      go(queue[(i + 1) % queue.length]!);
    } finally { looking.current = false; }
  }
  const recentLineage = useMemo(() => rosterLineage(sessions, showHidden), [sessions, showHidden]);
  const lineage = useMemo(() => listed === sessions ? recentLineage : rosterLineage(listed, showHidden),
    [listed, sessions, recentLineage, showHidden]);
  const parent = lineage.get(active)?.parent;
  const finished = useMemo(() => unreadCompletions(events), [events]);
  const { groups, kept } = useMemo(() => groupRoster(lineage, { hidden: showHidden, background, ide }, filter, criteria),
    [filter, showHidden, lineage, background, ide, criteria]);
  const sessionActions: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...groups.values()].flatMap(group =>
    group.filter(node => kept.has(node)).map(({ session: s, key, status }) => ({
      label: s.title || s.id, hint: project(s) + ' · ' + s.tool,
      icon: <><MessageSquare/><StatusMark status={status} unread={finished.has(key)}/></>, run: () => open(key),
    })));
  function switchServer(to: Account) {
    if (to.id !== id) choose(to);
  }
  const quick: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...sessionActions,
    ...[...groups].map(([path, group]) => ({ label: project(group[0]!.session), hint: path, icon: <Folder/>, run: () => {
      search(path); fold([]); toggle(true); set({ collapsed: false });
    } })),
    ...recent.map(f => ({ label: f.path, hint: t('Recent file'), icon: <FilesIcon/>, run: () => { open(f.key); openFile(f.path); } })),
  ];
  const commands: Action[] = pop !== 'Commands' ? [] : [
    { label: 'New session', hint: host.desktop ? 'Ctrl T' : 'Ctrl Alt N', run: () => launch() },
    ...(!ready ? [{ label: 'Find in session', disabled: 'Open a session first', run: () => {} }] : []),
    { label: 'Next pending decision', hint: 'Alt N', run: next },
    { label: 'Search conversations', run: () => modal('Search') },
    ...accounts.map((to, i) => ({ label: tr('serverSwitchTo', { name: serverName(to, names) }),
      icon: <Monitor/>, hint: serverShortcut(i) || to.origin, run: () => switchServer(to) })),
    { label: 'Manage servers', run: () => navigate('Settings', 'Servers') },
    { label: 'Save layout', run: () => modal('Save layout') },
    ...layouts.map(l => ({ label: t('Restore') + ' ' + l.name, icon: <LayoutPanelLeft/>, run: () => restoreLayout(l) })),
    ...(['Overview', 'All servers', 'Notifications', 'Scheduled sends', 'Transfers', 'Settings', 'Updates', 'Keyboard shortcuts'] as Page[])
      .map(p => ({ label: p, run: () => navigate(p) })),
    { label: 'Usage', run: () => navigate('Settings', 'Usage') },
    ...(ready ? [
      { label: 'Find in session', hint: 'Ctrl F', run: () => modal('Find') },
      { label: 'Focus composer', hint: 'Ctrl K', run: () => { visit(undefined); requestAnimationFrame(() => document.getElementById('prompt')?.focus()); } },
      { label: 'Hand back to terminal', disabled: actionsAllowed && session.control?.drive.state === 'driving' &&
        session.control.drive.handoffAvailable !== false ? undefined : 'Requires an active, supported Drive session',
        run: () => { if (confirm(t('Hand control back to the terminal?'))) void conversation.act({ kind: 'handoff' }).catch(e => fail(errorText(e))); } },
      { label: 'Rename session', run: () => modal('Rename') },
      ...(host.detach && !detached ? [{ label: 'Open in separate window', run: () => {
        void host.detach!(id, conversation.ref).then(() => closeTab(active), e => fail(errorText(e)));
      } }] : []),
      { label: 'Schedule message', run: () => modal('Schedule') },
      { label: session.appHidden ? 'Unhide session' : 'Hide session', run: () => {
        void client.request('visibility', { ...conversation.ref, hidden: !session.appHidden }).then(() => refresh(), e => fail(errorText(e)));
      } },
      ...(['Files', 'Changes', 'Status', 'Terminal', ...(display.debug ? ['Diagnostics'] : [])] as Side[]).map(name => ({ label: name, run: () => panel(name) })),
    ] : []),
    ...quick,
  ];
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.getModifierState('AltGraph') || document.querySelector('dialog[open]')) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const bare = !mod && !e.altKey && !(e.target as Element)?.closest('input,textarea,select,[contenteditable],[data-decision]');
      if (mod && e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        if (e.altKey) return;
        const to = accounts[Number(e.code.slice(5)) - 1];
        if (!to) return;
        switchServer(to);
      } else if (mod && k === 'p') modal(e.shiftKey ? 'Commands' : 'Switch session');
      else if (k === 'f1') navigate('Keyboard shortcuts');
      else if (mod && (k === '=' || k === '+' || k === '-' || k === '0') && host.desktop) {
        change({ scale: k === '0' ? 15 : Math.max(13, Math.min(22, scale + (k === '-' ? -1 : 1))) });
      }
      else if (k === 'f5' || mod && k === 'r') void refresh(true);
      else if (e.altKey && !mod && (k === 'arrowleft' || k === 'arrowright')) history.go(k === 'arrowleft' ? -1 : 1);
      else if (mod && k === '1') visit(undefined);
      else if (mod && k === '2') navigate('Notifications');
      else if (mod && k === '3') navigate('Settings', 'Servers');
      else if (mod && k === '5') navigate('Transfers');
      else if (mod && (k === '4' || k === ',')) navigate('Settings');
      else if (mod && k === 'f' && !e.shiftKey && ready) modal('Find');
      else if (mod && k === 'f' || bare && k === '/') {
        toggle(true); set({ collapsed: false }); requestAnimationFrame(() => searchBox.current?.focus());
      } else if (mod && k === 'k') { visit(undefined); requestAnimationFrame(() => document.getElementById('prompt')?.focus()); }
      else if (mod && (k === 'n' || host.desktop && k === 't')) launch();
      // An open editor other than the prompt keeps Escape for itself.
      else if (k === 'escape' && !(e.target as Element)?.closest('input,textarea:not(#prompt),select')) {
        document.querySelector<HTMLButtonElement>('.composer [data-stop]')?.click();
      }
      else if (mod && k === 'w' && active) closeTab(active, true);
      else if (mod && k === 'b') narrow ? toggle(!drawer) : set({ collapsed: !layout.collapsed });
      else if (e.altKey && !mod && k === 'n') next();
      else if (bare && k === '9' && tabs.length) open(tabs.at(-1)!);
      else if (bare && /^[1-8]$/.test(k) && tabs[+k - 1]) open(tabs[+k - 1]!);
      else if (tabs.length && (bare && (k === '[' || k === ']') || mod && k === 'tab')) {
        const by = k === '[' || e.shiftKey ? -1 : 1;
        open(tabs[(tabs.indexOf(active) + by + tabs.length) % tabs.length]!);
      }
      else if (k === 'escape') {
        if (drawer) toggle(false); else if (page) visit(undefined); else if (selected.length) select([]); else set({ side: undefined });
      } else return;
      e.preventDefault();
    }
    function zoom(e: WheelEvent) {
      if (!host.desktop || !e.ctrlKey) return;
      e.preventDefault();
      change({ scale: Math.max(13, Math.min(22, scale - Math.sign(e.deltaY))) });
    }
    window.addEventListener('keydown', key);
    window.addEventListener('wheel', zoom, { passive: false });
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('wheel', zoom); };
  });
  const emptyList = !authorized ? '' : filter || filtered ? t('No matching sessions') : t('No sessions in the last seven days.');
  const roster = useMemo(() => <SessionList groups={groups} kept={kept} unread={finished} folded={folded} fold={fold} filter={filtered ? JSON.stringify([filter, criteria]) : filter}
    selected={page ? undefined : active} open={open} create={launch} density={density} scale={scale} empty={emptyList}
    loading={loading || expanded && loadingFull}/>,
    [groups, kept, finished, folded, page, active, tabs, filter, density, scale, criteria, expanded, loadingFull, loading, emptyList, locale]);
  const sidebar = narrow ? drawer : !layout.collapsed;
  const targets = aggregate ? accounts : [account];
  const scope = multi && <div className="segments scope">{[false, true].map(value =>
    <button key={String(value)} aria-pressed={aggregate === value} onClick={() => setAll(value)}>
      {value ? tr('serverScopeAll') : tr('serverScopeCurrent')}</button>)}</div>;
  const notices = !home && page !== 'Notifications' ? [] : targets.flatMap(from =>
    (from.id === id ? events : otherEvents.get(from.id) ?? []).map(event =>
      ({ account: from, event, name: multi ? serverName(from, names) : '' })))
    .filter(n => !clearing.some(c => c.account.id === n.account.id && c.event.id === n.event.id && c.event.revision === n.event.revision))
    .sort((a, b) => b.event.updatedAt - a.event.updatedAt);
  const loadingNotices = loading || targets.some(a => a.id !== id && !otherEvents.has(a.id));
  const otherLineage = useMemo(() => new Map((home && aggregate ? [...others] : []).map(([key, roster]) =>
    [key, rosterLineage(roster?.sessions ?? [], showHidden)])), [home, aggregate, others, showHidden]);
  const currentPage = home ? 'Overview' : page;
  const unread = targets.reduce((n, a) => n + (a.id === id ? events : otherEvents.get(a.id) ?? []).filter(e => !e.readAt).length, 0);
  const clearHistory = () => { cache.current.clear(); remember([]); modal(undefined); };
  const style = { '--sidebar': layout.sidebar + 'px', '--panel': layout.width + 'px' } as CSSProperties;
  const name = serverName(account, names);
  const rejected = error.includes('rejected the credential');
  const shows = filters[active] ?? (display.finalOnly ? 'answers' : display.hideTools ? 'concise' : 'full');
  const control = state.status === 'Offline' ? tr('sessionControlReconnecting') : state.status !== 'Online' ? t(state.status) :
    state.session?.authority?.prompt === 'answer-only' ? t('Answer only') : state.session?.authority?.prompt !== 'full' ? tr('sessionControlObserving') :
      session?.control?.terminalSync?.active ? tr('sessionControlSynced') : tr('sessionControlDriving');
  const refused = loading ? <Busy/> : <div className="empty problem" role="alert"><strong>{name}</strong><p>{error}</p><div className="bar">
    {(home || page === 'Notifications') && scope}
    {rejected && <button className="primary" onClick={() => servers(account)}>{t('Sign in again')}</button>}
    <button className="outline" onClick={() => refresh(true)}>{t('Retry')}</button>
    <button onClick={() => navigate('Settings', 'Servers')}>{t('Servers')}</button></div></div>;
  const back = page && page !== 'Overview' && page !== 'Settings' && page !== 'Notifications';
  return <>
    {narrow && drawer && <button className="scrim" aria-label={t('Toggle sidebar')} onClick={() => toggle(false)}/>}
    {sidebar && <><nav style={style}><header><button className="brand" title={t('Overview')} aria-label="cosyncing" onClick={() => navigate('Overview')}>
        <img alt="" src="./cosyncing-lockup-horizontal.svg"/><img alt="" src="./cosyncing-lockup-horizontal-reverse.svg"/></button>
      <button title={t('Refresh')} onClick={() => refresh(true)}><RefreshCw/></button>
      <button title={t('Toggle sidebar')} onClick={() => narrow ? toggle(false) : set({ collapsed: true })}><PanelLeft/></button></header>
      <button title={t('New session')} disabled={!authorized} onClick={() => launch()}><SquarePen/>{t('New session')}</button>
      <button aria-current={home ? 'page' : undefined} onClick={() => navigate('Overview')}><LayoutPanelLeft/>{t('Overview')}</button>
      <button aria-current={page === 'Notifications' ? 'page' : undefined} onClick={() => navigate('Notifications')}>
        <Bell/><span>{t('Notifications')}</span>{!!unread && <small>{unread}</small>}</button>
      <div className="search"><Search/><input placeholder={tr('sessionRosterSearchHint')} aria-label={t('Filter sessions')} ref={searchBox}
        value={filter} onChange={e => search(e.target.value)}/>{filter && <button aria-label={t('Reset')} onClick={() => search('')}><X/></button>}
        <button title={t('Filters')} aria-expanded={refining} className={filtered ? 'applied' : ''}
          onClick={() => refine(!refining)}><SlidersHorizontal/></button>
      </div>
      {refining && <RosterFilters sessions={listed} value={criteria} change={apply}/>}
      {filtered && !refining && <button className="applied" onClick={() => apply(noFilters)}><X/>{t('Clear filters')}</button>}
      <div className="section-label"><small>{t('Projects')}</small>
        <button className="range" aria-pressed={older} onClick={() => showOlder(!older)}>
          {older && loadingFull ? t('Loading…') : older ? t('All sessions') : t('Last 7 days')}</button></div>
      {roster}
      {!complete && !expanded && <small className="hint" role="status" title={tr('sessionsIncompleteRosterBody')}>{tr('sessionsIncompleteRosterTitle')}</small>}
      {expanded && (fullError || full?.complete === false) && <small className="hint">{fullError || t('Incomplete list')}
        <button onClick={() => void loadFull(true)}>{t('Retry')}</button></small>}
      <div className="server"><ServerSwitcher account={account} accounts={accounts} names={names} others={others} hidden={showHidden} background={background} ide={ide}
        sessions={reachable === undefined ? undefined : reachable ? sessions : null} choose={switchServer} all={() => navigate('All servers')}
        add={() => servers()} manage={() => navigate('Settings', 'Servers')}/>
        <button title={t('Settings')} aria-current={page === 'Settings' ? 'page' : undefined} onClick={() => navigate('Settings')}><Settings/></button></div>
    </nav>{!narrow && <Splitter left value={layout.sidebar} set={sidebar => set({ sidebar })}/>}</>}
    <main style={style}>
      {(!sidebar || tabs.length > 0) && <header className="tabs">{!sidebar && <button title={t('Toggle sidebar')}
          onClick={() => narrow ? toggle(!drawer) : set({ collapsed: !layout.collapsed })}><PanelLeft/></button>}
        <div className="strip">{tabs.map(key => <div key={key} draggable
          onDragStart={e => e.dataTransfer.setData('application/x-session-tab', key)}
          onDragOver={e => e.preventDefault()} onDrop={e => {
            const from = e.dataTransfer.getData('application/x-session-tab');
            if (!tabs.includes(from) || from === key) return;
            const moved = tabs.filter(t => t !== from);
            moved.splice(tabs.indexOf(key), 0, from);
            set({ tabs: moved });
          }} className={'tab' + (!page && key === active ? ' selected' : '') + (selected.includes(key) ? ' marked' : '')}
          onAuxClick={e => { if (e.button === 1) closeTab(key); }}>
          <button aria-pressed={selected.includes(key)} title={titles[key]} onClick={e => {
            if (e.ctrlKey || e.metaKey) select(selected.includes(key) ? selected.filter(t => t !== key) : [...selected, key]);
            else if (e.shiftKey && active) {
              const from = tabs.indexOf(active), to = tabs.indexOf(key);
              select(tabs.slice(Math.min(from, to), Math.max(from, to) + 1));
            } else open(key);
          }}><span className="truncate">{titles[key] || t('Session')}</span>
            <StatusMark status={lineage.get(key)?.status ?? allByKey.get(key)?.status} unread={finished.has(key)}/></button>
          <button title={t('Close session')} onClick={() => closeTab(key, selected.includes(key))}><X/></button></div>)}</div>
        <button onClick={() => modal('Commands')} title={t('Command palette')} aria-label={t('Command palette')}><Command/></button>
      </header>}
      {error && authorized && (page || !active || state.status === 'Online') && <div className="banner" role="alert">{error}<span className="spacer"/><button onClick={() => refresh(true)}>{t('Retry')}</button>
        <button title={t('Dismiss')} onClick={() => fail('')}><X/></button></div>}
      {undo && <div className="toast">{t('Tab closed')}<button onClick={() => { update(undo); backup(undefined); }}>{t('Undo')}</button>
        <button title={t('Dismiss')} onClick={() => backup(undefined)}><X/></button></div>}
      <Guard key={currentPage ?? active}>{page || !active ? <div className="page" key={currentPage}>
        {back && <button className="back" onClick={() => page === 'All servers' ? navigate('Overview') : navigate('Settings', 'General')}>
          <ArrowLeft/>{t(page === 'All servers' ? 'Overview' : 'Settings')}</button>}
        {page === 'Settings' ? <Preferences quota={reports.get(id)?.quota} category={category} select={selectCategory} navigate={navigate} host={host} account={account}
          accounts={accounts} client={authorized ? client : undefined} owner={owner} display={display} change={change} locale={locale} relocate={setLocale}
          hidden={showHidden} showHidden={hidden} overrides={Object.keys(filters).length} resetOverrides={() => setFilters({})}
          alerts={alerts} changeAlerts={changeAlerts} names={names} rename={rename} choose={to => { if (to.id !== id) choose(to); }}
          add={() => servers()} routes={host.routes && manage} forget={forget}
          layouts={layouts} saveLayout={() => modal('Save layout')} restore={name => { const found = layouts.find(l => l.name === name); if (found) restoreLayout(found); }}
          drop={name => setLayouts(layouts.filter(l => l.name !== name))} clearHistory={clearHistory} historyEmpty={!cache.current.size && !recent.length}/> :
        page === 'Keyboard shortcuts' ? <ShortcutHelp desktop={host.desktop}/> :
        page === 'Transfers' ? <Transfers manager={transfers}/> :
        page === 'Updates' ? <Updates accounts={accounts} host={host} names={names}/> :
        page === 'All servers' ? <section className="overview"><header className="page-title"><h2>{t(page)}</h2></header>
          <AllServers accounts={accounts} host={host} active={id} recent={reachable === false ? null : { sessions, complete }} others={others}
            reload={to => to.id === id ? refresh(true) : readOther(to, true)}
            unread={finished} otherUnread={otherUnread} open={go} background={background} ide={ide} scale={scale}/></section> :
        !authorized && !((home || page === 'Notifications') && (aggregate || loading)) ? refused :
        page === 'Notifications' ? <Inbox notices={notices} loading={loadingNotices} scope={scope}
          refresh={() => refresh(true)} act={markEvent}
          clear={clearing.length ? <button onClick={() => clear([])}>{t('Undo clear')} · {clearing.length}</button> :
            notices.some(n => n.event.state !== 'active') &&
              <button onClick={() => clear(notices.filter(n => n.event.state !== 'active'))}>{t('Clear resolved notifications')}</button>}/> :
        page === 'Scheduled sends' ? <section><header className="page-title"><h2>{t('Scheduled sends')}</h2>{scope}
          <button className="primary" onClick={() => modal('Schedule new')}><CalendarClock/>{t('Schedule new session')}</button></header>
          {targets.map(a => <Schedules key={a.id} client={host.client(a.id)} name={aggregate ? serverName(a, names) : ''}/>)}</section> :
        <Overview sources={targets.map(a => ({ ...reports.get(a.id), account: a, name: serverName(a, names), color: accounts.indexOf(a),
          lineage: a.id === id ? recentLineage : otherLineage.get(a.id) ?? new Map(),
          complete: a.id === id ? authorized && complete : !!others.get(a.id) && others.get(a.id)?.complete !== false,
          selected: quotaSelection(a.id) ?? quotaSelection(id), unread: a.id === id ? finished : otherUnread.get(a.id) }))}
          scope={scope} host={host} accounts={accounts} revision={revision} notices={notices} loading={loadingNotices}
          hidden={showHidden} background={background} ide={ide} open={go} read={n => markEvent(n, false)}
          inbox={() => navigate('Notifications')} scheduled={() => navigate('Scheduled sends')}
          usage={() => navigate('Settings', 'Usage')} quota={() => navigate('Settings', 'Agents')}/>}
      </div> : !authorized ? refused : <div className="body">
        <section className="chat"><header className="toolbar">
          <button className="session-heading" title={t('Session status')} aria-pressed={side === 'Status'} onClick={() => panel('Status')}>
            <strong className="truncate">{session?.title || t(state.status === 'Failed' ? 'Session' : 'Opening session…')}</strong>
            <small className="truncate">{[session && project(session), session?.tool].filter(Boolean).join(' / ')}</small>
          </button>
          <small className={'control' + (state.status === 'Online' ? '' : ' waiting')}>
            {session && <><StatusMark status={lineage.get(active)?.status ?? session.status} unread={finished.has(active)} words/> · </>}{control}</small>
          {(state.status === 'Offline' || state.status === 'Ended') && <button onClick={() => conversation.open()}>{t('Reconnect')}</button>}
          <button title={t('Find in session')} onClick={() => modal('Find')}><Search/></button>
          <button title={t('Review changes')} aria-pressed={side === 'Changes'} onClick={() => panel('Changes')}><GitCompare/></button>
          <button title={t('Browse files')} aria-pressed={side === 'Files'} onClick={() => panel('Files')}><FilesIcon/></button>
          {(side === 'Terminal' || state.rows.some(r => r.message.type === 'terminal-output')) &&
            <button title={t('Terminal output')} aria-pressed={side === 'Terminal'} onClick={() => panel('Terminal')}><Terminal/></button>}
          <button title={t('More actions')} onClick={() => modal('Commands')}><MoreHorizontal/></button>
        </header>
        {state.feedback && state.status !== 'Failed' && <div className="banner" role="status">{state.feedback}<span className="spacer"/>
          <button title={t('Dismiss')} onClick={() => conversation.dismiss()}><X/></button></div>}
        <Playback/>
        <LiveBand key={'live' + active} account={id} state={state} conversation={conversation}/>
        <Transcript key={active} client={client} state={state} conversation={conversation} jump={jump} openFile={openFile} quote={quote} mode={shows}/>
        {!state.occupied && (state.attached || state.status === 'Offline') &&
          <Composer key={'composer' + active} desktop={host.desktop} dictate={host.dictate} account={id} state={state} conversation={conversation}
            client={client} quoted={quoted} schedule={() => modal('Schedule')}/>}
        </section>
        {side && <><Splitter value={layout.width} set={width => set({ width })}/>
          <Panel title={t(side)} close={() => set({ side: undefined })}>
            {side === 'Diagnostics' ? <Diagnostics state={state} latency={latency}/> :
              side === 'Files' ? <Files key={active + (delivery?.artifactKey ?? file) + ':' + (line ?? '')} artifact={delivery} target={conversation.ref} initial={file} line={line} delivered={handed} show={file => openFile(file.name, file)} client={client} openHtml={host.openHtml} transfers={transfers}
                opened={path => { if (path !== file) { anchor(undefined); inspect(path); } remember([{ key: active, path }, ...recent.filter(f => f.path !== path || f.key !== active)].slice(0, 20)); }}/> :
              side === 'Changes' ? <Changes key={active} client={client} target={conversation.ref} rows={state.rows} jump={key => locate({ key })}/> :
              side === 'Terminal' ? <TerminalOutput rows={state.rows}/> :
              <><dl className="facts">{([[t('Status'), control], [t('Project directory'), session?.cwd],
                  [t('Agent'), [session?.tool, session?.currentAgent].filter(Boolean).join(' · ')],
                  [t('Model'), [session?.currentModel?.label || session?.currentModel?.modelID || session?.model, session?.currentModel?.reasoningEffort, session?.currentServiceTier].filter(Boolean).join(' · ')],
                  [t('Permission mode'), session?.currentMode], [t('Server'), name]] as const).map(([label, value]) =>
                    value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
                {state.context && <div><dt>{tr('sessionDetailTelemetryContextUsed')}</dt><dd><Count session value={state.context.used}/>{state.context.max && <> / <Count session value={state.context.max}/></>}</dd></div>}</dl>
                {[state.usage ?? state.rows.findLast(({ message: m }) => m.type === 'run-summary' && m.tokens)?.message].map(m =>
                  m?.type === 'token-count' ? m : m?.type === 'run-summary' ? m.tokens : undefined).map(usage => usage && <section key="latest"><h3>{t('Latest token report')}</h3>
                  <dl className="facts">{(['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const).map(field =>
                    usage[field] !== undefined && <div key={field}>
                      <dt>{t({ input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write',
                        cost: 'Estimated cost' }[field])}</dt><dd>{field === 'cost'
                          ? usage[field]!.toLocaleString(document.documentElement.lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
                          : <Count session value={usage[field]!}/>}</dd></div>)}</dl>
                </section>)}
                <label className="setting"><span className="setting-copy">{t('Transcript')}</span><select aria-label={t('Transcript')} value={filters[active] ?? ''} onChange={e => {
                  const next = { ...filters };
                  const value = e.target.value;
                  if (value === 'full' || value === 'answers' || value === 'concise') next[active] = value;
                  else delete next[active];
                  setFilters(next);
                }}><option value="">{t('Use global setting')}</option><option value="full">{t('Full detail')}</option>
                  <option value="concise">{t('Hide routine tools')}</option><option value="answers">{t('Final answers')}</option>
                </select></label>
                {parent && <button onClick={() => open(parent.key)}>
                  {t('Parent')} · {parent.session.title || parent.session.id}</button>}
                {lineage.get(active)?.children.map(n => <button key={n.key} onClick={() => open(n.key)}>
                  {t('Child')} · {n.session.title || n.session.id}</button>)}
                {session && <SessionActions key={active} client={client} conversation={conversation} session={session}
                  enabled={!!actionsAllowed} opened={s => { setSessions(list => [s, ...list.filter(r => sessionKey(r) !== sessionKey(s))]); open(sessionKey(s)); }}/>}
                {session?.terminalSyncHint && <pre>{session.terminalSyncHint.command}</pre>}
                {actionsAllowed && session?.control?.drive.state === 'driving' && session.control.drive.handoffAvailable !== false &&
                  <button className="outline" onClick={() => conversation.act({ kind: 'handoff' }).catch(e => fail(errorText(e)))}>{t('Hand back to terminal')}</button>}</>}
          </Panel></>}
      </div>}</Guard>
    </main>
    {routing && host.routes && <Addresses account={routing} edit={host.routes} back={() => manage(undefined)} close={() => manage(undefined)}/>}
    {(pop === 'Switch session' || pop === 'Commands') && <Palette find={pop === 'Switch session'} title={t(pop)}
      changed={query => setSearching(!!query.trim())} pending={searching && loadingFull}
      actions={pop === 'Commands' ? commands : quick} close={() => { setSearching(false); modal(undefined); }}/>}
    {(pop === 'Find' || pop === 'Search') && <SearchHistory close={() => { conversation.finishFind(); modal(undefined); }}
      more={pop === 'Find' ? { older: searchWindow.older, newer: searchWindow.newer, pending: !!state.paging,
        error: state.pageError, load: newer => conversation.page(newer, true) } : undefined}
      entries={pop === 'Find' ? [[active, { title: session?.title || '', rows: searchWindow.rows }]] : [...cache.current].reverse()}
      clear={pop === 'Search' ? clearHistory : undefined}
      go={(key, row, text) => { conversation.finishFind(row); open(key); locate({ key: row, text }); }}/> }
    {(pop === 'New' || pop === 'Schedule' || pop === 'Schedule new') && <Launch client={client} session={pop === 'Schedule new' ? undefined : session}
      directory={pop === 'New' ? directory : undefined}
      schedule={pop !== 'New'} close={() => modal(undefined)} created={(s, mode, draft) => {
        if (draft) save(id + ':draft:' + sessionKey(s), draft);
        setSessions(list => [s, ...list]); open(sessionKey(s), mode === 'resume' ? { mode, reason: 'create' } : { mode });
      }}/>}
    {(pop === 'Rename' || pop === 'Save layout') && <Dialog title={t(pop)} close={() => modal(undefined)}>
      <form className="form" onSubmit={e => {
        e.preventDefault();
        const name = String(new FormData(e.currentTarget).get('name')).trim();
        if (!name) return;
        if (pop === 'Rename') void client.request('rename', { ...conversation.ref, title: name }).then(() => refresh(true), e => fail(errorText(e)));
        else void Promise.resolve(host.placement?.()).then(bounds =>
          setLayouts([{ ...layout, file: delivery ? undefined : file, name, bounds }, ...layouts.filter(l => l.name !== name)].slice(0, 20)),
          e => fail(errorText(e)));
        modal(undefined);
      }}><label>{t('Name')}<input name="name" autoFocus defaultValue={pop === 'Rename' ? session?.title : ''} required/></label><button className="primary">{t('Save')}</button></form>
    </Dialog>}
  </>;
}
