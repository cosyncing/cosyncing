import { use } from 'react';
import gfm from 'remark-gfm';

let formulas: Promise<typeof import('./math') | null> | undefined;

export function useMarkdown(text: string, plain = false) {
  let math = false;
  // Leave code alone. Escape unmatched dollars so prices cannot pair with a later formula.
  const children = text.includes('$') ? text.replace(/(`+)[\s\S]*?\1|\\\$|\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\\$|[^$\n`])+?(?<!\s)\$(?!\d)|\$/g, token => {
    if (token === '$') return '\\$';
    if (token.startsWith('$')) math = true;
    return token;
  }) : text;
  if (math && !plain) {
    // Wait for the fonts as well, so a formula has its final height at once.
    formulas ??= import('./math').then(async module => { await module.ready; return module; }).catch(() => null);
    const module = use(formulas);
    if (module) return { children, remarkPlugins: [gfm, module.remarkMath], rehypePlugins: [module.formulas] };
  }
  return { children: text, remarkPlugins: [gfm] };
}
