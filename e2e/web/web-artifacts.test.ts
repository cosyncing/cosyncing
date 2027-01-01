/**
 * A file the agent sends shows up on exactly the session that sent it, and the
 * user can keep and download it.
 *
 * Real brokers serve the built Flutter client; the Pi bridge is the agent.
 * Chromium shows what the user sees: the owner's session carries a delivered
 * file, a peer session in the same folder never does, the file survives a
 * broker outage and restart, a failing Files route never takes the Chat action
 * away, an over-limit response never reaches the download path, a transient
 * failure can be retried into exact bytes, and a different broker never shows
 * another broker's file even for the same native session id.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Browser, Download, Locator, Page } from 'playwright-core';
import { type Broker, eventually } from '../harness/index.ts';
import { collectBrowserErrors, fillFlutterTextField, launchBrowser, newScenarioContext, waitForFlutter } from '../harness/browser.ts';
import { startWebBroker } from '../harness/web-scenario.ts';
import { writeMediaFixtures } from '../harness/media-fixtures.ts';
import { startFakeTokdash } from '../harness/fakes/tokdash.ts';

const REPORT_BYTES = Buffer.from('exact browser download bytes\n', 'utf8');

interface Fixture {
  a: Broker;
  b: Broker;
  ownerId: string;
  peerId: string;
  workspace: string;
  /** Re-register both sessions on A (after a restart). */
  rehelloA(): Promise<void>;
  sameOwnerIdOnB: string;
  dispose(): Promise<void>;
}

/** Two brokers; on A an owner session that was sent a file and a peer session in the same folder. */
async function startFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-e2e-web-artifacts-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const reportPath = join(workspace, 'report.txt');
  writeFileSync(reportPath, REPORT_BYTES);
  const sessionsRoot = join(root, 'pi-sessions');
  mkdirSync(sessionsRoot, { recursive: true });
  const files = { owner: join(sessionsRoot, 'owner.jsonl'), peer: join(sessionsRoot, 'peer.jsonl') };
  for (const [name, file] of Object.entries(files)) {
    writeFileSync(file, [
      { type: 'session', version: 3, id: name, cwd: workspace },
      { type: 'session_info', id: 'name', parentId: null, name: `Artifact ${name}` },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  }
  const tokdash = startFakeTokdash();
  const [a, b] = await Promise.all([
    startWebBroker({ name: 'web-art-a', env: { COSYNCING_FS_REMOTE_ENABLED: '1', COSYNCING_TOKDASH_URL: tokdash.url, COSYNCING_PI_SESSIONS_ROOT: sessionsRoot } }),
    startWebBroker({ name: 'web-art-b', env: { COSYNCING_FS_REMOTE_ENABLED: '1', COSYNCING_TOKDASH_URL: tokdash.url, COSYNCING_PI_SESSIONS_ROOT: sessionsRoot } }),
  ]);
  const hello = async (broker: Broker, file: string, title: string, row: string): Promise<string> => {
    const response = await broker.client().post('/pi/bridge/hello', {
      sessionFile: file,
      cwd: workspace,
      title,
      history: [{ t: 'user', key: `${title}-row`, text: row }],
    });
    expect(response.status).toBe(200);
    return String(response.body.id);
  };
  const ownerId = await hello(a, files.owner, 'Artifact owner', 'owner session row');
  const peerId = await hello(a, files.peer, 'Artifact peer', 'peer session row');
  const sameOwnerIdOnB = await hello(b, files.owner, 'Artifact owner', 'owner session row');
  expect(sameOwnerIdOnB).toBe(ownerId);
  const sent = await a.client().post('/pi/bridge/send-file', { id: ownerId, path: reportPath });
  expect(sent.status).toBe(200);
  return {
    a, b, ownerId, peerId, workspace, sameOwnerIdOnB,
    async rehelloA() {
      await hello(a, files.owner, 'Artifact owner', 'owner session row');
      await hello(a, files.peer, 'Artifact peer', 'peer session row');
    },
    async dispose() {
      await Promise.all([a.stop(), b.stop()]);
      await tokdash.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const transcriptDownload = (page: Page): Locator =>
  // Wide layouts keep Chat beside Files, so both have a Download action. The
  // one on the delivered file's row names its file.
  page.getByRole('button', { name: /^Download\s+report\.txt$/ });

/** The transcript row of a delivered file, which opens it. */
const transcriptFile = (page: Page, name: string): Locator =>
  page.getByRole('button', { name: new RegExp(`(?:^|\\s)${name.replaceAll('.', '\\.')}\\s+Sent to you\\b`) });

/** A file's row in the Files view: its name and its size. The folder stands below what was sent. */
const folderFile = (page: Page, name: string): Locator =>
  page.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}(?:\\s+[\\d.,]+ (?:bytes?|[KMG]B))?$`) }).last();

/** Closes the open document: a button of its bar, on a phone an entry of its menu. */
async function closeDocument(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1440) < 840) {
    await page.getByRole('button', { name: 'More file actions', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();
}

const sessionTab = (page: Page, title: string): Locator => page.locator(`[role="group"][aria-label="${title}"]`);

async function openView(page: Page, view: 'Chat' | 'Files'): Promise<void> {
  await page.getByRole('button', { name: 'Views and display options', exact: true }).click();
  if ((page.viewportSize()?.width ?? 1440) >= 600) {
    await page.getByRole('menuitem', { name: view, exact: true }).click();
    return;
  }
  // On a phone the views are tiles of the session's sheet, over everything else.
  await page.getByRole('switch', { name: 'Hide tool calls', exact: true }).waitFor();
  await page.getByRole('button', { name: view, exact: true }).last().click();
}

/**
 * Open a session from the roster, as the user does. Keep the current document
 * when switching tabs; the outage/restart scenario explicitly reloads to prove
 * durable membership. Re-resolve semantics nodes when the roster repaints.
 */
async function openFromRoster(page: Page, origin: string, title: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const route = `${origin}/cosy/#/sessions`;
  if (!page.url().startsWith(route)) {
    await page.goto(route, { waitUntil: 'domcontentloaded' });
  }
  await waitForFlutter(page);
  await eventually(async () => {
    if (await sessionTab(page, title).count() > 0) return true;
    try {
      const row = page.getByRole('button', { name: title, exact: false });
      if (!(await row.first().isVisible().catch(() => false))) {
        await fillFlutterTextField(page, 'Search sessions', title);
        await row.first().waitFor({ state: 'visible', timeout: 5_000 });
      }
      await row.first().click({ force: true, timeout: 5_000 });
      await sessionTab(page, title).first().waitFor({ state: 'attached', timeout: 5_000 });
      return true;
    } catch {
      // The roster repainted under us: resolve the row again.
    }
    return false;
  }, { timeoutMs: 90_000, intervalMs: 50, what: `session ${title} in the working set` });
}

/** Click the working-set tab for a session (the topmost, when a layout shows two). */
async function selectTab(page: Page, title: string): Promise<void> {
  const tabs = sessionTab(page, title);
  const count = await tabs.count();
  expect(count).toBeGreaterThan(0);
  let best = tabs.first();
  let bestY = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const box = await tabs.nth(i).boundingBox();
    if (box && box.y < bestY) { best = tabs.nth(i); bestY = box.y; }
  }
  await best.click();
}

describe('delivered files in the web client', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchBrowser(); });
  afterAll(async () => { await browser?.close(); });

  async function scenario(run: (f: Fixture, page: Page, errors: string[], downloads: Download[]) => Promise<void>): Promise<void> {
    const fixture = await startFixture();
    const context = await newScenarioContext(browser, { viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors = collectBrowserErrors(page);
      const downloads: Download[] = [];
      page.on('download', (download) => downloads.push(download));
      try {
        await run(fixture, page, errors, downloads);
      } catch (error) {
        if (process.env.FILE_PREVIEW_REVIEW === '1') {
          mkdirSync('output/review/file-previews', { recursive: true });
          await page.screenshot({ path: 'output/review/file-previews/failure.png' });
          writeFileSync('output/review/file-previews/failure.txt', `${String(error)}\n${errors.join('\n')}\n${await page.locator('body').ariaSnapshot()}`);
        }
        throw error;
      }
    } finally {
      await context.close().catch(() => undefined);
      await fixture.dispose();
    }
  }

  test.concurrent('HTML is interactive by default, stable while visible, and destroyed by pane lifecycle', async () => {
    const phase = (name: string): void => {
      if (process.env.FILE_PREVIEW_REVIEW === '1') console.error(`[HTML lifecycle ${Date.now()}] ${name}`);
    };
    phase('starting fixture');
    await scenario(async (f, page) => {
      phase('fixture ready');
      writeFileSync(join(f.workspace, 'dashboard.html'), `<!doctype html><title>Dashboard</title>
        <button onclick="count.textContent=++window.clicks">Increment</button><output id="count">0</output>
        <canvas id="chart" width="20" height="20"></canvas><script>
        window.clicks=0; window.ticks=0; window.identity=Math.random();
        setInterval(()=>window.ticks++, 10);
        chart.getContext('2d').fillRect(0,0,20,20); document.body.dataset.ready='yes';
        </script>`);
      await openFromRoster(page, f.a.url, 'Artifact peer');
      phase('peer open');
      await openFromRoster(page, f.a.url, 'Artifact owner');
      phase('owner open');
      expect(page.frames()).toHaveLength(1);
      await openView(page, 'Files');
      await folderFile(page, 'dashboard.html').click();
      const child = () => page.frameLocator('iframe').frameLocator('iframe');
      await child().locator('body[data-ready="yes"]').waitFor();
      phase('initial document ready');
      const frame = page.frames().find((frame) => frame.parentFrame()?.parentFrame())!;
      const identity = await frame.evaluate<number>('window.identity');
      await child().getByRole('button', { name: 'Increment' }).click();
      expect(await child().locator('output').innerText()).toBe('1');
      phase('interactive document stable');
      expect(await frame.evaluate<number>("document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data[3]")).toBe(255);
      await page.setViewportSize({ width: 1480, height: 960 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      const sent = await f.a.client().post('/pi/bridge/send-file', { id: f.ownerId, path: join(f.workspace, 'report.txt') });
      expect(sent.status).toBe(200);
      // The open viewer has its own Download; wait for the delivered file's.
      await transcriptDownload(page).waitFor();
      expect(await frame.evaluate<number>('window.identity')).toBe(identity);
      expect(await child().locator('output').innerText()).toBe('1');
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      await eventually(() => page.frames().length === 1, { what: 'Source removes all HTML contexts' });
      phase('source removed document');
      expect(frame.isDetached()).toBe(true);
      await page.getByRole('button', { name: 'Rendered', exact: true }).click();
      await child().locator('body[data-ready="yes"]').waitFor();
      expect(await child().locator('output').innerText()).toBe('0');
      phase('rendered document restored');
      await selectTab(page, 'Artifact peer');
      await eventually(() => page.frames().length === 1, { what: 'hidden retained session removes frames' });
      await selectTab(page, 'Artifact owner');
      await child().locator('body[data-ready="yes"]').waitFor();
      phase('owner document restored after tab switch');
      // Browser visibility delivery is controlled; native lifecycle is exercised
      // through the app driver in file_previews_test.dart.
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await eventually(() => page.frames().length === 1, { what: 'background destroys document synchronously' });
      phase('background removed document');
      await page.evaluate(() => {
        delete (document as any).hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await child().locator('body[data-ready="yes"]').waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      // The retained iframe is already ready before Flutter handles resize.
      // Wait for the compact workspace control before acting on that layout.
      const showSessions = page.getByRole('button', { name: 'Show sessions', exact: true });
      await showSessions.waitFor();
      phase('compact workspace ready');
      await child().locator('body[data-ready="yes"]').waitFor();
      expect(page.frames()).toHaveLength(3);
      await closeDocument(page);
      await eventually(() => page.frames().length === 1, { what: 'close removes every frame' });
      phase('compact preview closed');
      // Closing persists asynchronously, then publishes its Undo notice.
      // Settle and dismiss it before changing layout and reopening the file.
      const undo = page.getByRole('button', { name: 'Undo', exact: true });
      await undo.waitFor();
      await page.getByRole('button', { name: 'Close', exact: true }).last().click();
      await undo.waitFor({ state: 'hidden' });
      phase('close notice dismissed');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await showSessions.waitFor({ state: 'hidden' });
      await openView(page, 'Files');
      await folderFile(page, 'dashboard.html').click();
      await child().locator('body[data-ready="yes"]').waitFor();
      phase('wide preview restored');
      await openFromRoster(page, f.b.url, 'Artifact owner');
      phase('other broker open');
      expect(page.frames()).toHaveLength(1);
    });
  });

  test.concurrent('HTML pages keep their own localStorage per document across close, reopen and reload', async () => {
    const started = Date.now();
    const phase = (name: string): void => {
      if (process.env.FILE_PREVIEW_REVIEW === '1') console.error(`[HTML storage +${Date.now() - started}ms] ${name}`);
    };
    phase('starting fixture');
    await scenario(async (f, page) => {
      phase('fixture ready');
      // A typical review page: it saves with localStorage and
      // swallows the error a sandbox throws, so a lost save is silent.
      const review = (title: string): string => `<!doctype html><html lang="en"><head><title>${title}</title></head><body>
        <label><input type="checkbox" id="done"> Done</label>
        <div id="comment" contenteditable role="textbox" aria-label="Comment"></div>
        <output id="keys"></output><script>
        const done = document.getElementById('done'), comment = document.getElementById('comment'), keys = document.getElementById('keys');
        try { done.checked = localStorage.getItem('wc-done') === '1'; comment.textContent = localStorage['wc-comment'] || ''; } catch {}
        done.addEventListener('change', () => { try { localStorage.setItem('wc-done', done.checked ? '1' : '0'); } catch {} });
        comment.addEventListener('input', () => { try { localStorage['wc-comment'] = comment.textContent; } catch {} });
        try { keys.textContent = Object.keys(localStorage).sort().join(',') || 'none'; } catch { keys.textContent = 'unavailable'; }
        document.body.dataset.mode = document.compatMode; document.body.dataset.ready = 'yes';
        </script></body></html>`;
      writeFileSync(join(f.workspace, 'a-review.html'), review('A'));
      writeFileSync(join(f.workspace, 'b-review.html'), review('B'));
      const child = () => page.frameLocator('iframe').frameLocator('iframe');
      const open = async (index: number): Promise<void> => {
        await folderFile(page, ['a-review.html', 'b-review.html'][index]!).click();
        await child().locator('body[data-ready="yes"]').waitFor();
      };
      const close = async (): Promise<void> => {
        await page.getByRole('button', { name: 'Close', exact: true }).last().click();
        await eventually(() => page.frames().length === 1, { what: 'close removes every frame' });
        phase('closed: frames gone');
        // Dismiss the close notice: its own Close button would otherwise be
        // the last one when the next file is closed.
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        await undo.waitFor();
        await page.getByRole('button', { name: 'Close', exact: true }).last().click();
        await undo.waitFor({ state: 'hidden' });
        phase('closed: notice dismissed');
      };
      const expectSaved = async (): Promise<void> => {
        expect(await child().locator('#keys').innerText()).toBe('wc-comment,wc-done');
        expect(await child().getByRole('checkbox', { name: 'Done' }).isChecked()).toBe(true);
        expect(await child().getByRole('textbox', { name: 'Comment' }).innerText()).toBe('Ship it');
      };
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await openView(page, 'Files');
      phase('files view');
      await open(0);
      phase('opened A');
      // The shim precedes the page without costing it standards mode.
      await child().locator('body[data-mode="CSS1Compat"]').waitFor();
      expect(await child().locator('#keys').innerText()).toBe('none');
      await child().getByRole('checkbox', { name: 'Done' }).check();
      await child().getByRole('textbox', { name: 'Comment' }).fill('Ship it');
      phase('edited A');
      await close();
      await open(0);
      await expectSaved();
      phase('reopened A with its storage');
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      await eventually(() => page.frames().length === 1, { what: 'Source removes all HTML contexts' });
      await page.getByRole('button', { name: 'Rendered', exact: true }).click();
      await child().locator('body[data-ready="yes"]').waitFor();
      await expectSaved();
      phase('Source and back kept A');
      await close();
      // Another document never sees this one's storage.
      await open(1);
      expect(await child().locator('#keys').innerText()).toBe('none');
      phase('B is empty');
      await close();
      // Durable, not a cache: a full reload of the app restores it.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForFlutter(page);
      phase('reloaded');
      // The tab is restored, not reopened. Clicking its roster row while the
      // restored tab's semantics are still building opens the session's info
      // dialog, which then hides the tab from every later lookup.
      await sessionTab(page, 'Artifact owner').first().waitFor({ state: 'attached' });
      phase('owner tab after reload');
      await openView(page, 'Files');
      phase('files view after reload');
      await open(0);
      await expectSaved();
      phase('A restored after reload');
      await close();
      phase('done');
    });
  });

  test.concurrent('HTML policy precedes malformed bytes and isolates embedded and external documents', async () => {
    const requestPrefix = `/${randomUUID()}/`;
    const requests: string[] = [];
    const recorder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      const path = new URL(request.url).pathname;
      // Only this document's URLs belong to its CSP assertion. Other loopback
      // probes must not contaminate a recorder on a newly allocated port.
      if (path.startsWith(requestPrefix)) requests.push(path);
      return new Response('unexpected resource', { headers: { 'access-control-allow-origin': '*' } });
    } });
    const target = new URL(requestPrefix, recorder.url).toString();
    try {
      for (const probe of [recorder.url, target]) {
        const response = await fetch(probe);
        expect(response.status).toBe(200);
        await response.text();
      }
      expect(requests).toEqual([requestPrefix]);
      requests.length = 0;
      await scenario(async (f, page) => {
        // Executable bytes precede the apparent head; the existing policy and
        // malformed metadata must never precede or relax the containing policy.
        writeFileSync(join(f.workspace, 'attack.xhtml'), `<script>
          window.checks={}; const check=(name, fn)=>{try{fn();checks[name]=false}catch{checks[name]=true}};
          check('parent',()=>parent.document.body); check('top',()=>top.document.body);
          check('storage',()=>sessionStorage.getItem('token')); check('cookie',()=>document.cookie);
          checks.pageStorage = localStorage.getItem('token') === null && localStorage.length === 0;
          check('eval',()=>eval('1')); check('worker',()=>new Worker('${target}worker'));
          checks.bridge = !window.webkit?.messageHandlers && !window.flutter_inappwebview;
          fetch('${target}fetch').catch(()=>{}); new WebSocket('${target.replace('http:', 'ws:')}socket');
          </script><html xmlns="http://www.w3.org/1999/xhtml"><head><meta content='broken >'>
          <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'">
          <link rel="stylesheet" href="${target}style"><script src="${target}script"></script></head>
          <body><img src="${target}image"><img src="relative.png"><svg onload="this.dataset.ready='yes'" id="svg"></svg>
          <button onclick="this.textContent='Worked'">Interact</button>
          <button onclick="location.replace('${target}navigate')">Navigate</button>
          <button onclick="top.location.href='${target}top'">Top</button>
          <a href="${target}popup" target="_blank">Popup</a>
          <form action="${target}form"><button>Submit</button></form>
          <script>document.body.dataset.ready='yes'</script></body></html>`);
        await openFromRoster(page, f.a.url, 'Artifact owner');
        await openView(page, 'Files');
        await folderFile(page, 'attack.xhtml').click();
        const inner = page.frameLocator('iframe').frameLocator('iframe');
        await inner.locator('body[data-ready="yes"]').waitFor();
        const frame = page.frames().find((frame) => frame.parentFrame()?.parentFrame())!;
        expect(await frame.evaluate<Record<string, boolean>>('window.checks')).toEqual({ parent: true, top: true, storage: true, cookie: true, eval: true, worker: true, bridge: true, pageStorage: true });
        await inner.locator('#svg[data-ready="yes"]').waitFor();
        await inner.getByRole('button', { name: 'Interact' }).click();
        await inner.getByRole('button', { name: 'Worked' }).waitFor();
        await inner.getByRole('button', { name: 'Top' }).click();
        expect(page.url()).toContain('/cosy/');
        await inner.getByRole('link', { name: 'Popup' }).click();
        await inner.getByRole('button', { name: 'Submit' }).click();
        expect(page.context().pages()).toHaveLength(1);
        const wrapper = await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => frame.srcdoc);
        const navigated = page.waitForEvent('framenavigated', { predicate: (changed) => changed === frame });
        await inner.getByRole('button', { name: 'Navigate' }).click();
        await navigated;
        expect(page.url()).toContain('/cosy/');
        expect(requests).toEqual([]);
        // file:// has different privileges and must be tested independently.
        const staged = join(f.workspace, 'staged.html');
        writeFileSync(staged, wrapper);
        const external = await page.context().newPage();
        try {
          await external.goto(pathToFileURL(staged).toString());
          const document = external.frameLocator('iframe');
          await document.getByRole('button', { name: 'Interact' }).click();
          await document.getByRole('button', { name: 'Worked' }).waitFor();
          const child = external.frames()[1]!;
          const nav = external.waitForEvent('framenavigated', { predicate: (changed) => changed === child });
          await document.getByRole('button', { name: 'Navigate' }).click();
          await nav;
          expect(requests).toEqual([]);
        } finally { await external.close(); }
      });
    } finally { recorder.stop(true); }
  });

  test.concurrent('media stays lazy, images and PDFs render, videos play, and close revokes access', async () => {
    const phase = (name: string): void => {
      if (process.env.FILE_PREVIEW_REVIEW === '1') console.error(`[Media lifecycle ${Date.now()}] ${name}`);
    };
    phase('starting fixture');
    await scenario(async (f, page) => {
      phase('fixture ready');
      writeMediaFixtures(f.workspace);
      const review = async (name: string): Promise<void> => {
        if (process.env.FILE_PREVIEW_REVIEW !== '1') return;
        mkdirSync('output/review/file-previews', { recursive: true });
        await page.screenshot({ path: `output/review/file-previews/${name}.png` });
      };
      const listed = await f.a.client().get(`/api/sessions/pi/${encodeURIComponent(f.ownerId)}/fs`);
      expect(listed.status).toBe(200);
      expect(listed.body.entries.map((entry: any) => entry.name)).toContain('picture.png');
      const mediaRequests: string[] = [];
      const engineRequests: string[] = [];
      const released: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('/api/media-preview')) mediaRequests.push(request.url());
        if (request.url().includes('/assets/packages/pdfrx/')) engineRequests.push(request.url());
        if (request.method() === 'DELETE' && request.url().includes('/api/media-previews/')) released.push(request.url());
      });
      await openFromRoster(page, f.a.url, 'Artifact owner');
      phase('owner open');
      await openView(page, 'Files');
      await review('files-before-preview');
      if (process.env.FILE_PREVIEW_REVIEW === '1') writeFileSync('output/review/file-previews/files-semantics.txt', await page.locator('body').innerText());
      await folderFile(page, 'report.txt').waitFor();
      expect(mediaRequests).toHaveLength(0);
      expect(engineRequests).toHaveLength(0);
      const preview = async (name: string): Promise<void> => {
        await folderFile(page, name).click();
      };
      const close = async (count: number): Promise<void> => {
        await closeDocument(page);
        // Dismiss the close notice before reviewing the next file: its Close
        // button is separate from the next preview's Close button.
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        await undo.waitFor();
        await page.getByRole('button', { name: 'Close', exact: true }).last().click();
        await undo.waitFor({ state: 'hidden' });
        await eventually(() => released.length === count, { what: 'closed preview capability to be revoked' });
        await eventually(async () => (await fetch(released[count - 1]!)).status === 403, { what: 'closed preview access to stop' });
      };
      await preview('picture.png');
      await page.getByRole('button', { name: 'Fit to view', exact: true }).waitFor();
      await page.getByRole('img', { name: 'picture.png', exact: true }).waitFor();
      expect(engineRequests).toHaveLength(0);
      await review('image-light');
      await close(1);
      phase('image rendered and closed');
      await review('after-image-close');

      await preview('document.pdf');
      await page.getByRole('group', { name: /Page 1 of 2$/ }).waitFor();
      await review('pdf-light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.getByRole('button', { name: 'Next page', exact: true }).click();
      await page.getByRole('group', { name: /Page 2 of 2$/ }).waitFor();
      expect(engineRequests.length).toBeGreaterThan(0);
      await review('pdf-dark');
      await close(2);
      phase('PDF rendered and closed');

      await preview('clip.webm');
      await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
      expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true);
      await page.getByRole('button', { name: 'Play', exact: true }).click();
      await page.waitForFunction(() => {
        const video = document.querySelector('video');
        return video != null && video.currentTime > 0 && !video.paused;
      });
      // A hovered Flutter tooltip can append the same label to button semantics.
      await page.getByRole('button', { name: /^Pause(?: Pause)?$/ }).click();
      await page.waitForFunction(() => document.querySelector('video')?.paused === true);
      await review('video-dark');
      await close(3);
      phase('video played and closed');
      await page.waitForFunction(() => document.querySelector('video') === null);
      // Delivered files use the same viewer without reading the workspace path.
      const sent = await f.a.client().post('/pi/bridge/send-file', { id: f.ownerId, path: join(f.workspace, 'picture.png') });
      expect(sent.status).toBe(200);
      await openView(page, 'Chat');
      await transcriptFile(page, 'picture.png').first().click();
      await page.getByRole('button', { name: 'Fit to view', exact: true }).waitFor();
      await page.getByRole('img', { name: 'picture.png', exact: true }).waitFor();
      await close(4);
      phase('delivered image rendered and closed');

      await page.setViewportSize({ width: 390, height: 844 });
      await openView(page, 'Chat');
      await transcriptFile(page, 'picture.png').first().click();
      await page.getByRole('img', { name: 'picture.png', exact: true }).waitFor();
      await review('image-phone-dark');
      await close(5);
      phase('compact image rendered and closed');
      await openView(page, 'Files');
      await preview('document.pdf');
      await page.getByRole('group', { name: /Page 1 of 2$/ }).waitFor();
      await review('pdf-phone-dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.getByRole('button', { name: 'Next page', exact: true }).click();
      await page.getByRole('group', { name: /Page 2 of 2$/ }).waitFor();
      await review('pdf-phone-light');
      await close(6);
      phase('compact PDF rendered and closed');
      expect(await page.getByText('This file could not be previewed.', { exact: false }).count()).toBe(0);
    });
  });

  test.concurrent('the owner session shows its file; a peer session in the same folder never does', async () => {
    await scenario(async (f, page) => {
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await transcriptDownload(page).waitFor();
      await openFromRoster(page, f.a.url, 'Artifact peer');
      // The peer's own transcript has loaded; only then can "no file" mean anything.
      await page.getByText('peer session row').first().waitFor();
      expect(await page.getByRole('button', { name: /^Download\b/ }).count()).toBe(0);
    });
  });

  test.concurrent('with the broker down the file is still on the owner tab; after a restart and reload there is exactly one', async () => {
    await scenario(async (f, page) => {
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await transcriptDownload(page).waitFor();
      await openFromRoster(page, f.a.url, 'Artifact peer');
      await page.getByText('peer session row').first().waitFor();

      await f.a.stop({ keepState: true });
      await selectTab(page, 'Artifact owner');
      // No broker can replay it: this is the client's own cache.
      await transcriptDownload(page).waitFor();

      await f.a.start();
      await f.rehelloA();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForFlutter(page);
      await transcriptDownload(page).waitFor();
      await openView(page, 'Files');
      await folderFile(page, 'report.txt').waitFor();
      expect(await transcriptFile(page, 'report.txt').count()).toBe(1);
    });
  });

  test.concurrent('a failing Files route leaves the Chat download action enabled', async () => {
    await scenario(async (f, page) => {
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await transcriptDownload(page).waitFor();
      let failures = 0;
      await page.route('**/api/sessions/pi/*/fs*', async (route) => {
        failures++;
        await route.fulfill({ status: 503, body: 'fixture workspace failure' });
      });
      await openView(page, 'Files');
      await eventually(() => failures > 0, { what: 'the Files view to hit its failing route' });
      await folderFile(page, 'report.txt').waitFor();
      await transcriptDownload(page).waitFor();
      await openView(page, 'Chat');
      await page.unrouteAll({ behavior: 'wait' });
      await transcriptDownload(page).waitFor();
      expect(await transcriptDownload(page).isEnabled()).toBe(true);
    });
  });

  test.concurrent('an over-limit response never reaches the download path; a transient failure retries into the exact bytes', async () => {
    await scenario(async (f, page, errors, downloads) => {
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await transcriptDownload(page).waitFor();

      // One handler for the whole scenario, steered by a mode: no unrouting while a
      // handler may still be answering. Oversize keeps the signed response and its
      // headers and only advertises more than the client accepts.
      let mode: 'pass' | 'oversize' | 'transient' = 'oversize';
      let oversizedServed!: () => void;
      const served = new Promise<void>((resolve) => { oversizedServed = resolve; });
      let failedOnce = false;
      await page.route('**/api/sessions/pi/*/artifact/*', async (route) => {
        if (mode === 'oversize') {
          const response = await route.fetch();
          await route.fulfill({ response, headers: { ...response.headers(), 'content-length': String(64 * 1024 * 1024 + 1) } });
          oversizedServed();
        } else if (mode === 'transient' && !failedOnce) {
          failedOnce = true;
          await route.fulfill({ status: 503, body: 'transient fixture failure' });
        } else {
          await route.continue();
        }
      });
      await transcriptDownload(page).click();
      await Promise.race([
        served,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the over-limit route was not served')), 30_000).unref()),
      ]);

      // First real fetch fails transiently; the action stays and nothing technical leaks.
      mode = 'transient';
      // The action is absent while the previous attempt is still being handled. Click
      // when it is there, then give that click time to take effect before trying again:
      // a second click on a request in flight is not a retry.
      await eventually(async () => {
        if (failedOnce) return true;
        if (await transcriptDownload(page).count() > 0) {
          await transcriptDownload(page).click({ timeout: 5_000 }).catch(() => undefined);
          await eventually(() => failedOnce, { timeoutMs: 8_000, what: 'the click to request the file' }).catch(() => undefined);
        }
        return failedOnce;
      }, { timeoutMs: 60_000, what: 'the transient failure' });
      await transcriptDownload(page).waitFor();
      const visible = await page.locator('body').innerText();
      expect(visible).not.toContain('transient fixture failure');
      expect(visible).not.toContain('sig=');

      await eventually(async () => {
        if (downloads.length > 0) return true;
        if (await transcriptDownload(page).count() > 0) {
          await transcriptDownload(page).click({ timeout: 5_000 }).catch(() => undefined);
          await eventually(() => downloads.length > 0, { timeoutMs: 8_000, what: 'the click to start a download' }).catch(() => undefined);
        }
        return downloads.length > 0;
      }, { timeoutMs: 60_000, what: 'the download to start' });
      const saved = downloads[0]!;
      expect(readFileSync((await saved.path())!)).toEqual(REPORT_BYTES);
      expect(saved.suggestedFilename()).toBe('report.txt');
      mode = 'pass';
      // Every download this page started: only the good one. Events arrive in
      // order, so an earlier over-limit download would already be listed.
      expect(downloads).toHaveLength(1);

      // Survives a reload.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForFlutter(page);
      await transcriptDownload(page).waitFor();
      const material = errors.filter((message) => !/favicon|Failed to load resource.*503/i.test(message)
        && !/Failed to load resource.* 502 .*\/api\/tokdash\/report\?/.test(message));
      expect(material).toEqual([]);
    });
  });

  test.concurrent('another broker with the same native session id never shows this broker\'s file', async () => {
    await scenario(async (f, page) => {
      await openFromRoster(page, f.a.url, 'Artifact owner');
      await transcriptDownload(page).waitFor();
      // Flutter web is same-origin to its broker; switching brokers is opening the other /cosy/ mount.
      await openFromRoster(page, f.b.url, 'Artifact owner');
      await page.getByText('owner session row').first().waitFor();
      expect(await page.locator('[role]').filter({ hasText: 'report.txt' }).count()).toBe(0);
      expect(await page.getByRole('button', { name: /^Download\b/ }).count()).toBe(0);
    });
  });
});
