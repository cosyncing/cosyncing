import { readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contentLimit, missingRecent, SavedContent, type ContentEdit, type ContentResult } from '@cosyncing/client-core';
import { Transcripts } from './transcripts';

const transcripts = new Map<string, Transcripts>();
const copies = new Map<string, SavedContent>();
const cleared = new Map<string, number>();
let writing = Promise.resolve();

// Separate from profile edits, which can wait on a network connection.
export function content(home: string, id: string, edit: ContentEdit, allowed: () => boolean): Promise<ContentResult> {
  const result = writing.then(async () => {
    if (!/^[a-f0-9-]{36}$/.test(id) || !allowed()) return {};
    const path = join(home, 'readings-' + id + '.json');
    const directory = join(home, 'readings-' + id);
    if (edit === 'clear') {
      cleared.set(id, Date.now());
      copies.delete(id);
      transcripts.delete(id);
      await rm(directory, { recursive: true, force: true });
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
    if (edit === 'overview') return copy.read(edit);
    let files = transcripts.get(id);
    if (!files) transcripts.set(id, files = new Transcripts(directory));
    if (edit === 'size') return { size: files.size + ((await stat(path).catch(() => undefined))?.size ?? 0) };
    if ('catalog' in edit) return files.catalog(edit.catalog);
    if ('transcript' in edit) {
      if ('write' in edit && edit.at <= (cleared.get(id) ?? 0)) return {};
      const result = files.edit(edit);
      if ('write' in edit) {
        files.trim(copy.read('size').size!);
        if (!files.has(edit.transcript)) return {};
      }
      return result;
    }
    if (edit.at <= (cleared.get(id) ?? 0) || edit.at > Date.now()) return {};
    const previous = copy.read('overview').sessions;
    const text = copy.write(edit);
    if (text && edit.value.sessions) for (const key of missingRecent(previous, edit.value.sessions)) files.remove(key);
    if (text) {
      try {
        await unlink(path + '.new').catch(e => { if (e.code !== 'ENOENT') throw e; });
        await writeFile(path + '.new', text, { mode: 0o600, flag: 'wx' });
        await rename(path + '.new', path);
        files.trim(copy.read('size').size!);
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
