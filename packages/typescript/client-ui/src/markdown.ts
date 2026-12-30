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

export function useMarkdown(text: string, plain = false) {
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
    if (module) return { children, remarkPlugins: [gfm, module.remarkMath], rehypePlugins: [positions(escapes), module.formulas] };
  }
  return { children: text, remarkPlugins: [gfm], rehypePlugins: [positions()] };
}
