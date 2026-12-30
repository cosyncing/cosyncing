import { useLayoutEffect, type RefObject } from 'react';

// Menus of thick glass. The middle blurs what is behind, and the edge bends it.
// Only Chromium can bend a backdrop. Elsewhere a menu is frosted.
const bends = /Chrome\//.test(navigator.userAgent);
// As in the styles of a menu.
const radius = 18, bezel = 17, strength = 56;
const lenses = new Map<string, SVGFilterElement>();
let store: SVGSVGElement | undefined;

// Red and green say how far each point moves, sideways and down.
function map(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext('2d')!, image = pen.createImageData(width, height);
  const cx = width / 2, cy = height / 2;
  for (let y = 0, at = 0; y < height; y++) for (let x = 0; x < width; x++, at += 4) {
    const dx = x + .5 - cx, dy = y + .5 - cy;
    const right = Math.abs(dx) - (cx - radius), below = Math.abs(dy) - (cy - radius);
    const outX = Math.max(right, 0), outY = Math.max(below, 0), out = Math.hypot(outX, outY);
    const depth = out + Math.min(Math.max(right, below), 0) - radius;
    const push = Math.min(1, Math.max(0, 1 + depth / bezel)) ** 3 * 127;
    image.data[at] = 128 - Math.sign(dx) * push * (out ? outX / out : Number(right > below));
    image.data[at + 1] = 128 - Math.sign(dy) * push * (out ? outY / out : Number(right <= below));
    image.data[at + 2] = 128;
    image.data[at + 3] = 255;
  }
  pen.putImageData(image, 0, 0);
  return canvas.toDataURL();
}
const svg = <K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>, ...children: SVGElement[]) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  node.append(...children);
  return node;
};
function lens(width: number, height: number) {
  const id = 'lens-' + width + '-' + height;
  const known = lenses.get(id);
  if (known) lenses.delete(id);
  const box = { x: 0, y: 0, width, height };
  const filter = known ?? svg('filter', { id, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB', ...box },
    svg('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: 5, result: 'soft' }),
    svg('feImage', { href: map(width, height), result: 'map', preserveAspectRatio: 'none', ...box }),
    svg('feDisplacementMap', { in: 'soft', in2: 'map', scale: strength, xChannelSelector: 'R', yChannelSelector: 'G' }));
  lenses.set(id, filter);
  if (!store) document.body.append(store = svg('svg', { 'aria-hidden': 'true', style: 'position:fixed;top:0;width:0;height:0' }));
  if (!known) store.append(filter);
  // Menus have few sizes. The last ones are kept.
  for (const [old, node] of lenses) if (lenses.size > 12) { node.remove(); lenses.delete(old); }
  return 'url(#' + id + ')';
}
function fit(el: HTMLElement, width: number, height: number) {
  if (bends && width && height && document.documentElement.dataset.glass === 'liquid') el.style.setProperty('--lens', lens(Math.round(width), Math.round(height)));
}
export function useLens(ref: RefObject<HTMLElement | null>, open: unknown = true) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !open) return;
    const size = new ResizeObserver(() => fit(el, el.offsetWidth, el.offsetHeight));
    size.observe(el);
    return () => size.disconnect();
  }, [open]);
}
// The list of a drop-down is drawn by the browser. It moves the focus to a
// choice when it opens, and then the list has its size.
export function fitLists() {
  function opened(event: FocusEvent) {
    const list = event.target instanceof HTMLOptionElement && event.target.closest('select');
    if (!list) return;
    const { width, height } = getComputedStyle(list, '::picker(select)');
    fit(list, parseFloat(width) || 0, parseFloat(height) || 0);
  }
  document.addEventListener('focusin', opened);
  return () => document.removeEventListener('focusin', opened);
}
