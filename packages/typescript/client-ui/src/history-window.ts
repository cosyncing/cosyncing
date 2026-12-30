import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Conversation, DiskRange, Part, Row } from '@cosyncing/client-core';
import type { DisplayRow } from './tool-activity';

export type PaperRow = DisplayRow | { key: string; from: number; count: number; steps?: never };
type Window = { replay: string; parts: Part[] };
const end = (p: Part) => p.start + p.rows.length;

// Keep both ends ready for a thumb drag. Only the neighbourhood of the
// viewport moves through memory. Each unloaded interval costs one estimate.
export function useHistoryWindow(conversation: Conversation, disk: DiskRange | undefined, tail: Row[],
  display: (rows: Row[]) => DisplayRow[], held: boolean, target?: number) {
  const [window, set] = useState<Window>();
  const center = useRef<number>(undefined);
  // What the thumb passes while it is held. The page keeps its size then, so
  // these messages lie over it instead of taking their place in it.
  const [glance, show] = useState<{ position: number; rows: DisplayRow[] }>();
  const wanted = useRef<number>(undefined);
  const looking = useRef(false);
  const holding = useRef(held);
  holding.current = held;
  const replay = disk?.replay;
  const pending = useMemo(() => new Set<number>(), [replay]);
  const load = useCallback((position: number) => {
    if (!disk || position < disk.start || position >= disk.stop || pending.has(position) ||
        window?.replay === replay && window?.parts.some(p => p.start <= position && end(p) > position)) return;
    pending.add(position);
    void conversation.read(position, disk.replay).then(part => {
      if (!part || conversation.snapshot().disk?.replay !== replay) return;
      set(previous => {
        const parts = previous?.replay === disk.replay ? previous.parts : [];
        if (parts.some(p => p.start === part.start)) return previous;
        const focus = target ?? center.current ?? disk.stop;
        const distance = (p: Part) => p.start === disk.start || end(p) === disk.stop ? -1 :
          Math.max(p.start - focus, focus - end(p), 0);
        let bytes = 0, rows = 0;
        const kept = [...parts, part].sort((a, b) => distance(a) - distance(b)).filter(p => {
          if (distance(p) > 0 && (rows >= 900 || bytes >= 6 * 1024 * 1024)) return false;
          rows += p.rows.length;
          bytes += p.rows.reduce((n, r) => n + r.bytes, 0);
          return true;
        });
        if (!kept.includes(part)) return previous;
        return { replay: disk.replay, parts: kept.sort((a, b) => a.start - b.start) };
      });
    }).catch(() => {}).finally(() => {
      pending.delete(position);
      if (!holding.current) show(undefined);
    });
  }, [disk, conversation, pending, window, replay, target]);
  useEffect(() => {
    if (!disk) return;
    load(disk.start);
    load(disk.stop - 1);
    if (target !== undefined) {
      load(target);
    }
  }, [disk, target, load]);
  const paper = useMemo(() => {
    const positions = new Map<string, number>();
    const rows: PaperRow[] = [];
    const known = new Set(tail.map(r => r.key));
    let cursor = disk?.start ?? 0;
    let block: Row[] = [];
    function gap(stop: number) {
      if (cursor >= stop) return;
      rows.push(...display(block));
      block = [];
      rows.push({ key: 'gap:' + cursor, from: cursor, count: stop - cursor });
      cursor = stop;
    }
    if (disk && window?.replay === disk.replay) {
      for (const part of window.parts) {
        if (part.start < cursor || end(part) > disk.stop) continue;
        gap(part.start);
        for (const item of part.rows) {
          if (!known.has(item.key)) {
            block.push(item);
            positions.set(item.key, cursor);
            known.add(item.key);
          }
          cursor++;
        }
      }
    }
    gap(disk?.stop ?? 0);
    rows.push(...display(block.concat(tail)));
    return { rows, positions };
  }, [disk, tail, window, display]);
  const shown = useRef(paper);
  if (!held) shown.current = paper;
  // One read at a time: a fast drag skips what it has already passed.
  async function look(position?: number) {
    wanted.current = position;
    if (position === undefined) { show(undefined); return; }
    if (looking.current || !disk) return;
    looking.current = true;
    try {
      let last: number | undefined;
      while (wanted.current !== undefined && wanted.current !== last) {
        last = wanted.current;
        const part = await conversation.read(last, disk.replay);
        if (!part) break;
        let found = part.rows.slice(last - part.start);
        if (found.length < 40 && end(part) < disk.stop)
          found = found.concat((await conversation.read(end(part), disk.replay))?.rows ?? []);
        if (wanted.current !== undefined) show({ position: last, rows: display(found.slice(0, 60)).slice(0, 24) });
      }
    } catch { /* The page itself loads this part once the thumb is let go. */ }
    finally { looking.current = false; }
  }
  function near(index: number, offset: number, last: number) {
    const item = shown.current.rows[index];
    if (!item || !disk) return;
    const pos = !holding.current && glance ? glance.position : 'from' in item ? item.from + Math.max(0, Math.min(item.count - 1, Math.floor(offset / 96))) :
      shown.current.positions.get(item.key) ?? disk.stop;
    if (holding.current) {
      void look(shown.current.rows.slice(index, last + 1).some(row => 'from' in row) ? pos : undefined);
      return;
    }
    wanted.current = undefined;
    center.current = pos;
    const part = window?.parts.find(p => p.start <= pos && end(p) > pos);
    if (!part) load(pos);
    load((part?.start ?? pos) - 1);
    load(part ? end(part) : pos + 1);
  }
  return { ...shown.current, near, glance };
}
