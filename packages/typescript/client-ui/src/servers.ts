import { useEffect, useState } from 'react';
import type { Account } from '@cosyncing/client-core';
import { moveDraftFiles } from './uploads';
import { leaves, patch, readLayout, type SavedLayout } from './layout';
import { load, save } from './common';

export type Names = Record<string, string>;
export const hostOf = (account: Account) => new URL(account.origin).host;
// The reader's own name first, then the machine name the server reported.
// Two servers on one machine report the same name, so add their address.
export function serverName(account: Account, names: Names) {
  const machine = names['machine:' + account.id];
  if (names[account.id] || !machine) return names[account.id] || hostOf(account);
  const shared = Object.entries(names).filter(([key, name]) => key.startsWith('machine:') && name === machine).length > 1;
  return shared ? machine + ' (' + hostOf(account) + ')' : machine;
}
export function useNames(accounts: Account[]) {
  const [names, set] = useState<Names>(() => load('names', {}));
  // Imports in this window don't fire a storage event here.
  useEffect(() => { set(load('names', {})); }, [accounts]);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === 'cosy:names') set(load('names', {})); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);
  function put(key: string, name: string) {
    // A health response can arrive after an import added more names.
    const next = load<Names>('names', {});
    if ((next[key] ?? '') === name) return;
    if (name) next[key] = name;
    else delete next[key];
    save('names', next);
    set(next);
  }
  return { names, rename: (id: string, name: string) => put(id, name), learn: (id: string, machine: string) => put('machine:' + id, machine) };
}

// All windows share these stores. Finish the move before any can register a
// tab or mount an editor. Each source key survives until its copy is durable.
export async function moveServers(accounts: Account[]) {
  if (!accounts.some(a => a.merged?.length)) return;
  await navigator.locks.request('merge-servers', async () => {
    for (const { id, merged } of accounts) for (const from of merged ?? []) {
      const done = id + ':merged:' + from;
      if (load(done, false)) continue;
      await moveDraftFiles(from, id);
      for (const key of Object.keys(localStorage)) {
        if (key === 'cosy:active' || key.startsWith('cosy:active:')) {
          if (load(key.slice(5), '') === from) save(key.slice(5), id);
          continue;
        }
        if (!key.startsWith('cosy:' + from + ':')) continue;
        const suffix = key.slice(5 + from.length);
        const target = id + suffix;
        const incoming = JSON.parse(localStorage.getItem(key)!);
        if (suffix === ':layout' || suffix.startsWith(':window:')) {
          const prior = load<SavedLayout | undefined>(target, undefined);
          let combined = readLayout(prior);
          const panes = leaves(combined.tree);
          if (!panes.some(p => p.tabs.length)) combined = readLayout(incoming);
          else {
            const seen = new Set(panes.flatMap(p => p.tabs));
            for (const [i, pane] of leaves(readLayout(incoming).tree).entries()) {
              const dest = leaves(combined.tree)[i] ?? leaves(combined.tree)[0]!;
              const tabs = [...dest.tabs, ...pane.tabs.filter(tab => !seen.has(tab))];
              combined = patch(combined, dest.id, { tabs, active: dest.active || tabs[0] || '',
                titles: { ...pane.titles, ...dest.titles } });
            }
          }
          save(target, combined);
        } else if (suffix === ':saved') {
          const prior = load<SavedLayout[]>(target, []);
          save(target, [...prior, ...incoming.filter((l: SavedLayout) => !prior.some(p => p.name === l.name))]);
        } else if (suffix.startsWith(':draft:') && incoming) {
          const prior = load(target, '');
          if (!prior) save(target, incoming);
          else if (prior !== incoming) {
            const recovered = id + ':recovered:' + suffix.slice(':draft:'.length);
            localStorage.removeItem('cosy:' + recovered + ':seen');
            save(recovered, [...new Set([...load<string[]>(recovered, []), prior, incoming])]);
          }
        } else if (suffix.startsWith(':recovered:') && Array.isArray(incoming)) {
          save(target, [...new Set([...load<string[]>(target, []), ...incoming])]);
        } else if (suffix === ':cleanup' && !load(target, null)) save(target, incoming);
        localStorage.removeItem(key);
      }
      const names = load<Names>('names', {});
      delete names[from];
      delete names['machine:' + from];
      save('names', names);
      const alerts = load<{ muted: string[] } | null>('notify', null);
      if (alerts?.muted?.includes(from)) save('notify', { ...alerts, muted: alerts.muted.filter(key => key !== from) });
      save(done, true);
    }
  });
}
