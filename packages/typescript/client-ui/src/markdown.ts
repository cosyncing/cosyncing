import { use } from 'react';
import gfm from 'remark-gfm';
import type { Root } from './math';

let formulas: Promise<typeof import('./math') | null> | undefined;

// Offsets from remark include the backslashes inserted before prices.
function positions(escapes: number[] = []) {
  function original(offset: number) {
    let low = 0, high = escapes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (escapes[mid]! < offset) low = mid + 1;
      else high = mid;
    }
    return offset - low;
  }
  return () => (tree: Root) => {
    function visit(children: Root['children']) {
      for (const node of children) {
        if (node.type !== 'element') continue;
        const { tagName, position, properties } = node;
        if (position && /^(p|h[1-6]|li|pre|table|a|code)$/.test(tagName)) {
          properties['data-md'] = original(position.start.offset!) + ':' + original(position.end.offset!);
        }
        visit(node.children);
      }
    }
    visit(tree.children);
  };
}

type Mark = { type: string; value?: string; children?: Mark[]; position?: { start: { offset?: number }; end: { offset?: number } } };
// What a person types is not always meant as Markdown. Tags keep their lines,
// and the asterisks of src/*.ts stay asterisks.
function asTyped() {
  return (tree: Mark, file: { toString(): string }) => {
    const source = file.toString();
    function visit(parent: Mark) {
      if (!parent.children) return;
      const flow = /^(?:root|blockquote|listItem)$/.test(parent.type);
      parent.children = parent.children.flatMap(node => {
        visit(node);
        const { start, end } = node.position ?? {};
        if (node.type === 'html' && flow) return { type: 'paragraph', children: [{ ...node, type: 'text' }], position: node.position };
        if (/^(?:emphasis|strong)$/.test(node.type) && start?.offset && /[\w/\\]/.test(source[start.offset - 1]!) && source[start.offset] === '*') {
          const mark = { type: 'text', value: node.type === 'strong' ? '**' : '*' };
          return [{ ...mark, position: { start, end: start } }, ...node.children!, { ...mark, position: { start: end!, end: end! } }];
        }
        return node;
      });
    }
    visit(tree);
  };
}

export function useMarkdown(text: string, plain = false, typed = false) {
  const base = typed ? [gfm, asTyped] : [gfm];
  let math = false;
  const escapes: number[] = [];
  // Leave code alone. Escape unmatched dollars so prices cannot pair with a later formula.
  const children = text.includes('$') ? text.replace(/(`+)[\s\S]*?\1|\\\$|\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\\$|[^$\n`])+?(?<!\s)\$(?!\d)|\$/g, (token, _, offset) => {
    if (token === '$') {
      escapes.push(offset + escapes.length);
      return '\\$';
    }
    if (token.startsWith('$')) math = true;
    return token;
  }) : text;
  if (math && !plain) {
    // Wait for the fonts as well, so a formula has its final height at once.
    formulas ??= import('./math').then(async module => { await module.ready; return module; }).catch(() => null);
    const module = use(formulas);
    if (module) return { children, remarkPlugins: [...base, module.remarkMath], rehypePlugins: [positions(escapes), module.formulas] };
  }
  return { children: text, remarkPlugins: base, rehypePlugins: [positions()] };
}
