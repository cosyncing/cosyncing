import { useEffect, useRef } from 'react';
import { Archive, Conversation, sessionKey, sessionRef, type Account, type Host } from '@cosyncing/client-core';
import type { SessionInfo } from '@cosyncing/protocol';
import { places } from './conversation';

type Pane = { active: string; tabs: string[] };
type Network = EventTarget & { saveData?: boolean; metered?: boolean };

export function useHistory(host: Host, account: Account, pool: Map<string, Conversation>, panes: Pane[],
  pinned: Set<string>, sessions: SessionInfo[], connected: boolean) {
  const server = account.readingId;
  const current = useRef({ panes, pinned, sessions });
  current.current = { panes, pinned, sessions };
  const completed = useRef(new Map<string, number>());
  const visited = useRef(new Map<string, number>());
  const wake = useRef<() => void>(undefined);
  // A busy server gets a longer rest, also when other conversations are opened.
  const rest = useRef(0);
  useEffect(() => { wake.current?.(); }, [panes, pinned, sessions]);
  useEffect(() => {
    if (!server || !connected) return;
    const network = (navigator as Navigator & { connection?: Network }).connection;
    let hidden = document.hidden ? Date.now() : 0;
    let idle: Conversation | undefined;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false, running = false;
    rest.current = Math.max(rest.current, Date.now() + 500);
    const seen = completed.current;
    const visible = () => current.current.panes.map(p => p.active).filter(Boolean);
    function close() {
      unsubscribe?.();
      if (idle?.snapshot().older && !idle.snapshot().pageError && !idle.archive?.failed) seen.delete(sessionKey(idle.ref));
      idle?.close();
      idle = undefined;
    }
    function schedule() {
      if (!stopped && !running && timer === undefined) timer = setTimeout(run, 50);
    }
    function visibility() {
      hidden = document.hidden ? Date.now() : 0;
      schedule();
    }
    async function run() {
      timer = undefined;
      if (stopped || running) return;
      if (network?.saveData || network?.metered || !navigator.onLine || hidden && Date.now() - hidden >= 300000) {
        close();
        return;
      }
      const keys = visible();
      const readers = keys.map(k => pool.get(k));
      if (readers.some(c => c?.snapshot().status === 'Offline')) { close(); return; }
      if (readers.some(c => !c || c.snapshot().paging || c.snapshot().status === 'Connecting' ||
          c.snapshot().status === 'Online' && c.snapshot().historyMs === undefined)) {
        return;
      }
      running = true;
      const started = performance.now();
      try {
        const next = readers.find(c => c?.snapshot().status === 'Online' && c.snapshot().older &&
          c.snapshot().disk && !c.snapshot().pageError);
        if (idle && (next || keys.includes(sessionKey(idle.ref)))) close();
        if (next) { await next.fillOlder(); return; }
        if (idle) {
          const state = idle.snapshot();
          if (!state.slow && (state.status === 'Connecting' || state.status === 'Online' && !state.disk && !idle.archive?.failed)) {
            running = false;
            return;
          }
          if (state.status === 'Online' && state.older && !state.pageError && state.disk) {
            await idle.fillOlder();
            return;
          }
          if (state.status === 'Offline') { close(); running = false; return; }
          rest.current = Date.now() + (state.slow ? 60000 : Math.max(1000, 4 * (state.historyMs ?? 0)));
          if (state.disk && !state.older) {
            const { updatedAt, createdAt } = state.session?.info ?? {};
            seen.set(sessionKey(idle.ref), updatedAt ?? createdAt ?? 0);
          }
          close();
        }
        if (!navigator.locks) { running = false; return; }
        if (Date.now() < rest.current) {
          running = false;
          // An open conversation may need its older messages meanwhile.
          timer = setTimeout(run, Math.min(1000, rest.current - Date.now()));
          return;
        }
        const { sessions, pinned, panes } = current.current;
        const cutoff = Date.now() - 7 * 86400000;
        const recent = sessions.filter(s => (s.updatedAt ?? s.createdAt ?? 0) >= cutoff)
          .sort((a, b) => (b.updatedAt ?? b.createdAt!) - (a.updatedAt ?? a.createdAt!));
        const byKey = new Map(sessions.map(s => [sessionKey(s), s]));
        for (const key of [...panes.flatMap(p => p.tabs), ...[...pinned].filter(key => byKey.has(key)), ...recent.map(sessionKey)]) {
          const session = byKey.get(key);
          const at = session?.updatedAt ?? session?.createdAt ?? 0;
          if (keys.includes(key) || pool.get(key)?.held || seen.get(key) === at) continue;
          // A working session changes all the time. Once a minute is enough
          // for one nobody is looking at.
          if (seen.has(key) && Date.now() - (visited.current.get(key) ?? 0) < 60000) continue;
          const ref = sessionRef(key);
          if (!ref) continue;
          seen.set(key, at);
          visited.current.set(key, Date.now());
          const reader = idle = new Conversation(host.client(account.id, 'history'), ref, undefined,
            new Archive(host, server!, key, true));
          await reader.prepare();
          if (stopped || reader !== idle || visible().includes(key) || reader.archive?.failed ||
              // Saved by an earlier run of the app.
              reader.archive?.complete === at) { close(); return; }
          rest.current = Date.now() + 1000;
          unsubscribe = reader.subscribe(schedule);
          reader.open({ mode: 'observe', historyOnly: true });
          return;
        }
        running = false;
      } finally {
        if (running) {
          running = false;
          // Leave the broker time for interactive work between 100-row pages,
          // at least as much as the last one took.
          if (!stopped) timer = setTimeout(run, Math.max(50, performance.now() - started));
        }
      }
    }
    const remove = panes.map(p => pool.get(p.active)?.subscribe(() => {
      const state = pool.get(p.active)?.snapshot();
      if (state?.historyMs !== undefined && state.disk && !state.older)
        seen.set(p.active, state.session?.info.updatedAt ?? state.session?.info.createdAt ?? 0);
      schedule();
    }));
    wake.current = schedule;
    document.addEventListener('visibilitychange', visibility);
    network?.addEventListener('change', schedule);
    window.addEventListener('online', schedule);
    window.addEventListener('offline', schedule);
    const clear = () => { stopped = true; clearTimeout(timer); close(); };
    const channel = new BroadcastChannel('readings:' + server);
    channel.onmessage = e => {
      if (idle && e.data === sessionKey(idle.ref)) {
        close();
        schedule();
        return;
      }
      if (e.data !== 'clear') return;
      clear();
      for (const reader of pool.values()) {
        places.delete(reader);
        reader.clearSaved();
      }
    };
    schedule();
    return () => {
      clear();
      wake.current = undefined;
      channel.close();
      remove.forEach(off => off?.());
      document.removeEventListener('visibilitychange', visibility);
      network?.removeEventListener('change', schedule);
      window.removeEventListener('online', schedule);
      window.removeEventListener('offline', schedule);
    };
  }, [server, connected, JSON.stringify(panes.map(p => p.active).filter(Boolean))]);
}
