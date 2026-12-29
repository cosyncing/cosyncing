import type { Report, Result } from '@cosyncing/broker-client';
import { decodeSessionInfo, type SessionInfo } from '@cosyncing/protocol';
import { sessionKey } from './roster';
import type { Row } from './index';

export type Reading = {
  sessions?: SessionInfo[];
  day?: string;
  usage?: Report;
  quota?: Result<'quota'>['data'];
  rows?: Row[];
};
export type ContentEdit = 'clear' | 'size' | 'overview' | { read: string } | { key: string; at: number; value: Reading };
export type ContentResult = Reading & { size?: number };
type Entry = Extract<ContentEdit, { key: string }>;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).length;
const tailLimit = 256 * 1024;
export const contentLimit = 8 * 1024 * 1024;

// Only transcript content. Decisions, live state, attachments and terminal output
// need a fresh connection. Keep the original keys for the scroll anchor.
export function previewRows(rows: Row[]) {
  // A finished command's call keeps the state it started with.
  const done = new Set(rows.flatMap(({ message: m }) => m.type === 'tool-result' && finished(m) ? [m.callId] : []));
  return rows.filter(row => previewRow(row, done));
}
function finished(m: Extract<Row['message'], { type: 'tool-call' | 'tool-result' }>) {
  return !(m.type === 'tool-result' && m.pending) && !(m.semantic?.kind === 'command' && m.semantic.state === 'running');
}
function previewRow({ message: m }: Row, done: Set<string>) {
  switch (m.type) {
    case 'user-message': return !m.queued && typeof m.text === 'string';
    case 'model-output': case 'thinking': return typeof (m.text ?? m.delta) === 'string';
    case 'run-summary': return m.status !== 'running';
    case 'tool-call': return finished(m) || done.has(m.callId);
    case 'tool-result': return finished(m);
    case 'fs-edit': case 'history-reset': case 'notice': return true;
    default: return false;
  }
}
export function savedTail(rows: Row[]) {
  const tail: Row[] = [];
  let remaining = tailLimit - 2;
  for (const row of previewRows(rows).reverse()) {
    if (tail.length === 60) break;
    remaining -= size(JSON.stringify(row)) + 1;
    if (remaining < 0) break;
    tail.push(row);
  }
  return tail.reverse();
}

function valid({ key, at, value }: Entry) {
  if (!Number.isSafeInteger(at) || !value || typeof key !== 'string') return false;
  if (Object.keys(value).length !== (key === 'usage' ? 2 : 1)) return false;
  if (key === 'list') return Array.isArray(value.sessions) && value.sessions.every(s =>
    s.status === 'idle' && s.attachMode === 'observe' && decodeSessionInfo(s));
  if (key === 'usage') return typeof value.day === 'string' && Number.isFinite(value.usage?.totals?.tokens) &&
    Number.isFinite(value.usage?.totals?.requests) && (!value.usage?.hourly || Array.isArray(value.usage.hourly.buckets) &&
      value.usage.hourly.buckets.every(b => Number.isInteger(b.hour)));
  if (key === 'quota') return typeof value.quota?.enabled === 'boolean' && Object.values(value.quota.providers ?? {})
    .every(p => !p.buckets || Array.isArray(p.buckets) && p.buckets.every(b => typeof b.bucket === 'string'));
  const rows = value.rows;
  return key.startsWith('[') && Array.isArray(rows) && rows.length <= 60 && size(JSON.stringify(rows)) <= tailLimit &&
    rows.every(r => typeof r.key === 'string' && Number.isFinite(r.bytes)) && previewRows(rows).length === rows.length &&
    new Set(rows.map(r => r.key)).size === rows.length;
}

// A conversation that merely aged out of the recent window can still be opened.
function missingRecent(previous: SessionInfo[] = [], sessions: SessionInfo[]) {
  const keys = new Set(sessions.map(sessionKey));
  const cutoff = Date.now() - 7 * 86400000;
  return new Set(previous.filter(s => !keys.has(sessionKey(s)) && (s.updatedAt ?? s.createdAt ?? Infinity) > cutoff).map(sessionKey));
}

// Merge a single answer under the host's write lock, never a window's copy
// of the whole server. A late writer cannot roll back a newer answer.
export class SavedContent {
  private entries: Entry[] = [];
  private bytes = 0;
  constructor(text?: string) {
    if (!text || typeof text !== 'string') return;
    const bytes = size(text);
    if (bytes > contentLimit) return;
    try {
      const [version, ...entries]: [number, ...Entry[]] = JSON.parse(text);
      if (version !== 1 || entries.length > 33 || !entries.every(valid) ||
          entries.filter(e => e.value.rows).length > 30 || new Set(entries.map(e => e.key)).size !== entries.length) return;
      this.entries = entries;
      this.bytes = bytes;
    } catch { /* Discard an unreadable snapshot. */ }
  }
  read(edit: 'size' | 'overview' | { read: string }): ContentResult {
    if (edit === 'size') return { size: this.bytes };
    if (edit !== 'overview') return this.entries.find(e => e.key === edit.read)?.value ?? {};
    const result: Reading = {};
    for (const { value } of this.entries) if (!value.rows) Object.assign(result, value);
    return result;
  }
  write(entry: Entry) {
    if (!valid(entry) || this.entries.some(e => e.key === entry.key && e.at > entry.at)) return;
    const missing = entry.value.sessions && missingRecent(this.entries.find(e => e.key === 'list')?.value.sessions, entry.value.sessions);
    const entries = [entry, ...this.entries.filter(e => e.key !== entry.key && !missing?.has(e.key))]
      .sort((a, b) => Number(!!a.value.rows) - Number(!!b.value.rows) || b.at - a.at);
    let bytes = 3, count = 0;
    const parts = ['1'];
    this.entries = entries.filter(e => {
      if (e.value.rows && (!e.value.rows.length || count >= 30)) return false;
      const part = JSON.stringify(e);
      const length = size(part) + 1;
      if (bytes + length > contentLimit) return false;
      if (e.value.rows) count++;
      bytes += length;
      parts.push(part);
      return true;
    });
    this.bytes = bytes;
    return '[' + parts.join(',') + ']';
  }
}
