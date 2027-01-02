import { test, expect } from 'bun:test';
import { dirname, join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConnection, createServer, type Socket } from 'node:net';
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { REPO_ROOT, eventually, startBroker, type Broker } from '../harness/index.ts';
import { FakeOpenCodeServe } from '../adapters/kits/fakes/opencode-serve.ts';
import { codexUser, writeRollout } from '../harness/fakes/codex-rollout.ts';
import { installFakeClaudeCli, promptTexts, type FakeClaudeCli } from '../harness/fakes/claude-cli.ts';
import { readFiles, writeReaderFiles } from '../harness/file-reader.ts';
import { PiBridgeSession } from '../harness/fakes/pi-bridge-session.ts';
import { activeTimeFixture, insightsFixture } from '../../packages/typescript/broker/test/fixtures/tokdash-report-fixtures.ts';
import { quotaBucket, quotaProvider, quotaState, startFakeTokdash } from '../harness/fakes/tokdash.ts';
import { seedBackgroundWork } from '../adapters/kits/fakes/claude-background-work.ts';
import { atomicWriteJsonOwnerOnly, atomicWriteOwnerOnly } from '../../packages/typescript/broker/src/security/secure-files.ts';
import { createOffer } from '../harness/pairing.ts';
import { OpencodeStore } from '../adapters/kits/fakes/opencode-cli.ts';

function seedSessions(root: string) {
  const dir = join(root, 'opencode-data');
  new OpencodeStore(dir, 'sqlite').close();
  const db = new Database(join(dir, 'opencode.db'));
  try {
    db.query(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<3000)
      INSERT INTO session (id,directory,title,time_created,time_updated)
      SELECT 'ses_'||i, ?1, CASE WHEN i=3000 THEN 'Archived investigation' ELSE 'Backlog '||i END,
        ?2, ?2 + CASE WHEN i=3000 THEN 0 ELSE 29*86400000-i END FROM n`)
      .run(root, Date.now() - 30 * 86400000);
  } finally { db.close(); }
}

const bytesPerTick = 24 * 1024;
const tickMs = 100;

// Drop bytes without sending a FIN or RST, including on existing keep-alive sockets.
async function relay(port: number) {
  const sockets = new Set<Socket>();
  const sessions = new Set<Socket>();
  const stale = new WeakSet<Socket>();
  const unanswered = new WeakSet<Socket>();
  let attachments = 0;
  let fresh = 0;
  let checks = 0;
  const lists: { window: string | null; conditional: boolean; status?: number }[] = [];
  let throttle: { delivered: number; atPing?: number } | undefined;
  let slow: { release: (() => void)[]; refreshes: number; downloads: number } | undefined;
  let state: 'online' | 'silent' | 'offline' = 'online';
  let ignored = 0;
  let proofs = 0;
  let held: (() => void)[] | undefined;
  const server = createServer(client => {
    if (state === 'offline') { client.destroy(); return; }
    const upstream = createConnection(port, '127.0.0.1');
    let download = false;
    let used = false;
    let tail: Buffer | undefined;
    let response: typeof lists[number] | undefined;
    let paced: typeof throttle;
    let queue = Buffer.alloc(0);
    client.on('close', () => sessions.delete(client));
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.on('data', chunk => {
      if (state === 'silent' || stale.has(client)) { ignored++; return; }
      const request = chunk.toString('ascii', 0, 256);
      if (request.startsWith('GET /api/sessions?')) {
        const url = new URL(request.split(' ')[1]!, 'http://localhost');
        response = { window: url.searchParams.get('window'), conditional: /\r\nif-none-match:/i.test(chunk.toString()) };
        lists.push(response);
      }
      if (paced && chunk[0] === 0x89) paced.atPing ??= paced.delivered;
      if (request.startsWith('POST /api/connection/identity-proof')) proofs++;
      if (request.startsWith('HEAD /api/health ')) checks++;
      if (request.startsWith('GET /api/sessions/') && request.includes('/stream?')) {
        sessions.add(client);
        attachments++;
        if (!used) fresh++;
        if (throttle) {
          const transfer = paced = throttle;
          throttle = undefined;
          // Pace the wire, including any pong queued behind the history frame.
          const tick = setInterval(() => {
            if (!queue.length) return;
            const slice = queue.subarray(0, bytesPerTick);
            client.write(slice);
            transfer.delivered += slice.length;
            queue = queue.subarray(slice.length);
          }, tickMs);
          client.on('close', () => clearInterval(tick));
        }
      }
      used = true;
      if (slow) {
        if (request.startsWith('GET /api/broker/health ')) return;
        if (request.startsWith('GET /api/sessions?') && request.includes('refresh=1')) {
          slow.refreshes++;
          slow.release.push(() => upstream.write(chunk));
          return;
        }
        if (request.startsWith('GET /api/sessions/') && request.includes('/fs/download?')) {
          download = true;
          slow.downloads++;
          slow.release.push(() => { download = false; if (tail) client.write(tail); });
        }
      }
      if (held) held.push(() => upstream.write(chunk));
      else upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      if (state !== 'online' || stale.has(client) || unanswered.has(client)) return;
      if (response) {
        response.status = Number(chunk.toString('ascii', 0, 16).split(' ')[1]);
        response = undefined;
      }
      if (paced) { queue = Buffer.concat([queue, Buffer.from(chunk)]); return; }
      if (!download) { client.write(chunk); return; }
      // Let the desktop start writing the file, withholding its last byte.
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (tail) client.write(tail);
      client.write(bytes.subarray(0, -1));
      tail = bytes.subarray(-1);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing relay port.');
  return {
    origin: 'http://127.0.0.1:' + address.port,
    lists,
    throttleNextStream() { throttle = { delivered: 0 }; return throttle; },
    get ignored() { return ignored; },
    get proofs() { return proofs; },
    get attachments() { return attachments; },
    // Streams that opened a connection of their own.
    get fresh() { return fresh; },
    get checks() { return checks; },
    stallStreams() {
      expect(sessions.size).toBeGreaterThan(0);
      for (const socket of sessions) stale.add(socket);
    },
    loseAnswers() { for (const socket of sessions) unanswered.add(socket); },
    dropStreams() { for (const socket of sessions) socket.destroy(); },
    slowResponses() { return slow = { release: [], refreshes: 0, downloads: 0 }; },
    releaseResponses() { slow?.release.forEach(release => release()); slow = undefined; },
    hold() { held = []; },
    resume() { held?.forEach(write => write()); held = undefined; },
    silent() { state = 'silent'; },
    offline() { state = 'offline'; for (const socket of sockets) socket.destroy(); },
    online() { state = 'online'; },
    close() {
      if (server.listening) server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

const palette = async (page: Page, name: string) => {
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('dialog').getByText(name, { exact: true }).click();
};
const drives = /Synced|Driving/;
// The box is disabled until the system says whether it can store a credential,
// and that answer sets it. Read its state only after that.
const forget = (page: Page) => page.locator('input[name=remember]:enabled').uncheck();

async function desktop(broker: Broker, origin: string | undefined, run: (app: ElectronApplication, first: Page) => Promise<void>) {
  const downloads = join(broker.paths.root, 'downloads');
  mkdirSync(downloads, { recursive: true });
  const runtime = join(REPO_ROOT, 'apps/desktop/node_modules/electron/dist', process.platform === 'win32' ?
    'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  const app = await _electron.launch({
    executablePath: runtime, args: ['--disable-gpu', '--lang=en-US', join(REPO_ROOT, 'apps/desktop')],
    env: { ...process.env, COSYNCING_HOME: join(broker.paths.root, 'desktop-server'),
      COSYNCING_TEST_INSTALLER: join(broker.paths.root, 'desktop-server'), HOME: broker.paths.home, XDG_CONFIG_HOME: join(broker.paths.home, 'config'),
      APPDATA: join(broker.paths.home, 'roaming'), LOCALAPPDATA: join(broker.paths.home, 'local') },
    timeout: 20000,
  });
  try {
    const first = await app.firstWindow({ timeout: 12000 });
    await app.evaluate(({ app }, path) => app.setPath('downloads', path), downloads);
    first.setDefaultTimeout(12000);
    if (origin) {
      await first.getByLabel('Server address').fill(origin);
      if (broker.token) {
        await first.getByLabel('Access token').fill(broker.token);
        await forget(first);
      } else await first.locator('input[name=remember]:enabled').check();
      await first.locator('form').getByRole('button', { name: 'Connect', exact: true }).click();
    }
    await run(app, first);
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
}

async function reviewQueue(broker: Broker, folded = false) {
  const pi = await PiBridgeSession.open(broker.client(), broker.paths.root, 'queue', { title: 'Review queue',
    history: [...Array.from({ length: folded ? 200 : 1000 }, (_, i) => [
      { t: 'user', key: 'previous-' + i, text: 'Review item ' + i + ' in the release queue. '.repeat(8) },
      // Some rounds fold many steps into one line. The scroll bar must not leap over those.
      ...(!folded ? [] : Array.from({ length: i % 20 ? 2 : 60 }, (_, step) => {
        const callId = i + '-' + step;
        return [{ t: 'tool-call', callId, name: 'read', args: { path: callId } },
          { t: 'tool-result', callId, name: 'read', result: 'Checked' }];
      }).flat()),
    ]).flat(), { t: 'user', key: 'first', text: 'Inspect the queue' }] });
  await pi.client.waitForSession(s => s.id === pi.id && s.title === pi.title);
  return pi;
}

test('browse a large workspace, restore old tabs and load a slow history on one stream', async () => {
  const broker = await startBroker({
    name: 'workspace-roster', token: true,
    setup: paths => seedSessions(paths.root),
    env: paths => ({ OPENCODE_DATA: join(paths.root, 'opencode-data') }),
  });
  const primary = await relay(broker.port).catch(async error => { await broker.stop(); throw error; });
  try {
    const pi = await reviewQueue(broker);
    const steps = await PiBridgeSession.open(pi.client, broker.paths.root, 'steps', {
      title: 'Review steps',
      history: Array.from({ length: 25 }, (_, turn) => [
        { t: 'user', key: 'request-' + turn, text: 'Review batch ' + turn },
        ...Array.from({ length: 45 }, (_, i) => {
          const callId = turn + '-' + i;
          return [{ t: 'tool-call', callId, name: 'read', args: { path: callId } },
            { t: 'tool-result', callId, name: 'read', result: 'Checked' }];
        }).flat(),
        { t: 'final', key: 'reply-' + turn, text: 'Checked batch ' + turn },
      ]).flat(),
    });
    // Two batches fit the bridge request limit. Three UTF-8 bytes per
    // character put 1.9 MB on the wire within the decoded history budget.
    const large = await PiBridgeSession.open(pi.client, broker.paths.root, 'long-history', { title: 'Long history' });
    for (let batch = 0; batch < 2; batch++) {
      await large.emit(...Array.from({ length: 48 }, (_, i) => ({
        t: 'user', key: 'history-' + batch + '-' + i, text: '检查记录'.repeat(1650),
      })));
    }
    await large.emit({ t: 'user', key: 'end', text: 'History arrived intact' });
    await large.client.get('/api/sessions?window=7d&refresh=1');
    await desktop(broker, primary.origin, async (app, first) => {
      const sidebar = first.locator('.roster');
      await sidebar.getByText('Backlog 0', { exact: true }).waitFor();
      await sidebar.evaluate(node => { node.scrollTop = node.scrollHeight; });
      await sidebar.getByText('Backlog 2999', { exact: true }).waitFor();
      const mounted = await sidebar.locator('.session').count();
      expect(mounted).toBeLessThan(60);
      await first.evaluate(() => window.dispatchEvent(new Event('focus')));
      await eventually(() => primary.lists.some(r => r.conditional && r.status === 304),
        { what: 'conditional seven-day refresh' });
      expect(primary.lists.every(r => r.window === '7d')).toBe(true);
      await sidebar.getByText('Backlog 2999', { exact: true }).waitFor();
      await sidebar.evaluate(node => { node.scrollTop = 0; });

      // Hold the first all-time scan. The recent match must still be usable,
      // and changing the query must reuse both pending and completed work.
      await palette(first, 'All servers');
      const search = first.getByLabel('Search all servers');
      const results = first.locator('.page');
      const recent = results.getByText(pi.title, { exact: true });
      const archive = 'Archived investigation';
      const old = results.getByText(archive, { exact: true });
      await recent.waitFor();
      const discovery = primary.slowResponses();
      try {
        await search.fill(pi.title);
        await eventually(() => discovery.refreshes > 0, { what: 'all servers history scan' });
        await recent.waitFor();
        expect(await results.locator('.session-entry').count()).toBe(1);
        await search.fill('');
        await results.getByText(large.title, { exact: true }).waitFor();
        await search.fill(archive);
        await recent.waitFor({ state: 'hidden' });
        expect(await old.count()).toBe(0);
      } finally { primary.releaseResponses(); }
      await old.waitFor();
      await search.fill('Backlog');
      await results.getByText('3,000 found').waitFor();
      const matches = results.locator('.session-entry');
      await matches.first().getByText('Backlog 0', { exact: true }).waitFor();
      expect(await matches.count()).toBe(6);
      await results.getByRole('button', { name: 'Show 44 more' }).click();
      await matches.getByText('Backlog 49', { exact: true }).waitFor();
      await search.fill('');
      await recent.waitFor();
      await search.fill(archive);
      await old.click();
      await first.locator('.tab.selected').getByText(archive, { exact: true }).waitFor();
      await first.locator('.tab').getByTitle('All servers', { exact: true }).click({ button: 'middle' });
      await sidebar.getByText(pi.title, { exact: true }).click();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      expect(primary.lists.filter(r => r.window === 'all')).toHaveLength(1);

      // Hold each request until the wheel has landed, including consecutive
      // pages requested by one gesture over a short run of folded steps.
      const transcript = first.locator('.transcript');
      async function wheelToStart(message: RegExp) {
        await transcript.focus();
        await transcript.hover();
        primary.hold();
        try {
          let pages = 0;
          while (!await transcript.locator('.start').count()) {
            if (!await first.locator('.earlier').count()) await first.mouse.wheel(0, -100000);
            await first.locator('.earlier').filter({ hasText: 'Loading…' }).waitFor();
            const anchor = await transcript.evaluate(el => {
              const view = el.getBoundingClientRect();
              const bubble = [...el.querySelectorAll('.bubble')].find(item => {
                const rect = item.getBoundingClientRect();
                return rect.top >= view.top && rect.bottom <= view.bottom;
              })!;
              return { text: bubble.textContent, y: bubble.getBoundingClientRect().top,
                index: bubble.closest('.row')!.getAttribute('data-index') };
            });
            primary.resume();
            primary.hold();
            await first.waitForFunction(({ text, index }) => [...document.querySelectorAll('.transcript .bubble')]
              .some(item => item.textContent === text && item.closest('.row')!.getAttribute('data-index') !== index), anchor);
            const y = await transcript.evaluate(async (el, text) => {
              await new Promise(requestAnimationFrame);
              return [...el.querySelectorAll('.bubble')].find(item => item.textContent === text)!.getBoundingClientRect().top;
            }, anchor.text);
            expect(Math.abs(y - anchor.y)).toBeLessThanOrEqual(2);
            expect(++pages).toBeLessThan(30);
          }
          expect(pages).toBeGreaterThan(5);
          await first.mouse.wheel(0, -100000);
          await first.waitForFunction(() => document.querySelector('.transcript')?.scrollTop === 0);
          await transcript.getByText(message).waitFor();
        } finally { primary.resume(); }
      }
      await wheelToStart(/^Review item 0 /);
      // The way back to the latest message floats. A row of its own would move
      // the page whenever the reader leaves the end.
      await first.locator('.tail').waitFor();
      expect(await transcript.evaluate(view => view.clientHeight === view.parentElement!.clientHeight)).toBe(true);
      await first.keyboard.press('Control+End');
      await transcript.getByText('Inspect the queue').waitFor();
      // The arrows go from one of your own messages to the next. One that is
      // too far away is read first, and it ends up at the top.
      const own = (n: number) => first.waitForFunction(n => {
        const view = document.querySelector('.transcript')!;
        const bubble = [...view.querySelectorAll('.mine .bubble')].find(b => b.textContent!.startsWith('Review item ' + n + ' '));
        return !!bubble && Math.abs(bubble.closest('.row')!.getBoundingClientRect().top - view.getBoundingClientRect().top - 16) <= 1;
      }, n);
      const last = await transcript.locator('.mine .bubble').evaluateAll(bubbles => {
        const top = document.querySelector('.transcript')!.getBoundingClientRect().top;
        return bubbles.filter(b => b.closest('.row')!.getBoundingClientRect().top < top + 8)
          .map(b => Number(/^Review item (\d+) /.exec(b.textContent!)?.[1])).at(-1)!;
      });
      const earlier = first.getByRole('button', { name: 'Previous user message', exact: true });
      const later = first.getByRole('button', { name: 'Next user message', exact: true });
      expect(await later.isDisabled()).toBe(true);
      await earlier.click();
      await own(last);
      await first.keyboard.press('Alt+ArrowUp');
      await own(last - 1);
      await later.click();
      await own(last);
      await first.locator('.tail').click();
      await transcript.getByText('Inspect the queue').waitFor();
      await first.locator('.tail').waitFor({ state: 'detached' });
      // The messages under the thumb change before the button is released.
      const track = first.locator('.history-bar');
      const bar = (await track.boundingBox())!;
      const thumb = (await track.locator('.bar-thumb').boundingBox())!;
      const x = bar.x + bar.width / 2;
      await first.mouse.move(x, thumb.y + thumb.height / 2);
      await first.mouse.down();
      await first.mouse.move(x, bar.y, { steps: 20 });
      await first.waitForFunction(() => document.querySelector('.transcript')?.scrollTop === 0);
      await transcript.getByText(/^Review item 0 /).waitFor();
      await first.mouse.move(x, bar.y + bar.height, { steps: 20 });
      await first.waitForFunction(() => {
        const el = document.querySelector('.transcript')!;
        return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
      });
      await transcript.getByText('Inspect the queue').waitFor();
      await first.mouse.up();
      await first.keyboard.press('Control+Home');
      await transcript.getByText(/^Review item 0 /).waitFor();
      await sidebar.getByText(steps.title, { exact: true }).click();
      await transcript.getByText('Checked batch 24').waitFor();
      await wheelToStart(/^Review batch 0$/);
      // The newest batches have been released. Find can still bring a
      // request back into the conversation and quote it in the draft.
      await first.keyboard.press('Control+f');
      await first.getByLabel('Search messages').fill('Review batch 22');
      await first.getByRole('dialog').getByText('Review batch 22', { exact: true }).click();
      const request = transcript.locator('article').filter({ hasText: 'Review batch 22' });
      await request.hover();
      await request.getByTitle('Quote').click();
      await first.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-prompt]')?.value.startsWith('> Review batch 22'));
      await first.getByLabel('Message', { exact: true }).fill('');
      // The focus is still in the sidebar after choosing a session there.
      await sidebar.getByText(steps.title, { exact: true }).click();
      await first.keyboard.press('Control+Home');
      await transcript.getByText('Review batch 0', { exact: true }).waitFor();
      // A session that was left a moment ago is still connected. It is there
      // at once, with its message box, even while the server cannot answer.
      const box = first.getByLabel('Message', { exact: true });
      const send = first.getByRole('button', { name: 'Send prompt', exact: true });
      const attached = primary.attachments;
      primary.hold();
      try {
        await first.locator('.tab').filter({ hasText: pi.title }).click();
        await box.fill('Look at item 12');
        await first.locator('.composer button.primary:enabled').waitFor();
        await first.locator('.tab').filter({ hasText: steps.title }).click();
        await first.locator('.tab.selected').getByText(steps.title, { exact: true }).waitFor();
      } finally { primary.resume(); }
      expect(primary.attachments).toBe(attached);
      primary.dropStreams();
      await eventually(() => primary.attachments > attached, { what: 'the session in view to reconnect' });
      await first.locator('.control').filter({ hasText: 'Updating' }).waitFor({ state: 'hidden' });
      // The other tab keeps its place even before a new attachment can answer.
      primary.hold();
      try {
        await first.locator('.tab.selected').getByTitle('Close session').click();
        await transcript.getByText(/^Review item 0 /).waitFor();
        // The session list already tells the state while the answer is missing.
        await first.locator('.control').filter({ hasText: /^(Idle|Working|Ready to review) · Updating$/ }).waitFor();
        await first.getByTitle('Session status').click();
        await first.locator('.status-panel .now').getByText('Updating', { exact: true }).waitFor();
        await first.getByTitle('Session status').click();
        expect(await first.locator('[data-decision], .live-band:visible').count()).toBe(0);
        // Writing can start before the session is current. Sending waits.
        expect(await box.inputValue()).toBe('Look at item 12');
        await box.fill('Look at item 13');
        expect(await send.isDisabled()).toBe(true);
      } finally { primary.resume(); }
      await first.locator('.control').filter({ hasText: 'Updating' }).waitFor({ state: 'hidden' });
      expect(await transcript.getByText(/^Review item 0 /).count()).toBe(1);
      await first.locator('.composer button.primary:enabled').waitFor();
      expect(await box.inputValue()).toBe('Look at item 13');

      // A lost connection ends the wait for the answer to a message. The box
      // is empty again once the conversation shows the message.
      await transcript.focus();
      await first.keyboard.press('Control+End');
      await transcript.getByText('Inspect the queue').waitFor();
      primary.loseAnswers();
      await box.fill('Start with item 40');
      await box.press('Control+Enter');
      expect((await pi.commands()).filter(c => c.kind === 'prompt').map(c => c.text)).toEqual(['Start with item 40']);
      await pi.emit({ t: 'user', key: 'item-40', text: 'Start with item 40' });
      primary.dropStreams();
      await transcript.getByText('Start with item 40', { exact: true }).waitFor();
      await first.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-prompt]')?.value === '');
      // One that was taken shows once, also when the connection was lost
      // between the answer and the message itself.
      await first.locator('.control').filter({ hasText: drives }).waitFor();
      await box.fill('And item 44');
      await box.press('Control+Enter');
      await first.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-prompt]')?.value === '');
      await transcript.getByText('Sending…', { exact: true }).waitFor();
      primary.loseAnswers();
      await pi.emit({ t: 'user', key: 'item-44', text: 'And item 44' });
      primary.dropStreams();
      await transcript.locator('.row').getByText('And item 44', { exact: true }).waitFor();
      await transcript.getByText('Sending…', { exact: true }).waitFor({ state: 'hidden' });
      expect(await transcript.getByText('And item 44').count()).toBe(1);
      // One that never arrived stays in the box.
      primary.hold();
      await box.fill('Then item 41');
      await box.press('Control+Enter');
      await first.waitForFunction(() => document.querySelector<HTMLButtonElement>('[title="Send prompt"]')?.disabled);
      primary.dropStreams();
      primary.resume();
      await first.locator('.control').filter({ hasText: 'Reconnecting' }).waitFor({ state: 'hidden' });
      await first.locator('.control').filter({ hasText: 'Updating' }).waitFor({ state: 'hidden' });
      expect(await box.inputValue()).toBe('Then item 41');
      await box.fill('');

      // Only the active session reconnects. Restore the other tab's name
      // from the layout without issuing another all-time request.
      await first.reload();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      const inactive = first.locator('.tab:not(.selected)').filter({ hasText: archive });
      await inactive.getByTitle('Close session').click();
      await first.locator('.tab.selected').getByTitle('Close session').click();
      await first.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
      expect(primary.lists.filter(r => r.window === 'all')).toHaveLength(1);
      const filter = first.getByLabel('Filter sessions', { exact: true });
      await filter.fill(archive);
      await sidebar.getByText(archive, { exact: true }).waitFor();
      expect(primary.lists.filter(r => r.window === 'all')).toHaveLength(2);
      await filter.fill('');
      const beforeHistory = primary.attachments;
      const paced = primary.throttleNextStream();
      await sidebar.getByText(large.title, { exact: true }).click();
      await eventually(() => paced.delivered > 65536, { what: 'partially delivered history' });
      await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('resume'); });
      await eventually(() => paced.atPing !== undefined, { what: 'ping during the history frame' });
      await first.locator('.transcript').getByText('History arrived intact', { exact: true }).waitFor({ timeout: 18000 });
      expect(primary.attachments).toBe(beforeHistory + 1);
      expect(paced.delivered).toBeGreaterThan(1800000);
      // More than four seconds of paced bytes followed the ping.
      expect(paced.delivered - paced.atPing!).toBeGreaterThan(4000 / tickMs * bytesPerTick);
      console.log('Desktop large workspace', process.platform, { mounted, ...paced });
      await first.getByTitle('Close session', { exact: true }).click();
      await first.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
    });
  } finally { primary.close(); await broker.stop(); }
});

test('All servers and the sidebar respect background and IDE settings without hiding pending input', async () => {
  const serve = new FakeOpenCodeServe({ record() {} });
  serve.start();
  try {
    const broker = await startBroker({
      name: 'workspace-visibility', token: true, env: { OPENCODE_URL: serve.url },
      setup: async paths => {
        const now = new Date().toISOString();
        for (const originator of ['codex_exec', 'codex_vscode'] as const) {
          writeRollout(paths.home, { day: now.slice(0, 10), originator, rows: [codexUser('Review ' + originator, now)] });
        }
        const common = { directory: paths.root, turns: 1 };
        serve.seed({ ...common, id: 'ses_parent', title: 'Review parent' });
        serve.seed({ ...common, id: 'ses_idle', title: 'Review child', parentID: 'ses_parent' });
        serve.seed({ ...common, id: 'ses_busy', title: 'Review decision', parentID: 'ses_parent' });
        const turn = await fetch(serve.url + '/session/ses_busy/prompt_async', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ parts: [{ type: 'text', text: '[[question]]' }] }),
        });
        expect(turn.status).toBe(204);
        await eventually(() => serve.pendingAsks().length === 1, { what: 'child waiting for an answer' });
      },
    });
    try {
      const rows = await broker.client().sessions({ refresh: true, window: '7d' });
      expect(rows.find(s => s.id === 'ses_busy')).toMatchObject({ origin: 'subagent', status: 'needs-input' });
      const exec = rows.find(s => s.origin === 'exec');
      const ide = rows.find(s => s.origin === 'vscode');
      expect(exec).toBeDefined();
      expect(ide).toBeDefined();
      await desktop(broker, broker.url, async (_, first) => {
        const sidebar = first.locator('.roster .session .truncate');
        const results = first.locator('.session-entry strong');
        async function check(background: boolean, showIde: boolean) {
          const expected = ['Review parent', 'Review decision'];
          if (background) expected.push(exec.title || exec.id);
          if (showIde) expected.push(ide.title || ide.id);
          expected.sort();
          await first.getByRole('navigation').getByTitle('Settings', { exact: true }).click();
          await first.getByRole('button', { name: 'Conversation', exact: true }).click();
          await first.getByLabel('Show background sessions').setChecked(background);
          await first.getByLabel('Show VS Code sessions').setChecked(showIde);
          await palette(first, 'All servers');
          const flat = background ? [...expected, 'Review child'].sort() : expected;
          await eventually(async () => await results.count() === flat.length, { what: 'sessions on the All servers page' });
          await results.filter({ hasText: 'Review decision' }).waitFor();
          expect((await sidebar.allTextContents()).sort()).toEqual(expected);
          expect((await results.allTextContents()).sort()).toEqual(flat);
        }
        await check(false, false);
        await check(true, false);
        await check(false, true);
        const parent = first.locator('.roster .session-line').filter({ hasText: 'Review parent' });
        const child = first.locator('.roster .child').filter({ hasText: 'Review child' });
        await first.locator('.roster .child').getByRole('img', { name: 'Needs input' }).waitFor();
        // OpenCode answers a subagent's question in its parent session.
        await parent.getByRole('img', { name: 'Needs input' }).waitFor();
        // The list shows who is at work until it is closed or opened by hand.
        const waiting = first.locator('.roster .child').filter({ hasText: 'Review decision' });
        await parent.getByRole('button', { name: 'Hide 2 linked sessions' }).click();
        await waiting.waitFor({ state: 'hidden' });
        await parent.getByRole('button', { name: 'Show 2 linked sessions' }).click();
        await child.waitFor();
        await waiting.waitFor();
        await parent.getByRole('button', { name: 'Hide 2 linked sessions' }).click();
        await child.waitFor({ state: 'hidden' });
        // A filter opens the list for the one at work, not for the one that is done. A name typed opens it for both.
        await first.getByTitle('Filters', { exact: true }).click();
        await first.getByRole('menuitem', { name: /^Last active/ }).click();
        await first.getByRole('menuitemradio', { name: 'Last 24 hours' }).click();
        await waiting.waitFor();
        expect(await child.count()).toBe(0);
        await first.getByLabel('Filter sessions').fill('review child');
        await child.waitFor();
        expect(await waiting.count()).toBe(0);
        await first.getByLabel('Filter sessions').fill('');
        await first.locator('.applied-filters button').click();
        await waiting.waitFor({ state: 'hidden' });
        await first.keyboard.press('Control+p');
        await first.getByRole('dialog').getByText('Review child', { exact: true }).click();
        await first.locator('.transcript').getByText('seeded answer 1').waitFor();
        await child.locator('[aria-current=true]').waitFor();
        serve.releaseAll();
        // The server notices an answer given in OpenCode when it next looks.
        await broker.client().sessions({ refresh: true, window: '7d' });
        await parent.getByRole('img', { name: 'Needs input' }).waitFor({ state: 'hidden', timeout: 2000 });
        serve.setBusy('ses_idle', true);
        await child.getByRole('img', { name: 'Working' }).waitFor({ timeout: 2000 });
        await parent.getByRole('img', { name: 'Working' }).waitFor();
        const order = await sidebar.allTextContents();
        expect(order.indexOf('Review child')).toBeGreaterThan(order.indexOf('Review parent'));
        await parent.hover();
        await parent.getByTitle('Pin', { exact: true }).click();
        await first.locator('.roster .top').filter({ hasText: 'Review parent' }).waitFor();
        await parent.getByRole('button', { name: 'Hide 2 linked sessions' }).click();
        await child.waitFor({ state: 'hidden' });
        await parent.getByRole('img', { name: 'Working' }).waitFor();
        await parent.hover();
        await parent.getByTitle('Unpin', { exact: true }).click();
        await first.locator('.roster .top').waitFor({ state: 'detached' });
        serve.setBusy('ses_idle', false);
        await parent.getByRole('img', { name: 'Working' }).waitFor({ state: 'hidden', timeout: 2000 });
        await parent.getByText('Review parent').click();
        await parent.getByRole('button', { name: 'Show 2 linked sessions' }).click();
        await child.click({ button: 'right' });
        await first.getByRole('menuitem', { name: 'Open to the side' }).click();
        await first.locator('.pane.focus .toolbar').getByText('Review child').waitFor();
        await first.locator('.pane:not(.focus) .toolbar').getByText('Review parent').waitFor();
      });
    } finally { await broker.stop(); }
  } finally { serve.releaseAll(); serve.stop(); }
});

test('recover protected connections, keep transfers live and move the editor to its own sandboxed window', async () => {
  let claude!: FakeClaudeCli;
  const broker = await startBroker({
    name: 'workspace-electron', token: true,
    setup: paths => { claude = installFakeClaudeCli(paths.bin); seedSessions(paths.root); },
    env: paths => ({ COSYNCING_FS_REMOTE_ENABLED: '1', COSYNCING_CLAUDE_BIN: claude.path,
      OPENCODE_DATA: join(paths.root, 'opencode-data'),
      COSYNCING_TEST_HUB_EVICT_GRACE_MS: '300' }),
  });
  const relays: Awaited<ReturnType<typeof relay>>[] = [];
  try {
    const primary = await relay(broker.port);
    relays.push(primary);
    const backup = await relay(broker.port);
    relays.push(backup);
    const configuration = (await broker.client().get('/api/connection/configuration')).body;
    expect((await broker.client().post('/api/connection/configuration', {
      ...configuration, advertisedOrigins: [primary.origin, backup.origin, broker.url],
    })).status).toBe(200);
    const pi = await reviewQueue(broker);
    const downloads = join(broker.paths.root, 'downloads');
    mkdirSync(downloads);
    writeFileSync(join(downloads, '记录.txt'), 'Keep the earlier copy');
    writeFileSync(join(pi.cwd, '记录.txt'), 'Review the queue');
    writeFileSync(join(pi.cwd, 'example.html'),
      '<button onclick="this.textContent=typeof window.workspace + typeof window.require">Inspect context</button>');
    await desktop(broker, primary.origin, async (app, first) => {
      const heading = first.locator('.control').filter({ hasText: drives });
      const prompt = first.getByLabel('Message', { exact: true });
      const openQueue = async () => {
        await first.getByRole('navigation').getByText(pi.title, { exact: true }).click();
        await first.getByText('Inspect the queue', { exact: true }).waitFor();
        await heading.waitFor();
      };
      const replaceStaleStream = async (path: typeof primary, reason: 'resume' | 'online') => {
        await openQueue();
        const before = path.attachments;
        const ignored = path.ignored;
        path.stallStreams();
        if (reason === 'resume') {
          await prompt.fill('Do not replay after waking up');
          await first.getByRole('button', { name: 'Send prompt' }).click();
          await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('resume'); });
        } else {
          await first.evaluate(() => window.dispatchEvent(new Event('online')));
        }
        await eventually(() => path.attachments > before, { what: 'a fresh stream on the same address after ' + reason });
        expect(path.ignored).toBeGreaterThan(ignored);
        await heading.waitFor();
        const text = 'Live after ' + reason;
        await pi.emit({ t: 'user', key: reason, text });
        await first.locator('.transcript').getByText(text, { exact: true }).waitFor();
        if (reason === 'resume') {
          await first.getByText('Delivery uncertain.', { exact: false }).waitFor();
          await prompt.fill('');
        }
        await first.getByTitle('Close session', { exact: true }).click();
        await first.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
      };
      // No policy yet. Only the existing stream is dead, even the roster
      // and the broker behind the same address are still reachable.
      await replaceStaleStream(primary, 'resume');
      // Each stream started on the connection that its ticket had used. Over a
      // relay a new one costs seconds.
      expect(primary.fresh).toBe(0);
      await first.getByTitle(primary.origin).click();
      await first.getByRole('menuitem', { name: 'Manage servers' }).click();
      const manage = first.locator('.settings-panel .setting.go').filter({ hasText: primary.origin });
      await manage.click();
      await first.getByRole('button', { name: 'Add address' }).click();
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
      await alternate.fill(backup.origin);
      await submit.click();
      const secondary = first.locator('.address').filter({ hasText: backup.origin });
      const connection = first.getByRole('combobox', { name: 'Connection mode' });
      await connection.selectOption(backup.origin);
      await secondary.getByText('Active address').waitFor();
      const primaryStreams = primary.attachments;
      await first.keyboard.press('Control+w');
      await replaceStaleStream(backup, 'online');
      expect(primary.attachments).toBe(primaryStreams);
      await first.getByTitle(primary.origin).click();
      await first.getByRole('menuitem', { name: 'Manage servers' }).click();
      await manage.click();
      await connection.waitFor();
      expect(await connection.inputValue()).toBe(backup.origin);
      await connection.selectOption({ label: 'Automatic' });
      await first.locator('.address').filter({ hasText: primary.origin }).getByText('Active address').waitFor();
      await openQueue();
      const roster = (force = false) => first.evaluate(async force => {
        const api = Reflect.get(globalThis, 'workspace');
        const [{ id }] = await api.list();
        return (await api.request(id, 'roster', force)).sessions.map((s: { title: string }) => s.title);
      }, force);
      primary.silent();
      expect(await roster()).toContain(pi.title);
      expect(primary.ignored).toBeGreaterThan(0);
      await first.locator('.control').filter({ hasText: drives }).waitFor({ state: 'attached' });
      const dropped = primary.ignored;
      const verified = backup.proofs;
      // Expire the one-minute cache. Restore real time before the broker
      // signs its challenge, so proof validity still uses the real clocks.
      backup.hold();
      await app.evaluate(() => {
        const now = Date.now;
        Reflect.set(globalThis, 'originalNow', now);
        Date.now = () => now() + 61000;
      });
      const renewal = roster();
      try {
        await eventually(() => backup.proofs > verified || primary.ignored > dropped, { what: 'route renewal' });
      } finally {
        await app.evaluate(() => { Date.now = Reflect.get(globalThis, 'originalNow'); Reflect.deleteProperty(globalThis, 'originalNow'); });
        backup.resume();
      }
      expect(await renewal).toContain(pi.title);
      expect(primary.ignored).toBe(dropped);
      await first.getByTitle(primary.origin).click();
      await first.getByRole('menuitem', { name: 'Manage servers' }).click();
      await manage.click();
      await secondary.getByText('Active address').waitFor();
      await first.keyboard.press('Control+w');
      const settings = join(broker.paths.root, 'newer.sqlite');
      const db = new Database(settings);
      db.exec('PRAGMA user_version=999');
      db.close();
      await first.getByTitle('Settings', { exact: true }).click();
      const page = (name: string) => first.locator('.settings-index').getByRole('button', { name, exact: true }).click();
      await page('General');
      await chooseDatabase(app, first, settings);
      await first.getByText('This file needs a newer version of the desktop app.').waitFor();
      await page('About');
      await first.getByLabel('Show debug views').check();
      await page('Conversation');
      if (process.platform === 'win32') {
        await first.getByRole('button', { name: 'Check dictation language' }).click();
        const discovery = first.locator('.page [role=status]').filter({ hasText: /speech/i });
        await discovery.waitFor();
        expect(await discovery.innerText()).toMatch(/^Speech language (not )?installed\.$/);
      }
      await first.getByRole('navigation').getByText('Review queue', { exact: true }).click();
      await first.getByText('Inspect the queue', { exact: true }).waitFor();
      await first.locator('.tab').getByTitle('Settings', { exact: true }).click({ button: 'middle' });
      await palette(first, 'Diagnostics');
      const metric = (name: string) => first.locator('.panel dl .bar').filter({ hasText: name }).locator('dd');
      await metric('Reconnects').filter({ hasText: /^[1-9]/ }).waitFor();
      // Edit while live output is arriving over the recovered socket. Retain
      // only aggregate numbers from the bounded diagnostic window.
      const sample = 'review ';
      for (let i = 0; i < 40; i++) {
        await Promise.all([
          pi.emit({ t: 'delta', key: 'progress', delta: 'check ' + i + ' ' }),
          prompt.pressSequentially(sample),
        ]);
      }
      await first.locator('.transcript').getByText(/check 39/).waitFor();
      expect(await prompt.inputValue()).toBe(sample.repeat(40));
      await metric('Input samples').filter({ hasText: /^200$/ }).waitFor();
      await metric('Sampled frames').filter({ hasText: /^[1-9]/ }).waitFor();
      await pi.emit({ t: 'final', key: 'progress', text: 'Queue reviewed' });
      await prompt.fill('');
      const timing = await first.locator('.panel dl .bar').evaluateAll(rows => Object.fromEntries(rows.map(row =>
        [row.querySelector('dt')!.textContent, Number(row.querySelector('dd')!.textContent)])));
      console.log('Desktop interaction sample (GPU disabled, 1001 history, 40 deltas)', process.platform, JSON.stringify(timing));
      expect(timing['Input samples']).toBe(200);
      expect(timing['Retained messages']).toBeGreaterThanOrEqual(100);
      await first.getByRole('button', { name: 'Close panel' }).click();
      // Check the actual renderer global object. The test runtime can fold
      // a bare typeof require before Playwright serializes the function.
      expect(await first.evaluate(() => ['require', 'process', 'module', 'Buffer']
        .filter(name => Reflect.has(globalThis, name)))).toEqual([]);
      expect(await first.evaluate(() => Reflect.get(globalThis, 'workspace').isolated)).toBe(true);
      await first.getByTitle('Browse files').click();
      await first.getByRole('treeitem', { name: 'example.html' }).press('Enter');
      const preview = first.frameLocator('iframe[title="HTML preview"]').frameLocator('iframe');
      // The frame has its own process. A pointer event sent as it appears can
      // reach the page behind it, so run the document's handler directly.
      await preview.getByRole('button', { name: 'Inspect context' }).dispatchEvent('click');
      await preview.getByText('undefinedundefined', { exact: true }).waitFor();
      await first.getByRole('button', { name: 'Source', exact: true }).click();
      await first.locator('.files pre').filter({ hasText: 'typeof window.workspace' }).waitFor();
      await first.getByTitle('File tree').click();
      await first.getByLabel('Find a file').fill('记录');
      await first.getByRole('treeitem', { name: '记录.txt' }).click();
      await first.locator('.file-source').getByText('Review the queue').waitFor();
      await first.getByRole('tab', { name: '记录.txt' }).press('ArrowLeft');
      await first.locator('.files pre').filter({ hasText: 'typeof window.workspace' }).waitFor();
      await first.keyboard.press('Control+w');
      await first.getByRole('tab', { name: '记录.txt', selected: true }).waitFor();
      expect(await first.getByRole('tab', { name: 'example.html' }).count()).toBe(0);
      const activeStreams = backup.attachments;
      const activeChecks = backup.checks;
      const slow = backup.slowResponses();
      await first.getByRole('button', { name: 'Download', exact: true }).click();
      await eventually(() => readdirSync(downloads).some(name =>
        name.endsWith('.part') && statSync(join(downloads, name)).size > 0), { what: 'partial download' });
      const scan = roster(true).catch(() => []);
      try {
        await eventually(() => slow.refreshes > 0, { what: 'forced roster scan' });
        // A healthy stream must also survive the full pong deadline.
        await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('resume'); });
        // A separate short poll now times out. Its five-second deadline is
        // the barrier for the longer scan, with no sleep or mocked timers.
        const timedOut = await first.evaluate(async () => {
          const api = Reflect.get(globalThis, 'workspace');
          const [{ id }] = await api.list();
          return api.request(id, 'health', null).then(() => false, () => true);
        });
        expect(timedOut).toBe(true);
        expect(backup.checks).toBeGreaterThan(activeChecks);
        await pi.emit({ t: 'user', key: 'scan', text: 'Still live during discovery' });
        await first.locator('.transcript').getByText('Still live during discovery', { exact: true }).waitFor();
      } finally { backup.releaseResponses(); }
      expect(await scan).toContain(pi.title);
      await first.getByText('Sent to downloads', { exact: true }).waitFor();
      expect(slow.refreshes).toBe(1);
      expect(slow.downloads).toBe(1);
      expect(backup.attachments).toBe(activeStreams);
      expect(readFileSync(join(downloads, '记录.txt'), 'utf8')).toBe('Keep the earlier copy');
      expect(readFileSync(join(downloads, '记录 (1).txt'), 'utf8')).toBe('Review the queue');
      await first.getByRole('button', { name: 'Close panel' }).click();
      const other = app.waitForEvent('window', { timeout: 12000 });
      await palette(first, 'Move to new window');
      const second = await other;
      second.setDefaultTimeout(12000);
      await second.getByText('Inspect the queue', { exact: true }).waitFor();
      // The server compresses both messages. A lost one ends the connection and
      // comes back with the history, so also require that nothing reconnected.
      await pi.emit(...['Compare the queues', 'Report the totals'].map((text, i) =>
        ({ t: 'user', key: 'long-' + i, text: text + ' in detail.'.repeat(200) })));
      await second.getByText(/^Report the totals/).waitFor();
      await palette(second, 'Diagnostics');
      expect(await second.locator('.panel dl .bar').filter({ hasText: 'Reconnects' }).locator('dd').innerText()).toBe('0');
      await second.getByRole('button', { name: 'Close panel' }).click();
      await second.getByLabel('Message', { exact: true }).fill('Continue on desktop');
      await first.bringToFront();
      await first.getByRole('navigation').getByText(pi.title, { exact: true }).click();
      await second.waitForFunction(() => document.hasFocus());
      expect(await first.getByTitle('Close session', { exact: true }).count()).toBe(0);
      expect(await second.getByLabel('Message', { exact: true }).inputValue()).toBe('Continue on desktop');
      await second.getByRole('button', { name: 'Send prompt' }).click();
      expect((await pi.commands()).filter(c => c.kind === 'prompt').map(c => c.text)).toEqual(['Continue on desktop']);
      await first.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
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
      await first.waitForFunction(value => (document.querySelector('[data-prompt]') as HTMLTextAreaElement)?.value === value, audit);
      expect(claude.launches().flatMap(promptTexts)).not.toContain(audit);
      await second.close();
      await first.bringToFront();
      await palette(first, 'Diagnostics');
      const model = first.getByRole('combobox', { name: 'Model', exact: true });
      const effort = first.getByLabel('Effort', { exact: true });
      const mode = first.getByLabel('Permission mode', { exact: true });
      await model.selectOption({ label: 'Opus' });
      await effort.selectOption('high');
      await mode.selectOption('plan');
      await first.keyboard.press('Control+4');
      await first.keyboard.press('Control+1');
      expect(await mode.inputValue()).toBe('plan');
      expect(await model.locator('option:checked').innerText()).toBe('Opus');
      expect(await effort.inputValue()).toBe('high');
      await prompt.selectText();
      await prompt.press('ArrowRight');
      await prompt.press('Enter');
      expect(await prompt.inputValue()).toBe(audit + '\n');
      await prompt.press('Backspace');
      // Both paths refuse connections. Only advance renderer timers, leaving
      // real IPC, ticket acquisition, broker ownership and sockets in play.
      await first.clock.install();
      primary.offline();
      backup.offline();
      const reconnect = first.getByRole('button', { name: 'Reconnect', exact: true });
      await reconnect.click();
      await first.getByText('Could not open session.', { exact: true }).waitFor();
      await prompt.focus();
      const send = first.getByRole('button', { name: 'Send prompt' });
      for (let attempt = 1; attempt <= 6; attempt++) {
        await first.clock.fastForward(30000);
        await metric('Reconnects').filter({ hasText: new RegExp('^' + attempt + '$') }).waitFor();
        await reconnect.waitFor();
        expect(await send.isDisabled()).toBe(true);
        expect(await prompt.evaluate(node => node === document.activeElement)).toBe(true);
      }
      // Deferred Claude sessions need not appear in a refreshed roster
      // before their first turn. Wait for Drive on the actual editor.
      backup.online();
      await first.clock.fastForward(30000);
      await first.locator('.control').filter({ hasText: drives }).waitFor({ state: 'attached' });
      await first.locator('.composer button.primary:enabled').waitFor();
      expect(await prompt.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await prompt.inputValue()).toBe(audit);
      expect(await model.locator('option:checked').innerText()).toBe('Opus');
      expect(await effort.inputValue()).toBe('high');
      expect(await mode.inputValue()).toBe('plan');
      expect(claude.launches().flatMap(promptTexts)).not.toContain(audit);
      await first.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
      const launch = await eventually(() => claude.launches().find(item => promptTexts(item).includes(audit)),
        { what: 'the selected Claude session receives the reviewed draft' });
      expect(promptTexts(launch)).toEqual([audit]);
      expect(claude.option(launch, '--model')).toBe('opus');
      expect(claude.option(launch, '--effort')).toBe('high');
      expect(claude.option(launch, '--permission-mode')).toBe('plan');
      const { qr } = await createOffer(pi.client, { clientLabel: 'Companion' });
      await first.getByTitle(primary.origin, { exact: true }).click();
      await first.getByRole('menuitem', { name: 'Add server' }).click();
      await forget(first);
      await first.getByLabel('Server address').fill(broker.url);
      await first.getByLabel('Use a one-time pairing link').check();
      await first.getByLabel('Pairing link', { exact: true }).fill(qr);
      await first.getByRole('button', { name: 'Connect', exact: true }).click();
      await first.getByRole('dialog').waitFor({ state: 'hidden' });
      await first.getByRole('navigation').getByText(pi.title, { exact: true }).waitFor();
      const current = first.locator('.server > button[aria-haspopup=menu]');
      expect(await current.getAttribute('title')).toBe(broker.url);
      await current.click();
      await first.getByRole('menuitemradio', { checked: true }).press('ArrowUp');
      await first.keyboard.press('Enter');
      await first.locator('.tab.selected').waitFor();
      expect(await current.getAttribute('title')).toBe(primary.origin);
      await first.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+Digit2' : 'Control+Shift+Digit2');
      await first.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
      expect(await current.getAttribute('title')).toBe(broker.url);
      expect(await first.locator('.tab').count()).toBe(0);
      const paired = await pi.client.get('/api/transport/peers');
      expect(paired.body.peers.some((p: { label?: string }) => p.label === 'Companion')).toBe(true);
      expect(await first.evaluate(() => JSON.stringify(localStorage).includes('cosyncing://pair'))).toBe(false);
      await first.getByTitle('Settings', { exact: true }).click();
      await first.locator('.settings-index').getByRole('button', { name: 'Servers' }).click();
      await first.locator('.settings-panel .setting.go').filter({ hasText: 'In use' }).click();
      await first.locator('.settings-panel .segments').getByRole('button', { name: 'Storage' }).click();
      await first.getByText('Owner access required for server storage').waitFor();
      expect(await first.getByRole('button', { name: 'Review cleanup' }).count()).toBe(0);
    });
  } finally { for (const path of relays) path.close(); await broker.stop(); }
});

test('work in two panes, carry a draft between windows and reopen the workspace', async () => {
  // A local account without a token can be remembered even without an OS vault.
  const broker = await startBroker({ name: 'workspace-panes' });
  const alternate = await relay(broker.port).catch(async error => { await broker.stop(); throw error; });
  try {
    const api = broker.client();
    const left = await reviewQueue(broker, true);
    const right = await PiBridgeSession.open(api, broker.paths.root, 'queries', { title: 'Compare the queries' });
    const notes = await PiBridgeSession.open(api, broker.paths.root, 'notes', { title: 'Write the summary' });
    await api.sessions({ refresh: true, window: '7d' });
    const message = (page: Page) => page.getByLabel('Message', { exact: true });
    const summary = 'Include both query plans';
    await desktop(broker, broker.url, async (app, page) => {
      const roster = page.getByRole('navigation');
      // Recent conversations are saved ahead. Open this one while a page of
      // it is still on its way to the disk.
      const saving = app.evaluate(({ ipcMain }, id) => new Promise<void>(resolve => {
        const save = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers.get('content')!;
        ipcMain.removeHandler('content');
        ipcMain.handle('content', async (event, server, edit) => {
          const test = globalThis as { land?(): void };
          if (edit.write === 'before' && edit.transcript.includes(id) && !test.land) {
            await new Promise<void>(land => { test.land = land; resolve(); });
          }
          const result = await save(event, server, edit);
          // At the latest when the conversation has read what is saved.
          if (edit.open && edit.transcript.includes(id)) test.land?.();
          return result;
        });
      }), left.id);
      await saving;
      await roster.getByText(left.title).click();
      await page.locator('.tab.selected').getByText(left.title).waitFor();
      await app.evaluate(() => (globalThis as { land?(): void }).land!());
      const panes = page.locator('.pane');
      // A pane this narrow shows the status without its words.
      await panes.first().locator('.control').filter({ hasText: drives }).waitFor({ state: 'attached' });
      // Leave the conversation at the end while earlier messages arrive.
      await page.waitForFunction(() => Number(document.querySelector('.history-bar')?.getAttribute('aria-valuemax')) >= 2161);
      const transcript = panes.first().locator('.transcript');
      await transcript.getByText('Inspect the queue', { exact: true }).waitFor();
      await transcript.locator('.tool-group').first().waitFor();
      await transcript.hover();
      const sample = await transcript.evaluateHandle(el => {
        const thumb = el.parentElement!.querySelector('.bar-thumb')!;
        let y = thumb.getBoundingClientRect().top;
        const lengths = new Set<number>();
        let empty = 0, backwards = 0, frames = 0, leap = 0;
        function frame() {
          const view = el.getBoundingClientRect();
          const middle = view.top + view.height / 2;
          if (![...el.querySelectorAll('.row')].some(item => {
            const rect = item.getBoundingClientRect();
            return rect.top <= middle && rect.bottom >= middle;
          })) empty++;
          const { top: next, height } = thumb.getBoundingClientRect();
          if (next > y) backwards++;
          leap = Math.max(leap, (y - next) / view.height);
          lengths.add(Math.round(height));
          y = next;
          frames++;
          pending = requestAnimationFrame(frame);
        }
        let pending = requestAnimationFrame(frame);
        return () => {
          const done = !!el.querySelector('.start') && el.scrollTop === 0;
          if (done) cancelAnimationFrame(pending);
          return { done, frames, empty, backwards, leap, lengths: lengths.size };
        };
      });
      for (let i = 0; ; i++) {
        expect(i).toBeLessThan(150);
        await page.mouse.wheel(0, -480);
        const result = await sample.evaluate(async read => { await new Promise(requestAnimationFrame); return read(); });
        if (!result.done) continue;
        expect(result.frames).toBeGreaterThan(10);
        expect(result.empty).toBe(0);
        expect(result.backwards).toBe(0);
        expect(result.leap).toBeLessThan(.08);
        expect(result.lengths).toBe(1);
        break;
      }
      await transcript.getByText(/^Review item 0 /).waitFor();
      await page.keyboard.press('Control+End');
      await transcript.getByText('Inspect the queue', { exact: true }).waitFor();
      // Drop it on the right edge, as with a tab.
      const edge = (await panes.first().boundingBox())!;
      await roster.getByText(right.title).dragTo(panes.first(), { targetPosition: { x: edge.width - 40, y: edge.height / 2 } });
      await panes.nth(1).locator('.control').filter({ hasText: drives }).waitFor({ state: 'attached' });
      await Promise.all([
        left.emit({ t: 'delta', key: 'index', delta: 'Index ' }, { t: 'delta', key: 'index', delta: 'ready' }),
        right.emit({ t: 'delta', key: 'query', delta: 'Queries ' }, { t: 'delta', key: 'query', delta: 'ready' }),
      ]);
      await panes.first().getByText('Index ready').waitFor();
      await panes.nth(1).getByText('Queries ready').waitFor();
      // Half a window still has its buttons, and a panel leaves the message box in reach.
      await panes.nth(1).getByTitle('Browse files').click();
      await panes.nth(1).locator('.file-panel').waitFor();
      await panes.nth(1).getByLabel('Message', { exact: true }).click();
      await panes.nth(1).getByTitle('Browse files').click();
      for (const [i, session] of [left, right].entries()) {
        const pane = panes.nth(i);
        await pane.getByLabel('Message', { exact: true }).fill(session.title);
        await pane.getByTitle('Send prompt').click();
        expect((await session.commands()).filter(c => c.kind === 'prompt').map(c => c.text)).toEqual([session.title]);
      }
      await roster.getByText(notes.title).click();
      // The pane changes once no other window claims the session.
      await panes.nth(1).locator('.toolbar').getByText(notes.title).waitFor();
      await panes.nth(1).getByLabel('Message', { exact: true }).fill(summary);
      const created = app.waitForEvent('window');
      await palette(page, 'Move to new window');
      const other = await created;
      await other.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('[data-prompt]')?.value === text, summary);
      await panes.nth(1).locator('.toolbar').getByText(right.title).waitFor();
      await other.locator('.composer button:enabled').and(other.getByTitle('Attach files')).waitFor();
      await other.locator('input[type=file]').setInputFiles({ name: 'plans.txt', mimeType: 'text/plain', buffer: Buffer.from('plans') });
      await page.bringToFront();
      await roster.getByRole('button', { name: 'Overview', exact: true }).click();
      const target = panes.nth(1);
      const box = (await target.boundingBox())!;
      await target.locator('.tab.selected').getByTitle('Overview').dragTo(target,
        { targetPosition: { x: box.width / 2, y: box.height - 30 } });
      await panes.nth(2).locator('.dashboard').waitFor();
      await target.locator('.toolbar').getByText(right.title).waitFor();
      // The app closes next, and it keeps only what is stored.
      await other.locator('.chips[aria-busy=false]').getByRole('button', { name: 'plans.txt' }).waitFor();
    });
    await desktop(broker, undefined, async (app, first) => {
      await eventually(() => app.windows().length === 2, { what: 'both workspace windows' });
      const second = app.windows().find(page => page !== first)!;
      await Promise.all([first, second].map(page => page.locator('.toolbar').first().waitFor()));
      const [main, other] = await first.locator('.toolbar').getByText(notes.title).count() ? [second, first] : [first, second];
      await main.locator('.toolbar').getByText(left.title).waitFor();
      await main.locator('.toolbar').getByText(right.title).waitFor();
      await main.locator('.pane.focus .dashboard').waitFor();
      await main.keyboard.press('Control+w');
      await main.locator('.dashboard').waitFor({ state: 'hidden' });
      await palette(main, 'Search conversations');
      await main.getByLabel('Search messages').fill('Review item 40 in');
      await main.getByRole('dialog').locator('mark').click();
      await main.locator('.target').getByText(/^Review item 40 /).waitFor();
      await main.keyboard.press('Control+Home');
      await main.locator('.pane.focus .transcript').getByText(/^Review item 0 /).waitFor();
      await main.keyboard.press('Control+End');
      await main.locator('.pane.focus .transcript').getByText('Inspect the queue', { exact: true }).waitFor();
      await other.getByRole('button', { name: 'plans.txt' }).waitFor();
      expect(await message(other).inputValue()).toBe(summary);
      const emptied = other.waitForEvent('close');
      await palette(other, 'Move to main window');
      await main.locator('.pane.focus').getByRole('button', { name: 'plans.txt' }).waitFor();
      expect(await main.locator('.pane.focus').getByLabel('Message', { exact: true }).inputValue()).toBe(summary);
      await emptied;
      await main.getByTitle('Settings', { exact: true }).click();
      await main.locator('.settings-index').getByRole('button', { name: 'Storage' }).click();
      const saved = main.getByRole('region', { name: 'Conversations saved on this device' }).locator('.setting').first();
      await saved.getByRole('button', { name: 'Clear', exact: true }).click();
      await saved.getByText('0 bytes', { exact: true }).waitFor();
      await main.keyboard.press('Control+w');
      expect(await main.locator('.pane.focus').getByLabel('Message', { exact: true }).inputValue()).toBe(summary);
      await main.getByRole('button', { name: 'Undo', exact: true }).click();
      await saved.waitFor();
      const created = app.waitForEvent('window');
      await palette(main, 'Move to new window');
      const settings = await created;
      await settings.locator('.pane.focus .settings-index').waitFor();
      await main.locator('.tab').getByTitle('Settings').waitFor({ state: 'hidden' });
      await main.bringToFront();
      await main.keyboard.press('Control+4');
      await saved.waitFor();
      expect(await settings.locator('.settings-index').isVisible()).toBe(true);
      await settings.bringToFront();
      const closed = settings.waitForEvent('close');
      await palette(settings, 'Move to main window');
      await closed;
      await main.locator('.tab').getByTitle('Settings').waitFor();
      await main.keyboard.press('Control+1');
      expect(await main.locator('.pane.focus').getByLabel('Message', { exact: true }).inputValue()).toBe(summary);
      // Until this origin is advertised, the second login proves no match.
      await main.getByTitle(broker.url, { exact: true }).click();
      await main.getByRole('menuitem', { name: 'Add server' }).click();
      await main.getByLabel('Server address').fill(alternate.origin);
      await main.locator('input[name=remember]:enabled').check();
      await main.getByRole('button', { name: 'Connect', exact: true }).click();
      await main.getByTitle(alternate.origin, { exact: true }).waitFor();
      await main.getByRole('navigation').getByText(notes.title).click();
      await message(main).fill('Also compare the timings');
      const configuration = (await api.get('/api/connection/configuration')).body;
      expect((await api.post('/api/connection/configuration', {
        ...configuration, advertisedOrigins: [broker.url, alternate.origin],
      })).status).toBe(200);
    });
    await desktop(broker, undefined, async (app, page) => {
      const versions = page.getByRole('dialog', { name: 'Recovered drafts' });
      await versions.getByText(summary).waitFor();
      await versions.getByText('Also compare the timings').click();
      expect(await page.locator('.pane.focus').getByLabel('Message', { exact: true }).inputValue()).toBe('Also compare the timings');
      await page.getByRole('button', { name: 'plans.txt' }).waitFor();
      await page.getByRole('button', { name: 'Recovered drafts' }).click();
      await versions.getByText(summary).click();
      await palette(page, 'Manage servers');
      await page.locator('.settings-panel .setting.go').first().click();
      await page.locator('.address').getByText(alternate.origin, { exact: true }).waitFor();
      // Windows and macOS keep one profile for every run. Leave no server in it.
      page.once('dialog', confirm => void confirm.accept());
      await page.getByRole('button', { name: 'Forget server' }).click();
      await page.getByLabel('Server address').waitFor();
      // A window whose page process dies loads again instead of staying blank.
      await app.evaluate(({ BrowserWindow }) => new Promise<void>(done => {
        const page = BrowserWindow.getAllWindows()[0]!.webContents;
        page.once('did-finish-load', () => done());
        page.forcefullyCrashRenderer();
      }));
      await eventually(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents
        .executeJavaScript('document.body.innerText.includes("Server address")')), { what: 'the page after its process died' });
    });
  } finally { alternate.close(); await broker.stop(); }
});

test('walk the desktop workspace from overview to settings with a draft open', async () => {
  const usage = startFakeTokdash();
  const today = new Date();
  const daily = Array.from({ length: 28 }, (_, i) => ({
    date: new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() - 27 + i)).toISOString().slice(0, 10),
    tokens: (i % 4 + 1) * 1000000, messages: i + 1, cost: i + 1, intensity: i % 4 + 1,
  }));
  const buckets = Array.from({ length: 24 }, (_, hour) => ({
    hour, tokens: 1000000 * (hour % 5 + 1), cost: hour + 1, messages: hour + 12,
  }));
  const insights = insightsFixture({ range: undefined, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    daily,
    hourly: { buckets } });
  usage.answer('insights', { json: insights });
  usage.answer('quota', { json: quotaState({
    codex: quotaProvider('codex', [quotaBucket('5h', 60, { account: 'default' })]),
    antigravity: quotaProvider('antigravity', [
      quotaBucket('gemini-old', 2, { resets_at: 1 }), quotaBucket('gemini-new', 74, { bucket_label: 'Pro' }),
      quotaBucket('model', 48, { bucket_label: 'Gemini Flash' }), quotaBucket('claude', 88), quotaBucket('gpt', 62),
      quotaBucket('chat_other', 1),
      // Signing in to the provider expired, but its windows are still running.
    ].map(b => ({ ...b, captured_at: Date.now() / 1000 - 3600 })), { status: 'stale_token' }),
  }) });
  usage.answer('active-time', { json: activeTimeFixture({
    active_ms: 9_600_000, active_ms_sum: 10_000_000,
    by_tool: { codex: { tool_label: 'Codex', session_count: 2, active_ms: 10_000_000 } },
  }) });
  const sessionID = 'ses_release';
  const finish = Promise.withResolvers<void>();
  const serve = new FakeOpenCodeServe({ record() {}, async intercept(request, next) {
    if (new URL(request.url).pathname.endsWith('/summarize')) {
      serve.setBusy(sessionID, true);
      await finish.promise;
      const response = await next(request);
      serve.setBusy(sessionID, false);
      return response;
    }
    return next(request);
  } });
  serve.start();
  const broker = await startBroker({ name: 'workspace-tour', token: true,
    env: { COSYNCING_FS_REMOTE_ENABLED: '1', COSYNCING_TOKDASH_URL: usage.url, OPENCODE_URL: serve.url },
    setup: async paths => {
      serve.seed({ id: sessionID, directory: paths.root, title: 'Review release notes', turns: 2,
        model: { providerID: 'test-provider', modelID: 'model-a' } });
      const now = new Date().toISOString();
      for (const title of ['Compare query latency', 'Fix file watcher on Windows', 'Add a backfill for renamed documents']) {
        writeRollout(paths.home, { day: now.slice(0, 10), rows: [codexUser(title, now)] });
      }
      seedBackgroundWork(paths);
    },
  }).catch(async error => { serve.stop(); await usage.stop(); throw error; });
  try {
    const api = broker.client();
    const scan = { command: 'cd atlas && rg -n rebuildIndex src', description: 'Find the index entry points' };
    const read = { path: 'src/index.ts', offset: 40, limit: 3 };
    const check = { command: 'bun test watcher.test.ts', description: 'Check the file watcher' };
    const introduction = 'The index is rebuilt in **two places**.\n\n- On startup, the app reads the saved index.\n- When a document changes, only its own entry is updated.';
    const triggers = '| Trigger | Work |\n|---|---|\n| Startup | Load |\n| Change | Update |';
    const instructions = 'The next step is to check the [watcher](https://example.com/watch) in `src/index.ts`. ' +
      'A full scan costs $5 for $n^2$ comparisons.\n\n```sh\nbun test watcher.test.ts\n```';
    // Not in the project folder.
    const plan = join(broker.paths.root, 'notes', 'plan.txt');
    mkdirSync(join(broker.paths.root, 'notes'), { recursive: true });
    writeFileSync(plan, 'Read the index\nRebuild on change');
    const answer = introduction + '\n\n---\n\n' + triggers + '\n\n' + instructions;
    const pi = await PiBridgeSession.open(api, broker.paths.root, 'atlas', {
      title: 'Review the search index',
      history: [
        { t: 'user', key: 'start', text: 'Where does the search index get rebuilt?\nOnly src/*.ts and lib/*.ts, for $n > 10^4$.' },
        { t: 'tool-call', callId: 'scan', name: 'bash', args: scan },
        { t: 'tool-call', callId: 'read', name: 'read', args: read },
        { t: 'tool-result', callId: 'read', name: 'read', args: read, result: 'init();\nrebuildIndex();\nwatch(rebuildIndex);' },
        { t: 'tool-result', callId: 'scan', name: 'bash', args: scan, details: { exitCode: 0 },
          result: '\u001b[32msrc/index.ts\u001b[0m:42:rebuildIndex();\nsrc/index.ts:43:watch(rebuildIndex);\n' + plan + ':2:Rebuild on change' },
        { t: 'tool-call', callId: 'docs', name: 'lookup_docs', args: { query: 'index refresh', limit: 2 } },
        { t: 'tool-result', callId: 'docs', name: 'lookup_docs', result: { content: [{ type: 'text',
          text: '[{"module":"index","trigger":"Startup"},{"module":"watcher","trigger":"File change"}]' }] } },
        { t: 'tool-call', callId: 'check', name: 'bash', args: check },
        { t: 'tool-result', callId: 'check', name: 'bash', args: check, isError: true, details: { exitCode: 1 },
          result: 'No matching test files found for watcher.test.ts' },
        { t: 'final', key: 'answer', text: answer },
        { t: 'run', key: 'review', turnId: 'review', status: 'done', assistantMessageKey: 'answer', totalRuntimeMs: 13200,
          tokens: { input: 126450, output: 12848, cacheRead: 1200000, cacheWrite: 875, cost: 0.0512 } },
        { t: 'runtime-totals', value: { turnCount: 1, agentRuntimeMs: 12000, totalRuntimeMs: 13200 } },
        { t: 'context-usage', value: { tokens: 160000, contextWindow: 200000 } },
      ],
    });
    writeReaderFiles(pi.cwd);
    writeFileSync(join(pi.cwd, 'README.md'), '# Atlas\n\nSearch index notes\n\n```latex\n\\section{Index} % notes\n```');
    writeFileSync(join(pi.cwd, 'CMakeLists.txt'), 'project(Atlas) # indexer');
    writeFileSync(join(pi.cwd, 'config.yaml.example'), 'index: true');
    writeFileSync(join(pi.cwd, 'reindex'), '#!/usr/bin/env python3\ndef reindex(): pass');
    mkdirSync(join(pi.cwd, 'src'));
    writeFileSync(join(pi.cwd, 'src/index.ts'), Array.from({ length: 80 }, (_, i) =>
      i === 40 ? 'init(); // startup' : 'const entry' + (i + 1) + ' = ' + i + ';').join('\n'));
    const running = await PiBridgeSession.open(api, broker.paths.root, 'web', { title: 'Check accessible navigation' });
    await running.emit({ t: 'status', running: true });
    await PiBridgeSession.open(api, broker.paths.root, 'design', { title: 'Refresh the color palette on every page' });
    await api.waitForSession(s => s.id === running.id && s.status === 'working');
    await desktop(broker, broker.url, async (app, page) => {
      const rail = page.getByRole('navigation');
      const heading = (name: string) => page.getByRole('heading', { name, exact: true }).waitFor();
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const title = (name: string) => page.getByTitle(name, { exact: true });
      const dialog = page.getByRole('dialog');
      const close = async () => {
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      };
      // Only this disposable workspace is pictured. No real accounts, device
      // offers, system dialogs, server health dumps or native window chrome.
      let frame = 0;
      async function capture(name: string) {
        // Scrollable lists, tab strips and code samples have their own viewports.
        // The surrounding page, dialog and editor must fit the actual window.
        const clipped = await page.locator('.page, dialog[open], .composer, .settings-panel, .tool-output, .queue-row').evaluateAll(nodes =>
          nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className || node.tagName));
        expect({ name, clipped }).toEqual({ name, clipped: [] });
        if (process.platform === 'darwin') return; // No check-report artifact on this runner.
        const file = String(++frame).padStart(2, '0') + '-' + name + '.png';
        await page.mouse.move(1, 1);
        await page.screenshot({
          path: join(REPO_ROOT, 'output/check/desktop', file), animations: 'disabled', scale: 'css',
          mask: [page.locator('input[type=password]')], maskColor: '#949da8',
        });
      }
      await heading('Your day, in sync.');
      await rail.getByText(pi.title, { exact: true }).waitFor();
      await rail.locator('.brand img:visible').evaluate(img => (img as HTMLImageElement).decode());
      const dailyTokens = page.locator('.figures data').first();
      await dailyTokens.waitFor();
      expect(await dailyTokens.textContent()).toBe('19.9B');
      expect(await dailyTokens.getAttribute('value')).toBe('19893991786');
      const overview = page.locator('.dashboard');
      const pools = page.locator('.quotas section').filter({ hasText: 'Antigravity' });
      await pools.getByText('Claude/GPT').waitFor();
      expect(await pools.locator('.quota>.truncate').allTextContents()).toEqual(['Gemini', 'Claude/GPT']);
      expect(await pools.locator('.quota b').allTextContents()).toEqual(['48%', '62%']);
      const resetTime = pools.locator('time[datetime]').last();
      expect(await resetTime.innerText()).toMatch(/^[\d,]+ d$/);
      expect(await resetTime.getAttribute('aria-label')).toMatch(/^Resets in /);
      const hours = overview.locator('.hour');
      expect(await hours.count()).toBe(24);
      await hours.first().hover();
      await hours.first().getByRole('tooltip').getByText('1.0M').waitFor();
      await overview.getByRole('button', { name: /Messages/ }).click();
      await hours.first().focus();
      await hours.first().getByRole('tooltip').getByText('12', { exact: true }).waitFor();
      await overview.getByRole('button', { name: /Tokens/ }).click();
      const tops = await overview.locator('.queues, .activity, .limits, .queue').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().top));
      expect(tops).toHaveLength(4);
      expect(tops).toEqual([...tops].sort((a, b) => a - b));
      await capture('overview');
      // The wheel reaches the end of a page that does not fit, also where its corner is round.
      const resize = (height?: number) => app.evaluate(({ BrowserWindow }, height) => {
        const window = BrowserWindow.getAllWindows()[0]!, [width, before] = window.getContentSize();
        window.setContentSize(width!, height ?? before!);
        return before!;
      }, height);
      const tall = await resize(560);
      await dailyTokens.hover();
      const scrolled = () => overview.evaluate(node => {
        const { scrollTop, clientHeight, scrollHeight } = node.parentElement!;
        return scrollTop > 0 && scrollTop + clientHeight > scrollHeight - 2;
      });
      await eventually(async () => {
        await page.mouse.wheel(0, 5000);
        return scrolled();
      }, { what: 'the end of Overview' });
      await page.mouse.wheel(0, -5000);
      await resize(tall);
      const queue = page.locator('.queue');
      await page.locator('.queues').getByText('Running').click();
      await queue.locator('.queue-row').filter({ hasText: running.title }).waitFor();
      // The Claude session counts too: its agent still runs after its turn.
      expect(await queue.locator('.queue-row').count()).toBe(2);
      expect(await rail.getByLabel('Filter sessions').inputValue()).toBe('');
      await queue.getByRole('button', { name: 'Recent', exact: true }).click();
      await queue.getByText(pi.title).waitFor();
      const listed = rail.locator('.session .truncate');
      const pinned = rail.locator('.session-line').filter({ hasText: pi.title });
      await pinned.hover();
      await pinned.getByTitle('Pin', { exact: true }).click();
      await rail.getByText('Pinned', { exact: true }).waitFor();
      expect((await listed.allTextContents()).filter(name => name === pi.title)).toHaveLength(1);
      // A pin stays in view whatever the filters say.
      await title('Filters').click();
      await page.getByRole('menuitem', { name: /^Status/ }).click();
      await page.getByRole('menuitemcheckbox', { name: /^Working/ }).click();
      await page.getByRole('menuitem', { name: /^Agent/ }).click();
      await page.getByRole('menuitemcheckbox', { name: /^pi/ }).click();
      // The edge of a glass menu bends what is behind it.
      expect(await page.locator('.filter-menu').first().evaluate(menu => document.documentElement.dataset.glass === 'solid' ||
        getComputedStyle(menu).backdropFilter.includes('#lens'))).toBe(true);
      await capture('filters');
      // The Claude session works as well, but is not under the chosen agent.
      await page.getByRole('menuitem', { name: /^Status/ }).click();
      expect(await page.getByRole('menuitemcheckbox', { name: /^Working/ }).locator('small').textContent()).toBe('1');
      await page.getByRole('menuitem', { name: /^Last active/ }).click();
      await page.getByRole('menuitemradio', { name: 'Last hour' }).click();
      await rail.getByText(running.title, { exact: true }).waitFor();
      expect(await listed.allTextContents()).toEqual([pi.title, running.title]);
      // A project folds with a filter on as well.
      const web = rail.locator('.folder-line').filter({ hasText: 'web' }).locator('.folder');
      await web.click();
      await rail.getByText(running.title, { exact: true }).waitFor({ state: 'hidden' });
      await web.click();
      await rail.getByText(running.title, { exact: true }).waitFor();
      await title('Filters').click();
      await page.getByRole('menuitem', { name: /^Last active/ }).click();
      await page.getByRole('menuitemradio', { name: 'Choose dates' }).click();
      await page.getByLabel('Until').fill('2020-01-01');
      await rail.getByText('No matching sessions').waitFor();
      expect(await listed.allTextContents()).toEqual([pi.title]);
      for (let i = 0; i < 2; i++) await page.keyboard.press('Escape');
      for (const name of ['Working', 'pi', 'Until']) await rail.locator('.applied-filters').getByRole('button', { name }).click();
      await rail.locator('.folder-line').filter({ hasText: 'web' }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
      await pinned.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Move down' }).click();
      expect(await listed.allTextContents().then(names => names.slice(0, 2))).toEqual([running.title, pi.title]);
      await capture('pins');
      await pinned.hover();
      await pinned.getByTitle('Unpin').click();
      await rail.locator('.folder-line').filter({ hasText: 'web' }).hover();
      await rail.locator('.folder-line').filter({ hasText: 'web' }).getByTitle('Unpin').click();
      await rail.getByText('Pinned', { exact: true }).waitFor({ state: 'hidden' });
      // A name that does not fit moves to its end while it is pointed at.
      const long = rail.locator('.session-line').filter({ hasText: 'Refresh the color palette' });
      await long.hover();
      await long.locator('[data-moving=end]').waitFor();
      await rail.locator('.folder-line').filter({ hasText: 'atlas' }).hover();
      await title('New session in atlas').click();
      await dialog.locator('select[name=tool]').waitFor();
      expect(await dialog.getByLabel('Project directory').inputValue()).toBe(pi.cwd);
      await capture('new-session');
      // The list opens with the first key and leads through the folders. Tab
      // completes a name, Enter takes the marked row, Escape closes only the list.
      const field = dialog.getByRole('combobox', { name: 'Project directory' });
      const choices = dialog.locator('.folder-list').getByRole('option');
      const rows = () => choices.locator('.truncate:first-of-type').allInnerTexts();
      const above = dirname(pi.cwd) + sep;
      await field.fill(above);
      await choices.getByText('design', { exact: true }).waitFor();
      expect(await rows()).toEqual(['One folder up', 'atlas', 'design', 'web']);
      await capture('new-session-folders');
      await field.pressSequentially('de');
      await field.press('Tab');
      await dialog.getByText('One folder up').waitFor();
      expect(await field.inputValue()).toBe(above + 'design' + sep);
      await field.press('ArrowDown');
      await field.press('Enter');
      expect(await field.inputValue()).toBe(above);
      await field.fill(above + 'nowhere');
      await dialog.getByText('This folder does not exist on the server.').waitFor();
      // Without a path the projects come first.
      await field.fill('');
      await field.press('ArrowDown');
      expect(await choices.first().getAttribute('aria-selected')).toBe('true');
      await capture('new-session-projects');
      await choices.filter({ hasText: pi.cwd }).click();
      expect(await field.inputValue()).toBe(pi.cwd);
      await field.press('ArrowDown');
      await field.press('Escape');
      expect([await choices.count(), await dialog.isVisible()]).toEqual([0, true]);
      await close();
      // Work in the background has a line of its own above the message box. It
      // is never a row that scrolls away with the messages.
      await rail.getByText('Add CSV import').click();
      const band = page.locator('.live-band');
      const work = (id: string) => band.locator('[data-part=' + id + ']');
      await work('commands').getByText('Run the browser tests').waitFor();
      await work('ended').getByText('1 failed').waitFor();
      await page.locator('.transcript').getByText('The checks are running.').waitFor();
      expect(await page.locator('.transcript').innerText()).not.toContain('Background agent');
      await capture('background-work');
      await title('Session status').click();
      const status = page.locator('.status-panel');
      await status.getByText('Review the error messages').waitFor();
      expect(await status.innerText()).not.toContain('Run the browser tests');
      await button('Close panel').click();
      const card = (name: string) => band.locator('.live-card').filter({ hasText: name });
      await work('agents').click();
      expect(await card('Review the error messages').innerText()).toMatch(/\d+m \d+s/);
      await band.getByRole('button', { name: 'Build the upload screen' }).click();
      await card('Tasks').getByText('Build the upload screen').waitFor();
      await work('commands').click();
      await card('Run the browser tests').getByText('imports a Shopify file').waitFor();
      await work('ended').click();
      // When it ended stands with how it ended, and both ends in full behind it.
      const outcome = card('Type-check the workspace').getByText(/^Failed · .*\d+:\d\d [AP]M$/);
      expect(await outcome.getAttribute('title')).toMatch(/^Started: .+\nFinished: .+/);
      await capture('background-work-open');
      await page.keyboard.press('Escape');
      await card('Type-check the workspace').waitFor({ state: 'hidden' });
      await work('ended').click();
      await band.getByRole('button', { name: 'Clear finished' }).click();
      await work('ended').waitFor({ state: 'hidden' });
      await page.reload();
      await work('commands').waitFor();
      expect(await work('ended').count()).toBe(0);
      const draft = page.getByLabel('Message', { exact: true });
      const transcript = page.locator('.transcript');
      const message = 'The provider is busy. Please try again later.';
      const retry = band.getByText('OpenCode is retrying.');
      // The wait began before anyone opened the session, and goes on while it is left.
      serve.setRetry(sessionID, 2, message);
      await rail.getByText('Review release notes').click();
      await transcript.getByText('seeded answer 2').waitFor();
      await band.getByTitle(message + ' (retry #2)').waitFor();
      await rail.getByText('Add CSV import').click();
      await work('commands').waitFor();
      await rail.getByText('Review release notes').click();
      await band.getByTitle(message + ' (retry #2)').waitFor();
      await capture('provider-retry');
      serve.setBusy(sessionID, true);
      await retry.waitFor({ state: 'hidden' });
      serve.setRetry(sessionID, 3, message);
      await band.getByTitle(message + ' (retry #3)').waitFor();
      await title('Stop').click();
      await retry.waitFor({ state: 'hidden' });
      serve.setBusy(sessionID, false);
      await title('Stop').waitFor({ state: 'hidden' });
      await draft.fill('/comp');
      await page.locator('.slash').getByText('/compact').click();
      await title('Send prompt').click();
      const summary = band.getByText('Summarizing the conversation to reduce context use…');
      await summary.waitFor();
      await title('Stop').waitFor();
      await band.getByRole('timer').filter({ hasText: /[1-9]\d*s/ }).waitFor();
      await capture('compact-progress');
      await rail.getByText('Add CSV import').click();
      await work('commands').waitFor();
      await rail.getByText('Review release notes').click();
      await summary.waitFor();
      await page.reload();
      await summary.waitFor();
      expect(await band.getByRole('timer').innerText()).not.toBe('0s');
      finish.resolve();
      await transcript.getByText('summary of the earlier conversation').waitFor();
      await transcript.getByText('Compaction complete').waitFor();
      await summary.waitFor({ state: 'hidden' });
      await page.reload();
      await transcript.getByText('summary of the earlier conversation').waitFor();
      expect(await band.isVisible()).toBe(false);
      await palette(page, 'All servers');
      await page.locator('.server-sessions').getByText(pi.title).waitFor();
      await capture('all-servers');
      await page.locator('.server-sessions').getByText(pi.title).click();
      await transcript.getByText(/Where does the search/).waitFor();
      await draft.fill('Check the watcher next.');
      const group = transcript.locator('.tool-group');
      await group.getByText('3 steps').waitFor();
      const failed = transcript.locator('.tool-action').filter({ hasText: 'Failed' });
      expect(await failed.innerText()).toContain('Check the file watcher');
      expect(await transcript.locator('.tool-output').count()).toBe(0);
      expect(await transcript.locator('.run-summary data').textContent()).toBe('12.8k');
      await transcript.locator('.katex-html').getByText('2', { exact: true }).waitFor();
      // A person's message shows its formulas, and keeps its lines and asterisks.
      const asked = transcript.locator('.mine p');
      await asked.locator('.katex').waitFor();
      expect(await asked.innerText()).toContain('rebuilt?\nOnly src/*.ts and lib/*.ts, for');
      await capture('conversation');
      const reply = transcript.locator('article.reply').filter({ hasText: 'two places' });
      const copyButton = reply.getByTitle('Copy Markdown');
      await transcript.focus();
      const copied = (expected: string) => eventually(async () => {
        const text = await app.evaluate(({ clipboard }) => clipboard.readText());
        expect(text.replaceAll('\r\n', '\n')).toBe(expected);
        return true;
      }, { what: 'copied Markdown' });
      async function copyReply(first: string, last = first, from = 0, to?: number) {
        await reply.evaluate((article, { first, last, from, to }) => {
          const range = document.createRange();
          const start = article.querySelector(first)!, end = article.querySelector(last)!;
          range.setStart(start.firstChild!, from);
          if (to == null) range.setEnd(end, end.childNodes.length);
          else range.setEnd(end.firstChild!, to);
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
        }, { first, last, from, to });
        await page.keyboard.press('ControlOrMeta+c');
      }
      await copyReply('p', 'table');
      await copied(introduction + '\n\n---\n\n' + triggers);
      await copyReply('th:last-child', 'td');
      await copied('|  | Work |\n| --- | --- |\n| Startup |  |');
      await copyReply('p:last-of-type', 'p a', 'The next step is to '.length, 5);
      await copied('check the [watch](https://example.com/watch)');
      await copyReply('p:last-of-type', 'pre code');
      await copied(instructions);
      await copyReply('pre code');
      await copied('bun test watcher.test.ts');
      await copyReply('.katex');
      await copied('$n^2$');
      await reply.getByRole('link', { name: 'watcher', exact: true }).evaluate(link => window.getSelection()!.selectAllChildren(link));
      await copyButton.click();
      await copied('[watcher](https://example.com/watch)');
      await transcript.locator('.run-summary').evaluate(footer => window.getSelection()!.selectAllChildren(footer));
      await copyButton.click();
      await copied(answer);
      await copyReply('p code');
      await copied('src/index.ts');
      await page.evaluate(() => window.getSelection()!.removeAllRanges());
      await copyButton.click();
      await copied(answer);
      await rail.getByText(running.title, { exact: true }).click({ modifiers: ['ControlOrMeta'] });
      await page.locator('.pane.focus .toolbar').getByText(running.title).waitFor();
      await capture('split');
      // A name is only shortened, even by a pixel, when the tabs fill their
      // row. On Windows the buttons of the window take a part of it.
      expect(await page.locator('.pane.focus .strip').evaluate(strip => {
        const tab = strip.querySelector('.tab')!, name = tab.querySelector('.truncate')!;
        const text = document.createRange();
        text.selectNodeContents(name);
        const cut = text.getBoundingClientRect().width - name.getBoundingClientRect().width > .02;
        return cut ? strip.getBoundingClientRect().right - tab.getBoundingClientRect().right : 0;
      })).toBeLessThan(4);
      await page.locator('.pane.focus .tab').click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Split down' }).waitFor();
      await capture('split-menu');
      await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
      await page.locator('.toast').waitFor({ state: 'hidden' });
      const steps = group.locator(':scope > summary');
      await steps.click();
      const actions = group.locator('.tool-action');
      const command = actions.filter({ hasText: 'Find the index entry points' });
      await command.locator('summary').click();
      const output = command.locator('.tool-output');
      await output.getByText(/src\/index\.ts:42:rebuildIndex/).waitFor();
      expect(await actions.count()).toBe(3);
      expect(await output.innerText()).not.toContain('\u001b');
      expect(await output.innerText()).not.toContain('"description"');
      await steps.scrollIntoViewIfNeeded();
      await capture('tools');
      // With Ctrl or Cmd any path in the text is a link.
      const source = page.locator('.panel .source');
      const line = () => source.locator('mark').evaluate(node => node.parentElement!.dataset.line);
      await output.getByText(/src\/index\.ts:42:rebuildIndex/).click({ modifiers: ['ControlOrMeta'], position: { x: 24, y: 5 } });
      await source.locator('mark').waitFor();
      expect(await line()).toBe('42');
      await button('Close panel').click();
      const place = await output.evaluate(el => {
        const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (texts.nextNode()) {
          const at = texts.currentNode.textContent!.indexOf('plan.txt:2');
          if (at === -1) continue;
          const name = new Range(), box = el.getBoundingClientRect();
          name.setStart(texts.currentNode, at);
          name.setEnd(texts.currentNode, at + 4);
          const { x, y, width, height } = name.getBoundingClientRect();
          return { x: x - box.x + width / 2, y: y - box.y + height / 2 };
        }
      });
      await output.click({ modifiers: ['ControlOrMeta'], position: place });
      await source.getByText('Read the index').waitFor();
      expect(await line()).toBe('2');
      // Its folder stays closed.
      await page.locator('.crumb').getByText('notes/', { exact: false }).waitFor();
      expect(await page.locator('.crumb').getByRole('button').count()).toBe(0);
      await button('Close panel').click();
      // A file in a reply opens with a click. An address asks first, unless
      // the key says it is meant.
      await transcript.locator('a.file-name').getByText('src/index.ts').click();
      await source.getByText('// startup').waitFor();
      await button('Close panel').click();
      await app.evaluate(({ dialog, shell }) => {
        const opened: string[] = [];
        Object.assign(globalThis, { opened });
        Object.assign(dialog, { showMessageBox: async () => { opened.push('asked'); return { response: 0 }; } });
        Object.assign(shell, { openExternal: async (url: string) => { opened.push(url); } });
      });
      const opened = () => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened);
      await transcript.getByRole('link', { name: 'watcher', exact: true }).click();
      await eventually(async () => (await opened()).join() === 'asked', { what: 'the question before leaving the app' });
      await transcript.getByRole('link', { name: 'watcher', exact: true }).click({ modifiers: ['ControlOrMeta'] });
      await eventually(async () => (await opened()).join() === 'asked,https://example.com/watch', { what: 'the address in the browser' });
      await command.locator('summary').click();
      const file = actions.filter({ hasText: 'Read index.ts' });
      await file.locator('summary').click();
      await file.getByText('watch(rebuildIndex);').waitFor();
      expect(await file.locator('.lines').innerText()).toBe('41\n42\n43');
      // A tool's own path opens the file at the line it read.
      await file.getByRole('button', { name: 'src/index.ts:41' }).click();
      await source.locator('mark').waitFor();
      expect(await source.evaluate(node => {
        const row = node.querySelector('mark')!.getBoundingClientRect();
        const view = node.getBoundingClientRect();
        return [Number(node.querySelector('mark')!.parentElement!.dataset.line),
          row.top >= view.top && row.bottom <= view.bottom];
      })).toEqual([41, true]);
      await source.locator('.syntax-comment').getByText('// startup').waitFor();
      await capture('source');
      await source.press('Control+f');
      await page.getByLabel('Find in file').fill('entry7');
      await page.locator('.source-tools').getByText('1/11').waitFor();
      await page.getByLabel('Find in file').press('Enter');
      await source.getByText('entry7', { exact: true }).waitFor();
      expect(await source.locator('mark').evaluate(node => node.parentElement!.dataset.line)).toBe('70');
      await button('Close panel').click();
      await file.locator('summary').click();
      const docs = actions.filter({ hasText: 'index refresh' });
      await docs.locator('summary').click();
      await docs.getByRole('cell', { name: 'File change' }).waitFor();
      await docs.getByRole('table').evaluate(table => table.scrollIntoView({ block: 'center' }));
      await capture('tool-table');
      await steps.click();
      await failed.locator('summary').click();
      await failed.getByText('Exit code 1').waitFor();
      expect(await failed.innerText()).toContain('No matching test files');
      await capture('tool-failure');
      await failed.locator('summary').click();
      await title('Find in session').click();
      await page.getByLabel('Search messages').fill('rebuilt');
      await dialog.locator('mark').first().waitFor();
      await capture('find');
      await close();
      for (const [label, name] of [
        ['Session status', 'status'], ['Browse files', 'files'], ['Review changes', 'changes'],
      ] as const) {
        await title(label).click();
        await button('Close panel').waitFor();
        if (name === 'status') {
          await status.getByRole('heading', { name: 'This conversation' }).waitFor();
          expect(await status.getByRole('meter', { name: 'Context used' }).getAttribute('value')).toBe('80');
          expect(await status.getByText('1.3M').getAttribute('value')).toBe('1340173');
          await status.getByText('12s', { exact: true }).waitFor();
          await status.getByText('$0.05', { exact: true }).waitFor();
          await status.getByRole('button', { name: 'Answers' }).click();
          expect(await status.getByRole('button', { name: 'Answers', pressed: true }).count()).toBe(1);
          await status.getByTitle('Use global setting').click();
        }
        if (name === 'files') {
          await page.locator('.panel .source').waitFor();
          await page.locator('.crumb').getByRole('button', { name: 'src' }).click();
          await page.getByRole('treeitem', { name: 'index.ts' }).waitFor();
          await page.getByRole('treeitem', { name: 'README.md' }).click();
          await page.getByRole('heading', { name: 'Atlas' }).waitFor();
          await page.locator('.doc-code .syntax-keyword').filter({ hasText: '\\section' }).waitFor();
          await button('Expand reader').click();
          await button('File tree').click();
          await page.getByRole('treeitem', { name: 'index.ts' }).waitFor();
          await capture('expanded-reader');
          await page.getByRole('treeitem', { name: 'CMakeLists.txt' }).click();
          await page.locator('.file-source .syntax-keyword').filter({ hasText: 'project' }).waitFor();
          await page.getByRole('treeitem', { name: 'config.yaml.example' }).click();
          await page.locator('.file-source .syntax-name').filter({ hasText: 'index' }).waitFor();
          await page.getByRole('treeitem', { name: 'reindex' }).click();
          await page.locator('.file-source .syntax-keyword').filter({ hasText: 'def' }).waitFor();
          await readFiles(page);
          await page.getByRole('treeitem', { name: 'README.md' }).click();
          await page.getByRole('heading', { name: 'Atlas' }).waitFor();
          await page.keyboard.press('Escape');
          await button('Expand reader').waitFor();
          await button('File tree').click();
        }
        await capture(name);
        await button('Close panel').click();
      }
      const report = join(pi.cwd, 'index-report.txt');
      writeFileSync(report, 'index entry '.repeat(100));
      expect((await api.post('/pi/bridge/send-file', { id: pi.id, path: report })).status).toBe(200);
      await page.locator('.tabs').getByTitle('More actions').click();
      await page.getByRole('menuitem', { name: 'Command palette' }).click();
      await dialog.getByText('Rename session', { exact: true }).waitFor();
      await capture('commands');
      await close();
      await palette(page, 'Search conversations');
      await page.getByLabel('Search messages').fill('rebuilt');
      await dialog.locator('mark').first().waitFor();
      await capture('search');
      await close();
      for (const [label, name] of [['Notifications', 'inbox'], ['Scheduled sends', 'schedule'], ['Transfers', 'transfers']] as const) {
        await palette(page, label);
        await heading(label);
        if (name === 'schedule') await page.getByText('No scheduled messages.').waitFor();
        await capture(name);
        if (name === 'schedule') {
          await button('Schedule new session').click();
          await dialog.locator('select[name=tool]').waitFor();
          await capture('schedule-form');
          await close();
        }
      }
      await title(broker.url).click();
      await page.getByRole('menuitem', { name: 'Manage servers' }).click();
      const server = page.locator('.settings-panel .setting.go').first();
      await server.getByText('Online').waitFor();
      await capture('servers');
      await server.click();
      await title('Rename').click();
      await page.getByLabel('Name', { exact: true }).fill('Studio');
      await button('Save').click();
      await rail.getByText('Studio').waitFor();
      await button('Add address').click();
      await page.getByLabel('Alternate address').waitFor();
      await capture('server');
      const settings = () => rail.getByTitle('Settings', { exact: true }).click();
      await settings();
      await heading('Settings');
      await capture('settings');
      const preferences = page.locator('.settings-index');
      const pick = (name: string) => preferences.getByRole('button', { name, exact: true }).click();
      await pick('Servers');
      await server.click();
      const part = (name: string) => page.locator('.settings-panel .segments').getByRole('button', { name }).click();
      await part('Agents');
      await button('Restart everything').waitFor();
      await capture('server-agents');
      await part('Storage');
      const files = page.getByRole('checkbox', { name: 'Files and artifacts' });
      await files.waitFor();
      expect(await files.isChecked()).toBe(false);
      expect(await button('Review cleanup').isDisabled()).toBe(true);
      await files.check();
      await button('Review cleanup').click();
      await page.locator('.storage li').getByText('index-report.txt').waitFor();
      await capture('storage-review');
      await button('Remove 1.2 KB').click();
      await page.getByText(/Removed 1 .*Failed 0 .*Freed 1.2 KB/).waitFor();
      await page.locator('.storage').getByText(/0 bytes · 0 files/).first().waitFor();
      expect(readFileSync(report, 'utf8')).toBe('index entry '.repeat(100));

      await pick('Servers');
      await button('Add proxy profile').click();
      await dialog.getByLabel('Proxy name').fill('Office');
      await dialog.getByLabel('Proxy address').fill(broker.url);
      await dialog.getByRole('button', { name: 'Save' }).click();
      await page.locator('.settings-panel').getByText('Office').waitFor();
      await server.click();
      await button('Add address').click();
      await page.locator('select[name=proxyId]').selectOption({ label: 'Office' });
      expect(await page.locator('select[name=proxyId] option:checked').innerText()).toBe('Office');
      // Search leads to a setting on another page.
      await page.getByLabel('Search settings').fill('assistant');
      await preferences.getByRole('button', { name: /Assistant messages/ }).click();
      await page.getByRole('combobox', { name: 'Assistant messages' }).selectOption('final');
      await page.getByLabel('Search settings').fill('');
      await pick('Appearance');
      await page.getByRole('combobox', { name: 'Text size' }).selectOption('17');
      // Glass is the default, unless the system turns transparency off.
      const look = () => page.evaluate(() => [document.documentElement.dataset.glass,
        matchMedia('(prefers-reduced-transparency: reduce)').matches ? 'solid' : 'liquid']);
      const [glass, wanted] = await look();
      expect(glass).toBe(wanted);
      const material = page.getByRole('combobox', { name: /menus$/i });
      await material.click();
      await page.locator('option:focus').press('Escape');
      expect(await material.evaluate(list => list.matches(':open'))).toBe(false);
      await material.selectOption('solid');
      expect((await look())[0]).toBe('solid');
      expect(await page.locator('html[data-see-through]').count()).toBe(0);
      // Like an editor, Ctrl + and − zoom the window and leave the text size alone.
      const width = await page.evaluate(() => innerWidth);
      // Keys from the test protocol skip the main process, where the window zooms.
      const zoom = (keyCode: string) => app.evaluate(({ BrowserWindow }, key) => {
        BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: ['control'] });
      }, keyCode);
      await zoom('=');
      await page.getByRole('status').getByText('Zoom 110%').waitFor();
      expect(await page.evaluate(() => innerWidth)).toBeLessThan(width);
      expect(await page.getByRole('combobox', { name: 'Text size' }).inputValue()).toBe('17');
      await zoom('0');
      await page.getByRole('status').getByText('Zoom 100%').waitFor();
      expect(await page.evaluate(() => innerWidth)).toBe(width);
      for (const [label, name] of [
        ['Notifications', 'alerts'], ['Conversation', 'conversation'], ['Usage overview', 'agents'], ['General', 'general'],
      ] as const) {
        await pick(label);
        await page.locator('.settings-panel').getByRole('heading').first().waitFor();
        await page.locator('.settings-panel .empty').first().waitFor({ state: 'hidden' });
        if (name === 'alerts') {
          // Noisy types start off, as on every other client.
          expect(await page.getByLabel('Permission requests', { exact: true }).isChecked()).toBe(true);
          expect(await page.getByLabel('Runtime updates', { exact: true }).isChecked()).toBe(false);
        }
        if (name === 'agents') {
          await pools.getByText('Claude/GPT').waitFor();
          expect(await pools.locator('.quota b').allTextContents()).toEqual(['48%', '62%']);
          const reset = page.locator('.quotas time').first();
          expect(await reset.getAttribute('datetime')).toBe(new Date(1_900_000_000_000).toISOString());
        }
        await capture('settings-' + name);
      }
      await pick('Conversation');
      expect(await page.getByRole('combobox', { name: 'Assistant messages' }).inputValue()).toBe('final');
      await pick('Usage overview');
      await heading('Usage overview');
      const agents = page.getByRole('region', { name: 'Agents' });
      await agents.getByText('Codex', { exact: true }).waitFor();
      expect(await page.locator('.metrics data').allTextContents()).toEqual(['19.9B', '129K']);
      expect(await agents.locator('tbody th .truncate').allTextContents()).toEqual(['claude', 'Codex', 'openclaw']);
      expect(await agents.locator('tbody td').first().textContent()).toBe('10.1B');
      const opus = page.getByRole('region', { name: 'Models' }).getByRole('row', { name: /claude-opus-5/ });
      expect(await opus.locator('td').allTextContents()).toEqual(['8.0B', '$5,147', '33.2K', '40%']);
      // Usage nobody linked to a project is still counted, in a row of its own.
      expect(await page.getByRole('region', { name: 'Projects' }).locator('tbody th').allTextContents())
        .toEqual(['atlas', 'atlas_private', 'Without a project']);
      await capture('usage');
      await page.locator('.metrics button').filter({ hasText: 'Messages' }).click();
      expect(await agents.getByRole('row', { name: /openclaw/ }).locator('td[aria-current]').textContent()).toBe('—');
      await page.getByRole('heading', { name: /Peak hour.*23:00/ }).waitFor();
      await button('Share').click();
      const preview = dialog.getByRole('img');
      const cost = dialog.getByRole('switch', { name: 'Show cost' });
      expect(await cost.isChecked()).toBe(false);
      expect(await preview.getAttribute('aria-label')).toContain('19.9B');
      expect(await preview.getAttribute('aria-label')).not.toMatch(/cost|\$|Studio|atlas/i);
      await capture('usage-share');
      const image = join(broker.paths.root, 'usage.png');
      await app.evaluate(({ dialog }, filePath) => {
        const previous = dialog.showSaveDialog;
        Object.assign(dialog, { showSaveDialog: async () => {
          dialog.showSaveDialog = previous;
          return { canceled: false, filePath };
        } });
      }, image);
      await button('Save image').click();
      await dialog.getByText('Image saved').waitFor();
      expect(readFileSync(image).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(await app.evaluate(({ nativeImage }, file) => nativeImage.createFromPath(file).getSize(), image))
        .toEqual({ width: 720, height: 1280 });
      await cost.click();
      expect(await preview.getAttribute('aria-label')).toContain('$12,976.51');
      await close();
      await title('Previous period').click();
      const days = page.locator('.over-time .hour');
      await days.nth(6).focus();
      await page.keyboard.press('ArrowLeft');
      const reading = await days.nth(5).getAttribute('aria-label');
      expect(reading).toMatch(/\d Messages$/);
      expect(await page.locator('.over-time .hour:focus').getAttribute('aria-label')).toBe(reading);
      await page.keyboard.press('Enter');
      await page.locator('.usage-range').getByText(reading!.split(' · ')[0]!, { exact: true }).waitFor();
      expect(await button('Day').getAttribute('aria-pressed')).toBe('true');
      await pick('About');
      // A newer version of the app, first for a copy its user downloaded, then
      // for the one "cosy update" replaces together with the server.
      const offer = (managed: boolean) => app.evaluate(({ ipcMain, BrowserWindow }, managed) => {
        for (const name of ['release', 'release-new']) ipcMain.removeHandler(name);
        ipcMain.handle('release', () => ({ latest: '99.0.0', managed }));
        ipcMain.handle('release-new', () => ({ version: '99.0.0', say: true }));
        for (const window of BrowserWindow.getAllWindows()) window.webContents.send('release-new');
      }, managed);
      await offer(false);
      await page.locator('.toast').getByText('cosyncing 99.0.0 is available', { exact: true }).waitFor();
      await page.locator('.toast').getByRole('button', { name: 'Updates' }).click();
      await heading('Updates');
      const own = page.locator('.group').filter({ hasText: 'This app' });
      await own.getByRole('button', { name: 'Download update', exact: true }).waitFor();
      await offer(true);
      await own.getByRole('button', { name: 'Check for updates', exact: true }).click();
      await own.locator('code').getByText('cosy update', { exact: true }).waitFor();
      expect(await own.getByRole('button', { name: 'Download update', exact: true }).count()).toBe(0);
      await capture('updates');
      await settings();
      await pick('Keyboard Shortcuts');
      await heading('Keyboard Shortcuts');
      await capture('shortcuts');
      await pick('Appearance');
      await page.locator('.themes label').filter({ hasText: 'Dark' }).click();
      await page.locator('html[data-theme=dark]').waitFor();
      await capture('settings-dark');
      // The state of a session is a dot on its logo, in a color of choice or none.
      await running.hello();
      await running.emit({ t: 'status', running: true });
      const state = rail.locator('.session-line').filter({ hasText: running.title }).locator('.who').getByRole('img', { name: 'Working' });
      await state.waitFor();
      const colors = page.getByRole('group', { name: 'Working' }).locator('label');
      await colors.filter({ hasText: 'None' }).click();
      await state.waitFor({ state: 'hidden' });
      await colors.nth(1).click();
      await state.waitFor();
      expect(await state.evaluate(node => getComputedStyle(node, '::before').backgroundColor)).toBe('rgb(52, 201, 107)');
      await rail.locator('.brand').click();
      await heading('Your day, in sync.');
      await capture('overview-dark');
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(560, 690));
      await rail.waitFor({ state: 'hidden' });
      await capture('overview-compact');
      await title('Toggle sidebar').click();
      await rail.getByText(pi.title, { exact: true }).click();
      await draft.waitFor();
      expect(await draft.inputValue()).toBe('Check the watcher next.');
      // Both display choices reach the open conversation.
      expect(await transcript.locator('.tool-group').count()).toBe(0);
      expect(await transcript.locator('.row').first().evaluate(row => getComputedStyle(row).fontSize)).toBe('17px');
      await capture('conversation-compact');
      await page.keyboard.press('Control+4');
      await heading('Settings');
      await capture('settings-compact');
      await pick('Appearance');
      await page.locator('.page').getByRole('button', { name: 'Reset appearance' }).click();
      expect(await page.getByRole('radio', { name: 'System' }).isChecked()).toBe(true);
      expect(await page.getByRole('group', { name: 'Working' }).getByRole('radio', { name: 'Blue' }).isChecked()).toBe(true);
      await page.reload();
      await heading('Settings');
      await page.keyboard.press('Control+1');
      await draft.waitFor();
      await page.keyboard.press('Control+4');
      await heading('Settings');
      await pick('Conversation');
      expect(await page.getByRole('combobox', { name: 'Assistant messages' }).inputValue()).toBe('final');

      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1480, 960));
      const remote = startFakeTokdash();
      // Another time zone and different hours, but the same daily readings for the weekly report.
      const timezone = insights.timezone === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo';
      remote.answer('insights', { json: { ...insights, timezone, hourly: { buckets: buckets.map(b => ({ ...b, tokens: b.tokens * 2 })) } } });
      remote.answer('quota', { json: quotaState({ codex: quotaProvider('codex', [
        quotaBucket('5h', 8, { account: 'default', resets_at: 1_900_000_030, captured_at: 1_799_999_900 }),
      ], { status: 'failed', updated_at: 1_800_000_100 }) }) });
      const second = await startBroker({ name: 'workspace-reports', token: true, env: { COSYNCING_TOKDASH_URL: remote.url } })
        .catch(async e => { await remote.stop(); throw e; });
      try {
        await title(broker.url).click();
        await page.getByRole('menuitem', { name: 'Add server' }).click();
        await forget(page);
        await page.getByLabel('Server address').fill(second.url);
        await page.getByLabel('Access token').fill(second.token!);
        await button('Connect').click();
        await overview.getByRole('button', { name: 'All servers', pressed: true }).waitFor();
        const codex = overview.locator('.quotas section').filter({ hasText: 'Codex' });
        await codex.getByText(/Studio, /).waitFor();
        expect(await codex.count()).toBe(1);
        expect(await codex.locator('.quota b').innerText()).toBe('60%');
        await overview.getByText('2 of 2 reporting').waitFor();
        expect(await overview.locator('.legend .elsewhere').innerText()).toMatch(/19\.9B\s*Another time zone, not in the chart/);
        expect(await dailyTokens.textContent()).toBe('39.8B');
        expect(await hours.count()).toBe(24);
        expect(await hours.first().locator(':scope > i').count()).toBe(1);
        expect(await hours.first().locator('.hour-tip span').allTextContents()).toEqual(['Studio1.0M']);
        expect(await overview.locator('.hour-table thead th').allTextContents()).toEqual(['Time', 'Studio']);
        await capture('overview-all');
        await queue.locator('.queue-row').filter({ hasText: pi.title }).filter({ hasText: 'Studio' }).click();
        await title(broker.url).waitFor();
        await transcript.getByText('Where does the search index get rebuilt?').waitFor();
        await settings();
        await pick('Usage overview');
        await page.locator('.usage-head').getByRole('button', { name: 'All servers', pressed: true }).waitFor();
        await button('Day').click();
        await page.locator('.metrics data').getByText('39.8B', { exact: true }).waitFor();
        // Two servers that read the same usage do not double it.
        await button('Week').click();
        await page.locator('.metrics data').getByText('19.9B', { exact: true }).waitFor();
        await page.getByText('Counted once, because it is the same usage: ').waitFor();
      } finally { await Promise.all([second.stop(), remote.stop()]); }
    });
  } finally { finish.resolve(); serve.stop(); await Promise.all([broker.stop(), usage.stop()]); }
});

async function chooseDatabase(app: ElectronApplication, page: Page, file: string) {
  await app.evaluate(({ dialog }, path) => {
    const previous = dialog.showOpenDialog;
    Object.assign(dialog, { showOpenDialog: async () => {
      dialog.showOpenDialog = previous;
      return { canceled: false, filePaths: [path] };
    } });
  }, file);
  await page.getByRole('button', { name: 'Choose the file' }).click();
}

test('continue a draft from an open previous app and pair with a newly installed server', async () => {
  const broker = await startBroker({ name: 'workspace-import' });
  try {
    const session = await reviewQueue(broker);
    const documents = join(broker.paths.home, 'Documents');
    mkdirSync(documents, { recursive: true });
    const path = join(documents, 'cosyncing_client.sqlite');
    const db = new Database(path);
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        PRAGMA user_version=21;
        CREATE TABLE app_setting_rows (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE broker_profile_rows (id TEXT PRIMARY KEY, display_name TEXT, base_uri TEXT, incarnation_id TEXT,
          credential_key TEXT, last_used_at INTEGER, created_at INTEGER);
        CREATE TABLE broker_route_servers (profile TEXT PRIMARY KEY, incarnation TEXT, payload TEXT);
        CREATE TABLE broker_proxy_profiles (id TEXT PRIMARY KEY, payload TEXT);
        CREATE TABLE session_draft_rows (broker_profile_id TEXT, tool TEXT, session_id TEXT, draft_text TEXT, submitted_client_message_id TEXT);
        PRAGMA wal_checkpoint(TRUNCATE);`);
      db.query("INSERT INTO broker_profile_rows VALUES ('work','Work desk',?,'current',NULL,2,1)").run(broker.url);
      db.exec(`INSERT INTO broker_profile_rows VALUES ('away','Away desk','https://away.invalid','next','unavailable',3,1);
        INSERT INTO app_setting_rows VALUES ('active_broker_profile_id','work'),('ui_density','compact'),
        ('conversation_display','{"fontSize":17,"readingWidth":true}'),('notification_type:question','1,0,0'),
        ('attention_feed_enabled_profile:d29yaw','false'),('other','ignored-data')`);
      db.query("INSERT INTO session_draft_rows VALUES (?,'pi',?,'Finish reviewing the queue',NULL)")
        .run('work@' + encodeURIComponent(broker.url) + '#current', session.id);
      db.query("INSERT INTO session_draft_rows VALUES (?,'pi',?,'An older draft',NULL)")
        .run('work@' + encodeURIComponent(broker.url) + '#retired', session.id);
      async function forgetServer(page: Page, origin: string) {
        await page.locator('.server > button[aria-haspopup=menu]').click();
        await page.getByRole('menuitem', { name: 'Manage servers' }).click();
        page.once('dialog', confirm => void confirm.accept());
        const row = page.locator('.settings-panel .setting.go').filter({ hasText: origin });
        await row.click();
        await page.getByRole('button', { name: 'Forget server' }).click();
        // Its page closes at once. When the removal is done the row goes, and a window on that server moves on.
        await page.locator('.server-head').waitFor({ state: 'hidden' });
        await row.waitFor({ state: 'hidden' });
        await page.locator(`.server > button[title="${origin}"]`).waitFor({ state: 'hidden' });
      }
      await desktop(broker, undefined, async (app, page) => {
        // Linux uses the isolated HOME. Other systems resolve native known folders.
        const take = page.getByRole('button', { name: 'Bring over', exact: true });
        if (process.platform !== 'linux') {
          await chooseDatabase(app, page, path);
          await page.getByText('Away desk, Work desk').waitFor();
          await take.click();
        }
        await page.getByRole('heading', { name: 'Ready to continue' }).waitFor();
        await page.getByText('2 servers added').waitFor();
        await page.getByText('1 draft brought over').waitFor();
        await page.getByText('Away desk needs you to sign in again').waitFor();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        const current = page.locator('.server > button[aria-haspopup=menu]');
        await page.locator('.scope').getByRole('button', { name: 'This server' }).click();
        await current.getByText('Work desk').click();
        await page.getByRole('menuitemradio').first().waitFor();
        expect(await page.getByRole('menuitemradio').locator('strong').allTextContents()).toEqual(['Away desk', 'Work desk']);
        await page.getByRole('menuitemradio', { name: /Away desk/ }).click();
        await page.locator('.server').getByRole('button', { name: 'Sign in again' }).waitFor();
        await current.click();
        await page.getByRole('menuitemradio', { name: /Work desk/ }).click();
        await page.getByRole('navigation').getByText(session.title, { exact: true }).click();
        const message = page.getByLabel('Message', { exact: true });
        await page.locator('.composer button.primary:enabled').waitFor();
        expect(await message.inputValue()).toBe('Finish reviewing the queue');
        await message.fill('Keep this newer edit');
        await page.getByRole('navigation').getByTitle('Settings', { exact: true }).click();
        await page.getByRole('button', { name: 'General', exact: true }).click();
        if (process.platform === 'linux') await page.getByRole('button', { name: 'Review', exact: true }).click();
        else await chooseDatabase(app, page, path);
        await take.click();
        await page.locator('.outcome').filter({ hasText: 'Already here' }).getByText('Away desk, Work desk').waitFor();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await page.getByRole('navigation').getByText(session.title, { exact: true }).click();
        expect(await message.inputValue()).toBe('Keep this newer edit');
        expect(await page.evaluate(() => JSON.stringify(localStorage).includes('ignored-data'))).toBe(false);
        expect(db.query('SELECT count(*) AS n FROM session_draft_rows').get()).toEqual({ n: 2 });

        // Keep the test keyring entirely inside this main process on headless hosts.
        await app.evaluate(({ safeStorage }) => {
          const vault = new Map<string, string>();
          Object.assign(safeStorage, {
            getSelectedStorageBackend: () => 'gnome_libsecret', isAsyncEncryptionAvailable: async () => true,
            encryptStringAsync: async (value: string) => {
              const id = crypto.randomUUID();
              vault.set(id, value);
              return Buffer.from(id);
            },
            decryptStringAsync: async (id: Buffer) => ({ result: vault.get(id.toString()) }),
          });
        });
        // On a Mac the app uses the system's own tool, here with a keychain of this home.
        if (process.platform === 'darwin') {
          const keychain = join(broker.paths.home, 'Library/Keychains/login.keychain-db');
          for (const folder of ['Keychains', 'Preferences']) mkdirSync(join(broker.paths.home, 'Library', folder), { recursive: true });
          for (const args of [['create-keychain', '-p', 'test', keychain], ['list-keychains', '-d', 'user', '-s', keychain],
            ['default-keychain', '-d', 'user', '-s', keychain], ['unlock-keychain', '-p', 'test', keychain], ['set-keychain-settings', keychain]]) {
            execFileSync('/usr/bin/security', args, { env: { ...process.env, HOME: broker.paths.home }, timeout: 20000 });
          }
        }
        const installed = await startBroker({ name: 'workspace-installer', token: true });
        try {
          const paired = await PiBridgeSession.open(installed.client(), installed.paths.root, 'local', { title: 'Installed workspace' });
          await paired.client.waitForSession(s => s.id === paired.id);
          const { qr, expiresAt } = await createOffer(paired.client, { brokerUrl: installed.url });
          const home = join(broker.paths.root, 'desktop-server');
          atomicWriteJsonOwnerOnly(join(home, 'client-pairing.json'),
            { schemaVersion: 1, qr, brokerUrl: installed.url, expiresAt });
          await page.getByTitle(installed.url, { exact: true }).waitFor();
          await page.getByRole('navigation').getByText(paired.title, { exact: true }).waitFor();
          expect(readdirSync(home).some(name => name.startsWith('client-pairing.json'))).toBe(false);
          if (process.platform === 'darwin') {
            const servers = JSON.parse(readFileSync(join(await app.evaluate(({ app }) => app.getPath('userData')), 'servers.json'), 'utf8'));
            expect(servers.find((server: { origin: string }) => server.origin === installed.url).sealed).toStartWith('mac1:');
          }
          expect(await page.evaluate(() => JSON.stringify(localStorage).includes('cosyncing://pair'))).toBe(false);
          for (const origin of [installed.url, 'https://away.invalid', broker.url]) await forgetServer(page, origin);
          await page.getByLabel('Server address').waitFor();

          // The bootstrapper and launcher are local. Pair with the isolated broker for real.
          const windows = process.platform === 'win32';
          atomicWriteOwnerOnly(join(home, windows ? 'install-server.ps1' : 'install-server.sh'),
            windows ? 'Write-Output "Server files ready"' : 'echo "Server files ready"');
          const launcher = join(home, windows ? 'bin/cosy.cmd' : 'shell-bin/cosy');
          atomicWriteOwnerOnly(launcher, windows ?
            '@echo off\r\necho token=discard-me\r\necho cosyncing://pair/discard-me\r\necho Setup needs more space\r\nexit /b 1\r\n' :
            '#!/bin/sh\necho token=discard-me\necho cosyncing://pair/discard-me\necho Setup needs more space\nexit 1\n', { mode: 0o700 });
          await page.getByRole('button', { name: 'Set up', exact: true }).click();
          await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
          expect(await page.locator('.steps .done').count()).toBe(2);
          await page.reload();
          await page.locator('.steps .failed').getByText('Setup needs more space').waitFor();
          await page.getByRole('button', { name: 'Copy details' }).click();
          await page.getByRole('button', { name: 'Details copied' }).waitFor();
          const details = await app.evaluate(({ clipboard }) => clipboard.readText());
          expect(details).toContain('Setup needs more space');
          expect(details).not.toContain('discard-me');

          // A launcher can return zero even when setup reported a rollback.
          const failure = ['[failed] Setup rolled back.', '[failure] reason=The service did not open its port.',
            '[failure] diagnostic=last-setup-failure.json'];
          atomicWriteOwnerOnly(launcher, windows ?
            '@echo off\r\n' + failure.map(line => 'echo ' + line + '\r\n').join('') + 'exit /b 0\r\n' :
            '#!/bin/sh\n' + failure.map(line => "echo '" + line + "'\n").join('') + 'exit 0\n', { mode: 0o700 });
          await page.getByRole('button', { name: 'Retry', exact: true }).click();
          await page.locator('.steps .failed').getByText('The service did not open its port.', { exact: true }).waitFor();
          expect(await page.locator('.steps .done').count()).toBe(2);

          const fresh = await createOffer(paired.client, { brokerUrl: installed.url });
          atomicWriteJsonOwnerOnly(join(home, 'offer.json'), {
            schemaVersion: 1, qr: fresh.qr, brokerUrl: installed.url, expiresAt: fresh.expiresAt,
          });
          atomicWriteJsonOwnerOnly(join(home, 'ready.json'), { product: 'cosyncing', listener: { ready: false, url: installed.url } });
          atomicWriteOwnerOnly(launcher, windows ? `@echo off
if "%*"=="setup --yes --accept-managed-runtime-ownership" exit /b 0
if "%1"=="status" type "%COSYNCING_HOME%\\ready.json"
if "%1"=="pair" type "%COSYNCING_HOME%\\offer.json"
` : `#!/bin/sh
case "$*" in
  "setup --yes --accept-managed-runtime-ownership") exit 0 ;;
  status*) cat "$COSYNCING_HOME/ready.json" ;;
  pair*) cat "$COSYNCING_HOME/offer.json" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
          await page.getByRole('button', { name: 'Retry', exact: true }).click();
          await page.locator('.steps .failed').getByText('The local server did not become ready.').waitFor();
          expect(await page.locator('.steps .done').count()).toBe(2);
          atomicWriteJsonOwnerOnly(join(home, 'ready.json'), { product: 'cosyncing', listener: { ready: true, url: installed.url } });
          await page.getByRole('button', { name: 'Retry', exact: true }).click();
          await page.getByTitle(installed.url, { exact: true }).waitFor();
          await page.getByRole('navigation').getByText(paired.title, { exact: true }).waitFor();
          await forgetServer(page, installed.url);
        } finally { await installed.stop(); }
      });
      if (process.platform !== 'linux') return;
      await desktop(broker, broker.url, async (_, page) => {
        await page.getByTitle(broker.url, { exact: true }).click();
        await page.getByRole('menuitem', { name: 'Manage servers' }).click();
        await page.locator('.settings-panel .setting.go').filter({ hasText: broker.url }).click();
        await page.getByTitle('Rename', { exact: true }).click();
        await page.getByLabel('Name', { exact: true }).fill('My desk');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByRole('navigation').getByText(session.title, { exact: true }).click();
        await page.getByLabel('Message', { exact: true }).fill('Keep this tab and draft');
      });
      db.exec(`UPDATE broker_profile_rows SET id='office',display_name='Old name' WHERE id='work';
        UPDATE broker_profile_rows SET id='remote' WHERE id='away';
        INSERT INTO broker_profile_rows VALUES ('study','Study','https://study.invalid','new',NULL,4,1)`);
      await desktop(broker, undefined, async (_, page) => {
        await page.getByText(/2 servers added from the previous app.*Study.*Away desk/).waitFor();
        expect(await page.getByLabel('Message', { exact: true }).inputValue()).toBe('Keep this tab and draft');
        await page.getByTitle(broker.url, { exact: true }).click();
        await page.getByRole('menuitemradio', { name: /Away desk/ }).waitFor();
        const names = await page.getByRole('menuitemradio').locator('strong').allTextContents();
        expect(names).toEqual(['My desk', 'Study', 'Away desk']);
        await page.keyboard.press('Escape');
        await forgetServer(page, 'https://away.invalid');
        await page.getByTitle(broker.url, { exact: true }).waitFor();
      });
      // A later addition makes the next scan observable even when Away stays forgotten.
      db.exec("INSERT INTO broker_profile_rows VALUES ('lab','Lab','https://lab.invalid','new',NULL,5,1)");
      await desktop(broker, undefined, async (_, page) => {
        await page.getByText(/1 server added from the previous app.*Lab/).waitFor();
        await page.getByTitle(broker.url, { exact: true }).click();
        await page.getByRole('menuitemradio', { name: /Lab/ }).waitFor();
        expect(await page.getByRole('menuitemradio', { name: /Away desk/ }).count()).toBe(0);
        await page.keyboard.press('Escape');
        await page.getByRole('navigation').getByTitle('Settings', { exact: true }).click();
        await page.getByRole('button', { name: 'General', exact: true }).click();
        await page.getByRole('button', { name: 'Review', exact: true }).click();
        await page.getByRole('button', { name: 'Bring over', exact: true }).click();
        await page.getByText('Away desk needs you to sign in again').waitFor();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await page.getByTitle(broker.url, { exact: true }).click();
        await page.getByRole('menuitemradio', { name: /Away desk/ }).waitFor();
      });
    } finally { db.close(); }
  } finally { await broker.stop(); }
});
