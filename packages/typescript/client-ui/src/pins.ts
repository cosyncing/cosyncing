import { useEffect, useRef, useState } from 'react';
import type { Client, Pin, Pins } from '@cosyncing/broker-client';
import { errorText, sessionKey } from '@cosyncing/client-core';
import { load, save } from './common';

export const pinKey = (pin: Pin) => pin.kind === 'project' ? 'folder:' + pin.path : sessionKey(pin);
export const sessionPin = (key: string): Pin => { const [tool, id] = JSON.parse(key); return { kind: 'session', tool, id }; };
export const projectPin = (path: string): Pin => ({ kind: 'project', path });
type Edit = (items: Pin[]) => Pin[];

// The server keeps the list, so every device shows the same. Without a
// revision the list was made here, for a server that cannot keep one yet.
export function usePins(client: Client, id: string, shared: boolean | undefined, refresh: number, failed: (problem: string) => void) {
  const name = id + ':pins';
  const [pins, show] = useState<Partial<Pins>>(() => load(name, {}));
  const current = useRef(pins);
  const line = useRef(Promise.resolve());
  const waiting = useRef(0);
  function settle(next: Partial<Pins>) {
    current.current = next;
    save(name, next);
    if (!waiting.current) show(next);
  }
  // One write at a time. A change made on another device meanwhile is kept:
  // the same edit goes on top of the list the server answered with.
  async function write(edit: Edit, base: Pins) {
    for (let tries = 0; tries < 3; tries++) {
      const answer = await client.request('savePins', { baseRevision: base.revision, items: edit(base.items) });
      if (!answer.conflict) return answer;
      base = answer;
    }
    throw Error('Pins changed on another device. Try again.');
  }
  useEffect(() => {
    if (!shared) return;
    let stale = false;
    void client.request('pins', null).then(async answer => {
      const here = current.current.revision === undefined ? current.current.items ?? [] : [];
      const known = new Set(answer.items.map(pinKey));
      const next = here.some(pin => !known.has(pinKey(pin))) ?
        await write(items => [...items, ...here.filter(pin => !items.some(p => pinKey(p) === pinKey(pin)))], answer) : answer;
      if (!stale && !waiting.current) settle(next);
    }).catch(() => { /* The next refresh asks again. The last list stays in view. */ });
    return () => { stale = true; };
  }, [client, shared, refresh]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== 'cosy:' + name || waiting.current) return;
      current.current = load(name, {});
      show(current.current);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [name]);
  function change(edit: Edit) {
    const base = current.current;
    if (!shared || base.revision === undefined) return settle({ items: edit(base.items ?? []) });
    waiting.current++;
    show(now => ({ ...now, items: edit(now.items ?? []) }));
    line.current = line.current.then(() => write(edit, current.current as Pins)).then(next => { waiting.current--; settle(next); }, e => {
      waiting.current--;
      show(current.current);
      failed(errorText(e));
    });
  }
  return { pins: pins.items ?? [], change };
}
// Put a pin before or after another one, whether it was pinned already or not.
export const moveTo = (pin: Pin, target?: string, after = false): Edit => items => {
  const rest = items.filter(item => pinKey(item) !== pinKey(pin));
  const at = target === undefined ? -1 : rest.findIndex(item => pinKey(item) === target);
  rest.splice(at < 0 ? rest.length : at + (after ? 1 : 0), 0, pin);
  return rest;
};
export const without = (key: string): Edit => items => items.filter(item => pinKey(item) !== key);
export const shift = (key: string, by: number): Edit => items => {
  const next = [...items], from = next.findIndex(item => pinKey(item) === key), to = from + by;
  if (from >= 0 && to >= 0 && to < next.length) next.splice(to, 0, ...next.splice(from, 1));
  return next;
};
