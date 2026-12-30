import { useLayoutEffect, useMemo, useState } from 'react';
import type { Conversation, DiskRange, Part, Row } from '@cosyncing/client-core';
import type { DisplayRow } from './tool-activity';

export function* messageKeys(row: DisplayRow) {
  yield row.key;
  if (row.action?.resultKey) yield row.action.resultKey;
  for (const step of row.steps ?? []) {
    yield step.key;
    if ('resultKey' in step && step.resultKey) yield step.resultKey;
  }
}

const end = (p: Part) => p.start + p.rows.length;
const heights = new WeakMap<Conversation, Map<string, number>>();
type Run = { replay: string; parts: Part[] };
type Read = { position: number; height: number; keep?: { low: number; high: number } };

function project(parts: Part[], base: number, tail: Row[], display: (rows: Row[]) => DisplayRow[]) {
  const from = parts[0]?.start ?? base;
  const last = parts.at(-1);
  const atEnd = !last || end(last) === base;
  const to = atEnd ? base + tail.length : end(last);
  const positions = new Map<string, number>();
  const input: Row[] = [];
  if (atEnd) tail.forEach((row, i) => positions.set(row.key, base + i));
  for (const part of parts) {
    part.rows.forEach((row, i) => {
      if (positions.has(row.key)) return;
      positions.set(row.key, part.start + i);
      input.push(row);
    });
  }
  const rows = display(atEnd ? input.concat(tail) : input);
  const indices = new Map<string, number>();
  // Each folded row spans the interval up to the next visible message.
  // Concurrent results and attachments can appear out of storage order.
  const starts = rows.map((row, i) => {
    let first = positions.get(row.key)!;
    for (const key of messageKeys(row)) {
      indices.set(key, i);
      first = Math.min(first, positions.get(key) ?? first);
    }
    return first;
  });
  starts.push(to);
  for (let i = starts.length - 2; i >= 0; i--) starts[i] = Math.min(starts[i]!, starts[i + 1]!);
  if (rows.length) starts[0] = from;
  return { rows, positions, indices, starts, from, to, atEnd };
}

export function useHistoryWindow(conversation: Conversation, disk: DiskRange | undefined, tail: Row[],
  display: (rows: Row[]) => DisplayRow[]) {
  const [run, set] = useState<Run>();
  const replay = disk?.replay;
  const start = disk?.start ?? 0;
  const base = disk?.stop ?? 0;
  const stop = base + tail.length;
  const parts = useMemo(() => run && run.replay === replay ? run.parts : [], [run, replay]);
  if (run && (run.replay !== replay || parts.some(p => p.start < start || end(p) > base))) {
    set(replay ? { replay, parts: parts.filter(p => p.start >= start && end(p) <= base) } : undefined);
  }
  const paper = useMemo(() => project(parts, base, tail, display), [parts, base, tail, display]);
  const sizes = useMemo(() => {
    const saved = heights.get(conversation) ?? new Map<string, number>();
    heights.set(conversation, saved);
    return saved;
  }, [conversation]);
  const estimate = (row: DisplayRow) => sizes.get(row.key) ?? (row.steps ? 36 : 96);
  const queue = useMemo<{ wanted?: Read; reading?: boolean }>(() => ({}), [conversation, replay, base]);
  useLayoutEffect(() => () => { queue.wanted = undefined; }, [queue]);

  // One read at a time. A drag can replace the destination while it is in flight.
  async function load(request?: Read) {
    queue.wanted = request;
    if (queue.reading || !disk || !request) return;
    queue.reading = true;
    try {
      while (queue.wanted) {
        const { position, keep, height } = queue.wanted;
        const next = keep ? parts.slice() : [];
        let at = position;
        for (;;) {
          if (at < base) {
            const part = await conversation.read(at, disk.replay);
            if (queue.wanted?.position !== position || !!queue.wanted.keep !== !!keep) break;
            if (!part || conversation.snapshot().disk?.replay !== replay) return;
            if (at < (next[0]?.start ?? base)) next.unshift(part);
            else next.push(part);
          }
          if (queue.wanted.keep) {
            trim(next, position < paper.from, queue.wanted.keep);
          } else {
            // A whole part can fold to a single line. Fill the new view
            // before replacing the messages under the reader's hand.
            const page = project(next, base, tail, display);
            let above = 0, below = 0;
            page.rows.forEach((row, i) => {
              if (page.starts[i]! < position) above += estimate(row);
              else below += estimate(row);
            });
            if (above < height && page.from > start) { at = page.from - 1; continue; }
            if (below < height && !page.atEnd) { at = page.to; continue; }
          }
          set({ replay: disk.replay, parts: next });
          return;
        }
      }
    } finally { queue.reading = false; }
  }
  return { ...paper, start, stop, atStart: paper.from === start, sizes, estimate, load };
}

function trim(parts: Part[], before: boolean, keep: { low: number; high: number }) {
  let count = 0, bytes = 0;
  for (const p of parts) {
    count += p.rows.length;
    for (const row of p.rows) bytes += row.bytes;
  }
  while (count > 900 || bytes > 6 * 1024 * 1024) {
    const far = before ? parts.at(-1)! : parts[0]!;
    if (before ? far.start < keep.high : end(far) > keep.low) break;
    if (before) parts.pop();
    else parts.shift();
    count -= far.rows.length;
    for (const row of far.rows) bytes -= row.bytes;
  }
}
