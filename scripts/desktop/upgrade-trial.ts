/** Install a published release as its reader would, update it, and open the app. Clean hosted machines only. */
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.env.GITHUB_ACTIONS !== 'true' && process.env.TRIAL_SESSION !== '1') throw Error('Hosted machines only.');
// A fresh computer gets the new release at once.
const fresh = process.env.TRIAL_MODE === 'fresh';
const from = fresh ? process.env.TRIAL_TO! : process.env.TRIAL_FROM!, to = process.env.TRIAL_TO || process.env.TRIAL_FROM!;
// The unpacked package, when there is no published release to update to yet.
const built = process.env.TRIAL_TO ? '' : resolve(process.env.TRIAL_BUILT ?? 'output/built');
const windows = process.platform === 'win32', mac = process.platform === 'darwin';
const results = resolve(process.env.TRIAL_RESULTS ?? 'output/upgrade-trial');
mkdirSync(results, { recursive: true });
const home = join(homedir(), '.cosyncing');
const place = windows ? join(process.env.LOCALAPPDATA!, 'cosyncing/client') : mac ? join(homedir(), 'Applications/Cosyncing.app') : join(home, 'client');
const program = windows ? join(place, 'cosyncing.exe') : mac ? join(place, 'Contents/MacOS/Cosyncing') : join(place, 'cosyncing');
// The hosted Mac has an old Homebrew openssl in front. Use the one of the system.
if (mac) process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin:' + process.env.PATH;
const release = (version: string) => `https://github.com/cosyncing/cosyncing/releases/download/broker-v${version}/`;
const shell = windows ? join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';

const steps: { step: string; ok: boolean; seen: unknown }[] = [];
function note(step: string, ok: boolean, seen: unknown = '') {
  steps.push({ step, ok, seen });
  console.log((ok ? 'ok   ' : 'FAIL ') + step + (seen === '' ? '' : '  ' + JSON.stringify(seen)));
  writeFileSync(join(results, 'summary.json'), JSON.stringify(steps, null, 1));
}
// Pairing answers never get here. Addresses with a key would be cut as well.
const clean = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/cosyncing:\S+|[A-Za-z0-9_+/=-]{40,}/g, '[cut]');
async function run(name: string, command: string[], input?: string) {
  const child = Bun.spawn(command, { stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe', env: process.env });
  const timer = setTimeout(() => child.kill(), 600_000);
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  clearTimeout(timer);
  if (name) writeFileSync(join(results, name + '.log'), clean(out + '\n--- errors\n' + err + '\n--- exit ' + code));
  return { code, out, err };
}
const cosy = (name: string, ...args: string[]) => run(name, windows
  ? [shell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command', `& '${join(home, 'bin/cosy.cmd')}' ${args.map(a => `'${a}'`).join(' ')}; exit $LASTEXITCODE`]
  : [existsSync(join(home, 'shell-bin/cosy')) ? join(home, 'shell-bin/cosy') : join(home, 'bin/cosy'), ...args]);
async function until<T>(what: string, look: () => T | Promise<T>, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let seen: unknown;
  for (;;) {
    try { const value = await look(); if (value) return value; } catch (error) { seen = error; }
    if (Date.now() > end) throw Error('No ' + what + ' after ' + seconds + ' s. ' + (seen ?? ''));
    await Bun.sleep(500);
  }
}
const receipt = () => Object.fromEntries(readFileSync(join(home, 'client-receipt'), 'utf8').trim().split(/\r?\n/).map(line => line.split(/=(.*)/s).slice(0, 2)));
const health = async () => (await (await fetch('http://127.0.0.1:7734/api/health', { signal: AbortSignal.timeout(5000) })).json()) as { version?: string; ok?: boolean };
async function picture(name: string) {
  const file = join(results, name + '.png');
  if (windows) await run('', [shell, '-NoProfile', '-Command', `Add-Type -AssemblyName System.Drawing,System.Windows.Forms; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=[Drawing.Bitmap]::new($s.Width,$s.Height); [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('${file}')`]);
  else await run('', mac ? ['screencapture', '-x', file] : ['import', '-window', 'root', file]);
}
async function install(version: string) {
  const name = windows ? 'install.ps1' : 'install.sh';
  const text = await (await fetch(release(version) + name)).text();
  const file = join(windows ? process.env.TEMP! : '/tmp', name);
  writeFileSync(file, text);
  return run('install-' + version, windows ? [shell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file] : [shell, file]);
}
function open(...args: string[]) {
  const child = spawn(program, args, { detached: true, stdio: 'ignore', env: process.env, windowsHide: false });
  child.on('error', error => note('the app starts', false, String(error)));
  child.unref();
  return child;
}
const running = async () => String((await run('', windows
  ? [shell, '-NoProfile', '-Command', `Get-Process cosyncing -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${place}*' } | ForEach-Object Id`]
  : ['pgrep', '-f', place])).out.split(/\r?\n/).filter(Boolean).length);
async function stop() {
  await run('', windows ? [shell, '-NoProfile', '-Command', `Get-Process cosyncing | Where-Object { $_.Path -like '${place}*' } | Stop-Process -Force`]
    : ['pkill', '-KILL', '-f', mac ? place + '/Contents/' : place]);
  await until('end of the app', async () => await running() === '0', 20);
}
// How the new app ends its first session: as a reader quits it, killed at once, or killed after a while.
const ending = process.env.TRIAL_END || 'quit';
async function end(view: Awaited<ReturnType<typeof page>>) {
  const state = join(windows ? process.env.APPDATA! : join(homedir(), '.config'), 'cosyncing-desktop', 'Local State');
  const key = () => existsSync(state) && readFileSync(state, 'utf8').includes('encrypted_key');
  const before = key();
  if (ending === 'hold') await Bun.sleep(20_000);
  if (ending === 'quit') {
    // A Mac app stays open without a window, so ask it to quit as the menu does.
    if (mac) await run('', ['osascript', '-e', 'quit app "Cosyncing"']);
    else await view.run("(async()=>{ await window.workspace.keepRunning?.(false); setTimeout(()=>window.close(), 200); })()");
    await until('normal end of the app', async () => await running() === '0', 30);
  } else await stop();
  view.close();
  note('app ended: ' + ending, true, { keyBefore: before, keyAfter: key() });
}
const connected = async (view: Awaited<ReturnType<typeof page>>) => {
  await view.run("[...document.querySelectorAll('button')].find(b=>b.innerText==='Done')?.click()");
  const text = await view.text();
  return /Your day, in sync/.test(text) && !/Reconnect to this server|Offline/.test(text);
};
// The file the installer leaves for the app it is about to open.
async function offer() {
  const { out } = await cosy('', 'pair', '--json', '--broker-url', 'http://127.0.0.1:7734');
  const { qr, brokerUrl, expiresAt } = JSON.parse(out);
  const file = join(home, 'client-pairing.json');
  writeFileSync(file + '.part', JSON.stringify({ schemaVersion: 1, qr, brokerUrl, expiresAt }), { mode: 0o600 });
  if (windows) await run('', ['icacls', file + '.part', '/inheritance:r', '/grant:r', process.env.USERNAME + ':F']);
  renameSync(file + '.part', file);
  return () => !readdirSync(home).some(name => name.startsWith('client-pairing.json'));
}
function previousServers() {
  const support = join(homedir(), 'Library/Application Support/com.cosyncing.client');
  for (const folder of [support, join(homedir(), 'Library/Containers/com.cosyncing.client/Data/Documents'), join(homedir(), 'Documents'), homedir()]) {
    const file = join(folder, 'cosyncing_client.sqlite');
    if (!existsSync(file)) continue;
    const db = new Database(file, { readonly: true });
    try { return (db.query('SELECT count(*) AS n FROM broker_profile_rows').get() as { n: number }).n; } catch { return 0; } finally { db.close(); }
  }
  return 0;
}
// The new app is asked through Chromium's own debugging port. Nothing in the package changes.
async function page() {
  const port = 9333;
  const target = await until('window of the new app', async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[])
    .find(t => t.type === 'page'), 60);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(ready => { socket.onopen = ready; });
  let count = 0;
  const waiting = new Map<number, (value: any) => void>();
  socket.onmessage = event => { const message = JSON.parse(String(event.data)); waiting.get(message.id)?.(message.result); };
  const send = (method: string, params = {}) => new Promise<any>(done => { waiting.set(++count, done); socket.send(JSON.stringify({ id: count, method, params })); });
  return {
    text: async () => (await send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true })).result.value as string,
    run: async (expression: string) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value,
    async shot(name: string) { writeFileSync(join(results, name + '.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64')); },
    close: () => socket.close(),
  };
}

// --- how sign-ins are kept -------------------------------------------------
const state = mac ? join(homedir(), 'Library/Application Support/cosyncing-desktop') : windows ? join(process.env.APPDATA!, 'cosyncing-desktop') : join(homedir(), '.config/cosyncing-desktop');
const sealed = () => (JSON.parse(readFileSync(join(state, 'servers.json'), 'utf8')) as { sealed?: string }[]).map(row => row.sealed ?? '');
const kinds = () => sealed().map(text => text.startsWith('mac1:') ? 'own key' : text ? 'system store' : 'none');
async function put(root: string) {
  rmSync(place, { recursive: true, force: true });
  if (mac) await run('', ['ditto', root, place]); else cpSync(root, place, { recursive: true });
}
const hash = async (path: string) => /CDHash=(\w+)/.exec((await run('', ['/usr/bin/codesign', '-dvvv', path])).err)?.[1];
// How many questions of the system are on screen.
const questions = async () => Number((await run('', ['osascript', '-e', 'tell application "System Events" to count windows of process "SecurityAgent"'])).out.trim() || 0);
async function opens(name: string, want = true) {
  open('--remote-debugging-port=9333');
  let asked = 0;
  const watch = mac ? setInterval(async () => { asked = Math.max(asked, await questions()); }, 1000) : undefined;
  if (mac && !want) {
    await Bun.sleep(8000);
    await picture(name + '-question');
    for (let i = 0, refused = 0; i < 8; i++) {
      const { code } = await run('', ['osascript', '-e', 'tell application "System Events" to tell process "SecurityAgent" to click button "Deny" of window 1']);
      if (code === 0) refused++; else if (refused) break;
      await Bun.sleep(2500);
    }
  }
  const view = await page();
  if (want) await until('connection', () => connected(view), 60).catch(() => 0);
  else await Bun.sleep(5000);
  clearInterval(watch);
  await view.shot(name); await picture(name + '-screen');
  note(name + (want ? ': connected' : ': opens without the sign-in'), await connected(view) === want, clean(await view.text()).slice(0, 120));
  if (mac) note(name + (want ? ': no question' : ': macOS asked'), want ? !asked : asked > 0, asked);
  note(name + ': kept as', true, kinds());
  return view;
}
async function signIns() {
  const root = join(built, readdirSync(built)[0]!);
  const made = await install(from);
  note('install ' + from, made.code === 0, made.code);
  const setup = await cosy('setup', 'setup', '--yes', '--accept-managed-runtime-ownership');
  note('server runs', (await until('server', health, 90)).ok === true, setup.code);
  const mode = process.env.TRIAL_MODE;
  if (mode === 'sign-in-allow') {
    // A keychain of our own, and an entry of the old kind that the named programs may read: what "Always Allow" leads to.
    const chain = join(homedir(), 'Library/Keychains/trial.keychain-db');
    const tool = (...args: string[]) => run('', ['/usr/bin/security', ...args]);
    await tool('create-keychain', '-p', 'test', chain); await tool('list-keychains', '-d', 'user', '-s', chain);
    await tool('default-keychain', '-d', 'user', '-s', chain); await tool('unlock-keychain', '-p', 'test', chain); await tool('set-keychain-settings', chain);
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64');
    for (const account of ['cosyncing', 'cosyncing Key']) await tool('add-generic-password', '-A', '-s', 'cosyncing Safe Storage', '-a', account, '-w', secret, chain);
    const allowed = ['apple-tool:', 'apple:', 'cdhash:' + await hash(place), 'cdhash:' + await hash(root)].join(',');
    const set = await tool('set-generic-password-partition-list', '-S', allowed, '-s', 'cosyncing Safe Storage', '-k', 'test', chain);
    note('old entry may be read by both', set.code === 0, set.code);
  }
  if (mode === 'sign-in-fresh') await put(root);
  const paired = await offer();
  const began = Date.now();
  open('--remote-debugging-port=9333');
  let view = await page();
  await until('pairing', paired, 60).catch(error => note('app took the offer', false, String(error)));
  await until('paired server', () => view.run('window.workspace.list().then(l=>l.length)'), 30).catch(() => 0);
  note('first sign-in saved', kinds().length === 1, { seconds: Math.round((Date.now() - began) / 1000), kept: kinds() });
  if (mode !== 'sign-in-fresh') await Bun.sleep(15_000);
  await end(view);
  if (mode !== 'sign-in-fresh') await put(root);
  const before = sealed()[0];
  view = await opens('1-new-app', mode !== 'sign-in-deny');
  if (mode === 'sign-in-deny') note('refusing changed nothing', sealed()[0] === before);
  else if (mac) note('sign-in has our own key now', kinds()[0] === 'own key', kinds());
  await end(view);
  if (mac && mode !== 'sign-in-deny') {
    if (mode === 'sign-in-allow') for (let i = 0; i < 2; i++) await run('', ['/usr/bin/security', 'delete-generic-password', '-s', 'cosyncing Safe Storage']);
    // The next version: another program to macOS.
    const first = await hash(place);
    writeFileSync(join(place, 'Contents/Resources/README.md'), 'The next version.\n');
    const signed = await run('', ['/usr/bin/codesign', '--force', '--deep', '--sign', '-', place]);
    note('another program to macOS', signed.code === 0 && first !== await hash(place), { code: signed.code });
  }
  if (mode !== 'sign-in-deny') {
    view = await opens('2-next-version');
    await end(view);
    view = await opens('3-reopened');
    view.close();
  }
  await stop();
}

try {
  if (process.env.TRIAL_MODE?.startsWith('sign-in')) {
    await signIns();
    process.exit(steps.every(s => s.ok) ? 0 : 1);
  }
  const manifest = release(to) + 'release-manifest.json';
  const electron = !!built || Number(to.split('.')[1]) >= 17;

  let made = await install(from);
  note('install ' + from, made.code === 0 && receipt().version === from, { exit: made.code, app: receipt().version });
  const setup = await cosy('setup', 'setup', '--yes', '--accept-managed-runtime-ownership');
  note('server runs', (await until('server', health, 90)).ok === true, { exit: setup.code, version: (await health()).version });

  if (fresh) {
    const paired = await offer();
    open('--remote-debugging-port=9333');
    let view = await page();
    await until('pairing of the new app', paired, 60).catch(error => note('new app took the offer', false, String(error)));
    await until('paired server', () => view.run('window.workspace.list().then(l=>l.length)'), 30).catch(() => 0);
    await Bun.sleep(3000);
    await view.shot('1-first-start'); await picture('1-first-screen');
    note('new app is paired at the first start', ((await view.run('window.workspace.list().then(l=>l.length)')) as number) === 1, clean(await view.text()).slice(0, 200));
    await end(view);
    open('--remote-debugging-port=9333');
    view = await page();
    await until('connection', () => connected(view), 40).catch(() => 0);
    await view.shot('2-reopened');
    note('new app opens again, connected', await connected(view));
    const about = await view.run(`(async()=>[window.workspace.release.version, await window.workspace.release.check().catch(String)])()`);
    note('new app knows its version', (about as unknown[])?.[0] === to, about);
    view.close();
    await stop();
    process.exit(steps.every(s => s.ok) ? 0 : 1);
  }
  if (Number(from.split('.')[1]) >= 17) {
    // The installed app is already the new one: it must keep its server, sign-in and settings.
    const paired = await offer();
    open('--remote-debugging-port=9333');
    let view = await page();
    await until('pairing of the installed app', paired, 60).catch(error => note('installed app took the offer', false, String(error)));
    await until('connection', () => connected(view), 60).catch(() => 0);
    const servers = `(async()=>(await window.workspace.list()).map(a=>[a.name,a.origin,!!a.needsSignIn]))()`;
    await view.run("localStorage.setItem('upgrade-trial','kept')");
    const before = await view.run(servers);
    await view.shot('1-installed-app');
    note('app ' + from + ' is paired and connected', await connected(view), before);
    if (!built) {
      const refused = await cosy('update-while-open', 'update', '--yes', '--manifest', manifest);
      note('update leaves an open app alone', receipt().version === from && /running/i.test(refused.out + refused.err), { exit: refused.code, app: receipt().version, server: (await health().catch(() => ({ version: 'down' }))).version });
    }
    // Chromium writes the key for sign-ins a while after the first one was saved.
    await Bun.sleep(15_000);
    await end(view);
    if (built) {
      rmSync(place, { recursive: true, force: true });
      const root = join(built, readdirSync(built)[0]!);
      if (mac) await run('place', ['ditto', root, place]);
      else cpSync(root, place, { recursive: true });
      note('new package in place', existsSync(program));
    } else {
      const updated = await cosy('update', 'update', '--yes', '--manifest', manifest);
      await until('server', health, 90);
      note('update to ' + to, updated.code === 0 && receipt().version === to && (await health()).version === to, { exit: updated.code, app: receipt().version, server: (await health()).version });
    }
    for (const name of ['2-updated-app', '3-reopened']) {
      open('--remote-debugging-port=9333');
      if (mac) {
        // An app without an Apple certificate is a new program to macOS after each update, so it asks for the
        // login password before the app may read its sign-in. Nothing is entered here: the question is refused.
        await Bun.sleep(8000);
        await picture(name + '-question');
        let refused = 0;
        for (let i = 0; i < 6; i++) {
          const { code, err } = await run('', ['osascript', '-e', 'tell application "System Events" to tell process "SecurityAgent" to click button "Deny" of window 1']);
          if (code === 0) refused++;
          else if (refused) break;
          else writeFileSync(join(results, name + '-deny.log'), clean(err));
          await Bun.sleep(2500);
        }
        note(name + ': macOS asked, refused', refused > 0, refused);
        view = await page();
        await Bun.sleep(6000);
        await view.shot(name); await picture(name + '-screen');
        const listed = await view.run(servers) as unknown[][];
        note(name + ': opens without the sign-in, server kept', listed?.length === 1 && listed[0]![1] === (before as unknown[][])[0]![1], { listed, text: clean(await view.text()).slice(0, 300) });
        note(name + ': settings kept', (await view.run("localStorage.getItem('upgrade-trial')")) === 'kept');
        const about = await view.run('window.workspace.release.version');
        note(name + ': version', about === (process.env.TRIAL_PLACED || to), about);
        await end(view);
        continue;
      }
      view = await page();
      const began = Date.now();
      await until('connection', () => connected(view), 60).catch(() => 0);
      const waited = Math.round((Date.now() - began) / 1000);
      // The whole screen as well: a question of the system is not part of the page.
      await view.shot(name); await picture(name + '-screen');
      writeFileSync(join(results, name + '.txt'), clean(await view.text()));
      note(name + ': connected', await connected(view), { waited, text: clean(await view.text()).slice(0, 160) });
      const after = await view.run(servers);
      note(name + ': same server and sign-in', JSON.stringify(after) === JSON.stringify(before), after);
      note(name + ': settings kept', (await view.run("localStorage.getItem('upgrade-trial')")) === 'kept');
      const about = await view.run('window.workspace.release.version');
      note(name + ': version', about === (process.env.TRIAL_PLACED || to), about);
      await end(view);
    }
    process.exit(steps.every(s => s.ok) ? 0 : 1);
  }
  const taken = await offer();
  open();
  await until('pairing of the previous app', taken, 60).catch(error => note('previous app took the offer', false, String(error)));
  const servers = await until('server in the previous app', previousServers, 30).catch(() => 0);
  note('previous app has a server', servers > 0, servers);
  await picture('1-previous-app');

  if (built) {
    await stop();
    rmSync(place, { recursive: true, force: true });
    const root = join(built, readdirSync(built)[0]!);
    if (mac) await run('place', ['ditto', root, place]);
    else cpSync(root, place, { recursive: true });
    note('built package in place', existsSync(program));
  } else {
    const refused = await cosy('update-while-open', 'update', '--yes', '--manifest', manifest);
    note('update leaves an open app alone', receipt().version === from && /running/i.test(refused.out + refused.err), { exit: refused.code, app: receipt().version, server: (await health().catch(() => ({ version: 'down' }))).version });
    await stop();

    const updated = await cosy('update', 'update', '--yes', '--manifest', manifest);
    await until('server', health, 90);
    note('update to ' + to, updated.code === 0 && receipt().version === to && (await health()).version === to, { exit: updated.code, app: receipt().version, server: (await health()).version });
  }
  if (!electron) { open(); await Bun.sleep(8000); note('app runs after the update', await running() !== '0', await running()); await picture('2-updated-app'); await stop(); }
  else {
    open('--remote-debugging-port=9333');
    let view = await page();
    await until('first screen', async () => (await view.text()).length > 40, 60);
    const began = Date.now();
    if (!mac) await until('imported server', () => view.run('window.workspace.list().then(l=>l.length)'), 60).catch(() => 0);
    else await Bun.sleep(8000);
    const waited = Math.round((Date.now() - began) / 1000);
    await view.shot('2-new-app');
    const text = await view.text();
    const imported = await view.run(`(async()=>(await window.workspace.list()).map(a=>[a.name,a.origin,!!a.needsSignIn]))()`) as unknown[];
    writeFileSync(join(results, 'new-app.txt'), clean(text));
    // On a Mac the reader chooses to bring servers over, because the system asks for each sign-in.
    note('new app opens with the server of the previous one', mac ? /previous app/i.test(text) : imported.length === 1, { waited, imported, text: clean(text).slice(0, 160) });
    if (mac) {
      const press = (words: string) => view.run(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>new RegExp(${JSON.stringify(words)},'i').test(b.innerText));b?.click();return b?.innerText})()`);
      const pressed = [await press('previous app')];
      await Bun.sleep(6000); await view.shot('2b-continue'); await picture('2b-screen');
      pressed.push(await press('^(bring|import|continue|add)'));
      await Bun.sleep(8000); await view.shot('2c-continue'); await picture('2c-screen');
      note('servers brought over on the Mac', ((await view.run('window.workspace.list().then(l=>l.length)')) as number) === 1, { pressed, text: clean(await view.text()).slice(0, 300) });
    }
    const about = await view.run(`(async()=>[window.workspace.release.version, await window.workspace.release.check().catch(String)])()`);
    note('new app knows its version', (about as unknown[])?.[0] === (process.env.TRIAL_PLACED || to), about);
    if (!built) {
      const twice = await cosy('update-again', 'update', '--yes', '--manifest', manifest);
      note('nothing to update with the new app open', receipt().version === to, { exit: twice.code, running: await running() });
    }
    if (mac) { view.close(); await stop(); } else await end(view);
    open('--remote-debugging-port=9333');
    view = await page();
    const again = Date.now();
    if (!mac) await until('connection', () => connected(view), 40).catch(() => 0);
    const opened = Math.round((Date.now() - again) / 1000);
    await view.shot('3-reopened');
    note('new app opens again', mac ? /previous app/i.test(await view.text()) : await connected(view), { opened });
    view.close();
    await stop();
  }
} catch (error) {
  note('trial', false, clean(String(error)));
  await picture('9-failed').catch(() => {});
}
for (const name of ['broker.log']) {
  const file = join(home, 'logs', name);
  if (existsSync(file) && statSync(file).size < 5e6) writeFileSync(join(results, name), clean(readFileSync(file, 'utf8')).slice(-60_000));
}
process.exit(steps.every(s => s.ok) ? 0 : 1);
