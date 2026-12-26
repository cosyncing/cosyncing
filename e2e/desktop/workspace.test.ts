import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { _electron } from 'playwright-core';
import { REPO_ROOT, startBroker } from '../harness/index.ts';
import { PiBridgeSession } from '../harness/fakes/pi-bridge-session.ts';
import { createOffer } from '../harness/pairing.ts';

test('sign in to a protected broker and move the session to its own sandboxed window', async () => {
  const broker = await startBroker({ name: 'workspace-electron', token: true, env: { COSYNCING_FS_REMOTE_ENABLED: '1' } });
  try {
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
      await first.getByLabel('Server address').fill(broker.url);
      await first.getByLabel('Access token').fill(broker.token!);
      await first.getByRole('button', { name: 'Connect', exact: true }).click();
      await first.getByRole('navigation').getByText('Review queue', { exact: true }).click();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      // Check the actual renderer global object. The test runtime can fold
      // a bare typeof require before Playwright serializes the function.
      expect(await first.evaluate(() => ['require', 'process', 'module', 'Buffer']
        .filter(name => Reflect.has(globalThis, name)))).toEqual([]);
      expect(await first.evaluate(() => Reflect.get(globalThis, 'workspace').isolated)).toBe(true);
      await first.getByTitle('Browse files').click();
      await first.getByRole('button', { name: 'example.html' }).click();
      const document = first.frameLocator('iframe[title="HTML preview"]').frameLocator('iframe');
      await document.getByRole('button', { name: 'Inspect context' }).click();
      await document.getByText('undefinedundefined', { exact: true }).waitFor();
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
      await second.getByLabel('Message', { exact: true }).fill('Continue on desktop');
      await first.getByRole('navigation').getByText(pi.title, { exact: true }).click();
      await first.getByText('This session is open in another window.', { exact: false }).waitFor();
      expect(await first.getByLabel('Message', { exact: true }).count()).toBe(0);
      await first.getByTitle('Close session', { exact: true }).click();
      await second.getByRole('button', { name: 'Send prompt' }).click();
      expect((await pi.commands()).find(c => c.kind === 'prompt')?.text).toBe('Continue on desktop');
      await first.getByRole('heading', { name: 'Overview' }).waitFor();
      const { qr } = await createOffer(pi.client, { clientLabel: 'Companion' });
      await first.getByTitle(broker.url, { exact: true }).click();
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
        console.error((await page.pageErrors()).map(e => e.message.slice(0, 200)),
          await page.locator('body').innerText({ timeout: 1000 }).then(s => s.slice(0, 500), () => 'Document unavailable'));
      }
      throw error;
    } finally { await app.close(); }
  } finally { await broker.stop(); }
});
