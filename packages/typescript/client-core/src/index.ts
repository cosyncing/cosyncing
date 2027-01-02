import { Archive, type DiskRange } from './archive';
export * from './archive';
import { previewRows, type ContentEdit, type ContentResult } from './content';
import { STEERING_MESSAGE_EVENT, type AgentMessage, type SessionInfo, type SteeringMessagePayload } from '@cosyncing/protocol';
import type { Attach, Client, Frame, Outgoing, Profile, Ref, Stream } from '@cosyncing/broker-client';
import { newId } from '@cosyncing/broker-client';
import { applyLive, compactTimeout, emptyLive, endTurn, isLiveMessage, type LiveState } from './live';

export * from './content';
export * from './transcripts';
export * from './live';
export * from './roster';

export type Account = { origin: string; id: string; merged?: string[]; readingId?: string };
export type Bounds = { x: number; y: number; width: number; height: number };
export type Alert = { id: string; tag: string; title: string; body: string; silent: boolean };
export type ProxyProfile = { id: string; name: string; origin: string; authenticated: boolean; addresses: string[] };
export type ProxyEdit =
  | { action: 'list' }
  | { action: 'remove'; id: string }
  | { action: 'save'; id?: string; name: string; origin: string; username: string; password: string; clear: boolean };
export type RouteEdit =
  | { action: 'list' | 'verify' | 'automatic' }
  | { action: 'select' | 'remove'; origin: string }
  | { action: 'proxy'; origin: string; proxyId?: string }
  | { action: 'add'; origin: string; key: string; proxyId?: string };
export type RouteStatus = {
  origins: { origin: string; proxyId?: string; ms?: number }[];
  key?: string; active?: string; fixed?: string;
};
export type InstallProgress = {
  step: 'download' | 'files' | 'setup' | 'pair';
  state: 'running' | 'done' | 'failed' | 'stopped';
  detail?: string;
};
export type LocalStatus = { found: boolean; canInstall: boolean; progress?: InstallProgress };
export type PreviousChoices = { servers: boolean; settings: boolean; drafts: boolean };
export type PreviousSummary = {
  servers: { name: string }[];
  settings: number; drafts: number; proxies: number;
  issue?: 'busy' | 'newer' | 'unreadable';
};
export type PreviousResult = Omit<PreviousSummary, 'servers'> & {
  servers: { name: string; signedIn: boolean; needsSignIn: boolean }[];
  existing: string[]; conflicts: string[]; blockedProxies: string[]; skippedAddresses: number;
  skipped: { group: keyof PreviousChoices; reason: 'existing' | 'missing' | 'full' | 'unselected'; count: number }[];
};
export const pages = ['Overview', 'All servers', 'Notifications', 'Scheduled sends', 'Transfers', 'Settings', 'Updates'] as const;
export type Page = typeof pages[number];
export function pageOf(key: string) {
  if (typeof key === 'string' && key.startsWith('page:')) return pages.find(name => key === 'page:' + name);
}
export function sessionRef(key: string): Ref | undefined {
  if (typeof key !== 'string' || !key.startsWith('[')) return;
  try {
    const ref = JSON.parse(key);
    if (Array.isArray(ref) && ref.length === 2 && ref.every(s => typeof s === 'string' && s) && JSON.stringify(ref) === key)
      return { tool: ref[0], id: ref[1] };
  } catch { /* Invalid tab key. */ }
}
export type Tab = { server: string; key: string; source: string; title?: string };
export type Drop = { pane: string; edge?: 'left' | 'right' | 'top' | 'bottom'; before?: string };
// `managed`: placed together with the server, so "cosy update" replaces it.
export type AppRelease = { latest?: string; managed: boolean };
export type WindowEvent =
  | { kind: 'focus'; tab: Tab; row?: string; text?: string; path?: string; position?: number }
  | { kind: 'offer'; tab: Tab; ticket: string; drop?: Drop }
  | { kind: 'remove' | 'failed'; tab: Tab };
export interface Host {
  content(readingId: string, edit: ContentEdit): Promise<ContentResult>;
  windows?: {
    id: string;
    platform: string;
    // Whether this system can show what is behind the window through it.
    glass: boolean;
    look(theme: 'system' | 'light' | 'dark', glass: boolean): void;
    // Reports the zoom at once and after each change. `say` marks the window that asked.
    zoom(receive: (change: { factor: number; say?: boolean }) => void): () => void;
    setZoom(to: 'in' | 'out' | 1): void;
    listen(receive: (event: WindowEvent) => void): () => void;
    register(server: string, tabs: [string, string][]): Promise<string[]>;
    focus(server: string, key: string, row?: string, text?: string, path?: string, position?: number): Promise<boolean>;
    move(tab: Tab, to: 'main' | 'new'): Promise<void>;
    confirm(ticket: string, pane?: string): Promise<boolean>;
    drag(tab: Tab, ticket: string): void;
    end(ticket: string, outside: boolean): void;
    drop(ticket: string, drop: Drop): void;
  };
  proxies?(edit: ProxyEdit): Promise<ProxyProfile[]>;
  routes?(id: string, edit: RouteEdit): Promise<RouteStatus>;
  previousApp?: {
    look(source?: 'file'): Promise<PreviousSummary | undefined>;
    take(choices: PreviousChoices): Promise<PreviousResult>;
    listen(added: (result: PreviousResult, first: boolean) => void): () => void;
  };
  // This app itself, where it is installed rather than served.
  release?: {
    version: string;
    check(): Promise<AppRelease>;
    download(): void;
    // `say` once for each version, in one window.
    listen(found: (version: string, say: boolean) => void): () => void;
  };
  localServer?: {
    look(): Promise<LocalStatus>;
    connect(): Promise<void>;
    install(): Promise<void>;
    cancel(): Promise<void>;
    copyDetails(): Promise<void>;
    listen(progress: (value?: InstallProgress) => void): () => void;
  };
  speechAvailable?(language: string): Promise<boolean>;
  dictate?(language: string, level: (value: number) => void): { result: Promise<string>; cancel(): void };
  desktop: boolean;
  notify(alert: Alert, clicked: () => void): Promise<'shown' | 'failed'>;
  // Desktop only: read the setting, or change it when a value is given.
  keepRunning?(value?: boolean): Promise<boolean>;
  // Desktop only: whether the system can store a credential safely.
  canRemember?(): Promise<boolean>;
  placement?(rect?: Bounds): Promise<Bounds>;
  usageImage?(action: 'save' | 'copy', png: ArrayBuffer): Promise<boolean>;
  openHtml?(text: string): Promise<void>;
  list(): Promise<Account[]>;
  // Give an account to sign in to again. It keeps its drafts and layouts.
  add(profile: Profile, remember: boolean, renew?: string): Promise<Account>;
  remove(id: string): Promise<void>;
  client(id: string, pane?: string): Client;
}
export const project = (s: SessionInfo) => s.projectName || s.cwd?.split(/[\\/]/).filter(Boolean).pop() || s.tool;
export const words = (m: AgentMessage) => m.type === 'user-message' ? m.text :
  m.type === 'model-output' || m.type === 'thinking' ? m.text ?? m.delta ?? '' : '';
export { newId };
export type Row = { key: string; message: AgentMessage; bytes: number };
type HistoryPage = { rows: Row[]; older?: string; newer?: string; end?: string };
export type Snapshot = {
  live: LiveState; disk?: DiskRange;
  rows: Row[]; older?: string; newer?: string; paging?: string; pageError?: 'older' | 'newer';
  total?: number; historyMs?: number; findPage?: HistoryPage;
  // Left when the connection ended: what the session was, until it answers again.
  session?: Extract<Frame, { kind: 'session' }>; left?: SessionInfo; compatible: boolean;
  status: 'Connecting' | 'Online' | 'Offline' | 'Ended' | 'Failed';
  // A problem the reader can dismiss, and why this attachment cannot write.
  feedback?: string; refusal?: string;
  // History arrived at least once, and whether the wait for it is overdue.
  loaded: boolean; slow?: boolean; gap?: boolean;
  usage?: Extract<AgentMessage, { type: 'token-count' }>; context?: { used: number; max?: number };
  runtime?: { turns?: number; agentMs?: number; totalMs?: number };
  sessionUsage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number; inputIncludesCacheSubsets: boolean };
  run?: Extract<AgentMessage, { type: 'run-summary' }>; lastCompletedAt?: number;
  outbox?: { id: string; files: string[] } & Sent;
  options?: Extract<Frame, { kind: 'options' }>;
  commands: Extract<Frame, { kind: 'commands' }>['commands'];
  draft?: Extract<Frame, { kind: 'draft' }>;
  reconnects: number; attached?: boolean; interrupted?: boolean; occupied?: boolean;
};
export function errorText(error: unknown) {
  if (!(error instanceof Error)) return 'Operation failed';
  // What the runtime calls a server that does not answer.
  return /(^|: )fetch failed$/.test(error.message) ? 'Could not reach this address.' : error.message;
}
// Errors can arrive as String(error). The class name says nothing to a reader.
const plain = (message: string) => message.replace(/^attach failed: /, '').replace(/^(?:\w*Error: )+/, '');
function row(message: AgentMessage): Row {
  const identity = message.type === 'file-artifact' ? message.artifactKey :
    message.type === 'goal-state' ? message.key ?? 'current' : 'key' in message ? message.key :
    'callId' in message ? message.callId : 'requestId' in message ? message.requestId : undefined;
  return { key: identity ? JSON.stringify([message.type, identity]) : newId(),
    message, bytes: 2 * JSON.stringify(message).length };
}
const rowLimit = 2000;
const byteLimit = 16 * 1024 * 1024;
// State and internal records. They are applied or ignored, never displayed,
// so they must not push real messages out of the bounded window either.
const internalEvents = new Set(['claude.init', 'init', 'transcript.unknown-type', 'dsh.session-event']);
const isRecord = (m: AgentMessage) => isLiveMessage(m) || m.type === 'status' || m.type === 'metadata-update' ||
  m.type === 'token-count' || m.type === 'event' && internalEvents.has(m.name) ||
  m.type === 'run-summary' && m.status === 'running';
// The answer after it is no guide: a working session sends that after its history.
const lastPrompt = (rows: Row[]) => rows.findLast(row => row.message.type === 'user-message')?.key;
// A message on its way, and the row it was sent after: your own last message,
// as rows of a running turn can still change.
export type Sent = { text: string; last?: string };
export const before = (rows: Row[]) => (rows.findLast(row => row.message.type === 'user-message') ?? rows.at(-1))?.key;
// Attached files add their paths after the text.
function echoes(m: AgentMessage, text: string) {
  const echo = m.type === 'user-message' ? m.text :
    m.type === 'event' && m.name === STEERING_MESSAGE_EVENT ? (m.payload as SteeringMessagePayload | undefined)?.text : undefined;
  return !!echo?.trimStart().startsWith(text.trim());
}
// Undefined when the row it was sent after is gone: the same words could be from long ago.
export function arrived(rows: Row[], { text, last }: Sent) {
  const start = last === undefined ? 0 : rows.findIndex(row => row.key === last) + 1;
  return last !== undefined && !start ? undefined : rows.slice(start).some(row => echoes(row.message, text));
}
type Compact = LiveState['compact'];
type Reply = { done: (value: Extract<Frame, { kind: 'ack' }>) => void; fail: (error: Error) => void };

// One bounded projection per reader. Only fresh frames from this attachment
// can grant permission to write. A reconnect never repeats a user action.
export class Conversation {
  private socket?: Stream;
  private generation = 0;
  private attempt = 0;
  private observe = false;
  private restoreRevision?: string;
  private retry?: ReturnType<typeof setTimeout>;
  private leaving?: ReturnType<typeof setTimeout>;
  private pageTimer?: ReturnType<typeof setTimeout>;
  private historyTimer?: ReturnType<typeof setTimeout>;
  private compactTimer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private replies = new Map<string, Reply>();
  private value: Snapshot = { status: 'Connecting', rows: [], live: emptyLive, loaded: false, compatible: false, commands: [], reconnects: 0 };
  private paint?: number;
  private canPageForward = false;
  private resume?: { since: string; rows: Row[]; end: string };
  private preparing?: Promise<void>;
  private fill?: { id: string; cursor: string; done(ok?: boolean): void };
  private reads = new Map<string, (page?: Extract<Frame, { kind: 'history-page' }>) => void>();
  private requested?: { cursor: string; newer: boolean; find: boolean };
  // Each cursor separates rows [0, index) from the next page or the live tail.
  private boundaries: { index: number; cursor: string }[] = [];
  private tailMissing = false;
  private refreshCursor?: string;
  private refreshing?: string;
  readonly reading = new Set<string>();
  private openedAt = 0;
  private failure?: string;
  private refused = false;
  private resuming = false;
  private remembered: Compact;
  // `kept` can outlive this reader, so a reload does not lose a running compaction.
  constructor(private client: Client, readonly ref: Ref, private kept: { load(): Compact; save(value: Compact): void } = {
    load: () => this.remembered, save: value => { this.remembered = value; },
  }, readonly archive?: Archive) {}
  clearSaved() {
    this.archive?.clear();
    this.resume = undefined;
    this.fill?.done(true);
    const { disk } = this.value;
    const lost = !!disk && disk.start < disk.stop;
    this.publish({ disk: undefined, gap: this.value.gap || lost });
    // What was read from disk is only on the server now. Start from there.
    if (lost && this.socket) this.connect();
  }
  prepare() {
    if (!this.archive) return Promise.resolve();
    if (this.preparing) return this.preparing;
    const preparing = this.archive.open().then(({ index, rows, live }) => {
      if (this.preparing !== preparing) return;
      if (!index) {
        if (this.value.disk) this.publish({ disk: undefined, gap: true });
        return;
      }
      if (index.since && index.end) this.resume = { since: index.since, end: index.end, rows };
      if (this.archive?.background) { this.publish({ older: index.older }); return; }
      const preview = new Map(rows.map(r => [r.key, r]));
      for (const item of live ?? []) preview.set(item.key, item);
      this.publish({ rows: [...preview.values()], disk: this.archive?.range, older: index.older, gap: index.gap,
        interrupted: false, newer: undefined, pageError: undefined });
    }).catch(() => {});
    return this.preparing = preparing;
  }
  snapshot = () => this.value;
  get attachment() { return this.generation; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<Snapshot>) {
    if (patch.live && patch.live.compact !== this.value.live.compact) {
      clearTimeout(this.compactTimer);
      const { compact } = patch.live;
      this.kept.save(compact?.prompt ? compact : undefined);
      if (compact) this.compactTimer = setTimeout(() => {
        this.publish({ live: { ...this.value.live, compact: undefined } });
      }, compact.startedAt + compactTimeout - Date.now());
    }
    this.value = { ...this.value, ...patch };
    if (this.paint === undefined) this.paint = requestAnimationFrame(() => {
      this.paint = undefined;
      this.listeners.forEach(listener => listener());
    });
  }
  private interrupt() {
    const { live } = this.value;
    if (live.compact || live.retryDetail) {
      this.publish({ live: endTurn(live) });
      if (live.compact?.prompt) this.kept.save(live.compact);
    }
    this.replies.forEach(r => r.fail(Error('Delivery uncertain. Check the conversation before retrying.')));
    this.replies.clear();
    this.fill?.done();
    this.reads.forEach(done => done());
    clearTimeout(this.pageTimer);
    clearTimeout(this.historyTimer);
  }
  // Left, but attached for a while longer. Coming back finds it up to date.
  get held() { return this.leaving !== undefined; }
  private release() {
    clearTimeout(this.leaving);
    this.leaving = undefined;
  }
  hold(ms: number) {
    if (this.value.status !== 'Online' || this.value.historyMs === undefined) { this.close(); return; }
    this.release();
    this.leaving = setTimeout(() => this.close(), ms);
  }
  close(leaving = true) {
    this.release();
    this.generation++;
    clearTimeout(this.retry);
    this.socket?.close();
    this.socket = undefined;
    this.interrupt();
    if (this.paint !== undefined) cancelAnimationFrame(this.paint);
    this.paint = undefined;
    // A pooled reader can be painted again before the next attach effect.
    if (leaving) {
      this.archive?.close();
      this.preparing = undefined;
      this.resume = undefined;
      this.value = { ...this.value, session: undefined, left: this.value.session?.info ?? this.value.left, draft: undefined,
        compatible: false, historyMs: undefined, attached: false,
        status: 'Connecting', occupied: false, feedback: undefined, findPage: undefined };
    }
  }
  open(options?: Attach, client = this.client) {
    const ready = this.held && !options && client === this.client;
    this.release();
    if (ready) return;
    this.client = client;
    this.attempt = 0;
    if (options) this.observe = options.mode === 'observe';
    this.connect(options);
  }
  restoreOfferedDrive() {
    const { session, compatible, status } = this.value;
    const owner = session?.info.sessionOwner;
    if (this.observe || !compatible || status !== 'Online' || owner?.state !== 'none' ||
        session?.authority?.canMutate !== false || session.joinExisting || session.restoreDrive?.reason !== 'app-restore') return;
    const revision = JSON.stringify([owner.revision.epoch, owner.revision.seq]);
    if (revision === this.restoreRevision) return;
    this.restoreRevision = revision;
    this.open({ mode: 'resume', reason: 'app-restore' });
  }
  private connect(options: Attach = this.observe ? { mode: 'observe' } : {}) {
    const boundary = this.boundaries.at(-1);
    if (!this.resuming && !this.tailMissing && this.value.historyMs !== undefined &&
        this.value.disk && this.refreshCursor && boundary) {
      this.resume = { since: this.refreshCursor, end: boundary.cursor, rows: this.value.rows.slice(0, boundary.index) };
    }
    this.close(false);
    this.openedAt = performance.now();
    this.refused = false;
    this.resuming = true;
    this.refreshing = this.refreshCursor = undefined;
    const generation = this.generation;
    this.publish({ status: 'Connecting', compatible: false, session: undefined, refusal: undefined, slow: false,
      paging: undefined, findPage: undefined, commands: [], ...(this.attempt ? {} : { feedback: undefined }) });
    this.historyTimer = setTimeout(() => this.publish({ slow: true }), 20000);
    this.socket = this.client.attach(this.ref, this.resume ? { ...options, since: this.resume.since } : options, event => {
      if (this.generation === generation) this.receive(event);
    });
  }
  dismiss() { this.publish({ feedback: undefined }); }
  // Reattaching repeats the tail. Count unkeyed records back from the first
  // match, so the new frame starts exactly at its own older cursor.
  private retained(incoming: Row[]) {
    const known = new Map(this.value.rows.map((item, i) => [item.key, i]));
    const first = incoming.findIndex(item => known.has(item.key));
    return first < 0 ? 0 : Math.max(0, known.get(incoming[first]!.key)! - first);
  }
  private project(input: AgentMessage[], mode: 'older' | 'reset' | 'append' | 'newer', cursor?: string, end?: string) {
    const incoming = input.filter(m => !isRecord(m)).map(row);
    const previous = this.value;
    let { older, newer, interrupted } = previous;
    let missing = this.tailMissing;
    let rows = previous.rows.slice();
    let cuts = this.boundaries.slice();
    if (mode === 'reset') {
      const keep = !this.archive && this.resuming && cursor && !this.tailMissing ? this.retained(incoming) : 0;
      // A returning tab may be several windows away from the latest frame.
      if (!this.archive && this.resuming && cursor && !keep && rows.length && this.reading.size &&
          !incoming.some(item => this.reading.has(item.key))) {
        this.tailMissing = true;
        newer = this.canPageForward ? newer ?? cuts.find(c => c.index === rows.length)?.cursor : undefined;
        this.publish({ interrupted: !newer, newer });
        return;
      }
      rows.length = keep;
      cuts = cuts.filter(c => c.index < keep);
      if (keep && cursor) cuts.push({ index: keep, cursor });
      else older = cursor;
      newer = undefined;
      interrupted = missing = false;
    } else if (mode === 'older') {
      incoming.reverse();
      older = cursor;
    } else if (mode === 'newer') {
      newer = cursor;
      if (!newer) interrupted = missing = false;
    }
    const before = rows.length;
    for (let item of incoming) {
      const index = rows.findIndex(r => r.key === item.key);
      if (index >= 0) {
        if (mode === 'older') continue;
        const old = rows[index]!.message;
        const m = item.message;
        if ((m.type === 'model-output' || m.type === 'thinking') && m.delta && m.text === undefined) {
          const text = words(old) + m.delta;
          item = { key: item.key, message: { ...m, text }, bytes: item.bytes + 2 * text.length };
        }
        if (m.type === 'user-message' && m.steeringId && old.type === 'user-message' && old.queued) {
          rows.splice(index, 1);
          cuts = cuts.map(c => c.index > index ? { ...c, index: c.index - 1 } : c);
          rows.push(item);
        } else rows[index] = item;
      } else if (mode === 'older') rows.unshift(item);
      else rows.push(item);
    }
    // The request cursor joins the two pages. The reply names the far edge.
    const added = rows.length - before;
    if (mode === 'older' && added && previous.older) {
      cuts = cuts.map(c => ({ ...c, index: c.index + added }));
      cuts.unshift({ index: added, cursor: previous.older });
    }
    if (mode === 'newer' && added && previous.newer && cuts.at(-1)?.index !== before)
      cuts.push({ index: before, cursor: previous.newer });
    if (end && rows.length && cuts.at(-1)?.index !== rows.length) cuts.push({ index: rows.length, cursor: end });

    // A page may contain unkeyed messages. Release it whole or a return
    // trip over this boundary would duplicate the part left behind.
    let bytes = rows.reduce((size, item) => size + item.bytes, 0);
    while (rows.length > rowLimit || bytes > byteLimit) {
      // Live output can arrive while the reader is at the oldest edge.
      const back = mode === 'older' || mode === 'append' && cuts.length > 0 &&
        rows.slice(0, cuts[0]!.index).some(item => this.reading.has(item.key));
      const cut = back ? cuts.findLast(c => c.index < rows.length) : cuts[0];
      const released = cut && (back ? rows.slice(cut.index) : rows.slice(0, cut.index));
      if (!cut || !released || released.length === rows.length || released.some(r => this.reading.has(r.key))) {
        if (mode === 'older' || mode === 'newer') this.publish({ pageError: mode });
        else {
          this.tailMissing = true;
          this.publish({ interrupted: true });
        }
        return;
      }
      for (const item of released) bytes -= item.bytes;
      if (back) {
        rows.length = cut.index;
        cuts = cuts.filter(c => c.index < cut.index);
        newer = this.canPageForward ? cut.cursor : undefined;
        missing = true;
        interrupted = !newer;
      } else {
        rows = rows.slice(cut.index);
        cuts = cuts.slice(1).map(c => ({ ...c, index: c.index - cut.index }));
        const releasedToDisk = this.archive?.release(cut.cursor);
        if (releasedToDisk) this.publish({ disk: releasedToDisk });
        else older = cut.cursor;
      }
    }
    this.tailMissing = missing;
    this.boundaries = cuts;
    this.publish({ rows, older, newer, interrupted });

    // A long live tail eventually needs another reloadable boundary. Ask
    // only as it grows, from the reconnect cursor of the last history frame.
    if (mode === 'append' && this.refreshCursor && !this.refreshing && !missing && !globalThis.document?.hidden &&
        (rows.length >= rowLimit / 2 || bytes >= byteLimit / 2)) {
      const start = cuts.at(-1)?.index ?? 0;
      if (rows.length - start < rowLimit / 2 && rows.slice(start).reduce((n, r) => n + r.bytes, 0) < byteLimit / 2) return;
      this.refreshing = newId();
      try {
        this.socket?.send({ kind: 'history-refresh', clientMessageId: this.refreshing, cursor: this.refreshCursor, limit: 500 });
      } catch { this.refreshCursor = this.refreshing = undefined; }
    }
  }
  private observeTelemetry(message: AgentMessage) {
    if (message.type === 'token-count') this.publish({ usage: message });
    if (message.type === 'run-summary') {
      if (message.status === 'running') this.publish({ run: message });
      else this.publish({ ...(this.value.run?.key === message.key && { run: undefined }),
        ...(!message.turnContinues && { lastCompletedAt: message.completedAt }) });
    }
    if (message.type === 'status' && ['idle', 'stopped', 'error'].includes(message.status)) this.publish({ run: undefined });
    if (message.type !== 'metadata-update' || !message.value || typeof message.value !== 'object') return;
    const value = message.value as Record<string, unknown>;
    const number = (field: string) => {
      const n = value[field];
      return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    switch (message.key) {
      case 'contextUsage': case 'context-usage': case 'context': {
        const used = number('used') ?? number('tokensUsed') ?? number('input') ?? number('current');
        const max = number('max') ?? number('tokensTotal') ?? number('limit') ?? number('total');
        if (used !== undefined) this.publish({ context: { used, max: max || undefined } });
        break;
      }
      case 'runtimeTotals': case 'runtime-totals':
        this.publish({ runtime: {
          turns: number('turnCount') ?? number('turns') ?? this.value.runtime?.turns,
          agentMs: number('agentRuntimeMs') ?? this.value.runtime?.agentMs,
          totalMs: number('totalRuntimeMs') ?? number('runtimeMs') ?? this.value.runtime?.totalMs,
        } });
        break;
      case 'sessionUsage': case 'session-usage': case 'clineSessionUsage':
        // A snapshot replaces all buckets, including the cache accounting rule.
        this.publish({ sessionUsage: value.windowClipped ? undefined : {
          input: number('input') ?? number('inputTokens'), output: number('output') ?? number('outputTokens'),
          cacheRead: number('cacheRead') ?? number('cacheReadTokens'), cacheWrite: number('cacheWrite') ?? number('cacheCreationTokens'),
          cost: number('cost'), inputIncludesCacheSubsets: value.inputIncludesCacheSubsets === true } });
    }
  }
  // The session frame describes the moment of attaching. Follow live status
  // from there, or Stop and the activity marks go stale within one turn.
  private observeState(message: AgentMessage) {
    const live = applyLive(this.value.live, message, this.ref.tool);
    if (live !== this.value.live) this.publish({ live });
    this.observeTelemetry(message);
    const { session } = this.value;
    if (message.type !== 'status' || !session) return;
    // Idle ends work in progress. It does not answer a pending question.
    const status = message.status === 'running' ? 'working' :
      message.status === 'idle' && session.info.status === 'working' ? 'idle' : undefined;
    if (status && status !== session.info.status) this.publish({ session: { ...session, info: { ...session.info, status } } });
  }
  private receive(event: Frame) {
    // Nobody is looking. Attach again when somebody is.
    if (this.held && (event.kind === 'disconnected' || event.kind === 'ended')) { this.close(); return; }
    switch (event.kind) {
      case 'hello':
        this.publish({ compatible: event.compatibility?.readOnly === false &&
          event.compatibility.status !== 'hard-incompatible' });
        break;
      case 'session':
        this.attempt = 0;
        // A command acknowledgement can repeat idle before compaction starts.
        this.publish({ session: event, status: 'Online', occupied: false, attached: true, feedback: undefined,
          ...(event.info.status !== 'working' && this.value.session?.info.status === 'working' && { live: endTurn(this.value.live), run: undefined }) });
        break;
      case 'history': {
        if ('clientMessageId' in event && event.clientMessageId && event.reset === false) {
          if (event.clientMessageId !== this.refreshing) break;
          this.refreshing = this.refreshCursor = undefined;
          if (!event.endCursor || this.tailMissing) break;
          // A refresh restates a persisted prefix. It must not append a
          // second copy of unkeyed rows, or replace newer streaming text.
          const start = this.boundaries.at(-1)?.index ?? 0;
          const prefix = event.messages.filter(m => !isRecord(m)).map(row);
          const live = this.value.rows.slice(start, start + prefix.length);
          if (!prefix.length || !prefix.every((item, i) => item.key === live[i]?.key ||
              JSON.stringify(item.message) === JSON.stringify(live[i]?.message))) break;
          this.boundaries.push({ index: start + prefix.length, cursor: event.endCursor });
          void this.archive?.history(event, prefix, this.value.session?.info);
          this.refreshCursor = event.cursor;
          break;
        }
        this.refreshing = undefined;
        this.canPageForward = !!event.newerHistory && !!event.endCursor;
        this.refreshCursor = this.canPageForward ? event.cursor ?? event.attachTicket : undefined;
        if (this.value.historyMs === undefined) this.publish({ historyMs: Math.round(performance.now() - this.openedAt) });
        clearTimeout(this.historyTimer);
        clearTimeout(this.pageTimer);
        // Only a working attachment can restore a turn. A later reset replaces it.
        const working = this.resuming && this.value.session?.info.status === 'working';
        const compact = this.kept.load();
        this.kept.save(undefined);
        const base = event.reset === false && !this.resuming ? this.value.live : emptyLive;
        let live = event.messages.reduce((s, m) => applyLive(s, m, working ? this.ref.tool : undefined), base);
        this.fill?.done(true);
        const resume = this.resume;
        this.resume = undefined;
        const unavailable = event.reset === false && !!event.gap && !event.endCursor;
        if (event.reset === false && resume && !unavailable) {
          this.boundaries = [{ index: resume.rows.length, cursor: resume.end }];
          this.tailMissing = false;
          this.publish({ rows: resume.rows, interrupted: false, newer: undefined });
        }
        if (this.archive && event.reset !== false) this.publish({ disk: undefined });
        if (!unavailable) this.project(event.messages, event.reset === false ? 'append' : 'reset', event.olderCursor, event.endCursor);
        if (this.archive && !unavailable) {
          const rows = event.reset === false ? this.value.rows.slice(resume?.rows.length ?? 0) : this.value.rows;
          const generation = this.generation;
          void this.archive.history(event, rows, this.value.session?.info).then(() => {
            if (generation === this.generation) this.publish({ disk: this.archive?.range });
          });
        }
        // Some commands have no transcript echo. Keep their clock only until the last prompt changes.
        if (working && compact?.prompt && !event.gap && !this.tailMissing && compact.prompt === lastPrompt(this.value.rows) &&
            Date.now() - compact.startedAt < compactTimeout) live = { ...live, compact };
        this.resuming = false;
        this.publish({ paging: undefined, pageError: undefined, findPage: undefined,
          gap: event.reset === false ? unavailable || this.value.gap :
            !!(event.truncated || event.hasEarlier) && !event.olderCursor || !!event.gap && !event.endCursor,
          ...(event.gap && !event.endCursor && { interrupted: true, older: undefined }),
          total: event.truncated?.total, loaded: true, slow: false });
        // A new attachment can bring the message that was on its way.
        const { outbox, rows } = this.value;
        if (outbox && (event.reset !== false || arrived(rows, outbox) !== false ||
            rows.some(({ message: m }) => m.type === 'user-message' && m.clientKey === outbox.id))) this.publish({ outbox: undefined });
        if (event.reset !== false) this.publish({ run: undefined, lastCompletedAt: undefined, usage: undefined,
          context: undefined, runtime: undefined, sessionUsage: undefined });
        for (const message of event.messages) this.observeTelemetry(message);
        this.publish({ live });
        break;
      }
      case 'history-page': {
        const read = event.clientMessageId && this.reads.get(event.clientMessageId);
        if (read) { read(event); break; }
        const fill = this.fill;
        if (fill && fill.id === event.clientMessageId) {
          const older = event.hasMore ? event.cursor : undefined;
          if (event.direction || event.hasMore && (!older || older === fill.cursor)) { fill.done(); break; }
          const rows = event.messages.filter(m => !isRecord(m)).map(row);
          void this.archive!.before(rows, fill.cursor, older).then(disk => {
            if (this.fill !== fill) return;
            if (disk) this.publish({ disk, older, pageError: undefined });
            else {
              this.publish({ disk: undefined });
              this.project(event.messages, 'older', older);
            }
            fill.done(true);
          });
          break;
        }
        if (!this.value.paging || this.value.paging !== event.clientMessageId) break;
        clearTimeout(this.pageTimer);
        const newer = event.direction === 'newer';
        const next = event.hasMore ? event.cursor : undefined;
        const request = this.requested;
        if (!request || request.newer !== newer || event.hasMore && (!next || next === request.cursor) ||
            !request.find && request.cursor !== (newer ? this.value.newer : this.value.older)) {
          this.publish({ paging: undefined, pageError: this.requested?.newer ? 'newer' : 'older' });
          break;
        }
        if (request.find) {
          const rows = event.messages.filter(m => !isRecord(m)).map(row);
          const cursor = request.cursor;
          this.publish({ findPage: newer ? { rows, older: cursor, newer: next, end: event.cursor } :
            { rows, older: next, newer: this.canPageForward ? cursor : undefined } });
        } else this.project(event.messages, newer ? 'newer' : 'older', next, newer && !next ? event.cursor : undefined);
        this.publish({ paging: undefined });
        break;
      }
      case 'message':
        this.observeState(event.message);
        if (isRecord(event.message)) break;
        if (this.value.outbox) {
          // An agent that cannot name the exact send leaves the key out.
          const { id, text } = this.value.outbox;
          const sender = event.message.type === 'user-message' && event.message.clientKey;
          if (sender ? sender === id : echoes(event.message, text)) this.publish({ outbox: undefined });
        }
        if (this.tailMissing && !['permission-request', 'permission-resolved', 'question-request', 'question-resolved'].includes(event.message.type)) {
          break;
        }
        this.project([event.message], 'append');
        if (!this.tailMissing && this.archive)
          this.archive.live(this.value.rows.slice(this.boundaries.at(-1)?.index ?? 0));
        break;
      case 'options': this.publish({ options: event }); break;
      case 'commands': this.publish({ commands: event.commands }); break;
      case 'draft': this.publish({ draft: event }); break;
      case 'ack':
        if (event.clientMessageId && !event.pending) this.replies.get(event.clientMessageId)?.done(event);
        break;
      case 'attach-conflict': this.publish({ refusal: event.message }); break;
      case 'notice':
        // Some adapters send the completion separately from the replacement history.
        if (this.ref.tool === 'opencode' && event.message === 'Compacted the conversation.' && !this.tailMissing) {
          const last = this.value.rows.at(-1)?.message;
          if (last?.type !== 'history-reset' || last.semantic?.kind !== 'compaction')
            this.project([{ type: 'history-reset', semantic: { kind: 'compaction' } }], 'append');
          break;
        }
        // Before the history this explains the attachment. Later it reports
        // that an action worked, which the conversation itself shows.
        if (!this.value.loaded || this.value.status !== 'Online') this.publish({ refusal: event.message });
        break;
      case 'nack': case 'error': {
        const read = event.clientMessageId && this.reads.get(event.clientMessageId);
        if (read) { read(); break; }
        if (this.fill && event.clientMessageId === this.fill.id) {
          if (event.code === 'HISTORY_CURSOR_DIVERGED' || event.code === 'HISTORY_CURSOR_GONE') {
            this.fill.done(true);
            // Only a new authoritative frame can replace a rewritten log.
            this.refreshCursor = undefined;
            this.connect(this.archive?.background ? { mode: 'observe', historyOnly: true } : undefined);
          } else this.fill.done();
          break;
        }
        if (event.clientMessageId && event.clientMessageId === this.refreshing) {
          this.refreshing = this.refreshCursor = undefined;
          break;
        }
        if (event.clientMessageId && event.clientMessageId === this.value.paging) {
          clearTimeout(this.pageTimer);
          this.publish({ paging: undefined, pageError: this.requested?.newer ? 'newer' : 'older' });
          break;
        }
        const reply = event.clientMessageId ? this.replies.get(event.clientMessageId) : undefined;
        if (this.value.live.retryDetail) this.publish({ live: { ...this.value.live, retryDetail: undefined } });
        if (reply) { this.failure = event.message; reply.fail(Error(plain(event.message))); break; }
        // The broker repeats a refused action as a bare error. The control
        // that sent it already shows the reason.
        if (event.message === this.failure) { this.failure = undefined; break; }
        this.refused = true;
        this.publish({ feedback: plain(event.message), live: endTurn(this.value.live) });
        break;
      }
      case 'ended':
        this.close(false);
        this.kept.save(undefined);
        this.publish({ status: 'Ended', session: undefined, compatible: false, refusal: event.reason });
        break;
      case 'disconnected':
        // Ignore late frames but retain this window's editor reservation
        // until we reconnect or the user actually closes the session.
        this.generation++;
        this.interrupt();
        // Keep the reason the server gave before it closed. A session it has
        // refused to open will not open by repeating the request, unlike one
        // whose server cannot be reached yet.
        this.publish({ status: this.refused && !this.value.attached ? 'Failed' : 'Offline', compatible: false, session: undefined,
          feedback: this.value.feedback ?? event.reason, occupied: event.occupied });
        if (this.archive?.background || event.occupied || this.value.status === 'Failed') break;
        this.retry = setTimeout(() => {
          this.publish({ reconnects: this.value.reconnects + 1 });
          this.connect();
        }, Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5)));
    }
  }
  // Find can cross either edge without displacing the reader. Adopt its
  // page only if the reader actually chooses a result.
  finishFind(key?: string) {
    const page = this.value.findPage;
    if (this.requested?.find && this.value.paging) {
      clearTimeout(this.pageTimer);
      this.publish({ paging: undefined });
    }
    if (this.requested?.find && this.value.pageError) this.publish({ pageError: undefined });
    if (!page) return;
    if (key && page.rows.some(r => r.key === key)) {
      const { rows, older, newer, end } = page;
      this.boundaries = end && !newer ? [{ index: rows.length, cursor: end }] : [];
      this.tailMissing = !!newer || !end;
      this.publish({ rows, older, newer, interrupted: !end && !newer });
    }
    this.publish({ findPage: undefined });
  }
  read(position: number, replay: string) {
    return this.archive!.read(position, replay, (cursor, older) => new Promise(resolve => {
      if (!this.socket || this.resuming || this.value.status !== 'Online') { resolve(undefined); return; }
      const id = newId();
      const done = (page?: Extract<Frame, { kind: 'history-page' }>) => {
        this.reads.delete(id);
        clearTimeout(timer);
        if (!page || page.direction || page.hasMore !== !!older || older && page.cursor !== older) resolve(undefined);
        else resolve(previewRows(page.messages.filter(m => !isRecord(m)).map(row)));
      };
      this.reads.set(id, done);
      const timer = setTimeout(done, 30000);
      try { this.socket.send({ kind: 'history-page', cursor, limit: 100, clientMessageId: id }); }
      catch { done(); }
    }));
  }
  private queued?: Promise<void>;
  fillOlder(background = true) {
    if (this.queued) {
      if (!background && this.fill) this.publish({ paging: this.fill.id });
      return this.queued;
    }
    const cursor = this.value.older;
    if (!this.archive || !cursor || this.value.paging || this.resuming) return;
    const generation = this.generation;
    const id = newId();
    if (!background) this.publish({ paging: id, pageError: undefined });
    const request = async () => {
      if (this.generation !== generation || this.value.older !== cursor || !this.socket) return;
      await new Promise<void>(resolve => {
        const done = (ok = false) => {
          clearTimeout(this.pageTimer);
          this.fill = undefined;
          if (!ok && this.generation === generation) this.publish({ pageError: 'older' });
          if (this.value.paging === id) this.publish({ paging: undefined });
          resolve();
        };
        this.fill = { id, cursor, done };
        this.pageTimer = setTimeout(done, 30000);
        try { this.socket!.send({ kind: 'history-page', cursor, limit: 100, clientMessageId: id }); }
        catch { done(); }
      });
    };
    const locks = globalThis.navigator?.locks;
    const name = 'history:' + this.archive.server;
    this.queued = (!locks ? request() : background ?
      locks.request(name, { ifAvailable: true }, lock => lock ? request() : undefined) :
      locks.request(name, request)).then(() => {})
      .finally(() => { this.queued = undefined; });
    return this.queued;
  }
  page(newer = false, find = false) {
    if (this.value.status !== 'Online' || this.value.historyMs === undefined || this.resuming) return;
    if (!newer && this.archive && (this.value.disk || !this.archive.failed)) { void this.fillOlder(false); return; }
    const source = find && this.value.findPage ? this.value.findPage : this.value;
    const cursor = newer ? source.newer : source.older;
    if (!cursor || this.value.paging) return;
    const id = newId();
    this.requested = { cursor, newer, find };
    try {
      this.socket?.send({ kind: 'history-page', cursor, limit: 100, clientMessageId: id,
        ...(newer ? { direction: 'newer' } : {}) });
    } catch { this.publish({ pageError: newer ? 'newer' : 'older' }); return; }
    this.publish({ paging: id, pageError: undefined });
    this.pageTimer = setTimeout(() => {
      if (this.value.paging === id) this.publish({ paging: undefined, pageError: newer ? 'newer' : 'older' });
    }, 30000);
  }
  send(event: Outgoing) {
    const { session, compatible, status } = this.value;
    if (!this.socket || this.resuming || this.value.historyMs === undefined || status !== 'Online' || !compatible || !session?.authority?.canMutate ||
        (event.kind === 'prompt' && session.authority.prompt !== 'full')) throw Error('Read-only session.');
    this.socket.send(event);
    if (event.kind === 'handoff') this.observe = true;
  }
  async act(event: Outgoing) {
    const id = newId();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Extract<Frame, { kind: 'ack' }>>((done, fail) => {
        this.replies.set(id, { done, fail });
        timer = setTimeout(() => fail(Error('No confirmation. Check the session before retrying.')), 60000);
        this.send({ ...event, clientMessageId: id });
        if (event.kind === 'command') {
          if (event.name === 'compact' || event.name === '/compact')
            this.publish({ live: { ...this.value.live, compact: { id, startedAt: Date.now(),
              prompt: this.tailMissing ? undefined : lastPrompt(this.value.rows) } } });
          if (event.name === 'stop' || event.name === 'interrupt') this.publish({ live: endTurn(this.value.live) });
        }
        if (event.kind === 'prompt') this.publish({ outbox: { id, text: String(event.text ?? ''), last: before(this.value.rows),
          files: Array.isArray(event.files) ? event.files.map((file: { name: string }) => file.name) : [] } });
      });
    } catch (error) {
      if (this.value.outbox?.id === id) this.publish({ outbox: undefined });
      if (this.value.live.compact?.id === id) this.publish({ live: { ...this.value.live, compact: undefined } });
      throw error;
    } finally {
      clearTimeout(timer);
      this.replies.delete(id);
    }
  }
}
