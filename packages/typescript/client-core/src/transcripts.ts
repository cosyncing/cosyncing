import { newId } from '@cosyncing/broker-client';
import type { Row } from './index';
import { previewRows } from './content';

// Positions are local to one replay. Growing either end never renumbers a row.
export type TranscriptIndex = {
  format: 1; key: string; title: string; revision: string; replay: string; opened: number; at: number;
  start: number; stop: number; older?: string; end?: string; since?: string; gap?: boolean;
  bytes: number; liveBytes: number; staging?: { start: number; bytes: number };
  // When the session last changed on the server, as of these messages.
  changed?: number;
};
export type Part = { start: number; rows: Row[] };
export type TranscriptEdit =
  | { transcript: string; readAt?: number; open?: boolean }
  | { transcript: string; remove: true }
  | { transcript: string; write: 'reset' | 'before' | 'after' | 'live'; rows: Row[]; at: number;
      revision?: string; first?: boolean; more?: boolean; older?: string; end?: string; since?: string; gap?: boolean; title?: string; opened?: boolean; changed?: number };
// An empty file also has a revision. A late first save must not undo a removal.
export type TranscriptResult = { revision?: string; index?: TranscriptIndex; part?: Part; live?: Row[]; catalog?: TranscriptIndex[] };
export const catalogLimit = 64;
export const transcriptLimit = 10_000_000_000;
export const livePosition = Number.MAX_SAFE_INTEGER;
export const partLimit = 4 * 1024 * 1024;

export function validIndex(index: TranscriptIndex, key: string) {
  return index.format === 1 && index.key === key && typeof index.title === 'string' && typeof index.replay === 'string' &&
    typeof index.revision === 'string' && [index.start, index.stop, index.at, index.opened, index.bytes, index.liveBytes]
      .every(Number.isSafeInteger) && index.start <= 0 && index.stop >= 0 && index.bytes >= 0 &&
    [index.older, index.since, index.end].every(c => c === undefined || typeof c === 'string') &&
    (index.changed === undefined || Number.isFinite(index.changed));
}
export function decodePart(start: number, text: string, position: number): Part {
  const rows: Row[] = JSON.parse(text);
  if (!Array.isArray(rows) || !Number.isSafeInteger(start) || position < start || position - start >= rows.length ||
      !rows.every(r => typeof r.key === 'string' && Number.isFinite(r.bytes)) || previewRows(rows).length !== rows.length)
    throw Error('Invalid saved messages.');
  return { start, rows };
}

export function transcriptWrite(previous: TranscriptIndex | undefined, edit: Extract<TranscriptEdit, { write: string }>, empty?: string) {
  const { transcript: key, rows, write } = edit;
  if (!Number.isSafeInteger(edit.at) || !edit.revision || (previous?.revision ?? empty) !== edit.revision ||
      (!previous && write !== 'reset') || !Array.isArray(rows) || rows.length > 2000 ||
      previewRows(rows).length !== rows.length) return;
  // The renderer's clock can run a little ahead of the store's.
  const at = Math.min(edit.at, Date.now());
  const index: TranscriptIndex = write === 'reset' ?
    { format: 1, key, replay: newId(), revision: '', start: 0, stop: 0, opened: previous?.opened ?? 0,
      title: '', bytes: 0, liveBytes: 0, at, gap: edit.gap } : { ...previous! };
  index.revision = newId();
  index.at = at;
  if (edit.opened) index.opened = at;
  if (edit.title) index.title = edit.title.slice(0, 500);
  if (write === 'reset' || write === 'before' && !edit.more) index.older = edit.older;
  if (write === 'reset' || write === 'after') {
    index.since = edit.since;
    index.end = edit.end;
    index.changed = edit.changed;
  }
  if (write !== 'before') {
    index.bytes -= index.liveBytes;
    index.liveBytes = 0;
  }
  const staged = edit.first ? undefined : index.staging;
  const start = write === 'live' ? livePosition : write === 'before' ? (staged?.start ?? index.start) - rows.length : index.stop;
  if (write === 'reset' || write === 'after') index.stop += rows.length;
  const text = JSON.stringify(rows);
  const bytes = rows.length ? new TextEncoder().encode(text).length : 0;
  if (bytes > partLimit || !validIndex(index, key)) return;
  if (write === 'before') {
    // A crash between parts must leave the previous cursor and start paired.
    if (edit.first) index.bytes -= index.staging?.bytes ?? 0;
    index.staging = edit.more ? { start, bytes: (staged?.bytes ?? 0) + bytes } : undefined;
    if (!edit.more) index.start = start;
  }
  index.bytes += bytes;
  if (write === 'live') index.liveBytes = bytes;
  return { index, start, text };
}
