import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, session, screen, shell, Tray, type IpcMainInvokeEvent, type Rectangle } from 'electron';
import { mkdir, mkdtemp, readFile, rename, writeFile, unlink, rmdir } from 'node:fs/promises';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { connect, originOf, type Client, type Profile, type Ref, type Stream, type Attach,
  type Operation, type Arguments, type Outgoing } from '@cosyncing/broker-client';
import { pageOf, sessionKey, sessionRef, type Account, type Alert, type Tab, type Drop, type WindowEvent } from '@cosyncing/client-core';
import { home, introduce } from './identity';
import { content } from './content';
import { redeem } from './pairing';
import * as installer from './install';
import { look, pairLocal, receive, watchInstaller } from './local-server';
import { hostname, release } from 'node:os';
import { downloadsFor } from './downloads';
import { Routes, local, proxies, type Access, type Binding, type Proxy } from './routes';
import { recheckStreams } from './stream-health';
import { discover, summary, type Previous, type Transfer } from './import';
import { credentials } from './flutter-storage';
import { checkRelease, downloadPage } from './release';
import { dictate, speechAvailable, stopCapture } from './speech';
import type { InstallProgress, PreviousChoices, ContentEdit, ProxyEdit, RouteEdit } from '@cosyncing/client-core';

const resources = join(app.getAppPath(), 'dist');
const index = join(resources, 'index.html');
// Compare files, not addresses: Node and Chromium write "~" and "[" differently.
function trusted(url: string) {
  try { return fileURLToPath(url) === index; } catch { return false; }
}
const records = join(home, 'servers.json');
const previousIds = join(home, 'previous-servers.json');
const proxyFile = join(home, 'proxies.json');
type Saved = Account & { needsSignIn?: boolean; sealed?: string; policy?: Access['policy']; boundKey?: string };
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
      !trusted(senderFrame.url) ||
      ![...windows].some(w => w.webContents === sender)) throw Error('Untrusted document.');
  return sender.id;
}
function client(id: string) {
  if (saved.get(id)?.needsSignIn && !sessionOnly.has(id)) throw Error('Server rejected the credential. Check access.');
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
  await store(proxyFile, [...proxies.values()].map(({ id, name, origin, sealed, locked }) => ({ id, name, origin, sealed, locked })));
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
  return [...proxies.values()].map(({ id, name, origin, sealed, locked }) =>
    ({ id, name, origin, authenticated: !!sealed || !!locked, addresses: dependents(id) }));
}
ipcMain.handle('release', event => { verify(event); return checkRelease(); });
ipcMain.handle('release-download', event => {
  verify(event);
  const page = downloadPage();
  if (page) return shell.openExternal(page);
});
// Every window marks it, and the first to ask says it, once for each version.
ipcMain.handle('release-new', event => {
  verify(event);
  if (!waiting) return;
  const say = waiting !== told;
  if (say) { told = waiting; void saveOptions().catch(() => {}); }
  return { version: waiting, say };
});
async function lookForRelease() {
  waiting = (await checkRelease().catch(() => undefined))?.latest ?? waiting;
  if (waiting) for (const window of windows) window.webContents.send('release-new');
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
      const name = edit.name.trim(), origin = previous?.origin.startsWith('socks5:') && edit.origin === previous.origin ? previous.origin : originOf(edit.origin);
      if (!name || name.length > 80 || [...proxies.values()].some(p => p.id !== id && p.name === name)) throw Error('Choose a unique proxy name.');
      if (edit.username.includes(':') || (edit.password && !edit.username)) throw Error('Check the proxy username.');
      if (previous?.locked && !edit.clear && !edit.username) throw Error('Proxy sign-in required');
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
    const profile: Proxy = { id, name, origin, sealed, locked: proxy.locked };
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
      if (row.needsSignIn) routing.set(row.id, new Routes(access, row.id));
      else clients.set(row.id, accountClient(access, row.id));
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
    if (routes && !saved.get(id)?.needsSignIn && !sessionOnly.has(id)) entries.push({ id, routes, key: routes.key });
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
// The steps of a browser. Every window uses the same zoom, as in an editor.
const zooms = [.5, .67, .75, .8, .9, 1, 1.1, 1.25, 1.5, 1.75, 2];
let zoom = 1;
// From Windows 11 22H2 and on a Mac, a window can show what is behind it.
const canSeeThrough = process.platform === 'darwin' || process.platform === 'win32' && Number(release().split('.')[2]) >= 22621;
let glass = canSeeThrough;
let quitting = false;
let tray: Tray | undefined;
declare const WORKSPACE_TRAY: Record<string, [open: string, quit: string]>;
app.on('before-quit', event => {
  if (installer.settingUp()) { event.preventDefault(); reveal(); return; }
  quitting = true;
  installer.cancel();
});
function reveal() {
  const window = [...windows][0];
  if (!window) return void createWindow();
  focusWindow(window);
}
// The last version this app told its user about.
let told: string | undefined;
let waiting: string | undefined;
const saveOptions = (change = {}) => writeFile(optionsFile, JSON.stringify({ staying, zoom, glass, told, theme: nativeTheme.themeSource, ...change }), { mode: 0o600 });
// A white tile on a light taskbar, a black one on a dark taskbar.
const themeIcon = () => nativeImage.createFromPath(join(resources,
  nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'dark.ico' : 'light.ico'));
if (process.platform === 'win32') nativeTheme.on('updated', () => {
  const icon = themeIcon();
  tray?.setImage(icon);
  for (const window of windows) if (!window.isDestroyed()) window.setIcon(icon);
});
function showTray() {
  if (process.platform !== 'win32' || !staying) { tray?.destroy(); tray = undefined; return; }
  if (tray) return;
  const [open, quit] = WORKSPACE_TRAY[app.getLocale().split('-')[0]!] ?? WORKSPACE_TRAY.en!;
  tray = new Tray(themeIcon());
  tray.setToolTip('cosyncing');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: open, click: reveal }, { type: 'separator' },
    { label: quit, click: () => app.quit() }]));
  tray.on('click', reveal);
}
ipcMain.handle('keep-running', async (event, value?: boolean) => {
  verify(event);
  if (typeof value === 'boolean' && canStay) {
    await saveOptions({ staying: value });
    staying = value;
    showTray();
  }
  return staying;
});
const temporary = new Map<string, Account>();
const previews = new WeakMap<Electron.WebContents, Previous>();
const loaded = Promise.withResolvers<void>();
const automaticImport = process.platform === 'win32' || process.platform === 'linux';
// A user can forget a server while the first snapshot is still busy.
let forgotten = automaticImport ? new Set<string>() : undefined;
// The welcome screen shares the first lookup, but never waits for a retry.
let firstLook = automaticImport ? loaded.promise.then(() => bringOver()).finally(() => { firstLook = undefined; }) : undefined;
async function bringOver(attempt = 0) {
  const previous = await discover();
  const delay = [5000, 15000, 35000][attempt];
  if (previous?.issue === 'busy' && delay) {
    setTimeout(() => void bringOver(attempt + 1), delay).unref();
    return previous;
  }
  if (previous?.servers.length) await change(async () => {
    const empty = !saved.size && !temporary.size;
    const transfer = await take(previous, { servers: true, settings: empty, drafts: empty }, true);
    publishPrevious(transfer, empty);
  }).catch(() => { console.warn('Could not import previous servers.'); });
  forgotten = undefined;
  return previous;
}

// Keep a result until the page has mounted, including in slower restored windows.
const pendingImports = new WeakMap<Electron.WebContents, { transfer: Transfer; first: boolean }>();
function publishPrevious(transfer: Transfer, first: boolean, except?: Electron.WebContents) {
  if (!transfer.result.servers.length) return;
  for (const window of windows) {
    if (window.isDestroyed() || window.webContents === except) continue;
    const page = window.webContents;
    pendingImports.set(page, { transfer, first });
    if (trusted(page.getURL())) page.send('previous-added');
  }
}
ipcMain.handle('previous-pending', event => {
  verify(event);
  const pending = pendingImports.get(event.sender);
  pendingImports.delete(event.sender);
  return pending;
});
ipcMain.handle('previous-look', async (event, file: boolean) => {
  const window = senderWindow(event);
  const previous = await (file ? discover(window) : firstLook ?? discover());
  if (!previous) {
    if (!file) previews.delete(event.sender);
    return;
  }
  previews.set(event.sender, previous);
  return summary(previous);
});

function matching(access: Access) {
  const key = access.policy?.binding.identityPublicKey ?? access.boundKey;
  const accounts = [...saved.values(), ...temporary.values()];
  const same = key && accounts.find(a => routing.get(a.id)?.key === key);
  if (same) return same;
  const origins = new Set(access.policy?.addresses.map(a => a.origin) ?? [access.origin]);
  return accounts.find(a => {
    const routes = routing.get(a.id);
    return origins.has(a.origin) || routes?.addresses.some(a => origins.has(a.origin));
  });
}

async function take(previous: Previous, choices: PreviousChoices, automatic = false): Promise<Transfer> {
  const remember = automaticImport && previous.installed && choices.servers;
  const handled = new Set(automatic ? await readRows<string>(previousIds) : []);
  let before = handled.size;
  const deferred = new Set<string>();
  const blocked = new Set<string>();
  if (automatic) {
    if (forgotten?.size) for (const { id, access } of previous.servers) {
      if (forgotten.has(access.origin) || forgotten.has(access.policy?.binding.identityPublicKey ?? '') ||
          access.policy?.addresses.some(a => forgotten?.has(a.origin))) handled.add(id);
    }
    const servers = previous.servers.filter(s => !handled.has(s.id));
    const needed = new Set(servers.flatMap(s => matching(s.access) ? [] : s.access.policy?.addresses.map(a => a.proxyId) ?? []));
    previous = { ...previous, servers, proxies: previous.proxies.filter(p => needed.has(p.id)) };
  }
  const result: Transfer['result'] = { servers: [], settings: 0, drafts: 0, proxies: 0, existing: [],
    skipped: [], conflicts: [], blockedProxies: [], skippedAddresses: 0 };
  if (!choices.servers && previous.servers.length) {
    result.skipped.push({ group: 'servers', reason: 'unselected', count: previous.servers.length });
  }
  const ids = new Map<string, string>(), names: Record<string, string> = {};
  const added = new Map<string, Access>(), imported: string[] = [];
  const empty = !saved.size && !temporary.size;
  // A chosen file cannot authorize a credential lookup. Keep secrets out of
  // the cached preview and only request the slots the import will use.
  const slots = new Map<Previous['servers'][number] | Proxy, string>();
  if (choices.servers && previous.installed && (automatic || hasVault())) {
    for (const server of previous.servers) {
      const { id, credential } = server;
      if ((credential === 'broker-token:' + id || credential === 'broker-peer-token:' + id) && !matching(server.access)) {
        slots.set(server, 'cosyncing_client.broker_token:' + credential);
      }
    }
    for (const proxy of previous.proxies) {
      const { id, credential } = proxy;
      if (!proxies.has(id) && local(proxy.origin) && credential?.startsWith('cosyncing_client.proxy:' + id.slice(8) + ':')) {
        slots.set(proxy, credential);
      }
    }
  }
  const secrets = slots.size && hasVault() ? await credentials(new Set(slots.values())).catch(() => undefined) : undefined;
  try {
    if (choices.servers) for (const item of previous.proxies) {
      const { id, name, origin } = item;
      if (proxies.has(id)) {
        if (proxies.get(id)!.origin !== origin) throw Error();
        continue;
      }
      let label = name, suffix = 1;
      while ([...proxies.values()].some(p => p.name === label)) label = name + ' (' + ++suffix + ')';
      const raw = secrets?.get(slots.get(item) ?? '');
      let authorization: string | undefined;
      if (raw) {
        try {
          const { username, password } = JSON.parse(raw);
          if (typeof username === 'string' && username && !username.includes(':') && typeof password === 'string') {
            authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
          }
        } catch { /* Leave this proxy blocked. */ }
      }
      const sealed = authorization ? await seal(JSON.stringify({ origin, authorization })).catch(() => undefined) : undefined;
      if (automatic && ((!secrets && slots.has(item)) || (authorization && !sealed))) {
        blocked.add(id);
        continue;
      }
      const locked = !!item.credential && !sealed;
      if (locked) result.blockedProxies.push(label);
      proxies.set(id, { id, origin, name: label, sealed, authorization: sealed ? authorization : undefined, locked });
      imported.push(id);
      result.proxies++;
    }
    for (const server of previous.servers) {
      const known = matching(server.access);
      if (known) {
        const key = server.access.policy?.binding.identityPublicKey;
        const current = routing.get(known.id);
        if (key && current?.key && current.key !== key) {
          result.conflicts.push(server.name);
          continue;
        }
        ids.set(server.id, known.id);
        if (choices.servers) result.existing.push(server.name);
        continue;
      }
      if (!choices.servers) continue;
      // A locked store may open next time. A readable store with a missing
      // sign-in still gives the user a server they can sign in to.
      if (automatic && ((!secrets && slots.has(server)) ||
          server.access.policy?.addresses.some(a => a.proxyId && blocked.has(a.proxyId)))) {
        deferred.add(server.id);
        continue;
      }
      const id = randomUUID();
      const access = { ...server.access, token: secrets?.get(slots.get(server) ?? '')?.trim() };
      let row: Saved;
      try { row = await record(id, access); }
      catch {
        if (automatic) { deferred.add(server.id); continue; }
        delete access.token;
        row = await record(id, access);
      }
      row.needsSignIn = !!server.credential && !access.token;
      result.servers.push({ name: server.name, signedIn: !!access.token, needsSignIn: row.needsSignIn });
      result.skippedAddresses += server.skipped;
      ids.set(server.id, id);
      names[id] = server.name;
      added.set(id, access);
      saved.set(id, row);
      routing.set(id, new Routes(access, id));
    }
    if (added.size || imported.length) await persist();
  } catch {
    for (const id of added.keys()) { saved.delete(id); routing.delete(id); }
    for (const id of imported) proxies.delete(id);
    throw Error('Could not save the previous servers.');
  }
  for (const [id, access] of added) if (!saved.get(id)?.needsSignIn) clients.set(id, accountClient(access, id));
  if (remember) {
    try {
      if (!automatic) {
        for (const id of await readRows<string>(previousIds)) handled.add(id);
        before = handled.size;
      }
      for (const { id } of previous.servers) if (!deferred.has(id)) handled.add(id);
      if (handled.size > before) await store(previousIds, [...handled]);
    } catch { console.warn('Could not remember the previous servers.'); }
  }
  const settings = choices.settings ? previous.settings.flatMap(s => {
    if (!s.server) return [s];
    const server = ids.get(s.server);
    return server ? [{ ...s, server }] : [];
  }) : [];
  const drafts = choices.drafts ? previous.drafts.flatMap(d => {
    const server = ids.get(d.server);
    return server ? [{ ...d, server }] : [];
  }) : [];
  const missingSettings = previous.settings.length - settings.length;
  const missingDrafts = previous.drafts.length - drafts.length;
  if (missingSettings) result.skipped.push({ group: 'settings', reason: choices.settings ? 'missing' : 'unselected', count: missingSettings });
  if (missingDrafts) result.skipped.push({ group: 'drafts', reason: choices.drafts ? 'missing' : 'unselected', count: missingDrafts });
  return { result, names, active: empty && choices.servers && previous.active ? ids.get(previous.active) : undefined, settings, drafts };
}
ipcMain.handle('previous-take', (event, choices: PreviousChoices) => {
  verify(event);
  if (!choices || [choices.servers, choices.settings, choices.drafts].some(v => typeof v !== 'boolean')) throw Error('Invalid selection.');
  const previous = previews.get(event.sender);
  if (!previous || previous.issue) throw Error('Review the previous app first.');
  return change(async () => {
    const transfer = await take(previous, choices);
    publishPrevious({ ...transfer, settings: [], drafts: [], active: undefined }, false, event.sender);
    return transfer;
  });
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
  if (!id || typeof edit === 'object' && 'transcript' in edit && !sessionRef(edit.transcript)) return {};
  return content(home, id, edit, () => readingIds.get(id) === readingId && saved.has(id) && !sessionOnly.has(id));
});
let paired: { id: string; name: string } | undefined;
async function preparePairing() {
  if (!await vaultAvailable() || await unseal(await seal('ready')) !== 'ready') throw Error();
}
async function savePairing(access: Awaited<ReturnType<typeof redeem>>) {
  const known = matching(access);
  const previous = known && saved.get(known.id);
  const id = previous?.id ?? randomUUID();
  const routes = routing.get(id);
  if (routes?.key && routes.key !== access.boundKey) throw Error('Server identity mismatch.');
  // Keep a working owner sign-in when the installer offers a paired device.
  if (!(routes?.access.token && !routes.access.peer && routes.key === access.boundKey &&
      (await routes.identify()).binding?.principalId === 'owner')) {
    const next = await record(id, access);
    if (previous) await clearContent(id);
    saved.set(id, next);
    try { await persist(); }
    catch { if (previous) saved.set(id, previous); else saved.delete(id); throw Error(); }
    disconnectServer(id);
    routes?.destroy();
    sessionOnly.delete(id);
    clients.set(id, accountClient(access, id));
  }
  paired = { id, name: hostname() };
  reloadWindows();
}
ipcMain.handle('local-look', async event => {
  verify(event);
  if (installer.current) return { found: false, canInstall: false, progress: installer.current };
  return { ...await look(), progress: installer.current };
});

function publishProgress(value?: InstallProgress) {
  for (const window of windows) {
    if (!window.isDestroyed() && trusted(window.webContents.getURL())) {
      window.webContents.send('local-progress', value);
    }
  }
}
function startInstall() {
  return installer.install(publishProgress, (server, signal) => change(async () => {
    signal.throwIfAborted();
    await preparePairing();
    await pairLocal(savePairing, server, signal);
  }));
}
ipcMain.handle('local-install', event => {
  verify(event);
  void startInstall();
});
ipcMain.handle('local-cancel', event => {
  verify(event);
  installer.cancel();
});
ipcMain.handle('local-details', event => {
  verify(event);
  const details = installer.details();
  if (details) clipboard.writeText(details);
});
ipcMain.handle('local-connect', event => {
  verify(event);
  return change(async () => {
    try { await preparePairing(); await pairLocal(savePairing); }
    catch { throw Error('Could not pair with this computer.'); }
  });
});
ipcMain.handle('profiles', event => {
  const window = senderWindow(event);
  const selection = window === byId.get('primary') ? paired : undefined;
  if (selection) paired = undefined;
  const accounts = [...saved.values(), ...temporary.values()].map(({ origin, id, merged }) =>
    ({ origin, id, merged, readingId: readingIds.get(id) }));
  return { accounts, selection };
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
    if (!current || saved.get(id)?.needsSignIn && !sessionOnly.has(id) && edit.action !== 'list') {
      throw Error('Reconnect to this server.');
    }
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
    const account = saved.get(id) ?? temporary.get(id);
    if (forgotten && account) {
      forgotten.add(account.origin);
      const routes = routing.get(id);
      if (routes?.key) forgotten.add(routes.key);
      for (const address of routes?.addresses ?? []) forgotten.add(address.origin);
    }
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
// The window's own buttons don't zoom. Keep them level with the tab strip.
function fitButtons(window: BrowserWindow) {
  if (process.platform === 'win32') window.setTitleBarOverlay(overlay());
  if (process.platform === 'darwin') window.setWindowButtonPosition(zoom === 1 ? null : { x: 12, y: Math.max(4, Math.round(20 * zoom - 7)) });
}
function setZoom(to: unknown, from?: Electron.WebContents) {
  const next = to === 1 ? 1 : to === 'in' ? zooms.find(step => step > zoom) : to === 'out' ? zooms.findLast(step => step < zoom) : undefined;
  if (!next) return;
  zoom = next;
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    window.webContents.setZoomFactor(zoom);
    fitButtons(window);
    window.webContents.send('zoom', { factor: zoom, say: window.webContents === from });
  }
  void saveOptions().catch(() => { console.warn('Could not save the zoom.'); });
}
ipcMain.handle('zoom', (event, to?: unknown) => {
  verify(event);
  setZoom(to);
  return zoom;
});
function overlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { height: Math.round(40 * zoom), color: glass ? '#00000000' : dark ? '#101012' : '#f1f1f3', symbolColor: dark ? '#ededed' : '#222222' };
}
const backdrop = () => glass ? '#00000000' : nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#fcfcfc';
function dress(window: BrowserWindow) {
  if (canSeeThrough && process.platform === 'win32') window.setBackgroundMaterial(glass ? 'acrylic' : 'none');
  if (process.platform === 'darwin') window.setVibrancy(glass ? 'sidebar' : null);
  // Last, since a change of material resets the color.
  window.setBackgroundColor(backdrop());
  fitButtons(window);
}
// Glass is light or dark with the app, not with the system.
nativeTheme.on('updated', () => { for (const window of windows) if (!window.isDestroyed()) dress(window); });
ipcMain.handle('look', async (event, theme: unknown, through: unknown) => {
  verify(event);
  if (theme !== 'system' && theme !== 'light' && theme !== 'dark') return;
  const next = canSeeThrough && through === true;
  if (theme === nativeTheme.themeSource && next === glass) return;
  nativeTheme.themeSource = theme;
  glass = next;
  for (const window of windows) if (!window.isDestroyed()) dress(window);
  await saveOptions().catch(() => { console.warn('Could not save the look of the window.'); });
});
function createWindow(placement = 'primary', bounds = positions.get(placement)) {
  const window = new BrowserWindow({
    title: 'cosyncing', ...fit(bounds),
    ...(process.platform === 'win32' ? { icon: themeIcon(), titleBarStyle: 'hidden', titleBarOverlay: overlay(), ...(glass ? { backgroundMaterial: 'acrylic' } : {}) } :
      process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', ...(glass ? { vibrancy: 'sidebar' } : {}) } : {}),
    minWidth: 480, minHeight: 420, backgroundColor: backdrop(), autoHideMenuBar: true,
    webPreferences: { additionalArguments: ['--workspace-id=' + placement, '--app-version=' + app.getVersion(), ...(canSeeThrough ? ['--glass'] : [])], preload: join(resources, 'preload.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false, zoomFactor: zoom },
  });
  windows.add(window);
  byId.set(placement, window);
  recordPosition(placement, window);
  const page = window.webContents;
  page.once('did-finish-load', () => loaded.resolve());
  const { id } = page;
  window.webContents.setWindowOpenHandler(({ url, disposition }) => {
    if (/^https?:\/\//i.test(url) && url.length <= 2048) {
      const link = new URL(url);
      // Ctrl or Cmd says it is meant. A plain click can be a slip, so it asks.
      if (!link.username && !link.password) {
        if (disposition === 'background-tab') void shell.openExternal(link.href).catch(() => {});
        else void dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Open in browser'],
          defaultId: 0, cancelId: 0, message: 'Open ' + link.host + ' in your browser?', detail: link.href })
          .then(result => result.response === 1 ? shell.openExternal(link.href) : undefined)
          .catch(() => {});
      }
    }
    return { action: 'deny' };
  });
  // The page may reload itself. It never leaves this file.
  window.webContents.on('will-navigate', event => { if (!trusted(event.url)) event.preventDefault(); });
  window.webContents.on('context-menu', (_event, context) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (context.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' });
    if (context.isEditable || context.selectionText) items.push({ role: 'copy' });
    if (context.isEditable) items.push({ role: 'paste' }, { role: 'selectAll' });
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.alt || !(input.control || input.meta)) return;
    const to = ['+', '='].includes(input.key) ? 'in' : input.key === '-' ? 'out' : input.key === '0' ? 1 : undefined;
    if (to) { event.preventDefault(); setZoom(to, page); }
  });
  let turned = 0;
  window.webContents.on('zoom-changed', (_event, direction) => {
    // Electron can report one step of the wheel twice.
    if (Date.now() - turned < 30) return;
    turned = Date.now();
    setZoom(direction, page);
  });
  const cancelWait = () => waits.get(id)?.cancel();
  function release() {
    // The window no longer has its page once it is closed.
    previews.delete(page);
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
    if ((!staying && installer.current?.state !== 'running') || windows.size > 1) return;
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
  void window.loadURL(pathToFileURL(index).href).catch(error => {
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
// Register inactive tabs too. Switching servers leaves their ownership intact.
ipcMain.handle('tabs', (event, server: string, tabs: [string, string][]) => {
  const window = senderWindow(event);
  if (!saved.has(server) && !temporary.has(server) || !Array.isArray(tabs) ||
      !tabs.every(([key, pane]) => validPane(pane) && sessionRef(key))) throw Error('Invalid tabs.');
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
  if (!validPane(tab.source)) return false;
  if (pageOf(tab.key)) return saved.has(tab.server) || temporary.has(tab.server);
  if (!clients.has(tab.server) || !sessionRef(tab.key)) return false;
  const owner = owners.get(targetKey(tab.server, tab.key));
  return !owner || owner.window === source && owner.pane === tab.source;
}
function moveTab(source: BrowserWindow, tab: Tab, destination?: BrowserWindow, drop?: Drop, point?: Electron.Point, main = false) {
  if (!movable(source, tab) ||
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
  if (!pane || !validPane(pane) || !movable(source, tab)) {
    cancelMove(ticket);
    return false;
  }
  clearTimeout(move.timer);
  moves.delete(ticket);
  if (!pageOf(tab.key)) {
    const key = targetKey(tab.server, tab.key);
    const win = source.webContents.id;
    if (streams.get(win)?.get(tab.source)?.target === key) disconnect(win, tab.source);
    owners.set(key, { window: target, server: tab.server, pane });
  }
  send(source, { kind: 'remove', tab });
  focusWindow(target);
  return true;
});

let drag: { source: BrowserWindow; tab: Tab; ticket: string } | undefined;
ipcMain.handle('drag-tab', (event, tab: Tab, ticket: string) => {
  const source = senderWindow(event);
  if (movable(source, tab) && typeof ticket === 'string' && /^[a-f0-9-]{36}$/.test(ticket)) drag = { source, tab, ticket };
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
  // The Windows installer passes this on when its reader left the choice on.
  let requested = process.argv.includes('--set-up-server');
  let restored = false;
  function startRequested() {
    if (!restored || !requested) return;
    requested = false;
    void startInstall();
  }
  app.on('second-instance', (_event, args) => {
    if (windows.size || restored) reveal();
    if (args.includes('--set-up-server')) {
      requested = true;
      startRequested();
    }
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(async () => {
    // Let the workspace handle tab close and refresh.
    const menu: Electron.MenuItemConstructorOptions[] = [
      { role: 'editMenu' },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'togglefullscreen' },
        { label: 'Close window', accelerator: 'CmdOrCtrl+Shift+W', click: (_item, win) => win?.close() }] },
    ];
    if (process.platform === 'darwin') menu.unshift({ role: 'appMenu' });
    Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
    powerMonitor.on('resume', recheckStreams);
    // Copy buttons may write text. Reading the clipboard and all else stays closed,
    // and so does everything for documents shown inside the page.
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, { isMainFrame, requestingUrl }) =>
      callback(permission === 'clipboard-sanitized-write' && isMainFrame && trusted(requestingUrl) &&
        [...windows].some(w => w.webContents === contents)));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, answer) => answer({ cancel: true }));
    await restore();
    try {
      const options = JSON.parse(await readFile(optionsFile, 'utf8'));
      staying = canStay && options.staying !== false;
      if (zooms.includes(options.zoom)) zoom = options.zoom;
      told = options.told;
      glass = canSeeThrough && options.glass !== false;
      if (['light', 'dark'].includes(options.theme)) nativeTheme.themeSource = options.theme;
    } catch { /* Not chosen yet. */ }
    if (canStay) showTray();
    screen.on('display-removed', () => {
      for (const window of windows) if (!window.isMaximized()) window.setBounds(fit(window.getNormalBounds()));
    });
    if (positions.size) for (const key of positions.keys()) createWindow(key);
    else createWindow();
    if (app.isPackaged) {
      void introduce(join(resources, 'app.ico')).catch(() => { console.warn('Could not register for notifications.'); });
      // Not in the way of the first list of sessions.
      setTimeout(lookForRelease, 20000);
      setInterval(lookForRelease, 6 * 3600000).unref();
    }
    const checkInstaller = () => change(() => receive(preparePairing, savePairing));
    watchInstaller(checkInstaller);
    void checkInstaller().then(() => {
      restored = true;
      startRequested();
    });
    // Saved before it was known to be the same server. Reloading moves its
    // drafts and tabs over.
    void change(() => groupServers()).then(joined => {
      if (joined) reloadWindows();
    }, () => { console.warn('Could not compare saved servers.'); });
    app.on('activate', reveal);
  }).catch(() => { console.error('Could not open the desktop profile.'); app.quit(); });
}
