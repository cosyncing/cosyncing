/**
 * OpenCode without a serve: a bare `opencode` TUI keeps its own private server, so the broker finds its
 * sessions only on disk, opens them read-only (Observe), and drives one only when the app asks to
 * (`mode=resume`), by running `opencode run --format json` as a child that persists its turn.
 *
 * Run once for each store layout the adapter reads: the sqlite `opencode.db` of current builds and the
 * older `storage/**.json` tree. The fake `opencode` binary (`kits/fakes/opencode-cli.ts`) is the only
 * OpenCode here. `OPENCODE_URL` names a leased loopback port nothing listens on, so a missing serve
 * can never fall through to 4096.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, statSync, utimesSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { defaultBrokerConfig, writeBrokerConfig } from '../../packages/typescript/broker/src/runtime/configuration.ts';
import { join } from 'node:path';
import { reserveLoopbackFixturePort } from '../../packages/typescript/broker/test/helpers/isolated-broker-fixture.ts';
import { type Broker, type BrokerClient, eventually, type SessionStream, startBroker } from '../harness/index.ts';
import { type FakeOpencodeCliConfig, OpencodeStore, type StoreLayout } from './kits/fakes/opencode-cli.ts';
import { installFakeExecutable, type InstalledFake, Ledger, treeSnapshot } from './kits/kit.ts';

type Json = Record<string, any>;

const textOf = (message: any): string | undefined =>
  typeof message?.text === 'string' ? message.text : typeof message?.delta === 'string' ? message.delta : undefined;
const userTexts = (messages: any[]): string[] => messages.filter((message) => message.type === 'user-message').map(textOf) as string[];
const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };

describe.each(['sqlite', 'json'] as StoreLayout[])('OpenCode without a serve, %s store', (layout) => {
  let broker: Broker;
  let client: BrokerClient;
  let store: OpencodeStore;
  let ledger: Ledger;
  let controlDir: string;
  let cli: InstalledFake;
  let workspace: string;
  const ids = {
    main: 'ses_private_main',
    child: 'ses_private_child',
    working: 'ses_private_working',
    stale: 'ses_private_stale',
    reverted: 'ses_private_reverted',
    todo: 'ses_private_todo',
    drive: 'ses_private_drive',
  };

  /** A session with `turns` finished exchanges, oldest first, ending `endedAgo` ms ago. */
  function seed(id: string, title: string, options: { turns?: number; endedAgo?: number; parentID?: string } = {}): number {
    const turns = options.turns ?? 1;
    const end = Date.now() - (options.endedAgo ?? 60_000);
    const start = end - turns * 10;
    store.putSession({ id, directory: workspace, title, created: start, updated: end, ...(options.parentID ? { parentID: options.parentID } : {}), model: { providerID: 'test-provider', modelID: 'model-a' } });
    for (let turn = 1; turn <= turns; turn += 1) {
      const at = start + turn * 10;
      store.putMessage(id, { id: `msg_${id}_${turn}_u`, role: 'user', time: { created: at } });
      store.putPart(id, `msg_${id}_${turn}_u`, { id: `prt_${id}_${turn}_u`, type: 'text', text: `seeded prompt ${turn}` });
      store.putMessage(id, {
        id: `msg_${id}_${turn}_a`, role: 'assistant', parentID: `msg_${id}_${turn}_u`, time: { created: at + 1, completed: at + 2 }, finish: 'stop', tokens, cost: 0.01,
      });
      store.putPart(id, `msg_${id}_${turn}_a`, { id: `prt_${id}_${turn}_a`, type: 'text', text: `seeded answer ${turn}`, time: { start: at + 1, end: at + 2 } });
    }
    return end;
  }

  /** An assistant row that never finished, after the session's last finished turn. */
  function unfinishedTurn(id: string, startedAgo: number, extra: Json = {}): string {
    const at = Date.now() - startedAgo;
    store.putMessage(id, { id: `msg_${id}_open_u`, role: 'user', time: { created: at } });
    store.putPart(id, `msg_${id}_open_u`, { id: `prt_${id}_open_u`, type: 'text', text: 'a turn that never finished' });
    store.putMessage(id, { id: `msg_${id}_open_a`, role: 'assistant', parentID: `msg_${id}_open_u`, time: { created: at + 1 }, ...extra });
    store.putPart(id, `msg_${id}_open_a`, { id: `prt_${id}_open_a`, type: 'text', text: 'still typing', time: { start: at + 1 } });
    store.touchSession(id, at + 1);
    return `msg_${id}_open_u`;
  }

  beforeAll(async () => {
    const lease = await reserveLoopbackFixturePort();
    await lease.release();
    broker = await startBroker({
      name: `opencode-private-${layout}`,
      token: true,
      setup: (paths) => {
        workspace = join(paths.root, 'workspaces', 'private');
        mkdirSync(workspace, { recursive: true });
        const dataDir = join(paths.root, 'opencode-data');
        // The adapter decides at startup whether local storage exists, so the store is made first.
        store = new OpencodeStore(dataDir, layout);
        const installRoot = join(paths.root, 'fakes', 'opencode');
        controlDir = join(installRoot, 'control');
        mkdirSync(controlDir, { recursive: true });
        ledger = new Ledger(join(installRoot, 'ledger.jsonl'));
        const config: FakeOpencodeCliConfig = { ledger: ledger.path, controlDir, version: '1.17.19', store: { dataDir, layout } };
        cli = installFakeExecutable(paths.bin, 'opencode', 'opencode-cli.ts', config);
        writeBrokerConfig({ ...defaultBrokerConfig(), features: { httpTranscriptExport: true } }, paths.cosyncingHome);
        seed(ids.main, 'Private main', { turns: 2 });
        seed(ids.child, 'Private child', { parentID: ids.main });
        seed(ids.working, 'Private working');
        unfinishedTurn(ids.working, 1_000);
        seed(ids.stale, 'Private stale', { endedAgo: 4 * 3_600_000 });
        unfinishedTurn(ids.stale, 3 * 3_600_000);
        seed(ids.drive, 'Private drive');
        // A reverted tail: the pointer names the unfinished user row, so the unfinished turn is hidden.
        seed(ids.reverted, 'Private reverted');
        const hidden = unfinishedTurn(ids.reverted, 1_000);
        store.setRevert(ids.reverted, hidden, Date.now());
        // A todo list the agent kept.
        seed(ids.todo, 'Private todo');
        const at = Date.now() - 5_000;
        store.putMessage(ids.todo, { id: `msg_${ids.todo}_t`, role: 'assistant', time: { created: at, completed: at + 1 }, finish: 'stop' });
        store.putPart(ids.todo, `msg_${ids.todo}_t`, {
          id: `prt_${ids.todo}_t`, type: 'tool', tool: 'todowrite', callID: 'call_todo',
          state: {
            status: 'completed', input: { todos: [{ content: 'write the tests', status: 'in_progress', priority: 'high' }, { content: 'ship', status: 'pending' }] },
            output: '', title: '2 todos', metadata: {}, time: { start: at, end: at + 1 },
          },
        });
      },
      env: (paths) => ({
        // Nothing listens here: the broker has no serve to find, and no way to reach 4096.
        OPENCODE_URL: `http://127.0.0.1:${lease.port}`,
        COSYNCING_OPENCODE_NO_AUTOSERVE: '1',
        OPENCODE_DATA: join(paths.root, 'opencode-data'),
      }),
    });
    client = broker.client();
  });
  afterAll(async () => {
    client?.closeAll();
    store?.close();
    await broker?.stop();
  });

  const row = (id: string) => client.waitForSession((candidate) => candidate.id === id);
  const spawns = (from = 0) => ledger.entries().slice(from).filter((entry) => entry.kind === 'spawn');

  test('a stored session is listed as Observe, with its sub-agent children nested under it', async () => {
    const main = await row(ids.main);
    expect(main).toMatchObject({ tool: 'opencode', title: 'Private main', cwd: workspace, attachMode: 'observe' });
    expect(main.currentModel).toMatchObject({ providerID: 'test-provider', modelID: 'model-a' });
    expect(main.control.drive).toEqual({ supported: true, state: 'observing' });
    // No serve, so there is nothing for a terminal to join.
    expect(main.control.terminalSync).toMatchObject({ supported: false, syncAvailable: false, active: false });
    expect(main.terminalSyncHint).toBeUndefined();
    // A sub-agent's session names its parent: it is listed under it, and only its parent's run writes to it.
    const child = await row(ids.child);
    expect(child).toMatchObject({ tool: 'opencode', origin: 'subagent', parentThreadId: ids.main, title: 'Private child', attachMode: 'observe' });
    expect(child.control.drive).toEqual({ supported: false, state: 'observing', reason: 'This session is controlled by its parent agent.' });
    expect(child.terminalSyncHint).toBeUndefined();
    // Observe reads it from the store; a Resume is refused without running anything, and falls back to Observe.
    const mark = ledger.mark();
    const before = treeSnapshot(store.dataDir);
    const refused = await client.attach('opencode', ids.child, { mode: 'resume', reason: 'takeover' });
    try {
      await refused.waitForKind('attach-conflict');
      const history = await refused.waitForKind('history');
      expect(refused.ofKind('session').at(-1)!.authority?.canMutate).toBe(false);
      expect(userTexts(history.messages)).toEqual(['seeded prompt 1']);
      expect((await refused.sendAndAwait({ kind: 'prompt', text: 'must not reach the sub-agent' })).kind).toBe('nack');
    } finally {
      refused.close();
    }
    expect(spawns(mark)).toEqual([]);
    expect(treeSnapshot(store.dataDir)).toEqual(before);
  });

  test('Observe replays the conversation in order and refuses every write, changing nothing', async () => {
    const before = treeSnapshot(store.dataDir);
    const mark = ledger.mark();
    const stream = await client.attach('opencode', ids.main);
    const history = await stream.waitForKind('history');
    const session = stream.ofKind('session').at(-1)!;
    expect(session.authority).toEqual({ canMutate: false, prompt: 'none' });
    expect(session.info.attachMode).toBe('observe');
    const visible = (history.messages as any[]).filter((message) => message.type === 'user-message' || message.type === 'model-output');
    expect(visible.map(textOf)).toEqual(['seeded prompt 1', 'seeded answer 1', 'seeded prompt 2', 'seeded answer 2']);
    expect(new Set(visible.map((message) => `${message.type}:${message.key}`)).size).toBe(4);
    expect((history.messages as any[]).filter((message) => message.type === 'run-summary').map((message) => message.status)).toEqual(['done', 'done']);
    for (const message of [
      { kind: 'prompt', text: 'observe must not send this' },
      { kind: 'approve', requestId: 'any', decision: 'approve' },
      { kind: 'answer', requestId: 'any', answers: [['x']] },
      { kind: 'command', name: 'stop' },
    ]) {
      const reply = await stream.sendAndAwait(message);
      expect(reply.kind, message.kind).toBe('nack');
    }
    expect(spawns(mark)).toEqual([]);
    expect(treeSnapshot(store.dataDir)).toEqual(before);
    stream.close();
  });

  test('a turn written to the store while Observe is open arrives, once', async () => {
    const id = 'ses_private_tail';
    const end = seed(id, 'Private tail');
    void end;
    await row(id);
    const stream = await client.attach('opencode', id);
    await stream.waitForKind('history');
    const from = stream.frames.length;
    const at = Date.now();
    store.putMessage(id, { id: `msg_${id}_new_u`, role: 'user', time: { created: at } });
    store.putPart(id, `msg_${id}_new_u`, { id: `prt_${id}_new_u`, type: 'text', text: 'typed in the terminal' });
    store.putMessage(id, { id: `msg_${id}_new_a`, role: 'assistant', parentID: `msg_${id}_new_u`, time: { created: at + 1, completed: at + 2 }, finish: 'stop', tokens, cost: 0 });
    store.putPart(id, `msg_${id}_new_a`, { id: `prt_${id}_new_a`, type: 'text', text: 'answered in the terminal', time: { start: at + 1, end: at + 2 } });
    store.touchSession(id, at + 2);
    const reset = await stream.waitForFrame((frame) => frame.kind === 'history' && frame.reset === true
      && (frame.messages as any[]).some((message) => textOf(message) === 'answered in the terminal'), { after: from, what: 'the re-read history with the new turn' });
    expect(userTexts(reset.messages)).toEqual(['seeded prompt 1', 'typed in the terminal']);
    // The reset restates the conversation: nothing is shown twice once the client applies it.
    const shown = (reset.messages as any[]).filter((message) => textOf(message) === 'typed in the terminal').length;
    expect(shown).toBe(1);
    stream.close();
  });

  test('a session reads working only while a fresh turn is unfinished, and a reverted tail is ignored', async () => {
    const working = await client.waitForSession((candidate) => candidate.id === ids.working && candidate.status === 'working');
    expect(working.status).toBe('working');
    // The same unfinished turn hours old is a crashed run, not a working session.
    expect((await row(ids.stale)).status).toBe('idle');
    // The unfinished turn sits past the revert pointer: it is hidden, so the session is idle.
    expect((await row(ids.reverted)).status).toBe('idle');
    // Tools that are open todo state are not liveness either.
    expect((await row(ids.todo)).status).toBe('idle');
  });

  test('activity follows the revert pointer as it moves, and a pointer that names nothing hides nothing', async () => {
    const id = 'ses_private_revert_moves';
    seed(id, 'Private revert moves');
    const hidden = unfinishedTurn(id, 1_000);
    const status = (expected: string, what: string) =>
      client.waitForSession((candidate) => candidate.id === id && candidate.status === expected, { what });
    store.setRevert(id, hidden, Date.now());
    await status('idle', 'the unfinished turn past the pointer to be hidden');
    // Redo clears the pointer: the unfinished turn is the session's current turn again.
    store.setRevert(id, null, Date.now());
    await status('working', 'the restored unfinished turn to read working');
    // A pointer at the first message hides the whole transcript, and with it any turn.
    store.setRevert(id, `msg_${id}_1_u`, Date.now());
    await status('idle', 'a pointer at the first message to hide every turn');
    // A pointer that names no message of this session hides nothing, as history ignores it too.
    store.setRevert(id, 'msg_not_in_this_session', Date.now());
    await status('working', 'a pointer naming nothing to hide nothing');
    const stream = await client.attach('opencode', id);
    const history = await stream.waitForKind('history');
    expect(userTexts(history.messages)).toEqual(['seeded prompt 1', 'a turn that never finished']);
    stream.close();
  });

  test('history applies the revert pointer', async () => {
    const stream = await client.attach('opencode', ids.reverted);
    const history = await stream.waitForKind('history');
    expect(userTexts(history.messages)).toEqual(['seeded prompt 1']);
    expect((history.messages as any[]).some((message) => textOf(message) === 'still typing')).toBe(false);
    stream.close();
  });

  test('a todo list is one task-list row, and the raw tool rows are not shown', async () => {
    const stream = await client.attach('opencode', ids.todo);
    const history = await stream.waitForKind('history');
    const lists = (history.messages as any[]).filter((message) => message.type === 'task-list-state');
    expect(lists.length).toBe(1);
    expect(lists[0].items.map((item: any) => [item.title, item.status, item.priority])).toEqual([
      ['write the tests', 'in-progress', 'high'], ['ship', 'open', undefined],
    ]);
    expect((history.messages as any[]).some((message) => message.type === 'tool-call' && message.toolName === 'todowrite')).toBe(false);
    stream.close();
  });

  describe('Drive runs `opencode run` and persists the turn', () => {
    const open = async (id = ids.drive): Promise<SessionStream> => {
      const stream = await client.attach('opencode', id, { mode: 'resume', reason: 'takeover' });
      const session = await stream.waitForKind('session');
      expect(session.authority?.canMutate).toBe(true);
      await stream.waitForKind('commands');
      return stream;
    };

    test('one prompt is one run, answered, summarised and durable', async () => {
      const stream = await open();
      expect(stream.ofKind('session').at(-1)!.info.control.drive).toEqual({ supported: true, state: 'driving' });
      // Only the stop action is offered: there are no templates or other actions without a serve.
      expect((stream.ofKind('commands').at(-1)!.commands as any[]).map((command) => [command.name, command.kind])).toEqual([['stop', 'action']]);
      const mark = ledger.mark();
      const from = stream.frames.length;
      // Without a serve there is no model catalog, so a chosen model is not advertised and is refused before any run.
      const refused = await stream.sendAndAwait({ kind: 'prompt', text: 'on a model', model: { providerID: 'test-provider', modelID: 'model-b' } });
      expect(refused.kind).toBe('nack');
      expect(refused.code).toBe('MODEL_UNSUPPORTED');
      expect(spawns(mark)).toEqual([]);
      const reply = await stream.sendAndAwait({ kind: 'prompt', text: 'hello private', clientMessageId: 'private-1' });
      expect(reply.kind, JSON.stringify(reply)).toBe('ack');
      const runs = spawns(mark);
      expect(runs.length).toBe(1);
      expect(runs[0]!.argv).toEqual(['run', '--session', ids.drive, '--format', 'json', '--dir', workspace, 'hello private']);
      expect(runs[0]!.autoUpdateDisabled).toBe('1');
      const live = stream.frames.slice(from).filter((frame) => frame.kind === 'message').map((frame) => frame.message);
      const own = live.find((message) => message.type === 'user-message' && message.text === 'hello private');
      expect(own?.clientKey).toBe('private-1');
      expect(live.some((message) => message.type === 'model-output' && textOf(message) === 'answer: hello private')).toBe(true);
      expect(live.some((message) => message.type === 'token-count' && message.input === 10 && message.output === 5)).toBe(true);
      expect(live.filter((message) => message.type === 'run-summary').map((message) => message.status)).toEqual(['running', 'done']);
      // The continuation is in the store: a fresh reader sees the turn once, after the earlier one.
      const fresh = await client.attach('opencode', ids.drive);
      const history = await fresh.waitForKind('history');
      expect(userTexts(history.messages)).toEqual(['seeded prompt 1', 'hello private']);
      expect((history.messages as any[]).filter((message) => textOf(message) === 'answer: hello private').length).toBe(1);
      fresh.close();
      stream.close();
    });

    test('a second prompt while a run is open is refused, Stop ends the run, and approvals are refused', async () => {
      const stream = await open();
      // One socket serializes its own messages; a second tab reaches the same run while it is open.
      const tab = await open();
      const mark = ledger.mark();
      const from = stream.frames.length;
      const first = stream.sendAndAwait({ kind: 'prompt', text: '[[hold:private-stop]] a long run' });
      first.catch(() => undefined);
      await eventually(() => spawns(mark).length === 1, { what: 'the run to start' });
      const second = await tab.sendAndAwait({ kind: 'prompt', text: 'overlapping' });
      expect(second.kind).toBe('nack');
      expect(String(second.message)).toContain('already running a turn');
      // Without a serve a run cannot be asked for approvals or answers: the broker says so and sends nothing.
      const approval = await tab.sendAndAwait({ kind: 'approve', requestId: 'any', decision: 'approve' });
      expect(approval.kind).toBe('nack');
      expect(String(approval.message)).toContain('non-interactive');
      const answer = await tab.sendAndAwait({ kind: 'answer', requestId: 'any', answers: [['x']] });
      expect(answer.kind).toBe('nack');
      expect((await tab.sendAndAwait({ kind: 'command', name: 'stop' })).kind).toBe('ack');
      await eventually(() => ledger.entries().slice(mark).some((entry) => entry.kind === 'signal'), { what: 'the run to be signalled' });
      await first;
      // The run is over and the session idle. A user's Stop reads as cancelled, as it does on a serve: the
      // signal exit is the Stop, not a failure, so no error row is shown. (Read from this run's live frames:
      // the attach history already holds earlier turns' finished summaries.)
      const live = () => stream.frames.slice(from).filter((frame) => frame.kind === 'message').map((frame) => frame.message);
      const own = await eventually(() => live().find((message) => message.type === 'user-message' && message.text === '[[hold:private-stop]] a long run'),
        { what: 'the stopped run\'s own prompt row' });
      const ended = await eventually(() => live().find((message) => message.type === 'run-summary' && message.turnId === own.turnId
        && message.status !== 'running'), { what: 'the stopped run to end' });
      await eventually(() => live().some((message) => message.type === 'status' && message.status === 'idle'), { what: 'the session to be idle' });
      expect(ended.status).toBe('cancelled');
      expect(stream.messages().some((message) => message.type === 'error')).toBe(false);
      expect(live().some((message) => message.type === 'notice' && message.semantic?.kind === 'interruption'
        && message.semantic?.reason === 'user' && message.semantic?.turnId === ended.turnId)).toBe(true);
      expect(spawns(mark).length).toBe(1);
      // The session is usable again.
      expect((await stream.sendAndAwait({ kind: 'prompt', text: 'after stop' })).kind).toBe('ack');
      stream.close();
      tab.close();
    });
  });

  test('a binary upgrade refuses private Resume and export, keeps history read-only, and hides migrated V1 rows', async () => {
    const id = 'ses_generation_guard';
    seed(id, 'Generation guard');
    seed('ses_generation_read_only', 'Read-only history');
    await row(id);
    // Keep a Resume connection open across the install to exercise dispatch-time revalidation.
    const resumed = await client.attach('opencode', id, { mode: 'resume' });
    await resumed.waitForKind('session');
    const config = cli.readConfig<FakeOpencodeCliConfig>();
    // The banner the installed OpenCode 2.1.4 binary prints, v prefix included (a bare `2.1.4` hid
    // that released brokers parsed it as unknown and kept the V1 path).
    cli.writeConfig({ ...config, version: '2.1.4', versionOutput: 'opencode v2.1.4\n' });
    const stamp = new Date(Math.max(Date.now(), statSync(cli.path).mtimeMs + 1));
    utimesSync(cli.path, stamp, stamp);
    const mark = ledger.mark();
    const before = treeSnapshot(store.dataDir);
    const main = await client.waitForSession((candidate) => candidate.id === 'ses_generation_read_only' && candidate.control?.drive?.supported === false);
    expect(main.control.drive).toMatchObject({ supported: false, state: 'observing', reason: expect.stringContaining('read-only') });
    const refusedPrompt = await resumed.sendAndAwait({ kind: 'prompt', text: 'must never run V2' });
    expect(refusedPrompt.kind).toBe('nack');
    expect(refusedPrompt.message).toContain('read-only');
    const refusedResume = await client.attach('opencode', ids.main, { mode: 'resume', reason: 'takeover' });
    expect(await refusedResume.waitForKind('attach-conflict')).toMatchObject({ code: 'DRIVE_NATIVE_SESSION_UNRESUMABLE' });
    const history = await refusedResume.waitForKind('history');
    expect((history.messages as any[]).some((message) => textOf(message) === 'seeded answer 1')).toBe(true);
    const route = `/api/sessions/opencode/${ids.main}/export`;
    const preflight = await client.post(`${route}/preflight`);
    expect(preflight.status).toBe(200);
    const exported = await client.post(route, { nonce: preflight.body.nonce });
    expect(exported.status).toBe(502);
    expect(exported.body.code).toBe('EXPORT_FAILED');
    expect(treeSnapshot(store.dataDir)).toEqual(before);
    expect(ledger.entries().slice(mark).filter((entry) => entry.kind !== 'version-probe')).toEqual([]);
    // Every version probe the broker ran, before and after the upgrade, disabled OpenCode's in-place updater.
    const probes = ledger.entries().filter((entry) => entry.kind === 'version-probe');
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.map((entry) => entry.autoUpdateDisabled)).toEqual(probes.map(() => '1'));
    resumed.close();
    refusedResume.close();

    // This also proves that a migrated DB suppresses the legacy JSON fallback.
    const db = new Database(join(store.dataDir, 'opencode.db'));
    try { db.exec('create table session_v2 (id text primary key)'); } finally { db.close(); }
    await eventually(async () => !(await client.sessions({ refresh: true })).some((candidate) => candidate.id === 'ses_generation_read_only'), { what: 'a migrated V1 store row to leave discovery' });
    // Earlier scenarios leave attention-retained Observe owners in memory. A fresh broker proves
    // the migrated store supplies no rows, independently of those pre-existing open owners.
    client.closeAll();
    await broker.restart();
    client = broker.client();
    expect((await client.sessions({ refresh: true })).filter((candidate) => candidate.tool === 'opencode')).toEqual([]);
  });
});
