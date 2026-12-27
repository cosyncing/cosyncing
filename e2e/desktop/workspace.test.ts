import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { createConnection, createServer, type Socket } from 'node:net';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { _electron } from 'playwright-core';
import { REPO_ROOT, eventually, startBroker } from '../harness/index.ts';
import { installFakeClaudeCli, promptTexts, type FakeClaudeCli } from '../harness/fakes/claude-cli.ts';
import { PiBridgeSession } from '../harness/fakes/pi-bridge-session.ts';
import { createOffer } from '../harness/pairing.ts';

// Two real addresses for one broker. Closing the first path simulates leaving a network.
async function relay(port: number) {
  const sockets = new Set<Socket>();
  const server = createServer(client => {
    const upstream = createConnection(port, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing relay port.');
  return {
    origin: 'http://127.0.0.1:' + address.port,
    close() {
      if (server.listening) server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

test('sign in to a protected broker and move the session to its own sandboxed window', async () => {
  let claude!: FakeClaudeCli;
  const broker = await startBroker({
    name: 'workspace-electron', token: true,
    setup: paths => { claude = installFakeClaudeCli(paths.bin); },
    env: () => ({ COSYNCING_FS_REMOTE_ENABLED: '1', COSYNCING_CLAUDE_BIN: claude.path }),
  });
  let relayPath: Awaited<ReturnType<typeof relay>> | undefined;
  try {
    const primary = relayPath = await relay(broker.port);
    const configuration = (await broker.client().get('/api/connection/configuration')).body;
    expect((await broker.client().post('/api/connection/configuration', {
      ...configuration, advertisedOrigins: [primary.origin, broker.url],
    })).status).toBe(200);
    const pi = await PiBridgeSession.open(broker.client(), broker.paths.root, 'queue', { title: 'Review queue',
      history: [{ t: 'user', key: 'first', text: 'Inspect the queue' }] });
    await pi.client.waitForSession(s => s.id === pi.id && s.title === pi.title);
    const downloads = join(broker.paths.root, 'downloads');
    mkdirSync(downloads);
    writeFileSync(join(downloads, '记录.txt'), 'Keep the earlier copy');
    writeFileSync(join(pi.cwd, '记录.txt'), 'Review the queue');
    writeFileSync(join(pi.cwd, 'example.html'),
      '<button onclick="this.textContent=typeof window.workspace + typeof window.require">Inspect context</button>');
    const runtime = join(REPO_ROOT, 'apps/desktop/node_modules/electron/dist', process.platform === 'win32' ?
      'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
    const app = await _electron.launch({
      executablePath: runtime, args: ['--disable-gpu', '--lang=en-US', join(REPO_ROOT, 'apps/desktop')],
      env: { ...process.env, HOME: broker.paths.home, XDG_CONFIG_HOME: join(broker.paths.home, 'config'),
        APPDATA: join(broker.paths.home, 'roaming'), LOCALAPPDATA: join(broker.paths.home, 'local') },
      timeout: 20000,
    });
    try {
      const first = await app.firstWindow({ timeout: 12000 });
      await app.evaluate(({ app }, path) => app.setPath('downloads', path), downloads);
      first.setDefaultTimeout(12000);
      await first.getByLabel('Server address').fill(primary.origin);
      await first.getByLabel('Access token').fill(broker.token!);
      await first.getByRole('button', { name: 'Connect', exact: true }).click();
      await first.getByTitle(primary.origin).click();
      await first.getByRole('button', { name: 'Connection routes' }).click();
      await first.getByRole('button', { name: 'Verify original server' }).click();
      await first.getByLabel('I verified this key with the server owner').check();
      const alternate = first.getByLabel('Alternate address');
      const submit = first.getByRole('button', { name: 'Verify and add' });
      const credentials: boolean[] = [];
      const foreign = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
        credentials.push(request.headers.has('x-cosyncing-token') || request.headers.has('x-cosyncing-peer-token'));
        return Response.json({ version: 1, identityPublicKey: 'foreign' });
      } });
      try {
        await alternate.fill('http://127.0.0.1:' + foreign.port);
        await submit.click();
        await first.getByText('Server identity mismatch.', { exact: true }).waitFor();
        expect(credentials).toEqual([false]);
      } finally { foreign.stop(true); }
      await alternate.fill(broker.url);
      await submit.click();
      const secondary = first.locator('.routes > div').filter({ hasText: broker.url });
      await secondary.getByRole('button', { name: 'Use only this address' }).click();
      await secondary.getByText('Active address').waitFor();
      primary.close();
      await first.getByRole('button', { name: 'Automatic recovery' }).click();
      await first.getByRole('button', { name: 'Automatic recovery', pressed: true }).waitFor();
      await secondary.getByText('Active address').waitFor();
      await first.keyboard.press('Escape');
      const settings = join(broker.paths.root, 'appearance.sqlite');
      const db = new Database(settings);
      db.exec("CREATE TABLE app_setting_rows (key TEXT PRIMARY KEY, value TEXT); INSERT INTO app_setting_rows VALUES " +
        "('ui_theme_mode','dark'),('ui_text_scale','extraLarge'),('ui_locale','ja'),('other','ignored-data')");
      db.close();
      // Only supply the native file chooser result. The host opens the actual database.
      await app.evaluate(({ dialog }, file) => {
        const previous = dialog.showOpenDialog;
        Object.assign(dialog, { showOpenDialog: async () => {
          dialog.showOpenDialog = previous;
          return { canceled: false, filePaths: [file] };
        } });
      }, settings);
      await first.getByTitle('Settings', { exact: true }).click();
      await first.getByRole('button', { name: 'Import Flutter appearance' }).click();
      await first.getByLabel(/Language .*日本語/).uncheck();
      const appearance = first.getByRole('combobox', { name: 'Appearance' });
      expect(await appearance.inputValue()).toBe('system');
      await first.getByRole('button', { name: 'Apply selected settings' }).click();
      expect(await appearance.inputValue()).toBe('dark');
      expect(await first.getByRole('slider', { name: 'Text size' }).inputValue()).toBe('20');
      await first.getByRole('button', { name: 'Undo import' }).click();
      expect(await appearance.inputValue()).toBe('system');
      expect(await first.evaluate(() => JSON.stringify(localStorage).includes('ignored-data'))).toBe(false);
      if (process.platform === 'win32') {
        await first.getByRole('button', { name: 'Check dictation language' }).click();
        const discovery = first.locator('.page [role=status]').filter({ hasText: /speech/i });
        await discovery.waitFor();
        expect(await discovery.innerText()).toMatch(/^Speech language (not )?installed\.$/);
      }
      await first.getByRole('navigation').getByText('Review queue', { exact: true }).click();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      const prompt = first.getByLabel('Message', { exact: true });
      await prompt.pressSequentially('Timing probe');
      await prompt.fill('');
      await first.keyboard.press('Control+Shift+p');
      await first.getByRole('dialog').getByText('Diagnostics', { exact: true }).click();
      await first.locator('dl .bar').filter({ hasText: 'Input samples' }).locator('dd').filter({ hasText: /^[1-9]/ }).waitFor();
      const timing = await first.locator('.panel dl .bar').evaluateAll(rows => Object.fromEntries(rows.map(row =>
        [row.querySelector('dt')!.textContent, Number(row.querySelector('dd')!.textContent)])));
      console.log('Desktop interaction sample (GPU disabled)', process.platform, JSON.stringify(timing));
      expect(timing['Input samples']).toBeGreaterThan(0);
      await first.getByRole('button', { name: 'Close panel' }).click();
      // Check the actual renderer global object. The test runtime can fold
      // a bare typeof require before Playwright serializes the function.
      expect(await first.evaluate(() => ['require', 'process', 'module', 'Buffer']
        .filter(name => Reflect.has(globalThis, name)))).toEqual([]);
      expect(await first.evaluate(() => Reflect.get(globalThis, 'workspace').isolated)).toBe(true);
      await first.getByTitle('Browse files').click();
      await first.getByRole('button', { name: 'example.html' }).click();
      const preview = first.frameLocator('iframe[title="HTML preview"]').frameLocator('iframe');
      await preview.getByRole('button', { name: 'Inspect context' }).click();
      await preview.getByText('undefinedundefined', { exact: true }).waitFor();
      await first.getByRole('button', { name: 'Source', exact: true }).click();
      await first.locator('.files pre').filter({ hasText: 'typeof window.workspace' }).waitFor();
      await first.getByRole('button', { name: 'Up one folder' }).click();
      await first.getByRole('button', { name: '记录.txt' }).click();
      await first.getByRole('button', { name: 'Download', exact: true }).click();
      await first.getByText('Sent to downloads', { exact: true }).waitFor();
      expect(readFileSync(join(downloads, '记录.txt'), 'utf8')).toBe('Keep the earlier copy');
      expect(readFileSync(join(downloads, '记录 (1).txt'), 'utf8')).toBe('Review the queue');
      await first.getByRole('button', { name: 'Close panel' }).click();
      const other = app.waitForEvent('window', { timeout: 12000 });
      await first.getByTitle('Open in separate window').click();
      const second = await other;
      second.setDefaultTimeout(12000);
      await second.getByText('Inspect the queue', { exact: true }).waitFor();
      // The server compresses both messages. A lost one ends the connection and
      // comes back with the history, so also require that nothing reconnected.
      await pi.emit(...['Compare the queues', 'Report the totals'].map((text, i) =>
        ({ t: 'user', key: 'long-' + i, text: text + ' in detail.'.repeat(200) })));
      await second.getByText(/^Report the totals/).waitFor();
      await second.keyboard.press('Control+Shift+p');
      await second.getByRole('dialog').getByText('Diagnostics', { exact: true }).click();
      expect(await second.locator('.panel dl .bar').filter({ hasText: 'Reconnects' }).locator('dd').innerText()).toBe('0');
      await second.getByRole('button', { name: 'Close panel' }).click();
      await second.getByLabel('Message', { exact: true }).fill('Continue on desktop');
      await first.getByRole('navigation').getByText(pi.title, { exact: true }).click();
      await first.getByText('This session is open in another window.', { exact: false }).waitFor();
      expect(await first.getByLabel('Message', { exact: true }).count()).toBe(0);
      await first.getByTitle('Close session', { exact: true }).click();
      await second.getByRole('button', { name: 'Send prompt' }).click();
      expect((await pi.commands()).find(c => c.kind === 'prompt')?.text).toBe('Continue on desktop');
      await first.getByRole('heading', { name: 'Overview' }).waitFor();
      // Exercise creation through the recovered address while the Pi session
      // remains detached. A first message must stay a draft until confirmed.
      await first.getByTitle('New session', { exact: true }).click();
      const create = first.getByRole('dialog');
      await create.locator('select[name=tool]').selectOption('claude');
      await create.getByLabel('Project directory').fill(pi.cwd);
      await create.getByLabel('Session name').fill('Branch audit');
      const audit = 'Audit the release notes [fake:turn]';
      await create.getByLabel('First message', { exact: false }).fill(audit);
      await create.getByRole('button', { name: 'Create session' }).click();
      await first.locator('.toolbar').getByText('Branch audit', { exact: true }).waitFor();
      await first.waitForFunction(value => (document.getElementById('prompt') as HTMLTextAreaElement)?.value === value, audit);
      expect(claude.launches().flatMap(promptTexts)).not.toContain(audit);
      await first.getByRole('button', { name: 'Send prompt' }).click();
      const launch = await eventually(() => claude.launches().find(item => promptTexts(item).includes(audit)),
        { what: 'the selected Claude session receives the reviewed draft' });
      expect(promptTexts(launch)).toEqual([audit]);
      const { qr } = await createOffer(pi.client, { clientLabel: 'Companion' });
      await first.getByTitle(primary.origin, { exact: true }).click();
      await first.getByLabel('Server address').fill(broker.url);
      await first.getByLabel('Use a one-time pairing link').check();
      await first.getByLabel('Pairing link', { exact: true }).fill(qr);
      await first.getByRole('button', { name: 'Connect', exact: true }).click();
      await first.getByRole('dialog').waitFor({ state: 'hidden' });
      await first.getByRole('navigation').getByText(pi.title, { exact: true }).waitFor();
      const paired = await pi.client.get('/api/transport/peers');
      expect(paired.body.peers.some((p: { label?: string }) => p.label === 'Companion')).toBe(true);
      expect(await first.evaluate(() => JSON.stringify(localStorage).includes('cosyncing://pair'))).toBe(false);
    } catch (error) {
      console.error('Desktop windows', await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w: { webContents: { getURL(): string; isLoading(): boolean; isCrashed(): boolean } }) => ({ url: w.webContents.getURL().split('#')[0],
          loading: w.webContents.isLoading(), crashed: w.webContents.isCrashed() }))).catch(() => []));
      for (const page of app.windows()) {
        console.error((await page.pageErrors()).map(e => (e.stack || e.message).slice(0, 900)),
          await page.locator('body').innerText({ timeout: 1000 }).then(s => s.slice(0, 500), () => 'Document unavailable'));
      }
      throw error;
    } finally { await app.close(); }
  } finally { relayPath?.close(); await broker.stop(); }
});
