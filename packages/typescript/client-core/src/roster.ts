import type { SessionInfo } from '@cosyncing/protocol';
import type { Ref, RosterBatch } from '@cosyncing/broker-client';

export const sessionKey = ({ tool, id }: Ref) => JSON.stringify([tool, id]);

// All-time searches can outlive several updates to the recent list.
export function withHistory(recent: SessionInfo[], history?: SessionInfo[]) {
  if (!history) return recent;
  const keys = new Set(recent.map(sessionKey));
  return [...recent, ...history.filter(s => !keys.has(sessionKey(s)))];
}

export type RosterNode = {
  key: string; session: SessionInfo; parent?: RosterNode; children: RosterNode[];
  status: SessionInfo['status']; active: boolean; depth: number;
};

export function rosterLineage(sessions: SessionInfo[], includeHidden = false) {
  const nodes = new Map<string, RosterNode>();
  const native = new Map<string, RosterNode>();
  const identity = (s: SessionInfo, id: string) => JSON.stringify([s.machine, s.tool, id]);
  for (const session of sessions) {
    const key = sessionKey(session);
    nodes.set(key, { key, session, children: [], status: session.status, active: session.status !== 'idle', depth: 0 });
  }
  for (const node of nodes.values()) {
    const s = node.session;
    if (s.nativeId) native.set(identity(s, s.nativeId), node);
  }
  for (const node of nodes.values()) {
    const s = node.session;
    if (s.parentThreadId) node.parent = native.get(identity(s, s.parentThreadId));
  }

  // Resolve each chain once, parent first, even for cyclic or very deep input.
  const resolved = new Set<RosterNode>();
  const ordered: RosterNode[] = [];
  for (const start of nodes.values()) {
    if (resolved.has(start)) continue;
    const path = new Set<RosterNode>();
    let cursor: RosterNode | undefined = start;
    while (cursor && !resolved.has(cursor)) {
      if (path.has(cursor)) { cursor.parent = undefined; break; }
      path.add(cursor);
      cursor = cursor.parent;
    }
    for (const node of [...path].reverse()) {
      resolved.add(node);
      const { session, parent } = node;
      if (!includeHidden && (session.appHidden || session.appHiddenByAncestor || parent && !nodes.has(parent.key))) {
        nodes.delete(node.key);
        continue;
      }
      if (parent) {
        node.depth = parent.depth + 1;
        parent.children.push(node);
      }
      ordered.push(node);
    }
  }
  // A question keeps its branch visible. Only work rolls up to idle owners.
  const working = new Set<RosterNode>();
  for (const node of ordered.reverse()) {
    if (working.has(node) && node.status === 'idle') node.status = 'working';
    if (!node.parent) continue;
    if (node.active) node.parent.active = true;
    if (node.status === 'working' || working.has(node)) working.add(node.parent);
  }
  return nodes;
}

// A gap, a reset or an incomplete mutation needs a new snapshot.
export function rosterChanges(after: number, batch: RosterBatch) {
  if (batch.resetRequired || !Number.isSafeInteger(batch.revision) || !Array.isArray(batch.deltas)) return;
  const changes = new Map<string, SessionInfo | undefined>();
  for (const delta of batch.deltas) {
    if (delta.revision !== ++after || !delta.tool || !delta.sessionId) return;
    const key = sessionKey({ id: delta.sessionId, tool: delta.tool });
    if (!delta.removed && (!delta.session || sessionKey(delta.session) !== key)) return;
    changes.set(key, delta.removed ? undefined : delta.session);
  }
  if (after === batch.revision) return changes;
}

export function applyRosterChanges(sessions: SessionInfo[], changes: Map<string, SessionInfo | undefined>) {
  const rows = new Map(sessions.map(s => [sessionKey(s), s]));
  for (const [key, next] of changes) {
    const old = rows.get(key);
    if (!next) rows.delete(key);
    else if (old && (old.appVisibilityRevision ?? 0) > (next.appVisibilityRevision ?? 0)) {
      rows.set(key, { ...next, appHidden: old.appHidden, appHiddenByAncestor: old.appHiddenByAncestor,
        appVisibilityRevision: old.appVisibilityRevision });
    } else rows.set(key, next);
  }
  return [...rows.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
