// A title that does not fit moves to its end while the pointer rests on its
// row, waits there, and returns. The same timing as MarqueeText in Flutter.
const delay = 300, touchDelay = 200, back = 240;
// Pixels per second, slow enough to read along.
const speed = 60;
const hosts = '.session-line, .tab, .session-heading, .queue-row, .session-entry';
export const still = matchMedia('(prefers-reduced-motion: reduce)');
// A title that moves needs no tooltip. One that stands still does.
export const fullTitle = (text?: string) => still.matches ? text : undefined;

export function moveTitles() {
  let host: Element | null | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let title: HTMLElement | undefined, motion: Animation | undefined;
  function slide(to: number, options: KeyframeAnimationOptions) {
    const from = getComputedStyle(title!).textIndent;
    motion?.cancel();
    motion = title!.animate({ textIndent: [from, to + 'px'] }, { fill: 'forwards', ...options });
    return motion.finished;
  }
  function play() {
    const text = host?.querySelector<HTMLElement>('.truncate');
    const far = text ? text.scrollWidth - text.clientWidth : 0;
    if (!text || far < 1 || still.matches) return;
    title = text;
    text.dataset.moving = 'on';
    slide(-far, { duration: far / speed * 1000 }).then(() => { if (text === title) text.dataset.moving = 'end'; }, () => {});
  }
  function rest() {
    clearTimeout(timer);
    const text = title;
    if (!text) return;
    text.dataset.moving = 'on';
    const returning = slide(0, { duration: back, easing: 'ease-out' });
    const own = motion;
    title = motion = undefined;
    returning.catch(() => {}).finally(() => { own?.cancel(); delete text.dataset.moving; });
  }
  function over(event: PointerEvent) {
    const next = (event.target as Element).closest?.(hosts);
    if (next === host) return;
    rest();
    host = next;
    if (next) timer = setTimeout(play, event.pointerType === 'mouse' ? delay : touchDelay);
  }
  const leave = () => { rest(); host = undefined; };
  document.addEventListener('pointerover', over);
  document.documentElement.addEventListener('pointerleave', leave);
  return () => {
    leave();
    document.removeEventListener('pointerover', over);
    document.documentElement.removeEventListener('pointerleave', leave);
  };
}
