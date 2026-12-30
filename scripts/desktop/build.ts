import { copyFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const output = join(root, 'apps/desktop/dist');
const web = join(root, 'apps/web/dist');
const agentDirectory = join(root, 'apps/client/assets/agents');
const marks = (await readdir(agentDirectory)).filter(name => name.endsWith('.png')).sort();
// Read the product catalogs once, without bundling Dart or the ARB metadata.
const ids = [
  'running', 'failed', 'paused', 'blocked', 'backgroundCommand', 'backgroundWorkflow', 'backgroundAgent', 'backgroundActivity',
  'liveStateRunningCount', 'liveStatePausedCount', 'liveStateFailedCount', 'liveStateDoneCount', 'liveStateFinishedSection',
  'outputEarlierLinesDropped', 'commandNoOutputYet', 'commandNoOutput', 'agentsProgress', 'tokensCount', 'toolsCount', 'exitCode',
  'goal', 'goalPursuing', 'goalPaused', 'goalBlocked', 'objective', 'pause', 'clear', 'tasks', 'plan', 'taskSummary',
  'taskSummaryRunning', 'noTasksReported', 'approve', 'revise', 'revisePlan', 'revisePlanHint', 'sendRevision',
  'settingsEnhancementNeedsInput',
  'sessionsTitle', 'settingsTitle', 'appearanceTitle', 'themeModeSystem', 'themeModeLight', 'themeModeDark',
  'languageLabel', 'textSizeLabel', 'refresh', 'retry', 'brokerProfileBaseUrl', 'save', 'notificationsTitle',
  'settingsCategoryBrokerTitle', 'schedulesTitle', 'edit', 'message', 'cancel', 'newSessionTitle',
  'newSessionAgentLabel', 'newSessionDirectoryLabel', 'sessionComposerModelGenericLabel', 'sessionViewStatus',
  'sessionViewTerminal', 'sessionViewFiles', 'download', 'speed', 'sessionSelectionQuote', 'close',
  'connectionConnect', 'sessionPermissionModeSheetTitle', 'workspaceOverview', 'sessionRosterProjectsLabel',
  'sessionFind', 'serverScopeAll', 'transfersTitle', 'sessionDetailRenameTooltip', 'sessionTakeOver',
  'terminalOutput', 'activity', 'thinking', 'dismiss', 'stop', 'sessionRosterFilters', 'workspaceServerManage',
  'workspaceUndoCloseTabs', 'sessionHide', 'sessionUnhide', 'updatesTitle',
  'exitPlan', 'currentGoal', 'newSessionLaunchOpeningLabel',
  'attentionPageRecent', 'fileViewerModeRendered', 'fileViewerModeSource',
  'connectionConnecting', 'sessionFindOlder', 'transferStatusQueued',
  'sessionPermissionModeFallback', 'questionResolved', 'sessionComposerAgentModeGenericLabel',
  'sessionComposerSendTooltip', 'sessionsEmptyAction', 'serverScopeCurrent',
  'settingsShowBackgroundSessionsTitle', 'settingsBrokerHealthTitle', 'workspace',
  'sessionStatusTooltip', 'fileViewerBrowseFiles', 'sessionRosterAllStatuses',
  'sessionRosterStatusIdle', 'sessionActionsMenu', 'sessionExportTranscript',
  'transferDirectionDownload', 'fileViewerOpenInBrowser', 'usageByAgent',
  'workspaceRunning', 'settingsQuotaWarningsTitle', 'done',
  'scheduleRepeatOnce', 'scheduleRepeatDaily', 'scheduleRepeatWeekdays',
  'scheduleRepeatCron', 'scheduleSendAtLabel', 'sessionHistoryPromptRetry',
  'scheduleMessageEditTitle', 'overviewQuotaAllCompact', 'updatesSelectAll',
  'liveStateClearFinished', 'settingsAndroidAppUpdateCheckAction', 'updatesHistory',
  'routesAutomatic', 'readAloud', 'resume',
  'fileMediaPause', 'sessionRosterNewInProject', 'sessionRosterAllAgents', 'sessionRosterActivityToday', 'workspaceUnreadCompletions',
  'settingsCategoryDisplayTitle', 'settingsCategoryGeneralTitle', 'settingsSessionVisibilityTitle',
  'workspaceToday', 'workspaceTimeShort', 'usageTokensLabel', 'settingsNotificationSendTest', 'storageTitle',
  'sessionDetailTelemetryInput', 'sessionDetailTelemetryOutput', 'sessionDetailTelemetryCacheRead', 'sessionDetailTelemetryCacheWrite',
  'toolRowRead', 'toolRowSearch', 'toolRowSearchFiles', 'toolRowWebSearch', 'toolRowWebLookup', 'toolRowOpenPage',
  'toolRowEdit', 'toolRowEdited', 'toolRowCreated', 'toolRowDeleted', 'toolRowRenamed', 'toolRowChangedFiles', 'toolRowScript',
  'toolReadMissing', 'toolReadUnreadable', 'toolReadEmpty', 'toolReadBinary', 'toolReadTruncated', 'toolOutputTruncated',
  'sessionTurnStatusCancelled',
];
// Messages used by catalog id are found where they are used: tr('someId').
const ui = join(root, 'packages/typescript/client-ui/src');
for (const name of await readdir(ui)) {
  const text = await readFile(join(ui, name), 'utf8');
  for (const [, id] of text.matchAll(/\btr\('(\w+)'/g)) ids.push(id!);
  for (const [, id] of text.matchAll(/\bmsg\('(\w+)'/g)) ids.push(id!);
}
const catalogs: Record<string, Record<string, string>> = {};
const tray: Record<string, string[]> = {};
for (const locale of ['en', 'zh', 'ko', 'ja', 'es']) {
  const file = join(root, 'apps/client/lib/l10n/app_' + locale + '.arb');
  const strings = JSON.parse(await readFile(file, 'utf8'));
  const missing = ids.filter(id => typeof strings[id] !== 'string');
  // The Flutter catalogs fall back to English too, except English itself.
  if (missing.length && locale === 'en') throw Error('Missing in ' + file + ': ' + missing.join(', '));
  catalogs[locale] = Object.fromEntries(ids.map(id => [id, strings[id]]));
  tray[locale] = [strings.desktopTrayOpen, strings.desktopTrayQuit];
}

const packages = new Set<string>();
function recordPackages(build: Bun.BuildOutput) {
  for (const input of Object.keys(build.metafile!.inputs)) {
    const folder = input.replaceAll('\\', '/').match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
    if (folder) packages.add(folder);
  }
}

async function bundle(entry: string, dir: string, host = false) {
  const result = await Bun.build({
    metafile: dir === output,
    entrypoints: [join(root, entry)], outdir: dir, target: host ? 'node' : 'browser',
    format: host ? 'cjs' : 'esm', splitting: !host, external: host ? ['electron', 'undici'] : [],
    naming: host ? '[name].cjs' : { entry: 'app.js', chunk: '[name]-[hash].js' }, minify: !host,
    define: { 'process.env.NODE_ENV': '"production"', WORKSPACE_CATALOGS: JSON.stringify(catalogs),
      WORKSPACE_MARKS: JSON.stringify(marks), ...(host ? { WORKSPACE_TRAY: JSON.stringify(tray) } : { process: 'undefined' }) },
  });
  if (!result.success) throw new AggregateError(result.logs, entry);
  if (dir === output) recordPackages(result);
}

const modules = join(ui, '../node_modules');
const pdf = join(modules, 'pdfjs-dist');
const katex = join(modules, 'katex/dist');

async function readerAssets(dir: string) {
  const worker = await Bun.build({ entrypoints: [join(ui, 'table-worker.ts')], target: 'browser', outdir: dir, minify: true, metafile: dir === output });
  if (!worker.success) throw new AggregateError(worker.logs);
  if (dir === output) recordPackages(worker);
  await copyFile(join(pdf, 'build/pdf.worker.min.mjs'), join(dir, 'pdf-worker.js'));
  for (const name of ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']) {
    await copyFile(join(pdf, 'wasm', name), join(dir, name));
  }
  // Desktop blocks fetch, including file URLs. Import the data only when PDF.js asks for it.
  for (const folder of ['standard_fonts', 'cmaps']) {
    const files = (await readdir(join(pdf, folder))).filter(name => !name.startsWith('LICENSE')).sort();
    const data = await Promise.all(files.map(async name => [name, (await readFile(join(pdf, folder, name))).toString('base64')]));
    await writeFile(join(dir, folder + '.js'), 'export default ' + JSON.stringify(Object.fromEntries(data)));
  }
  const css = await readFile(join(katex, 'katex.min.css'), 'utf8');
  await writeFile(join(dir, 'katex.css'), css.replace(/,url\(fonts[^}]+/g, ''));
  await mkdir(join(dir, 'fonts'), { recursive: true });
  for (const name of await readdir(join(katex, 'fonts'))) {
    if (name.endsWith('.woff2')) await copyFile(join(katex, 'fonts', name), join(dir, 'fonts', name));
  }
  const notices = await Promise.all(['LICENSE', 'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION',
    'cmaps/LICENSE', 'wasm/LICENSE_JBIG2', 'wasm/LICENSE_OPENJPEG', 'wasm/LICENSE_PDFJS_JBIG2', 'wasm/LICENSE_PDFJS_OPENJPEG',
    '../katex/LICENSE'].map(async name => name + '\n' + await readFile(join(pdf, name), 'utf8')));
  await writeFile(join(dir, 'reader-licenses.txt'), notices.join('\n') +
    '\nremark-math and rehype-katex, MIT (same terms as KaTeX above), Copyright Junyoung Choi.\n');
}

// Only packaged resources load in the desktop renderer. Network requests
// there go through the main process. The web entry uses the browser SDK.
for (const [dir, entry] of [
  [web, 'apps/web/src/app.ts'],
  [output, 'apps/desktop/src/renderer/app.ts'],
] as const) {
  await mkdir(dir, { recursive: true });
  // The names of loaded parts change with their content. Drop those of the last build.
  for (const name of await readdir(dir)) if (/-[a-z0-9]{8}\.js$/.test(name)) await unlink(join(dir, name));
  await bundle(entry, dir);
  await readerAssets(dir);
  await copyFile(join(root, 'packages/typescript/client-ui/src/app.css'), join(dir, 'app.css'));
  for (const face of ['Regular', 'Semibold', 'Bold', 'Italic']) {
    await copyFile(join(root, 'apps/client/assets/fonts/Lato-' + face + '.ttf'), join(dir, 'Lato-' + face + '.ttf'));
  }
  await Promise.all(marks.map(name => copyFile(join(agentDirectory, name), join(dir, 'agent-' + name))));
  for (const name of ['cosyncing-lockup-horizontal.svg', 'cosyncing-lockup-horizontal-reverse.svg']) {
    await copyFile(join(root, 'apps/client/assets/brand/source', name), join(dir, name));
  }
  const connect = dir === web ? "'self' https: wss: http: ws:" : "'none'";
  // Desktop loads this from a file URL. Modules and workers there need Electron's
  // GrantFileProtocolExtraPrivileges fuse, which is on by default.
  await writeFile(join(dir, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src blob:; frame-src 'self'; connect-src ${connect}; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>cosyncing</title><link rel="stylesheet" href="./app.css"></head>
<body><div id="root">Starting workspace…</div><script type="module" src="./app.js"></script></body></html>`);
  // Separate opaque, unprivileged wrapper. Document bytes only reach the
  // nested sandbox. Its policy precedes every byte of untrusted markup.
  await writeFile(join(dir, 'preview.html'), `<!doctype html>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'none'; script-src 'unsafe-inline'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
<style>html,body,iframe{display:block;border:0;width:100%;height:100%;margin:0;background:white}</style>
<iframe sandbox="allow-scripts" title="Document"></iframe>
<script>addEventListener('message', e => {
  if (e.source !== parent || typeof e.data?.documentText !== 'string') return;
  const frame = document.querySelector('iframe');
  if (e.data.static) {
    // Only the script that reports the height may run.
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
    addEventListener('message', e => {
      if (e.source === frame.contentWindow && typeof e.data?.height === 'number') parent.postMessage({ height: e.data.height }, '*');
    });
    frame.srcdoc = \`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-\${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'">
<style>body{margin:8px;font:14px system-ui,sans-serif}table{border-collapse:collapse}th,td{padding:4px 10px}</style>
<script nonce="\${nonce}">new ResizeObserver(() => { const root = document.documentElement;
  parent.postMessage({ height: root.offsetHeight + (root.scrollWidth > innerWidth ? 16 : 0) }, '*'); }).observe(document.documentElement)<\\/script>\` + e.data.documentText;
  } else frame.srcdoc = e.data.documentText;
}, {once:true});</script>`);
}
await bundle('apps/desktop/src/main/main.ts', output, true);
// The program file keeps the first icon. Windows shows one of the others in its taskbar.
for (const [name, icon] of [['app_icon', 'app'], ['app_icon_light', 'light'], ['app_icon_dark', 'dark']]) {
  await copyFile(join(root, 'apps/client/windows/runner/resources', name + '.ico'), join(output, icon + '.ico'));
}
await bundle('apps/desktop/src/preload/preload.ts', output, true);
await mkdir(join(root, 'output/desktop'), { recursive: true });
await writeFile(join(root, 'output/desktop/packages.json'), JSON.stringify([...packages].sort()));

if (process.platform === 'win32') {
  // Compile with the Windows .NET Framework toolchain. Use a reference
  // assembly when present and the system installation on runtime-only PCs.
  const windows = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  const framework = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const shared = join(windows, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'System.Speech');
  const reference = join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework', 'v4.8', 'System.Speech.dll');
  const libraries = [reference, join(framework, 'WPF', 'System.Speech.dll'),
    ...(await readdir(shared).catch(() => [])).filter(folder => folder.startsWith('v4.0_'))
      .map(folder => join(shared, folder, 'System.Speech.dll'))];
  const speech = libraries.find(path => existsSync(path));
  if (!speech) throw Error('Install the .NET Framework 4.8 Developer Pack for desktop speech support.');
  execFileSync(join(framework, 'csc.exe'), ['/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/reference:' + speech, '/out:' + join(output, 'Speech.exe'), join(root, 'apps/desktop/src/windows/Speech.cs')],
    { windowsHide: true, stdio: 'inherit' });
}
