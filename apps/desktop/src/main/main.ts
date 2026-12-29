import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, session, screen, shell, Tray, type IpcMainInvokeEvent, type Rectangle } from 'electron';
import { mkdir, mkdtemp, readFile, rename, writeFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { connect, originOf, type Client, type Profile, type Ref, type Stream, type Attach,
  type Operation, type Arguments, type Outgoing } from '@cosyncing/broker-client';
import { sessionKey, type Account, type Alert } from '@cosyncing/client-core';
import { redeem } from './pairing';
import { downloadsFor } from './downloads';
import { Routes, type Access } from './routes';
import { recheckStreams } from './stream-health';
import { reviewAppearance } from './import';
import { dictate, speechAvailable, stopCapture } from './speech';
import type { RouteEdit } from '@cosyncing/client-core';

const home = join(app.getPath('appData'), 'cosyncing-desktop-preview');
app.setPath('userData', home);
const resources = join(app.getAppPath(), 'dist');
const index = join(resources, 'index.html');
const trusted = pathToFileURL(index).href;
const records = join(home, 'servers.json');
type Saved = Account & { sealed?: string; peer?: boolean };
const saved = new Map<string, Saved>();
const clients = new Map<string, Client>();
const routing = new Map<string, Routes>();
function accountClient(access: Access, id: string) {
  const identity = id.replace(/^temporary-/, '');
  routing.set(id, new Routes(access, identity));
  return connect(access, identity, downloadsFor(), () => {
    const account = routing.get(id);
    if (!account) throw Error('Profile closed.');
    return account.current();
  });
}
const windows = new Set<BrowserWindow>();
const streams = new Map<number, { key: string; id: string; target: string; socket: Stream }>();
const waits = new Map<number, { key: string; cancel(): void }>();
const detached = new Map<string, BrowserWindow>();
const alerts = new Map<string, Notification>();
const positions = new Map<string, Rectangle>();
const boundsFile = join(home, 'positions.json');
let positionWrite = Promise.resolve();
function recordPosition(key: string, rect: Rectangle) {
  positions.delete(key);
  positions.set(key, rect);
  if (positions.size > 50) positions.delete(positions.keys().next().value!);
  positionWrite = positionWrite.then(async () => {
    await writeFile(boundsFile + '.new', JSON.stringify([...positions]), { mode: 0o600 });
    await rename(boundsFile + '.new', boundsFile);
  }).catch(() => { console.warn('Could not save window positions.'); });
}
function fit(bounds?: Rectangle) {
  const { workArea: area } = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
  const width = Math.min(Math.max(480, bounds?.width ?? 1320), area.width);
  const height = Math.min(Math.max(420, bounds?.height ?? 880), area.height);
  const x = Math.min(area.x + area.width - width, Math.max(area.x, bounds?.x ?? area.x + (area.width - width) / 2));
  const y = Math.min(area.y + area.height - height, Math.max(area.y, bounds?.y ?? area.y + (area.height - height) / 2));
  return { width, height, x: Math.round(x), y: Math.round(y) };
}

function disconnect(windowId: number) {
  stopCapture(windowId);
  const entry = streams.get(windowId);
  streams.delete(windowId);
  entry?.socket.close();
}
function verify(event: IpcMainInvokeEvent) {
  const { sender, senderFrame } = event;
  if (!senderFrame || senderFrame !== sender.mainFrame ||
      senderFrame.url.split('#')[0] !== trusted ||
      ![...windows].some(w => w.webContents === sender)) throw Error('Untrusted document.');
  return sender.id;
}
function client(id: string) {
  const found = clients.get(id);
  if (!found) throw Error('Reconnect to this server.');
  return found;
}
// Whether there is a credential store at all. Only Linux may have none. This
// must not open the store: macOS would ask for Keychain access at first launch.
const hasVault = () => process.platform !== 'linux' ||
  !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());
async function vaultAvailable() {
  return hasVault() && await safeStorage.isAsyncEncryptionAvailable();
}
ipcMain.handle('can-remember', event => { verify(event); return hasVault(); });
let writing = Promise.resolve();
function persist() {
  writing = writing.catch(() => {}).then(async () => {
    await writeFile(records + '.new', JSON.stringify([...saved.values()]), { mode: 0o600 });
    await rename(records + '.new', records);
  });
  return writing;
}
async function restore() {
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    for (const [key, rect] of JSON.parse(await readFile(boundsFile, 'utf8'))) {
      if (typeof key === 'string' && rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)) {
        positions.set(key, rect);
      }
    }
  } catch { /* Missing or unreadable positions use the primary monitor. */ }
  const data = await readFile(records, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  for (const record of JSON.parse(data) as Saved[]) {
    saved.set(record.id, record);
    try {
      if (record.sealed && !await vaultAvailable()) continue;
      const credentials = record.sealed ?
        JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(record.sealed, 'base64'))).result) as Access :
        { origin: record.origin };
      if (credentials.origin !== record.origin) continue;
      clients.set(record.id, accountClient(credentials, record.id));
    } catch { /* Leave inaccessible credentials locked until the user signs in again. */ }
  }
}
// Closing the window can leave the app in the notification area or the Dock,
// so an agent that needs an answer can still say so. Linux desktops do not
// reliably show a tray icon, and a window nobody can bring back is worse.
const canStay = process.platform === 'win32' || process.platform === 'darwin';
const optionsFile = join(home, 'desktop.json');
let staying = canStay;
let quitting = false;
let tray: Tray | undefined;
declare const WORKSPACE_TRAY: Record<string, [open: string, quit: string]>;
app.on('before-quit', () => { quitting = true; });
function reveal() {
  const window = [...windows][0];
  if (!window) return void createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
function showTray() {
  if (process.platform !== 'win32' || !staying) { tray?.destroy(); tray = undefined; return; }
  if (tray) return;
  const [open, quit] = WORKSPACE_TRAY[app.getLocale().split('-')[0]!] ?? WORKSPACE_TRAY.en!;
  tray = new Tray(nativeImage.createFromPath(join(resources, 'tray.ico')));
  tray.setToolTip('cosyncing');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: open, click: reveal }, { type: 'separator' },
    { label: quit, click: () => app.quit() }]));
  tray.on('click', reveal);
}
ipcMain.handle('keep-running', async (event, value?: boolean) => {
  verify(event);
  if (typeof value === 'boolean' && canStay) {
    await writeFile(optionsFile, JSON.stringify({ staying: value }), { mode: 0o600 });
    staying = value;
    showTray();
  }
  return staying;
});
const temporary = new Map<string, Account>();
ipcMain.handle('import-appearance', event => {
  verify(event);
  return reviewAppearance(BrowserWindow.fromWebContents(event.sender)!);
});
ipcMain.handle('speech-available', (event, language: string) => {
  verify(event);
  return speechAvailable(language);
});
ipcMain.handle('dictate', (event, key: string, language: string) => {
  verify(event);
  return dictate(BrowserWindow.fromWebContents(event.sender)!, key, language);
});
ipcMain.handle('stop-dictation', (event, key: string) => stopCapture(verify(event), key));
ipcMain.handle('profiles', event => {
  verify(event);
  return [...saved.values(), ...temporary.values()].map(({ origin, id }) => ({ origin, id }));
});
ipcMain.handle('network-change', event => {
  verify(event);
  recheckStreams();
});
ipcMain.handle('add', async (event, profile: Profile, remember: boolean, renew?: string) => {
  verify(event);
  const origin = originOf(profile.origin);
  // Signing in again replaces the credential and keeps everything filed
  // under the account. It must still be the same server.
  const known = renew === undefined ? undefined : saved.get(renew) ?? temporary.get(renew);
  if (renew !== undefined && known?.origin !== origin) throw Error('Profile changed.');
  if (remember && (profile.token || profile.offer) && !await vaultAvailable()) {
    throw Error('Unlock OS credential storage or uncheck Remember.');
  }
  const access = profile.offer ? await redeem(origin, profile.offer) :
    { origin, peer: profile.peer === true, token: profile.token };
  const identity = known?.id.replace(/^temporary-/, '') ?? randomUUID();
  const id = known?.id ?? (remember ? identity : 'temporary-' + identity);
  await connect(access, identity).request('roster', false);
  if (known) {
    for (const [windowId, stream] of streams) if (stream.id === id) disconnect(windowId);
    routing.get(id)?.destroy();
  }
  if (remember && !id.startsWith('temporary-')) {
    const previous = saved.get(id);
    const sealed = access.token ? (await safeStorage.encryptStringAsync(JSON.stringify(access))).toString('base64') : undefined;
    saved.set(id, { id, origin, sealed });
    try { await persist(); } catch (error) { if (previous) saved.set(id, previous); else saved.delete(id); throw error; }
  } else if (!saved.has(id)) temporary.set(id, { id, origin });
  clients.set(id, accountClient(access, id));
  return { id, origin };
});
ipcMain.handle('routes', async (event, id: string, edit: RouteEdit) => {
  verify(event);
  const current = routing.get(id);
  if (!current) throw Error('Reconnect to this server.');
  return current.edit(edit, async (access, next) => {
    const previous = saved.get(id);
    if (previous) {
      if (!await vaultAvailable()) throw Error('Unlock OS credential storage.');
      const sealed = (await safeStorage.encryptStringAsync(JSON.stringify(access))).toString('base64');
      if (saved.get(id) !== previous) throw Error('Profile changed.');
      const record = { ...previous, sealed };
      saved.set(id, record);
      try { await persist(); }
      catch (error) { if (saved.get(id) === record) saved.set(id, previous); throw error; }
    }
    if (routing.get(id) !== current) throw Error('Profile changed.');
    routing.set(id, next);
  });
});
ipcMain.handle('forget', async (event, id: string) => {
  verify(event);
  for (const [key, alert] of alerts) if (key.startsWith(id + ':')) { alert.close(); alerts.delete(key); }
  for (const [windowId, stream] of streams) if (stream.id === id) disconnect(windowId);
  clients.delete(id);
  routing.get(id)?.destroy();
  routing.delete(id);
  temporary.delete(id);
  saved.delete(id);
  await persist();
  for (const window of windows) window.webContents.reload();
});
ipcMain.handle('request', (event, id: string, op: Operation, input: Arguments<Operation>) => {
  verify(event);
  return client(id).request(op, input);
});
ipcMain.handle('roster-wait', async (event, id: string, key: string, after: number) => {
  const win = verify(event);
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window?.isVisible() || window.isMinimized()) throw Error('Window hidden.');
  waits.get(win)?.cancel();
  const wait = client(id).waitForDeltas(after);
  waits.set(win, { key, cancel: wait.cancel });
  try { return await wait.result; }
  finally { if (waits.get(win)?.cancel === wait.cancel) waits.delete(win); }
});
ipcMain.handle('roster-cancel', (event, key: string) => {
  const wait = waits.get(verify(event));
  if (wait?.key === key) wait.cancel();
});
ipcMain.handle('attach', (event, id: string, key: string, ref: Ref, options: Attach) => {
  const win = verify(event);
  if (!/^[a-f0-9-]{36}$/.test(key)) throw Error('Invalid attachment.');
  const target = JSON.stringify([id, sessionKey(ref)]);
  disconnect(win);
  if ([...streams.values()].some(s => s.target === target)) {
    event.sender.send('frame-' + key, { kind: 'disconnected', occupied: true,
      reason: 'This session is open in another window. Close it there before reconnecting.' });
    return;
  }
  const socket = client(id).attach(ref, options, frame => {
    if (streams.get(win)?.key === key && !event.sender.isDestroyed()) event.sender.send('frame-' + key, frame);
  });
  streams.set(win, { id, key, socket, target });
});
ipcMain.handle('send', (event, key: string, message: Outgoing) => {
  const stream = streams.get(verify(event));
  if (!stream || stream.key !== key) throw Error('Stale session.');
  stream.socket.send(message);
});
ipcMain.handle('close', (event, key: string) => {
  const id = verify(event);
  if (streams.get(id)?.key === key) disconnect(id);
});

ipcMain.handle('notify', (event, input: Alert, ticket: string) => {
  verify(event);
  if (!Notification.isSupported() || !clients.has(input.id) || !/^[a-f0-9-]{36}$/.test(ticket) ||
      typeof input.tag !== 'string' || typeof input.title !== 'string' || typeof input.body !== 'string') return 'failed';
  const window = BrowserWindow.fromWebContents(event.sender)!;
  const key = input.id + ':' + input.tag.slice(0, 512);
  alerts.get(key)?.close();
  const alert = new Notification({ title: input.title.slice(0, 100), body: input.body.slice(0, 200), silent: input.silent === true });
  const done = (clicked: boolean) => {
    if (alerts.get(key) === alert) alerts.delete(key);
    if (window.isDestroyed()) return;
    if (clicked) { window.show(); window.focus(); }
    window.webContents.send('notification-' + ticket, clicked);
  };
  alerts.set(key, alert);
  alert.once('click', () => done(true));
  alert.once('close', () => done(false));
  const outcome = new Promise<'shown' | 'failed'>(settle => {
    alert.once('show', () => settle('shown'));
    alert.once('failed', () => settle('failed'));
    setTimeout(() => settle('failed'), 5000).unref();
  });
  alert.once('failed', () => done(false));
  if (alerts.size > 20) {
    const first = alerts.keys().next().value!;
    alerts.get(first)?.close(); alerts.delete(first);
  }
  alert.show();
  return outcome;
});
ipcMain.handle('open-html', async (event, text: string) => {
  verify(event);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 8 * 1024 * 1024) throw Error('Preview is too large.');
  const window = BrowserWindow.fromWebContents(event.sender)!;
  const result = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Open in browser'],
    defaultId: 0, cancelId: 0, message: 'Open this document in your default browser?',
    detail: 'A temporary local copy will be removed after five minutes. Only open documents you trust.' });
  if (result.response !== 1) return;
  const folder = await mkdtemp(join(app.getPath('temp'), 'cosyncing-preview-'));
  const file = join(folder, 'preview.html');
  const discard = async () => {
    await unlink(file).catch(() => {});
    await rmdir(folder).catch(() => {});
  };
  try {
    const body = text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const page = `<!doctype html><meta charset="utf-8"><title>Document preview</title>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; frame-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
      <iframe title="Document" sandbox="allow-scripts" referrerpolicy="no-referrer"
       style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${body}"></iframe>`;
    await writeFile(file, page, { mode: 0o600, flag: 'wx' });
    await shell.openExternal(pathToFileURL(file).href);
    const cleanup = () => { void discard(); };
    app.once('before-quit', cleanup);
    setTimeout(() => { app.off('before-quit', cleanup); cleanup(); }, 300000).unref();
  } catch {
    await discard();
    throw Error('Unable to open the preview.');
  }
});
ipcMain.handle('placement', (event, rect?: Rectangle) => {
  verify(event);
  const window = BrowserWindow.fromWebContents(event.sender)!;
  if (rect && [rect.x, rect.y, rect.width, rect.height].every(v => Number.isSafeInteger(v) && Math.abs(v) <= 100000)) {
    if (window.isMaximized()) window.unmaximize();
    window.setBounds(fit(rect));
  }
  return window.getNormalBounds();
});
function createWindow(hash = '') {
  const placement = hash ? 'secondary' : 'primary';
  const window = new BrowserWindow({
    title: 'cosyncing', ...fit(positions.get(placement)),
    minWidth: 480, minHeight: 420, backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#fcfcfc', autoHideMenuBar: true,
    webPreferences: { preload: join(resources, 'preload.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false },
  });
  windows.add(window);
  const id = window.webContents.id;
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && url.length <= 2048) {
      const link = new URL(url);
      if (!link.username && !link.password) {
        void dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Open in browser'],
          defaultId: 0, cancelId: 0, message: 'Open ' + link.host + ' in your browser?', detail: link.href })
          .then(result => result.response === 1 ? shell.openExternal(link.href) : undefined)
          .catch(() => {});
      }
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('context-menu', (_event, context) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (context.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' });
    if (context.isEditable || context.selectionText) items.push({ role: 'copy' });
    if (context.isEditable) items.push({ role: 'paste' }, { role: 'selectAll' });
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-navigation', (_event, _url, same, main) => {
    if (main && !same) { disconnect(id); waits.get(id)?.cancel(); }
  });
  const cancelWait = () => waits.get(id)?.cancel();
  window.on('hide', cancelWait);
  window.on('minimize', cancelWait);
  window.webContents.on('render-process-gone', () => { disconnect(id); cancelWait(); });
  window.on('blur', () => stopCapture(id));
  window.on('moved', () => recordPosition(placement, window.getNormalBounds()));
  window.on('resized', () => recordPosition(placement, window.getNormalBounds()));
  window.on('close', event => {
    recordPosition(placement, window.getNormalBounds());
    if (!staying || quitting || windows.size > 1) return;
    event.preventDefault();
    // macOS leaves an empty space behind when a full-screen window hides.
    if (!window.isFullScreen()) return window.hide();
    window.once('leave-full-screen', () => window.hide());
    window.setFullScreen(false);
  });
  window.on('closed', () => { disconnect(id); cancelWait(); windows.delete(window); });
  void window.loadFile(index, { hash }).catch(() => { console.error('Could not load packaged workspace.'); window.close(); });
  return window;
}
ipcMain.handle('detach', (event, id: string, ref: Ref) => {
  const source = verify(event);
  const target = JSON.stringify([id, sessionKey(ref)]);
  if (streams.get(source)?.target !== target) throw Error('Open the session before detaching.');
  const existing = detached.get(target);
  if (existing) { existing.focus(); return; }
  const window = createWindow(encodeURIComponent(target));
  disconnect(source);
  detached.set(target, window);
  window.once('closed', () => detached.delete(target));
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (windows.size) reveal();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(async () => {
    // Let the workspace handle tab close, refresh and text size.
    const menu: Electron.MenuItemConstructorOptions[] = [
      { role: 'editMenu' },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'togglefullscreen' },
        { label: 'Close window', accelerator: 'CmdOrCtrl+Shift+W', click: (_item, win) => win?.close() }] },
    ];
    if (process.platform === 'darwin') menu.unshift({ role: 'appMenu' });
    Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
    powerMonitor.on('resume', recheckStreams);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, answer) => answer({ cancel: true }));
    await restore();
    if (canStay) {
      try { staying = JSON.parse(await readFile(optionsFile, 'utf8')).staying !== false; }
      catch { /* Not chosen yet. */ }
      showTray();
    }
    screen.on('display-removed', () => {
      for (const window of windows) if (!window.isMaximized()) window.setBounds(fit(window.getNormalBounds()));
    });
    createWindow();
    app.on('activate', reveal);
  }).catch(() => { console.error('Could not open the desktop profile.'); app.quit(); });
}
