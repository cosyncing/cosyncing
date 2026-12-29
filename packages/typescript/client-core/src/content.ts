import type { Report, Result } from '@cosyncing/broker-client';
import { decodeSessionInfo, type SessionInfo } from '@cosyncing/protocol';
import { sessionKey } from './roster';
import type { TranscriptEdit, TranscriptResult } from './transcripts';
import type { Row } from './index';

export type Reading = {
  sessions?: SessionInfo[];
  day?: string;
  usage?: Report;
  quota?: Result<'quota'>['data'];
};
export type ContentEdit = TranscriptEdit | { catalog: number } | 'clear' | 'size' | 'overview' | { key: string; at: number; value: Reading };
export type ContentResult = Reading & TranscriptResult & { size?: number };
type Entry = Extract<ContentEdit, { key: string }>;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).length;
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
    case 'permission-resolved': case 'question-resolved': case 'event':
    case 'fs-edit': case 'history-reset': case 'notice': case 'error': return true;
    default: return false;
  }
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
  return false;
}

// A conversation that merely aged out of the recent window can still be opened.
export function missingRecent(previous: SessionInfo[] = [], sessions: SessionInfo[]) {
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
      if (version !== 2 || entries.length > 3 || !entries.every(valid) ||
          new Set(entries.map(e => e.key)).size !== entries.length) return;
      this.entries = entries;
      this.bytes = bytes;
    } catch { /* Discard an unreadable snapshot. */ }
  }
  read(edit: 'size' | 'overview'): ContentResult {
    if (edit === 'size') return { size: this.bytes };
    const result: Reading = {};
    for (const { value } of this.entries) Object.assign(result, value);
    return result;
  }
  write(entry: Entry) {
    if (!valid(entry) || this.entries.some(e => e.key === entry.key && e.at > entry.at)) return;
    const entries = [entry, ...this.entries.filter(e => e.key !== entry.key)];
    let bytes = 3;
    const parts = ['2'];
    this.entries = entries.filter(e => {
      const part = JSON.stringify(e);
      const length = size(part) + 1;
      if (bytes + length > contentLimit) return false;
      bytes += length;
      parts.push(part);
      return true;
    });
    this.bytes = bytes;
    return '[' + parts.join(',') + ']';
  }
}
