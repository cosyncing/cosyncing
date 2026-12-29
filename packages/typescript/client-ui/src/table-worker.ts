import type { Sort } from './file-data';
import { cell, unquote, type Grid, type Order } from './csv';

function delimiter(text: string, tab: boolean) {
  const choices = tab ? ['\t', ',', ';', '|'] : [',', ';', '\t', '|'];
  const counts = [0, 0, 0, 0];
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '\r' || c === '\n') break;
    const i = choices.indexOf(c);
    if (i >= 0) counts[i]!++;
  }
  return choices[counts.indexOf(Math.max(...counts))]!;
}

// Only use short, unambiguous decimal values as sort keys.
function number(value: string, separator: string) {
  if (value.length > 17 || !/^[+-]?(?:0|[1-9]\d*)(?:[.,]\d+)?$/.test(value) ||
    value.replace(/\D/g, '').length > 15 || separator === ',' && value.includes(',')) return;
  return Number(value.replace(',', '.'));
}

let source: string;
let grid: Grid;
const heights: number[] = [];
let rows: Uint32Array;
let separator: string;
function parse(text: string, tab: boolean): Grid {
  separator = delimiter(text, tab);
  const starts: number[] = [], ends: number[] = [], widths: number[] = [], numeric: boolean[] = [];
  let column = 0, start = 0, lines = 1, max = 1, quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === '"' && (quoted || i === start)) {
      if (quoted && text[i + 1] === '"') i++;
      else quoted = !quoted;
      continue;
    }
    const newline = c === '\n' || c === '\r';
    if (quoted && c !== undefined) {
      if (newline && !(c === '\r' && text[i + 1] === '\n')) lines++;
      continue;
    }
    if (c !== separator && !newline && c !== undefined) continue;
    if (!column) starts.push(ends.length);
    ends.push(i);
    const value = unquote(text.slice(start, i));
    widths[column] = Math.max(widths[column] ?? 96, Math.min(460, value.length * 8 + 40));
    if (heights.length && value) numeric[column] = numeric[column] !== false && number(value, separator) !== undefined;
    max = Math.max(max, lines);
    lines = 1;
    if (c === '\r' && text[i + 1] === '\n') i++;
    start = i + 1;
    if (c === separator) { column++; continue; }
    heights.push(32 + (max - 1) * 20);
    if (start >= text.length) break;
    column = 0;
    max = 1;
  }
  starts.push(ends.length);
  return { widths, numeric, starts: Uint32Array.from(starts), ends: Uint32Array.from(ends) };
}

function order(sort?: Sort): Order {
  rows = Uint32Array.from({ length: heights.length - 1 }, (_, i) => i + 1);
  if (sort) {
    const { column, descending } = sort;
    const keys = heights.map((_, row) => cell(source, grid, row, column));
    const numbers = keys.map(value => number(value, separator));
    const collator = new Intl.Collator();
    rows.sort((a, b) => {
      const x = numbers[a], y = numbers[b];
      const result = x !== undefined && y !== undefined ? x - y : x !== undefined ? -1 : y !== undefined ? 1 :
        collator.compare(keys[a]!, keys[b]!);
      return descending ? -result : result;
    });
  }
  const tops = new Float64Array(rows.length + 1);
  rows.forEach((row, i) => { tops[i + 1] = tops[i]! + heights[row]!; });
  return { rows, tops };
}

onmessage = ({ data: request }) => {
  if (request.text !== undefined) {
    source = request.text;
    grid = parse(source, request.tab);
    postMessage(grid);
  }
  if ('sort' in request) postMessage(order(request.sort));
  if (request.query !== undefined) {
    const query: string = request.query;
    const needle = query.toLowerCase(), matches: number[] = [];
    if (needle) rows.forEach((row, i) => {
      const n = grid.starts[row + 1]! - grid.starts[row]!;
      for (let col = 0; col < n; col++) {
        if (cell(source, grid, row, col).toLowerCase().includes(needle)) matches.push(i, col);
      }
    });
    postMessage({ query, matches: Uint32Array.from(matches) });
  }
};
