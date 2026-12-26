import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { _electron } from 'playwright-core';
import { REPO_ROOT, startBroker } from '../harness/index.ts';
import { PiBridgeSession } from '../harness/fakes/pi-bridge-driver.ts';

test('sign in to a protected broker and move the session to its own sandboxed window', async () => {
  const broker = await startBroker({ name: 'workspace-electron', token: true });
  try {
    const pi = await PiBridgeSession.open(broker.client(), { title: 'Review queue', cwd: broker.paths.home,
      hello: { history: [{ t: 'user', key: 'first', text: 'Inspect the queue' }] } });
    const runtime = join(REPO_ROOT, 'apps/desktop/node_modules/electron/dist/electron');
    const app = await _electron.launch({
      executablePath: runtime, args: [join(REPO_ROOT, 'apps/desktop')],
      env: { ...process.env, HOME: broker.paths.home, XDG_CONFIG_HOME: join(broker.paths.home, 'config') },
      timeout: 20000,
    });
    const first = await app.firstWindow();
    try {
      first.setDefaultTimeout(12000);
      await first.getByLabel('Server address').fill(broker.url);
      await first.getByLabel('Access token').fill(broker.token!);
      await first.getByRole('button', { name: 'Connect', exact: true }).click();
      await first.getByRole('navigation').getByText('Review queue', { exact: true }).click();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      expect(await first.evaluate(() => typeof require)).toBe('undefined');
      const other = app.waitForEvent('window', { timeout: 12000 });
      await first.getByTitle('Open in separate window').click();
      const second = await other;
      second.setDefaultTimeout(12000);
      await second.getByText('Inspect the queue', { exact: true }).waitFor();
      await second.getByLabel('Message', { exact: true }).fill('Continue on desktop');
      await second.getByRole('button', { name: 'Send prompt' }).click();
      expect((await pi.nextCommand(c => c.kind === 'prompt')).text).toBe('Continue on desktop');
      await first.getByRole('heading', { name: 'Overview' }).waitFor();
    } catch (error) {
      console.error('Desktop workspace', (await first.locator('body').innerText()).slice(0, 500),
        await first.evaluate(() => typeof (window as any).workspace),
        (await first.pageErrors()).map(e => e.message.slice(0, 200)));
      throw error;
    } finally { await app.close(); }
  } finally { await broker.stop(); }
});
