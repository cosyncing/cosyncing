import type { AgentMessage, SessionInfo } from '@cosyncing/protocol';
import type { Attach, Client, Frame, Outgoing, Profile, Ref, Stream } from '@cosyncing/broker-client';
import { newId } from '@cosyncing/broker-client';
import { applyLive, emptyLive, isLiveMessage, type LiveState } from './live';

export * from './live';

export type Account = { origin: string; id: string };
export type Bounds = { x: number; y: number; width: number; height: number };
export type Alert = { id: string; tag: string; title: string; body: string; silent: boolean };
export type RouteEdit =
  | { action: 'list' | 'verify' | 'automatic' }
  | { action: 'select' | 'remove'; origin: string }
  | { action: 'add'; origin: string; key: string; proxy?: string; username?: string; password?: string };
export type RouteStatus = {
  origins: { origin: string; proxy?: string; ms?: number }[];
  key?: string; active?: string; fixed?: string;
};
export type Appearance = { theme: string; language: string; scale: number; compact: boolean };
export interface Host {
  routes?(id: string, edit: RouteEdit): Promise<RouteStatus>;
  importAppearance?(): Promise<Partial<Appearance> | undefined>;
  speechAvailable?(language: string): Promise<boolean>;
  dictate?(language: string, level: (value: number) => void): { result: Promise<string>; cancel(): void };
  desktop: boolean;
  notify(alert: Alert, clicked: () => void): Promise<'shown' | 'failed'>;
  // Desktop only: read the setting, or change it when a value is given.
  keepRunning?(value?: boolean): Promise<boolean>;
  // Desktop only: whether the system can store a credential safely.
  canRemember?(): Promise<boolean>;
  placement?(rect?: Bounds): Promise<Bounds>;
  openHtml?(text: string): Promise<void>;
  list(): Promise<Account[]>;
  // Give an account to sign in to again. It keeps its drafts and layouts.
  add(profile: Profile, remember: boolean, renew?: string): Promise<Account>;
  remove(id: string): Promise<void>;
  client(id: string): Client;
  detach?(id: string, session: Ref): Promise<void>;
}
export const sessionKey = ({ tool, id }: Ref) => JSON.stringify([tool, id]);
export const project = (s: SessionInfo) => s.projectName || s.cwd?.split(/[\\/]/).filter(Boolean).pop() || s.tool;
export const words = (m: AgentMessage) => m.type === 'user-message' ? m.text :
  m.type === 'model-output' || m.type === 'thinking' ? m.text ?? m.delta ?? '' : '';
export { newId };
export type Row = { key: string; message: AgentMessage; bytes: number };
export type Snapshot = {
  live: LiveState;
  rows: Row[]; older?: string; newer?: string; paging?: string;
  total?: number; historyMs?: number;
  session?: Extract<Frame, { kind: 'session' }>; compatible: boolean;
  status: 'Connecting' | 'Online' | 'Offline' | 'Ended' | 'Failed';
  // A problem the reader can dismiss, and why this attachment cannot write.
  feedback?: string; refusal?: string;
  // History arrived at least once, and whether the wait for it is overdue.
  loaded: boolean; slow?: boolean;
  usage?: Extract<AgentMessage, { type: 'token-count' }>; context?: { used: number; max?: number };
  outbox?: { id: string; text: string };
  options?: Extract<Frame, { kind: 'options' }>;
  commands: Extract<Frame, { kind: 'commands' }>['commands'];
  draft?: Extract<Frame, { kind: 'draft' }>;
  reconnects: number; attached?: boolean; interrupted?: boolean; occupied?: boolean;
};
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Operation failed';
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
const rowLimit = 500;
const byteLimit = 4 * 1024 * 1024;
// State and internal records. They are applied or ignored, never displayed,
// so they must not push real messages out of the bounded window either.
const internalEvents = new Set(['claude.init', 'init', 'transcript.unknown-type', 'dsh.session-event']);
const isRecord = (m: AgentMessage) => isLiveMessage(m) || m.type === 'status' || m.type === 'metadata-update' ||
  m.type === 'token-count' || m.type === 'event' && internalEvents.has(m.name) ||
  m.type === 'run-summary' && m.status === 'running';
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
  private pageTimer?: ReturnType<typeof setTimeout>;
  private historyTimer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private replies = new Map<string, Reply>();
  private value: Snapshot = { status: 'Connecting', rows: [], live: emptyLive, loaded: false, compatible: false, commands: [], reconnects: 0 };
  private paint?: number;
  private canPageForward = false;
  private requested?: { cursor: string; newer: boolean };
  private bytes = 0;
  private openedAt = 0;
  private failure?: string;
  private refused = false;
  private resuming = false;
  constructor(private client: Client, readonly ref: Ref) {}
  snapshot = () => this.value;
  get attachment() { return this.generation; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<Snapshot>) {
    this.value = { ...this.value, ...patch };
    if (this.paint === undefined) this.paint = requestAnimationFrame(() => {
      this.paint = undefined;
      this.listeners.forEach(listener => listener());
    });
  }
  private interrupt() {
    this.replies.forEach(r => r.fail(Error('Delivery uncertain. Check the conversation before retrying.')));
    this.replies.clear();
    clearTimeout(this.pageTimer);
    clearTimeout(this.historyTimer);
  }
  close() {
    this.generation++;
    clearTimeout(this.retry);
    this.socket?.close();
    this.socket = undefined;
    this.interrupt();
    if (this.paint !== undefined) cancelAnimationFrame(this.paint);
    this.paint = undefined;
  }
  open(options?: Attach) {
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
    this.close();
    this.openedAt = performance.now();
    this.refused = false;
    this.resuming = true;
    const generation = this.generation;
    this.publish({ status: 'Connecting', compatible: false, session: undefined, refusal: undefined, slow: false,
      paging: undefined, commands: [], historyMs: undefined, ...(this.attempt ? {} : { feedback: undefined }) });
    this.historyTimer = setTimeout(() => this.publish({ slow: true }), 20000);
    this.socket = this.client.attach(this.ref, options, event => {
      if (this.generation === generation) this.receive(event);
    });
  }
  dismiss() { this.publish({ feedback: undefined }); }
  // A fresh attachment repeats the newest messages. When they overlap what is
  // already loaded, keep the earlier part so the reader does not lose a place.
  // Another full history on the same attachment is a rewrite, such as undo or
  // compaction, and a complete one has nothing before it. Neither keeps rows.
  private retained(incoming: Row[]) {
    const known = new Map(this.value.rows.map((item, i) => [item.key, i]));
    const first = incoming.findIndex(item => known.has(item.key));
    // Messages without a key cannot be matched. The ones before the overlap
    // are loaded already, directly before it.
    return first < 0 || this.value.newer ? [] : this.value.rows.slice(0, Math.max(0, known.get(incoming[first]!.key)! - first));
  }
  private project(input: AgentMessage[], mode: 'older' | 'reset' | 'append' | 'newer', keep = false) {
    const incoming = input.filter(m => !isRecord(m)).map(row);
    let rows = mode === 'reset' ? keep ? this.retained(incoming) : [] : this.value.rows.slice();
    const kept = mode === 'reset' && rows.length > 0;
    if (mode === 'reset') this.bytes = rows.reduce((size, item) => size + item.bytes, 0);
    // Evict only at a server-supplied boundary. A page may contain unkeyed
    // messages, so retaining half a page and fetching it again duplicates rows.
    if ((mode === 'older' || mode === 'newer') && (incoming.length + rows.length > rowLimit ||
        incoming.reduce((size, item) => size + item.bytes, this.bytes) > byteLimit)) {
      rows = [];
      this.bytes = 0;
      this.publish({ interrupted: true, ...(mode === 'older' ?
        { newer: this.canPageForward ? this.requested?.cursor : undefined } : { older: this.requested?.cursor }) });
    }
    if (mode === 'older') incoming.reverse();
    for (let item of incoming) {
      const index = rows.findIndex(r => r.key === item.key);
      if (index >= 0) {
        if (mode === 'older') continue;
        const previous = rows[index]!;
        const m = item.message;
        if ((m.type === 'model-output' || m.type === 'thinking') && m.delta && m.text === undefined) {
          const text = words(previous.message) + m.delta;
          item = { key: item.key, message: { ...m, text }, bytes: item.bytes + 2 * text.length };
        }
        this.bytes -= previous.bytes;
        if (m.type === 'user-message' && m.steeringId && previous.message.type === 'user-message' && previous.message.queued) {
          rows.splice(index, 1);
          rows.push(item);
        } else rows[index] = item;
      } else if (mode === 'older') rows.unshift(item);
      else rows.push(item);
      this.bytes += item.bytes;
    }
    let clipped = false;
    while ((rows.length > rowLimit || this.bytes > byteLimit) && rows.length > 1) {
      this.bytes -= (mode === 'older' ? rows.pop() : rows.shift())!.bytes;
      clipped = true;
    }
    // The saved cursor points before the released rows. Following it would
    // leave a hole, so the next request for older messages starts over.
    this.publish({ rows, ...(clipped ? mode === 'older' ? { interrupted: true } : { older: undefined, interrupted: true } : {}) });
    return kept;
  }
  // The session frame describes the moment of attaching. Follow live status
  // from there, or Stop and the activity marks go stale within one turn.
  private observeState(message: AgentMessage) {
    const live = applyLive(this.value.live, message);
    if (live !== this.value.live) this.publish({ live });
    if (message.type === 'token-count') this.publish({ usage: message });
    if (message.type === 'metadata-update' && message.key === 'contextUsage') {
      const value = message.value as { used?: unknown; max?: unknown } | null;
      if (typeof value?.used === 'number') this.publish({ context: { used: value.used,
        max: typeof value.max === 'number' ? value.max : undefined } });
    }
    const { session } = this.value;
    if (message.type !== 'status' || !session) return;
    // Idle ends work in progress. It does not answer a pending question.
    const status = message.status === 'running' ? 'working' :
      message.status === 'idle' && session.info.status === 'working' ? 'idle' : undefined;
    if (status && status !== session.info.status) this.publish({ session: { ...session, info: { ...session.info, status } } });
  }
  private receive(event: Frame) {
    switch (event.kind) {
      case 'hello':
        this.publish({ compatible: event.compatibility?.readOnly === false &&
          event.compatibility.status !== 'hard-incompatible' });
        break;
      case 'session':
        this.attempt = 0;
        this.publish({ session: event, status: 'Online', occupied: false, attached: true, feedback: undefined });
        break;
      case 'history':
        this.canPageForward = !!event.newerHistory && !!event.endCursor;
        if (this.value.historyMs === undefined) this.publish({ historyMs: Math.round(performance.now() - this.openedAt) });
        clearTimeout(this.historyTimer);
        {
          const older = this.value.older;
          const kept = this.project(event.messages, event.reset === false ? 'append' : 'reset', this.resuming && !!event.olderCursor);
          this.resuming = false;
          this.publish({ older: kept ? older : event.olderCursor, newer: undefined, paging: undefined, interrupted: !!event.gap,
            total: event.truncated?.total, loaded: true, slow: false, ...(event.reset !== false && { outbox: undefined }) });
        }
        for (const message of event.messages) if (message.type === 'token-count' || message.type === 'metadata-update') this.observeState(message);
        this.publish({ live: event.messages.reduce(applyLive, event.reset === false ? this.value.live : emptyLive) });
        break;
      case 'history-page':
        if (!this.value.paging || this.value.paging !== event.clientMessageId) break;
        clearTimeout(this.pageTimer);
        if (this.requested?.newer !== (event.direction === 'newer')) {
          this.publish({ paging: undefined, feedback: 'History changed. Return to the latest messages.', interrupted: true });
          break;
        }
        if (event.direction === 'newer') {
          this.project(event.messages, 'newer');
          this.publish({ newer: event.hasMore ? event.cursor : undefined, paging: undefined });
        } else {
          this.project(event.messages, 'older');
          this.publish({ older: event.hasMore ? event.cursor : undefined, paging: undefined });
        }
        break;
      case 'message':
        this.observeState(event.message);
        if (isRecord(event.message)) break;
        if (event.message.type === 'user-message' && this.value.outbox) {
          // An agent that cannot name the exact send leaves the key out, and
          // attached files add their paths after the text.
          const { id, text } = this.value.outbox;
          const { clientKey, text: echo } = event.message;
          if (clientKey ? clientKey === id : echo.trimStart().startsWith(text.trim())) this.publish({ outbox: undefined });
        }
        if (this.value.newer && !['permission-request', 'permission-resolved', 'question-request', 'question-resolved'].includes(event.message.type)) {
          this.publish({ interrupted: true });
          break;
        }
        this.project([event.message], 'append');
        break;
      case 'options': this.publish({ options: event }); break;
      case 'commands': this.publish({ commands: event.commands }); break;
      case 'draft': this.publish({ draft: event }); break;
      case 'ack':
        if (event.clientMessageId && !event.pending) this.replies.get(event.clientMessageId)?.done(event);
        break;
      case 'attach-conflict': this.publish({ refusal: event.message }); break;
      case 'notice':
        // Before the history this explains the attachment. Later it reports
        // that an action worked, which the conversation itself shows.
        if (!this.value.loaded || this.value.status !== 'Online') this.publish({ refusal: event.message });
        break;
      case 'nack': case 'error': {
        const reply = event.clientMessageId ? this.replies.get(event.clientMessageId) : undefined;
        if (reply) { this.failure = event.message; reply.fail(Error(plain(event.message))); break; }
        if (event.clientMessageId && event.clientMessageId === this.value.paging) {
          clearTimeout(this.pageTimer);
          this.publish({ paging: undefined, older: undefined, interrupted: true });
          break;
        }
        // The broker repeats a refused action as a bare error. The control
        // that sent it already shows the reason.
        if (event.message === this.failure) { this.failure = undefined; break; }
        this.refused = true;
        this.publish({ feedback: plain(event.message) });
        break;
      }
      case 'ended':
        this.close();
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
        if (event.occupied || this.value.status === 'Failed') break;
        this.retry = setTimeout(() => {
          this.publish({ reconnects: this.value.reconnects + 1 });
          this.connect();
        }, Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5)));
    }
  }
  page(newer = false) {
    const cursor = newer ? this.value.newer : this.value.older;
    if (!cursor || this.value.paging || this.value.status !== 'Online') return;
    const id = newId();
    this.requested = { cursor, newer };
    try {
      this.socket?.send({ kind: 'history-page', cursor, limit: 100, clientMessageId: id,
        ...(newer ? { direction: 'newer' } : {}) });
    } catch (e) { this.publish({ feedback: errorText(e) }); return; }
    this.publish({ paging: id });
    this.pageTimer = setTimeout(() => {
      if (this.value.paging === id) this.publish({ paging: undefined, feedback: 'History request timed out.' });
    }, 30000);
  }
  send(event: Outgoing) {
    const { session, compatible, status } = this.value;
    if (!this.socket || status !== 'Online' || !compatible || !session?.authority?.canMutate ||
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
        if (event.kind === 'prompt') this.publish({ outbox: { id, text: String(event.text ?? '') } });
      });
    } catch (error) {
      if (this.value.outbox?.id === id) this.publish({ outbox: undefined });
      throw error;
    } finally {
      clearTimeout(timer);
      this.replies.delete(id);
    }
  }
}
