import type { ClipboardEvent } from 'react';

const sources = new WeakMap<Element, string>();
export function markdownSource(text: string) {
  return (element: Element | null) => { if (element) sources.set(element, text); };
}

// A command or a cut label loses its marks only when copied by itself.
type Run = { words: string; alone: string; joined: string; whole: boolean; starts: boolean };
const run = (words: string, whole = true, starts = whole): Run => ({ words, alone: words, joined: words, whole, starts });
type Piece = { alone: string; joined: string; owner?: Element; start?: number; end?: number; indent?: number; line?: boolean };

function offsets(element: HTMLElement, source: string) {
  const [start = NaN, end = NaN] = (element.dataset.md ?? '').split(':').map(Number);
  if (!(start >= 0 && start < end && end <= source.length)) throw Error('Missing Markdown position');
  return { start, end };
}

function selected(range: Range, node: Text) {
  if (!range.intersectsNode(node)) return run('', false);
  const from = node === range.startContainer ? range.startOffset : 0;
  const to = node === range.endContainer ? range.endOffset : node.length;
  return run(node.data.slice(from, to), !from && to === node.length, !from);
}

function combine(parts: Run[]) {
  const picked = parts.filter(p => p.words);
  const joined = picked.map(p => p.joined).join('');
  return {
    words: picked.map(p => p.words).join(''), joined, alone: picked.length === 1 ? picked[0]!.alone : joined,
    whole: parts.every(p => p.whole), starts: !!parts[0]?.starts && picked[0] === parts[0],
  };
}

function inline(node: Node, range: Range, source: string): Run {
  if (node instanceof Text) return selected(range, node);
  if (!(node instanceof HTMLElement) || node.matches('input,button,.heading-link,.link-target,[hidden],[aria-hidden=true]')) return run('');
  if (!range.intersectsNode(node)) return run('', false);
  if (node.matches('.katex,.katex-display')) {
    const { start, end } = offsets(node, source);
    return run(source.slice(start, end));
  }
  const part = combine(Array.from(node.childNodes, child => inline(child, range, source)));
  const { words, whole } = part;
  if (!words) return part;
  if (node.dataset.link !== undefined) {
    const { start, end } = offsets(node, source);
    const written = source.slice(start, end);
    const href = node.dataset.link;
    const target = /[\s()<>]/.test(href) ? '<' + href.replace(/[<>]/g, '\\$&') + '>' : href;
    const reference = written.startsWith('[') && !written.includes('](');
    part.joined = whole && !reference ? written : '[' + part.joined + '](' + target + ')';
    part.alone = whole ? part.joined : words;
  } else if (node.tagName === 'CODE' && node.parentElement?.tagName !== 'PRE') {
    let longest = 0;
    for (const match of words.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
    const ticks = '`'.repeat(longest + 1);
    const pad = /^`|`$/.test(words) ? ' ' : '';
    part.joined = ticks + pad + words + pad + ticks;
    part.alone = words;
  } else {
    const mark = node.tagName === 'STRONG' ? '**' : node.tagName === 'EM' ? '*' : node.tagName === 'DEL' ? '~~' : '';
    if (mark && part.joined.trim()) {
      part.joined = part.joined.replace(/\S(?:[\s\S]*\S)?/, mark + '$&' + mark);
      if (whole) part.alone = part.joined;
    }
  }
  return part;
}

function tableRows(table: HTMLTableElement, range: Range, source: string) {
  const rows = Array.from(table.rows, row => Array.from(row.cells, cell => inline(cell, range, source)));
  const cells = rows.flat();
  const part = combine(cells);
  const line = (values: string[]) => '| ' + values.join(' | ') + ' |';
  const lines: string[] = [];
  for (const [i, row] of rows.entries()) {
    if (!row.some(cell => cell.words)) continue;
    lines.push(line(row.map(cell => cell.joined.replace(/(?<!\\)\|/g, '\\|'))));
    if (!i && rows.slice(1).some(row => row.some(cell => cell.words))) {
      lines.push(line(Array.from(table.rows[0]!.cells, cell => {
        const align = cell.style.textAlign;
        return align === 'left' ? ':--' : align === 'right' ? '--:' : align === 'center' ? ':-:' : '---';
      })));
    }
  }
  part.joined = lines.join('\n');
  if (cells.filter(cell => cell.words).length > 1) part.alone = part.joined;
  return part;
}

const quote = /^(?:[ \t]*>[ \t]?)+/;
const marker = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;

// Marks can separate the drawn characters. Entities and whitespace can change
// spelling in the parser, so only check characters we can compare directly.
function matches(written: string, words: string) {
  if (written.includes(words) || /&#?\w+;/.test(written)) return true;
  let at = 0;
  for (const c of words) {
    if (/\s/.test(c)) continue;
    at = written.indexOf(c, at);
    if (at < 0) return false;
    at += c.length;
  }
  return true;
}

function block(element: HTMLElement, owner: Element, range: Range, source: string, pieces: Piece[]) {
  let { start, end } = offsets(element, source);
  const startOfLine = source.lastIndexOf('\n', start - 1) + 1;
  const prefix = source.slice(startOfLine, start);
  if (prefix.match(marker)?.[0] === prefix) start = startOfLine;
  // Tight lists put the item's own text directly before its nested blocks.
  const nested = element.tagName === 'LI' && element.querySelector<HTMLElement>(':scope > :is(ul,ol,p,blockquote,pre,table,.doc-code,.doc-table)');
  let part: Run;
  if (nested) {
    const children: Run[] = [];
    for (const child of element.childNodes) {
      if (child === nested) break;
      if (child.textContent !== '\n') children.push(inline(child, range, source));
    }
    part = combine(children);
    const next = nested.dataset.md ? nested : nested.querySelector<HTMLElement>('[data-md]');
    if (next) end = source.slice(0, offsets(next, source).start).trimEnd().length;
  } else if (element instanceof HTMLTableElement) part = tableRows(element, range, source);
  else part = inline(element, range, source);

  if (part.words) {
    const written = source.slice(start, end);
    const marks = written.match(marker)![0];
    const indent = element.closest('li li') ? marks.match(/^[ \t]*/)![0].length : 0;
    let { joined, alone } = part;
    if (!matches(written, part.words)) {
      alone = joined = part.words;
    } else if (element.tagName === 'PRE') {
      // remark appends a newline to the rendered code.
      const code = element.textContent.replace(/\n$/, '');
      alone = part.words.replace(/\n$/, '');
      const opening = written.trimStart().split(/\r?\n/, 1)[0]!;
      const fence = opening.match(/^`{3,}|^~{3,}/)?.[0];
      joined = alone === code ? written : (fence ? opening : '```') + '\n' + alone + '\n' + (fence ?? '```');
    } else if (part.whole) {
      joined = written;
      const first = element.firstElementChild;
      if (first?.matches('code,a,[data-link]') && first.textContent === part.words) alone = part.alone;
      else alone = written.slice(marks.length);
      if (/^H[1-6]$/.test(element.tagName)) alone = alone.replace(/(?:[ \t]+#+[ \t]*|\r?\n[=-]+)$/, '');
    } else if (quote.test(marks)) {
      const prefix = marks.match(quote)![0];
      joined = (part.starts ? marks : prefix) + joined.replaceAll('\n', '\n' + prefix);
    } else if (part.starts) joined = marks + joined;
    if (element.tagName !== 'PRE' && quote.test(marks) && part.words.includes('\n')) alone = joined;
    pieces.push({ owner, start, end, alone, joined, indent });
  }
  if (nested) for (let child: Element | null = nested; child; child = child.nextElementSibling) {
    visit(child, range, pieces, owner);
  }
}

function visit(node: Node, range: Range, pieces: Piece[], owner?: Element) {
  if (!range.intersectsNode(node)) return;
  if (node instanceof Text) {
    const text = selected(range, node).words;
    if (text && (!owner || text.trim())) pieces.push(run(text));
    return;
  }
  if (!(node instanceof HTMLElement) || node.matches('[hidden],[aria-hidden=true],.row-actions,.doc-code button')) return;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden' || style.userSelect === 'none' || style.opacity === '0') return;
  if (sources.has(node)) owner = node;
  if (owner && node.dataset.md) {
    block(node, owner, range, sources.get(owner)!, pieces);
    return;
  }
  const from = pieces.length;
  for (const child of node.childNodes) {
    if (node instanceof HTMLDetailsElement && !node.open && child !== node.querySelector('summary')) continue;
    visit(child, range, pieces, owner);
  }
  if (pieces.length === from || node.matches('.transcript,.paper') || sources.has(node)) return;
  const children = pieces.slice(from);
  if (children.some(p => p.owner)) return;
  const text = children.map((p, i) => {
    const before = !i ? '' : node.tagName === 'TR' ? '\t' : p.line || children[i - 1]!.line ? '\n' : '';
    return before + p.joined;
  }).join('');
  pieces.splice(from, children.length, { alone: text, joined: text, line: !style.display.startsWith('inline') });
}

function join(pieces: Piece[]) {
  if (pieces.length === 1) return pieces[0]!.alone;
  const messages: string[] = [];
  for (let i = 0; i < pieces.length;) {
    const first = pieces[i++]!;
    const { owner, indent } = first;
    let text = first.joined;
    if (owner) {
      const source = sources.get(owner)!;
      while (pieces[i]?.owner === owner) {
        const previous = pieces[i - 1]!, next = pieces[i++]!;
        text += source.slice(previous.end, next.start) + next.joined;
      }
      if (indent) text = text.replace(new RegExp('^[ \\t]{1,' + indent + '}', 'gm'), '');
    }
    messages.push(text);
  }
  return messages.join('\n\n');
}

export function selectionText(root: HTMLElement, markdown = true) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return;
  if (!markdown) return selection.toString();
  try {
    const pieces: Piece[] = [];
    visit(root, range, pieces);
    const text = join(pieces);
    if (pieces.length === 1 && !pieces[0]!.owner) {
      const drawn = selection.toString();
      if (drawn.replace(/\s/g, '') === text.replace(/\s/g, '')) return drawn || text;
    }
    return text || selection.toString();
  } catch {
    return selection.toString();
  }
}

export function copyMarkdown(event: ClipboardEvent<HTMLElement>) {
  const text = selectionText(event.currentTarget);
  if (!text) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}
