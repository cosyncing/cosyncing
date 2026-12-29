import { expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { pdf } from './media-fixtures.ts';

export function writeReaderFiles(directory: string) {
  writeFileSync(join(directory, 'prices.csv'), 'code,price,note\r\n007,12,"Blue, linen"\r\n003,2,"Two\nlines"\r\n');
  writeFileSync(join(directory, 'catalog.json'), '{"products":[{"id":12345678901234567890}]}');
  writeFileSync(join(directory, 'document.pdf'), pdf());
}

export async function readFiles(page: Page) {
  const open = (name: string) => page.getByRole('treeitem', { name }).click();
  const reader = page.locator('.reader');
  await open('prices.csv');
  await reader.getByRole('cell', { name: 'Blue, linen' }).waitFor();
  await reader.getByRole('button', { name: 'price', exact: true }).click();
  const first = reader.getByRole('row').nth(1);
  await first.getByRole('cell', { name: '003' }).waitFor();
  expect(await first.getByRole('rowheader').innerText()).toBe('2');
  expect(await first.getByRole('cell').last().innerText()).toBe('Two\nlines');

  await open('catalog.json');
  await reader.getByRole('button', { name: 'Expand all' }).click();
  await reader.getByText('12345678901234567890', { exact: true }).waitFor();

  await open('document.pdf');
  await reader.getByText('Preview PDF page one').waitFor();
  await reader.getByTitle('Find in file').click();
  await reader.getByRole('textbox', { name: 'Find in file' }).fill('page two');
  await reader.getByRole('status').filter({ hasText: '1/1' }).waitFor();
  await reader.getByText('Preview PDF page two').waitFor();
}
