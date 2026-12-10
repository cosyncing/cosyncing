#!/usr/bin/env bun
export {};
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage, SessionInfo } from '@cosyncing/adapter-api';
import {
  mapReasonixSessionUpdate,
  mapReasonixTranscript,
  REASONIX_FINAL_UPSTREAM_VERSION,
  REASONIX_VERIFIED_VERSION,
  REASONIX_VERSION_RULE,
  REASONIX_VERSION_SUCCESS_TTL_MS,
  ReasonixAdapter,
  ReasonixObserveConnection,
} from '../src/index.ts';
import type { ReasonixDisplayEntry, ReasonixTranscriptRecord } from '../src/mapping.ts';
import {
  buildReasonixFixtureTree,
  writeFakeReasonixBinary,
} from './fixtures/tree.ts';
import { discoverReasonixStore } from '../src/store.ts';

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}
type RunSummaryFrame = Extract<AgentMessage, { type: 'run-summary' }>;
function runSummaries(frames: readonly AgentMessage[], status?: RunSummaryFrame['status']): RunSummaryFrame[] {
  return frames.filter((frame): frame is RunSummaryFrame => frame.type === 'run-summary'
    && (status === undefined || frame.status === status));
}
/** The broker attention policy's run pairing: live `running`, then a `done`/`error` with its key. */
function runNotifications(frames: readonly AgentMessage[]): string[] {
  const observed = new Set<string>();
  const notified: string[] = [];
  for (const frame of runSummaries(frames)) {
    if (frame.status === 'running') {
      observed.add(frame.key);
      continue;
    }
    if (!observed.delete(frame.key)) continue;
    if (frame.status === 'done' || frame.status === 'error') notified.push(`${frame.status}:${frame.key}`);
  }
  return notified;
}
function keys(messages: readonly AgentMessage[]): string[] {
  return messages
    .map((message) => (message as { key?: string }).key)
    .filter((key): key is string => typeof key === 'string');
}

const tree = buildReasonixFixtureTree();
try {
  const captured = JSON.parse(readFileSync(
    join(import.meta.dir, 'fixtures', 'reasonix-v1.25.2-identity.json'),
    'utf8',
  )) as {
    sessionId: string;
    records: ReasonixTranscriptRecord[];
    displayEntries: ReasonixDisplayEntry[];
    combinedLiveUpdates: Array<Record<string, unknown>>;
  };
  const assistantIndex = captured.displayEntries.find((entry) => entry.role === 'assistant')?.index;
  const capturedLive = assistantIndex === undefined ? [] : captured.combinedLiveUpdates.flatMap((update) =>
    mapReasonixSessionUpdate(update, 'captured-tool', {
      sessionId: captured.sessionId,
      assistantIndex,
    }));
  const capturedReplay = mapReasonixTranscript(
    captured.sessionId,
    captured.records,
    captured.displayEntries,
  );
  let measuredOffset = 0;
  const inclusiveDisplay = captured.records.every((record, index) => {
    const lineBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    const display = captured.displayEntries[index];
    const matches = display?.offset === measuredOffset && display.length === lineBytes;
    measuredOffset += lineBytes;
    return matches;
  });
  check('the sanitized R1 sidecar fixture pins newline-inclusive display lengths', inclusiveDisplay);
  const liveOutput = capturedLive.find((message) => message.type === 'model-output');
  const replayOutput = capturedReplay.find((message) => message.type === 'model-output');
  check('the versioned R1 ACP output and durable replay use the same assistant key',
    liveOutput?.type === 'model-output'
      && replayOutput?.type === 'model-output'
      && liveOutput.key === replayOutput.key
      && liveOutput.delta === replayOutput.text,
    JSON.stringify({ liveOutput, replayOutput }));

  const stored = (await discoverReasonixStore({ root: tree.root }))[0];
  if (!stored) throw new Error('Reasonix identity fixture was not discovered');
  const info: SessionInfo = {
    id: tree.id,
    nativeId: tree.id,
    tool: 'reasonix',
    title: stored.title,
    cwd: tree.cwd,
    status: 'idle',
    attachMode: 'observe',
  };

  // One durable record through the tail and through replay must keep the same
  // native keys and ordering. ACP chunks are deltas and deliberately carry no
  // invented record id; convergence happens when this durable row arrives.
  const observe = new ReasonixObserveConnection({ session: stored, info });
  await observe.getHistory();
  const live: AgentMessage[] = [];
  observe.subscribe((message) => live.push(message));
  tree.writeRows([...tree.rows, {
    role: 'assistant',
    reasoning_content: 'identity thought',
    content: 'identity answer',
    workDurationMs: 25,
  }]);
  const tailed = await waitFor(() => live.some((message) =>
    message.type === 'model-output' && message.text === 'identity answer'));
  const tailKeys = keys(live);
  const replayKeys = keys(await observe.getHistory());
  const expectedTailKeys = replayKeys.slice(-tailKeys.length);
  check('one durable record has identical tail and replay keys in identical order',
    tailed && tailKeys.length >= 2 && JSON.stringify(tailKeys) === JSON.stringify(expectedTailKeys),
    `tail=${tailKeys.join('|')} replay-tail=${expectedTailKeys.join('|')}`);
  await observe.close();

  const fake = writeFakeReasonixBinary(join(tree.root, 'bin'), tree.id);
  const adapter = new ReasonixAdapter({
    command: fake.path,
    env: {
      ...fake.env,
      REASONIX_HOME: tree.root,
      FAKE_REASONIX_MODELS: '1',
      FAKE_REASONIX_LOAD_CONFIG_OPTIONS_FULL: '1',
      FAKE_REASONIX_PERSIST_CONFIG_OPTION: '1',
    },
  });
  const first = await adapter.attach(tree.id, 'resume');
  check('the first Resume registers as the session Drive owner', adapter.isDriving(tree.id));
  check('Resume attach is lazy and spawns no child before a prompt', fake.spawnCount() === 0);
  await first.sendPrompt({ text: 'first owner turn', permissionMode: 'yolo' });
  const firstMethods = fake.events()
    .filter((event) => event.kind === 'frame')
    .map((event) => (event.frame as { method?: unknown }).method);
  check('existing-session mode configuration is acknowledged into the composer before prompting',
    fake.spawnCount() === 1
      && first.info.currentMode === 'yolo'
      && firstMethods.includes('session/load')
      && firstMethods.includes('session/set_config_option')
      && firstMethods.indexOf('session/set_config_option') < firstMethods.indexOf('session/prompt'),
    JSON.stringify({ methods: firstMethods, currentMode: first.info.currentMode }));
  const durableConfiguredMode = JSON.parse(readFileSync(tree.acpMetadataPath, 'utf8')) as { toolApprovalMode?: unknown };
  check('existing-session mode configuration is durably visible before the turn resolves',
    durableConfiguredMode.toolApprovalMode === 'yolo', JSON.stringify(durableConfiguredMode));
  let rivalRefused = false;
  try { await adapter.attach(tree.id, 'resume'); } catch { rivalRefused = true; }
  check('a second Resume is refused while the registered owner is driving',
    rivalRefused && adapter.driveConnection(tree.id) === first && fake.spawnCount() === 1);

  await first.close();
  const second = await adapter.attach(tree.id, 'resume');
  check('a replacement is admitted only after the first owner closes',
    'identity' in first && 'identity' in second
      && first.identity !== second.identity
      && adapter.driveConnection(tree.id) === second,
    `${String((first as { identity?: string }).identity)} vs ${String((second as { identity?: string }).identity)}`);
  check('restart discovery restores the durably configured permission mode before spawning ACP',
    second.info.currentMode === 'yolo' && fake.spawnCount() === 1,
    JSON.stringify({ currentMode: second.info.currentMode, spawns: fake.spawnCount() }));
  check('opening the replacement still does not spawn its child', fake.spawnCount() === 1, String(fake.spawnCount()));
  await second.sendPrompt({ text: 'replacement owner turn' });
  check('the replacement first prompt starts its own ACP child', fake.spawnCount() === 2, String(fake.spawnCount()));

  await first.close();
  check('a stale close cannot deregister the replacement',
    adapter.isDriving(tree.id) && adapter.driveConnection(tree.id) === second);
  const drivenRow = (await adapter.discoverSessions()).find((row) => row.id === tree.id);
  check('discovery reads Drive posture from the identity registry',
    drivenRow?.control?.drive.state === 'driving', JSON.stringify(drivenRow?.control?.drive));

  await second.close();
  check('closing the registered owner returns discovery to Observe',
    !adapter.isDriving(tree.id)
      && (await adapter.discoverSessions()).find((row) => row.id === tree.id)?.control?.drive.state === 'observing');
  check('the registry exercise used one ACP child per native attach', fake.spawnCount() === 2, String(fake.spawnCount()));

  const exitFake = writeFakeReasonixBinary(join(tree.root, 'bin-exit'), tree.id);
  const exitAdapter = new ReasonixAdapter({
    command: exitFake.path,
    env: {
      ...exitFake.env,
      REASONIX_HOME: tree.root,
      FAKE_REASONIX_EXIT_AFTER_PROMPT: '1',
      FAKE_REASONIX_PERMISSION_BEFORE_EXIT: '1',
    },
  });
  const exitConnection = await exitAdapter.attach(tree.id, 'resume');
  const exitMessages: AgentMessage[] = [];
  exitConnection.subscribe((message) => exitMessages.push(message));
  await exitConnection.sendPrompt({ text: 'exit after this completed turn' });
  const idleExitObserved = await waitFor(() => !exitAdapter.isDriving(tree.id));
  check('an ACP child exit while idle demotes the registered writer and updates discovery posture',
    idleExitObserved
      && exitMessages.some((message) => message.type === 'metadata-update')
      && exitMessages.some((message) => message.type === 'permission-request'
        && message.requestId === 'permission-before-exit')
      && exitMessages.some((message) => message.type === 'permission-resolved'
        && message.requestId === 'permission-before-exit'
        && message.decision === 'external')
      && (await exitAdapter.discoverSessions()).find((row) => row.id === tree.id)?.control?.drive.state === 'observing',
    JSON.stringify(exitMessages));
  await exitConnection.close();

  // A session Reasonix never wrote a mode for: its metadata carries no toolApprovalMode, and this
  // fake stores none unless a set_config_option asks it to.
  const modeTree = buildReasonixFixtureTree();
  try {
    const modeFake = writeFakeReasonixBinary(join(modeTree.root, 'bin'), modeTree.id);
    const modeAdapter = new ReasonixAdapter({
      command: modeFake.path,
      env: {
        ...modeFake.env,
        REASONIX_HOME: modeTree.root,
        FAKE_REASONIX_MODELS: '1',
        FAKE_REASONIX_LOAD_CONFIG_OPTIONS_FULL: '1',
      },
    });
    const setOptions = () => modeFake.events().filter((event) => event.kind === 'frame'
      && (event.frame as { method?: unknown }).method === 'session/set_config_option').length;
    const storedMode = () => (JSON.parse(readFileSync(modeTree.acpMetadataPath, 'utf8')) as { toolApprovalMode?: unknown })
      .toolApprovalMode;
    const unchanged = await modeAdapter.attach(modeTree.id, 'resume');
    let unchangedError: unknown;
    try {
      await unchanged.sendPrompt({ text: 'the mode Reasonix already runs', permissionMode: 'ask' });
    } catch (error) { unchangedError = error; }
    check('a prompt naming the mode Reasonix already reports keeps Drive though no mode is stored',
      unchangedError === undefined
        && modeAdapter.isDriving(modeTree.id)
        && unchanged.info.currentMode === 'ask'
        && setOptions() === 0
        && storedMode() === undefined,
      JSON.stringify({ error: String(unchangedError), driving: modeAdapter.isDriving(modeTree.id), sets: setOptions() }));
    let changedError: unknown;
    try {
      await unchanged.sendPrompt({ text: 'a confirmed change Reasonix never stores', permissionMode: 'yolo' });
    } catch (error) { changedError = error; }
    check('a mode change Reasonix confirms but never stores still ends Drive',
      changedError !== undefined
        && String(changedError).includes('did not durably persist permission mode yolo')
        && setOptions() === 1
        && !modeAdapter.isDriving(modeTree.id),
      JSON.stringify({ error: String(changedError), driving: modeAdapter.isDriving(modeTree.id), sets: setOptions() }));
    await unchanged.close();
  } finally {
    modeTree.cleanup();
  }

  // The version rule. 1.25.2 and the final 2.61.0 (what `npm i -g reasonix` installs) drive; 1.x after
  // 1.25.2 (1.39.11 is the last, and moves new sessions to sessions-v4) and an unmeasured 2.x do not.
  for (const [version, drives] of [
    [REASONIX_FINAL_UPSTREAM_VERSION, true],
    [REASONIX_VERIFIED_VERSION, true],
    ['1.39.11', false],
    ['2.60.0', false],
  ] as const) {
    const ruleTree = buildReasonixFixtureTree();
    try {
      const ruleFake = writeFakeReasonixBinary(join(ruleTree.root, 'bin'), ruleTree.id, version);
      const ruled = new ReasonixAdapter({
        command: ruleFake.path,
        env: { ...ruleFake.env, REASONIX_HOME: ruleTree.root },
      });
      const row = (await ruled.discoverSessions()).find((candidate) => candidate.id === ruleTree.id);
      let resumeRefusal = '';
      let initializeCapabilities: unknown;
      try {
        const drive = await ruled.attach(ruleTree.id, 'resume');
        await drive.listCommands?.();
        initializeCapabilities = (ruleFake.events().find((event) => event.kind === 'frame'
          && (event.frame as { method?: unknown }).method === 'initialize')?.frame as { params?: { clientCapabilities?: unknown } })
          ?.params?.clientCapabilities;
        await drive.close();
      } catch (error) {
        resumeRefusal = error instanceof Error ? error.message : String(error);
      }
      if (drives) {
        check(`Reasonix ${version} lists its sessions with Drive available and offers Create`,
          row?.control?.drive.supported === true
            && row.control.drive.takeoverAvailable === true
            && await ruled.canCreateSession() === true
            && resumeRefusal === '',
          JSON.stringify({ drive: row?.control?.drive, resumeRefusal }));
        check(`Reasonix ${version} Drive opts in to status updates through initialize _meta`,
          JSON.stringify(initializeCapabilities)
            === JSON.stringify({ _meta: { 'reasonix.io': { statusUpdates: { supported: true } } } }),
          JSON.stringify(initializeCapabilities));
      } else {
        const observer = await ruled.attach(ruleTree.id, 'observe');
        await observer.close();
        check(`Reasonix ${version} stays Observe-only, refuses Create and Resume with the version rule, and starts no ACP child`,
          row?.control?.drive.state === 'observing'
            && row.control.drive.supported === false
            && row.control.drive.takeoverAvailable === undefined
            && (row.control.drive.reason ?? '').includes(REASONIX_VERSION_RULE)
            && await ruled.canCreateSession() === false
            && resumeRefusal.includes('Observe remains available')
            && resumeRefusal.includes(REASONIX_VERSION_RULE)
            && ruleFake.spawnCount() === 0,
          JSON.stringify({ drive: row?.control?.drive, resumeRefusal, spawns: ruleFake.spawnCount() }));
      }
    } finally {
      ruleTree.cleanup();
    }
  }

  // The version cache, the same rule as the Cline adapter's: one probe per executable identity for an hour, and a
  // binary replaced in place (same path, size and mtime; new inode) is probed on the next refresh.
  const cacheTree = buildReasonixFixtureTree();
  try {
    const cacheFake = writeFakeReasonixBinary(join(cacheTree.root, 'bin'), cacheTree.id, REASONIX_FINAL_UPSTREAM_VERSION);
    const installedAt = new Date('2026-11-24T00:15:41.000Z');
    utimesSync(cacheFake.path, installedAt, installedAt);
    let clock = Date.parse('2026-11-24T01:00:00.000Z');
    const cached = new ReasonixAdapter({
      command: cacheFake.path,
      env: { ...cacheFake.env, REASONIX_HOME: cacheTree.root },
      now: () => clock,
    });
    const probes = () => cacheFake.events().filter((event) => event.kind === 'version-probe').length;
    const refresh = async (): Promise<number> => {
      await cached.discoverSessions();
      return probes();
    };
    const first = await refresh();
    clock += 5 * 60_000 + 5_000;
    const second = await refresh();
    clock += 30 * 60_000;
    const third = await refresh();
    check('an unchanged Reasonix binary is probed once across refreshes past the old five-minute expiry',
      first === 1 && second === 1 && third === 1,
      JSON.stringify({ first, second, third }));
    const before = statSync(cacheFake.path);
    writeFileSync(`${cacheFake.path}.next`, readFileSync(cacheFake.path));
    chmodSync(`${cacheFake.path}.next`, 0o755);
    utimesSync(`${cacheFake.path}.next`, installedAt, installedAt);
    renameSync(`${cacheFake.path}.next`, cacheFake.path);
    const after = statSync(cacheFake.path);
    const replaced = await refresh();
    check('a Reasonix binary reinstalled in place (same path, size and mtime) is probed again on the next refresh',
      after.size === before.size && after.mtimeMs === before.mtimeMs && after.ino !== before.ino && replaced === 2,
      JSON.stringify({ replaced, before: [before.size, before.mtimeMs, before.ino], after: [after.size, after.mtimeMs, after.ino] }));
    clock += REASONIX_VERSION_SUCCESS_TTL_MS;
    const expired = await refresh();
    check('the hour-long success cache still expires', expired === 3, String(expired));
  } finally {
    cacheTree.cleanup();
  }

  // Captured 2026-12-10 (reasonix-surface-capture.json): 2.61.0's approval ceiling, in-session model
  // switching and effort levels, and sub-agent child rows.
  const surface = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'reasonix-surface-capture.json'), 'utf8')) as {
    'v2.61.0': {
      sessionNewConfigOptions: Array<{ id: string; [key: string]: unknown }>;
      ceiling: { argv: string[]; toolApproval: { id: string; [key: string]: unknown } };
      subagent: { ref: string; transcript: string; meta: string; subagentMeta: string; displayIndex: string; eventIndex: string; events: string };
    };
  };
  const surfaceRoot = mkdtempSync(join(tmpdir(), 'cosyncing-reasonix-surface-'));
  try {
    const capturedOptions = surface['v2.61.0'].sessionNewConfigOptions.map((option) =>
      option.id === 'tool_approval' ? surface['v2.61.0'].ceiling.toolApproval : option);
    const capturedConfigPath = join(surfaceRoot, 'captured-config.json');
    writeFileSync(capturedConfigPath, JSON.stringify(capturedOptions));
    const workspace = join(surfaceRoot, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const frames = (fake: ReturnType<typeof writeFakeReasonixBinary>) => fake.events()
      .filter((event) => event.kind === 'frame')
      .map((event) => event.frame as { method?: string; params?: Record<string, unknown> });
    const spawns = (fake: ReturnType<typeof writeFakeReasonixBinary>) => fake.events()
      .filter((event) => event.kind === 'spawn')
      .map((event) => event.argv as string[]);

    const finalFake = writeFakeReasonixBinary(join(surfaceRoot, 'bin-final'), 'created-under-ceiling', REASONIX_FINAL_UPSTREAM_VERSION);
    const finalAdapter = new ReasonixAdapter({
      command: finalFake.path,
      env: { ...finalFake.env, REASONIX_HOME: join(surfaceRoot, 'home-final'), FAKE_REASONIX_CAPTURED_CONFIG: capturedConfigPath },
      pendingCreateTimeoutMs: 2_000,
    });
    const finalModes = await finalAdapter.listModes();
    check('2.61.0 offers all five approval postures in its own words before a session exists',
      JSON.stringify(finalModes.map((mode) => [mode.value, mode.label, mode.category])) === JSON.stringify([
        ['readOnly', 'Read only', 'custom'],
        ['dontAsk', "Don't ask", 'custom'],
        ['ask', 'Ask', 'ask-permission'],
        ['auto', 'Auto', 'approve-for-me'],
        ['yolo', 'Yolo', 'full-access'],
      ]),
      JSON.stringify(finalModes));
    const underCeiling = await finalAdapter.createSession({ directory: workspace });
    const createdMethods = frames(finalFake).map((frame) => frame.method);
    const askConfigured = frames(finalFake).find((frame) => frame.method === 'session/set_config_option');
    check('2.61.0 starts its child at the yolo ceiling and sets a new session to ask before anything can run',
      (spawns(finalFake)[0] ?? []).join(' ').includes('--permission-mode yolo')
        && createdMethods.indexOf('session/new') < createdMethods.indexOf('session/set_config_option')
        && askConfigured?.params?.configId === 'tool_approval' && askConfigured.params.value === 'ask'
        && !createdMethods.includes('session/prompt')
        && underCeiling.currentMode === 'ask',
      JSON.stringify({ argv: spawns(finalFake), createdMethods, currentMode: underCeiling.currentMode }));
    const ceilingConnection = await finalAdapter.attach(underCeiling.id, 'resume');
    const ceilingModels = await ceilingConnection.listModels?.() ?? [];
    check('a created 2.61.0 session lists the models and postures its own child offers',
      JSON.stringify(ceilingModels.map((model) => [model.providerID, model.modelID, model.label])) === JSON.stringify([
        ['fixture', 'fixture-model', 'fixture/fixture-model'],
        ['fixture', 'fixture-model-b', 'fixture/fixture-model-b'],
        ['fixturetwo', 'fixture-model-c', 'fixturetwo/fixture-model-c'],
      ])
        && ceilingModels.every((model) => model.reasoningEfforts === undefined && model.contextWindow === undefined)
        && (await ceilingConnection.listModes?.() ?? []).length === 5,
      JSON.stringify(ceilingModels));
    await ceilingConnection.close();

    const verifiedFake = writeFakeReasonixBinary(join(surfaceRoot, 'bin-verified'), 'created-verified', REASONIX_VERIFIED_VERSION);
    const verifiedAdapter = new ReasonixAdapter({
      command: verifiedFake.path,
      env: { ...verifiedFake.env, REASONIX_HOME: join(surfaceRoot, 'home-verified') },
      pendingCreateTimeoutMs: 2_000,
    });
    let readOnlyRefusal = '';
    try {
      await verifiedAdapter.createSession({ directory: workspace, permissionMode: 'readOnly' });
    } catch (error) {
      readOnlyRefusal = error instanceof Error ? error.message : String(error);
    }
    const verifiedModes = (await verifiedAdapter.listModes()).map((mode) => mode.value);
    check('1.25.2 has no ceiling flag: three postures, no --permission-mode child, and readOnly refused before spawning',
      JSON.stringify(verifiedModes) === JSON.stringify(['ask', 'auto', 'yolo'])
        && readOnlyRefusal.includes('not offered')
        && spawns(verifiedFake).length === 0,
      JSON.stringify({ verifiedModes, readOnlyRefusal, spawns: spawns(verifiedFake) }));

    // Resume of a stored session: the loaded child's catalog, a switch, and the catalog watch.
    const switchTree = buildReasonixFixtureTree();
    try {
      const switchFake = writeFakeReasonixBinary(join(switchTree.root, 'bin'), switchTree.id, REASONIX_FINAL_UPSTREAM_VERSION);
      const switchAdapter = new ReasonixAdapter({
        command: switchFake.path,
        env: {
          ...switchFake.env,
          REASONIX_HOME: switchTree.root,
          FAKE_REASONIX_MODELS: '1',
          FAKE_REASONIX_LOAD_CONFIG_OPTIONS_FULL: '1',
          FAKE_REASONIX_CAPTURED_CONFIG: capturedConfigPath,
        },
      });
      const resumed = await switchAdapter.attach(switchTree.id, 'resume');
      let catalogNotices = 0;
      const unwatch = switchAdapter.watchSessionCatalog(switchTree.id, () => { catalogNotices += 1; });
      const resumedModels = await resumed.listModels?.() ?? [];
      await resumed.sendPrompt({ text: 'on another model', model: { providerID: 'fixture', modelID: 'fixture-model-b' } });
      unwatch();
      const resumedMethods = frames(switchFake).map((frame) => frame.method);
      const modelConfigured = frames(switchFake).find((frame) => frame.method === 'session/set_config_option'
        && frame.params?.configId === 'model');
      check('Resume switches the model in the loaded child before the prompt, and the session and catalog follow',
        resumedModels.length === 3
          && modelConfigured?.params?.value === 'fixture/fixture-model-b'
          && resumedMethods.indexOf('session/set_config_option') < resumedMethods.indexOf('session/prompt')
          && spawns(switchFake).length === 1
          && resumed.info.currentModel?.modelID === 'fixture-model-b'
          && resumed.info.model === 'fixture/fixture-model-b'
          && catalogNotices === 1,
        JSON.stringify({ resumedMethods, modelConfigured, currentModel: resumed.info.currentModel, catalogNotices }));
      await resumed.close();
    } finally {
      switchTree.cleanup();
    }

    // Effort levels belong to the model running now (the fake's own effort option).
    const effortTree = buildReasonixFixtureTree();
    try {
      const effortFake = writeFakeReasonixBinary(join(effortTree.root, 'bin'), effortTree.id, REASONIX_FINAL_UPSTREAM_VERSION);
      const effortAdapter = new ReasonixAdapter({
        command: effortFake.path,
        env: { ...effortFake.env, REASONIX_HOME: effortTree.root, FAKE_REASONIX_MODELS: '1', FAKE_REASONIX_LOAD_CONFIG_OPTIONS_FULL: '1' },
      });
      const effortDrive = await effortAdapter.attach(effortTree.id, 'resume');
      const effortsBefore = (await effortDrive.listModels?.() ?? []).map((model) => [model.modelID, model.reasoningEfforts?.length ?? 0]);
      await effortDrive.sendPrompt({ text: 'switch with effort', model: { providerID: 'provider', modelID: 'other', reasoningEffort: 'high' } });
      const effortsAfter = (await effortDrive.listModels?.() ?? []).map((model) => [model.modelID, model.reasoningEfforts?.length ?? 0]);
      const effortSets = frames(effortFake).filter((frame) => frame.method === 'session/set_config_option')
        .map((frame) => `${String(frame.params?.configId)}=${String(frame.params?.value)}`);
      check('effort levels are listed for the running model only, and a switch sets the model before its effort',
        JSON.stringify(effortsBefore) === JSON.stringify([['model', 2], ['other', 0]])
          && JSON.stringify(effortsAfter) === JSON.stringify([['model', 0], ['other', 2]])
          && JSON.stringify(effortSets) === JSON.stringify(['model=provider/other', 'effort=high'])
          && effortDrive.info.currentModel?.reasoningEffort === 'high',
        JSON.stringify({ effortsBefore, effortsAfter, effortSets }));
      await effortDrive.close();
    } finally {
      effortTree.cleanup();
    }

    // A sub-agent transcript beside the stored session: an Observe-only child row.
    const childTree = buildReasonixFixtureTree();
    try {
      const childFake = writeFakeReasonixBinary(join(childTree.root, 'bin'), childTree.id, REASONIX_FINAL_UPSTREAM_VERSION);
      const childAdapter = new ReasonixAdapter({ command: childFake.path, env: { ...childFake.env, REASONIX_HOME: childTree.root } });
      const captured = surface['v2.61.0'].subagent;
      const subagents = join(childTree.root, 'sessions', 'subagents');
      mkdirSync(subagents, { recursive: true });
      const childMeta = JSON.parse(captured.subagentMeta) as Record<string, unknown>;
      writeFileSync(join(subagents, `${captured.ref}.meta.json`), `${JSON.stringify({ ...childMeta, parentSession: childTree.id })}\n`);
      for (const [suffix, text] of [
        ['.jsonl', captured.transcript], ['.jsonl.meta', captured.meta], ['.display-index.json', captured.displayIndex],
        ['.event-index.json', captured.eventIndex], ['.events.jsonl', captured.events],
      ] as const) writeFileSync(join(subagents, `${captured.ref}${suffix}`), text);
      const rows = await childAdapter.discoverSessions();
      const childRow = rows.find((row) => row.id === captured.ref);
      const parentRow = rows.find((row) => row.id === childTree.id);
      let childResume = '';
      try { await childAdapter.attach(captured.ref, 'resume'); } catch (error) { childResume = error instanceof Error ? error.message : String(error); }
      const childObserver = await childAdapter.attach(captured.ref, 'observe');
      const childHistory = await childObserver.getHistory();
      await childObserver.close();
      check('a sub-agent is a read-only child row of its parent, readable in Observe and refused for Resume',
        childRow?.origin === 'subagent'
          && childRow.parentThreadId === childTree.id
          && childRow.attachMode === 'observe'
          && childRow.control?.drive.supported === false
          && (childRow.control.drive.reason ?? '').length > 0
          && parentRow?.origin === undefined
          && childResume.includes('Observe remains available')
          && childHistory.some((message) => message.type === 'model-output')
          && childFake.spawnCount() === 0,
        JSON.stringify({ childRow, childResume, history: childHistory.map((message) => message.type) }));
    } finally {
      childTree.cleanup();
    }
  } finally {
    rmSync(surfaceRoot, { recursive: true, force: true });
  }

  const createRoot = mkdtempSync(join(tmpdir(), 'cosyncing-reasonix-create-'));
  try {
    const createCwd = join(createRoot, 'workspace');
    mkdirSync(createCwd, { recursive: true });
    const createFake = writeFakeReasonixBinary(join(createRoot, 'bin'), 'created-empty');
    const createAdapter = new ReasonixAdapter({
      command: createFake.path,
      env: {
        ...createFake.env,
        REASONIX_HOME: createRoot,
        FAKE_REASONIX_MATERIALIZE_ON_PROMPT: '1',
        FAKE_REASONIX_SYSTEM_ON_MATERIALIZE: '1',
        FAKE_REASONIX_STAGED_MATERIALIZE: '1',
        FAKE_REASONIX_STAGE_DELAY_MS: '300',
        FAKE_REASONIX_PROMPT_RESULT_DELAY_MS: '700',
      },
      pendingCreateTimeoutMs: 2_000,
    });
    // The catalogue the New Session sheet is offered, and the reason
    // `modelLabels` is declared unsupported for this adapter.
    //
    // Reasonix reads it from `doctor --json`, which lists bare model id strings:
    // there is no display name in the source, so every entry's label IS its
    // modelID. That is a fact about the native surface, not a gap in the
    // adapter, and it is why a created Reasonix session renders the generic
    // `Model` chip with the exact id in its tooltip. Pinned here so the denial
    // in the capability manifest fails the moment a real name appears --
    // otherwise the declaration is a claim nothing checks, which is exactly how
    // `createModelPropagation` stayed falsely denied through a green gate.
    const catalog = await createAdapter.listModels();
    check('every catalog entry labels itself with its own model id, because the native source has no name',
      catalog.length === 5 && catalog.every((entry) => entry.label === entry.modelID),
      JSON.stringify(catalog.map((entry) => `${entry.providerID}/${entry.modelID}=${String(entry.label)}`)));
    check('one model offered by two providers is deduped on the PAIR, not the name',
      catalog.filter((entry) => entry.modelID === 'glm-5.2').length === 2
        && new Set(catalog.map((entry) => `${entry.providerID}/${entry.modelID}`)).size === catalog.length,
      JSON.stringify(catalog.map((entry) => `${entry.providerID}/${entry.modelID}`)));
    check('provider key material never reaches the served catalogue',
      !JSON.stringify(catalog).includes('api_key_env') && !JSON.stringify(catalog).includes('key_present'),
      JSON.stringify(catalog[0]));

    const created = await createAdapter.createSession({
      directory: createCwd,
      title: 'Pending created display title',
      model: { providerID: 'provider', modelID: 'model' },
      permissionMode: 'yolo',
    });
    // ...and the created row carries identity with NO label, so the client is
    // never handed a raw id dressed as a human name.
    check('a created session propagates the exact pair and invents no label for it',
      created.currentModel?.providerID === 'provider'
        && created.currentModel.modelID === 'model'
        && created.currentModel.label === undefined,
      JSON.stringify(created.currentModel));
    check('empty create returns the exact ACP id as an immediately resumable provisional row',
      created.id === 'created-empty'
        && created.nativeId === 'created-empty'
        && created.cwd === createCwd
        && created.currentMode === 'yolo'
        && created.control?.drive.state === 'observing'
        && createFake.spawnCount() === 1
        && (await createAdapter.discoverSessions()).every((row) => row.id !== created.id),
      JSON.stringify(created));
    const createdDrive = await createAdapter.attach(created.id, 'resume');
    // The first Resume adopts the session/new child without a second spawn: conformance C07 (createChildAdopted).
    const createdLive: AgentMessage[] = [];
    createdDrive.subscribe((message) => createdLive.push(message));
    const createdTurn = createdDrive.sendPrompt({ text: 'materialize this session', clientMessageId: 'created-client' });
    await waitFor(() => createdLive.some((message) => message.type === 'user-message' && message.queued === true));
    const queuedCreated = createdLive.find((message) => message.type === 'user-message' && message.queued === true);
    await createdTurn;
    const createdHistory = await createdDrive.getHistory();
    const createdPending = await createdDrive.getPending?.() ?? [];
    const createdDurable = (await createAdapter.discoverSessions()).find((row) => row.id === created.id);
    const createMethods = createFake.events()
      .filter((event) => event.kind === 'frame')
      .map((event) => (event.frame as { method?: unknown }).method);
    check('the first prompt materializes and verifies durable id, cwd, and model on the adopted child',
      createdDurable?.cwd === createCwd
        && createdDurable.model === 'provider/model'
        && createdDurable.currentMode === 'yolo'
        && createdDurable.control?.drive.state === 'driving'
        && createFake.spawnCount() === 1
        && !createMethods.includes('session/load')
        && createMethods.filter((method) => method === 'session/new').length === 1
        && createMethods.filter((method) => method === 'session/set_config_option').length === 1
        && createMethods.filter((method) => method === 'session/prompt').length === 1,
      JSON.stringify({ createdDurable, createMethods }));
    check('the staged first-prompt tail echo claims the queued key and keeps Drive ownership',
      queuedCreated?.type === 'user-message'
        && createdLive.some((message) => message.type === 'user-message'
          && message.text === 'materialize this session'
          && message.key === queuedCreated.key
          && message.clientKey === 'created-client'
          && message.queued === false)
        && createdHistory.some((message) => message.type === 'user-message'
          && message.text === 'materialize this session'
          && message.key === queuedCreated.key
          && message.clientKey === 'created-client'
          && message.queued === false)
        && !createdPending.some((message) => message.type === 'user-message')
        && createAdapter.isDriving(created.id),
      JSON.stringify({ createdLive, createdHistory, pending: createdPending }));
    // The bounded probe publishes the initial snapshot while session/prompt is
    // still pending here (rows at 300 ms, ACP return at 700 ms). The snapshot
    // is catch-up and carries no running; the first turn is paired only once
    // this connection has seen its own ACP turn return.
    const createdFooterKey = `reasonix:${created.id}:message:2:summary`;
    await waitFor(() => runNotifications(createdLive).length > 0);
    const createdRunning = runSummaries(createdLive, 'running');
    const createdRunningAt = createdRunning[0] ? createdLive.indexOf(createdRunning[0]) : -1;
    const createdSnapshotFooterAt = createdLive.findIndex((frame) => frame.type === 'run-summary'
      && frame.key === createdFooterKey && frame.status === 'done');
    const createdPairedTerminal = createdLive[createdRunningAt + 1];
    check('the created initial snapshot carries no running; the returned first turn pairs its footer once after it',
      createdRunning.length === 1
        && createdRunning[0]?.key === createdFooterKey
        && createdSnapshotFooterAt >= 0
        && createdSnapshotFooterAt < createdRunningAt
        && createdPairedTerminal?.type === 'run-summary'
        && createdPairedTerminal.key === createdFooterKey
        && createdPairedTerminal.status === 'done'
        && JSON.stringify(runNotifications(createdLive)) === JSON.stringify([`done:${createdFooterKey}`]),
      JSON.stringify(runSummaries(createdLive)));
    await createdDrive.close();

    const streamedCreateId = 'created-streamed';
    const streamedCreateFake = writeFakeReasonixBinary(
      join(createRoot, 'bin-streamed-create'),
      streamedCreateId,
    );
    const streamedCreateAdapter = new ReasonixAdapter({
      command: streamedCreateFake.path,
      env: {
        ...streamedCreateFake.env,
        REASONIX_HOME: createRoot,
        FAKE_REASONIX_MATERIALIZE_ON_PROMPT: '1',
        FAKE_REASONIX_SYSTEM_ON_MATERIALIZE: '1',
        FAKE_REASONIX_STREAM_ON_PROMPT: '1',
        FAKE_REASONIX_PROMPT_RESULT_DELAY_MS: '400',
      },
      pendingCreateTimeoutMs: 2_000,
    });
    const streamedCreated = await streamedCreateAdapter.createSession({
      directory: createCwd,
      model: { providerID: 'provider', modelID: 'model' },
    });
    const streamedCreatedDrive = await streamedCreateAdapter.attach(streamedCreated.id, 'resume');
    const streamedCreatedLive: AgentMessage[] = [];
    streamedCreatedDrive.subscribe((message) => streamedCreatedLive.push(message));
    await streamedCreatedDrive.sendPrompt({ text: 'stream this created turn' });
    await waitFor(() => streamedCreatedLive.some((message) =>
      message.type === 'model-output' && message.text === 'created answer'));
    const streamedCreatedOutputs = streamedCreatedLive.filter((message) => message.type === 'model-output');
    check('the first created turn publishes one keyed durable answer without keyless ACP duplicates',
      streamedCreatedOutputs.length === 1
        && streamedCreatedOutputs[0]?.type === 'model-output'
        && streamedCreatedOutputs[0].text === 'created answer'
        && streamedCreatedOutputs[0].final === true
        && streamedCreatedOutputs[0].key === `reasonix:${streamedCreateId}:message:2:output`,
      JSON.stringify(streamedCreatedOutputs));
    await streamedCreatedDrive.close();

    // Reasonix 2.61.0 writes a created session's transcript and meta when its first turn STARTS and
    // `.acp.json` only after the turn (upstream persistAfterTurn), unless a mode or approval drift
    // saves it mid-turn in state `running`. A 2026-11-24 run of the adapter against the real binary
    // measured the first order: Create demoted within 300 ms because the half-written session had no
    // cwd. In both orders the session is busy with its own first turn and must keep Drive.
    for (const variant of [
      { name: 'ACP metadata after the turn (measured)', acpDelayMs: undefined },
      { name: 'ACP metadata mid-turn in state running', acpDelayMs: '120' },
    ]) {
      const runningFirstId = `created-running-first-write-${variant.acpDelayMs ?? 'after-turn'}`;
      const runningFirstFake = writeFakeReasonixBinary(
        join(createRoot, `bin-running-first-${variant.acpDelayMs ?? 'after-turn'}`),
        runningFirstId,
        REASONIX_FINAL_UPSTREAM_VERSION,
      );
      const runningFirstAdapter = new ReasonixAdapter({
        command: runningFirstFake.path,
        env: {
          ...runningFirstFake.env,
          REASONIX_HOME: createRoot,
          FAKE_REASONIX_MATERIALIZE_ON_PROMPT: '1',
          FAKE_REASONIX_SYSTEM_ON_MATERIALIZE: '1',
          FAKE_REASONIX_RUNNING_FIRST_WRITE: '1',
          ...(variant.acpDelayMs ? { FAKE_REASONIX_ACP_METADATA_DELAY_MS: variant.acpDelayMs } : {}),
          FAKE_REASONIX_STAGE_DELAY_MS: '1500',
          FAKE_REASONIX_PROMPT_RESULT_DELAY_MS: '1800',
        },
        pendingCreateTimeoutMs: 5_000,
      });
      const runningFirstCreated = await runningFirstAdapter.createSession({
        directory: createCwd,
        model: { providerID: 'provider', modelID: 'model' },
      });
      const runningFirstDrive = await runningFirstAdapter.attach(runningFirstCreated.id, 'resume');
      const runningFirstLive: AgentMessage[] = [];
      runningFirstDrive.subscribe((message) => runningFirstLive.push(message));
      let runningFirstError: unknown;
      try {
        await runningFirstDrive.sendPrompt({ text: 'first turn written while running' });
      } catch (error) { runningFirstError = error; }
      const runningFirstAnswered = await waitFor(() => runningFirstLive.some((message) =>
        message.type === 'model-output' && message.text === 'created answer'));
      check(`2.61.0: a created session first written by its own running turn keeps Drive (${variant.name})`,
        runningFirstError === undefined
          && runningFirstAnswered
          && runningFirstAdapter.isDriving(runningFirstId)
          && !runningFirstLive.some((message) => message.type === 'notice'
            && /materialization failed|identity mismatch/.test(message.message)),
        JSON.stringify({ error: String(runningFirstError), notices: runningFirstLive.filter((message) => message.type === 'notice') }));
      await runningFirstDrive.close();
    }

    const inboxOnlyId = 'created-inbox-only';
    const inboxOnlyFake = writeFakeReasonixBinary(join(createRoot, 'bin-inbox-only'), inboxOnlyId);
    const inboxOnlyAdapter = new ReasonixAdapter({
      command: inboxOnlyFake.path,
      env: {
        ...inboxOnlyFake.env,
        REASONIX_HOME: createRoot,
        FAKE_REASONIX_MATERIALIZE_ON_PROMPT: '1',
        FAKE_REASONIX_SYSTEM_ON_MATERIALIZE: '1',
        FAKE_REASONIX_CANONICALIZE_TERMINAL_NEWLINE: '1',
        FAKE_REASONIX_BLOCK_PROMPT_RESULT: '1',
      },
      pendingCreateTimeoutMs: 2_000,
    });
    const inboxOnlyInfo = await inboxOnlyAdapter.createSession({
      directory: createCwd,
      model: { providerID: 'provider', modelID: 'model' },
    });
    const inboxBase = join(createRoot, 'sessions', inboxOnlyId);
    check('physical empty create has only its inbox transaction lock and no durable session row',
      existsSync(join(`${inboxBase}.inbox`, 'transaction.lock'))
        && !existsSync(`${inboxBase}.jsonl`)
        && !existsSync(`${inboxBase}.jsonl.meta`)
        && !existsSync(`${inboxBase}.acp.json`));
    const inboxOnlyDrive = await inboxOnlyAdapter.attach(inboxOnlyInfo.id, 'resume');
    const inboxTurn = inboxOnlyDrive.sendPrompt({
      text: 'materialize while ACP remains pending\n',
      clientMessageId: 'inbox-client',
    });
    void inboxTurn.catch(() => undefined);
    const materializedBeforeWatch = await waitFor(() => existsSync(`${inboxBase}.jsonl`)
      && existsSync(`${inboxBase}.jsonl.meta`)
      && existsSync(`${inboxBase}.acp.json`));
    const queuedInbox = (await inboxOnlyDrive.getPending?.() ?? [])
      .find((message) => message.type === 'user-message');
    // Deliberately start the real production fs.watch lifecycle after every
    // durable file already exists. No injected drain or synthetic watcher
    // event can rescue this turn; the bounded first-prompt probe must do so.
    const inboxLive: AgentMessage[] = [];
    inboxOnlyDrive.subscribe((message) => inboxLive.push(message));
    const inboxPublished = await waitFor(() => inboxLive.some((message) =>
      message.type === 'model-output' && message.text === 'created answer'));
    const inboxPending = await inboxOnlyDrive.getPending?.() ?? [];
    const inboxNativeUsers = inboxLive.filter((message) => message.type === 'user-message'
          && message.text === 'materialize while ACP remains pending'
          && message.clientKey === 'inbox-client'
          && message.queued === false);
    const inboxNativeAnswers = inboxLive.filter((message) =>
      message.type === 'model-output' && message.text === 'created answer');
    check('bounded materialization probe reconciles without an fs.watch event while ACP remains pending',
      materializedBeforeWatch
        && inboxPublished
        && queuedInbox?.type === 'user-message'
        && inboxNativeUsers.length === 1
        && inboxNativeUsers[0]?.type === 'user-message'
        && inboxNativeUsers[0].key === queuedInbox.key
        && inboxNativeAnswers.length === 1
        && !inboxPending.some((message) => message.type === 'user-message')
        && inboxOnlyAdapter.isDriving(inboxOnlyInfo.id),
      JSON.stringify({ materializedBeforeWatch, queuedInbox, inboxLive, inboxPending }));
    await waitFor(() => runSummaries(inboxLive, 'done').some((frame) => frame.key === `reasonix:${inboxOnlyId}:message:2:summary`));
    check('a created first turn whose ACP return never arrives publishes its snapshot footer with no running',
      runSummaries(inboxLive, 'done').some((frame) => frame.key === `reasonix:${inboxOnlyId}:message:2:summary`)
        && runSummaries(inboxLive, 'running').length === 0
        && runNotifications(inboxLive).length === 0,
      JSON.stringify(runSummaries(inboxLive)));
    await inboxOnlyDrive.close();
    await inboxTurn.catch(() => undefined);

    const abandonedFake = writeFakeReasonixBinary(join(createRoot, 'bin-abandoned'), 'created-abandoned');
    const abandoned = new ReasonixAdapter({
      command: abandonedFake.path,
      env: { ...abandonedFake.env, REASONIX_HOME: createRoot },
      pendingCreateTimeoutMs: 50,
    });
    const abandonedInfo = await abandoned.createSession({ directory: createCwd });
    const abandonedClosed = await waitFor(() => !abandoned.isDriving(abandonedInfo.id)
      && abandonedFake.events().some((event) => event.kind === 'frame'
        && typeof event.frame === 'object'
        && event.frame !== null
        && (event.frame as { method?: unknown }).method === 'session/close'));
    check('an unclaimed empty create closes its child and releases ownership at the bounded lease',
      abandonedClosed
        && abandoned.driveConnection(abandonedInfo.id) === undefined
        && abandonedFake.events().some((event) => event.kind === 'frame'
          && typeof event.frame === 'object'
          && event.frame !== null
          && (event.frame as { method?: unknown }).method === 'session/close'));

    const mismatchFake = writeFakeReasonixBinary(join(createRoot, 'bin-mismatch'), 'created-mismatch');
    const mismatch = new ReasonixAdapter({
      command: mismatchFake.path,
      env: {
        ...mismatchFake.env,
        REASONIX_HOME: createRoot,
        FAKE_REASONIX_MATERIALIZE_ON_PROMPT: '1',
        FAKE_REASONIX_MATERIALIZED_CWD: join(createRoot, 'foreign-workspace'),
      },
      pendingCreateTimeoutMs: 2_000,
    });
    const mismatchInfo = await mismatch.createSession({
      directory: createCwd,
      model: { providerID: 'provider', modelID: 'model' },
    });
    const mismatchDrive = await mismatch.attach(mismatchInfo.id, 'resume');
    let mismatchRefused = false;
    try {
      await mismatchDrive.sendPrompt({ text: 'must fail identity verification' });
    } catch (error) {
      mismatchRefused = error instanceof Error && error.message.includes('durable identity mismatch');
    }
    check('a first-prompt durable cwd/model mismatch refuses and releases the pending owner',
      mismatchRefused
        && !mismatch.isDriving(mismatchInfo.id)
        && mismatch.driveConnection(mismatchInfo.id) === undefined);
    await mismatchDrive.close();
  } finally {
    rmSync(createRoot, { recursive: true, force: true });
  }

  writeFileSync(tree.acpMetadataPath, '{corrupt ACP metadata\n');
  const observeWithoutWorkspace = await adapter.attach(tree.id, 'observe');
  await observeWithoutWorkspace.close();
  let missingWorkspaceRefused = false;
  try {
    await adapter.attach(tree.id, 'resume');
  } catch {
    missingWorkspaceRefused = true;
  }
  check('missing or corrupt native ACP workspace metadata keeps Observe but refuses Resume',
    missingWorkspaceRefused && fake.spawnCount() === 2,
    `refused=${String(missingWorkspaceRefused)} spawns=${fake.spawnCount()}`);
} catch (error) {
  check('identity harness completed', false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  tree.cleanup();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
