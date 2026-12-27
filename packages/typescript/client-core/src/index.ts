import type { AgentMessage, SessionInfo } from '@cosyncing/protocol';
import type { Attach, Client, Frame, Outgoing, Profile, Ref, Stream } from '@cosyncing/broker-client';
import { newId } from '@cosyncing/broker-client';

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
  notify(alert: Alert, clicked: () => void): void;
  placement?(rect?: Bounds): Promise<Bounds>;
  openHtml?(text: string): Promise<void>;
  list(): Promise<Account[]>;
  add(profile: Profile, remember: boolean): Promise<Account>;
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
  rows: Row[]; older?: string; newer?: string; paging?: string;
  total?: number; historyMs?: number;
  session?: Extract<Frame, { kind: 'session' }>; compatible: boolean;
  status: 'Connecting' | 'Online' | 'Offline' | 'Ended'; feedback?: string;
  options?: Extract<Frame, { kind: 'options' }>;
  commands: Extract<Frame, { kind: 'commands' }>['commands'];
  draft?: Extract<Frame, { kind: 'draft' }>;
  reconnects: number; attached?: boolean; interrupted?: boolean; occupied?: boolean;
};
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Operation failed';
}
function row(message: AgentMessage): Row {
  const identity = message.type === 'file-artifact' ? message.artifactKey :
    message.type === 'goal-state' ? message.key ?? 'current' : 'key' in message ? message.key :
    'callId' in message ? message.callId : 'requestId' in message ? message.requestId : undefined;
  return { key: identity ? JSON.stringify([message.type, identity]) : newId(),
    message, bytes: 2 * JSON.stringify(message).length };
}
const rowLimit = 500;
const byteLimit = 4 * 1024 * 1024;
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
  private listeners = new Set<() => void>();
  private replies = new Map<string, Reply>();
  private value: Snapshot = { status: 'Connecting', rows: [], compatible: false, commands: [], reconnects: 0 };
  private paint?: number;
  private canPageForward = false;
  private requested?: { cursor: string; newer: boolean };
  private bytes = 0;
  private openedAt = 0;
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
    const generation = this.generation;
    this.publish({ status: 'Connecting', compatible: false, session: undefined, feedback: undefined,
      paging: undefined, commands: [], historyMs: undefined });
    this.socket = this.client.attach(this.ref, options, event => {
      if (this.generation === generation) this.receive(event);
    });
  }
  private project(input: AgentMessage[], mode: 'older' | 'reset' | 'append' | 'newer') {
    let rows = mode === 'reset' ? [] : this.value.rows.slice();
    if (mode === 'reset') this.bytes = 0;
    const incoming = input.map(row);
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
    this.publish({ rows, ...(clipped ? { interrupted: true } : {}) });
  }
  private receive(event: Frame) {
    switch (event.kind) {
      case 'hello':
        this.publish({ compatible: event.compatibility?.readOnly === false &&
          event.compatibility.status !== 'hard-incompatible' });
        break;
      case 'session':
        this.attempt = 0;
        this.publish({ session: event, status: 'Online', occupied: false, attached: true });
        break;
      case 'history':
        this.canPageForward = !!event.newerHistory && !!event.endCursor;
        if (this.value.historyMs === undefined) this.publish({ historyMs: Math.round(performance.now() - this.openedAt) });
        this.publish({ older: event.olderCursor, newer: undefined, paging: undefined, interrupted: !!event.gap,
          feedback: event.gap?.message, total: event.truncated?.total });
        this.project(event.messages, event.reset === false ? 'append' : 'reset');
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
      case 'error': case 'notice': case 'attach-conflict': case 'nack':
        if (event.clientMessageId) this.replies.get(event.clientMessageId)?.fail(Error(event.message));
        this.publish({ feedback: event.message, ...(event.clientMessageId === this.value.paging ? { paging: undefined } : {}) });
        break;
      case 'ended':
        this.close();
        this.publish({ status: 'Ended', session: undefined, compatible: false, feedback: event.reason });
        break;
      case 'disconnected':
        // Ignore late frames but retain this window's editor reservation
        // until we reconnect or the user actually closes the session.
        this.generation++;
        this.interrupt();
        this.publish({ status: 'Offline', compatible: false, session: undefined, feedback: event.reason, occupied: event.occupied });
        if (event.occupied) break;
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
    }, 15000);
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
        timer = setTimeout(() => fail(Error('No confirmation. Check the session before retrying.')), 30000);
        this.send({ ...event, clientMessageId: id });
      });
    } finally {
      clearTimeout(timer);
      this.replies.delete(id);
    }
  }
}
