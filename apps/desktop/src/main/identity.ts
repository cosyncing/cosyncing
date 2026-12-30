import { app, shell } from 'electron';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { output } from './system';

app.setName('cosyncing');
// Chromium asks a second password service first and waits half a minute where
// that one does not answer. The desktop's own password store is enough.
if (process.platform === 'linux') app.commandLine.appendSwitch('disable-features', 'DbusSecretPortal');
const folder = join(app.getPath('appData'), 'cosyncing-desktop');
const trial = folder + '-preview';
// Copies from before the first release kept their profile under another name. While
// one is open its folder cannot move: use it as it is, which brings that window up.
function profile() {
  if (!existsSync(folder) && existsSync(trial)) {
    try { renameSync(trial, folder); } catch { return trial; }
  }
  return folder;
}
export const home = profile();
app.setPath('userData', home);

const id = 'com.cosyncing.client.desktop';
if (process.platform === 'win32') app.setAppUserModelId(id);

// Windows shows no notification for an app it has no name for. The Start menu
// entry gets the same id, so a pinned button and the open window are one.
export async function introduce(icon: string) {
  if (process.platform !== 'win32') return;
  const key = 'HKCU\\Software\\Classes\\AppUserModelId\\' + id;
  const reg = join(process.env.SystemRoot!, 'System32/reg.exe');
  await output(reg, ['add', key, '/v', 'DisplayName', '/d', 'cosyncing', '/f']);
  await output(reg, ['add', key, '/v', 'IconUri', '/d', icon, '/f']);
  const entry = join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/cosyncing.lnk');
  if (!existsSync(entry)) return;
  const link = shell.readShortcutLink(entry);
  if (link.appUserModelId !== id && link.target.toLowerCase() === process.execPath.toLowerCase()) {
    shell.writeShortcutLink(entry, 'update', { ...link, appUserModelId: id });
  }
}
