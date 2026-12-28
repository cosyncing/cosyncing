import { useEffect, useState } from 'react';
import type { Account } from '@cosyncing/client-core';
import { load, save } from './common';

export type Names = Record<string, string>;
export const hostOf = (account: Account) => new URL(account.origin).host;
// The reader's own name first, then the machine name the server reported.
export const serverName = (account: Account, names: Names) => names[account.id] || names['machine:' + account.id] || hostOf(account);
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
