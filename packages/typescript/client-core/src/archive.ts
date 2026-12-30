import { newId, type Frame } from '@cosyncing/broker-client';
import type { SessionInfo } from '@cosyncing/protocol';
import type { Row, Host } from './index';
import { previewRows } from './content';
import { partLimit, type TranscriptEdit, type TranscriptIndex, type TranscriptResult, type Part } from './transcripts';

export type DiskRange = { replay: string; start: number; stop: number };
type Write = Extract<TranscriptEdit, { write: string }>;
type History = Extract<Frame, { kind: 'history' }>;

// The live projection begins at base. Everything before it can be read
// independently, even while the connection is being re-established.
export class Archive {
  private index?: TranscriptIndex;
  private base = 0;
  private boundaries = new Map<string, number>();
  private writes = Promise.resolve();
  private revision?: string;
  private unlock?: () => void;
  private cleared = false;
  private replay?: string;
  private start = 0;
  private tailSaved = true;
  private pages = new Map<number, { cursor: string; older?: string; count: number; rows?: Row[] }>();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Write;
  constructor(private host: Host, readonly server: string, readonly key: string, readonly background = false) {}
  get failed() { return this.cleared || !this.tailSaved; }
  // The change up to which the whole conversation is saved.
  get complete() { return this.index?.older || this.index?.staging ? undefined : this.index?.changed; }
  get range(): DiskRange | undefined {
    if (this.replay && !this.cleared && (!this.background || this.tailSaved))
      return { replay: this.replay, start: this.start, stop: this.base };
  }
  async open() {
    this.cleared = false;
    const locks = globalThis.navigator?.locks;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.unlock = resolve;
    let acquired = !this.background;
    if (locks) {
      // Readers share the lock. Only an unobserved session can be preloaded.
      const ready = Promise.withResolvers<boolean>();
      const name = JSON.stringify(['transcript', this.server, this.key]);
      void locks.request(name, this.background ? { ifAvailable: true } : { mode: 'shared' }, lock => {
        ready.resolve(!!lock);
        if (lock) return promise;
      }).catch(() => ready.resolve(false));
      if (!this.background) {
        const channel = new BroadcastChannel('readings:' + this.server);
        channel.postMessage(this.key);
        channel.close();
      }
      acquired = await ready.promise;
    }
    await this.writes;
    if (this.unlock !== resolve || this.cleared) return { rows: [] };
    const { index, part, live, revision }: TranscriptResult = acquired ?
      await this.host.content(this.server, { transcript: this.key, open: !this.background }).catch(() => ({})) : {};
    if (this.unlock !== resolve || this.cleared) return { rows: [] };
    this.index = index;
    this.revision = index?.revision ?? revision;
    this.replay = index?.replay;
    this.start = index?.start ?? 0;
    this.pages.clear();
    this.tailSaved = !!this.revision;
    this.boundaries.clear();
    if (index?.end) this.boundaries.set(index.end, index.stop);
    this.base = part?.start ?? index?.stop ?? 0;
    return { index, rows: part?.rows ?? [], live };
  }
  close() {
    this.flush();
    const unlock = this.unlock;
    this.unlock = undefined;
    if (unlock) void this.writes.then(unlock);
  }
  release(cursor: string) {
    const stop = this.boundaries.get(cursor);
    if (stop === undefined) return;
    this.base = stop;
    this.boundaries.delete(cursor);
    return this.range;
  }
  async read(position: number, replay: string,
    fetch: (cursor: string, older?: string) => Promise<Row[] | undefined>): Promise<Part | undefined> {
    if (replay !== this.replay || this.cleared) return;
    if (this.index?.replay === replay && position >= this.index.start) {
      const result = await this.host.content(this.server, { transcript: this.key, readAt: position }).catch(() => undefined);
      if (replay !== this.replay || this.cleared) return;
      if (result?.index?.replay === replay && result.part) return result.part;
    }
    for (const [start, page] of this.pages) {
      if (position < start || position >= start + page.count) continue;
      const rows = page.rows ?? await fetch(page.cursor, page.older);
      if (rows?.length === page.count && this.replay === replay && !this.cleared) return { start, rows };
      return;
    }
  }
  private async save(edit: Write) {
    if (this.cleared || !this.revision || this.background && !this.unlock) return;
    if (edit.rows.some(item => item.bytes > partLimit)) return;
    const write = () => this.host.content(this.server, { ...edit, revision: this.revision }).then(r => r.index, () => undefined);
    let next = await write();
    if (!next && !this.cleared && !this.background && this.unlock) {
      // A failure may be reported after commit. Never repeat an append
      // unless the store still has the exact revision we started with.
      const current = await this.host.content(this.server, { transcript: this.key }).catch(() => undefined);
      if (!this.cleared && (current?.index?.revision ?? current?.revision) === this.revision) next = await write();
    }
    if (next) {
      this.index = next;
      this.revision = next.revision;
    }
    return next;
  }
  private write(edit: Write) {
    this.writes = this.writes.then(async () => {
      if (this.cleared || edit.write !== 'reset' && !this.tailSaved) return;
      const index = await this.save(edit);
      if (edit.write === 'live' || this.cleared) return;
      this.tailSaved = !!index;
      if (edit.write === 'reset') {
        this.boundaries.clear();
        this.pages.clear();
        this.base = this.start = 0;
        this.replay = index?.replay ?? newId();
      }
      if (index && edit.end) this.boundaries.set(edit.end, index.stop);
    });
    return this.writes;
  }
  clear() {
    this.cleared = true;
    this.pages.clear();
    this.pending = undefined;
    clearTimeout(this.timer);
  }
  private flush() {
    clearTimeout(this.timer);
    if (this.pending) void this.write(this.pending);
    this.pending = undefined;
  }
  live(rows: Row[]) {
    if (this.cleared || this.background) return;
    clearTimeout(this.timer);
    let first = rows.length, bytes = 0;
    while (first && bytes + rows[first - 1]!.bytes < partLimit / 2) bytes += rows[--first]!.bytes;
    this.pending = { transcript: this.key, write: 'live', at: Date.now(), rows: previewRows(rows.slice(first)) };
    this.timer = setTimeout(() => this.flush(), 500);
  }
  history(event: History, rows: Row[], info?: SessionInfo) {
    this.pending = undefined;
    return this.write({ transcript: this.key, at: Date.now(), write: event.reset === false ? 'after' : 'reset',
      opened: !this.background, rows: previewRows(rows), title: info?.title,
      changed: info?.updatedAt ?? info?.createdAt, older: event.olderCursor,
      gap: !event.olderCursor && !!(event.truncated || event.hasEarlier || event.gap && !event.endCursor), end: event.endCursor,
      since: event.endCursor && event.newerHistory && !event.messages.some(m => m.type === 'tool-result' && m.pending)
        ? event.cursor ?? event.attachTicket : undefined });
  }
  before(rows: Row[], cursor: string, older?: string) {
    const saved = previewRows(rows).map(item => {
      const m = item.message;
      if (item.bytes <= partLimit / 2 || m.type !== 'tool-result') return item;
      const message = { type: m.type, callId: m.callId, toolName: m.toolName, title: m.title,
        result: typeof m.result === 'string' ? m.result.slice(0, 256 * 1024) : undefined, truncated: true };
      return { key: item.key, bytes: 2 * JSON.stringify(message).length, message };
    });
    // A backward page can contain many large tool results. Commit the
    // request cursor only with the final part of that page.
    const at = Date.now();
    this.writes = this.writes.then(async () => {
      if (this.cleared) return;
      const previous = this.index;
      let committed = false;
      if (previous && previous.replay === this.replay && previous.older === cursor && previous.start === this.start) {
        let end = saved.length;
        do {
          let start = end, bytes = 0;
          while (start && bytes + saved[start - 1]!.bytes < partLimit / 2) bytes += saved[--start]!.bytes;
          if (start === end && start) start--;
          const index = await this.save({ transcript: this.key, at, write: 'before', rows: saved.slice(start, end),
            older, first: end === saved.length, more: start > 0 });
          if (!index) break;
          end = start;
          committed = !end;
        } while (end);
      }
      // Keep the saved portion in place. The viewport can ask the server
      // for an unsaved page again after it leaves memory.
      if (this.cleared) return;
      if (this.background && !committed) { this.tailSaved = false; return; }
      const last = this.pages.get(this.start);
      if (last && saved.length) last.rows = undefined;
      this.start -= saved.length;
      if (!this.background && saved.length)
        this.pages.set(this.start, { count: saved.length, cursor, older, rows: committed ? undefined : saved });
    });
    return this.writes.then(() => this.range);
  }
}
