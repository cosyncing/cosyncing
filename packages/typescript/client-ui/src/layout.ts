import { pageOf, sessionRef, type Bounds } from '@cosyncing/client-core';

export type Side = 'Files' | 'Changes' | 'Diagnostics' | 'Terminal' | 'Status';
export type FileTab = { path: string; artifact?: string; preview?: boolean };
export const fileId = (tab: FileTab) => tab.artifact ? '\0' + tab.artifact : tab.path;

export type Leaf = {
  fileTabs?: Record<string, FileTab[]>;
  lastSession?: string;
  id: string; tabs: string[]; active: string; titles?: Record<string, string>; side?: Side; width: number; height?: number; below?: boolean; file?: string;
};
// Keep the pane's stream and file selection while a page is in front.
export function sessionIn(pane: Leaf) {
  if (!pageOf(pane.active)) return pane.active;
  return pane.lastSession && pane.tabs.includes(pane.lastSession) && !pageOf(pane.lastSession) ? pane.lastSession : '';
}
// Earlier layouts and links from another window carry just the current path.
export function openFiles(pane: Leaf) {
  const tabs = pane.fileTabs?.[pane.active] ?? [];
  return pane.file && !pane.file.startsWith('\0') && !tabs.some(tab => fileId(tab) === pane.file)
    ? [...tabs, { path: pane.file }] : tabs;
}
export function showFile(pane: Leaf, tab: FileTab) {
  const tabs = openFiles(pane);
  const file = fileId(tab);
  const index = tabs.findIndex(item => fileId(item) === file);
  const next = [...tabs];
  if (index >= 0) {
    if (!tab.preview) next[index] = tab;
  } else {
    const replace = tab.preview ? tabs.findIndex(item => item.preview) : -1;
    if (replace >= 0) next[replace] = tab;
    else next.push(tab);
  }
  return { file, fileTabs: { ...pane.fileTabs, [pane.active]: next } };
}
export type Edge = 'left' | 'right' | 'top' | 'bottom';
export type Branch = { vertical: boolean; ratio: number; first: Tree; second: Tree };
export type Tree = Leaf | Branch;
type Frame = { name: string; sidebar: number; collapsed: boolean; bounds?: Bounds };
export type Layout = Frame & { tree: Tree; focus: string };
export type SavedLayout = Layout | (Frame & Omit<Leaf, 'id'>);

function blank(id: string): Leaf { return { id, tabs: [], active: '', width: 440 }; }
export function readLayout(saved?: SavedLayout, collapsed = false): Layout {
  if (!saved) return { name: '', sidebar: 258, collapsed, tree: blank('p0'), focus: 'p0' };
  let layout: Layout;
  if ('tree' in saved) layout = saved;
  else {
    const { name, sidebar, bounds, collapsed: hidden, ...pane } = saved;
    layout = { name, sidebar, bounds, collapsed: hidden, tree: { ...pane, id: 'p0' }, focus: 'p0' };
  }
  const unknown = leaves(layout.tree).flatMap(p => p.tabs.filter(key => !pageOf(key) && !sessionRef(key)));
  return unknown.length ? remove(layout, unknown) : layout;
}
export function leaves(tree: Tree): Leaf[] {
  return 'tabs' in tree ? [tree] : [...leaves(tree.first), ...leaves(tree.second)];
}
export function replace(tree: Tree, node: Tree, next: Tree): Tree {
  if (tree === node) return next;
  if ('tabs' in tree) return tree;
  return { ...tree, first: replace(tree.first, node, next), second: replace(tree.second, node, next) };
}
export function patch(layout: Layout, id: string, values: Partial<Leaf>) {
  const pane = leaves(layout.tree).find(p => p.id === id);
  return pane ? { ...layout, tree: replace(layout.tree, pane, { ...pane, ...values }) } : layout;
}
export function remove(layout: Layout, keys: string[], emptyPane?: string): Layout {
  function cut(node: Tree): Tree | undefined {
    if ('tabs' in node) {
      if (node.id === emptyPane) return;
      const tabs = node.tabs.filter(key => !keys.includes(key));
      if (tabs.length === node.tabs.length) return node;
      if (!tabs.length) return;
      const titles = { ...node.titles };
      const fileTabs = { ...node.fileTabs };
      for (const key of keys) { delete titles[key]; delete fileTabs[key]; }
      const session = sessionIn(node);
      const active = tabs.includes(node.active) ? node.active : tabs.includes(session) ? session : tabs.at(-1)!;
      const lastSession = pageOf(active) && tabs.includes(session) ? session : undefined;
      return { ...node, tabs, titles, fileTabs, active, lastSession, file: tabs.includes(session) ? node.file : undefined };
    }
    const first = cut(node.first), second = cut(node.second);
    if (!first || !second) return first ?? second;
    return { ...node, first, second };
  }
  const tree = cut(layout.tree) ?? blank('p0');
  const panes = leaves(tree);
  return { ...layout, tree, focus: panes.some(p => p.id === layout.focus) ? layout.focus : panes[0]!.id };
}

// Splitting a single tab leaves a place to choose its neighbour.
export function place(layout: Layout, pane: Leaf, key: string, title?: string, edge?: Edge, before?: string): Layout {
  const panes = leaves(layout.tree);
  const from = panes.find(p => p.tabs.includes(key));
  const splitEmpty = edge && from === pane && pane.tabs.length === 1;
  let dest = pane;
  if (edge) {
    const id = ['p0', 'p1', 'p2', 'p3'].find(id => !panes.some(p => p.id === id));
    if (!id) return layout;
    dest = blank(id);
    const start = edge === 'top' || edge === 'left';
    layout = { ...layout, tree: replace(layout.tree, pane, { ratio: .5, vertical: edge === 'top' || edge === 'bottom',
      first: start ? dest : pane, second: start ? pane : dest }) };
  }
  layout = { ...layout, focus: dest.id };
  if (!key || splitEmpty) return layout;
  if (from && from !== dest) layout = remove(layout, [key]);
  const tabs = [...dest.tabs];
  if (!tabs.includes(key) || before !== undefined && before !== key) {
    if (tabs.includes(key)) tabs.splice(tabs.indexOf(key), 1);
    const index = before ? tabs.indexOf(before) : -1;
    tabs.splice(index < 0 ? tabs.length : index, 0, key);
  }
  const label = title || from?.titles?.[key];
  const moving = from && from !== dest && from.fileTabs?.[key];
  const page = pageOf(key);
  const lastSession = page ? sessionIn(dest) || undefined : undefined;
  const file = page ? dest.file : from && sessionIn(from) === key ? from.file : undefined;
  return patch(layout, dest.id, { active: key, tabs, lastSession, file,
    ...(moving && { fileTabs: { ...dest.fileTabs, [key]: moving } }),
    ...(label && { titles: { ...dest.titles, [key]: label } }) });
}

const gap = 5;
function minimum(node: Tree, vertical: boolean): number {
  if ('tabs' in node) return vertical ? 240 : 360;
  const a = minimum(node.first, vertical), b = minimum(node.second, vertical);
  return node.vertical === vertical ? a + gap + b : Math.max(a, b);
}
export function splitReason(count: number, box: Bounds | undefined, edge: Edge) {
  if (count >= 4) return 'Four panes are already open';
  if (!box || box.width < (edge === 'left' || edge === 'right' ? 725 : 360) ||
      box.height < (edge === 'top' || edge === 'bottom' ? 485 : 240)) return 'Not enough room to split';
}
// Keep React keys at the same depth when a sibling splits or closes.
export function arrange(layout: Layout, width: number, height: number) {
  const boxes = new Map<string, Bounds>();
  const sashes: { node: Branch; box: Bounds; offset: number; length: number; min: number; max: number }[] = [];
  function divide(node: Tree, box: Bounds) {
    if ('tabs' in node) { boxes.set(node.id, box); return; }
    const { vertical, first, second } = node;
    const axis = vertical ? 'y' : 'x', size = vertical ? 'height' : 'width';
    const length = box[size] - gap;
    const min = minimum(first, vertical), max = length - minimum(second, vertical);
    const offset = Math.max(min, Math.min(max, Math.round(length * node.ratio)));
    divide(first, { ...box, [size]: offset });
    sashes.push({ node, box: { ...box, [axis]: box[axis] + offset, [size]: gap }, offset, length, min, max });
    divide(second, { ...box, [axis]: box[axis] + offset + gap, [size]: length - offset });
  }
  const full = { x: 0, y: 0, width, height };
  if (width < minimum(layout.tree, false) || height < minimum(layout.tree, true)) boxes.set(layout.focus, full);
  else divide(layout.tree, full);
  return { boxes, sashes };
}
