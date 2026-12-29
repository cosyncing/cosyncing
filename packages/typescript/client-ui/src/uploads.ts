import type { Client, Ref } from '@cosyncing/broker-client';
import { PROMPT_ATTACHMENT_LIMITS } from '@cosyncing/protocol';

export type PendingFile = { file: File; uploadId?: string; stagedRef?: string };
const memory = new Map<string, PendingFile[]>();
export function filesPending(key: string) { return memory.has(key); }
let database: Promise<IDBDatabase> | undefined;
function store() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cosyncing-workspace-attachments', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('Local attachment storage is unavailable.'));
  });
  return database;
}
export async function restoreFiles(key: string): Promise<PendingFile[]> {
  const cached = memory.get(key);
  if (cached) return cached;
  if (key.startsWith('memory-')) return [];
  const db = await store();
  return new Promise((resolve, reject) => {
    const req = db.transaction('files').objectStore('files').get(key);
    req.onsuccess = () => resolve(memory.get(key) ?? req.result ?? []);
    req.onerror = () => reject(Error('Could not restore the attachments.'));
  });
}
export async function retainFiles(key: string, value: PendingFile[]) {
  memory.set(key, value);
  if (key.startsWith('memory-')) return;
  const db = await store();
  if (memory.get(key) !== value) return;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const files = tx.objectStore('files');
    if (value.length) files.put(value, key);
    else files.delete(key);
    tx.oncomplete = () => { if (memory.get(key) === value) memory.delete(key); resolve(); };
    tx.onabort = () => reject(Error('These attachments are available only in this window. Check free space.'));
  });
}
export async function forgetFiles(account: string) {
  const prefix = account + ':draft:';
  for (const key of memory.keys()) if (key.startsWith(prefix)) memory.delete(key);
  if (account.startsWith('memory-')) return;
  const db = await store();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(Error('Could not clear local attachments.'));
  });
}
export function attachFiles(files: PendingFile[], selection: FileList | null) {
  const next = [...files, ...Array.from(selection ?? []).map(file => ({ file }))];
  const size = next.reduce((n, item) => n + item.file.size, 0);
  if (next.length > PROMPT_ATTACHMENT_LIMITS.maxFiles || size > PROMPT_ATTACHMENT_LIMITS.maxPromptBytes) {
    throw Error('Use up to eight files and 64 MiB total.');
  }
  return next;
}
export async function stageFiles(key: string, client: Client, ref: Ref, files: PendingFile[],
    signal: AbortSignal, progress: (value: string) => void) {
  const staged = [];
  for (const item of files) {
    signal.throwIfAborted();
    const { file } = item;
    const meta = { name: file.name, size: file.size, mimeType: file.type || 'application/octet-stream' };
    progress('Uploading ' + file.name);
    let offset = 0;
    if (item.uploadId) {
      try {
        const status = await client.request('uploadStatus', { ...ref, uploadId: item.uploadId });
        offset = status.offset;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('(404)')) throw error;
        item.uploadId = undefined;
        item.stagedRef = undefined;
      }
    }
    if (!item.uploadId) {
      item.uploadId = (await client.request('upload', { ...ref, ...meta })).uploadId;
      await retainFiles(key, files);
    }
    const target = { ...ref, uploadId: item.uploadId };
    while (offset < file.size) {
      signal.throwIfAborted();
      const chunk = new Uint8Array(await file.slice(offset, offset + 512 * 1024).arrayBuffer());
      const reply = await client.request('chunk', { ...target, offset, chunk });
      if (reply.offset !== offset + chunk.byteLength) throw Error('Upload position changed. Retry to resume.');
      offset = reply.offset;
      progress(file.name + ' · ' + Math.round(100 * offset / file.size) + '%');
    }
    signal.throwIfAborted();
    if (!item.stagedRef) {
      item.stagedRef = (await client.request('complete', target)).stagedRef;
      await retainFiles(key, files);
    }
    staged.push({ ...meta, stagedRef: item.stagedRef });
  }
  signal.throwIfAborted();
  return staged;
}

// Files can be the entire draft. Upload handles belong to the old credential.
export async function moveDraftFiles(from: string, to: string) {
  const db = await store();
  const prefix = from + ':draft:';
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const files = tx.objectStore('files');
    const rows = files.openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    rows.onsuccess = () => {
      const row = rows.result;
      if (!row) return;
      const key = to + String(row.key).slice(from.length);
      const existing = files.get(key);
      existing.onsuccess = () => {
        const incoming = (row.value as PendingFile[]).map(({ file }) => ({ file }));
        files.put([...(existing.result ?? []), ...incoming], key);
        row.delete();
        row.continue();
      };
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(Error('Could not restore the attachments.'));
  });
}
