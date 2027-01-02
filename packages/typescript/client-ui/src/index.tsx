import { formatMessage, language, t, tr } from './i18n';
import { StatusPanel } from './status-panel';
import { Component, useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect, useSyncExternalStore, type DragEvent, type Dispatch, type SetStateAction, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { FileText, Bell, CalendarClock, ChevronDown, Command, Columns2, Rows2, Files as FilesIcon, Folder, GitCompare, LayoutPanelLeft, Pin as PinIcon, PinOff, MessageSquare, Monitor, MoreHorizontal,
  PanelBottom, PanelLeft, PanelRight, PanelsTopLeft, RefreshCw, Search, Settings, SquarePen, Terminal, X } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import type { Pin, Attach, Roster } from '@cosyncing/broker-client';
import { type Account, type ContentResult, type Host, type PreviousResult, type WindowEvent, type Page, pageOf, pages, type Tab, type Drop, type Bounds, type Row, Archive, previewRows, Conversation, sessionKey, sessionRef, project, errorText, newId, withHistory, rosterLineage, type RosterNode, rosterChanges, applyRosterChanges } from '@cosyncing/client-core';
import { useHistory } from './history';
import { identities, saveLater } from './saved';
import { windowOf } from './usage';
import { elapsed } from './counts';
import { Dialog, Busy, Server, forgetAnswers, Splitter, localPath, load, save, useSaved, forgetSettings } from './common';
import { Files, type FileLocation } from './files';
import { Changes } from './diff';
import { Panel, Diagnostics, TerminalOutput, type Attachment } from './panels';
import { Composer, Transcript, type Mode } from './conversation';
import { LiveBand } from './live-band';
import { forgetFiles, restoreFiles, filesPending } from './uploads';
import { Transfers, useTransfers } from './transfers';
import { Playback, stopReading } from './voice';
import { Updates } from './updates';
import { AlertFeed, quotaSelection, stateColors, useAlerts, useDisplay } from './preferences';
import { moveServers, serverName, useNames } from './servers';
import { broughtOver, Welcome } from './previous';
import { AllServers, ServerSwitcher, countSessions, serverShortcut } from './navigation';
import { useReports, type Reading } from './reports';
import { Overview } from './overview';
import { fail, toast, Toasts } from './toasts';
import { fitLists, useLens } from './glass';
import { fullTitle, moveTitles } from './moving';
import { findFile, type FileMatch, type FileReference } from './links';
import { Keys } from './keys';
import { Preferences, type Category } from './settings';
import { TabIcon } from './tab-icon';
import { fitTabs } from './tab-width';
import { SessionList, filterRows, groupRoster, StatusMark, unreadCompletions } from './session-list';
import { Applied, FilterMenu, filtering, noFilters, reachesBack } from './filters';
import { moveTo, pinKey, projectPin, sessionPin, shift, usePins, without } from './pins';
import { Servers, Palette, Launch, SearchHistory, Schedules, Inbox, type Notice, type Action } from './tools';
import { arrange, leaves, patch, place, sessionIn, showFile, readLayout, remove, replace, splitReason, type Layout, type Leaf, type Edge, type Side, type SavedLayout } from './layout';

type Pop = 'Commands' | 'Switch session' | 'Find' | 'Search' | 'New' | 'Schedule' | 'Schedule new' | 'Rename' | 'Save layout';
type Menu = { key: string; pane: string; x: number; y: number; roster?: boolean; folder?: string };
type Request = { key: string; jump?: { key: string; text?: string; position?: number }; options?: Attach };
type Destination = { account: Account; key: string; row?: string; position?: number; text?: string; path?: string; title?: string };
type SettingsLocation = { category: Category; server?: string };
type Target = Destination | { account: Account; page: Page; category?: Category; server?: string };
function deviceId(id: string) {
  const key = id + ':client';
  const existing = load<string>(key, '');
  if (existing) return existing;
  const value = newId();
  save(key, value);
  return value;
}
function layoutKey(id: string, windowId: string) {
  return id + (windowId === 'primary' ? ':layout' : ':window:' + windowId);
}
function stored(id: string, windowId: string) {
  return readLayout(load<SavedLayout | undefined>(layoutKey(id, windowId), undefined), windowId !== 'primary');
}
function sessionTabs(layout: Layout) {
  return leaves(layout.tree).flatMap(pane => pane.tabs.filter(key => !pageOf(key)).map(key => [key, pane.id] as [string, string]));
}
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
  document.documentElement.dataset.platform = host.windows?.platform ?? '';
  const content = host.content;
  host.content = async (id, edit) => {
    const result = await content(id, edit);
    if (edit === 'clear' || typeof edit === 'object' && ('write' in edit || 'key' in edit || 'remove' in edit)) {
      const channel = new BroadcastChannel('readings:' + id);
      channel.postMessage(edit === 'clear' ? 'clear' : 'changed');
      channel.close();
    }
    return result;
  };
  createRoot(document.getElementById('root')!).render(<App host={host}/>);
}
function App({ host }: { host: Host }) {
  const [reports] = useState(() => new Map<string, Reading>());
  const [rosters] = useState(() => new Map<string, Roster>());
  const [accounts, list] = useState<Account[]>();
  const [imported, finish] = useState<PreviousResult>();
  const windowId = host.windows?.id ?? 'primary';
  const activeKey = windowId === 'primary' ? 'active' : 'active:' + windowId;
  const [active, pick] = useState(load(activeKey, ''));
  const [adding, show] = useState<{ renew?: Account }>();
  const [destination, target] = useState<Target>();
  const [settings, configure] = useState<SettingsLocation>({ category: 'General' });
  const [epoch, reload] = useState(0);
  const [error, fail] = useState('');
  useEffect(() => {
    void host.list().then(async accounts => {
      await moveServers(accounts);
      const active = load(activeKey, '');
      await Promise.all(accounts.map(async account => {
        const { readingId } = account;
        if (!readingId) return;
        const { sessions, day, usage, quota } = await host.content(readingId, 'overview').catch(() => ({} as ContentResult));
        if (sessions) rosters.set(account.id, { sessions });
        const today = windowOf('day').from;
        if (quota || usage) reports.set(account.id, { day: today, usage: day === today ? usage : undefined,
          quota, saved: true, pending: new Map() });
      }));
      pick(active);
      list(accounts);
      if (!host.windows) return;
      for (const account of accounts) {
        let layout = stored(account.id, windowId);
        // Earlier detached layouts were filed under the original session.
        // Recover those tabs once, even if the original tab was closed.
        if (windowId === 'primary') {
          const prefix = 'cosy:' + account.id + ':window:[';
          for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) {
            const old = load<SavedLayout | undefined>(key.slice(5), undefined);
            if (!old || 'tree' in old || !old.tabs.length) continue;
            const panes = leaves(layout.tree);
            const first = panes[0]!;
            const tabs = [...first.tabs, ...old.tabs.filter(tab => !panes.some(p => p.tabs.includes(tab)))];
            layout = patch(layout, first.id, { tabs, active: first.active || old.active || tabs[0]!,
              titles: { ...old.titles, ...first.titles } });
            save(layoutKey(account.id, windowId), layout);
            localStorage.removeItem(key);
          }
        }
        const tabs = sessionTabs(layout);
        if (tabs.length && account.id !== active) void host.windows.register(account.id, tabs);
      }
      if (windowId !== 'primary') return;
      // Temporary profiles can share drafts with detached windows until the
      // last process exits. Reap only profiles the native host no longer owns.
      const stale = new Set(Object.keys(localStorage).map(key => /^cosy:(temporary-[a-f0-9-]+):/.exec(key)?.[1]));
      for (const id of stale) if (id && !accounts.some(account => account.id === id)) {
        void forgetFiles(id).then(() => forgetSettings(id), () => {
          alert(t('Some temporary attachments could not be cleared. Check local storage.'));
        });
      }
    }).catch(err => fail(errorText(err)));
  }, []);
  useEffect(() => {
    if (!accounts) return;
    return host.previousApp?.listen((result, first) => {
      if (first) return finish(result);
      void host.list().then(next => {
        list(current => [...current ?? [], ...next.filter(a => !current?.some(c => c.id === a.id))]);
        toast(broughtOver(result.servers), { ms: 6000 });
      }, err => fail(errorText(err)));
    });
  }, [!!accounts]);
  const account = accounts?.find(a => a.id === active) ?? accounts?.[0];
  const choose = (a: Account, next?: Target) => {
    if (adding) { reports.delete(a.id); rosters.delete(a.id); }
    target(next);
    list(prev => prev?.some(x => x.id === a.id) ? prev.map(x => x.id === a.id ? a : x) : [...(prev ?? []), a]);
    pick(a.id);
    if (!a.id.startsWith('memory-')) save(activeKey, a.id);
    reload(n => n + 1);
    show(undefined);
  };
  async function forget(id: string) {
    const cleanup = forgetFiles(id).catch(() => false);
    rosters.delete(id);
    reports.delete(id);
    forgetSettings(id);
    await host.remove(id);
    list(current => current?.filter(a => a.id !== id));
    if (await cleanup === false) alert(t('Server removed. Local attachment cleanup failed. Clear application storage before sharing this device.'));
  }
  if (error) return <p role="alert">{error}</p>;
  if (!accounts) return <Busy/>;
  if (imported) return <Welcome host={host} imported={imported}/>;
  if (!account) return <Servers host={host} choose={choose}/>;
  return <><div className="workspace"><Server.Provider value={account}><Workspace reports={reports} rosters={rosters} key={account.id + ':' + epoch} account={account} host={host} accounts={accounts}
    settings={settings} configure={configure} choose={choose} destination={destination} servers={renew => show({ renew })}
    forget={id => void forget(id).catch(e => fail(errorText(e)))}/></Server.Provider></div>
    {adding && <Servers host={host} renew={adding.renew} choose={choose} close={() => show(undefined)}/>}</>;
}
// The broker names the rows an app may join as a second writer. Claude keeps
// that fact in its terminal-sync state when a reader is already attached.
function offersLive(s?: SessionInfo) {
  const sync = s?.control?.terminalSync;
  return s?.attachMode === 'live' || s?.tool === 'claude' && !!sync?.supported && !!sync.active && sync.input !== 'answer-only';
}
function Workspace({ host, reports, rosters, account, servers, accounts, choose, forget, destination, settings, configure }: {
  settings: SettingsLocation; configure(to: SettingsLocation): void;
  host: Host; reports: Map<string, Reading>; rosters: Map<string, Roster>; account: Account; servers: (renew?: Account) => void; accounts: Account[];
  choose: (account: Account, to?: Target) => void; forget(id: string): void; destination?: Target;
}) {
  const { id } = account;
  const client = useMemo(() => host.client(id), [host, id]);
  const windows = host.windows;
  const windowId = windows?.id ?? 'primary';
  const detached = windowId !== 'primary';
  const transfers = useTransfers(client, id, detached ? windowId : 'main');
  const [layout, update] = useState(() => stored(id, windowId));
  const latest = useRef(layout);
  latest.current = layout;
  const [layouts, setLayouts] = useSaved<SavedLayout[]>(id + ':saved', []);
  const panes = useMemo(() => leaves(layout.tree), [layout.tree]);
  const focused = panes.find(p => p.id === layout.focus)!;
  const { active, tabs, side, file } = focused;
  const main = useRef<HTMLElement>(null);
  const [size, measure] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      measure({ width, height });
    });
    observer.observe(main.current!);
    return () => observer.disconnect();
  }, []);
  const { boxes, sashes } = arrange(layout, size.width, size.height);
  function disabled(pane: Leaf, edge: Edge) {
    return splitReason(panes.length, boxes.size === panes.length ? boxes.get(pane.id) : undefined, edge);
  }
  const [menu, context] = useState<Menu>();
  const [renaming, renameTab] = useState('');
  const [requests, showRequest] = useState<Record<string, Request>>({});
  const request = requests[focused.id];
  const jump = request?.key === active ? request.jump : undefined;
  useLayoutEffect(() => {
    save(layoutKey(id, windowId), layout);
  }, [layout]);
  // A separate window goes with its last tab, on whichever server that was.
  const used = useRef(false);
  useEffect(() => {
    if (panes.some(p => p.tabs.length)) used.current = true;
    else if (detached && used.current && accounts.every(a => a.id === id || !leaves(stored(a.id, windowId).tree).some(p => p.tabs.length))) window.close();
  }, [layout]);
  const registration = JSON.stringify(sessionTabs(layout));
  useLayoutEffect(() => {
    if (!windows) return;
    let current = true;
    void windows.register(id, sessionTabs(layout)).then(occupied => {
      if (current && occupied.length) update(layout => remove(layout, occupied));
    }, e => fail(errorText(e)));
    return () => { current = false; };
  }, [registration]);
  const [display, change] = useDisplay();
  const { scale, density, background, ide } = display;
  const [locale, setLocale] = useState(language);
  const [filters, setFilters] = useSaved<Record<string, Mode>>(id + ':filters', {});
  const { names, rename, learn } = useNames(accounts);
  const [clientId] = useState(() => deviceId(id));
  // Answers in a row that arrived before every agent had reported.
  const [partial, setPartial] = useState(0);
  const complete = !partial;
  const [sessions, setSessions] = useState<SessionInfo[]>(() => identities(rosters.get(id)?.sessions ?? []));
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
  const [keepsPins, supportPins] = useState<boolean>();
  const [clearing, clear] = useState<Notice[]>([]);
  const [all, setAll] = useSaved('everyServer', true);
  const [revision, rescan] = useState(0);
  // Every refresh also asks whether another device changed the pins.
  const [pinned, askPins] = useState(0);
  const feeds = useRef(new Map<string, AlertFeed>());
  const clickEvent = useRef<(e: AttentionEventView, from: Account) => void>(() => {});
  const [latency, setLatency] = useState(0);
  const [loading, pending] = useState(true);
  const [authorized, authorize] = useState(false);
  // Why the list cannot be read. Anything that just failed is a toast.
  const [error, trouble] = useState('');
  const [pop, modal] = useState<Pop>();
  const [directory, prefill] = useState<string>();
  function launch(path?: string) {
    if (!authorized) return;
    prefill(path);
    modal('New');
  }
  function pageFor(pane: Leaf) {
    return pageOf(pane.active) ?? (!pane.active && panes.length === 1 ? 'Overview' : undefined);
  }
  const page = pageFor(focused);
  const { category, server: inspected } = settings;
  const [filter, search] = useState('');
  const [criteria, apply] = useState(noFilters);
  const filtered = filtering(criteria);
  const [showHidden, hidden] = useSaved(id + ':hidden', false);
  const [folded, fold] = useSaved<string[]>(id + ':folded', []);
  const forgetClosed = useRef<() => void>(undefined);
  const [selected, select] = useState<string[]>([]);
  const [narrow, resize] = useState(window.innerWidth < 810);
  const [drawer, toggle] = useState(false);
  const visible = new Set(panes.filter(p => boxes.has(p.id)).map(pageFor));
  const home = visible.has('Overview');
  const multi = accounts.length > 1;
  const aggregate = all && multi;
  useReports(host, accounts, reports, home ? 'all' : authorized && visible.has('Settings') && category === 'Usage' ? 'quota' : undefined, revision);
  const previousRoute = useRef('');
  const restoringRoute = useRef(false);
  const cache = useRef(new Map<string, { title: string; rows: Row[] }>());
  const [recent, remember] = useState<{ path: string; key: string }[]>([]);
  const searchBox = useRef<HTMLInputElement>(null);
  const expanded = older || !!filter.trim() || reachesBack(criteria) || (searching && (pop === 'Switch session' || pop === 'Commands'));
  const byKey = useMemo(() => new Map(sessions.map(s => [sessionKey(s), s])), [sessions]);
  // Retain names for open tabs and back/forward navigation after search
  // closes. Fresh seven-day rows always take precedence over a past scan.
  const allByKey = useMemo(() => new Map(full?.sessions.map(s => [sessionKey(s), s])), [full]);
  const activeSession = byKey.get(active) ?? allByKey.get(active);
  const { pins, change: pin } = usePins(client, id, keepsPins, pinned, problem => fail(t(problem)));
  const pinnedKeys = useMemo(() => new Set(pins.map(pinKey)), [pins]);
  // A pinned session can be older than the list. Look it up once.
  const lost = authorized && !loading && pins.some(p => p.kind === 'session' && !byKey.has(pinKey(p)));
  const listed = useMemo(() => withHistory(sessions, expanded ? full?.sessions : full?.sessions.filter(s => pinnedKeys.has(sessionKey(s)))),
    [sessions, expanded, full, pinnedKeys]);
  const [pool] = useState(() => new Map<string, Conversation>());
  function reader(key: string) {
    let found = pool.get(key);
    if (!found) {
      const ref = sessionRef(key);
      const compact = id + ':compact:' + key;
      found = new Conversation(client, ref ?? { tool: '', id: '' },
        { load: () => load(compact, undefined), save: value => save(compact, value) },
        ref && account.readingId ? new Archive(host, account.readingId, key) : undefined);
    }
    pool.delete(key);
    pool.set(key, found);
    if (pool.size > 8) {
      const unused = [...pool.keys()].find(k => !panes.some(p => sessionIn(p) === k));
      if (unused !== undefined) release(unused);
    }
    return found;
  }
  function release(key: string) {
    pool.get(key)?.close();
    pool.delete(key);
  }
  // A session that was left stays connected for a minute, but not without its tab.
  useEffect(() => {
    for (const [key, reader] of pool) if (reader.held && !panes.some(p => p.tabs.includes(key))) reader.close();
  }, [layout.tree]);
  useEffect(() => () => pool.forEach(reader => reader.close()), []);
  // Commands sample the focused reader. Only its pane subscribes to frames.
  const conversation = reader(sessionIn(focused));
  const streams = useMemo(() => panes.map(p => ({ active: sessionIn(p), tabs: p.tabs })), [panes]);
  useHistory(host, account, pool, streams, pinnedKeys, sessions, authorized && reachable !== false);
  const state = conversation.snapshot();
  const session = page ? undefined : state.session?.info ?? activeSession;
  const actionsAllowed = state.historyMs !== undefined && state.compatible && state.session?.authority?.canMutate;
  const ready = authorized && !!active && !!session;
  const title = page ? t(page) : session?.title || focused.titles?.[active] || session?.id;
  useEffect(() => {
    document.title = title ? title + ' · cosyncing' : 'cosyncing';
    return () => { document.title = 'cosyncing'; };
  }, [title]);
  const closing = useRef(false);
  const inFlight = useRef<symbol>(undefined);
  const looking = useRef(false);
  const set = (patch: Partial<Layout>) => update(l => ({ ...l, ...patch }));
  useEffect(() => {
    const route = { id, active, ...(page === 'Settings' && { category, server: inspected }), ...(!page && { side, file }) };
    const key = JSON.stringify(route);
    if (previousRoute.current !== key || restoringRoute.current) {
      if (!previousRoute.current || restoringRoute.current) history.replaceState(route, '');
      else history.pushState(route, '');
      previousRoute.current = key;
      restoringRoute.current = false;
    }
    function popstate(event: PopStateEvent) {
      const state = event.state;
      if (state?.id !== id || typeof state.active !== 'string') return;
      const page = state.active ? pageOf(state.active) : 'Overview';
      if (!page && !byKey.has(state.active) && !allByKey.has(state.active) && !panes.some(p => p.tabs.includes(state.active))) return;
      restoringRoute.current = true;
      if (page) navigate(page, state.category, state.server);
      else open(state.active, { values: { side: state.side, file: state.file } });
    }
    window.addEventListener('popstate', popstate);
    return () => window.removeEventListener('popstate', popstate);
  }, [active, page, category, inspected, side, file, byKey, allByKey, panes]);
  function listFailure(error: unknown) {
    const message = errorText(error);
    if (message.includes('rejected the credential')) {
      forgetAnswers(account);
      if (account.readingId) void host.content(account.readingId, 'clear').catch(() => {});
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
      pool.forEach(reader => reader.close());
      pool.clear();
      showRequest({});
    }
    trouble(message);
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
  const wanted = expanded || lost && !full;
  useEffect(() => {
    if (authorized && wanted) void loadFull();
    return () => { fullRequest.current++; };
  }, [authorized, wanted]);
  async function refresh(force = false, periodic = false) {
    if (force) rescan(n => n + 1);
    askPins(n => n + 1);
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
      trouble('');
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
    if (!authorized) return;
    rosters.set(id, { sessions, complete, etag: recentTag.current, revision: cursor.current });
    if (complete) saveLater(host, account, 'list', () => ({ sessions: identities(sessions) }));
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
      if ('page' in destination) navigate(destination.page, destination.category, destination.server);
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
  useEffect(moveTitles, []);
  useEffect(fitLists, []);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = display.theme;
    root.dataset.density = density;
    root.dataset.reading = display.conversationWidth;
    root.style.fontSize = scale + 'px';
    root.style.setProperty('--gap', display.spacing + 'px');
    for (const [state, name] of Object.entries(display.marks)) root.style.setProperty('--state-' + state, stateColors[name] ? 'light-dark(' + stateColors[name] + ')' : null);
    root.dataset.unmarked = Object.entries(display.marks).filter(([, name]) => name === 'none').map(([state]) => state).join(' ');
    // The system can turn transparency off for every app.
    const plain = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
    const sync = () => {
      const glass = plain.matches ? 'solid' : display.glass;
      const through = glass !== 'solid' && !!windows?.glass;
      root.dataset.glass = glass;
      root.toggleAttribute('data-see-through', through);
      windows?.look(display.theme, through);
    };
    // A page in a frame can hold the focus of the window.
    const rest = () => root.toggleAttribute('data-resting', !document.hasFocus());
    const leave = () => { setTimeout(rest); };
    sync();
    rest();
    plain.addEventListener('change', sync);
    window.addEventListener('focus', rest);
    window.addEventListener('blur', leave);
    return () => {
      plain.removeEventListener('change', sync);
      window.removeEventListener('focus', rest);
      window.removeEventListener('blur', leave);
    };
  }, [display]);
  // The main process zooms, so it works in dialogs and on the start page too.
  useEffect(() => windows?.zoom(({ factor, say }) => {
    document.documentElement.style.setProperty('--zoom', String(factor));
    if (say) toast(formatMessage('Zoom {percent}%', { percent: Math.round(factor * 100) }), { kind: 'zoom', ms: 2000,
      action: factor === 1 ? undefined : { label: t('Reset'), run: () => windows.setZoom(1) } });
  }), []);
  useEffect(() => {
    if (!authorized) return;
    void client.request('health', null).then(health => {
      own(health.principal?.kind !== 'peer');
      supportPins(health.features?.pins === true);
      if (typeof health.machine === 'string') learn(id, health.machine);
    }, () => {});
  }, [authorized]);
  function focus(pane: string) {
    if (pane === layout.focus) return;
    select([]);
    set({ focus: pane });
  }
  function showLayout(next: Layout) {
    forgetClosed.current?.();
    update(next);
    select([]);
    modal(undefined);
    toggle(false);
  }
  function open(key: string, { options, title, jump, values, into = focused.id, edge, before }: {
    options?: Attach; title?: string; jump?: Request['jump']; values?: Partial<Leaf>; into?: string; edge?: Edge; before?: string;
  } = {}) {
    const existing = panes.find(p => p.tabs.includes(key));
    const page = pageOf(key);
    title ??= byKey.get(key)?.title ?? allByKey.get(key)?.title;
    function here() {
      if (closing.current) return;
      const current = latest.current;
      const panes = leaves(current.tree);
      const owner = panes.find(p => p.tabs.includes(key));
      const dest = owner ?? panes.find(p => p.id === into);
      if (!dest || edge && !owner && disabled(dest, edge)) return;
      let next = place(current, dest, key, title, owner ? undefined : edge, owner ? undefined : before);
      if (values) {
        const target = leaves(next.tree).find(p => p.id === next.focus)!;
        next = patch(next, next.focus, values.file && !values.file.startsWith('\0')
          ? { ...values, ...showFile(target, { path: values.file }) } : values);
      }
      if (!page) showRequest(current => ({ ...current, [next.focus]: { key, options, jump } }));
      showLayout(next);
    }
    if (!windows || existing || options || page) here();
    else void windows.focus(id, key, jump?.key, jump?.text, values?.file, jump?.position).then(elsewhere => {
      if (!elsewhere) here();
      else modal(undefined);
    }, e => fail(errorText(e)));
  }
  function restoreLayout(saved: SavedLayout) {
    showLayout(readLayout(saved));
    if (saved.bounds) void host.placement?.(saved.bounds).catch(e => fail(errorText(e)));
  }
  function closeTabs(keys: string[], emptyPane?: string) {
    select([]);
    update(remove(layout, keys, emptyPane));
    if (keys.length) forgetClosed.current = toast(t('Tab closed'), { ms: 2000, action: { label: t('Undo'), run: () => update(layout) } });
  }
  function navigate(where: Page, section?: Category, server?: string) {
    if (where === 'Settings' && section) configure({ category: section, server });
    open('page:' + where);
  }
  function panel(name: Side) {
    update(patch(layout, focused.id, { side: side === name ? undefined : name }));
  }
  function split(pane: Leaf, edge: Edge, key = pane.active) {
    const reason = disabled(pane, edge);
    if (reason) return fail(t(reason));
    if (key && !panes.some(p => p.tabs.includes(key))) open(key, { into: pane.id, edge });
    else showLayout(place(layout, pane, key, undefined, edge));
  }
  function tab(pane: Leaf, key: string): Tab {
    return { server: id, key, source: pane.id, title: pane.titles?.[key] || byKey.get(key)?.title };
  }
  const moveError = t('Could not move this tab. Try again.');
  async function move(pane: Leaf, key: string, to: 'main' | 'new') {
    if (!windows || !key) return;
    try {
      if (movingBlocked(id, pane, key)) { fail(moveError); return; }
      if (!pageOf(key) && !pane.tabs.includes(key) && await windows.focus(id, key)) return;
      await windows.move(tab(pane, key), to);
    } catch { fail(moveError); }
  }
  const dragging = useRef<string>(undefined);
  function lift(e: DragEvent, pane: Leaf, key: string) {
    if (windows && movingBlocked(id, pane, key)) {
      e.preventDefault();
      fail(moveError);
      return;
    }
    const ticket = dragging.current = newId();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(tabType, JSON.stringify({ server: id, session: key, source: pane.id, ticket }));
    windows?.drag(tab(pane, key), ticket);
  }
  function settle(e: DragEvent) {
    if (dragging.current) windows?.end(dragging.current, e.dataTransfer.dropEffect === 'none' && !e.buttons &&
      (e.screenX !== 0 || e.screenY !== 0));
    dragging.current = undefined;
  }
  function drop(ticket: string, item: Tab, target: Drop) {
    if (item.server !== id) return;
    if (ticket !== dragging.current) { windows?.drop(ticket, target); return; }
    const pane = panes.find(p => p.id === target.pane);
    if (!pane) return;
    dragging.current = undefined;
    windows?.end(ticket, false);
    if (panes.some(p => p.tabs.includes(item.key))) showLayout(place(layout, pane, item.key, item.title, target.edge, target.before));
    else open(item.key, { into: pane.id, edge: target.edge, before: target.before });
  }
  async function receive(event: WindowEvent) {
    if (!windows) return;
    const { server, key, title } = event.tab;
    if (event.kind === 'failed') { fail(moveError); return; }
    const local = server === id;
    if (event.kind === 'remove') {
      forgetClosed.current?.();
      if (local) {
        release(key);
        update(current => remove(current, [key]));
      }
      else save(layoutKey(server, windowId), remove(stored(server, windowId), [key]));
      return;
    }
    const from = accounts.find(a => a.id === server) ?? (await host.list()).find(a => a.id === server);
    if (event.kind === 'focus') {
      if (from) go({ account: from, key, row: event.row, text: event.text, position: event.position, path: event.path });
      return;
    }
    if (event.kind !== 'offer') return;
    const { ticket, drop } = event;
    const base = local ? layout : stored(server, windowId);
    const list = leaves(base.tree);
    const dest = list.find(p => p.id === (drop?.pane ?? base.focus));
    try {
      if (!from || !dest || drop && !local || drop?.edge && disabled(dest, drop.edge)) {
        await windows.confirm(ticket);
        return;
      }
      // Drafts and staged uploads share a session key across windows. Check
      // the destination can read them before releasing the source stream.
      if (!pageOf(key)) {
        const draft = server + ':draft:' + key;
        const text = localStorage.getItem('cosy:' + draft);
        if (text !== null && typeof JSON.parse(text) !== 'string') throw Error(moveError);
        await restoreFiles(draft);
      }
      const existing = list.find(p => p.tabs.includes(key));
      const next = existing ? place(base, existing, key) : place(base, dest, key, title, drop?.edge, drop?.before);
      if (closing.current || latest.current !== layout) { await windows.confirm(ticket); return; }
      if (!await windows.confirm(ticket, next.focus)) return;
      if (local) showLayout(next);
      else {
        save(layoutKey(server, windowId), next);
        choose(from);
      }
    } catch { await windows.confirm(ticket); }
  }
  const receiveEvent = useRef(receive);
  receiveEvent.current = receive;
  // A newer version of this app. The mark on Settings stays, the notice comes once.
  const [newer, mark] = useState('');
  const showUpdates = useRef(() => {});
  showUpdates.current = () => navigate('Updates');
  useEffect(() => host.release?.listen((version, say) => {
    mark(version);
    if (say) toast(formatMessage('cosyncing {version} is available', { version }),
      { kind: 'release', ms: 10000, action: { label: tr('updatesTitle'), run: () => showUpdates.current() } });
  }), []);
  useEffect(() => windows?.listen(event => void receiveEvent.current(event)), [windows]);
  function chooseEvent(event: AttentionEventView, from: Account) {
    const action = event.action;
    if (action.kind === 'open-session') {
      const type = event.kind === 'permission-required' ? 'permission-request' : event.kind === 'question-required' ? 'question-request' : undefined;
      go({ account: from, key: sessionKey({ id: action.sessionId, tool: action.tool }), title: event.sessionTitle,
        row: type && event.requestId && JSON.stringify([type, event.requestId]) });
      return;
    }
    const page = action.kind === 'open-attention-inbox' ? 'Notifications' : 'Settings';
    const category = action.kind === 'open-broker-health' ? 'Servers' : 'Usage';
    const server = category === 'Servers' ? from.id : undefined;
    if (from.id === id) navigate(page, category, server);
    else choose(from, { account: from, page, category, server });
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
  // Reachable, but their sign-in is missing or no longer accepted.
  const [refusing, setRefused] = useState(new Set<string>());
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
      if (result && roster.complete !== false) saveLater(host, other, 'list', () => ({ sessions: identities(roster.sessions) }));
      setOthers(prev => new Map(prev).set(key, roster));
      setRefused(prev => prev.has(key) ? new Set([...prev].filter(id => id !== key)) : prev);
    } catch (e) {
      if (!current()) return;
      if (errorText(e).includes('rejected the credential')) {
        setRefused(prev => prev.has(key) ? prev : new Set(prev).add(key));
        rosters.delete(key);
        reports.delete(key);
        forgetAnswers(other);
        if (other.readingId) void host.content(other.readingId, 'clear').catch(() => {});
      }
      setOthers(prev => new Map(prev).set(key, null));
    } finally { if (current()) reads.current.delete(key); }
  }
  useEffect(() => {
    const saved = accounts.filter(a => a.id !== id);
    if (!saved.length) return;
    function poll() {
      for (const other of saved) if (!document.hidden && !reads.current.has(other.id)) void readOther(other);
    }
    poll();
    const timer = setInterval(poll, 30000);
    return () => clearInterval(timer);
  }, [accounts, revision]);
  const followAttention = home || visible.has('Notifications') || visible.has('All servers');
  useEffect(() => {
    const saved = accounts.filter(a => a.id !== id);
    if (!saved.length || !followAttention && (detached || !alerts.enabled)) return;
    function poll() {
      for (const other of saved) {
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
    if (to.account.id !== id) {
      if (!windows) choose(to.account, to);
      else void windows.focus(to.account.id, to.key, to.row, to.text, to.path, to.position).then(elsewhere => {
        if (!elsewhere && !closing.current) choose(to.account, to);
      }, e => fail(errorText(e)));
      return;
    }
    open(to.key, { title: to.title, jump: to.row ? { key: to.row, text: to.text, position: to.position } : undefined,
      values: to.path ? { side: 'Files', file: to.path } : undefined });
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
        toast(results.some(r => r.status === 'rejected') ? t('No pending decisions on reachable servers. Check server access.') : t('No pending decisions.'));
        return;
      }
      const i = queue.findIndex(t => t.key === active && t.account.id === id && (!jump || t.row === jump.key));
      go(queue[(i + 1) % queue.length]!);
    } finally { looking.current = false; }
  }
  const recentLineage = useMemo(() => rosterLineage(sessions, showHidden), [sessions, showHidden]);
  const lineage = useMemo(() => listed === sessions ? recentLineage : rosterLineage(listed, showHidden),
    [listed, sessions, recentLineage, showHidden]);
  const rosterRows = useMemo(() => filterRows(lineage, { hidden: showHidden, background, ide }, filter), [lineage, showHidden, background, ide, filter]);
  const finished = useMemo(() => unreadCompletions(events), [events]);
  const { groups, kept, unfolded, pinned: places } = useMemo(() => groupRoster(lineage, { hidden: showHidden, background, ide }, filter, criteria, pins),
    [filter, showHidden, lineage, background, ide, criteria, pins]);
  const sessionActions: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...places.values(), ...groups.values()].flatMap(group =>
    group.filter(node => kept.has(node)).map(({ session: s, key, status }) => ({
      label: s.title || s.id, hint: project(s) + ' · ' + s.tool,
      icon: <><MessageSquare/><StatusMark status={status} unread={finished.has(key)}/></>, run: () => open(key),
    })));
  function switchServer(to: Account) {
    if (to.id !== id) choose(to);
  }
  const quick: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...sessionActions,
    ...[...pins.flatMap(p => p.kind === 'project' ? [p.path] : []), ...groups.keys()].map(path => ({ label: path.split(/[\\/]/).filter(Boolean).pop() ?? path, hint: path, icon: <Folder/>, run: () => {
      search(path); fold([]); toggle(true); set({ collapsed: false });
    } })),
    ...recent.map(f => ({ label: f.path, hint: t('Recent file'), icon: <FilesIcon/>, run: () => { go({ account, key: f.key, path: f.path }); } })),
  ];
  const commands: Action[] = pop !== 'Commands' ? [] : [
    { label: 'New session', shortcut: host.desktop ? 'Ctrl T' : 'Ctrl Alt N', disabled: authorized ? undefined : 'Updating', run: () => launch() },
    ...(!ready ? [{ label: 'Find in session', disabled: 'Open a session first', run: () => {} }] : []),
    { label: 'Next pending decision', shortcut: 'Alt N', run: next },
    { label: 'Search conversations', run: () => modal('Search') },
    ...accounts.map((to, i) => ({ label: tr('serverSwitchTo', { name: serverName(to, names) }),
      icon: <Monitor/>, hint: to.origin, shortcut: serverShortcut(i), run: () => switchServer(to) })),
    { label: 'Manage servers', run: () => navigate('Settings', 'Servers') },
    ...(['right', 'bottom'] as const).map(edge => ({ label: edge === 'right' ? 'Split right' : 'Split down',
      shortcut: edge === 'right' ? 'Ctrl \\' : 'Ctrl Shift \\', disabled: disabled(focused, edge), run: () => split(focused, edge) })),
    { label: 'Save layout', run: () => modal('Save layout') },
    ...layouts.map(l => ({ label: t('Restore') + ' ' + l.name, icon: <LayoutPanelLeft/>, run: () => restoreLayout(l) })),
    ...pages.map(p => ({ label: p, run: () => navigate(p) })),
    { label: 'Usage', run: () => navigate('Settings', 'Usage') },
    { label: 'Keyboard shortcuts', shortcut: 'F1', run: () => navigate('Settings', 'Shortcuts') },
    ...(windows && active ? [{ label: 'Move to new window', shortcut: 'Ctrl Shift N', run: () => move(focused, active, 'new') },
      ...(detached ? [{ label: 'Move to main window', run: () => move(focused, active, 'main') }] : [])] : []),
    ...(ready ? [
      { label: 'Find in session', shortcut: 'Ctrl F', run: () => modal('Find') },
      ...([['older', tr('sessionHistoryPreviousPrompt'), 'Alt ↑'], ['newer', 'Next user message', 'Alt ↓']] as const).map(([way, label, shortcut]) => ({
        label, shortcut, run: () => document.querySelector<HTMLElement>('.pane.focus [data-round=' + way + ']')?.click() })),
      { label: pinnedKeys.has(active) ? 'Unpin' : 'Pin', hint: session.title, icon: undefined, run: () => pin(pinnedKeys.has(active) ? without(active) : moveTo(sessionPin(active))) },
      { label: 'Focus composer', shortcut: 'Ctrl K', run: () => { requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane.focus [data-prompt]')?.focus()); } },
      { label: 'Hand back to terminal', disabled: actionsAllowed && session.control?.drive.state === 'driving' &&
        session.control.drive.handoffAvailable !== false ? undefined : 'Requires an active, supported Drive session',
        run: () => { if (confirm(t('Hand control back to the terminal?'))) void conversation.act({ kind: 'handoff' }).catch(e => fail(errorText(e))); } },
      { label: 'Rename session', run: () => { renameTab(active); modal('Rename'); } },
      { label: 'Schedule message', disabled: state.historyMs === undefined ? 'Updating' : undefined, run: () => modal('Schedule') },
      { label: session.appHidden ? 'Unhide session' : 'Hide session', run: () => {
        void client.request('visibility', { ...conversation.ref, hidden: !session.appHidden }).then(() => refresh(), e => fail(errorText(e)));
      } },
      ...(['Files', 'Changes', 'Status', 'Terminal', ...(display.debug ? ['Diagnostics'] : [])] as Side[]).map(name => ({ label: name, run: () => panel(name) })),
    ] : []),
    ...quick,
  ];
  useEffect(() => {
    function key(e: KeyboardEvent) {
      // An open drop-down list has the keys for itself.
      if (e.target instanceof HTMLOptionElement) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        const restore = document.querySelector<HTMLButtonElement>('.pane.focus .files.expanded [data-dock]');
        if (restore) { e.preventDefault(); restore.click(); return; }
      }
      if (e.key === 'Escape' && dragging.current) {
        host.windows?.end(dragging.current, false);
        dragging.current = undefined;
        return;
      }
      if (menu || e.defaultPrevented || e.isComposing || e.getModifierState('AltGraph') || document.querySelector('dialog[open]')) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const bare = !mod && !e.altKey && !(e.target as Element)?.closest('input,textarea,select,[contenteditable],[data-decision]');
      if (mod && e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        if (e.altKey) return;
        const to = accounts[Number(e.code.slice(5)) - 1];
        if (!to) return;
        switchServer(to);
      } else if (mod && k === 'p') modal(e.shiftKey ? 'Commands' : 'Switch session');
      else if (mod && (e.code === 'Backslash' || k === '\\')) split(focused, e.shiftKey ? 'bottom' : 'right');
      else if (mod && k === 'n' && e.shiftKey && windows && active) void move(focused, active, 'new');
      else if (k === 'f6' && panes.length > 1) {
        const next = panes[(panes.indexOf(focused) + (e.shiftKey ? -1 : 1) + panes.length) % panes.length]!;
        focus(next.id);
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane.focus')?.focus());
      }
      else if (k === 'f1') navigate('Settings', 'Shortcuts');
      else if (k === 'f5' || mod && k === 'r') void refresh(true);
      else if (e.altKey && !mod && (k === 'arrowleft' || k === 'arrowright')) history.go(k === 'arrowleft' ? -1 : 1);
      else if (mod && k === '1') {
        const last = sessionIn(focused) || tabs.findLast(key => !pageOf(key));
        if (last) open(last);
      }
      else if (mod && k === '2') navigate('Notifications');
      else if (mod && k === '3') navigate('Settings', 'Servers');
      else if (mod && k === '5') navigate('Transfers');
      else if (mod && (k === '4' || k === ',')) navigate('Settings');
      else if (mod && k === 'f' && !e.shiftKey && ready) modal('Find');
      else if (mod && k === 'f' || bare && k === '/') {
        toggle(true); set({ collapsed: false }); requestAnimationFrame(() => searchBox.current?.focus());
      } else if (mod && k === 'k') { requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane.focus [data-prompt]')?.focus()); }
      else if (mod && (k === 'n' || host.desktop && k === 't')) launch();
      // An open editor other than the prompt keeps Escape for itself.
      else if (k === 'escape' && !page && !drawer && document.querySelector('.pane.focus [data-stop]') && !(e.target as Element)?.closest('input,textarea:not([data-prompt]),select')) {
        document.querySelector<HTMLButtonElement>('.pane.focus .composer [data-stop]')?.click();
      }
      else if (mod && k === 'w' && active) closeTabs(selected.length ? selected : [active]);
      else if (mod && k === 'b') narrow ? toggle(!drawer) : set({ collapsed: !layout.collapsed });
      else if (e.altKey && !mod && k === 'n') next();
      else if (bare && k === '9' && tabs.length) open(tabs.at(-1)!);
      else if (bare && /^[1-8]$/.test(k) && tabs[+k - 1]) open(tabs[+k - 1]!);
      else if (tabs.length && (bare && (k === '[' || k === ']') || mod && k === 'tab')) {
        const by = k === '[' || e.shiftKey ? -1 : 1;
        open(tabs[(tabs.indexOf(active) + by + tabs.length) % tabs.length]!);
      }
      else if (k === 'escape') {
        if (drawer) toggle(false); else if (selected.length) select([]); else if (!page) update(patch(layout, focused.id, { side: undefined }));
      } else return;
      e.preventDefault();
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const emptyList = !authorized ? '' : filter || filtered ? t('No matching sessions') : t('No sessions in the last seven days.');
  const preview = !authorized && !error.includes('rejected the credential') && !!rosters.get(id);
  const heading = <div className="section-label"><small>{t('Projects')}</small>{preview && <small role="status">{t(reachable === false ? 'Offline' : 'Updating')}</small>}
    {!criteria.since && <button className="range" aria-pressed={older} onClick={() => showOlder(!older)}>
      {older && loadingFull ? t('Loading…') : older ? t('All sessions') : t('Last 7 days')}</button>}</div>;
  const roster = useMemo(() => <SessionList groups={groups} unfolded={unfolded} pinned={places} pins={pins} pin={authorized ? pin : undefined} heading={heading}
    settled={!!full && full.complete !== false} unread={finished} folded={folded} fold={fold} filter={filtered ? JSON.stringify([filter, criteria]) : filter}
    selected={page ? undefined : active} visible={panes.filter(p => boxes.has(p.id) && !pageOf(p.active)).map(p => p.active)}
    open={(key, beside) => {
      const edge = beside && (['right', 'bottom'] as const).find(edge => !disabled(focused, edge));
      if (edge) split(focused, edge, key);
      else open(key);
    }} lift={(e, key) => lift(e, panes.find(p => p.tabs.includes(key)) ?? focused, key)} settle={settle}
    menu={(on, x, y) => context({ ...on, x, y, pane: panes.find(p => p.tabs.includes(on.key))?.id ?? focused.id, roster: true })} create={authorized ? launch : undefined} density={density} scale={scale} empty={emptyList}
    loading={loading || expanded && loadingFull}/>,
    [groups, unfolded, places, pins, keepsPins, authorized, full, older, preview, reachable, finished, folded, page, layout, size, filter, density, scale, criteria, expanded, loadingFull, loading, emptyList, locale]);
  const sidebar = narrow ? drawer : !layout.collapsed;
  const targets = aggregate ? accounts : [account];
  const scope = multi && <div className="segments scope">{[false, true].map(value =>
    <button key={String(value)} aria-pressed={aggregate === value} onClick={() => setAll(value)}>
      {value ? tr('serverScopeAll') : tr('serverScopeCurrent')}</button>)}</div>;
  const notices = !home && !visible.has('Notifications') ? [] : targets.flatMap(from =>
    (from.id === id ? events : otherEvents.get(from.id) ?? []).map(event =>
      ({ account: from, event, name: multi ? serverName(from, names) : '' })))
    .filter(n => !clearing.some(c => c.account.id === n.account.id && c.event.id === n.event.id && c.event.revision === n.event.revision))
    .sort((a, b) => b.event.updatedAt - a.event.updatedAt);
  const loadingNotices = loading || targets.some(a => a.id !== id && !otherEvents.has(a.id));
  const otherLineage = useMemo(() => new Map((home && aggregate ? accounts : []).map(({ id }) =>
    [id, rosterLineage(others.get(id)?.sessions ?? identities(rosters.get(id)?.sessions ?? []), showHidden)])),
    [home, aggregate, accounts, others, showHidden]);
  const unread = targets.reduce((n, a) => n + (a.id === id ? events : otherEvents.get(a.id) ?? []).filter(e => !e.readAt).length, 0);
  const clearedSearch = useRef(0);
  const clearHistory = () => { clearedSearch.current = Date.now(); cache.current.clear(); remember([]); modal(undefined); };
  const style = { '--sidebar': layout.sidebar + 'px' } as CSSProperties;
  const name = serverName(account, names);
  const readable = authorized || preview;
  const rejected = error.includes('rejected the credential');
  const locked = new Set(refusing);
  if (rejected) locked.add(id); else locked.delete(id);
  const refused = (page?: Page) => loading ? <Busy/> : <div className="empty problem" role="alert"><strong>{name}</strong><p>{error}</p><div className="bar">
    {(page === 'Overview' || page === 'Notifications') && scope}
    {rejected && <button className="primary" onClick={() => servers(account)}>{t('Sign in again')}</button>}
    <button className="outline" onClick={() => refresh(true)}>{t('Retry')}</button>
    <button onClick={() => navigate('Settings', 'Servers')}>{t('Servers')}</button></div></div>;
  const menuPane = panes.find(p => p.id === menu?.pane);
  const menuSession = menu && (byKey.get(menu.key) ?? allByKey.get(menu.key));
  const actions: Action[] = [];
  function pinActions(key: string, item: Pin) {
    const at = pins.findIndex(p => pinKey(p) === key);
    actions.push({ label: at < 0 ? 'Pin' : 'Unpin', icon: at < 0 ? <PinIcon/> : <PinOff/>, group: true, run: () => pin(at < 0 ? moveTo(item) : without(key)) });
    if (at > 0) actions.push({ label: 'Move up', run: () => pin(shift(key, -1)) });
    if (at >= 0 && at < pins.length - 1) actions.push({ label: 'Move down', run: () => pin(shift(key, 1)) });
  }
  if (menu?.folder) {
    const path = menu.folder;
    actions.push({ label: 'New session', icon: <SquarePen/>, disabled: authorized ? undefined : 'Updating', run: () => launch(path) });
    if (authorized) pinActions('folder:' + path, projectPin(path));
    actions.push({ label: 'Copy path', group: true, run: () => void navigator.clipboard.writeText(path).catch(e => fail(errorText(e))) });
  } else if (menu && menuPane) {
    const { key, roster } = menu;
    const opened = menuPane.tabs.includes(key);
    const sessionTab = key && !pageOf(key);
    if (roster) actions.push({ label: 'Open', run: () => open(key) });
    if (sessionTab && key === active && !roster &&
        ((boxes.get(menuPane.id)?.width ?? 0) <= 520 || side)) {
      actions.push({ label: 'Find in session', icon: <Search/>, run: () => modal('Find') },
        { label: 'Review changes', icon: <GitCompare/>, run: () => panel('Changes') },
        { label: 'Browse files', icon: <FilesIcon/>, run: () => panel('Files') },
        { label: 'Terminal output', icon: <Terminal/>, run: () => panel('Terminal') });
    }
    for (const edge of ['right', 'bottom'] as const) {
      // The shortcuts act on the session in view, not on the row that was clicked.
      actions.push({ label: edge === 'right' ? (roster ? 'Open to the side' : 'Split right') : roster ? 'Open below' : 'Split down',
        icon: edge === 'right' ? <Columns2/> : <Rows2/>, shortcut: roster ? undefined : edge === 'right' ? 'Ctrl \\' : 'Ctrl Shift \\',
        group: !roster && edge === 'right', disabled: disabled(menuPane, edge), run: () => split(menuPane, edge, key) });
    }
    if (key && windows) {
      actions.push({ label: opened ? 'Move to new window' : 'Open in new window', icon: <PanelsTopLeft/>, shortcut: roster ? undefined : 'Ctrl Shift N', run: () => move(menuPane, key, 'new') });
      if (detached) actions.push({ label: 'Move to main window', run: () => move(menuPane, key, 'main') });
    }
    if (sessionTab && authorized) {
      pinActions(key, sessionPin(key));
      actions.push({ label: 'Rename', group: true, run: () => { renameTab(key); modal('Rename'); } },
        { label: menuSession?.appHidden ? 'Unhide session' : 'Hide session', run: () => {
          void client.request('visibility', { ...reader(key).ref, hidden: !menuSession?.appHidden }).then(() => refresh(), e => fail(errorText(e)));
        } });
    }
    const others = roster ? [] : menuPane.tabs.filter(t => t !== key);
    if (opened || !key) actions.push({ label: 'Close', group: true, shortcut: roster ? undefined : 'Ctrl W', run: () => closeTabs([key], key ? undefined : menuPane.id) });
    if (others.length) actions.push({ label: 'Close others', run: () => closeTabs(others) });
    if (others.length) actions.push({ label: 'Close all', run: () => closeTabs(menuPane.tabs) });
    if (!roster) actions.push({ label: 'Command palette', group: true, icon: <Command/>, shortcut: 'Ctrl Shift P', run: () => modal('Commands') });
  }
  function renderPage(page: Page, focused: boolean) {
    return <Guard key={page}><div className="page">
      {page === 'Settings' ? <Preferences scope={scope} all={aggregate} quota={of => reports.get(of)?.quota} category={category} server={inspected} select={(to, server) => navigate('Settings', to, server)}
        navigate={navigate} host={host} account={account} running={new Map(accounts.map(a =>
          [a.id, countSessions((a.id === id ? sessions : others.get(a.id)?.sessions) ?? [], { hidden: showHidden, background, ide }).running]))} accounts={accounts} client={authorized ? client : undefined} display={display} change={change} locale={locale} relocate={setLocale}
        hidden={showHidden} showHidden={hidden} overrides={Object.keys(filters).length} resetOverrides={() => setFilters({})}
        alerts={alerts} changeAlerts={changeAlerts} names={names} rename={rename} choose={to => { if (to.id !== id) choose(to); }}
        add={() => servers()} forget={forget}
        layouts={layouts} saveLayout={() => modal('Save layout')} restore={name => { const found = layouts.find(l => l.name === name); if (found) restoreLayout(found); }}
        drop={name => setLayouts(layouts.filter(l => l.name !== name))} clearHistory={clearHistory} historyEmpty={!cache.current.size && !recent.length}/> :
      page === 'Transfers' ? <Transfers manager={transfers} focused={focused}/> :
      page === 'Updates' ? <Updates accounts={accounts} host={host} names={names}/> :
      page === 'All servers' ? <AllServers accounts={accounts} names={names} host={host} active={id} choose={switchServer} manage={to => navigate('Settings', 'Servers', to)}
        recent={reachable === false ? null : { sessions, complete }} others={others} locked={locked} signIn={servers} reload={to => to.id === id ? refresh(true) : readOther(to, true)}
        unread={finished} otherUnread={otherUnread} open={go} background={background} ide={ide}/> :
      !authorized && !(page === 'Overview' && preview) &&
        !((page === 'Overview' || page === 'Notifications') && (aggregate || loading)) ? refused(page) :
      page === 'Notifications' ? <Inbox notices={notices} loading={loadingNotices} scope={scope}
        refresh={() => refresh(true)} act={markEvent}
        clear={clearing.length ? <button onClick={() => clear([])}>{t('Undo clear')} · {clearing.length}</button> :
          notices.some(n => n.event.state !== 'active') &&
            <button onClick={() => clear(notices.filter(n => n.event.state !== 'active'))}>{t('Clear resolved notifications')}</button>}/> :
      page === 'Scheduled sends' ? <section><header className="page-title"><h2>{t('Scheduled sends')}</h2>{scope}
        <button className="primary" onClick={() => modal('Schedule new')}><CalendarClock/>{t('Schedule new session')}</button></header>
        {targets.map(a => <Schedules account={a} key={a.id} client={host.client(a.id)} name={aggregate ? serverName(a, names) : ''}/>)}</section> :
      <Overview updating={preview} offline={reachable === false} retry={() => refresh(true)} sources={targets.map(a => ({ ...reports.get(a.id), account: a, name: serverName(a, names), color: accounts.indexOf(a),
        lineage: a.id === id ? recentLineage : otherLineage.get(a.id) ?? new Map(),
        complete: a.id === id ? authorized && complete : !!others.get(a.id) && others.get(a.id)?.complete !== false,
        selected: quotaSelection(a.id) ?? quotaSelection(id), unread: a.id === id ? finished : otherUnread.get(a.id) }))}
        scope={scope} host={host} accounts={accounts} revision={revision} notices={notices} loading={loadingNotices}
        hidden={showHidden} background={background} ide={ide} open={go} read={n => markEvent(n, false)}
        inbox={() => navigate('Notifications')} scheduled={() => navigate('Scheduled sends')}
        usage={() => navigate('Settings', 'Usage')} quota={() => navigate('Settings', 'Usage')}/>}
    </div></Guard>;
  }
  return <>
    {narrow && drawer && <button className="scrim" aria-label={t('Toggle sidebar')} onClick={() => toggle(false)}/>}
    {sidebar && <><nav style={style}><header><button className="brand" title={t('Overview')} aria-label="cosyncing" onClick={() => navigate('Overview')}>
        <img alt="" src="./cosyncing-lockup-horizontal.svg"/><img alt="" src="./cosyncing-lockup-horizontal-reverse.svg"/></button>
      <button title={t('Refresh')} onClick={() => refresh(true)}><RefreshCw/></button>
      <button title={t('Toggle sidebar')} onClick={() => narrow ? toggle(false) : set({ collapsed: true })}><PanelLeft/></button></header>
      <button title={t('New session')} disabled={!authorized} onClick={() => launch()}><SquarePen/>{t('New session')}</button>
      <button aria-current={page === 'Overview' ? 'page' : undefined} onClick={() => navigate('Overview')}><LayoutPanelLeft/>{t('Overview')}</button>
      <button aria-current={page === 'Notifications' ? 'page' : undefined} onClick={() => navigate('Notifications')}>
        <Bell/><span>{t('Notifications')}</span>{!!unread && <small>{unread}</small>}</button>
      <div className="search"><Search/><input placeholder={tr('sessionRosterSearchHint')} aria-label={t('Filter sessions')} ref={searchBox}
        value={filter} onChange={e => search(e.target.value)}/>{filter && <button aria-label={t('Reset')} onClick={() => search('')}><X/></button>}
        <FilterMenu rows={rosterRows} value={criteria} change={apply} hidden={{ value: showHidden, change: hidden }}/>
      </div>
      <Applied value={criteria} change={apply}/>
      {roster}
      {!complete && !expanded && <small className="hint" role="status" title={tr('sessionsIncompleteRosterBody')}>{tr('sessionsIncompleteRosterTitle')}</small>}
      {expanded && (fullError || full?.complete === false) && <small className="hint">{fullError || t('Incomplete list')}
        <button onClick={() => void loadFull(true)}>{t('Retry')}</button></small>}
      <div className="server"><ServerSwitcher account={account} accounts={accounts} names={names} others={others} locked={locked} hidden={showHidden} background={background} ide={ide}
        sessions={reachable === undefined ? undefined : reachable ? sessions : null} choose={switchServer} all={() => navigate('All servers')}
        add={() => servers()} manage={() => navigate('Settings', 'Servers')}/>
        {rejected ? <button className="offline" onClick={() => servers(account)}>{t('Sign in again')}</button> : reachable === false && <button className="offline" title={[error, t('Retry')].filter(Boolean).join('\n')} aria-label={t('Retry')} disabled={loading}
          onClick={() => { pending(true); void refresh(true); }}>{t('Offline')}<RefreshCw/></button>}
        <button title={t('Settings')} className={newer ? 'newer' : undefined} aria-current={page === 'Settings' ? 'page' : undefined} onClick={() => navigate('Settings')}><Settings/></button></div>
    </nav>{!narrow && <Splitter left value={layout.sidebar} set={sidebar => set({ sidebar })}/>}</>}
    <main style={style} ref={main}>
      <div className="panes">
        {panes.map(pane => {
          const box = boxes.get(pane.id);
          const page = pageFor(pane);
          const stream = sessionIn(pane);
          return <Guard key={pane.id}><Pane pane={pane} box={box} disabled={edge => disabled(pane, edge)} focused={focused === pane}
            right={!!box && box.x + box.width === size.width} sidebar={sidebar}
            content={box && (page ? renderPage(page, focused === pane) : !readable ? refused() : null)}
            toggle={() => narrow ? toggle(!drawer) : set({ collapsed: !layout.collapsed })}
            host={host} account={account} name={name} authorized={authorized} preview={preview} offline={reachable === false} conversation={reader(stream)}
            request={requests[pane.id]?.key === stream ? requests[pane.id] : undefined} cache={cache.current}
            byKey={byKey} allByKey={allByKey} lineage={lineage} finished={finished} transfers={transfers}
            latency={latency} filters={filters} setFilters={setFilters} display={display} fail={fail} setSessions={setSessions}
            recent={recent} remember={remember} modal={modal} open={open} context={context}
            focus={() => focus(pane.id)} close={closeTabs} split={edge => split(pane, edge)}
            set={values => update(current => patch(current, pane.id, values))}
            selected={focused === pane ? selected : []} select={select}
            lift={lift} settle={settle} drop={drop} find={pop === 'Find' && pane === focused}/>
          </Guard>;
        })}
        {sashes.map(({ node, box, length, offset, min, max }, index) =>
          <Splitter key={index} value={offset} set={value => set({ tree: replace(layout.tree, node, { ...node, ratio: value / length }) })}
            sash={{ vertical: node.vertical, min, max, length, style: { left: box.x, top: box.y, width: box.width, height: box.height } }}/>)}
      </div>
      <Toasts/>
    </main>
    {menu && (menuPane || menu.folder) && <TabMenu menu={menu} actions={actions} close={() => context(undefined)}/>}
    {(pop === 'Switch session' || pop === 'Commands') && <Palette find={pop === 'Switch session'} title={t(pop)}
      changed={query => setSearching(!!query.trim())} pending={searching && loadingFull}
      actions={pop === 'Commands' ? commands : quick} close={() => { setSearching(false); modal(undefined); }}/>}
    {pop === 'Search' && <SearchHistory source={{ host, server: account.readingId, after: clearedSearch.current }} close={() => modal(undefined)} entries={[...cache.current].reverse()}
      clear={clearHistory} go={(key, row, text, position) => open(key, { jump: { key: row, text, position } })}/>}
    {(pop === 'New' || pop === 'Schedule' || pop === 'Schedule new') && <Launch client={client} session={pop === 'Schedule new' ? undefined : session}
      directory={pop === 'New' ? directory : undefined}
      projects={[...new Set([...pins.flatMap(p => p.kind === 'project' ? [p.path] : []), ...sessions.flatMap(s => s.cwd || [])])]}
      schedule={pop !== 'New'} close={() => modal(undefined)} created={(s, mode, draft) => {
        if (draft) save(id + ':draft:' + sessionKey(s), draft);
        setSessions(list => [s, ...list]); open(sessionKey(s), { options: mode === 'resume' ? { mode, reason: 'create' } : { mode } });
      }}/>}
    {(pop === 'Rename' || pop === 'Save layout') && <Dialog title={t(pop)} close={() => modal(undefined)}>
      <form className="form" onSubmit={e => {
        e.preventDefault();
        const name = String(new FormData(e.currentTarget).get('name')).trim();
        if (!name) return;
        if (pop === 'Rename') void client.request('rename', { ...reader(renaming).ref, title: name }).then(() => refresh(true), e => fail(errorText(e)));
        else void Promise.resolve(host.placement?.()).then(bounds =>
          setLayouts([{ ...layout, name, bounds }, ...layouts.filter(l => l.name !== name)].slice(0, 20)),
          e => fail(errorText(e)));
        modal(undefined);
      }}><label>{t('Name')}<input name="name" autoFocus defaultValue={pop === 'Rename' ? (byKey.get(renaming) ?? allByKey.get(renaming))?.title ?? pool.get(renaming)?.snapshot().session?.info.title : ''} required/></label><button className="primary">{t('Save')}</button></form>
    </Dialog>}
  </>;
}

function TabMenu({ menu, actions, close }: { menu: { x: number; y: number }; actions: Action[]; close(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLens(ref);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.left = Math.max(4, Math.min(menu.x, innerWidth - el.offsetWidth - 4)) + 'px';
    el.style.top = Math.max(4, Math.min(menu.y, innerHeight - el.offsetHeight - 4)) + 'px';
    const trigger = document.activeElement;
    el.querySelector<HTMLButtonElement>('button:enabled')?.focus();
    const outside = (e: PointerEvent) => { if (!el.contains(e.target as Node)) close(); };
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      if (trigger instanceof HTMLElement && el.contains(document.activeElement)) trigger.focus();
    };
  }, [menu]);
  return <div ref={ref} className="tab-menu" role="menu" aria-label={t('More actions')} onKeyDown={e => {
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
    const index = buttons.indexOf(e.target as HTMLButtonElement);
    if (e.key === 'Escape' || e.key === 'Tab') close();
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') buttons[(index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }}>{actions.map((action, i) => <button key={i} className={i && action.group ? 'divided' : undefined} role="menuitem" aria-label={t(action.label)} disabled={!!action.disabled}
    title={action.disabled && t(action.disabled)} onClick={() => { close(); action.run(); }}>
    {action.icon}<span>{t(action.label)}</span>{action.disabled ? <small>{t(action.disabled)}</small> : action.shortcut && <Keys of={action.shortcut}/>}
  </button>)}</div>;
}

// Whole minutes only: a clock that ticks beside the text pulls the eye.
function Since({ start }: { start?: number }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  const minutes = start ? Math.floor((now - start) / 60000) : 0;
  return minutes > 0 ? <span title={new Date(start!).toLocaleTimeString(document.documentElement.lang)}>{elapsed(minutes * 60000)}</span> : null;
}

const tabType = 'application/x-session-tab';
function movingBlocked(id: string, pane: Leaf, key: string) {
  if (pageOf(key)) return false;
  return filesPending(id + ':draft:' + key) || key === pane.active &&
    !!document.querySelector('[data-pane="' + pane.id + '"] .composer[aria-busy=true]');
}
function Pane({ pane, box, disabled, focused, right, sidebar, content, toggle, host, account, name, authorized, preview, offline, conversation,
  request, cache, byKey, allByKey, lineage, finished, transfers, latency, filters, setFilters, display, fail, setSessions,
  recent, remember, modal, open, context, focus, close, split, set, selected, select, lift, settle, drop, find }: {
  pane: Leaf; box?: Bounds; disabled(edge: Edge): string | undefined; focused: boolean; right: boolean; sidebar: boolean; content?: ReactNode; toggle(): void;
  host: Host; account: Account; name: string; authorized: boolean; preview: boolean; offline: boolean; conversation: Conversation; request?: Request;
  cache: Map<string, { title: string; rows: Row[] }>; byKey: Map<string, SessionInfo>; allByKey: Map<string, SessionInfo>;
  lineage: ReturnType<typeof rosterLineage>; finished: Set<string>; transfers: ReturnType<typeof useTransfers>; latency: number;
  filters: Record<string, Mode>; setFilters(value: Record<string, Mode>): void; display: ReturnType<typeof useDisplay>[0];
  fail(message: string): void; setSessions: Dispatch<SetStateAction<SessionInfo[]>>;
  recent: { path: string; key: string }[]; remember(value: { path: string; key: string }[]): void;
  modal(value?: Pop): void; open(key: string): void; context(menu: Menu): void; focus(): void; close(keys: string[], empty?: string): void;
  split(edge: Edge): void; set(values: Partial<Leaf>): void; selected: string[]; select(keys: string[]): void;
  lift(e: DragEvent, pane: Leaf, key: string): void; settle(e: DragEvent): void;
  drop(ticket: string, item: Tab, target: Drop): void; find: boolean;
}) {
  const { id } = account;
  const { tabs, side } = pane;
  const active = sessionIn(pane);
  const page = !!pageOf(pane.active);
  // Beside the conversation while both fit, unless it was moved below. The
  // toolbar and the message box stay in reach either way.
  const fits = !box || box.width >= 580;
  const beside = fits && !pane.below;
  const panelWidth = Math.max(255, Math.min(pane.width, (box?.width ?? 1200) - 325));
  const panelMost = Math.max(200, Math.round(((box?.height ?? 900) - 40) * .6));
  const panelHeight = Math.max(200, Math.min(pane.height ?? 340, panelMost));
  const client = useMemo(() => host.client(id, pane.id), [host, id, pane.id]);
  const activeSession = byKey.get(active) ?? allByKey.get(active);
  const [review, reviewFile] = useState<string>();
  const [quoted, addQuote] = useState<{ text: string }>();
  const [location, anchor] = useState<FileLocation>();
  const [full, expand] = useState(false);

  const [jump, locate] = useState<Request['jump']>();
  const [zone, highlight] = useState<Edge | 'strip'>();
  const strip = useRef<HTMLDivElement>(null);
  const [{ room, font }, measure] = useState({ room: 0, font: '' });
  const [listed, listTabs] = useState<{ x: number; y: number }>();
  const [choice, choose] = useState<{ x: number; y: number; actions: Action[] }>();
  const looking = useRef({});
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const look = () => measure({ room: el.clientWidth, font: display.scale * .9 + 'px ' + getComputedStyle(el).fontFamily });
    const observer = new ResizeObserver(look);
    observer.observe(el);
    let current = true;
    void document.fonts.ready.then(() => { if (current) look(); });
    return () => { current = false; observer.disconnect(); };
  }, [!box, display.scale]);
  useLayoutEffect(() => { expand(false); anchor(undefined); locate(undefined); reviewFile(undefined); }, [active]);
  useLayoutEffect(() => { if (side !== 'Files' || page) { expand(false); anchor(undefined); } }, [side, page]);
  useLayoutEffect(() => { if (request?.jump) locate(request.jump); }, [request]);
  const quote = useCallback((text: string) => addQuote({ text }), []);
  const state = useSyncExternalStore(conversation.subscribe, conversation.snapshot);
  useLayoutEffect(() => {
    if (!active || !(preview || authorized)) return;
    void conversation.prepare();
    // In a browser another tab may want the session, and only one can have it.
    return () => host.desktop ? conversation.hold(60_000) : conversation.close();
  }, [conversation, preview || authorized]);
  // Until the first history since opening. A dropped connection keeps the page.
  const updating = state.historyMs === undefined;
  const opening = updating && !offline && (state.status === 'Connecting' || state.status === 'Online');
  // The list already tells what the session does.
  const known = opening && authorized ? lineage.get(active)?.status ?? activeSession?.status : undefined;
  const expanded = !page && side === 'Files' && full && !updating;
  const prior = useMemo(() => updating && state.rows.length ? previewRows(state.rows) : undefined, [updating, state.rows]);
  const reading = prior ? { ...state, rows: prior, compatible: false, outbox: undefined } : state;
  const searchWindow = state.findPage ?? reading;
  // Deleted since it was saved. A session seen in this window keeps its tab.
  const gone = !!prior && !state.loaded && !byKey.has(active) && !!state.feedback && /session (not found|does not exist)|unknown session/i.test(state.feedback);
  useLayoutEffect(() => {
    if (!gone) return;
    setSessions(list => list.filter(s => sessionKey(s) !== active));
    if (account.readingId) void host.content(account.readingId, { transcript: active, remove: true }).catch(() => {});
    close([active]);
  }, [gone]);
  const session = state.session?.info ?? activeSession;
  // One that took messages last time keeps its box while it loads. Typing can
  // start at once, sending waits for what is current.
  const writing = id + ':writes:' + active;
  const writes = useMemo(() => load(writing, false), [writing, updating]);
  const mayWrite = updating || !state.session ? undefined : state.session.authority?.prompt === 'full' && !!state.session.authority.canMutate;
  useEffect(() => { if (active && mayWrite !== undefined) save(writing, mayWrite || undefined); }, [writing, mayWrite]);
  // Without a message box, or after a failure, the reason stays in place.
  const lasting = state.occupied || state.status === 'Failed';
  // The header shows a lost connection. Say its reason once, not at every retry.
  const told = useRef('');
  useEffect(() => { if (state.status === 'Online') told.current = ''; }, [state.status]);
  useEffect(() => {
    if (!state.feedback || lasting) return;
    if (state.status === 'Online' || told.current !== state.feedback) toast(state.feedback, { failed: true, about: session?.title });
    told.current = state.feedback;
    conversation.dismiss();
  }, [state.feedback, lasting]);
  // Persist only the open tabs' labels. A restored inactive tab may be
  // outside the recent window and will have no live stream to supply one.
  const titles = useMemo(() => {
    const names: Record<string, string> = {};
    for (const key of tabs) {
      if (pageOf(key)) continue;
      const row = byKey.get(key) ?? allByKey.get(key);
      const title = (key === active && session?.title) || row?.title || pane.titles?.[key] || row?.id;
      if (title) names[key] = title;
    }
    return names;
  }, [tabs, active, session?.title, byKey, allByKey, pane.titles]);
  // A tab always shows its title and is never cut at the edge. The wheel moves
  // along those that do not fit, and a list holds them all.
  const [offset, shift] = useState(0);
  const turned = useRef(0);
  const { widths, back, end, first, stop } = fitTabs(tabs.map(label), font, room, offset);
  useLayoutEffect(() => {
    const at = tabs.indexOf(pane.active);
    if (at >= 0) shift(Math.max(back(at), Math.min(at, first)));
  }, [pane.active, tabs, room, font]);
  useEffect(() => {
    if (Object.keys(titles).length === Object.keys(pane.titles ?? {}).length &&
        tabs.every(key => titles[key] === pane.titles?.[key])) return;
    set({ titles });
  }, [titles, tabs, pane.titles]);
  useEffect(() => {
    if (!active || !authorized) return;
    let current = true;
    void conversation.prepare().then(() => {
      if (!current) return;
      const joined = conversation.held && conversation.snapshot().session?.authority?.canMutate;
      conversation.open(request?.options ?? (offersLive(activeSession) && !joined ? { mode: 'live' } : undefined), client);
    });
    return () => { current = false; stopReading(); };
  }, [conversation, authorized]);
  useEffect(() => {
    if (!active || !authorized || page || !box || !state.session?.restoreDrive) return;
    const restore = () => { if (!document.hidden) conversation.restoreOfferedDrive(); };
    restore();
    document.addEventListener('visibilitychange', restore);
    return () => document.removeEventListener('visibilitychange', restore);
  }, [conversation, authorized, active, page, !!box, state.session, state.compatible]);
  useEffect(() => {
    if (!active || !state.rows.length) return;
    cache.delete(active);
    const searchable = account.readingId ? previewRows(state.rows.slice(-100)) : previewRows(state.rows);
    cache.set(active, { title: session?.title || 'Session', rows: searchable });
    if (cache.size > 10) cache.delete(cache.keys().next().value!);
  }, [active, state.rows]);
  function panel(name: Side) {
    if (name === 'Changes') reviewFile(undefined);
    set({ side: side === name ? undefined : name });
  }
  function openFile(path: string, attachment?: Attachment, line?: number) {
    const tab = attachment ? { path: attachment.name, artifact: attachment.artifactKey ?? attachment.path } :
      { path: localPath(path, session?.cwd) };
    anchor({ path: tab.path, line });
    set({ side: 'Files', ...showFile(pane, tab) });
  }
  // A file a message names. One match opens, several let the reader choose.
  function lookUp(file: FileReference, at: { x: number; y: number }) {
    const here = looking.current = {};
    const show = ({ path, type }: FileMatch) => {
      if (type !== 'directory') return openFile(path, undefined, file.line);
      anchor({ folder: localPath(path, session?.cwd) });
      set({ side: 'Files' });
    };
    void findFile(client, conversation.ref, file, conversation.snapshot().rows).then(({ matches, more }) => {
      if (looking.current !== here) return;
      if (matches.length === 1 && !more) show(matches[0]!);
      else if (matches.length) choose({ ...at, actions: matches.slice(0, 20).map(match =>
        ({ label: localPath(match.path, session?.cwd), icon: match.type === 'directory' ? <Folder/> : <FileText/>, run: () => show(match) })) });
      else toast(formatMessage('{file} was not found', { file: file.path }), { ms: 4000 });
    }).catch(e => fail(errorText(e)));
  }
  const shows = filters[active] ?? (display.finalOnly ? 'answers' : display.hideTools ? 'concise' : 'full');
  const control = state.status === 'Offline' ? tr('sessionControlReconnecting') : state.status !== 'Online' ? t(state.status) :
    state.session?.authority?.prompt === 'answer-only' ? t('Answer only') : state.session?.authority?.prompt !== 'full' ? tr('sessionControlObserving') :
      session?.control?.terminalSync?.active ? tr('sessionControlSynced') : tr('sessionControlDriving');

  const waiting = !updating ? undefined : offline || state.status === 'Offline' ? t('Offline') :
    opening && (known || prior?.length) ? t('Updating') : undefined;

  const transcript = <Transcript key={active} client={client} state={reading} conversation={conversation} jump={jump}
    openFile={openFile} findFile={lookUp} quote={quote} mode={shows} updating={updating}/>;
  const previous = useRef<{ key: string; transcript: ReactNode }>(undefined);
  const [expired, expire] = useState(false);
  const switching = previous.current && previous.current.key !== active && !reading.rows.length &&
    !state.loaded && (state.status === 'Connecting' || state.status === 'Online') && !page && authorized;
  useLayoutEffect(() => {
    if (!switching) previous.current = !page && reading.rows.length ? { key: active, transcript } : undefined;
  });
  useLayoutEffect(() => {
    if (!switching) return;
    expire(false);
    const timer = setTimeout(() => expire(true), 120);
    return () => clearTimeout(timer);
  }, [switching, conversation]);
  // Not every agent names a subagent's session and its live entry alike.
  const kin = useRef<RosterNode['children']>([]);
  kin.current = lineage.get(active)?.children ?? [];
  const go = useRef(open);
  go.current = open;
  const visit = useCallback((agent: { key: string; title: string }) => {
    const child = kin.current.find(({ session: s }) => agent.key === 'agent:' + (s.nativeId ?? s.id)) ?? kin.current.find(node => node.session.title === agent.title);
    return child && (() => go.current(child.key));
  }, []);
  // Report refreshes and interactions with another pane leave the editor alone.
  const editor = useMemo(() => <>
    <div style={{ display: 'contents' }} inert={!!switching}>{switching ? expired ?
      <Busy shape="chat-lines" delay={0}/> : previous.current!.transcript : transcript}</div>
    {/* Returning to a session keeps the band's space, but shows it only once it is current. */}
    <div style={{ display: 'contents', visibility: updating ? 'hidden' : undefined }} inert={updating}>
      {(!updating || state.loaded) && <LiveBand key={'live' + active} account={id} state={state} conversation={conversation} visit={visit}/>}</div>
    {authorized && !state.occupied && (updating ? writes && (opening || state.status === 'Offline') || !prior && state.status === 'Offline' :
      state.attached || state.status === 'Offline') ?
      <Composer key={'composer' + active} desktop={host.desktop} dictate={host.dictate} account={id} state={state} conversation={conversation}
        opening={opening} last={state.left ?? activeSession} client={client} quoted={quoted} schedule={() => modal('Schedule')}/> :
      (switching || !!prior?.length) && <div className="composer-space" aria-hidden="true"/>}
  </>, [conversation, state, pane, session?.cwd, shows, jump, quoted, authorized, switching, expired, language, writes, opening, opening && activeSession]);
  if (!box) return null;
  // Status shows what is known so far. The other panels read the messages.
  const settled = !updating || side === 'Status' || authorized && (state.slow || !opening);
  const reason = disabled('right');
  function label(key: string) {
    const page = pageOf(key);
    return page ? t(page) : titles[key] || t('Session');
  }
  const dock = fits && box.height >= 480 && <button title={t(beside ? 'Move panel below' : 'Move panel to the side')} onClick={() => set({ below: beside })}>
    {beside ? <PanelBottom/> : <PanelRight/>}</button>;
  function area(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes(tabType)) return;
    if ((event.target as Element).closest('.tabs')) return 'strip';
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.x) / rect.width;
    const y = (event.clientY - rect.y - 40) / (rect.height - 40);
    const edge = Math.min(x, 1 - x) < Math.min(y, 1 - y) ? (x < .5 ? 'left' : 'right') : (y < .5 ? 'top' : 'bottom');
    if (Math.min(x, y, 1 - x, 1 - y) < .3 && !disabled(edge)) return edge;
  }
  return <div className={'pane' + (focused ? ' focus' : '') + (!box.y ? ' top' : '') + (right ? ' right' : '') + (!box.x && !sidebar ? ' left' : '')}
    data-pane={pane.id} tabIndex={-1} role="group" aria-label={label(pane.active)} onFocusCapture={focus} onPointerDownCapture={focus}
    style={{ left: box.x, top: box.y, width: box.width, height: box.height, '--panel': (beside ? panelWidth : panelHeight) + 'px' } as CSSProperties}
    onDragOver={e => {
      const areaName = area(e);
      highlight(areaName);
      if (areaName) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
    }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) highlight(undefined); }}
    onDrop={e => {
      highlight(undefined);
      const zone = area(e);
      if (!zone) return;
      e.preventDefault();
      const before = (e.target as Element).closest<HTMLElement>('.tab')?.dataset.key;
      try {
        const { ticket, session, ...item } = JSON.parse(e.dataTransfer.getData(tabType));
        if (typeof ticket === 'string') drop(ticket, { ...item, key: session }, { pane: pane.id, before: before ?? '', edge: zone === 'strip' ? undefined : zone });
      } catch { /* Ignore drops from other applications. */ }
    }}>
    <header className="tabs" inert={expanded}>{!sidebar && !box.x && !box.y && <button title={t('Toggle sidebar')} onClick={toggle}><PanelLeft/></button>}
      <div className="strip" ref={strip} onWheel={e => {
        if (!end || e.ctrlKey) return;
        turned.current += e.deltaY || e.deltaX;
        const by = Math.trunc(turned.current / 60);
        turned.current -= by * 60;
        if (by) shift(Math.max(0, Math.min(end, first + by)));
      }}>{tabs.slice(first, stop).map((key, i) => <div key={key} data-key={key} draggable
        style={{ width: widths[i] }}
        onContextMenu={e => { e.preventDefault(); context({ key, pane: pane.id, x: e.clientX, y: e.clientY }); }}
        onDragStart={e => lift(e, pane, key)} onDragEnd={e => { highlight(undefined); settle(e); }} className={'tab' + (key === pane.active ? ' selected' : '') + (selected.includes(key) ? ' marked' : '')}
        onAuxClick={e => { if (e.button === 1) close([key]); }}>
        <button aria-pressed={selected.includes(key)} title={pageOf(key) ? label(key) : fullTitle(label(key))} onClick={e => {
          if (e.ctrlKey || e.metaKey) select(selected.includes(key) ? selected.filter(t => t !== key) : [...selected, key]);
          else if (e.shiftKey && pane.active) {
            const from = tabs.indexOf(pane.active), to = tabs.indexOf(key);
            select(tabs.slice(Math.min(from, to), Math.max(from, to) + 1));
          } else open(key);
        }}><TabIcon tab={key} status={pageOf(key) || key === active && prior?.length && !known ? undefined : lineage.get(key)?.status ?? allByKey.get(key)?.status ?? (key === active ? session?.status : undefined)} unread={finished.has(key)}/><span className="truncate">{label(key)}</span></button>
        <button title={t(pageOf(key) ? 'Close' : 'Close session')} onClick={() => close(selected.includes(key) ? selected : [key])}><X/></button></div>)}</div>
      {stop - first < tabs.length && <button className="more-tabs" title={t('All tabs')} aria-haspopup="menu" onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        listTabs({ x: rect.left, y: rect.bottom });
      }}>{tabs.length}<ChevronDown/></button>}
      <button title={t(reason ?? 'Split right')} aria-label={t('Split right')} disabled={!!reason} onClick={() => split('right')}><Columns2/></button>
      <button title={t('More actions')} aria-haspopup="menu" onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        context({ pane: pane.id, key: pane.active, x: rect.left, y: rect.bottom });
      }}><MoreHorizontal/></button>
    </header>
    {choice && <TabMenu menu={choice} actions={choice.actions} close={() => choose(undefined)}/>}
    {listed && <TabMenu menu={listed} close={() => listTabs(undefined)} actions={tabs.map(key => ({
      label: label(key), icon: <TabIcon tab={key}/>, run: () => open(key) }))}/>}
    {zone && <div className={'drop ' + zone}>{t('Open here')}</div>}
    {content ?? (!active ? <div className="empty">
      <button onClick={() => modal('Switch session')}>{t('Switch session')}</button>
      <button title={t('Close')} onClick={() => close([], pane.id)}><X/></button>
    </div> : <div className={beside ? 'body' : 'body stacked'}>
        <section className="chat" inert={expanded}><header className="toolbar">
          <button className="session-heading" title={t('Session status')} aria-pressed={side === 'Status'} onClick={() => panel('Status')}>
            <strong className="truncate">{session?.title || titles[active] || t(state.status === 'Failed' ? 'Session' : 'Opening session…')}</strong>
            <small className="truncate">{[session && project(session), session?.tool].filter(Boolean).join(' / ')}</small>
          </button>
          <small className={'control' + (known || prior?.length && state.status !== 'Failed' && state.status !== 'Ended' ? ' updating' : state.status === 'Online' ? '' : ' waiting')}>
            {known ? <><StatusMark status={known} unread={finished.has(active)} words/> · </> :
              !updating && session && state.status === 'Online' && <><StatusMark status={lineage.get(active)?.status ?? session.status} unread={finished.has(active)} words/>
              {session.status === 'working' && <Since start={state.run?.startedAt}/>} · </>}{waiting ?? control}</small>
          {(state.status === 'Offline' || state.status === 'Ended') && <button className="reconnect" onClick={() => conversation.open()}>{t('Reconnect')}</button>}
          <button title={t('Find in session')} onClick={() => modal('Find')}><Search/></button>
          <button title={t('Review changes')} aria-pressed={side === 'Changes'} onClick={() => panel('Changes')}><GitCompare/></button>
          <button title={t('Browse files')} aria-pressed={side === 'Files'} onClick={() => panel('Files')}><FilesIcon/></button>
          {(side === 'Terminal' || state.rows.some(r => r.message.type === 'terminal-output')) &&
            <button title={t('Terminal output')} aria-pressed={side === 'Terminal'} onClick={() => panel('Terminal')}><Terminal/></button>}
        </header>
        {state.feedback && lasting && (state.status !== 'Failed' || !!prior?.length) && <div className="banner" role="status">{state.feedback}<span className="spacer"/>
          {state.status === 'Failed' && <button onClick={() => conversation.open()}>{t('Retry')}</button>}
          <button title={t('Dismiss')} onClick={() => conversation.dismiss()}><X/></button></div>}
        {opening && state.slow && !!prior?.length && <div className="banner" role="status">{t('The server is slow to answer. These are the saved messages.')}<span className="spacer"/>
          <button onClick={() => conversation.open()}>{t('Retry')}</button></div>}
        {focused && <Playback/>}
        {editor}
        </section>
        {side && !settled && <aside className="panel"><Busy shape="list"/></aside>}
        {side && settled && <>{beside ? <Splitter value={panelWidth} max={box.width - 325} set={width => set({ width })}/> :
          <Splitter below value={panelHeight} max={panelMost} set={height => set({ height })}/>}
          {side === 'Files' ? <Files key={active} account={id} pane={pane} set={set} target={conversation.ref} client={client}
            rows={state.rows} cwd={session?.cwd} location={location} anchor={anchor} expanded={expanded} expand={expand}
            openHtml={host.openHtml} transfers={transfers} dock={dock} quote={text => {
              expand(false);
              quote(text);
            }} remember={path => remember([{ key: active, path }, ...recent.filter(f => f.path !== path || f.key !== active)].slice(0, 20))}/> :
          <Panel title={t(side)} dock={dock} close={() => set({ side: undefined })}>
            {side === 'Diagnostics' ? <Diagnostics state={state} latency={latency}/> :
              side === 'Changes' ? <Changes key={active} cwd={session?.cwd} initial={review} client={client} target={conversation.ref} rows={state.rows}
                jump={key => locate({ key })}/> :
              side === 'Terminal' ? <TerminalOutput rows={state.rows}/> :
              <StatusPanel key={active} client={client} conversation={conversation} session={session} state={state}
                waiting={updating ? { status: known, text: waiting ?? control } : undefined} node={lineage.get(active)} server={name} open={open} fail={fail} mode={filters[active]}
                change={mode => {
                  const next = { ...filters };
                  if (mode) next[active] = mode;
                  else delete next[active];
                  setFilters(next);
                }}
                review={path => { reviewFile(path); set({ side: 'Changes' }); }}
                question={key => locate({ key })}
                opened={s => { setSessions(list => [s, ...list.filter(r => sessionKey(r) !== sessionKey(s))]); open(sessionKey(s)); }}/>}
          </Panel>}</>}
      </div>)}
    {find && <SearchHistory source={{ host, server: account.readingId }} start={state.disk?.start} close={() => { conversation.finishFind(); modal(undefined); }}
      more={{ older: searchWindow.older, newer: searchWindow.newer, pending: !!state.paging,
        error: state.pageError, load: newer => conversation.page(newer, true) }}
      entries={[[active, { title: session?.title || '', rows: searchWindow.rows }]]}
      go={(_key, row, text, position) => { conversation.finishFind(row); locate({ key: row, text, position }); modal(undefined); }}/>}
  </div>;
}
