import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, session, screen, shell, Tray, type IpcMainInvokeEvent, type Rectangle } from 'electron';
import { mkdir, mkdtemp, readFile, rename, writeFile, unlink, rmdir } from 'node:fs/promises';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { connect, originOf, type Client, type Profile, type Ref, type Stream, type Attach,
  type Operation, type Arguments, type Outgoing } from '@cosyncing/broker-client';
import { sessionKey, type Account, type Alert, type Tab, type Drop, type WindowEvent } from '@cosyncing/client-core';
import { content } from './content';
import { redeem } from './pairing';
import { downloadsFor } from './downloads';
import { Routes, local, proxies, type Access, type Binding, type Proxy } from './routes';
import { recheckStreams } from './stream-health';
import { reviewAppearance } from './import';
import { dictate, speechAvailable, stopCapture } from './speech';
import type { ContentEdit, ProxyEdit, RouteEdit } from '@cosyncing/client-core';

const home = join(app.getPath('appData'), 'cosyncing-desktop-preview');
app.setPath('userData', home);
const resources = join(app.getAppPath(), 'dist');
const index = join(resources, 'index.html');
const trusted = pathToFileURL(index).href;
const records = join(home, 'servers.json');
const proxyFile = join(home, 'proxies.json');
type Saved = Account & { sealed?: string; policy?: Access['policy']; boundKey?: string };
const sessionOnly = new Set<string>();
const saved = new Map<string, Saved>();
const clients = new Map<string, Client>();
// Old windows and their pending writes lose access when a login changes.
const readingIds = new Map<string, string>();
const routing = new Map<string, Routes>();
function accountClient(access: Access, id: string) {
  if (saved.has(id) && !sessionOnly.has(id)) readingIds.set(id, randomUUID());
  const identity = id.replace(/^temporary-/, '');
  routing.set(id, new Routes(access, identity));
  return connect(access, identity, downloadsFor(), () => {
    const account = routing.get(id);
    if (!account) throw Error('Profile closed.');
    return account.current();
  });
}
const windows = new Set<BrowserWindow>();
type Connection = { key: string; id: string; target: string; socket: Stream };
const streams = new Map<number, Map<string, Connection>>();
const waits = new Map<number, { key: string; cancel(): void }>();
const alerts = new Map<string, Notification>();
const byId = new Map<string, BrowserWindow>();
const positions = new Map<string, Rectangle & { display: number }>();
const boundsFile = join(home, 'positions.json');
function recordPosition(key: string, window?: BrowserWindow) {
  if (window) {
    const rect = window.getNormalBounds();
    positions.set(key, { ...rect, display: screen.getDisplayMatching(rect).id });
  } else positions.delete(key);
  // A last window can close immediately before process exit.
  try {
    writeFileSync(boundsFile + '.new', JSON.stringify([...positions]), { mode: 0o600 });
    renameSync(boundsFile + '.new', boundsFile);
  } catch { console.warn('Could not save window positions.'); }
}
function fit(bounds?: Rectangle & { display?: number }) {
  const { workArea: area } = screen.getAllDisplays().find(d => d.id === bounds?.display) ??
    (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay());
  const width = Math.min(Math.max(480, bounds?.width ?? 1320), area.width);
  const height = Math.min(Math.max(420, bounds?.height ?? 880), area.height);
  const x = Math.min(area.x + area.width - width, Math.max(area.x, bounds?.x ?? area.x + (area.width - width) / 2));
  const y = Math.min(area.y + area.height - height, Math.max(area.y, bounds?.y ?? area.y + (area.height - height) / 2));
  return { width, height, x: Math.round(x), y: Math.round(y) };
}

const validPane = (pane: string) => typeof pane === 'string' && /^p[0-3]$/.test(pane);
function disconnect(windowId: number, pane?: string) {
  const entries = streams.get(windowId);
  if (!pane) { stopCapture(windowId); streams.delete(windowId); }
  if (!entries) return;
  for (const [id, entry] of entries) if (!pane || pane === id) {
    entries.delete(id);
    entry.socket.close();
  }
}
function disconnectServer(id: string) {
  for (const [win, entries] of streams) {
    for (const [pane, stream] of entries) if (stream.id === id) disconnect(win, pane);
  }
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
// Serialize profile edits across windows, including verification and publishing.
let writing = Promise.resolve();
function change<T>(edit: () => Promise<T>) {
  const result = writing.then(edit);
  writing = result.then(() => {}, () => {});
  return result;
}
async function store(file: string, rows: unknown[]) {
  await writeFile(file + '.new', JSON.stringify(rows), { mode: 0o600 });
  await rename(file + '.new', file);
}
// Servers refer to proxies, so those go first. A separate file keeps the
// server list readable to earlier versions.
async function persist() {
  await store(proxyFile, [...proxies.values()].map(({ id, name, origin, sealed }) => ({ id, name, origin, sealed })));
  await store(records, [...saved.values()]);
}
async function readRows<T>(file: string): Promise<T[]> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
async function seal(value: string) {
  if (!await vaultAvailable()) throw Error('Unlock OS credential storage or uncheck Remember.');
  return (await safeStorage.encryptStringAsync(value)).toString('base64');
}
async function unseal(value: string) {
  if (!await vaultAvailable()) throw Error('Unlock OS credential storage.');
  return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result;
}
async function record(id: string, access: Access, merged = saved.get(id)?.merged): Promise<Saved> {
  const { origin, policy, boundKey } = access;
  return access.token ? { id, origin, merged, sealed: await seal(JSON.stringify(access)) } : { id, origin, merged, policy, boundKey };
}
function dependents(id: string) {
  return [...routing.values()].flatMap(routes => routes.addresses.filter(a => a.proxyId === id).map(a => a.origin));
}
function proxyList() {
  return [...proxies.values()].map(({ id, name, origin, sealed }) =>
    ({ id, name, origin, authenticated: !!sealed, addresses: dependents(id) }));
}
ipcMain.handle('proxies', (event, edit: ProxyEdit) => {
  verify(event);
  if (edit.action === 'list') return proxyList();
  return change(async () => {
    const id = edit.id ?? randomUUID();
    const previous = proxies.get(id);
    if (edit.id !== undefined && !previous) throw Error('Unknown proxy.');
    let next: Proxy | undefined;
    if (edit.action === 'remove') {
      if (dependents(id).length || [...saved.keys()].some(key => !routing.has(key) || sessionOnly.has(key))) {
        throw Error('Proxy is in use or a server is locked.');
      }
    } else if (edit.action === 'save') {
      const name = edit.name.trim(), origin = originOf(edit.origin);
      if (!name || name.length > 80 || [...proxies.values()].some(p => p.id !== id && p.name === name)) throw Error('Choose a unique proxy name.');
      if (edit.username.includes(':') || (edit.password && !edit.username)) throw Error('Check the proxy username.');
      const keep = !edit.clear && !edit.username && previous?.sealed;
      if (keep && previous.origin !== origin) throw Error('Enter credentials for the new proxy address.');
      if (edit.username && !origin.startsWith('https:') && !local(origin)) throw Error('Use HTTPS for proxy credentials.');
      const authorization = edit.username ? 'Basic ' + Buffer.from(edit.username + ':' + edit.password).toString('base64') :
        keep ? previous.authorization : undefined;
      next = { id, name, origin, authorization, sealed: keep || (authorization ? await seal(JSON.stringify({ origin, authorization })) : undefined) };
    } else throw Error('Unknown proxy.');
    if (next) proxies.set(id, next); else proxies.delete(id);
    try { await persist(); }
    catch (error) { if (previous) proxies.set(id, previous); else proxies.delete(id); throw error; }
    if (previous?.origin !== next?.origin || previous?.sealed !== next?.sealed) {
      for (const [server, routes] of routing) if (routes.addresses.some(a => a.proxyId === id)) {
        routing.set(server, new Routes(routes.access, server.replace(/^temporary-/, '')));
        routes.destroy();
      }
    }
    return proxyList();
  });
});

async function migrateProxies(access: Access) {
  let changed = false;
  for (const address of access.policy?.addresses ?? []) {
    const old = address as typeof address & { proxy?: string; authorization?: string };
    if (!old.proxy) continue;
    const origin = originOf(old.proxy);
    let proxy = [...proxies.values()].find(p => p.origin === origin && p.authorization === old.authorization && !!p.sealed === !!old.authorization);
    if (!proxy) {
      const base = new URL(origin).host;
      let name = base, suffix = 1;
      while ([...proxies.values()].some(p => p.name === name)) name = base + ' (' + ++suffix + ')';
      proxy = { id: randomUUID(), origin, name, authorization: old.authorization, sealed: old.authorization ? await seal(JSON.stringify({ origin, authorization: old.authorization })) : undefined };
      proxies.set(proxy.id, proxy);
    }
    address.proxyId = proxy.id;
    delete old.proxy;
    delete old.authorization;
    changed = true;
  }
  return changed;
}

async function restore() {
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    for (const [key, rect] of JSON.parse(await readFile(boundsFile, 'utf8'))) {
      if (typeof key === 'string' && (key === 'primary' || /^[a-f0-9-]{36}$/.test(key)) && rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)) {
        positions.set(key, rect);
      }
    }
  } catch { /* Missing or unreadable positions use the primary monitor. */ }
  for (const proxy of await readRows<Proxy>(proxyFile)) {
    const { id, name, origin, sealed } = proxy;
    const profile: Proxy = { id, name, origin, sealed };
    proxies.set(id, profile);
    if (sealed) {
      try {
        const credentials = JSON.parse(await unseal(sealed));
        if (credentials.origin === origin) profile.authorization = credentials.authorization;
      } catch { /* Keep this proxy blocked until the user signs in again. */ }
    }
  }
  let changed = false;
  for (const row of await readRows<Saved>(records)) {
    saved.set(row.id, row);
    try {
      const access: Access = row.sealed ? JSON.parse(await unseal(row.sealed)) :
        { origin: row.origin, policy: row.policy, boundKey: row.boundKey };
      if (access.origin !== row.origin) continue;
      if (await migrateProxies(access)) {
        saved.set(row.id, await record(row.id, access));
        changed = true;
      }
      clients.set(row.id, accountClient(access, row.id));
    } catch { /* Leave inaccessible credentials locked until the user signs in again. */ }
  }
  if (changed) await persist();
}

// The oldest id owns preferences and window layouts. A fresh, accepted
// credential can replace its access without moving those preferences.
async function groupServers(added?: string) {
  type Entry = { id: string; routes: Routes; key?: string; binding?: Binding };
  const entries: Entry[] = [];
  for (const id of saved.keys()) {
    const routes = routing.get(id);
    if (routes && !sessionOnly.has(id)) entries.push({ id, routes, key: routes.key });
  }
  const ask = async (item: Entry) => {
    const { key, binding } = await item.routes.identify();
    item.key = key ?? item.key;
    item.binding = binding;
  };
  // Ask only for an unknown identity. A server that is asleep must not hold
  // up the one being added.
  await Promise.all(entries.filter(item => !item.key && (!added || item.id === added)).map(ask));
  const groups = new Map<string, Entry[]>();
  let joined: Account | undefined;
  for (const item of entries) {
    if (!item.key) continue;
    if (item.binding && !item.routes.key) {
      item.routes.access.boundKey = item.key;
      saved.set(item.id, await record(item.id, item.routes.access));
      await persist();
    }
    groups.set(item.key, [...groups.get(item.key) ?? [], item]);
  }
  for (const [key, group] of groups) {
    if (group.length < 2 || added && !group.some(item => item.id === added)) continue;
    await Promise.all(group.filter(item => !item.binding).map(ask));
    const [older, ...others] = group as [Entry, ...Entry[]];
    for (const item of others) {
      if (added && item.id !== added) continue;
      const winner = !older.binding || item.binding?.principalId === 'owner' && older.binding.principalId !== 'owner' ? item : older;
      if (!winner.binding) continue;
      const kept = saved.get(older.id)!, other = saved.get(item.id)!;
      const addresses = [...older.routes.addresses];
      for (const address of item.routes.addresses) {
        if (!addresses.some(a => a.origin === address.origin)) addresses.push(address);
      }
      // A join must not give an HTTPS credential a cleartext route.
      if (addresses.some(a => !a.origin.startsWith('https:') && (!local(a.origin) || winner.routes.access.origin.startsWith('https:')))) continue;
      const access: Access = { ...winner.routes.access, origin: kept.origin, boundKey: key,
        policy: { addresses, binding: winner.binding, fixed: older.routes.access.policy?.fixed } };
      const merged = added ? kept.merged : [...kept.merged ?? [], item.id, ...other.merged ?? []];
      const next = await record(older.id, access, merged);
      await clearContent(item.id);
      if (winner !== older) await clearContent(older.id);
      saved.set(older.id, next);
      saved.delete(item.id);
      try { await persist(); }
      catch (error) { saved.set(older.id, kept); saved.set(item.id, other); throw error; }
      item.routes.destroy();
      routing.delete(item.id);
      clients.delete(item.id);
      older.routes.destroy();
      clients.set(older.id, accountClient(access, older.id));
      older.routes = routing.get(older.id)!;
      older.binding = winner.binding;
      joined = { id: kept.id, origin: kept.origin, readingId: readingIds.get(kept.id) };
    }
  }
  return joined;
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
  focusWindow(window);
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
function reloadWindows(except?: Electron.WebContents) {
  for (const { webContents: page } of windows) {
    if (page === except) continue;
    // Interrupting the first load can stop the page's process on Windows.
    if (page.isLoadingMainFrame()) page.once('did-finish-load', () => page.reload());
    else page.reload();
  }
}
async function clearContent(id: string) {
  readingIds.delete(id);
  await content(home, id, 'clear', () => true);
}
ipcMain.handle('content', (event, readingId: string, edit: ContentEdit) => {
  verify(event);
  const id = [...readingIds].find(([, key]) => key === readingId)?.[0];
  if (!id || typeof edit === 'object' && 'transcript' in edit && !validKey(edit.transcript)) return {};
  return content(home, id, edit, () => readingIds.get(id) === readingId && saved.has(id) && !sessionOnly.has(id));
});
ipcMain.handle('profiles', event => {
  verify(event);
  return [...saved.values(), ...temporary.values()].map(({ origin, id, merged }) => ({ origin, id, merged, readingId: readingIds.get(id) }));
});
ipcMain.handle('network-change', event => {
  verify(event);
  recheckStreams();
});
ipcMain.handle('add', async (event, profile: Profile, remember: boolean, renew?: string) => {
  verify(event);
  return change(async () => {
    const origin = originOf(profile.origin);
    const known = renew === undefined ? undefined : saved.get(renew) ?? temporary.get(renew);
    if (renew !== undefined && known?.origin !== origin) throw Error('Profile changed.');
    if (remember && (profile.token || profile.offer) && !await vaultAvailable()) {
      throw Error('Unlock OS credential storage or uncheck Remember.');
    }
    const identity = known?.id.replace(/^temporary-/, '') ?? randomUUID();
    const id = known?.id ?? (remember ? identity : 'temporary-' + identity);
    const current = routing.get(id);
    const policy = current?.access.policy;
    const pinned = policy?.binding.identityPublicKey ?? current?.access.boundKey;
    const access: Access = profile.offer ? await redeem(origin, profile.offer, current?.original()) :
      { origin, peer: profile.peer === true, token: profile.token };
    if (current && pinned) {
      if (access.boundKey && access.boundKey !== pinned) throw Error('Server identity mismatch.');
      access.boundKey = pinned;
      const { binding } = await current.identify(access);
      if (!binding) throw Error('Could not verify this connection');
      if (policy) access.policy = { ...policy, binding };
    } else await connect(access, identity).request('roster', false);
    if (known && saved.has(id)) await clearContent(id);
    if (remember && !id.startsWith('temporary-')) {
      const previous = saved.get(id);
      saved.set(id, await record(id, access));
      try { await persist(); } catch (error) { if (previous) saved.set(id, previous); else saved.delete(id); throw error; }
      sessionOnly.delete(id);
    } else if (!saved.has(id)) temporary.set(id, { id, origin });
    else sessionOnly.add(id);
    if (known) {
      disconnectServer(id);
      current?.destroy();
    }
    clients.set(id, accountClient(access, id));
    if (!known && saved.has(id)) {
      const joined = await groupServers(id);
      if (joined) {
        reloadWindows(event.sender);
        return joined;
      }
    }
    if (known) reloadWindows(event.sender);
    return { id, origin, readingId: readingIds.get(id) };
  });
});
ipcMain.handle('routes', async (event, id: string, edit: RouteEdit) => {
  verify(event);
  return change(async () => {
    const current = routing.get(id);
    if (!current) throw Error('Reconnect to this server.');
    return current.edit(edit, async (access, next) => {
      const previous = saved.get(id);
      if (previous && !sessionOnly.has(id)) {
        saved.set(id, await record(id, access));
        try { await persist(); } catch (error) { saved.set(id, previous); throw error; }
      }
      routing.set(id, next);
    });
  });
});
ipcMain.handle('forget', async (event, id: string) => {
  verify(event);
  return change(async () => {
    if (saved.has(id)) await clearContent(id);
    sessionOnly.delete(id);
    for (const [key, alert] of alerts) if (key.startsWith(id + ':')) { alert.close(); alerts.delete(key); }
    disconnectServer(id);
    clients.delete(id);
    routing.get(id)?.destroy();
    routing.delete(id);
    temporary.delete(id);
    saved.delete(id);
    await persist();
    reloadWindows();
  });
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
const targetKey = (id: string, key: string) => JSON.stringify([id, key]);
const owners = new Map<string, { window: BrowserWindow; server: string; pane: string }>();
ipcMain.handle('attach', (event, id: string, pane: string, key: string, ref: Ref, options: Attach) => {
  const win = verify(event);
  const background = pane === 'history';
  if (!background && !validPane(pane) || typeof key !== 'string' || !/^[a-f0-9-]{36}$/.test(key)) throw Error('Invalid attachment.');
  const target = targetKey(id, sessionKey(ref));
  const owner = owners.get(target);
  if (background) {
    if (!readingIds.has(id) || owner && owner.window.webContents !== event.sender ||
        [...streams.values()].some(entries => [...entries.values()].some(s => s.target === target)))
      throw Error('History unavailable.');
    options = { mode: 'observe', historyOnly: true, since: options.since };
  } else {
    if (owner?.window.webContents !== event.sender || owner.pane !== pane) throw Error('Stale tab.');
    for (const [other, streamsByPane] of streams) {
      const reader = streamsByPane.get('history');
      if (reader?.target !== target) continue;
      disconnect(other, 'history');
      const sender = [...windows].find(w => w.webContents.id === other);
      sender?.webContents.send('frame-' + reader.key, { kind: 'disconnected' });
    }
  }
  const entries = streams.get(win) ?? new Map<string, Connection>();
  streams.set(win, entries);
  disconnect(win, pane);
  for (const [other, stream] of entries) if (stream.target === target) disconnect(win, other);
  if (!background && [...entries.keys()].filter(validPane).length >= 4) throw Error('Too many panes.');
  const socket = client(id).attach(ref, options, frame => {
    if (entries.get(pane)?.key !== key || event.sender.isDestroyed()) return;
    if (background && !['session', 'history', 'history-page', 'nack', 'error', 'ended', 'disconnected'].includes(frame.kind)) return;
    // Backward pages have a count limit but no wire byte limit.
    if (frame.kind === 'history-page') {
      const text = JSON.stringify(frame);
      if (text.length > 512 * 1024) {
        for (let i = 0; i < text.length; i += 512 * 1024)
          event.sender.send('frame-' + key, text.slice(i, i + 512 * 1024), i + 512 * 1024 >= text.length);
        return;
      }
    }
    event.sender.send('frame-' + key, frame);
  });
  entries.set(pane, { id, key, socket, target });
});
ipcMain.handle('send', (event, pane: string, key: string, message: Outgoing) => {
  const stream = streams.get(verify(event))?.get(pane);
  if (pane === 'history' ? message.kind !== 'history-page' : !validPane(pane)) throw Error('Invalid request.');
  if (!stream || stream.key !== key) throw Error('Stale session.');
  stream.socket.send(message);
});
ipcMain.handle('close', (event, pane: string, key: string) => {
  const id = verify(event);
  if ((validPane(pane) || pane === 'history') && streams.get(id)?.get(pane)?.key === key) disconnect(id, pane);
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
ipcMain.handle('usage-image', async (event, action: string, png: ArrayBuffer) => {
  verify(event);
  if ((action !== 'save' && action !== 'copy') || !(png instanceof ArrayBuffer) ||
      png.byteLength < 24 || png.byteLength > 4 * 1024 * 1024) throw Error('Invalid usage image.');
  const bytes = Buffer.from(png);
  if (bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(16) !== 720 || bytes.readUInt32BE(20) !== 1280) throw Error('Invalid usage image.');
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw Error('Invalid usage image.');
  if (action === 'copy') {
    const blob = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  }
  const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender)!, {
    defaultPath: 'cosyncing-usage.png', filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (result.canceled) return false;
  // Only write decoded pixels to the path chosen in the native dialog.
  await writeFile(result.filePath, image.toPNG());
  return true;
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
function overlay(dark: boolean) {
  return { height: 40, color: dark ? '#101010' : '#f7f7f7', symbolColor: dark ? '#ededed' : '#222222' };
}
ipcMain.handle('overlay', (event, dark: boolean) => {
  verify(event);
  if (process.platform === 'win32') BrowserWindow.fromWebContents(event.sender)!.setTitleBarOverlay(overlay(dark === true));
});
function createWindow(placement = 'primary', bounds = positions.get(placement)) {
  const window = new BrowserWindow({
    title: 'cosyncing', ...fit(bounds),
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: overlay(nativeTheme.shouldUseDarkColors) } :
      process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    minWidth: 480, minHeight: 420, backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#fcfcfc', autoHideMenuBar: true,
    webPreferences: { additionalArguments: ['--workspace-id=' + placement], preload: join(resources, 'preload.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false },
  });
  windows.add(window);
  byId.set(placement, window);
  recordPosition(placement, window);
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
  const cancelWait = () => waits.get(id)?.cancel();
  function release() {
    disconnect(id);
    cancelWait();
    ready.delete(window);
    for (const [key, owner] of owners) if (owner.window === window) owners.delete(key);
    for (const [key, move] of moves) if (move.source === window || move.target === window) cancelMove(key);
    if (drag?.source === window) drag = undefined;
  }
  let started = false;
  window.webContents.on('did-start-navigation', (_event, _url, same, main) => {
    if (!main || same) return;
    if (started) release();
    started = true;
  });
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.key === 'Escape' && drag?.source === window) drag = undefined;
  });
  window.on('hide', cancelWait);
  window.on('minimize', cancelWait);
  let lost = 0;
  window.webContents.on('render-process-gone', (_event, { reason }) => {
    release();
    // A blank window helps nobody. Drafts and tabs are saved, so load the page
    // again, but not over and over.
    if (reason === 'clean-exit' || Date.now() - lost < 60_000) return;
    lost = Date.now();
    console.warn('A window stopped (' + reason + ') and is loading again.');
    // Electron drops a reload that is asked for during this event.
    setImmediate(() => { if (!window.isDestroyed()) window.webContents.reload(); });
  });
  window.on('blur', () => stopCapture(id));
  const remember = () => { if (positions.has(placement)) recordPosition(placement, window); };
  window.on('moved', remember);
  window.on('resized', remember);
  window.on('show', () => { if (!positions.has(placement)) recordPosition(placement, window); });
  window.on('close', event => {
    if (quitting) return remember();
    if (!staying || windows.size > 1) return;
    event.preventDefault();
    recordPosition(placement);
    // macOS leaves an empty space behind when a full-screen window hides.
    if (!window.isFullScreen()) return window.hide();
    window.once('leave-full-screen', () => window.hide());
    window.setFullScreen(false);
  });
  window.on('closed', () => {
    release();
    windows.delete(window);
    byId.delete(placement);
    if (!quitting) recordPosition(placement);
  });
  void window.loadFile(index).catch(error => {
    // A reload can replace the first load, by hand or after a crash.
    if (error.code === 'ERR_ABORTED') return;
    console.error('Could not load packaged workspace.');
    window.close();
  });
  return window;
}
function senderWindow(event: IpcMainInvokeEvent) {
  verify(event);
  return BrowserWindow.fromWebContents(event.sender)!;
}
function send(window: BrowserWindow, event: WindowEvent) {
  if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('tab-event', event);
}
function focusWindow(window: BrowserWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
function validKey(key: string) {
  if (typeof key !== 'string') return false;
  const ref = JSON.parse(key);
  return Array.isArray(ref) && ref.length === 2 && ref.every(s => typeof s === 'string' && s) && JSON.stringify(ref) === key;
}
// Register inactive tabs too. Switching servers leaves their ownership intact.
ipcMain.handle('tabs', (event, server: string, tabs: [string, string][]) => {
  const window = senderWindow(event);
  if (!saved.has(server) && !temporary.has(server) || !Array.isArray(tabs) ||
      !tabs.every(([key, pane]) => validPane(pane) && validKey(key))) throw Error('Invalid tabs.');
  const occupied: string[] = [];
  for (const [key, owner] of owners) if (owner.window === window && owner.server === server) owners.delete(key);
  for (const [key, pane] of tabs) {
    const target = targetKey(server, key);
    if (owners.has(target)) occupied.push(key);
    else owners.set(target, { window, server, pane });
  }
  for (const [pane, stream] of streams.get(event.sender.id) ?? []) {
    const owner = owners.get(stream.target);
    if (pane !== 'history' && stream.id === server && (owner?.window !== window || owner.pane !== pane)) disconnect(event.sender.id, pane);
  }
  return occupied;
});
ipcMain.handle('focus-tab', (event, server: string, key: string, row?: string, text?: string, path?: string, position?: number) => {
  const window = senderWindow(event);
  const owner = owners.get(targetKey(server, key));
  if (!owner || owner.window === window) return false;
  focusWindow(owner.window);
  send(owner.window, { kind: 'focus', tab: { server, key, source: owner.pane }, row, text, path, position });
  return true;
});

type Move = { source: BrowserWindow; target: BrowserWindow; tab: Tab; drop?: Drop; created: boolean; timer: NodeJS.Timeout };
const moves = new Map<string, Move>();
const ready = new Set<BrowserWindow>();
function cancelMove(ticket: string) {
  const move = moves.get(ticket);
  if (!move) return;
  clearTimeout(move.timer);
  moves.delete(ticket);
  send(move.source, { kind: 'failed', tab: move.tab });
  if (move.created && !move.target.isDestroyed() && !quitting) move.target.destroy();
}
function offer(target: BrowserWindow) {
  for (const [ticket, move] of moves) if (move.target === target) {
    send(target, { kind: 'offer', ticket, tab: move.tab, drop: move.drop });
  }
}
ipcMain.handle('tabs-ready', event => {
  const window = senderWindow(event);
  ready.add(window);
  offer(window);
});
// A session from the sidebar need not be open anywhere yet.
function movable(source: BrowserWindow, tab: Tab) {
  const owner = owners.get(targetKey(tab.server, tab.key));
  return !owner || owner.window === source && owner.pane === tab.source;
}
function moveTab(source: BrowserWindow, tab: Tab, destination?: BrowserWindow, drop?: Drop, point?: Electron.Point, main = false) {
  if (!validPane(tab.source) || !validKey(tab.key) || !clients.has(tab.server) || !movable(source, tab) ||
      source === destination || [...moves.values()].some(m => m.tab.key === tab.key && m.tab.server === tab.server || m.target === destination)) {
    send(source, { kind: 'failed', tab });
    return;
  }
  const bounds = point && { ...point, width: 960, height: 760, display: screen.getDisplayNearestPoint(point).id };
  const target = destination ?? createWindow(main ? 'primary' : randomUUID(), bounds);
  const ticket = randomUUID();
  const timer = setTimeout(() => cancelMove(ticket), 15000);
  moves.set(ticket, { source, target, tab, drop, timer, created: !destination });
  if (ready.has(target)) offer(target);
}
ipcMain.handle('move-tab', (event, tab: Tab, to: string) => {
  const source = senderWindow(event);
  moveTab(source, tab, to === 'main' ? byId.get('primary') : undefined, undefined, undefined, to === 'main');
});
ipcMain.handle('confirm-tab', (event, ticket: string, pane?: string) => {
  const target = senderWindow(event);
  const move = moves.get(ticket);
  if (!move || target !== move.target) return false;
  const { source, tab } = move;
  const key = targetKey(tab.server, tab.key);
  if (!pane || !validPane(pane) || !movable(source, tab)) {
    cancelMove(ticket);
    return false;
  }
  clearTimeout(move.timer);
  moves.delete(ticket);
  const win = source.webContents.id;
  if (streams.get(win)?.get(tab.source)?.target === key) disconnect(win, tab.source);
  owners.set(key, { window: target, server: tab.server, pane });
  send(source, { kind: 'remove', tab });
  focusWindow(target);
  return true;
});

let drag: { source: BrowserWindow; tab: Tab; ticket: string } | undefined;
ipcMain.handle('drag-tab', (event, tab: Tab, ticket: string) => {
  const source = senderWindow(event);
  if (validKey(tab.key) && movable(source, tab) && typeof ticket === 'string' && /^[a-f0-9-]{36}$/.test(ticket)) drag = { source, tab, ticket };
});
ipcMain.handle('drop-tab', (event, ticket: string, drop: Drop) => {
  const target = senderWindow(event);
  if (!drag || drag.ticket !== ticket || !validPane(drop.pane) || !movable(drag.source, drag.tab)) return;
  moveTab(drag.source, drag.tab, target, drop);
  drag = undefined;
});
ipcMain.handle('drag-end', (event, ticket: string, outside: boolean) => {
  const source = senderWindow(event);
  if (!drag || drag.ticket !== ticket || drag.source !== source) return;
  const { tab } = drag;
  drag = undefined;
  if (!outside || !movable(source, tab)) return;
  const point = screen.getCursorScreenPoint();
  for (const window of windows) {
    if (!window.isVisible() || window.isMinimized()) continue;
    const { x, y, width, height } = window.getBounds();
    if (point.x >= x && point.y >= y && point.x < x + width && point.y < y + height) return;
  }
  moveTab(source, tab, undefined, undefined, point);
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
    if (positions.size) for (const key of positions.keys()) createWindow(key);
    else createWindow();
    // Saved before it was known to be the same server. Reloading moves its
    // drafts and tabs over.
    void change(() => groupServers()).then(joined => {
      if (joined) reloadWindows();
    }, () => { console.warn('Could not compare saved servers.'); });
    app.on('activate', reveal);
  }).catch(() => { console.error('Could not open the desktop profile.'); app.quit(); });
}
