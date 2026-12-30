import rehypeKatex from 'rehype-katex';
export { default as remarkMath } from 'remark-math';

export const ready = new Promise<void>((resolve, reject) => {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = './katex.css';
  link.onerror = reject;
  link.onload = () => {
    const fonts = [...document.fonts].filter(face => face.family.startsWith('KaTeX_'));
    Promise.all(fonts.map(face => face.load())).then(() => resolve(), reject);
  };
  document.head.append(link);
});

const render = rehypeKatex({ trust: false, maxSize: 10, maxExpand: 300, strict: 'error' });
export type Root = Parameters<typeof render>[0];
type Child = Root['children'][number];

export function formulas(): typeof render {
  return (tree, file) => {
    function visit(children: Child[]) {
      for (const [i, node] of children.entries()) {
        if (node.type !== 'element') continue;
        const code = node.tagName === 'pre' ? node.children[0] : node;
        if (code?.type !== 'element' || code.tagName !== 'code' ||
          !Array.isArray(code.properties.className) || !code.properties.className.includes('language-math')) {
          visit(node.children);
          continue;
        }
        const source = String(file).slice(node.position?.start.offset, node.position?.end.offset);
        if (node === code && source.startsWith('$$')) code.properties.className = ['math-display'];
        const part: Root = { type: 'root', children: [node] };
        const before = file.messages.length;
        if (source.length <= 4096) render(part, file);
        const result = file.messages.length > before || source.length > 4096 ? { type: 'text' as const, value: source } : part.children[0]!;
        if (result.type === 'element') result.properties['data-md'] = node.properties['data-md'];
        children[i] = result;
      }
    }
    visit(tree.children);
  };
}
