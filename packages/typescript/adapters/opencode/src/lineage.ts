/**
 * Which subagent sessions an OpenCode roster leg lists, for both generations.
 *
 * OpenCode's `task` tool starts each subagent in a session of its own whose `parentID` names the
 * session that started it, and a long session can start hundreds of them. Every one of them is kept,
 * so the roster lists only the recent ones, under a parent it lists too.
 */

/** How long a subagent row stays listed after its last update: the 7 days of the live pane. */
export const OPENCODE_SUBAGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Subagent rows listed under one parent, the most recently updated first. */
export const OPENCODE_SUBAGENTS_PER_PARENT = 32;

/** How to read a row's identity, parent and update time. */
export interface LineageReader<T> {
  id(item: T): string;
  parent(item: T): string | undefined;
  updated(item: T): number;
}

/**
 * The rows a roster leg lists, parents before their subagents. A subagent row is listed only under a
 * parent the leg lists too, only when it was updated within {@link OPENCODE_SUBAGENT_WINDOW_MS}, and
 * at most {@link OPENCODE_SUBAGENTS_PER_PARENT} of them per parent. A subagent whose parent is missing
 * (deleted, archived, or itself left out) is left out rather than shown as an unrelated top-level
 * row. Nested subagents follow the same rule under their own parent. Top-level rows keep their order.
 */
export function boundedLineage<T>(items: readonly T[], read: LineageReader<T>, now = Date.now()): T[] {
  const cutoff = now - OPENCODE_SUBAGENT_WINDOW_MS;
  const listed: T[] = [];
  const byParent = new Map<string, T[]>();
  for (const item of items) {
    const parent = read.parent(item);
    if (!parent) {
      listed.push(item);
      continue;
    }
    if (!(read.updated(item) >= cutoff)) continue;
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(item);
    else byParent.set(parent, [item]);
  }
  // Breadth first from the top-level rows: each parent's subagents are visited once, so a malformed
  // cycle (OpenCode never writes one) lists nothing instead of looping.
  for (let index = 0; index < listed.length; index++) {
    const id = read.id(listed[index]!);
    const children = byParent.get(id);
    if (!children) continue;
    byParent.delete(id);
    children.sort((a, b) => read.updated(b) - read.updated(a));
    listed.push(...children.slice(0, OPENCODE_SUBAGENTS_PER_PARENT));
  }
  return listed;
}
