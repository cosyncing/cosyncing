import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { catalogLimit, decodePart, livePosition, transcriptLimit, transcriptWrite, validIndex,
  type TranscriptEdit, type TranscriptIndex, type TranscriptResult } from '@cosyncing/client-core';

type File = { path: string; size: number; opened: number };

// A session key can contain a whole file path. Windows and SQLite allow 260
// characters for the complete name of a file, so the name is a short digest.
const nameOf = (key: string) => createHash('sha256').update(key).digest('hex');

// One rollback journal per session. Only the small header and the new page
// participate in an append, even when a transcript is hundreds of MB.
export class Transcripts {
  private files = new Map<string, File>();
  size = 0;
  constructor(readonly directory: string) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.sqlite$/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const { size, mtimeMs } = lstatSync(path);
      this.files.set(entry.name.slice(0, -7), { path, size, opened: Math.round(mtimeMs) });
      this.size += size;
    }
  }
  remove(key: string) { this.drop(nameOf(key)); }
  private drop(name: string) {
    const file = this.files.get(name);
    if (!file) return;
    for (const path of [file.path, file.path + '-journal']) {
      try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    this.size -= file.size;
    this.files.delete(name);
  }
  catalog(offset: number) {
    const catalog: TranscriptIndex[] = [];
    for (const [name, file] of [...this.files].slice(offset, offset + catalogLimit)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(file.path);
        const index = JSON.parse(String(db.prepare('SELECT data FROM header').get()!.data)) as TranscriptIndex;
        if (nameOf(index.key) !== name || !validIndex(index, index.key)) throw Error();
        catalog.push({ ...index, opened: file.opened });
      } catch {
        db?.close();
        this.drop(name);
      } finally { if (db?.isOpen) db.close(); }
    }
    return { catalog };
  }
  edit(edit: TranscriptEdit): TranscriptResult {
    const key = edit.transcript;
    if (typeof key !== 'string' || !key.startsWith('[') || key.length > 1024) return {};
    const name = nameOf(key);
    if ('remove' in edit) { this.drop(name); return {}; }
    let file = this.files.get(name);
    const fresh = !file;
    if (!file) {
      if (!('write' in edit) || edit.write !== 'reset' || edit.revision) return {};
      const path = join(this.directory, name + '.sqlite');
      closeSync(openSync(path, 'wx', 0o600));
      file = { path, size: 0, opened: 0 };
      this.files.set(name, file);
    }
    let db: DatabaseSync | undefined;
    const result: TranscriptResult = {};
    let writing = false;
    try {
      db = new DatabaseSync(file.path);
      if (fresh) db.exec('PRAGMA auto_vacuum=FULL; CREATE TABLE header(data TEXT); CREATE TABLE parts(pos INTEGER PRIMARY KEY, data TEXT)');
      const header = db.prepare('SELECT data FROM header').get();
      const index: TranscriptIndex | undefined = header && JSON.parse(String(header.data));
      if (!fresh && (!index || !validIndex(index, key))) throw Error();
      if (index) index.opened = file.opened;
      if ('write' in edit) {
        const next = transcriptWrite(index, edit);
        if (!next) {
          if (fresh) throw Error();
          return {};
        }
        writing = true;
        db.exec('BEGIN');
        if (edit.first && index?.staging) db.prepare('DELETE FROM parts WHERE pos<?').run(index.start);
        if (edit.write === 'reset') db.exec('DELETE FROM parts');
        else if (edit.write !== 'before') db.prepare('DELETE FROM parts WHERE pos=?').run(livePosition);
        if (edit.rows.length) db.prepare('INSERT INTO parts VALUES (?,?)').run(next.start, next.text);
        db.exec('DELETE FROM header');
        db.prepare('INSERT INTO header VALUES (?)').run(JSON.stringify(next.index));
        db.exec('COMMIT');
        result.index = next.index;
      } else if (index) {
        result.index = index;
        if (edit.open) index.opened = Date.now();
        const read = (pos: number) => {
          const row = db!.prepare('SELECT pos,data FROM parts WHERE pos<=? ORDER BY pos DESC LIMIT 1').get(pos)!;
          return decodePart(Number(row.pos), String(row.data), pos);
        };
        const position = edit.open ? index.stop - 1 : edit.readAt;
        if (position !== undefined && position >= index.start && position < index.stop) result.part = read(position);
        if ((edit.open || edit.readAt === livePosition) && index.liveBytes) result.live = read(livePosition).rows;
      }
    } catch {
      db?.close();
      if (!writing || fresh) this.drop(name);
      return {};
    } finally { if (db?.isOpen) db.close(); }
    file.opened = result.index?.opened ?? 0;
    if ('write' in edit || edit.open) {
      // Background writes must not make an unopened session look recently read.
      const opened = new Date(file.opened);
      utimesSync(file.path, opened, opened);
    }
    const size = lstatSync(file.path).size;
    this.size += size - file.size;
    file.size = size;
    return result;
  }
  trim(overview: number) {
    if (this.size + overview <= transcriptLimit) return;
    for (const [name] of [...this.files].sort(([, a], [, b]) => a.opened - b.opened)) {
      this.drop(name);
      if (this.size + overview <= transcriptLimit) break;
    }
  }
  has(key: string) { return this.files.has(nameOf(key)); }
}
