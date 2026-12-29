import type { Frame } from '@cosyncing/broker-client';
import type { Row, Host } from './index';
import { previewRows } from './content';
import { partLimit, type TranscriptEdit, type TranscriptIndex } from './transcripts';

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
  private disabled = false;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Write;
  constructor(private host: Host, readonly server: string, readonly key: string, readonly background = false) {}
  get failed() { return this.disabled; }
  get range(): DiskRange | undefined {
    const index = this.index;
    if (index && !this.disabled) return { replay: index.replay, start: index.start, stop: this.base };
  }
  async open() {
    this.flush();
    await this.writes;
    const { index, part, live } = await this.host.content(this.server, { transcript: this.key, open: !this.background });
    this.index = index;
    this.boundaries.clear();
    if (index?.end) this.boundaries.set(index.end, index.stop);
    this.base = part?.start ?? index?.stop ?? 0;
    this.disabled = false;
    return { index, rows: part?.rows ?? [], live };
  }
  release(cursor: string) {
    const stop = this.boundaries.get(cursor);
    if (stop === undefined) return;
    this.base = stop;
    this.boundaries.delete(cursor);
    return this.range;
  }
  async read(position: number, replay: string) {
    const { index, part } = await this.host.content(this.server, { transcript: this.key, readAt: position });
    return index?.replay === replay ? part : undefined;
  }
  private write(edit: Write) {
    this.writes = this.writes.then(async () => {
      if (this.disabled) return;
      if (edit.rows.some(item => item.bytes > partLimit)) { this.disabled = true; return; }
      const { index } = await this.host.content(this.server, { ...edit, revision: this.index?.revision });
      if (!index) this.disabled = true;
      else {
        this.index = index;
        if (edit.write === 'reset') this.boundaries.clear();
        if (edit.end) this.boundaries.set(edit.end, index.stop);
      }
    }).catch(() => { this.disabled = true; });
    return this.writes;
  }
  clear() {
    this.disabled = true;
    this.pending = undefined;
    clearTimeout(this.timer);
  }
  flush() {
    clearTimeout(this.timer);
    if (this.pending) void this.write(this.pending);
    this.pending = undefined;
  }
  live(rows: Row[]) {
    if (this.disabled || this.background) return;
    clearTimeout(this.timer);
    let first = rows.length, bytes = 0;
    while (first && bytes + rows[first - 1]!.bytes < partLimit / 2) bytes += rows[--first]!.bytes;
    this.pending = { transcript: this.key, write: 'live', at: Date.now(), rows: previewRows(rows.slice(first)) };
    this.timer = setTimeout(() => this.flush(), 500);
  }
  history(event: History, rows: Row[], title?: string) {
    this.pending = undefined;
    if (event.reset !== false) this.base = 0;
    return this.write({ transcript: this.key, at: Date.now(), write: event.reset === false ? 'after' : 'reset',
      opened: !this.background, rows: previewRows(rows), title, older: event.olderCursor,
      gap: !event.olderCursor && !!(event.truncated || event.hasEarlier || event.gap && !event.endCursor), end: event.endCursor,
      since: event.endCursor && event.newerHistory && !event.messages.some(m => m.type === 'tool-result' && m.pending)
        ? event.cursor ?? event.attachTicket : undefined });
  }
  async before(rows: Row[], older?: string) {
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
    let end = saved.length;
    do {
      let start = end, bytes = 0;
      while (start && bytes + saved[start - 1]!.bytes < partLimit / 2) bytes += saved[--start]!.bytes;
      if (start === end && start) start--;
      await this.write({ transcript: this.key, at, write: 'before', rows: saved.slice(start, end),
        older, first: end === saved.length, more: start > 0 });
      end = start;
    } while (end && !this.disabled);
    return this.range;
  }
}
