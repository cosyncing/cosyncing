#!/usr/bin/env bun
export {};
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@cosyncing/adapter-api';
import type { GrokDriveConnection } from '../src/drive.ts';
import {
  GROK_AUTH_READY_TTL_MS,
  GROK_AUTH_UNREADY_TTL_MS,
  GrokAdapter,
} from '../src/implementation.ts';
import { grokAuthMethod } from '../src/auth.ts';
import {
  GROK_MEASURED_VERSIONS,
  discoverGrokStore,
  grokHistorySourceIdentity,
} from '../src/store.ts';
import { GROK_VERSION_FAILURE_TTL_MS, GROK_VERSION_SUCCESS_TTL_MS } from '../src/version.ts';
import { buildGrokFixtureTree, writeFakeGrokBinary } from './fixtures/tree.ts';

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(25);
  }
  return predicate();
}

const root = mkdtempSync(join(tmpdir(), 'cosyncing-grok-identity-'));
const store = join(root, 'home');
const cwd = join(root, 'workspace');
const bin = join(root, 'bin');
mkdirSync(store, { recursive: true });
mkdirSync(cwd, { recursive: true });
try {
  let missingAuthRefused = false;
  let malformedAuthRefused = false;
  let interactiveOnlyRefused = false;
  let overLimitAuthRefused = false;
  try { grokAuthMethod({ authMethods: [] }); } catch { missingAuthRefused = true; }
  try { grokAuthMethod({ authMethods: [{ id: '' }] }); } catch { malformedAuthRefused = true; }
  try { grokAuthMethod({ authMethods: [{ id: 'grok.com' }] }); } catch { interactiveOnlyRefused = true; }
  try {
    grokAuthMethod({ authMethods: Array.from({ length: 33 }, (_, index) => ({ id: `method-${index}` })) });
  } catch { overLimitAuthRefused = true; }
  check('auth readiness fails closed for missing, malformed, interactive-only, and over-limit catalogs',
    missingAuthRefused && malformedAuthRefused && interactiveOnlyRefused && overLimitAuthRefused);
  check('auth readiness selects only the measured reusable cached token by default',
    grokAuthMethod({ authMethods: [{ id: 'cached_token' }, { id: 'grok.com' }] }) === 'cached_token');

  // The auth-readiness probe as the roster asks it: how often it starts a child,
  // how that child is closed, and what it logs. Probe clients have no trace sink
  // of their own, so their lines reach console.error exactly as they reach the
  // broker log, and this block reads them there. It runs before any other Grok
  // child exists, so every exit line below belongs to a probe.
  {
    const probeFake = writeFakeGrokBinary(join(root, 'probe-bin'), join(root, 'probe-home'));
    let clock = Date.parse('2026-11-23T00:00:00.000Z');
    const probeAdapter = new GrokAdapter({
      command: probeFake.path,
      env: probeFake.env,
      requestTimeoutMs: 2_000,
      now: () => clock,
    });
    const logged: string[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    const exits = () => logged.filter((line) => line.includes('child-exit op=child'));
    const probeSpawns = () => probeFake.events().filter((event) => event.kind === 'spawn');
    const ledgerOf = (pid: unknown) => probeFake.events()
      .filter((event) => event.pid === pid)
      .map((event) => String(event.kind));
    try {
      probeFake.env.FAKE_GROK_VENDOR_NOTICES = '1';
      const firstReady = await probeAdapter.canCreateSession();
      const firstExited = await waitFor(() => exits().length === 1, 10_000);
      const firstPid = probeSpawns()[0]?.pid;
      check('GK-2: a probe logs no line for Grok\'s _x.ai vendor notices and still traces other unknown notifications',
        firstReady
          && ledgerOf(firstPid).includes('vendor-notices')
          && !logged.some((line) => line.includes('op=_x.ai/'))
          && logged.some((line) => line.includes('unhandled-extension op=_vendor.test/notice'))
          && logged.some((line) => line.includes('unknown-method op=fake/unknown_notice')),
        JSON.stringify(logged));
      check('GK-1: a probe child that finishes its stdin-EOF cleanup in time exits on stdin close, with no signal',
        firstExited
          && exits()[0]?.includes('(code 0, signal null)') === true
          && ledgerOf(firstPid).includes('stdin-end')
          && !ledgerOf(firstPid).includes('sigterm'),
        JSON.stringify({ exits: exits(), ledger: ledgerOf(firstPid) }));
      delete probeFake.env.FAKE_GROK_VENDOR_NOTICES;

      clock += GROK_AUTH_READY_TTL_MS - 1;
      const reusedReady = await probeAdapter.canCreateSession();
      const spawnsInsideWindow = probeSpawns().length;
      // A real Grok usually needs longer than the 2-second stdin grace to finish
      // its EOF cleanup. The next probe child behaves that way.
      probeFake.env.FAKE_GROK_LINGER_AFTER_STDIN_END_MS = '30000';
      clock += 1;
      const renewedReady = await probeAdapter.canCreateSession();
      const answeredBeforeReap = exits().length === 1;
      check('GK-1: a ready answer is reused for the whole success window, then renewed by exactly one probe child',
        reusedReady && spawnsInsideWindow === 1 && renewedReady && probeSpawns().length === 2,
        JSON.stringify({ spawnsInsideWindow, spawns: probeSpawns().length, readyTtlMs: GROK_AUTH_READY_TTL_MS }));
      const lingerExited = await waitFor(() => exits().length === 2, 15_000);
      const lingerLedger = ledgerOf(probeSpawns()[1]?.pid);
      check('GK-1: a probe child still alive after the stdin grace gets SIGTERM, not SIGKILL, and the answer does not wait for it',
        answeredBeforeReap
          && lingerExited
          && exits()[1]?.includes('(code 143, signal null)') === true
          && lingerLedger.includes('stdin-end')
          && lingerLedger.indexOf('stdin-end') < lingerLedger.indexOf('sigterm'),
        JSON.stringify({ answeredBeforeReap, exits: exits(), ledger: lingerLedger }));
      delete probeFake.env.FAKE_GROK_LINGER_AFTER_STDIN_END_MS;

      // Signed out: Grok advertises only its interactive login.
      probeFake.env.FAKE_GROK_AUTH_METHODS = JSON.stringify([{ id: 'grok.com', name: 'Grok' }]);
      clock += GROK_AUTH_READY_TTL_MS;
      const signedOut = await probeAdapter.canCreateSession();
      clock += GROK_AUTH_UNREADY_TTL_MS - 1;
      const stillSignedOut = await probeAdapter.canCreateSession();
      const spawnsInsideFailureWindow = probeSpawns().length;
      delete probeFake.env.FAKE_GROK_AUTH_METHODS; // `grok login`
      clock += 1;
      const signedIn = await probeAdapter.canCreateSession();
      check('GK-1: a not-ready answer is reused only for the shorter failure window, so a sign-in is noticed within it',
        GROK_AUTH_UNREADY_TTL_MS < GROK_AUTH_READY_TTL_MS
          && !signedOut && !stillSignedOut && spawnsInsideFailureWindow === 3
          && signedIn && probeSpawns().length === 4,
        JSON.stringify({ spawnsInsideFailureWindow, spawns: probeSpawns().length }));
      const allExited = await waitFor(() => exits().length === 4, 10_000);
      check('GK-1: no probe child needed SIGKILL',
        allExited && !logged.some((line) => line.includes('SIGKILL')),
        JSON.stringify(exits()));
      const probeStarts = probeFake.events()
        .filter((event) => event.kind === 'spawn' || event.kind === 'version-probe');
      check('SP-1: every probe child and every version probe carries the self-updater guard',
        probeStarts.some((event) => event.kind === 'spawn')
          && probeStarts.some((event) => event.kind === 'version-probe')
          && probeStarts.every((event) => event.autoUpdateDisabled === '1'),
        JSON.stringify(probeStarts.filter((event) => event.autoUpdateDisabled !== '1')));
    } finally {
      console.error = consoleError;
    }
  }

  // Create's child and a Drive child read the same way. Grok 1.0.92 sends a dozen
  // `_x.ai/session/setup` notices per create and, during a turn, one
  // `_x.ai/session_notification` per streamed tool-argument chunk (a captured Drive session
  // traced 275). None is read, and none may become a broker log line. An
  // `_x.ai/session/update` is read, so one whose params cannot be read is still traced.
  {
    const noticeFake = writeFakeGrokBinary(join(root, 'notice-bin'), join(root, 'notice-home'));
    const noticeAdapter = new GrokAdapter({ command: noticeFake.path, env: noticeFake.env, requestTimeoutMs: 2_000 });
    const logged: string[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    let noticeDrive: GrokDriveConnection | undefined;
    try {
      noticeFake.env.FAKE_GROK_VENDOR_NOTICES = '1';
      const noticeCreated = await noticeAdapter.createSession({ directory: cwd });
      noticeDrive = await noticeAdapter.attach(noticeCreated.id, 'resume') as GrokDriveConnection;
      const noticeLive: AgentMessage[] = [];
      noticeDrive.subscribe((message) => noticeLive.push(message));
      await noticeDrive.sendPrompt({ text: 'turn with vendor notices' });
      const sentAt = noticeFake.events().filter((event) => event.kind === 'vendor-notices').map((event) => event.at);
      check('Create and Drive children log no line for Grok\'s _x.ai notices and still trace other unknown ones',
        sentAt.includes('session/new')
          && sentAt.includes('session/prompt')
          && noticeLive.some((message) => message.type === 'run-summary' && message.status === 'done')
          && !logged.some((line) => line.includes('op=_x.ai/') && !line.includes('op=_x.ai/session/update:'))
          && logged.some((line) => line.includes('unhandled-extension op=_vendor.test/notice')),
        JSON.stringify({ sentAt, logged }));
      check('a Drive child still traces an _x.ai/session/update whose params it cannot read',
        logged.some((line) => line.includes('unhandled-extension op=_x.ai/session/update:')),
        JSON.stringify(logged));
    } finally {
      delete noticeFake.env.FAKE_GROK_VENDOR_NOTICES;
      await noticeDrive?.close();
      console.error = consoleError;
    }
  }

  // Grok 1.0.92's own notices about the session (2026-11-24 capture; the fake sends the captured
  // shapes under FAKE_GROK_SESSION_NOTICES): `model_changed` just before it answers session/load,
  // and `session_summary_generated` with the title it generates during the first prompt.
  {
    const sessionInfoUpdates = (messages: readonly AgentMessage[], field: string) =>
      messages.flatMap((message) => message.type === 'metadata-update' && message.key === 'sessionInfo'
        && typeof message.value === 'object' && message.value !== null && field in message.value
        ? [message.value as Record<string, unknown>]
        : []);
    const noticeDrive = async (name: string, options: { title?: string; modelChangedTo?: string }) => {
      const noticeFake = writeFakeGrokBinary(join(root, `${name}-bin`), join(root, `${name}-home`));
      noticeFake.env.FAKE_GROK_SESSION_NOTICES = '1';
      if (options.modelChangedTo) noticeFake.env.FAKE_GROK_MODEL_CHANGED_TO = options.modelChangedTo;
      const noticeAdapter = new GrokAdapter({ command: noticeFake.path, env: noticeFake.env, requestTimeoutMs: 2_000 });
      const created = await noticeAdapter.createSession({
        directory: cwd,
        ...(options.title ? { title: options.title } : {}),
        model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'high' },
      });
      const drive = await noticeAdapter.attach(created.id, 'resume') as GrokDriveConnection;
      const live: AgentMessage[] = [];
      drive.subscribe((message) => live.push(message));
      let error: unknown;
      try { await drive.sendPrompt({ text: 'first prompt' }); } catch (caught) { error = caught; }
      return { drive, live, error };
    };
    const generated = await noticeDrive('generated-title', {});
    check('the title Grok generates during the first prompt becomes the session title',
      generated.error === undefined
        && JSON.stringify(sessionInfoUpdates(generated.live, 'title')) === JSON.stringify([{ title: 'Generated fixture title' }])
        && generated.drive.info.title === 'Generated fixture title',
      JSON.stringify({ error: String(generated.error ?? ''), titles: sessionInfoUpdates(generated.live, 'title') }));
    check('the model_changed Grok sends during session/load is not a change of model',
      sessionInfoUpdates(generated.live, 'currentModel').length === 0
        && generated.drive.info.currentModel?.modelID === 'grok-4.6',
      JSON.stringify(sessionInfoUpdates(generated.live, 'currentModel')));
    await generated.drive.close();

    const chosen = await noticeDrive('chosen-title', { title: 'Chosen title' });
    check('a title the user chose at Create is not replaced by the one Grok generates',
      chosen.error === undefined
        && sessionInfoUpdates(chosen.live, 'title').length === 0
        && chosen.drive.info.title === 'Chosen title',
      JSON.stringify({ error: String(chosen.error ?? ''), titles: sessionInfoUpdates(chosen.live, 'title') }));
    await chosen.drive.close();

    const switched = await noticeDrive('model-changed', { modelChangedTo: 'grok-4.5' });
    check('a model_changed from the running child becomes the current model',
      switched.error === undefined
        && switched.drive.driving
        && sessionInfoUpdates(switched.live, 'currentModel')
          .some((value) => (value.currentModel as { modelID?: string; label?: string }).modelID === 'grok-4.5'
            && (value.currentModel as { label?: string }).label === 'Grok 4.5')
        && switched.drive.info.currentModel?.modelID === 'grok-4.5',
      JSON.stringify({ error: String(switched.error ?? ''), models: sessionInfoUpdates(switched.live, 'currentModel') }));
    await switched.drive.close();
  }

  const fake = writeFakeGrokBinary(bin, store);
  const adapter = new GrokAdapter({ command: fake.path, env: fake.env, homeDir: root, requestTimeoutMs: 2_000, testOnlyEnableUnverifiedDrive: true });
  check('the exact fake binary is available, authenticated, and create-enabled',
    await adapter.isAvailable() && await adapter.canCreateSession());

  const models = await adapter.listModels();
  check('pre-session model discovery reads initialize modelState without creating a session',
    models.length === 2
      && models[0]?.label === 'Grok 4.6'
      && models[0]?.reasoningEfforts?.some((effort) => effort.effort === 'high') === true,
    JSON.stringify(models));

  const created = await adapter.createSession({
    directory: cwd,
    title: 'Requested Grok title',
    model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'high' },
    permissionMode: 'default',
  });
  // Create re-derives id/cwd/model/title from the durable row: conformance C07 (grok).
  check('create records Drive eligibility only after the durable row appears', created.control?.drive.supported === true);

  // A pre-existing durable UUID never becomes broker-owned Drive: conformance C07 (second half).

  const observe = await adapter.attach(created.id, 'observe');
  await observe.close(); // Observe is read-only and spawns nothing: conformance C03/C04.

  const childId = '019f9d70-e38e-7591-9a24-74a06ad89482';
  const groupDir = join(store, 'sessions', encodeURIComponent(cwd));
  const childDir = join(groupDir, childId);
  const childMetaRoot = join(groupDir, created.id, 'subagents');
  const childMetaDir = join(childMetaRoot, childId);
  mkdirSync(childDir, { recursive: true });
  mkdirSync(childMetaDir, { recursive: true });
  writeFileSync(join(childDir, 'summary.json'), `${JSON.stringify({
    info: { id: childId, cwd },
    session_kind: 'subagent',
    session_summary: 'Adapter child fixture',
    current_model_id: 'grok-4.6',
    reasoning_effort: 'high',
    agent_name: 'general-purpose',
  })}\n`);
  writeFileSync(join(childMetaDir, 'meta.json'), `${JSON.stringify({
    child_session_id: childId,
    subagent_id: childId,
    parent_session_id: created.id,
    child_cwd: cwd,
  })}\n`);
  const childRoster = await adapter.discoverSessions();
  const childRow = childRoster.find((row) => row.id === childId);
  const childParent = childRoster.find((row) => row.id === created.id);
  const childObserve = await adapter.attach(childId, 'observe');
  let childResumeRefused = false;
  try { await adapter.attach(childId, 'resume'); } catch { childResumeRefused = true; }
  check('Grok projects measured children with parent native lineage and Observe-only control',
    childRow?.origin === 'subagent'
      && childRow.parentThreadId === childParent?.nativeId
      && childRow.nativeId === childId
      && childRow.attachMode === 'observe'
      && childRow.control?.drive.supported === false
      && childRow.terminalSyncHint === undefined
      && childObserve.info.origin === 'subagent'
      && childResumeRefused,
    JSON.stringify(childRow));
  await childObserve.close();
  rmSync(childDir, { recursive: true, force: true });
  rmSync(childMetaRoot, { recursive: true, force: true });

  const laggedStore = join(root, 'lagged-home');
  const laggedFake = writeFakeGrokBinary(join(root, 'lagged-bin'), laggedStore);
  laggedFake.env.FAKE_GROK_SUMMARY_EFFORT_OVERRIDE = 'high';
  const laggedAdapter = new GrokAdapter({
    command: laggedFake.path,
    env: laggedFake.env,
    homeDir: root,
    requestTimeoutMs: 2_000,
    testOnlyEnableUnverifiedDrive: true,
  });
  const laggedCreated = await laggedAdapter.createSession({
    directory: cwd,
    model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'xhigh' },
    permissionMode: 'default',
  });
  const laggedDrive = await laggedAdapter.attach(laggedCreated.id, 'resume') as GrokDriveConnection;
  await laggedDrive.listCommands();
  check('promptless durable effort lag is accepted only after session/load confirms the requested effort',
    laggedCreated.currentModel?.reasoningEffort === 'xhigh'
      && laggedDrive.info.currentModel?.reasoningEffort === 'xhigh'
      && laggedDrive.driving,
    JSON.stringify(laggedDrive.info));
  await laggedDrive.close();

  const mismatchedStore = join(root, 'mismatched-home');
  const mismatchedFake = writeFakeGrokBinary(join(root, 'mismatched-bin'), mismatchedStore);
  mismatchedFake.env.FAKE_GROK_SUMMARY_EFFORT_OVERRIDE = 'high';
  mismatchedFake.env.FAKE_GROK_LOAD_EFFORT_OVERRIDE = 'high';
  const mismatchedAdapter = new GrokAdapter({
    command: mismatchedFake.path,
    env: mismatchedFake.env,
    homeDir: root,
    requestTimeoutMs: 2_000,
    testOnlyEnableUnverifiedDrive: true,
  });
  let unconfirmedEffortRefused = false;
  try {
    await mismatchedAdapter.createSession({
      directory: cwd,
      model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'xhigh' },
      permissionMode: 'default',
    });
  } catch { unconfirmedEffortRefused = true; }
  check('create refuses an effort that session/load does not confirm', unconfirmedEffortRefused);

  const drive = await adapter.attach(created.id, 'resume') as GrokDriveConnection;
  const spawnsBeforePrompt = fake.spawnCount();
  const live: AgentMessage[] = [];
  const stop = drive.subscribe((message) => live.push(message));
  fake.env.FAKE_GROK_PERMISSION_BEFORE_EXIT = '1';
  const firstTurn = drive.sendPrompt({ text: 'first fake turn', clientMessageId: 'client-first' });
  for (let attempt = 0; attempt < 100
    && !drive.getPending().some((message) => message.type === 'permission-request'); attempt += 1) {
    await Bun.sleep(10);
  }
  const firstPermission = drive.getPending().find((message) => message.type === 'permission-request');
  const activeRoster = await adapter.discoverSessions();
  const activeObserve = await adapter.attach(created.id, 'observe');
  check('roster discovery and Observe attach during an active durable append preserve Drive eligibility',
    firstPermission?.type === 'permission-request'
      && drive.driving
      && activeRoster.find((row) => row.id === created.id)?.control?.drive.state === 'driving'
      && activeObserve.info.attachMode === 'observe');
  await drive.respondPermission(firstPermission!.requestId, 'approve');
  await firstTurn;
  const history = await drive.getHistory();
  const first = history.find((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
    message.type === 'user-message' && message.text === 'first fake turn');
  check('lazy Resume starts one stdio child, session/loads the exact id, and preserves event correlation',
    fake.spawnCount() === spawnsBeforePrompt + 1
      && first?.clientKey === 'client-first'
      && first.queued === false,
    JSON.stringify({ first, events: fake.events() }));
  const activeObserveHistory = await activeObserve.getHistory();
  check('Observe opened during the active append reuses the writer correlation registry',
    activeObserveHistory.filter((message) => message.type === 'user-message'
      && message.text === 'first fake turn').length === 1
      && activeObserveHistory.some((message) => message.type === 'user-message'
        && message.text === 'first fake turn'
        && message.key === first?.key
        && message.clientKey === 'client-first'));
  await activeObserve.close();
  delete fake.env.FAKE_GROK_PERMISSION_BEFORE_EXIT;
  const driveSpawn = fake.events().find((event) => event.kind === 'spawn'
    && Array.isArray(event.argv)
    && (event.argv as unknown[]).includes('--permission-mode'));
  check('Drive child is launched without always-approve and with the owned permission mode',
    Array.isArray(driveSpawn?.argv)
      && !(driveSpawn.argv as unknown[]).includes('--always-approve')
      && (driveSpawn.argv as unknown[]).includes('--permission-mode')
      && (driveSpawn.argv as unknown[]).includes('default')
      && (driveSpawn.argv as unknown[]).indexOf('--permission-mode') < (driveSpawn.argv as unknown[]).indexOf('agent')
      && (driveSpawn.argv as unknown[]).indexOf('--model') > (driveSpawn.argv as unknown[]).indexOf('agent')
      && (driveSpawn.argv as unknown[]).indexOf('--reasoning-effort') > (driveSpawn.argv as unknown[]).indexOf('agent')
      && (driveSpawn.argv as unknown[]).indexOf('--reasoning-effort') < (driveSpawn.argv as unknown[]).indexOf('stdio'),
    JSON.stringify(driveSpawn));

  // Grok updates itself in place during an ACP bring-up. The version gate
  // detects that afterwards and revokes ownership, but detection is not
  // prevention: an unattended broker drifted the binary eleven releases, and
  // every Drive leg was refused until it was reinstalled by hand. Assert on
  // EVERY start, because one unguarded start is enough to move the binary.
  //
  // Version probes are included deliberately. `--version` was measured NOT to
  // trigger an update, but that is a property of one release of an updater we
  // do not control, and the probe runs on every Drive-eligibility question --
  // so it is both the most frequent start and the easiest to forget. It ran
  // with a bare environment while `drive.ts` wrapped the identical probe.
  const starts = fake.events().filter((event) =>
    event.kind === 'spawn' || event.kind === 'version-probe');
  const acpChildren = starts.filter((event) => event.kind === 'spawn');
  const versionProbes = starts.filter((event) => event.kind === 'version-probe');
  check('every Grok child start suppresses the in-place self-updater',
    acpChildren.length > 0 && versionProbes.length > 0
      && starts.every((event) => event.autoUpdateDisabled === '1'),
    JSON.stringify({
      acpChildren: acpChildren.length,
      versionProbes: versionProbes.length,
      unguarded: starts.filter((event) => event.autoUpdateDisabled !== '1')
        .map((event) => ({ kind: event.kind, argv: event.argv })),
    }));

  // Grok 1.0.92 renames a fresh summary.json over the old one several times around
  // session/load, some after the answer (a 2026-11-24 capture). The relaunch's durable read
  // lands in that window; a single read there found no session and revoked Drive for good.
  fake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS = '150';
  const spawnsBeforeRewrites = fake.spawnCount();
  let rewriteRelaunchError: unknown;
  try {
    await drive.sendPrompt({
      text: 'relaunch while Grok rewrites its summary',
      model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'low' },
      permissionMode: 'default',
    });
  } catch (error) { rewriteRelaunchError = error; }
  delete fake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS;
  const drivingAfterRewrites = drive.driving;
  const rewritesDone = await waitFor(
    () => fake.events().some((event) => event.kind === 'summary-rewrites-done'), 3_000);
  const rewrites = fake.events().filter((event) => event.kind === 'summary-rewrites-done');
  check('a relaunch whose session/load is followed by Grok\'s summary.json rewrites keeps Drive',
    rewriteRelaunchError === undefined
      && drivingAfterRewrites
      && fake.spawnCount() === spawnsBeforeRewrites + 1
      && drive.info.currentModel?.reasoningEffort === 'low'
      && rewritesDone
      && rewrites.some((event) => typeof event.count === 'number' && event.count > 0)
      && (await adapter.discoverSessions()).find((row) => row.id === created.id)?.control?.drive.state === 'driving',
    JSON.stringify({ error: String(rewriteRelaunchError ?? ''), rewrites, driving: drive.driving }));

  // The same saves can leave the summary from before the relaunch in place for a moment, still
  // naming the previous model. A durable read that lands there must keep reading until the
  // switched model is saved; refusing it revoked Drive for good. Own store, so the session
  // above keeps its model for the checks that follow.
  {
    const staleStore = join(root, 'stale-home');
    const staleFake = writeFakeGrokBinary(join(root, 'stale-bin'), staleStore);
    const staleAdapter = new GrokAdapter({ command: staleFake.path, env: staleFake.env, requestTimeoutMs: 2_000 });
    let staleDrive: GrokDriveConnection | undefined;
    try {
      const staleCreated = await staleAdapter.createSession({
        directory: cwd,
        model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'high' },
        permissionMode: 'default',
      });
      staleDrive = await staleAdapter.attach(staleCreated.id, 'resume') as GrokDriveConnection;
      staleFake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS = '300';
      staleFake.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS = '200';
      let staleError: unknown;
      try {
        await staleDrive.sendPrompt({
          text: 'switch while Grok still shows the previous model',
          model: { providerID: 'xai', modelID: 'grok-4.5' },
          permissionMode: 'default',
        });
      } catch (error) { staleError = error; }
      delete staleFake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS;
      delete staleFake.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS;
      const staleDone = await waitFor(
        () => staleFake.events().some((event) => event.kind === 'summary-rewrites-done'), 3_000);
      const staleRewrites = staleFake.events().filter((event) => event.kind === 'summary-rewrites-done');
      const staleDurable = (await discoverGrokStore({ root: staleStore })).find((row) => row.id === staleCreated.id);
      check('a session/load followed by the previous summary keeps Drive once the switched model is saved',
        staleError === undefined
          && staleDrive.driving
          && staleDrive.info.currentModel?.modelID === 'grok-4.5'
          && staleDone
          && staleRewrites.some((event) => typeof event.stale === 'number' && event.stale > 0)
          && staleDurable?.model === 'grok-4.5'
          && (await staleAdapter.discoverSessions()).find((row) => row.id === staleCreated.id)?.control?.drive.state === 'driving',
        JSON.stringify({ error: String(staleError ?? ''), staleRewrites, info: staleDrive.info }));
    } finally {
      await staleDrive?.close();
    }
  }

  // A custom model whose `[model.<key>]` key differs from the model id it names. Grok 1.0.92
  // lists and loads it under the key and stores the id in summary.json (a 2026-11-24 capture;
  // the fake does the same under FAKE_GROK_CUSTOM_MODEL), so the stored session asks for the id.
  {
    const customStore = join(root, 'custom-home');
    const customFake = writeFakeGrokBinary(join(root, 'custom-bin'), customStore);
    customFake.env.FAKE_GROK_CUSTOM_MODEL = '1';
    const customAdapter = new GrokAdapter({ command: customFake.path, env: customFake.env, requestTimeoutMs: 2_000 });
    const restartedCustomAdapter = async (sessionId: string) => {
      const row = (await discoverGrokStore({ root: customStore })).find((candidate) => candidate.id === sessionId)!;
      const historyBoundary = await grokHistorySourceIdentity(row);
      return new GrokAdapter({
        command: customFake.path,
        env: customFake.env,
        requestTimeoutMs: 2_000,
        resolveStoredDriveState: (info) => info.id === sessionId ? { historyBoundary } : undefined,
      });
    };
    let customDrive: GrokDriveConnection | undefined;
    let resumedDrive: GrokDriveConnection | undefined;
    let fallbackDrive: GrokDriveConnection | undefined;
    try {
      const customCreated = await customAdapter.createSession({
        directory: cwd,
        model: { providerID: 'xai', modelID: 'byok' },
        permissionMode: 'default',
      });
      customDrive = await customAdapter.attach(customCreated.id, 'resume') as GrokDriveConnection;
      let customError: unknown;
      try { await customDrive.sendPrompt({ text: 'prompt on the custom model' }); } catch (error) { customError = error; }
      const customStored = (await discoverGrokStore({ root: customStore })).find((row) => row.id === customCreated.id);
      check('a custom model picked by its key keeps Drive while summary.json stores the model id',
        customError === undefined
          && customDrive.driving
          && customStored?.model === 'byok-model'
          && customDrive.info.currentModel?.modelID === 'byok',
        JSON.stringify({ error: String(customError ?? ''), stored: customStored?.model, info: customDrive.info.currentModel }));
      await customDrive.close();

      // After a broker restart, Resume starts from the stored id; session/load answers the key.
      resumedDrive = await (await restartedCustomAdapter(customCreated.id))
        .attach(customCreated.id, 'resume') as GrokDriveConnection;
      const resumedSeen: AgentMessage[] = [];
      resumedDrive.subscribe((message) => resumedSeen.push(message));
      let resumedError: unknown;
      try { await resumedDrive.sendPrompt({ text: 'resumed on the custom model' }); } catch (error) { resumedError = error; }
      const resumedSpawn = customFake.events().filter((event) => event.kind === 'spawn').at(-1);
      const resumedArgv = Array.isArray(resumedSpawn?.argv) ? resumedSpawn.argv as unknown[] : [];
      check('Resume asks for the stored model id, keeps Drive, and shows the model under its key',
        resumedError === undefined
          && resumedDrive.driving
          && resumedArgv[resumedArgv.indexOf('--model') + 1] === 'byok-model'
          && resumedDrive.info.currentModel?.modelID === 'byok'
          && resumedDrive.info.currentModel?.label === 'BYOK model'
          && resumedSeen.some((message) => message.type === 'metadata-update' && message.key === 'sessionInfo'
            && (message.value as { currentModel?: { modelID?: string } }).currentModel?.modelID === 'byok'),
        JSON.stringify({ error: String(resumedError ?? ''), argv: resumedArgv, info: resumedDrive.info.currentModel }));
      await resumedDrive.close();

      // The stored id answered by a model whose own id is another one is not that model.
      customFake.env.FAKE_GROK_LOAD_MODEL_OVERRIDE = 'grok-4.5';
      fallbackDrive = await (await restartedCustomAdapter(customCreated.id))
        .attach(customCreated.id, 'resume') as GrokDriveConnection;
      let fallbackRefused = false;
      try { await fallbackDrive.sendPrompt({ text: 'must not run on another model' }); } catch { fallbackRefused = true; }
      delete customFake.env.FAKE_GROK_LOAD_MODEL_OVERRIDE;
      check('Resume refuses a session/load that answers the stored id with a different model',
        fallbackRefused && !fallbackDrive.driving,
        JSON.stringify({ info: fallbackDrive.info.currentModel }));
    } finally {
      await customDrive?.close();
      await resumedDrive?.close();
      await fallbackDrive?.close();
    }
  }

  // Switching models while driving, with custom models whose keys differ from their ids (byok
  // names byok-model, byok-alt names byok-alt-model). session/load confirms the requested key;
  // summary.json is checked only for the stale case, a summary that still names the model that ran
  // before the switch. Each case has its own fake (one session per fake) and adapter.
  {
    const switchCase = async (name: string, modelID: string) => {
      const store = join(root, `${name}-home`);
      const switchFake = writeFakeGrokBinary(join(root, `${name}-bin`), store);
      switchFake.env.FAKE_GROK_CUSTOM_MODEL = '1';
      const switchAdapter = new GrokAdapter({ command: switchFake.path, env: switchFake.env, requestTimeoutMs: 2_000 });
      const created = await switchAdapter.createSession({ directory: cwd, model: { providerID: 'xai', modelID }, permissionMode: 'default' });
      const switchDrive = await switchAdapter.attach(created.id, 'resume') as GrokDriveConnection;
      const prompt = async (text: string, model?: string): Promise<unknown> => {
        try {
          await switchDrive.sendPrompt({ text, ...(model ? { model: { providerID: 'xai', modelID: model } } : {}) });
          return undefined;
        } catch (error) { return error; }
      };
      const stored = async () => (await discoverGrokStore({ root: store })).find((row) => row.id === created.id)?.model;
      return { switchFake, switchDrive, prompt, stored };
    };

    // From a custom model to a listed one while the summary still names the custom model's id.
    const away = await switchCase('switch-away', 'byok');
    try {
      const first = await away.prompt('on the custom model');
      away.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE = 'byok-model';
      const switched = await away.prompt('must not run while the summary names the previous model', 'grok-4.6');
      delete away.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      check('a switch to a listed model is refused while summary.json still names the previous custom model\'s id',
        first === undefined
          && switched !== undefined
          && /durable summary reports model byok-model/u.test(String(switched))
          && !away.switchDrive.driving,
        JSON.stringify({ first: String(first ?? ''), switched: String(switched ?? ''), info: away.switchDrive.info.currentModel }));
    } finally {
      delete away.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      await away.switchDrive.close();
    }

    // To a custom key this broker has not seen: session/load confirms it and the summary stores
    // its id, which is then known as that key's.
    const fresh = await switchCase('switch-fresh', 'grok-4.6');
    try {
      const first = await fresh.prompt('on a listed model');
      const switched = await fresh.prompt('on a custom model not seen before', 'byok-alt');
      const storedAfterSwitch = await fresh.stored();
      check('a switch to a custom key not seen before keeps Drive while summary.json stores its id',
        first === undefined
          && switched === undefined
          && fresh.switchDrive.driving
          && fresh.switchDrive.info.currentModel?.modelID === 'byok-alt'
          && storedAfterSwitch === 'byok-alt-model',
        JSON.stringify({ first: String(first ?? ''), switched: String(switched ?? ''), stored: storedAfterSwitch, info: fresh.switchDrive.info.currentModel }));
      // Learned: byok-alt-model is byok-alt's id, so another key whose summary names it is not running.
      const listed = await fresh.prompt('on a listed model again', 'grok-4.5');
      fresh.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE = 'byok-alt-model';
      const other = await fresh.prompt('must not run while the summary names another key\'s id', 'byok');
      delete fresh.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      check('the id a custom key stored is then known as that key\'s, not another one\'s',
        listed === undefined
          && other !== undefined
          && /durable summary reports model byok-alt-model/u.test(String(other))
          && !fresh.switchDrive.driving,
        JSON.stringify({ listed: String(listed ?? ''), other: String(other ?? '') }));
    } finally {
      delete fresh.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      await fresh.switchDrive.close();
    }

    // From one custom key to another: the summary from before the switch, naming the first key's
    // id, is not taken for the second's; Drive continues once the second's id is saved.
    const between = await switchCase('switch-between', 'byok');
    try {
      const first = await between.prompt('on the first custom model');
      between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS = '300';
      between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS = '200';
      const switched = await between.prompt('on the second custom model', 'byok-alt');
      delete between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS;
      delete between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS;
      const rewritesDone = await waitFor(
        () => between.switchFake.events().some((event) => event.kind === 'summary-rewrites-done'), 3_000);
      const staleSaves = between.switchFake.events().filter((event) => event.kind === 'summary-rewrites-done');
      const storedAfterSwitch = await between.stored();
      check('a switch between custom keys keeps Drive once the summary stores the second key\'s id',
        first === undefined
          && switched === undefined
          && between.switchDrive.driving
          && between.switchDrive.info.currentModel?.modelID === 'byok-alt'
          && rewritesDone
          && staleSaves.some((event) => typeof event.stale === 'number' && event.stale > 0)
          && storedAfterSwitch === 'byok-alt-model',
        JSON.stringify({ first: String(first ?? ''), switched: String(switched ?? ''), staleSaves, stored: storedAfterSwitch }));
      between.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE = 'byok-alt-model';
      const back = await between.prompt('must not run while the summary names the first key\'s id', 'byok');
      delete between.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      check('a switch between custom keys is refused while the summary still names the previous key\'s id',
        back !== undefined
          && /durable summary reports model byok-alt-model/u.test(String(back))
          && !between.switchDrive.driving,
        JSON.stringify({ back: String(back ?? '') }));
    } finally {
      delete between.switchFake.env.FAKE_GROK_SUMMARY_MODEL_OVERRIDE;
      delete between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_REWRITE_MS;
      delete between.switchFake.env.FAKE_GROK_LOAD_SUMMARY_STALE_MS;
      await between.switchDrive.close();
    }
  }

  const spawnsBeforeSwitch = fake.spawnCount();
  fake.env.FAKE_GROK_DONE_METHOD = 'x.ai/session/update';
  await drive.sendPrompt({
    text: 'model-switched fake turn',
    model: { providerID: 'xai', modelID: 'grok-4.5' },
    permissionMode: 'default',
  });
  check('existing-session model/mode switch relaunches one child and reloads the same durable id',
    fake.spawnCount() === spawnsBeforeSwitch + 1
      && drive.info.currentModel?.modelID === 'grok-4.5'
      && drive.info.currentMode === 'default'
      && (await drive.getHistory()).some((message) => message.type === 'run-summary' && message.status === 'done')
      && fake.events().filter((event) => event.kind === 'frame'
        && (event.frame as { method?: unknown } | undefined)?.method === 'session/load').length >= 2,
    JSON.stringify({ info: drive.info, spawns: fake.events().filter((event) => event.kind === 'spawn') }));

  fake.env.FAKE_GROK_LOAD_MODEL_OVERRIDE = 'grok-4.5';
  let mismatchedSwitchRefused = false;
  try {
    await drive.sendPrompt({
      text: 'must not reach mismatched child',
      model: { providerID: 'xai', modelID: 'grok-4.6' },
      permissionMode: 'default',
    });
  } catch { mismatchedSwitchRefused = true; }
  const demotedRow = (await adapter.discoverSessions()).find((row) => row.id === created.id);
  let reopenAfterDemotionRefused = false;
  try { await adapter.attach(created.id, 'resume'); } catch { reopenAfterDemotionRefused = true; }
  check('a session/load model mismatch demotes once and permanently revokes process-local Drive eligibility',
    mismatchedSwitchRefused
      && drive.driving === false
      && demotedRow?.control?.drive.supported === false
      && reopenAfterDemotionRefused,
    JSON.stringify(demotedRow));
  stop();
  await drive.close();

  // The version gate is re-read after a self-update (never cached): conformance C16 (cachedByBroker false).

  const evolvingStore = join(root, 'evolving-home');
  const evolvingBin = writeFakeGrokBinary(join(root, 'evolving-bin'), evolvingStore);
  const evolvingAdapter = new GrokAdapter({ command: evolvingBin.path, env: evolvingBin.env, requestTimeoutMs: 2_000, testOnlyEnableUnverifiedDrive: true });
  const evolvingCreated = await evolvingAdapter.createSession({ directory: cwd });
  const evolvingDrive = await evolvingAdapter.attach(evolvingCreated.id, 'resume');
  const spawnsBeforeUpdate = evolvingBin.spawnCount();
  const evolvingProbes = () => evolvingBin.events().filter((event) => event.kind === 'version-probe').length;
  evolvingBin.setVersion('0.2.115');
  let changedBeforeChildRefused = false;
  try { await evolvingDrive.sendPrompt({ text: 'must not start updated binary' }); } catch { changedBeforeChildRefused = true; }
  const probesAfterStart = evolvingProbes();
  const evolvedRow = (await evolvingAdapter.discoverSessions()).find((row) => row.id === evolvingCreated.id);
  check('every lazy child start revalidates the native version and revokes ownership on drift',
    changedBeforeChildRefused
      && evolvingBin.spawnCount() === spawnsBeforeUpdate
      && evolvedRow?.control?.drive.supported === false);
  // The binary file did not change (the fake reads its version from config), so only the start's
  // own answer can tell the roster about the drift.
  check('the version a lazy child start found is what the next roster row shows, without another probe',
    (evolvedRow?.control?.terminalSync.reason ?? '').includes('requires Grok Build')
      && evolvingProbes() === probesAfterStart,
    JSON.stringify({ reason: evolvedRow?.control?.terminalSync.reason, probes: evolvingProbes(), probesAfterStart }));
  await evolvingDrive.close();

  fake.setVersion('1.0.13');
  let durableRevoked = false;
  const storedSession = (await discoverGrokStore({ root: store })).find((session) => session.id === created.id)!;
  const restartBoundary = await grokHistorySourceIdentity(storedSession);
  const restartedAdapter = new GrokAdapter({
    command: fake.path,
    env: fake.env,
    requestTimeoutMs: 2_000,
    testOnlyEnableUnverifiedDrive: true,
    resolveStoredDriveState: (info) => info.id === created.id && !durableRevoked
      ? {
          currentModel: created.currentModel,
          currentMode: created.currentMode,
          historyBoundary: restartBoundary,
        }
      : undefined,
    revokeStoredDriveEligibility: () => { durableRevoked = true; },
  });
  const restartedRow = (await restartedAdapter.discoverSessions()).find((row) => row.id === created.id);
  const restartedDrive = await restartedAdapter.attach(created.id, 'resume');
  check('a broker restart restores only exact app-created Drive provenance and selections',
    restartedRow?.control?.drive.supported === true
      && restartedRow.currentModel?.modelID === created.currentModel?.modelID
      && restartedRow.currentMode === created.currentMode
      && restartedDrive.info.control?.drive.state === 'driving',
    JSON.stringify(restartedRow));
  await restartedDrive.close();
  // Terminal handoff revokes restart eligibility: conformance C20 (the handed-to-the-terminal session).

  // An offline transcript change revokes restart ownership: conformance C20 (the changed-offline session).

  const sameProcessStore = join(root, 'same-process-home');
  const sameProcessFake = writeFakeGrokBinary(join(root, 'same-process-bin'), sameProcessStore);
  let sameProcessBoundary: Awaited<ReturnType<typeof grokHistorySourceIdentity>>;
  let sameProcessRevoked = false;
  let sameProcessCreated: Awaited<ReturnType<NonNullable<typeof adapter.createSession>>> | undefined;
  const sameProcessAdapter = new GrokAdapter({
    command: sameProcessFake.path,
    env: sameProcessFake.env,
    requestTimeoutMs: 2_000,
    testOnlyEnableUnverifiedDrive: true,
    resolveStoredDriveState: (info) => sameProcessBoundary && info.id === sameProcessCreated?.id
      ? { historyBoundary: sameProcessBoundary }
      : undefined,
    recordStoredDriveBoundary: (record) => { sameProcessBoundary = record.historyBoundary; },
    revokeStoredDriveEligibility: () => { sameProcessRevoked = true; },
  });
  sameProcessCreated = await sameProcessAdapter.createSession({ directory: cwd });
  const sameProcessSession = (await discoverGrokStore({ root: sameProcessStore }))
    .find((session) => session.id === sameProcessCreated!.id)!;
  appendFileSync(sameProcessSession.updatesPath, `${JSON.stringify({
    method: 'session/update',
    params: {
      sessionId: sameProcessCreated.id,
      update: { sessionUpdate: 'user_message_chunk', content: { text: 'foreign same-process write' } },
    },
  })}\n`);
  const sameProcessRow = (await sameProcessAdapter.discoverSessions())
    .find((row) => row.id === sameProcessCreated!.id);
  let sameProcessResumeRefused = false;
  try { await sameProcessAdapter.attach(sameProcessCreated.id, 'resume'); } catch { sameProcessResumeRefused = true; }
  check('a foreign write with no active connection clears process-local and durable Drive eligibility',
    sameProcessRevoked && sameProcessRow?.control?.drive.supported === false && sameProcessResumeRefused,
    JSON.stringify(sameProcessRow));

  // A build below the floor stays Observe-only even with durable provenance: conformance C16 (below the floor).

  // Grok updates itself and the operator does not choose when, so a gate keyed
  // to enumerated versions is one the user cannot satisfy — this box drifted
  // eleven releases unattended and Drive was refused for a build later measured
  // identical to the pinned one. Every measured build must qualify...
  // 1.0.13 (the floor) qualifies in conformance C16 (banner-polluted current); the other measured build stays here.
  for (const measured of GROK_MEASURED_VERSIONS.filter((version) => version !== '1.0.13')) {
    const measuredFake = writeFakeGrokBinary(join(root, `measured-${measured}-bin`), store, measured);
    const measuredAdapter = new GrokAdapter({
      command: measuredFake.path,
      env: measuredFake.env,
      testOnlyEnableUnverifiedDrive: true,
    });
    check(`Grok ${measured} qualifies for Create because it is a measured version`,
      await measuredAdapter.canCreateSession(),
      JSON.stringify({ measured, measuredVersions: GROK_MEASURED_VERSIONS }));
  }

  // 1.0.13 and a build newer than any measured one qualify: conformance C16 (banner-polluted current, newer).

  // The roster reads the version gate from a cache keyed on the binary's file identity, so a
  // sweep does not start `grok --version` (about a second) every time. Every write path still
  // asks the binary now, and what it learns is what the next row shows.
  {
    const tree = buildGrokFixtureTree();
    try {
      const gateFake = writeFakeGrokBinary(join(root, 'gate-bin'), tree.root);
      let gateClock = Date.parse('2026-12-02T00:00:00.000Z');
      const gateAdapter = new GrokAdapter({ command: gateFake.path, env: gateFake.env, now: () => gateClock });
      const probes = () => gateFake.events().filter((event) => event.kind === 'version-probe').length;
      const qualifiedRow = async (): Promise<boolean | undefined> => {
        const row = (await gateAdapter.discoverSessions()).find((candidate) => candidate.id === tree.id);
        const reason = row?.control?.drive.reason ?? '';
        return row === undefined ? undefined : !reason.includes('requires Grok Build');
      };

      const [first, second] = await Promise.all([qualifiedRow(), qualifiedRow()]);
      check('two concurrent sweeps share one version probe',
        first === true && second === true && probes() === 1, JSON.stringify({ first, second, probes: probes() }));
      gateClock += GROK_VERSION_SUCCESS_TTL_MS - 1;
      const withinHour = await qualifiedRow();
      check('an unchanged binary is not probed again by the roster inside the hour',
        withinHour === true && probes() === 1, JSON.stringify({ withinHour, probes: probes() }));
      gateClock += 1;
      await qualifiedRow();
      check('and is probed again once the hour has passed', probes() === 2, JSON.stringify({ probes: probes() }));

      // A self-update rewrites the binary: a new mtime is a new identity, read at once.
      gateFake.setVersion('1.0.12');
      const rewrittenAt = new Date(gateClock + 1_000);
      utimesSync(gateFake.path, rewrittenAt, rewrittenAt);
      const belowFloor = await qualifiedRow();
      check('a rewritten binary is probed again at once, and a build below the floor shows on the row',
        belowFloor === false && probes() === 3, JSON.stringify({ belowFloor, probes: probes() }));
      gateFake.setVersion('1.0.13');
      gateClock += GROK_VERSION_FAILURE_TTL_MS - 1;
      const stillRefused = await qualifiedRow();
      check('a refused version is not re-probed by the roster inside its failure window',
        stillRefused === false && probes() === 3, JSON.stringify({ stillRefused, probes: probes() }));
      gateClock += 1;
      const requalified = await qualifiedRow();
      check('and is probed again once that window has passed',
        requalified === true && probes() === 4, JSON.stringify({ requalified, probes: probes() }));

      // A write path asks now, whatever the roster holds, and the row follows what it learned.
      gateFake.setVersion('1.0.12');
      const modes = await gateAdapter.listModes();
      check('a write path probes the binary even while the roster answer is fresh',
        modes.length === 0 && probes() === 5, JSON.stringify({ modes: modes.length, probes: probes() }));
      const followed = await qualifiedRow();
      check('and the next row shows what that probe learned, without another probe',
        followed === false && probes() === 5, JSON.stringify({ followed, probes: probes() }));
    } finally {
      tree.cleanup();
    }
  }

  // Create availability is read for every agent list. It shares the roster's version answer, so
  // after a roster read it starts no `grok --version`; once sign-in readiness is known too, it starts
  // nothing at all. A Create still asks the binary first.
  {
    const tree = buildGrokFixtureTree();
    try {
      const listFake = writeFakeGrokBinary(join(root, 'create-list-bin'), tree.root);
      const listAdapter = new GrokAdapter({ command: listFake.path, env: listFake.env, requestTimeoutMs: 2_000 });
      const starts = () => listFake.events().filter((event) => event.kind === 'spawn' || event.kind === 'version-probe');
      const versionProbes = () => starts().filter((event) => event.kind === 'version-probe').length;
      await listAdapter.discoverSessions();
      const probesAfterRoster = versionProbes();
      const firstReady = await listAdapter.canCreateSession();
      check('a create-availability read after a roster read starts no version probe',
        probesAfterRoster === 1 && firstReady && versionProbes() === 1,
        JSON.stringify({ probesAfterRoster, firstReady, probes: versionProbes() }));
      await listAdapter.discoverSessions();
      const startsBefore = starts().length;
      const secondReady = await listAdapter.canCreateSession();
      check('and once sign-in readiness is known, a roster read and a create-availability read start nothing',
        secondReady && starts().length === startsBefore && versionProbes() === 1,
        JSON.stringify({ secondReady, startsBefore, starts: starts().length }));
      await listAdapter.prepareCreateSession();
      check('a Create asks the binary before the create-availability read',
        versionProbes() === 2, JSON.stringify({ probes: versionProbes() }));
    } finally {
      tree.cleanup();
    }
  }

  // Rename, fork, images and questions through the fake Grok, which answers them in the shapes
  // Grok 1.0.106 used (a 2026-12-10 capture; the question request is the one kept in
  // fixtures/grok-1.0.106/ask-user-question.json).
  {
    const gapsHome = join(root, 'gaps-home');
    const gapsFake = writeFakeGrokBinary(join(root, 'gaps-bin'), gapsHome);
    gapsFake.env.FAKE_GROK_SESSION_NOTICES = '1';
    gapsFake.env.FAKE_GROK_PROMPT_CAPABILITIES = JSON.stringify(JSON.parse(readFileSync(
      join(import.meta.dir, 'fixtures', 'grok-1.0.106', 'prompt-capabilities.json'), 'utf8')).promptCapabilities);
    const gapsAdapter = new GrokAdapter({ command: gapsFake.path, env: gapsFake.env, requestTimeoutMs: 2_000 });
    const renames = () => gapsFake.events().filter((event) => event.kind === 'rename');
    const summaryOf = (id: string) => JSON.parse(readFileSync(
      join(gapsHome, 'sessions', encodeURIComponent(cwd), id, 'summary.json'), 'utf8')) as Record<string, unknown>;
    const rowTitle = async (id: string) => (await gapsAdapter.discoverSessions()).find((row) => row.id === id)?.title;
    const errorName = async (work: Promise<unknown>) => {
      try { await work; return 'resolved'; } catch (error) { return error instanceof Error ? error.name : String(error); }
    };

    const gapsCreated = await gapsAdapter.createSession({
      directory: cwd,
      title: 'Named at Create',
      model: { providerID: 'xai', modelID: 'grok-4.6', reasoningEffort: 'high' },
    });
    check('a title given at Create is stored by Grok as the session\'s own name',
      renames().length === 1
        && renames()[0]?.title === 'Named at Create'
        && summaryOf(gapsCreated.id).title_is_manual === true
        && summaryOf(gapsCreated.id).generated_title === 'Named at Create'
        && await rowTitle(gapsCreated.id) === 'Named at Create',
      JSON.stringify({ renames: renames(), summary: summaryOf(gapsCreated.id) }));
    const gapsModels = await gapsAdapter.listModels();
    check('the model picker carries the window Grok states for each model',
      gapsModels.length === 2 && gapsModels.every((model) => model.contextWindow === 500_000),
      JSON.stringify(gapsModels));

    const gapsDrive = await gapsAdapter.attach(gapsCreated.id, 'resume') as GrokDriveConnection;
    const gapsLive: AgentMessage[] = [];
    gapsDrive.subscribe((message) => gapsLive.push(message));
    const imageData = Buffer.from('fixture image bytes').toString('base64');
    await gapsDrive.sendPrompt({ text: 'with an image', images: [{ data: imageData, mimeType: 'image/png' }] });
    const promptBlocks = gapsFake.events().filter((event) => event.kind === 'prompt-blocks').at(-1)?.blocks;
    const imageRows = (messages: readonly AgentMessage[]) => messages.filter((message) =>
      message.type === 'user-message' && message.text === 'with an image');
    const gapsHistory = await gapsDrive.getHistory();
    check('an image reaches Grok after the prompt text, and the prompt row counts it live and in history',
      JSON.stringify(promptBlocks) === JSON.stringify([
        { type: 'text', text: 'with an image' },
        { type: 'image', mimeType: 'image/png', data: imageData },
      ])
        && imageRows(gapsLive).length > 0
        && imageRows(gapsLive).every((message) => message.type === 'user-message' && message.imageCount === 1)
        && imageRows(gapsHistory).length === 1
        && imageRows(gapsHistory).every((message) => message.type === 'user-message' && message.imageCount === 1)
        && gapsHistory.every((message) => message.type !== 'event'
          || (message.payload as { source?: unknown } | undefined)?.source !== 'Grok attachment')
        && gapsDrive.driving,
      JSON.stringify({ promptBlocks, live: imageRows(gapsLive), history: imageRows(gapsHistory) }));

    const spawnsBeforeRename = gapsFake.spawnCount();
    const drivenRename = await gapsAdapter.renameSession(gapsCreated.id, 'Renamed while driven');
    check('a driven session is renamed through the child that runs it, and the open session shows the name',
      gapsFake.spawnCount() === spawnsBeforeRename
        && renames().at(-1)?.title === 'Renamed while driven'
        && drivenRename?.title === 'Renamed while driven'
        && gapsDrive.info.title === 'Renamed while driven'
        && gapsDrive.driving
        && summaryOf(gapsCreated.id).generated_title === 'Renamed while driven',
      JSON.stringify({ spawns: gapsFake.spawnCount() - spawnsBeforeRename, drivenRename, title: gapsDrive.info.title }));
    await gapsDrive.close();

    const spawnsBeforeColdRename = gapsFake.spawnCount();
    const coldRename = await gapsAdapter.renameSession(gapsCreated.id, 'Renamed at rest');
    check('a session nobody drives is renamed through a short child of its own, and the roster shows it',
      gapsFake.spawnCount() === spawnsBeforeColdRename + 1
        && coldRename?.title === 'Renamed at rest'
        && await rowTitle(gapsCreated.id) === 'Renamed at rest',
      JSON.stringify({ coldRename, summary: summaryOf(gapsCreated.id) }));

    const foreignId = '019f9d70-e38e-7591-9a24-74a06ad89495';
    mkdirSync(join(gapsHome, 'sessions', encodeURIComponent(cwd), foreignId), { recursive: true });
    writeFileSync(join(gapsHome, 'sessions', encodeURIComponent(cwd), foreignId, 'summary.json'), `${JSON.stringify({
      info: { id: foreignId, cwd },
      session_summary: 'Started in the Grok terminal',
    })}\n`);
    const renamesBeforeRefusals = renames().length;
    const foreignRename = await errorName(gapsAdapter.renameSession(foreignId, 'Not ours'));
    const missingRename = await errorName(gapsAdapter.renameSession('019f9d70-e38e-7591-9a24-74a06ad89499', 'Nowhere'));
    gapsFake.env.FAKE_GROK_RENAME_UNSUPPORTED = '1';
    const unsupportedRename = await errorName(gapsAdapter.renameSession(gapsCreated.id, 'Old build'));
    delete gapsFake.env.FAKE_GROK_RENAME_UNSUPPORTED;
    check('a session this broker did not create keeps the app\'s name, an unknown id is not found, and a build without rename says so',
      foreignRename === 'NativeSessionRenameUnsupportedError'
        && missingRename === 'SessionNotFoundError'
        && unsupportedRename === 'NativeSessionRenameUnsupportedError'
        && renames().length === renamesBeforeRefusals + 1
        && summaryOf(foreignId).title_is_manual === undefined,
      JSON.stringify({ foreignRename, missingRename, unsupportedRename, renames: renames().slice(renamesBeforeRefusals) }));

    gapsFake.env.FAKE_GROK_QUESTION_FILE = join(import.meta.dir, 'fixtures', 'grok-1.0.106', 'ask-user-question.json');
    const askDrive = await gapsAdapter.attach(gapsCreated.id, 'resume') as GrokDriveConnection;
    const askLive: AgentMessage[] = [];
    askDrive.subscribe((message) => askLive.push(message));
    const asking = askDrive.sendPrompt({ text: 'ask me something' });
    asking.catch(() => undefined);
    const asked = await waitFor(() => askLive.some((message) => message.type === 'question-request'), 3_000);
    const askedCard = askLive.find((message) => message.type === 'question-request');
    const askedPending = askDrive.getPending().some((message) => message.type === 'question-request');
    if (askedCard?.type === 'question-request') await askDrive.answerQuestion(askedCard.requestId, [['Red']]);
    let askError: unknown;
    try { await asking; } catch (error) { askError = error; }
    const answer = gapsFake.events().find((event) => event.kind === 'question-answer')?.result;
    check('Grok\'s question is a card the app answers, and Grok gets the label in the shape it takes',
      asked && askedPending
        && askedCard?.type === 'question-request'
        && askedCard.requestId === 'call_fixture_0a6ea8e7'
        && askedCard.questions[0]?.question === 'Which color do you want?'
        && askLive.some((message) => message.type === 'question-resolved' && message.requestId === askedCard.requestId)
        && JSON.stringify(answer) === JSON.stringify({ outcome: 'accepted', answers: { 'Which color do you want?': 'Red' } })
        && askError === undefined
        && askDrive.getPending().every((message) => message.type !== 'question-request'),
      JSON.stringify({ asked, askedCard, answer, askError: String(askError ?? '') }));
    await askDrive.close();

    const stopDrive = await gapsAdapter.attach(gapsCreated.id, 'resume') as GrokDriveConnection;
    const stopLive: AgentMessage[] = [];
    stopDrive.subscribe((message) => stopLive.push(message));
    const stopping = stopDrive.sendPrompt({ text: 'ask me and then stop' });
    stopping.catch(() => undefined);
    const stopAsked = await waitFor(() => stopLive.some((message) => message.type === 'question-request'), 3_000);
    stopDrive.cancel();
    const withdrawn = await waitFor(() => gapsFake.events().some((event) => event.kind === 'question-withdrawn'), 3_000);
    check('Stop with a question open closes its card and Grok withdraws the question',
      stopAsked && withdrawn
        && stopLive.some((message) => message.type === 'question-resolved')
        && stopDrive.getPending().every((message) => message.type !== 'question-request'),
      JSON.stringify({ stopAsked, withdrawn, live: stopLive.map((message) => message.type) }));
    await Promise.race([stopping.catch(() => undefined), Bun.sleep(3_000)]);
    await stopDrive.close();
    delete gapsFake.env.FAKE_GROK_QUESTION_FILE;

    const forked = await gapsAdapter.forkSession(gapsCreated.id);
    const forkRow = (await gapsAdapter.discoverSessions()).find((row) => row.id === forked.id);
    const fromMessage = await errorName(gapsAdapter.forkSession(gapsCreated.id, { messageId: 'any-message' }));
    check('a fork is Grok\'s whole-session copy under a new id, offered for Drive, and a fork from one message is refused',
      forked.id === '019f9d70-e38e-7591-9a24-74a06ad89490'
        && forked.control?.drive.supported === true
        && forkRow?.origin === undefined
        && forkRow?.title === 'Renamed at rest'
        && gapsFake.events().some((event) => event.kind === 'fork' && event.sourceSessionId === gapsCreated.id)
        && fromMessage === 'NativeSessionUnresumableError',
      JSON.stringify({ forked, forkRow, fromMessage }));
  }

  // A child whose `initialize` does not advertise image input (the fake's synthetic default) is
  // never sent an image: the prompt is refused before delivery and the session stays driven.
  {
    const plainHome = join(root, 'no-image-home');
    const plainFake = writeFakeGrokBinary(join(root, 'no-image-bin'), plainHome);
    const plainAdapter = new GrokAdapter({ command: plainFake.path, env: plainFake.env, requestTimeoutMs: 2_000 });
    const plainCreated = await plainAdapter.createSession({ directory: cwd });
    const plainDrive = await plainAdapter.attach(plainCreated.id, 'resume') as GrokDriveConnection;
    const sentBlocks = () => plainFake.events().filter((event) => event.kind === 'prompt-blocks');
    let refusal = '';
    try {
      await plainDrive.sendPrompt({ text: 'an image Grok did not offer to take', images: [{ data: Buffer.from('x').toString('base64'), mimeType: 'image/png' }] });
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    check('a child that does not advertise image input is sent no image, and the refusal says why',
      /did not advertise image input/.test(refusal)
        && sentBlocks().length === 0
        && plainDrive.getPending().length === 0
        && plainDrive.driving,
      JSON.stringify({ refusal, sent: sentBlocks(), pending: plainDrive.getPending() }));
    await plainDrive.sendPrompt({ text: 'text still goes' });
    check('the same connection still sends a prompt without images',
      sentBlocks().length === 1
        && JSON.stringify(sentBlocks()[0]?.blocks) === JSON.stringify([{ type: 'text', text: 'text still goes' }]),
      JSON.stringify(sentBlocks()));
    await plainDrive.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
