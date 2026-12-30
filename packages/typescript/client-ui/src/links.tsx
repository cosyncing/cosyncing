import { createContext, useContext, useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import type { Client, Ref } from '@cosyncing/broker-client';
import type { Row } from '@cosyncing/client-core';

// The same texts are files as in the Flutter app (transcript_file_resolution.dart).
export type FileReference = { path: string; line?: number };
export type FileMatch = { path: string; type?: string };
type Access = { client: Client; target: Ref; open(path: string, line?: number): void; find(file: FileReference, at: { x: number; y: number }): void };
export const Workspace = createContext<Access | undefined>(undefined);

const drive = /^[a-z]:[\\/]/i;
// A link or a selection may name any file. Other text has to look like a path.
export function fileReference(text: string, explicit = false): FileReference | undefined {
  let path = text.trim().replace(/^(["'`])(.+)\1$/, '$2');
  if (!path || path.length > 4096 || /[\x00-\x1f<>|?*]/.test(path)) return;
  if (path.startsWith('file:')) return linkedFile(path);
  const [, head, line] = /^(.+?)(?:#L(\d+)(?:C\d+)?|:(\d+)(?::\d+)?)$/.exec(path)?.filter(part => part !== undefined) ?? [];
  if (head) path = head;
  if (path.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(path) && !drive.test(path)) return;
  if (!explicit) {
    const name = path.split(/[\\/]/).at(-1)!;
    // Commands, slash commands and package names are not files.
    if (/\s/.test(path) || /^(?:\/[\w-]*|@[\w.-]+\/[\w-]+|-.*)$/.test(path)) return;
    if (!/[\\/]/.test(path) && !/^[\w@+-].+\.[a-z][\w-]{0,15}$/i.test(name)) return;
  }
  return { path, line: Number(line) || undefined };
}
// An address in Markdown is written as part of a URL.
export function linkedFile(href: string): FileReference | undefined {
  if (drive.test(href) || /^[^/:]+\.[a-z][\w-]*:\d+(?::\d+)?$/i.test(href)) return fileReference(href, true);
  const [, scheme, host, path, hash] = /^(?:([a-z][a-z\d+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:#(.*))?$/i.exec(href.trim()) ?? [];
  if (!path || scheme && scheme.toLowerCase() !== 'file' || host && host !== 'localhost') return;
  try {
    const line = /^L\d+(?:C\d+)?$/.test(hash ?? '') ? '#' + hash : '';
    return fileReference(decodeURIComponent(path).replace(/^\/(?=[a-z]:\/)/i, '') + line, true);
  } catch { return; }
}

// Exactly this path, then files the conversation named, then their folders,
// then the server's search.
export async function findFile(client: Client, target: Ref, { path }: FileReference, rows: Row[]) {
  const look = (path: string) => client.request('files', { ...target, path }).then(({ stat }) => stat, () => undefined);
  const exact = await look(path);
  if (exact) return { matches: [exact], more: false };
  const wanted = path.replaceAll('\\', '/').replace(/^\.\//, '');
  // Never take a path outside the project for a different file.
  if (/^(?:\/|~|[a-z]:)/i.test(wanted) || wanted.split('/').includes('..')) return { matches: [], more: false };
  const known = new Set<string>();
  for (const { message } of rows.toReversed()) {
    const m = message as { path?: unknown; fileChanges?: { path: string }[]; semantic?: { path?: unknown } };
    for (const path of [m.path, m.semantic?.path, ...(m.fileChanges ?? []).map(file => file.path)])
      if (typeof path === 'string' && path) known.add(path.replaceAll('\\', '/'));
  }
  const folders = new Set([...known].map(path => path.slice(0, path.lastIndexOf('/') + 1)));
  for (const paths of [[...known].filter(path => path === wanted || path.endsWith('/' + wanted)), [...folders].map(folder => folder + wanted)]) {
    const found = new Map<string, FileMatch>();
    for (const stat of await Promise.all(paths.slice(0, 24).map(look))) if (stat?.type === 'file') found.set(stat.path, stat);
    if (found.size) return { matches: [...found.values()], more: paths.length > 24 };
  }
  const { matches, truncated } = await client.request('findFiles', { ...target, query: wanted });
  return { matches, more: !!truncated };
}

// A server can keep its files closed. Ask once for each session, and only
// when a conversation names a file.
const answers = new WeakMap<Client, Map<string, Promise<boolean>>>();
function readable({ client, target }: Access) {
  const known = answers.get(client) ?? new Map<string, Promise<boolean>>();
  answers.set(client, known);
  const key = target.tool + '/' + target.id;
  const answer = known.get(key) ?? client.request('files', { ...target, path: '' }).then(() => true, () => { known.delete(key); return false; });
  known.set(key, answer);
  return answer;
}

const web = /^https?:\/\//i;
// Without the full stop or bracket that ends a sentence.
const address = /https?:\/\/[^\s<>"'`]*[^\s<>"'`.,:;!?)\]}，。；：、）」]/gi;
export function WebLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} title={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}
export function FileName({ file, label, children }: { file: FileReference; label?: boolean; children: ReactNode }) {
  const workspace = useContext(Workspace);
  const [open, allow] = useState<boolean>();
  useEffect(() => {
    if (!workspace) return;
    let current = true;
    void readable(workspace).then(value => { if (current) allow(value); });
    return () => { current = false; };
  }, [workspace]);
  // A label alone would hide which file it means.
  if (!workspace || !open) return <>{children}{label && open === false && <small className="link-target"> ({file.path})</small>}</>;
  const go = (e: MouseEvent | KeyboardEvent) => {
    const { left, bottom } = e.currentTarget.getBoundingClientRect();
    // Selecting a part of the name is not a click.
    if (e.type === 'click' && !getSelection()!.isCollapsed) return;
    e.preventDefault();
    workspace.find(file, { x: left, y: bottom + 4 });
  };
  return <a role="link" tabIndex={0} className="file-name" title={file.path + (file.line ? ':' + file.line : '')}
    onClick={go} onKeyDown={e => { if (e.key === 'Enter') go(e); }}>{children}</a>;
}
// Code marks around an address or a file name.
export function CodeName({ text }: { text: string }) {
  const code = <code>{text}</code>;
  if (/^https?:\/\/\S+$/i.test(text)) return <WebLink href={text}>{code}</WebLink>;
  const file = fileReference(text);
  return file ? <FileName file={file}>{code}</FileName> : code;
}
export function WithLinks({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { 0: url, index } of text.matchAll(address)) {
    parts.push(text.slice(last, index), <WebLink key={index} href={url}>{url}</WebLink>);
    last = index + url.length;
  }
  return <>{parts}{text.slice(last)}</>;
}

type Found = { range: Range; url?: string; file?: FileReference };
const edge = /[\s"'`<>|*?()[\]{},;=，。；：、（）「」]/;
// The address or path under the pointer, in any text of a conversation. One
// word can be drawn in several pieces, as in colored output.
function under(x: number, y: number): Found | undefined {
  const at = document.caretPositionFromPoint?.(x, y);
  const node = at?.offsetNode;
  if (!at || !(node instanceof Text)) return;
  const block = node.parentElement!.closest('pre,p,li,td,th,summary,small,h1,h2,h3,h4,h5,h6,.bubble') ?? node.parentElement!;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const nodes = [node];
  function join(from: string, next: () => Text | null, add: (piece: Text) => void) {
    walker.currentNode = node!;
    for (let piece: Text | null, text = from; !/\s/.test(text) && nodes.length < 60 && (piece = next()); text = piece.data) add(piece);
  }
  join(node.data.slice(0, at.offset), () => walker.previousNode() as Text | null, piece => nodes.unshift(piece));
  join(node.data.slice(at.offset), () => walker.nextNode() as Text | null, piece => nodes.push(piece));
  const starts: number[] = [];
  let text = '';
  for (const piece of nodes) { starts.push(text.length); text += piece.data; }
  const caret = starts[nodes.indexOf(node)]! + at.offset;
  function cut(start: number, end: number) {
    const range = document.createRange();
    const from = starts.findLastIndex(s => s <= start), to = starts.findLastIndex(s => s < end);
    range.setStart(nodes[from]!, start - starts[from]!);
    range.setEnd(nodes[to]!, end - starts[to]!);
    // The caret also lands on the nearest word when the pointer is beside it.
    return [...range.getClientRects()].some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) ? range : undefined;
  }
  let start = caret, end = caret;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  while (end < text.length && !/\s/.test(text[end]!)) end++;
  for (const { 0: url, index } of text.slice(start, end).matchAll(address)) {
    const at = start + index;
    const range = at <= caret && caret <= at + url.length ? cut(at, at + url.length) : undefined;
    if (range) return { range, url };
  }
  start = end = caret;
  while (start > 0 && !edge.test(text[start - 1]!)) start--;
  while (end < text.length && !edge.test(text[end]!)) end++;
  while (end > start && /[.:!]/.test(text[end - 1]!)) end--;
  // Search results continue with the line they found.
  const [, place] = /^((?:[a-z]:)?[^:]+:\d+(?::\d+)?):/i.exec(text.slice(start, end)) ?? [];
  if (place) end = start + place.length;
  const file = fileReference(text.slice(start, end));
  const range = file && cut(start, end);
  return range && { range, file };
}
function selected(x: number, y: number): Found | undefined {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (![...range.getClientRects()].some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return;
  const text = selection.toString().trim();
  if (web.test(text) && !/\s/.test(text)) return { range, url: text };
  const file = fileReference(text, true);
  return file && { range, file };
}

// Ctrl, or Cmd on a Mac, turns every address and path in the text into a link.
const mac = /^mac/i.test(navigator.platform);
export function useHeldLinks(root: { current: HTMLElement | null }, workspace: Access) {
  useEffect(() => {
    const el = root.current!;
    const marks = CSS.highlights;
    let found: Found | undefined, x = -1, y = -1, files = false, frame = 0, active = true;
    function mark(next?: Found) {
      found = next;
      if (next) marks?.set('held-link', new Highlight(next.range));
      else marks?.delete('held-link');
      el.classList.toggle('on-link', !!next);
    }
    function look(held: boolean, target: EventTarget | null) {
      cancelAnimationFrame(frame);
      if (!held || !(target instanceof Element) || !el.contains(target) || target.closest('a,button,input,textarea,select')) { if (found) mark(); return; }
      if (!files) void readable(workspace).then(value => { files = value; });
      frame = requestAnimationFrame(() => {
        if (!active) return;
        const next = selected(x, y) ?? under(x, y);
        mark(next && (next.url || files) ? next : undefined);
      });
    }
    const held = (e: { ctrlKey: boolean; metaKey: boolean }) => mac ? e.metaKey : e.ctrlKey;
    const move = (e: PointerEvent) => { x = e.clientX; y = e.clientY; if (held(e) || found) look(held(e), e.target); };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === (mac ? 'Meta' : 'Control') && !e.repeat) look(e.type === 'keydown', document.elementFromPoint(x, y));
    };
    const leave = () => mark();
    // The browser drops the selection on this press, so keep what it was.
    let pressed: Found | undefined;
    const down = (e: PointerEvent) => {
      pressed = undefined;
      if (e.button || !held(e) || (e.target as Element).closest('a,button,input,textarea,select')) return;
      pressed = selected(e.clientX, e.clientY) ?? under(e.clientX, e.clientY);
    };
    const click = (e: globalThis.MouseEvent) => {
      const link = pressed;
      pressed = undefined;
      if (!link || !held(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (link.url) window.open(link.url, '_blank', 'noopener,noreferrer');
      else void readable(workspace).then(value => { if (value) workspace.find(link.file!, { x: e.clientX, y: e.clientY }); });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('pointerdown', down);
    el.addEventListener('click', click, true);
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', key);
    window.addEventListener('blur', leave);
    return () => {
      active = false;
      mark();
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('click', click, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', key);
      window.removeEventListener('blur', leave);
    };
  }, [workspace]);
}
