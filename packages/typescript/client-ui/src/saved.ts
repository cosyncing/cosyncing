import type { SessionInfo } from '@cosyncing/protocol';
import type { Account, Host, Reading } from '@cosyncing/client-core';

// The same projection is used when switching to a server seen in this window.
export function identities(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map(({ tool, id, title, machine, cwd, projectName, origin, parentThreadId, nativeId,
    appHidden, appHiddenByAncestor, updatedAt, createdAt }) => ({
    tool, id, title, machine, cwd, projectName, origin, parentThreadId, nativeId,
    appHidden, appHiddenByAncestor, updatedAt, createdAt, status: 'idle', attachMode: 'observe',
  }));
}

const pending = new WeakMap<Account, Map<string, { timer: ReturnType<typeof setTimeout>; write(): void }>>();
export function saveLater(host: Host, account: Account, key: string, collect: () => Reading) {
  const { readingId } = account;
  if (!readingId) return;
  const writes = pending.get(account) ?? new Map();
  pending.set(account, writes);
  clearTimeout(writes.get(key)?.timer);
  // Record arrival, not the time the timer happens to run in a background tab.
  const at = Date.now();
  function write() {
    writes.delete(key);
    void host.content(readingId!, { key, at, value: collect() }).catch(() => {});
  }
  writes.set(key, { timer: setTimeout(write, 1000), write });
}
export function saveNow(account: Account) {
  for (const { timer, write } of pending.get(account)?.values() ?? []) { clearTimeout(timer); write(); }
}
