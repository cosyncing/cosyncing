import { SavedContent, catalogLimit, decodePart, livePosition, missingRecent, newId, transcriptWrite, validIndex,
  type ContentEdit, type ContentResult, type TranscriptIndex } from '@cosyncing/client-core';

let database: Promise<IDBDatabase> | undefined;
function get<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Only the same-origin profile survives reload. Each header and its pages
// change in one transaction, including when two tabs are open.
export async function content(id: string, edit: ContentEdit): Promise<ContentResult> {
  if (id !== location.origin) return {};
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cosyncing-workspace-readings', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('servers')) db.createObjectStore('servers');
      db.createObjectStore('headers');
      db.createObjectStore('parts');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('Local storage is unavailable.'));
  });
  const db = await database;
  const quota = typeof edit === 'object' && 'write' in edit ?
    await navigator.storage?.estimate?.().catch(() => undefined) : undefined;
  const tx = db.transaction(['servers', 'headers', 'parts'], 'readwrite');
  const store = tx.objectStore('servers');
  const headers = tx.objectStore('headers');
  const parts = tx.objectStore('parts');
  const complete = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(Error('Local storage is unavailable.'));
  });
  function remove(key: string) {
    parts.delete(IDBKeyRange.bound([key, -Infinity], [key, Infinity]));
    headers.delete(key);
    store.delete([id, key]);
  }
  async function apply(): Promise<ContentResult> {
    if (edit === 'clear') {
      headers.clear();
      parts.clear();
      store.clear();
      store.put({ cleared: Date.now() }, id);
      return { size: 0 };
    }
    if (typeof edit === 'object' && 'catalog' in edit)
      return { catalog: (await get(headers.getAll())).slice(edit.catalog, edit.catalog + catalogLimit) };
    if (typeof edit === 'object' && 'transcript' in edit) {
      const key = edit.transcript;
      if ('remove' in edit) { remove(key); return {}; }
      const index: TranscriptIndex | undefined = await get(headers.get(key));
      if (index && !validIndex(index, key)) { remove(key); return {}; }
      const empty = !index ? await get(store.get([id, key])) : undefined;
      if ('write' in edit) {
        if (edit.at <= ((await get(store.get(id)))?.cleared ?? 0)) return {};
        const next = transcriptWrite(index, edit, empty);
        if (!next) return {};
        if (edit.first && index?.staging) parts.delete(IDBKeyRange.bound([key, -Infinity], [key, index.start], false, true));
        if (edit.write === 'reset') remove(key);
        else if (edit.write !== 'before') parts.delete([key, livePosition]);
        if (edit.rows.length) parts.put(next.text, [key, next.start]);
        headers.put(next.index, key);
        const list: TranscriptIndex[] = await get(headers.getAll());
        let size = list.reduce((n, item) => n + item.bytes, 0);
        const limit = Math.min(128_000_000, (quota?.quota ?? 128_000_000) / 4,
          size + ((quota?.quota ?? Infinity) - (quota?.usage ?? 0)) / 2 - 4_000_000);
        let kept = true;
        for (const item of list.sort((a, b) => a.opened - b.opened)) {
          if (size <= limit) break;
          remove(item.key);
          if (item.key === key) kept = false;
          size -= item.bytes;
        }
        return kept ? { index: next.index } : {};
      }
      if (!index) {
        if (empty || edit.open === undefined) return { revision: empty };
        const revision = newId();
        store.put(revision, [id, key]);
        return { revision };
      }
      if (edit.open) {
        index.opened = Date.now();
        headers.put(index, key);
      }
      const position = edit.open ? index.stop - 1 : edit.readAt;
      const result: ContentResult = { index };
      try {
        if (position !== undefined && position >= index.start && position < index.stop) {
          const cursor = await get(parts.openCursor(IDBKeyRange.bound([key, index.start], [key, position]), 'prev'));
          result.part = decodePart((cursor!.key as [string, number])[1], cursor!.value, position);
        }
        if ((edit.open || edit.readAt === livePosition) && index.liveBytes)
          result.live = decodePart(livePosition, await get(parts.get([key, livePosition])), livePosition).rows;
      } catch { remove(key); return {}; }
      return result;
    }
    const { text, cleared = 0 } = await get(store.get(id)) ?? {};
    const copy = new SavedContent(text);
    if (edit === 'overview') return copy.read(edit);
    if (edit === 'size') {
      const list: TranscriptIndex[] = await get(headers.getAll());
      return { size: list.reduce((n, item) => n + item.bytes, copy.read(edit).size!) };
    }
    if (edit.at > cleared) {
      const previous = copy.read('overview').sessions;
      const next = copy.write(edit);
      if (next) {
        if (edit.value.sessions) for (const key of missingRecent(previous, edit.value.sessions)) remove(key);
        store.put({ text: next, cleared }, id);
      }
    }
    return {};
  }
  const [result] = await Promise.all([apply(), complete]);
  return result;
}
