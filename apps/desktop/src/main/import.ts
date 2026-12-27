import { app, dialog, type BrowserWindow } from 'electron';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Appearance } from '@cosyncing/client-core';

// Open a closed snapshot only. SQLite can create sidecars even for read-only
// connections. Keep all of them away from the original profile.
export async function reviewAppearance(window: BrowserWindow): Promise<Partial<Appearance> | undefined> {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    properties: ['openFile'], filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db'] }],
  });
  const source = filePaths[0];
  if (canceled || !source) return;
  try {
    const file = await stat(source);
    if (!file.isFile() || file.size > 64 * 1024 * 1024) throw Error();
    for (const suffix of ['-wal', '-journal']) {
      const sidecar = await stat(source + suffix).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (sidecar && sidecar.size) throw Error();
    }
    const { DatabaseSync } = await import('node:sqlite');
    const folder = await mkdtemp(join(app.getPath('temp'), 'cosyncing-import-'));
    try {
      const snapshot = join(folder, 'settings.sqlite');
      await copyFile(source, snapshot);
      const db = new DatabaseSync(snapshot, { readOnly: true, allowExtension: false, defensive: true });
      try {
        db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='app_setting_rows' AND type='table' AND rootpage>0").get()) throw Error();
        const rows = db.prepare("SELECT key, value FROM app_setting_rows WHERE key IN " +
          "('ui_theme_mode','ui_locale','ui_text_scale','ui_density') AND length(value)<=32 LIMIT 4").all();
        const preferences: Partial<Appearance> = {};
        const sizes = new Map([['system', 15], ['small', 13], ['standard', 15], ['large', 17], ['extraLarge', 20]]);
        for (const { key, value } of rows) {
          if (typeof value !== 'string') continue;
          if (key === 'ui_theme_mode' && ['dark', 'light', 'system'].includes(value)) preferences.theme = value;
          if (key === 'ui_locale' && ['', 'en', 'zh', 'ja', 'ko', 'es'].includes(value)) preferences.language = value;
          if (key === 'ui_text_scale' && sizes.has(value)) preferences.scale = sizes.get(value);
          if (key === 'ui_density' && ['comfortable', 'compact', 'spacious'].includes(value)) preferences.compact = value === 'compact';
        }
        if (!Object.keys(preferences).length) throw Error();
        return preferences;
      } finally { db.close(); }
    } finally { await rm(folder, { recursive: true, force: true }); }
  } catch { throw Error('Close Flutter and select a standalone settings database up to 64 MiB.'); }
}
