import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { REPO_ROOT, eventually, startBroker } from '../harness/index.ts';
import { codexAgent, codexUser, writeRollout } from '../harness/fakes/codex-rollout.ts';
import { openCodeRows, startFakeOpenCode } from '../harness/fakes/opencode-server.ts';
import { launchBrowser, newScenarioContext } from '../harness/browser.ts';
import { startFakeTokdash } from '../harness/fakes/tokdash.ts';
import { insightsFixture } from '../../packages/typescript/broker/test/fixtures/tokdash-report-fixtures.ts';
import { readFiles, writeReaderFiles } from '../harness/file-reader.ts';
import { PiBridgeSession } from '../harness/fakes/pi-bridge-session.ts';

test('review a live change, chat, inspect an isolated document and return through local search', async () => {
  const usage = startFakeTokdash();
  usage.answer('insights', { json: insightsFixture({ range: undefined, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
  let openCode!: ReturnType<typeof startFakeOpenCode>;
  const broker = await startBroker({ name: 'workspace-browser', env: paths => {
    const item = (payload: Record<string, unknown>) => ({
      timestamp: '2026-07-28T00:00:00.500Z', type: 'response_item', payload,
    });
    writeRollout(paths.home, { rows: [
      codexUser('Review milestones'),
      item({ type: 'custom_tool_call', name: 'exec', call_id: 'wrapper', input: 'await inspect()' }),
      item({ type: 'function_call', name: 'exec_command', call_id: 'read', arguments: JSON.stringify({ cmd: 'cat milestones.txt' }) }),
      item({ type: 'function_call_output', call_id: 'read',
        output: 'Chunk ID: ab32cd\nWall time: 0.06 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\nShip the revision' }),
      item({ type: 'custom_tool_call_output', call_id: 'wrapper', output: 'wrapper complete' }),
      codexAgent('Milestones are ready'),
    ] });
    openCode = startFakeOpenCode(paths.root);
    openCode.setRows([openCodeRows.user('msg_initial', 1, 'Check the release branch')]);
    return { COSYNCING_TOKDASH_URL: usage.url, COSYNCING_WEB_DIR: join(REPO_ROOT, 'apps/web/dist'), COSYNCING_FS_REMOTE_ENABLED: '1', OPENCODE_URL: openCode.url };
  } }).catch(async error => { await usage.stop(); openCode?.stop(); throw error; });
  try {
    const pi = await PiBridgeSession.open(broker.client(), broker.paths.root, 'notes', { title: 'Release notes',
      history: [{ t: 'user', text: 'Write the release notes', key: 'first' }] });
    const other = await PiBridgeSession.open(broker.client(), broker.paths.root, 'other', { title: 'Other work',
      history: Array.from({ length: 135 }, (_, n) => ({
        t: 'user', text: n ? 'Follow-up ' + n : 'Original planning request', key: 'note-' + n,
      })) });
    await pi.client.waitForSession(s => s.id === pi.id && s.title === pi.title);
    await other.client.waitForSession(s => s.id === other.id && s.title === other.title);
    await pi.client.waitForSession(s => s.tool === 'codex');
    await pi.client.waitForSession(s => s.tool === 'opencode');
    writeReaderFiles(pi.cwd);
    writeFileSync(join(pi.cwd, 'report.html'),
      '<button onclick="this.textContent=typeof window.workspace">Check preview</button>');
    writeFileSync(join(pi.cwd, 'notes.md'), [
      '# Release', 'Prices of $5 and $10. Area is $x^2$.', '## Changes', '[Milestones](milestones.txt#L2)', '## Charts',
      '![Local chart](chart.svg)', '![External chart](https://example.invalid/plot.png)',
    ].join('\n\n'));
    writeFileSync(join(pi.cwd, 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="30"/>' +
      // Longer than one read returns, as most photos are.
      ' '.repeat(1_200_000));
    writeFileSync(join(pi.cwd, 'milestones.txt'), 'Verify\nPublish\n');
    const browser = await launchBrowser();
    try {
      const context = await newScenarioContext(browser, { viewport: { width: 1400, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror', err => console.error((err.stack || err.message).slice(0, 900)));
      page.on('console', message => { if (message.type() === 'error') console.error(message.text().slice(0, 320)); });
      page.on('response', r => { if (!r.ok()) console.error(r.status(), new URL(r.url()).pathname); });
      try {
        await page.goto(broker.url + '/cosy/');
        const roster = page.getByRole('navigation');
        const command = async (name: string) => {
          await page.keyboard.press('Control+Shift+p');
          await page.getByRole('dialog').getByText(name, { exact: true }).click();
        };
        const overview = page.locator('.dashboard');
        await overview.getByRole('heading', { name: 'Your day, in sync.' }).waitFor();
        expect(await overview.getByRole('button', { name: 'All servers' }).count()).toBe(0);
        await overview.getByRole('table').waitFor({ state: 'attached' });
        expect(await overview.getByRole('row').count()).toBe(25);
        await overview.locator('.hour').first().hover();
        await overview.getByRole('tooltip').getByText('861M').waitFor();
        await overview.getByRole('meter', { name: 'Weekly' }).waitFor();
        await overview.locator('.queue').getByText('Release notes').waitFor();
        // Empty sections do not add headings above the day's activity.
        for (const name of ['Needs you', 'Scheduled']) expect(await overview.getByRole('heading', { name }).count()).toBe(0);
        const switcher = roster.locator('.server > button[aria-haspopup=menu]');
        await switcher.click();
        await page.getByRole('menuitemradio', { checked: true }).press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        expect(await switcher.evaluate(node => document.activeElement === node)).toBe(true);
        await roster.getByText('Release notes', { exact: true }).click();
        await page.getByText('Write the release notes', { exact: true }).waitFor();
        const duplicate = await context.newPage();
        try {
          await duplicate.goto(broker.url + '/cosy/');
          await duplicate.getByText('Close this session in the other tab before reconnecting.').waitFor({ timeout: 12000 });
          expect(await duplicate.locator('[data-prompt]').count()).toBe(0);
        } finally { await duplicate.close(); }
        await pi.emit({ t: 'tool-result', callId: 'update', name: 'edit', args: { path: 'notes.md' },
          result: 'ok', details: { diff: '@@ -1 +1 @@\n-old headline\n+new headline' } },
          { t: 'delta', key: 'last', delta: 'Ready to ' },
          { t: 'delta', key: 'last', delta: 'review' },
          { t: 'final', text: 'Ready to review', key: 'last' });
        await page.getByText('Ready to review', { exact: true }).waitFor();
        await page.getByTitle('Session status', { exact: true }).click();
        const panel = page.locator('.status-panel');
        const change = panel.getByRole('button', { name: /notes.md/ });
        expect(await change.innerText()).toMatch(/\+1\s*−1/);
        await change.click();
        expect(await page.getByLabel('Conversation turn').inputValue()).toBe('all');
        await page.locator('.patch').getByText('new headline', { exact: true }).waitFor();
        await page.locator('.patch summary').click();
        await page.getByTitle('Next change').click();
        await page.getByText('Lines 1–1').waitFor();
        await page.getByText('Show in chat').click();
        await page.getByTitle('Browse files').click();
        const editor = page.getByRole('textbox', { name: 'Message', exact: true });
        await editor.fill('Check this step');
        const external: string[] = [];
        page.on('request', request => { if (request.url().includes('example.invalid')) external.push(request.url()); });
        await page.getByRole('treeitem', { name: 'notes.md' }).press('Enter');
        await page.getByLabel('Document outline').waitFor();
        await page.getByText(/Prices of \$5 and \$10/).waitFor();
        await page.locator('.katex-html').getByText('2', { exact: true }).waitFor();
        const chart = page.getByRole('img', { name: 'Local chart' });
        await chart.evaluate(node => (node as HTMLImageElement).decode());
        expect(await chart.getAttribute('src')).toStartWith('blob:');
        await page.getByText(/External chart.*example\.invalid/).waitFor();
        await page.getByTitle('Expand reader').click();
        await page.getByTitle('File tree').click();
        await readFiles(page);
        await page.getByRole('treeitem', { name: 'notes.md' }).click();
        await page.getByTitle('File tree').click();
        await page.getByRole('link', { name: 'Milestones' }).click();
        const selected = page.locator('.file-source [data-line="2"] code');
        await selected.filter({ hasText: 'Publish' }).waitFor();
        await selected.evaluate(node => window.getSelection()!.selectAllChildren(node));
        await page.getByRole('button', { name: 'Quote in message' }).click();
        await page.getByTitle('Expand reader').waitFor();
        expect(await editor.inputValue()).toContain('Check this step\n\n> milestones.txt:2\n> Publish');
        expect(external).toEqual([]);
        await editor.fill('');
        writeFileSync(join(pi.cwd, 'milestones.txt'), 'Verify\nPublish tomorrow\n');
        await pi.emit({ t: 'tool-result', callId: 'schedule', name: 'edit', args: { path: 'milestones.txt' },
          result: 'ok', details: { diff: '@@ -2 +2 @@\n-Publish\n+Publish tomorrow' } });
        await selected.filter({ hasText: 'Publish tomorrow' }).waitFor();
        await selected.evaluate(node => window.getSelection()!.selectAllChildren(node));
        writeFileSync(join(pi.cwd, 'milestones.txt'), 'Verify\nPublish on Friday\n');
        await pi.emit({ t: 'tool-result', callId: 'reschedule', name: 'edit', args: { path: 'milestones.txt' },
          result: 'ok', details: { diff: '@@ -2 +2 @@\n-Publish tomorrow\n+Publish on Friday' } });
        await page.getByText('This file has changed.').waitFor();
        expect(await page.evaluate(() => getSelection()?.toString())).toBe('Publish tomorrow');
        await page.getByRole('button', { name: 'Reload', exact: true }).click();
        await selected.filter({ hasText: 'Publish on Friday' }).waitFor();
        await page.getByTitle('File tree').click();
        await page.getByRole('treeitem', { name: 'report.html' }).click();
        const preview = page.frameLocator('iframe[title="HTML preview"]').frameLocator('iframe');
        await preview.getByRole('button', { name: 'Check preview' }).click();
        await preview.getByText('undefined', { exact: true }).waitFor();
        const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download', exact: true }).click()]);
        expect(file.suggestedFilename()).toBe('report.html');
        expect(readFileSync((await file.path())!, 'utf8')).toContain('typeof window.workspace');
        await page.getByRole('button', { name: 'Close panel' }).click();
        const payload = Buffer.from('Meeting notes · 文字\n'.repeat(32000));
        const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.getByTitle('Attach files').click()]);
        await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: payload });
        await page.getByRole('button', { name: 'notes.txt' }).waitFor();
        const rosterReply = Promise.withResolvers<void>();
        await page.route('**/api/sessions?*', async route => {
          await rosterReply.promise;
          await route.continue();
        }, { times: 1 });
        const answer = page.locator('.transcript').getByText('Ready to review', { exact: true });
        try {
          await page.reload();
          await roster.getByText('Release notes', { exact: true }).waitFor();
          await answer.waitFor();
          await page.locator('.control').filter({ hasText: 'Updating' }).waitFor();
          expect(await page.locator('.status-mark, [data-prompt], [data-decision]').count()).toBe(0);
        } finally { rosterReply.resolve(); }
        await page.getByRole('button', { name: 'notes.txt' }).waitFor();
        expect(await answer.count()).toBe(1);
        await editor.fill('Please publish a draft');
        await editor.press('Enter');
        const sent = (await pi.commands()).find(c => c.kind === 'prompt');
        expect(sent.text).toStartWith('Please publish a draft');
        expect(sent.text).toContain('notes.txt');
        expect(readFileSync(join(pi.cwd, '.cosyncing', 'inbox', 'notes.txt')).equals(payload)).toBe(true);
        await page.waitForFunction(() => (document.querySelector('[data-prompt]') as HTMLTextAreaElement)?.value === '');
        // The echo replaces the pending copy, and the agent's list of paths
        // shows as the file that was sent.
        // Claude and Codex write the arrow of that list as `->`.
        await pi.emit({ t: 'user', key: sent.messageKey, clientKey: sent.clientKey, text: sent.text.replace('→', '->') });
        const prompt = page.locator('.mine').filter({ hasText: 'Please publish a draft' });
        await prompt.getByRole('button', { name: 'notes.txt' }).waitFor();
        await page.getByText('Sending…', { exact: true }).waitFor({ state: 'hidden' });
        expect(await prompt.count()).toBe(1);
        expect(await prompt.locator('.bubble').innerText()).toBe('Please publish a draft');
        await editor.fill('Unsent next step');
        await roster.getByText('Other work', { exact: true }).click({ button: 'right' });
        expect(await page.getByRole('menuitem', { name: /new window/ }).count()).toBe(0);
        await page.getByRole('menuitem', { name: 'Open to the side' }).click();
        await page.locator('.pane.focus').getByText('Follow-up 134', { exact: true }).waitFor();
        await page.keyboard.press('F6');
        expect(await page.locator('.pane.focus').getByLabel('Message', { exact: true }).inputValue()).toBe('Unsent next step');
        await page.setViewportSize({ width: 680, height: 900 });
        await page.locator('.pane:not(.focus)').waitFor({ state: 'hidden' });
        await page.setViewportSize({ width: 1400, height: 900 });
        await page.locator('.pane:not(.focus)').getByText('Follow-up 134', { exact: true }).waitFor();
        await page.locator('.pane:not(.focus)').getByTitle('Close session').click();
        await page.locator('.toast').waitFor({ state: 'hidden' });
        await page.keyboard.press('Control+p');
        await page.getByRole('dialog').getByText('Other work', { exact: true }).click();
        await page.locator('.toolbar').getByText('Other work', { exact: true }).waitFor();
        await page.getByText('Follow-up 134', { exact: true }).waitFor();
        await page.keyboard.press('Control+f');
        await page.getByLabel('Search messages').fill('Original planning request');
        await page.getByRole('dialog').getByText('Original planning request', { exact: true }).click();
        await page.locator('.transcript').getByText('Original planning request', { exact: true }).waitFor();
        await command('Search conversations');
        await page.getByLabel('Search messages').fill('Follow-up 17');
        await page.getByRole('dialog').locator('mark').filter({ hasText: 'Follow-up 17' }).first().click();
        await page.locator('.target').getByText('Follow-up 17', { exact: true }).waitFor();
        await command('Search conversations');
        await page.getByLabel('Search messages').fill('ready to review');
        await page.getByLabel('Search messages').press('Enter');
        await page.getByText('Ready to review', { exact: true }).waitFor();
        expect(await editor.inputValue()).toBe('Unsent next step');
        await page.keyboard.press('Control+4');
        await page.getByRole('button', { name: 'About', exact: true }).click();
        await page.getByLabel('Show debug views').check();
        await page.keyboard.press('Control+1');
        await page.locator('.toolbar').getByText('Release notes').waitFor();
        await page.keyboard.press('Alt+ArrowLeft');
        await page.getByLabel('Show debug views').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('.tab.selected').getByTitle('Settings').waitFor();
        await page.keyboard.press('Alt+ArrowRight');
        await page.locator('.toolbar').getByText('Release notes').waitFor();
        await command('Diagnostics');
        await page.getByText('Retained messages').waitFor();
        const [report] = await Promise.all([page.waitForEvent('download'), page.getByText('Export measurements').click()]);
        const fields = JSON.parse(readFileSync((await report.path())!, 'utf8'));
        expect(fields['Retained messages']).toBeGreaterThan(0);
        expect(fields['Input samples']).toBeGreaterThan(0);
        expect(Object.values(fields).every(value => typeof value === 'number')).toBe(true);
        expect(JSON.stringify(fields)).not.toContain('Release notes');
        await command('Save layout');
        await page.getByLabel('Name', { exact: true }).fill('Morning');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.reload();
        await page.getByText('Retained messages').waitFor();
        await page.getByText('Ready to review', { exact: true }).waitFor();
        expect(await editor.inputValue()).toBe('Unsent next step');
        await other.emit({ t: 'permission-request', requestId: 'review', title: 'Check pending approval' });
        await roster.locator('.session-line').filter({ hasText: 'Other work' })
          .getByRole('img', { name: 'Needs input' }).waitFor({ timeout: 2000 });
        await page.keyboard.press('Alt+n');
        await page.getByText('Check pending approval', { exact: true }).waitFor();
        await other.emit({ t: 'permission-resolved', requestId: 'review', decision: 'reject' });
        await page.getByText(/^Permission · reject/).waitFor();
        await other.emit({ t: 'question-request', requestId: 'target', questions: [
          { question: 'Where should the report go?', options: ['Archive', 'Inbox'] },
        ] });
        await page.getByTitle('Session status', { exact: true }).click();
        await panel.getByText('Waiting for you').waitFor();
        await panel.getByRole('button', { name: 'Review', exact: true }).click();
        await page.locator('.target').getByText('Where should the report go?').waitFor();
        await page.getByRole('button', { name: 'Close panel' }).click();
        await page.getByLabel('Inbox', { exact: true }).check();
        await page.getByRole('button', { name: 'Send answer' }).click();
        expect((await other.commands()).find(c => c.kind === 'answer')).toMatchObject({
          requestId: 'target', answers: [['Inbox']],
        });
        await other.emit({ t: 'question-resolved', requestId: 'target' });
        await other.emit({ t: 'question-request', requestId: 'optional', questions: [
          { question: 'Add a summary?', options: ['Yes', 'No'] },
        ] });
        await page.getByText('Add a summary?').waitFor();
        await roster.getByRole('button', { name: 'Overview', exact: true }).click();
        await roster.getByTitle('Refresh', { exact: true }).click();
        await overview.getByRole('button', { name: /Question requires an answer.*Review/ }).click();
        await page.locator('.target').getByText('Add a summary?').waitFor();
        await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
        expect((await other.commands()).find(c => c.kind === 'reject-question')).toMatchObject({ requestId: 'optional' });
        await other.emit({ t: 'question-resolved', requestId: 'optional' }, { t: 'status', running: true });
        await page.getByTitle('Stop', { exact: true }).waitFor();
        await editor.press('Escape');
        expect((await other.commands()).map(c => c.kind)).toEqual(['abort']);
        await other.emit({ t: 'status', running: false });
        await page.getByText(/^Question resolved/).first().waitFor();
        await command('Search conversations');
        await page.getByText('Clear local search history').click();
        await command('Search conversations');
        await page.getByText(/0 sessions on this server/).waitFor();
        await page.keyboard.press('Escape');
        await page.keyboard.press('Control+5');
        await page.getByText('report.html', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Select all', exact: true }).click();
        await page.getByRole('button', { name: 'Clear finished', exact: true }).click();
        await page.getByText('No matching downloads in this window.').waitFor();
        await page.keyboard.press('Control+1');
        await page.locator('.toolbar').getByText('Other work').waitFor();
        await command('Schedule message');
        const schedule = page.getByRole('dialog');
        await schedule.locator('textarea').fill('Review again tomorrow');
        const tomorrow = await page.evaluate(() => {
          const date = new Date(Date.now() + 86400000);
          return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        });
        await schedule.locator('input[type=datetime-local]').fill(tomorrow);
        await schedule.getByRole('button', { name: 'Schedule', exact: true }).click();
        await schedule.waitFor({ state: 'hidden' });
        await command('Scheduled sends');
        await page.getByText('Review again tomorrow', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'pause', exact: true }).click();
        await page.getByRole('button', { name: 'resume', exact: true }).waitFor();
        const scheduled = (await other.client.get('/api/schedules')).body.schedules;
        expect(scheduled).toHaveLength(1);
        expect(scheduled[0]).toMatchObject({ state: 'paused', sessionId: other.id, text: 'Review again tomorrow' });
        await roster.getByRole('button', { name: 'Last 7 days', exact: true }).click();
        await roster.getByRole('img', { name: 'codex', exact: true }).click();
        await page.locator('.transcript').getByText('Milestones are ready', { exact: true }).waitFor();
        const activity = page.locator('.transcript .tool-action');
        await activity.getByText('cat milestones.txt', { exact: true }).click();
        await activity.getByText('Ship the revision', { exact: true }).waitFor();
        expect(await activity.count()).toBe(1);
        expect(await activity.innerText()).not.toContain('Chunk ID');
        await activity.getByRole('button', { name: 'Raw data' }).click();
        await activity.getByText(/Chunk ID: ab32cd/).waitFor();
        await roster.getByRole('img', { name: 'opencode', exact: true }).click();
        await page.locator('.transcript').getByText('Check the release branch', { exact: true }).waitFor();
        await editor.fill('Prepare a branch summary');
        await page.getByRole('button', { name: 'Send prompt' }).click();
        await eventually(() => openCode.prompts.length > 0, { what: 'OpenCode prompt' });
        expect(openCode.prompts.map(item => item.text)).toEqual(['Prepare a branch summary']);
        // An agent can replace its history. Messages it removed must go, even
        // when the rest overlaps what is already on screen.
        const kept = [{ t: 'user', key: 'next', text: 'Shorten the notes' }, { t: 'final', key: 'short', text: 'Notes shortened' }];
        await pi.hello([{ t: 'user', key: 'first', text: 'Write the release notes' }, ...kept]);
        await roster.getByText('Release notes', { exact: true }).click();
        const conversation = page.locator('.transcript');
        await conversation.getByText('Notes shortened', { exact: true }).waitFor();
        await conversation.getByText('Write the release notes', { exact: true }).waitFor();
        await pi.hello([{ t: 'user', key: 'summary', text: 'Summary so far' }, ...kept]);
        await conversation.getByText('Summary so far', { exact: true }).waitFor();
        expect(await conversation.getByText('Write the release notes', { exact: true }).count()).toBe(0);
        await roster.getByTitle('Settings', { exact: true }).click();
        const settings = page.locator('.settings-index');
        const usagePage = settings.getByRole('button', { name: 'Usage overview' });
        await usagePage.click();
        const figures = page.locator('.metrics');
        await figures.waitFor();
        const totals = await figures.innerText();
        await settings.getByRole('button', { name: 'Conversation' }).click();
        await page.route('**/api/tokdash/report?*', route => route.fulfill({ status: 503 }), { times: 1 });
        await usagePage.click();
        const retry = page.getByRole('alert').getByRole('button', { name: 'Retry' });
        await retry.waitFor();
        expect(await figures.innerText()).toBe(totals);
        await Promise.all([page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/api/tokdash/report'), retry.click()]);
        await retry.waitFor({ state: 'hidden' });
        expect(await figures.innerText()).toBe(totals);
        await settings.getByRole('button', { name: 'General' }).click();
        for (const [locale, heading, general, appearance] of [
          ['zh', '设置', '通用', '外观'],
          ['ja', '設定', '一般', '外観'],
          ['ko', '설정', '일반', '모양'],
          ['es', 'Ajustes', 'General', 'Apariencia'],
          ['en', 'Settings', 'General', 'Appearance'],
        ] as const) {
          await page.locator('.page select:has(option[value=ja])').selectOption(locale);
          await page.getByRole('heading', { name: heading, exact: true }).waitFor();
          await page.locator('.tab.selected').getByTitle(heading, { exact: true }).waitFor();
          await page.getByRole('button', { name: appearance, exact: true }).click();
          await page.getByRole('heading', { name: appearance, exact: true }).waitFor();
          await page.getByRole('button', { name: general, exact: true }).click();
          await roster.getByText('Release notes', { exact: true }).waitFor();
        }
      } catch (error) {
        console.error('Browser workspace', (await page.locator('body').innerText()).slice(0, 700));
        throw error;
      } finally { await context.close(); }
    } finally { await browser.close(); }
  } finally { openCode.stop(); await broker.stop(); await usage.stop(); }
});
