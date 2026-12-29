import { useEffect, useState } from 'react';
import type { Account } from '@cosyncing/client-core';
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
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === 'cosy:names') set(load('names', {})); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);
  function put(key: string, name: string) {
    set(current => {
      if ((current[key] ?? '') === name) return current;
      const known = new Set(accounts.flatMap(a => [a.id, 'machine:' + a.id]).concat(key));
      const next = Object.fromEntries(Object.entries({ ...current, [key]: name }).filter(([id, value]) => value && known.has(id)));
      save('names', next);
      return next;
    });
  }
  return { names, rename: (id: string, name: string) => put(id, name), learn: (id: string, machine: string) => put('machine:' + id, machine) };
}
