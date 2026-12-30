// A tab is as wide as its title. When they do not all fit, the longest give
// way first, and those that still do not fit are left out whole.
const most = 240, floor = 124, gap = 2;
// The logo, the close button and the space around them.
const frame = 63;
let pen: CanvasRenderingContext2D | null | undefined;

export function fitTabs(titles: string[], font: string, room: number, offset: number) {
  pen ??= document.createElement('canvas').getContext('2d');
  if (pen) pen.font = font;
  const widths = titles.map(title => Math.min(most, Math.ceil(pen?.measureText(title).width ?? most) + frame) + gap);
  const least = widths.map(width => Math.min(width, floor + gap));
  // The first tab to show when `last` is the last one that fits.
  function back(last: number) {
    let left = room - (least[last] ?? 0);
    while (last > 0 && least[last - 1]! <= left) left -= least[--last]!;
    return last;
  }
  const end = room ? back(titles.length - 1) : 0;
  const first = Math.min(end, offset);
  let stop = first;
  for (let left = room; stop < titles.length && (!room || stop === first || least[stop]! <= left); stop++) left -= least[stop]!;
  const shown = widths.slice(first, stop);
  let left = room || Infinity, cap = most + gap;
  for (const [i, width] of [...shown].sort((a, b) => a - b).entries()) {
    const share = Math.floor(left / (shown.length - i));
    if (width > share) { cap = share; break; }
    left -= width;
  }
  // A tab that fits takes the size of its title from the browser, which a
  // measurement can miss by a pixel.
  return { widths: shown.map(width => width > cap ? cap - gap : undefined), back, end, first, stop };
}
