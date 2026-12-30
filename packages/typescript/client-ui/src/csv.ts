export type Grid = {
  widths: number[]; numeric: boolean[]; starts: Uint32Array; ends: Uint32Array;
};
export type Order = { rows: Uint32Array; tops: Float64Array };
export type Results = { query: string; matches: Uint32Array };

export function cell(text: string, grid: Grid, row: number, column: number) {
  const at = grid.starts[row]! + column;
  if (at >= grid.starts[row + 1]!) return '';
  let start = at ? grid.ends[at - 1]! + 1 : 0;
  if (!column && text[start - 1] === '\r' && text[start] === '\n') start++;
  const value = text.slice(start, grid.ends[at]);
  return unquote(value);
}

export function unquote(value: string) {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value;
}
