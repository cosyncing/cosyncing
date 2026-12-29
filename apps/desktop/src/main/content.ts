import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contentLimit, SavedContent, type ContentEdit, type ContentResult } from '@cosyncing/client-core';

const copies = new Map<string, SavedContent>();
const cleared = new Map<string, number>();
let writing = Promise.resolve();

// Separate from profile edits, which can wait on a network connection.
export function content(home: string, id: string, edit: ContentEdit, allowed: () => boolean): Promise<ContentResult> {
  const result = writing.then(async () => {
    if (!/^[a-f0-9-]{36}$/.test(id) || !allowed()) return {};
    const path = join(home, 'readings-' + id + '.json');
    if (edit === 'clear') {
      cleared.set(id, Date.now());
      copies.delete(id);
      for (const file of [path, path + '.new']) await unlink(file).catch(e => {
        if (e.code !== 'ENOENT') throw Error('Could not clear saved content.');
      });
      return { size: 0 };
    }
    let copy = copies.get(id);
    if (!copy) {
      const info = await stat(path).catch(() => undefined);
      copy = new SavedContent(info && info.size <= contentLimit ? await readFile(path, 'utf8').catch(() => undefined) : undefined);
      copies.set(id, copy);
    }
    if (typeof edit === 'string' || 'read' in edit) return copy.read(edit);
    if (edit.at <= (cleared.get(id) ?? 0) || edit.at > Date.now()) return {};
    const text = copy.write(edit);
    if (text) {
      try {
        await unlink(path + '.new').catch(e => { if (e.code !== 'ENOENT') throw e; });
        await writeFile(path + '.new', text, { mode: 0o600, flag: 'wx' });
        await rename(path + '.new', path);
      } catch {
        copies.delete(id);
        throw Error('Could not save content.');
      }
    }
    return {};
  });
  writing = result.then(() => {}, () => {});
  return result;
}
