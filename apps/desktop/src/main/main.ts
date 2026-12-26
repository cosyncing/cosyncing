import { app, BrowserWindow, ipcMain, safeStorage, session, screen, type IpcMainInvokeEvent } from 'electron';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { connect, originOf, type Client, type Profile, type Ref, type Stream, type Attach,
  type Operation, type Arguments, type Outgoing } from '@cosyncing/broker-client';
import { sessionKey, type Account } from '@cosyncing/client-core';

const home = join(app.getPath('appData'), 'cosyncing-desktop-preview');
app.setPath('userData', home);
const index = join(__dirname, 'index.html');
const trusted = pathToFileURL(index).href;
const records = join(home, 'servers.json');
type Saved = Account & { sealed?: string; peer?: boolean };
const saved = new Map<string, Saved>();
const clients = new Map<string, Client>();
const windows = new Set<BrowserWindow>();
const streams = new Map<number, { key: string; id: string; target: string; socket: Stream }>();
const detached = new Map<string, BrowserWindow>();

function disconnect(windowId: number) {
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
async function vaultAvailable() {
  return await safeStorage.isAsyncEncryptionAvailable() && (process.platform !== 'linux' ||
    !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()));
}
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
  const data = await readFile(records, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  for (const record of JSON.parse(data) as Saved[]) {
    saved.set(record.id, record);
    try {
      if (record.sealed && !await vaultAvailable()) continue;
      const credentials = record.sealed ?
        JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(record.sealed, 'base64'))).result) as Profile :
        { origin: record.origin };
      if (credentials.origin !== record.origin) continue;
      clients.set(record.id, connect(credentials));
    } catch { /* Leave inaccessible credentials locked until the user signs in again. */ }
  }
}
const temporary = new Map<string, Account>();
ipcMain.handle('profiles', event => {
  verify(event);
  return [...saved.values(), ...temporary.values()].map(({ origin, id }) => ({ origin, id }));
});
ipcMain.handle('add', async (event, profile: Profile, remember: boolean) => {
  verify(event);
  const origin = originOf(profile.origin);
  const access = { origin, peer: profile.peer === true, token: profile.token };
  const connection = connect(access);
  await connection.request('roster', false);
  const id = randomUUID();
  if (remember) {
    if (access.token && !await vaultAvailable()) throw Error('Unlock OS credential storage or uncheck Remember.');
    const sealed = access.token ? (await safeStorage.encryptStringAsync(JSON.stringify(access))).toString('base64') : undefined;
    saved.set(id, { id, origin, sealed });
    try { await persist(); } catch (error) { saved.delete(id); throw error; }
  } else temporary.set(id, { id, origin });
  clients.set(id, connection);
  return { id, origin };
});
ipcMain.handle('forget', async (event, id: string) => {
  verify(event);
  for (const [windowId, stream] of streams) if (stream.id === id) disconnect(windowId);
  clients.delete(id);
  temporary.delete(id);
  saved.delete(id);
  await persist();
  for (const window of windows) window.webContents.reload();
});
ipcMain.handle('request', (event, id: string, op: Operation, input: Arguments<Operation>) => {
  verify(event);
  return client(id).request(op, input);
});
ipcMain.handle('attach', (event, id: string, key: string, ref: Ref, options: Attach) => {
  const win = verify(event);
  if (!/^[a-f0-9-]{36}$/.test(key)) throw Error('Invalid attachment.');
  const target = JSON.stringify([id, sessionKey(ref)]);
  disconnect(win);
  if ([...streams.values()].some(s => s.target === target)) throw Error('Session is open in another window.');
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

function createWindow(hash = '') {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const window = new BrowserWindow({
    title: 'cosyncing', width: Math.min(1320, area.width), height: Math.min(880, area.height),
    minWidth: 480, minHeight: 420, backgroundColor: '#f9f9f6', autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false },
  });
  windows.add(window);
  const id = window.webContents.id;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-navigation', (_event, _url, same, main) => {
    if (main && !same) disconnect(id);
  });
  window.webContents.on('render-process-gone', () => disconnect(id));
  window.on('closed', () => { disconnect(id); windows.delete(window); });
  void window.loadFile(index, { hash });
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
    const window = [...windows][0];
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, answer) => answer({ cancel: true }));
    await restore();
    createWindow();
    app.on('activate', () => { if (!windows.size) createWindow(); });
  }).catch(() => { console.error('Could not open the desktop profile.'); app.quit(); });
}
