import { SavedContent, type ContentEdit, type ContentResult } from '@cosyncing/client-core';

let database: Promise<IDBDatabase> | undefined;

// The origin is the browser's only profile that survives reload. Serialize
// read-modify-write across tabs in one IndexedDB transaction.
export async function content(id: string, edit: ContentEdit): Promise<ContentResult> {
  if (id !== location.origin) return {};
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cosyncing-workspace-readings', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('servers');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('Local storage is unavailable.'));
  });
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('servers', 'readwrite');
    const store = tx.objectStore('servers');
    const request = store.get(id);
    let result: ContentResult = {};
    request.onsuccess = () => {
      if (edit === 'clear') {
        store.put({ cleared: Date.now() }, id);
        result = { size: 0 };
        return;
      }
      const { text, cleared = 0 } = request.result ?? {};
      const copy = new SavedContent(text);
      if (typeof edit === 'string' || 'read' in edit) result = copy.read(edit);
      else if (edit.at > cleared) {
        const next = copy.write(edit);
        if (next) store.put({ text: next, cleared }, id);
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(Error('Local storage is unavailable.'));
  });
}
