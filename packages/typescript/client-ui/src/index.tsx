import { languages, language, changeLanguage, t } from './i18n';
import { Count } from './counts';
import { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDownToLine, ArrowLeft, Bell, CalendarClock, Command, Files as FilesIcon,
  Folder, GitCompare, LayoutPanelLeft, MessageSquare, Monitor, MoreHorizontal, PanelLeft, PanelsTopLeft,
  Plus, Search, Settings, SlidersHorizontal, RotateCcw, Trash2, SquareArrowOutUpRight, Terminal, X } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import type { Attach, Roster } from '@cosyncing/broker-client';
import { type Account, type Host, type Row, Conversation, sessionKey, project, errorText, newId } from '@cosyncing/client-core';
import { Dialog, Busy, Resource, Splitter, load, save, useSaved, forgetSettings } from './common';
import { Panel, Files, Changes, Diagnostics, SessionActions, TerminalOutput, type Attachment } from './panels';
import { Composer, Transcript } from './conversation';
import { RuntimeSettings, Usage } from './reports';
import { forgetFiles } from './uploads';
import { Transfers, useTransfers } from './transfers';
import { Playback, stopReading, VoiceSettings } from './voice';
import { Updates } from './updates';
import { AppearanceImport } from './appearance';
import { AllServers, ShortcutHelp } from './navigation';
import { Overview } from './overview';
import { Preferences, type Category } from './settings';
import { SessionList, sessionVisible, noFilters, RosterFilters } from './session-list';
import { Servers, Palette, Launch, SearchHistory, Schedules, Inbox, Devices, type Action } from './tools';

type Page = 'Overview' | 'Notifications' | 'Scheduled sends' | 'Settings' | 'Usage' | 'Transfers' | 'Updates' |
  'Keyboard shortcuts' | 'All servers';
type Pop = 'Commands' | 'Switch session' | 'Find' | 'Search' | 'New' | 'Schedule' | 'Schedule new' | 'Rename' | 'Save layout';
type Side = 'Files' | 'Changes' | 'Diagnostics' | 'Terminal' | 'Status';
type Layout = { name: string; tabs: string[]; titles?: Record<string, string>; active: string; sidebar: number; width: number; collapsed: boolean;
  side?: Side; bounds?: import('@cosyncing/client-core').Bounds; file?: string };
const empty: Layout = { name: '', tabs: [], active: '', sidebar: 258, width: 402, collapsed: false };
type Destination = { account: Account; key: string; row?: string; title?: string };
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
export function mount(host: Host) {
  createRoot(document.getElementById('root')!).render(<App host={host}/>);
}
function App({ host }: { host: Host }) {
  const [accounts, list] = useState<Account[]>();
  const [active, pick] = useState(initial?.[0] ?? load('active', ''));
  const [servers, show] = useState(false);
  const [destination, target] = useState<Destination>();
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
  const choose = (a: Account, next?: Destination) => {
    target(next);
    list(prev => prev?.some(x => x.id === a.id) ? prev : [...(prev ?? []), a]);
    pick(a.id);
    if (!initial && !a.id.startsWith('memory-')) save('active', a.id);
    reload(n => n + 1);
    show(false);
  };
  async function forget(id: string) {
    const cleanup = forgetFiles(id).catch(() => false);
    forgetSettings(id);
    await host.remove(id);
    list(await host.list());
    if (await cleanup === false) alert(t('Server removed. Local attachment cleanup failed. Clear application storage before sharing this device.'));
  }
  if (error) return <p role="alert">{error}</p>;
  if (!accounts) return <Busy/>;
  return <>{account ? <Workspace key={account.id + ':' + epoch} account={account} host={host}
    accounts={accounts} transfer={to => choose(to.account, to)} destination={destination}
    servers={() => show(true)}/> : <div className="empty"><button onClick={() => show(true)}>{t('Connect to a server')}</button></div>}
    {(servers || !account) && <Servers host={host} accounts={accounts} active={account?.id} choose={choose}
      close={() => show(false)} forget={id => void forget(id).catch(e => fail(errorText(e)))}/>}</>;
}
function Workspace({ host, account, servers, accounts, transfer, destination }: {
  host: Host; account: Account; servers: () => void; accounts: Account[];
  transfer: (to: Destination) => void; destination?: Destination;
}) {
  const { id } = account;
  const client = useMemo(() => host.client(id), [host, id]);
  const detached = initial?.[0] === id ? initial[1] : '';
  const transfers = useTransfers(client, id, detached || 'main');
  const [layout, update] = useSaved<Layout>(id + (detached ? ':window:' + detached : ':layout'),
    detached ? { ...empty, tabs: [detached], active: detached, collapsed: true } : empty);
  const [layouts, setLayouts] = useSaved<Layout[]>(id + ':saved', []);
  const [theme, setTheme] = useSaved('theme', 'system');
  const [locale, setLocale] = useState(language);
  const [scale, setScale] = useSaved('scale', 15);
  const [compact, density] = useSaved('compact', false);
  const [transcript, display] = useSaved<'full' | 'concise' | 'answers'>('transcript', load('hideTools', false) ? 'concise' : 'full');
  const [filters, setFilters] = useSaved<Record<string, 'full' | 'concise' | 'answers'>>(id + ':filters', {});
  const [background, showBackground] = useSaved('showBackground', false);
  const [ide, showIde] = useSaved('showIde', true);
  const [clientId] = useState(() => deviceId(id));
  const [complete, setComplete] = useState(true);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const recentTag = useRef<string>(undefined);
  const [full, setFull] = useState<Roster>();
  const [older, showOlder] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState('');
  const fullRequest = useRef(0);
  const [events, setEvents] = useState<AttentionEventView[]>([]);
  const [alerts, setAlerts] = useSaved(id + ':alerts', { enabled: false, sound: true, preview: false, requestsOnly: false });
  const [clearing, clear] = useState<AttentionEventView[]>([]);
  const deliveredEvents = useRef<Set<string>>(undefined);
  const clickEvent = useRef<(e: AttentionEventView) => void>(() => {});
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
  const dayStart = criteria.today ? new Date().setHours(0, 0, 0, 0) : 0;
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
  const listed = useMemo(() => {
    if (!expanded || !full) return sessions;
    const merged = [...sessions];
    for (const [key, row] of allByKey) if (!byKey.has(key)) merged.push(row);
    return merged;
  }, [expanded, full, sessions, allByKey, byKey]);
  const conversation = useMemo(() => {
    const [tool, session] = active ? JSON.parse(active) : ['', ''];
    return new Conversation(client, { tool, id: session });
  }, [active, client]);
  const state = useSyncExternalStore(conversation.subscribe, conversation.snapshot);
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
      recentTag.current = undefined;
      inFlight.current = undefined;
      fullRequest.current++;
      setLoadingFull(false);
      authorize(false);
      setFull(undefined);
      setSessions([]);
      setEvents([]);
      cache.current.clear();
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
  async function refresh(force = false) {
    if (force && authorized && expanded && !loadingFull) void loadFull(true);
    if (inFlight.current) return;
    const request = inFlight.current = Symbol();
    const current = () => !closing.current && request === inFlight.current;
    const start = performance.now();
    try {
      const result = await client.request('roster', { window: '7d', refresh: force, etag: recentTag.current });
      if (!current()) return;
      setLatency(performance.now() - start);
      authorize(true);
      if (result) {
        recentTag.current = result.etag;
        setComplete(result.complete !== false);
        setSessions(result.sessions);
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
    if (destination?.account.id === id) {
      open(destination.key, undefined, destination.title);
      if (destination.row) locate({ key: destination.row });
    }
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden || !detached && load(id + ':alerts', { enabled: false }).enabled) void refresh();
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
    conversation.open(intent);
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
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.density = compact ? 'compact' : 'regular';
    document.documentElement.style.fontSize = scale + 'px';
  }, [theme, scale, compact]);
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
  function openFile(path: string, attachment?: Attachment) { inspect(path); view(attachment); set({ side: 'Files' }); }
  function chooseEvent(event: AttentionEventView) {
    const action = event.action;
    if (action.kind === 'open-session') open(sessionKey({ id: action.sessionId, tool: action.tool }));
    else if (action.kind === 'open-usage-report') navigate('Usage');
    else if (action.kind === 'open-attention-inbox') navigate('Notifications');
    else navigate('Settings', action.kind === 'open-broker-health' ? 'Servers' : 'Managed agents');
  }
  function markEvent(event: AttentionEventView, dismiss: boolean) {
    void client.request('event', { clientId, id: event.id, revision: event.revision, dismiss })
      .then(() => refresh(), e => fail(errorText(e)));
  }
  clickEvent.current = chooseEvent;
  useEffect(() => {
    if (detached || loading) return;
    const last = deliveredEvents.current;
    const identity = (e: AttentionEventView) => e.id + ':' + e.presentationRevision;
    deliveredEvents.current = new Set(events.map(identity));
    if (!last || !alerts.enabled || document.hasFocus()) return;
    const sent = new Set<string>();
    for (const e of events) {
      const tag = e.collapseKey || e.dedupeKey;
      if (last.has(identity(e)) || sent.has(tag) || e.seenAt || e.readAt || !e.notificationType ||
          alerts.requestsOnly && e.severity !== 'action-required') continue;
      sent.add(tag);
      host.notify({ id, tag, title: 'cosyncing', silent: !alerts.sound,
        body: alerts.preview ? e.title + ' · ' + (e.sessionTitle ?? e.summary ?? '') : t('New activity in your workspace') }, () => {
        if (!closing.current) clickEvent.current(e);
      });
      if (sent.size >= 3) break;
    }
  }, [events, loading]);
  useEffect(() => {
    if (!clearing.length) return;
    const timer = setTimeout(() => {
      void client.request('clearEvents', { clientId, events: clearing.map(e => ({ eventId: e.id, revision: e.revision })) })
        .then(async () => { await refresh(); clear([]); }, e => { fail(errorText(e)); clear([]); });
    }, 6000);
    return () => clearTimeout(timer);
  }, [clearing]);
  const waiting = useMemo(() => sessions.filter(s => s.status === 'needs-input'), [sessions]);
  function go(to: Destination) {
    if (to.account.id !== id) { transfer(to); return; }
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
  const grouped = useMemo(() => {
    const lower = filter.trim().toLowerCase();
    const groups = new Map<string, SessionInfo[]>();
    for (const s of listed) {
      if (!sessionVisible(s, { hidden: showHidden, background, ide })) continue;
      if (criteria.status && s.status !== criteria.status || criteria.agent && s.tool !== criteria.agent ||
          criteria.today && (s.updatedAt ?? 0) < dayStart) continue;
      if (lower && ![s.title, s.id, s.cwd, project(s), s.tool, s.status].some(term => term?.toLowerCase().includes(lower))) continue;
      const name = s.cwd || project(s);
      const group = groups.get(name) ?? [];
      group.push(s);
      groups.set(name, group);
    }
    return groups;
  }, [filter, showHidden, listed, background, ide, criteria, dayStart]);
  const sessionActions: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...grouped.values()].flatMap(group => group.map(s => ({
    label: s.title || s.id, hint: project(s) + ' · ' + s.tool, icon: <MessageSquare/>, run: () => open(sessionKey(s)),
  })));
  const quick: Action[] = pop !== 'Commands' && pop !== 'Switch session' ? [] : [...sessionActions,
    ...[...grouped].map(([path, group]) => ({ label: project(group[0]!), hint: path, icon: <Folder/>, run: () => {
      search(path); fold([]); toggle(true); set({ collapsed: false });
    } })),
    ...recent.map(f => ({ label: f.path, hint: t('Recent file'), icon: <FilesIcon/>, run: () => { open(f.key); openFile(f.path); } })),
  ];
  const commands: Action[] = pop !== 'Commands' ? [] : [
    { label: 'New session', hint: host.desktop ? 'Ctrl T' : 'Ctrl Alt N', run: () => launch() },
    ...(!ready ? [{ label: 'Find in session', disabled: 'Open a session first', run: () => {} }] : []),
    { label: 'Next pending decision', hint: 'Alt N', run: next },
    { label: 'Search conversations', run: () => modal('Search') },
    { label: 'Manage servers', run: servers },
    { label: 'Save layout', run: () => modal('Save layout') },
    ...layouts.map(l => ({ label: t('Restore') + ' ' + l.name, icon: <LayoutPanelLeft/>, run: () => restoreLayout(l) })),
    ...(['Overview', 'All servers', 'Notifications', 'Scheduled sends', 'Transfers', 'Usage', 'Settings', 'Updates', 'Keyboard shortcuts'] as Page[])
      .map(p => ({ label: p, run: () => navigate(p) })),
    ...(ready ? [
      { label: 'Find in session', hint: 'Ctrl F', run: () => modal('Find') },
      { label: 'Focus composer', hint: 'Ctrl K', run: () => { visit(undefined); requestAnimationFrame(() => document.getElementById('prompt')?.focus()); } },
      { label: 'Hand back to terminal', disabled: actionsAllowed && session.control?.drive.state === 'driving' &&
        session.control.drive.handoffAvailable !== false ? undefined : 'Requires an active, supported Drive session',
        run: () => { if (confirm(t('Hand control back to the terminal?'))) void conversation.act({ kind: 'handoff' }).catch(e => fail(errorText(e))); } },
      { label: 'Rename session', run: () => modal('Rename') },
      { label: 'Schedule message', run: () => modal('Schedule') },
      { label: session.appHidden ? 'Unhide session' : 'Hide session', run: () => {
        void client.request('visibility', { ...conversation.ref, hidden: !session.appHidden }).then(() => refresh(), e => fail(errorText(e)));
      } },
      ...(['Files', 'Changes', 'Status', 'Terminal', 'Diagnostics'] as Side[]).map(name => ({ label: name, run: () => panel(name) })),
    ] : []),
    ...quick,
  ];
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!authorized || e.isComposing || e.getModifierState('AltGraph') || document.querySelector('dialog[open]')) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const bare = !mod && !e.altKey && !(e.target as Element)?.closest('input,textarea,select,[contenteditable],[data-decision]');
      if (mod && k === 'p') modal(e.shiftKey ? 'Commands' : 'Switch session');
      else if (k === 'f1') navigate('Keyboard shortcuts');
      else if (mod && (k === '=' || k === '+' || k === '-' || k === '0') && host.desktop) {
        setScale(k === '0' ? 15 : Math.max(13, Math.min(22, scale + (k === '-' ? -1 : 1))));
      }
      else if (k === 'f5' || mod && k === 'r') void refresh(true);
      else if (e.altKey && !mod && (k === 'arrowleft' || k === 'arrowright')) history.go(k === 'arrowleft' ? -1 : 1);
      else if (mod && k === '1') visit(undefined);
      else if (mod && k === '2') navigate('Notifications');
      else if (mod && k === '3') servers();
      else if (mod && k === '5') navigate('Transfers');
      else if (mod && (k === '4' || k === ',')) navigate('Settings');
      else if (mod && k === 'f' && !e.shiftKey && ready) modal('Find');
      else if (mod && k === 'f' || bare && k === '/') {
        toggle(true); set({ collapsed: false }); requestAnimationFrame(() => searchBox.current?.focus());
      } else if (mod && k === 'k') { visit(undefined); requestAnimationFrame(() => document.getElementById('prompt')?.focus()); }
      else if (mod && (k === 'n' || host.desktop && k === 't')) launch();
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
      setScale(s => Math.max(13, Math.min(22, s - Math.sign(e.deltaY))));
    }
    window.addEventListener('keydown', key);
    window.addEventListener('wheel', zoom, { passive: false });
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('wheel', zoom); };
  });
  const roster = useMemo(() => <SessionList groups={grouped} folded={folded} fold={fold} filter={filtered ? JSON.stringify([filter, criteria]) : filter}
    selected={page ? undefined : active} open={open} create={launch} compact={compact} scale={scale} loading={expanded && loadingFull}/>,
    [grouped, folded, page, active, tabs, filter, compact, scale, criteria, expanded, loadingFull, locale]);
  if (!authorized) return loading ? <Busy/> : <div className="empty"><p role="alert">{error}</p>
    <button onClick={() => refresh(true)}>{t('Retry')}</button><button onClick={servers}>{t('Servers')}</button></div>;
  const sidebar = narrow ? drawer : !layout.collapsed;
  const home = page === 'Overview' || !page && !active;
  const currentPage = home ? 'Overview' : page;
  const unread = events.filter(e => !e.readAt).length;
  const clearHistory = () => { cache.current.clear(); remember([]); modal(undefined); };
  const style = { '--sidebar': layout.sidebar + 'px', '--panel': layout.width + 'px' } as CSSProperties;
  const status = state.session?.authority?.prompt === 'full' ? 'Drive' : state.session?.authority?.prompt === 'answer-only' ? 'Answer only' : 'Observe';
  return <div className="workspace" style={style}>
    {narrow && drawer && <button className="scrim" aria-label={t('Toggle sidebar')} onClick={() => toggle(false)}/>}
    {sidebar && <><nav><header><button className="brand" title={t('Overview')} aria-label="cosyncing" onClick={() => navigate('Overview')}>
        <img alt="" src="./cosyncing-lockup-horizontal.svg"/><img alt="" src="./cosyncing-lockup-horizontal-reverse.svg"/></button>
      <button title={t('New session')} onClick={() => launch()}><Plus/></button></header>
      <div className="search"><Search/><input placeholder={t('Filter sessions')} aria-label={t('Filter sessions')} ref={searchBox}
        value={filter} onChange={e => search(e.target.value)}/>{filter && <button aria-label={t('Reset')} onClick={() => search('')}><X/></button>}
        <button title={t('Filters')} aria-expanded={refining} className={filtered ? 'applied' : ''}
          onClick={() => refine(!refining)}><SlidersHorizontal/></button>
      </div>
      {refining && <RosterFilters sessions={listed} value={criteria} change={apply}/>}
      {filtered && !refining && <button className="applied" onClick={() => apply(noFilters)}><X/>{t('Clear filters')}</button>}
      <button aria-current={home ? 'page' : undefined} onClick={() => navigate('Overview')}><LayoutPanelLeft/>{t('Overview')}</button>
      <button onClick={() => modal('Search')}><MessageSquare/>{t('Search conversations')}</button>
      <button aria-current={page === 'Notifications' ? 'page' : undefined} onClick={() => navigate('Notifications')}>
        <Bell/><span>{t('Notifications')}</span>{!!unread && <small>{unread}</small>}</button>
      <button aria-current={page === 'Scheduled sends' ? 'page' : undefined} onClick={() => navigate('Scheduled sends')}><CalendarClock/>{t('Scheduled sends')}</button>
      <button aria-current={page === 'Transfers' ? 'page' : undefined} onClick={() => navigate('Transfers')}><ArrowDownToLine/>{t('Transfers')}<small>{transfers.pending || (transfers.list.some(j => j.status === 'Failed') ? '!' : '')}</small></button>
      <div className="bar section-label"><small>{t('Projects')}</small><button title={t('Quick switch')} onClick={() => modal('Switch session')}><PanelsTopLeft/></button></div>
      {roster}
      {expanded && (fullError || full?.complete === false) && <small>{fullError || t('Incomplete list')}
        <button onClick={() => void loadFull(true)}>{t('Retry')}</button></small>}
      {!filter.trim() && <button className="range" aria-pressed={older} onClick={() => showOlder(!older)}>
        {older && loadingFull ? t('Loading…') : older ? t('Last 7 days') : t('Show older sessions')}</button>}
      <div className="server bar"><button title={account.origin} onClick={servers}><Monitor/><span className="truncate">{new URL(account.origin).host}</span></button>
        <button title={t('Settings')} aria-current={page === 'Settings' ? 'page' : undefined} onClick={() => navigate('Settings')}><Settings/></button></div>
    </nav>{!narrow && <Splitter left value={layout.sidebar} set={sidebar => set({ sidebar })}/>}</>}
    <main>
      <header className="tabs"><button title={t('Toggle sidebar')} onClick={() => narrow ? toggle(!drawer) : set({ collapsed: !layout.collapsed })}><PanelLeft/></button>
        {currentPage && <span className="crumb truncate">{new URL(account.origin).host}</span>}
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
          <button aria-pressed={selected.includes(key)} onClick={e => {
            if (e.ctrlKey || e.metaKey) select(selected.includes(key) ? selected.filter(t => t !== key) : [...selected, key]);
            else if (e.shiftKey && active) {
              const from = tabs.indexOf(active), to = tabs.indexOf(key);
              select(tabs.slice(Math.min(from, to), Math.max(from, to) + 1));
            } else open(key);
          }}><span className="truncate">{titles[key] || t('Session')}</span></button>
          <button title={t('Close session')} onClick={() => closeTab(key, selected.includes(key))}><X/></button></div>)}</div>
        <button onClick={() => modal('Commands')} title={t('Command palette')} aria-label={t('Command palette')}><Command/></button>
        <button onClick={() => modal('Save layout')} title={t('Save layout')}><LayoutPanelLeft/></button>
      </header>
      {!complete && <div role="alert">{t('Some sessions are unavailable.')}<button onClick={() => refresh(true)}>{t('Retry')}</button></div>}
      {error && <div role="alert">{error}<button onClick={() => refresh(true)}>{t('Retry')}</button><button onClick={servers}>{t('Servers')}</button></div>}
      {undo && <div className="bar toast">{t('Tab closed')}<button onClick={() => { update(undo); backup(undefined); }}>{t('Undo')}</button>
        <button title={t('Dismiss')} onClick={() => backup(undefined)}><X/></button></div>}
      {page || !active ? <div className="page" key={currentPage}>
        {page && (!home || active) && <button className="back" onClick={() => visit(undefined)}><ArrowLeft/>{t('Back to workspace')}</button>}
        {page === 'Notifications' ? <Inbox events={events.filter(e => !clearing.some(c => c.id === e.id && c.revision === e.revision))}
          refresh={() => refresh(true)} open={chooseEvent} act={markEvent}
          clear={clearing.length ? <button onClick={() => clear([])}>{t('Undo clear')} · {clearing.length}</button> :
            <button onClick={() => clear(events.filter(e => e.state !== 'active'))} disabled={!events.some(e => e.state !== 'active')}>{t('Clear resolved notifications')}</button>}/> :
        page === 'Transfers' ? <Transfers manager={transfers}/> :
        page === 'Updates' ? <Updates accounts={accounts} host={host}/> :
        page === 'Keyboard shortcuts' ? <ShortcutHelp desktop={host.desktop}/> :
        page === 'All servers' ? <section className="overview"><header><h2>{t(page)}</h2>
          <button onClick={() => navigate('Overview')}>{t('This server')}</button></header>
          <AllServers accounts={accounts} host={host} open={go} background={background} ide={ide} scale={scale}/></section> :
        page === 'Scheduled sends' ? <Schedules client={client} add={() => modal('Schedule new')}/> :
        page === 'Settings' ? <Preferences category={category} select={selectCategory} navigate={navigate} sections={{
          Display: <>
          <div className="bar"><h3>{t('Display')}</h3>
            <button onClick={() => { setTheme('system'); setScale(15); density(false); }}>
              <RotateCcw/>{t('Reset appearance')}</button>
          </div>
          <label>{t('Language')}<select value={locale} onChange={e => { changeLanguage(e.target.value); setLocale(e.target.value); }}>
            <option value="">{t('System')}</option>{Object.entries(languages).map(([id, name]) =>
              <option key={id} value={id}>{name}</option>)}</select></label>
          <label>{t('Appearance')}<select value={theme} onChange={e => setTheme(e.target.value)}>
          <option value="system">{t('System')}</option><option value="light">{t('Light')}</option><option value="dark">{t('Dark')}</option></select></label>
          <label>{t('Text size')}<span className="scale"><input aria-label={t('Text size')} type="range" min="13" max="22" value={scale} onChange={e => setScale(+e.target.value)}/><small>{scale} px</small></span></label>
          <label><input type="checkbox" checked={compact} onChange={e => density(e.target.checked)}/>{t('Compact sidebar')}</label>
          {host.importAppearance && <AppearanceImport current={{ language: locale, theme, scale, compact }}
            review={host.importAppearance} apply={values => {
              if (values.theme !== undefined) setTheme(values.theme);
              if (values.language !== undefined) { changeLanguage(values.language); setLocale(values.language); }
              if (values.scale !== undefined) setScale(values.scale);
              if (values.compact !== undefined) density(values.compact);
            }}/>}
          <label>{t('Transcript')}<select aria-label={t('Transcript')} value={transcript} onChange={e => {
            const value = e.target.value;
            if (value === 'full' || value === 'concise' || value === 'answers') display(value);
          }}><option value="full">{t('Full detail')}</option><option value="concise">{t('Hide routine tool calls')}</option>
            <option value="answers">{t('Final answers')}</option></select></label>
          <h3>{t('Session visibility')}</h3>
          <label><input type="checkbox" checked={showHidden} onChange={e => hidden(e.target.checked)}/>{t('Include hidden sessions')}</label>
          <label><input type="checkbox" checked={background} onChange={e => showBackground(e.target.checked)}/>{t('Show background sessions')}</label>
          <label><input type="checkbox" checked={ide} onChange={e => showIde(e.target.checked)}/>{t('Show IDE sessions')}</label>
          </>,
          Notifications: <>
          <h3>{t('Notifications')}</h3>
          <label><input type="checkbox" checked={alerts.enabled} onChange={async e => {
            const enabled = e.target.checked;
            if (enabled && !host.desktop && (!('Notification' in window) || await Notification.requestPermission() !== 'granted')) {
              fail(t('Notification permission unavailable.')); return;
            }
            setAlerts({ ...alerts, enabled });
          }}/>{t('Notify while the workspace is in the background')}</label>
          {alerts.enabled && (['sound', 'preview', 'requestsOnly'] as const).map(key =>
            <label key={key}><input type="checkbox" checked={alerts[key]} onChange={() => setAlerts({ ...alerts, [key]: !alerts[key] })}/>
              {t({ sound: 'Sound', preview: 'Include message previews', requestsOnly: 'Only when action is required' }[key])}</label>)}
          <button className="outline" disabled={!alerts.enabled} onClick={() =>
            host.notify({ id, tag: 'test', title: 'cosyncing', body: t('Test notification'), silent: !alerts.sound },
              () => { if (!closing.current) navigate('Notifications'); })}>
            <Bell/>{t('Send test notification')}</button>
          </>,
          Voice: <VoiceSettings key={locale} check={host.speechAvailable}/>,
          'Managed agents': <RuntimeSettings client={client}/>,
          Servers: <>
            <h3>{t('Servers')}</h3>
            <div className="bar"><span className="truncate">{account.origin}</span>
              <button className="outline" onClick={servers}>{t('Manage servers')}</button></div>
            <Devices client={client} origin={account.origin}/>
            <details><summary>{t('Server health')}</summary>
              <Resource query={() => client.request('health', null)}>{data => <pre>{JSON.stringify(data, null, 2)}</pre>}</Resource>
            </details>
          </>,
          General: <>
            <h3>{t('Saved layouts')}</h3>
            {layouts.map(l => <div key={l.name} className="bar">
              <button className="truncate" onClick={() => restoreLayout(l)}><LayoutPanelLeft/><span className="truncate">{l.name}</span></button>
              <button title={t('Delete layout')} onClick={() => {
                if (confirm(t('Delete this saved layout?'))) setLayouts(layouts.filter(item => item.name !== l.name));
              }}><Trash2/></button>
            </div>)}
            <button className="outline" onClick={() => modal('Save layout')}><Plus/>{t('Save layout')}</button>
            <h3>{t('Storage')}</h3>
            <button className="outline" disabled={!cache.current.size && !recent.length} onClick={clearHistory}>
              {t('Clear local search history')}</button>
            <small>{t('Clear the search index and recent file shortcuts in this window. Keeps drafts and conversations.')}</small>
          </>,
        }}/> :
        page === 'Usage' ? <Usage account={account} accounts={accounts} host={host}/> :
        <Overview client={client} sessions={sessions} events={events} complete={complete}
          hidden={showHidden} background={background} ide={ide} open={open} all={() => navigate('All servers')}
          create={() => launch()} usage={() => navigate('Usage')}
          read={event => { chooseEvent(event); markEvent(event, false); }}/>}
      </div> : <div className="body">
        <section className="chat"><header className="toolbar">
          <button className="session-heading truncate" title={t('Session status')} aria-pressed={side === 'Status'} onClick={() => panel('Status')}>
            <strong className="truncate">{session?.title || t('Opening session…')}</strong>
            <small className="truncate">{session?.tool} · {t(state.status === 'Online' ? status : state.status)} · {new URL(account.origin).host} · {session && project(session)}</small>
          </button>
          <div className="spacer"/>
          {state.session?.joinExisting && <button onClick={() => conversation.open({ mode: 'resume', reason: 'join-existing',
            owner: state.session?.joinExisting?.ownerRevision })}>{t('Join')}</button>}
          {state.session?.restoreDrive && <button onClick={() => conversation.open({ mode: 'resume', reason: 'app-restore' })}>{t('Drive')}</button>}
          {state.compatible && !actionsAllowed && session?.control?.drive &&
            (session.control.drive.takeoverAvailable ?? session.control.drive.supported) &&
            <button onClick={() => { if (confirm(t('Take over control of this session?'))) conversation.open({
              mode: session.control?.drive.takeoverMode === 'live' ? 'live' : 'resume', reason: 'takeover' }); }}>{t('Take over')}</button>}
          {state.status === 'Offline' && <button onClick={() => conversation.open()}>{t('Reconnect')}</button>}
          <button title={t('Find in session')} onClick={() => modal('Find')}><Search/></button>
          <button title={t('Review changes')} aria-pressed={side === 'Changes'} onClick={() => panel('Changes')}><GitCompare/></button>
          <button title={t('Browse files')} aria-pressed={side === 'Files'} onClick={() => panel('Files')}><FilesIcon/></button>
          <button title={t('Terminal output')} aria-pressed={side === 'Terminal'} onClick={() => panel('Terminal')}><Terminal/></button>
          {host.detach && !detached && <button title={t('Open in separate window')} onClick={() => {
            void host.detach!(id, conversation.ref).then(() => closeTab(active), e => fail(errorText(e)));
          }}><SquareArrowOutUpRight/></button>}
          <button title={t('More actions')} onClick={() => modal('Commands')}><MoreHorizontal/></button>
        </header>
        {state.feedback && <div role="status">{state.feedback}</div>}
        <Playback/>
        <Transcript key={active} state={state} conversation={conversation} jump={jump} openFile={openFile} quote={quote}
          mode={filters[active] ?? transcript}/>
        {authorized && !state.occupied && (state.attached || state.status !== 'Connecting') &&
          <Composer key={'composer' + active} desktop={host.desktop} dictate={host.dictate} account={id} state={state} conversation={conversation} client={client} quoted={quoted}/>}
        </section>
        {side && <><Splitter value={layout.width} set={width => set({ width })}/>
          <Panel title={t(side)} close={() => set({ side: undefined })}>
            {side === 'Diagnostics' ? <Diagnostics state={state} latency={latency}/> :
              side === 'Files' ? <Files key={active + (delivery?.artifactKey ?? file)} artifact={delivery} target={conversation.ref} initial={file} client={client} openHtml={host.openHtml} transfers={transfers}
                opened={path => { inspect(path); remember([{ key: active, path }, ...recent.filter(f => f.path !== path || f.key !== active)].slice(0, 20)); }}/> :
              side === 'Changes' ? <Changes key={active} client={client} target={conversation.ref} rows={state.rows} jump={key => locate({ key })}/> :
              side === 'Terminal' ? <TerminalOutput rows={state.rows}/> :
              <><p>{status} · {state.status}</p><p>{session?.cwd}</p>
                <p>{[session?.currentModel?.label || session?.model, session?.currentModel?.reasoningEffort,
                  session?.currentServiceTier, session?.currentAgent, session?.currentMode].filter(Boolean).join(' · ')}</p>
                <p>{[session?.launchSurface, session?.attachMode, session?.status].filter(Boolean).join(' · ')}</p>
                {state.rows.slice().reverse().flatMap(({ message }) =>
                  message.type === 'token-count' ? [message] :
                    message.type === 'run-summary' && message.tokens ? [message.tokens] : []
                ).slice(0, 1).map(usage => <section key="latest"><h3>{t('Latest token report')}</h3>
                  {(['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const).map(field =>
                    usage[field] !== undefined && <div className="bar" key={field}>
                      <span>{t({ input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write',
                        cost: 'Estimated cost' }[field])}</span><b>{field === 'cost'
                          ? usage[field].toLocaleString(document.documentElement.lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
                          : <Count session value={usage[field]}/>}</b></div>)}
                </section>)}
                <label>{t('Transcript')}<select aria-label={t('Transcript')} value={filters[active] ?? ''} onChange={e => {
                  const next = { ...filters };
                  const value = e.target.value;
                  if (value === 'full' || value === 'answers' || value === 'concise') next[active] = value;
                  else delete next[active];
                  setFilters(next);
                }}><option value="">{t('Use global setting')}</option><option value="full">{t('Full detail')}</option>
                  <option value="concise">{t('Hide routine tools')}</option><option value="answers">{t('Final answers')}</option>
                </select></label>
                {session && sessions.filter(s => s.tool === session.tool && (s.parentThreadId && s.parentThreadId === session.nativeId ||
                  session.parentThreadId && s.nativeId === session.parentThreadId)).map(s =>
                    <button key={sessionKey(s)} onClick={() => open(sessionKey(s))}>{s.nativeId === session.parentThreadId ? t('Parent') : t('Child')} · {s.title || s.id}</button>)}
                {session && <SessionActions key={active} client={client} conversation={conversation} session={session}
                  enabled={!!actionsAllowed} opened={s => { setSessions(list => [s, ...list.filter(r => sessionKey(r) !== sessionKey(s))]); open(sessionKey(s)); }}/>}
                {session?.terminalSyncHint && <pre>{session.terminalSyncHint.command}</pre>}
                {actionsAllowed && session?.control?.drive.state === 'driving' && session.control.drive.handoffAvailable !== false &&
                  <button onClick={() => conversation.act({ kind: 'handoff' }).catch(e => fail(errorText(e)))}>{t('Hand back to terminal')}</button>}</>}
          </Panel></>}
      </div>}
    </main>
    {(pop === 'Switch session' || pop === 'Commands') && <Palette find={pop === 'Switch session'} title={t(pop)}
      changed={query => setSearching(!!query.trim())} pending={searching && loadingFull}
      actions={pop === 'Commands' ? commands : quick} close={() => { setSearching(false); modal(undefined); }}/>}
    {(pop === 'Find' || pop === 'Search') && <SearchHistory close={() => modal(undefined)}
      more={pop === 'Find' ? { cursor: state.older, pending: !!state.paging, load: () => conversation.page() } : undefined}
      entries={pop === 'Find' ? [[active, { title: session?.title || '', rows: state.rows }]] : [...cache.current].reverse()}
      clear={pop === 'Search' ? clearHistory : undefined}
      go={(key, row, text) => { open(key); locate({ key: row, text }); }}/> }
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
  </div>;
}
