import { app, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { join, parse } from 'node:path';
import { link, open, unlink, writeFile, mkdir } from 'node:fs/promises';
import type { DownloadHost } from '@cosyncing/broker-client';

function filename(path: string) {
  const name = (path.split(/[\\/]/).pop() || 'download')
    .replace(/[\x00-\x1f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '') || 'download';
  if (Buffer.byteLength(name) > 230 || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(name)) {
    throw Error('Choose a shorter, supported file name on the server.');
  }
  return parse(name);
}

// Keep paths in the main process. A renderer may reveal only a completed
// download from this profile. Never open a downloaded file automatically.
export function downloadsFor(): DownloadHost {
  const recent = new Map<string, string>();
  let active = 0;
  return {
    async write(path, chunks, signal) {
      if (active >= 3) throw Error('Three downloads are already running on this server.');
      const { name, ext } = filename(path);
      const folder = app.getPath('downloads');
      const saved = randomUUID();
      const partial = join(folder, '.cosyncing-' + saved + '.part');
      let created = false;
      active++;
      try {
        signal.throwIfAborted();
        await mkdir(folder, { recursive: true });
        const file = await open(partial, 'wx', 0o600);
        created = true;
        let size = 0;
        try {
          for await (const chunk of chunks) {
            signal.throwIfAborted();
            await file.writeFile(chunk);
            size += chunk.length;
          }
          await file.sync();
        } finally { await file.close(); }
        if (process.platform === 'win32') {
          await writeFile(partial + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
        }
        // Publish the completed file without replacing an existing download.
        for (let n = 0; n < 1000; n++) {
          signal.throwIfAborted();
          const target = join(folder, name + (n ? ' (' + n + ')' : '') + ext);
          try { await link(partial, target); }
          catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; throw e; }
          recent.set(saved, target);
          if (recent.size > 200) recent.delete(recent.keys().next().value!);
          return { size, saved };
        }
        throw Error();
      } catch {
        throw Error('Cannot save to Downloads. Check free space and folder permissions.');
      } finally {
        if (created) await unlink(partial).catch(() => {});
        active--;
      }
    },
    reveal(ticket) {
      const file = recent.get(ticket);
      if (!file) throw Error('This download is no longer available.');
      shell.showItemInFolder(file);
    },
  };
}
