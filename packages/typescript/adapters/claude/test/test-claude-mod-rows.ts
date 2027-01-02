/**
 * The mod's effect on the Claude adapter, OFFLINE — no real claude, no model cost.
 *
 * Four things are decided here and nowhere else, so all four are pinned:
 *
 *   1. A FRESH registration makes the row `live`; a stale, dead, or absent one leaves it
 *      `observe`. Advertising `live` on a registration whose poll chain stopped would send the
 *      app's prompts into a queue nothing drains.
 *   2. Take over over a live registration is REFUSED as an ownership conflict. The terminal is
 *      the writer and the mod is already our channel; a second Claude on one transcript forks its
 *      history.
 *   3. A live attach WRITES THROUGH THE MOD. Every mutation becomes one queued command; nothing
 *      spawns, and a refusal is said out loud instead of dropping what the user typed.
 *   4. A transcript row the MOD inserted renders as steering, and a transcript type the adapter
 *      does not know is reported once. Both are about not lying to the person looking at the app.
 *
 * Env is set before the dynamic import: the default store and the launch binary are resolved at
 * module load. Same harness shape as `test-claude-takeover.ts`.
 *
 *   bun run packages/typescript/adapters/claude/test/test-claude-mod-rows.ts
 */
export {};
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeModConnection } from '../src/mod-connection.ts';

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// Own temp root per invocation. 'bun run check --repeat N' overlaps repetitions of the same task,
// so a fixed name let a sibling repetition wipe this fixture out from under a running one.
const ROOT = mkdtempSync(join(tmpdir(), 'ca-claude-mod-rows-'));

const configDir = join(ROOT, 'claude-config');
const fakeBin = join(ROOT, 'fake-claude');
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.COSYNCING_CLAUDE_BIN = fakeBin;
process.env.COSYNCING_CLAUDE_WRAPPER_DIR = join(ROOT, 'no-wrappers');

const workspace = join(ROOT, 'workspace');
const slugDir = join(configDir, 'projects', '-test-mod-rows');
mkdirSync(workspace, { recursive: true });
mkdirSync(slugDir, { recursive: true });
mkdirSync(join(ROOT, 'no-wrappers'), { recursive: true });
const BUSY = '44444444-4444-4444-8444-444444444444';
writeFileSync(fakeBin, `#!/usr/bin/env bash\nprintf '%s\\n' '[{"sessionId":"${BUSY}","status":"busy"}]'\n`);
chmodSync(fakeBin, 0o755);

const UUID = '11111111-1111-4111-8111-111111111111';
const transcriptPath = join(slugDir, `${UUID}.jsonl`);
const enc = (p: string): string => Buffer.from(p, 'utf8').toString('base64url');

function line(row: Record<string, unknown>): string {
  return JSON.stringify(row);
}

writeFileSync(
  transcriptPath,
  [
    line({ type: 'user', uuid: 'u1', cwd: workspace, timestamp: '2026-10-04T09:00:00.000Z', sessionId: UUID, version: '2.1.289', message: { role: 'user', content: 'first prompt' } }),
    line({ type: 'assistant', uuid: 'a1', sessionId: UUID, version: '2.1.289', timestamp: '2026-10-04T09:00:05.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }),
  ].join('\n') + '\n',
);

const {
  ClaudeAdapter,
  mapLine,
  mapTranscript,
  CLAUDE_KNOWN_LINE_TYPES,
} = await import('../src/implementation.ts');
const { CLAUDE_MOD_COMMAND_REFUSAL, CLAUDE_MOD_LIVE_CONFLICT } = await import('../src/mod-presence.ts');
const { isOwnershipConflictError } = await import('@cosyncing/adapter-api');

// ── the injected registry ────────────────────────────────────────────────────
type ModState = { live: boolean; present: boolean; reasons: string[] };
const registry = new Map<string, ModState>();
const sent: { sessionId: string; command: { requestId: string; op: string; text?: string } }[] = [];
let refuseNext = false;
/** Refuse the next send with a specific code, so the words each refusal produces are pinned. */
let refuseWith: string | undefined;

function fresh(sessionId: string): void {
  registry.set(sessionId, { live: true, present: true, reasons: [] });
}
function stale(sessionId: string): void {
  registry.set(sessionId, { live: false, present: true, reasons: ['stale'] });
}

const bridge = {
  status: (sessionId: string) => registry.get(sessionId),
  send: (sessionId: string, command: { requestId: string; op: string; text?: string; queuedAt: number }) => {
    sent.push({ sessionId, command });
    if (refuseWith !== undefined) return { ok: false, code: refuseWith };
    return refuseNext ? { ok: false, code: 'queue_full' } : { ok: true };
  },
  steeringEnabled: () => true,
};

const withBridge = new ClaudeAdapter({ modBridge: bridge });
const withoutBridge = new ClaudeAdapter();

// ── 1. capabilities follow the bridge, not a wish ────────────────────────────
check(
  'a wired bridge advertises live',
  withBridge.capabilities.attachModes.includes('live') && withBridge.capabilities.supportsLiveAttach === true,
  JSON.stringify(withBridge.capabilities.attachModes),
);
check(
  'no bridge means no live advertised',
  !withoutBridge.capabilities.attachModes.includes('live') && withoutBridge.capabilities.supportsLiveAttach === false,
  JSON.stringify(withoutBridge.capabilities.attachModes),
);

// ── 2. the row reads live only on a fresh registration ───────────────────────
const bareRow = (await withoutBridge.discoverSessions()).find((row) => row.id === enc(transcriptPath));
check('an adapter with no bridge reads observe', bareRow?.attachMode === 'observe', String(bareRow?.attachMode));

const staleRow = (await withBridge.discoverSessions()).find((row) => row.id === enc(transcriptPath));
check('an unregistered session reads observe', staleRow?.attachMode === 'observe', String(staleRow?.attachMode));

stale(UUID);
const agedRow = (await withBridge.discoverSessions()).find((row) => row.id === enc(transcriptPath));
check(
  'a stale registration reads observe, not live',
  agedRow?.attachMode === 'observe' && agedRow.control?.terminalSync?.active !== true,
  `${agedRow?.attachMode} active=${String(agedRow?.control?.terminalSync?.active)}`,
);

fresh(UUID);
const liveRoster = await withBridge.discoverSessions();
const liveRow = liveRoster.find((row) => row.id === enc(transcriptPath));
check('a fresh registration reads live', liveRow?.attachMode === 'live', String(liveRow?.attachMode));
check(
  'a live row reports true sync active and full input',
  liveRow?.control?.terminalSync?.active === true
    && liveRow.control.terminalSync.supported === true
    && liveRow.control.terminalSync.input === 'full',
  JSON.stringify(liveRow?.control?.terminalSync),
);
check(
  'a live row offers no Take over',
  liveRow?.control?.drive?.supported === false && liveRow.control.drive.state === 'unavailable',
  JSON.stringify(liveRow?.control?.drive),
);
// No join command on a row that is already shared, and this is the check that keeps it that way.
// A client not itself in the sync offers `terminalSync.command` verbatim as its Join action, which
// for an older app means `claude --resume <uuid>` on a session whose terminal is already open and
// whose session the first mod now claims: a forked transcript, then a refusal. The tip the command
// used to feed renders from `label` and `note`.
check(
  'a live row offers no join command',
  liveRow?.control?.terminalSync?.command === undefined,
  String(liveRow?.control?.terminalSync?.command),
);
check(
  'and the sync tip still has its own words',
  liveRow?.control?.terminalSync?.label === 'Synced with your terminal'
    && String(liveRow.control.terminalSync.note).includes('mod'),
  JSON.stringify(liveRow?.control?.terminalSync),
);
await withBridge.discoverSessions();

// ── 3. Take over over a fresh registration is refused ────────────────────────
let refusal: unknown = null;
try {
  await withBridge.attach(enc(transcriptPath), 'resume');
} catch (error) {
  refusal = error;
}
check('take over over a live mod throws', refusal !== null && isOwnershipConflictError(refusal), String((refusal as Error)?.name));
check(
  'the refusal carries the ownership conflict category',
  (refusal as { conflict?: string } | null)?.conflict === CLAUDE_MOD_LIVE_CONFLICT,
  String((refusal as { conflict?: string } | null)?.conflict),
);

// …and only over a live one: the same adapter refuses nothing else, so Take over still works.
stale(UUID);
const resumed = await withBridge.attach(enc(transcriptPath), 'resume').catch((error: Error) => error);
check(
  'a stale registration does not refuse Take over',
  !(resumed instanceof Error) || resumed.name !== 'OwnershipConflictError',
  resumed instanceof Error ? resumed.message.slice(0, 80) : 'attached',
);
registry.delete(UUID);

// ── 4. a live attach writes through the mod, and says so when it cannot ──────
fresh(UUID);
const live = await withBridge.attach(enc(transcriptPath), 'live');
check('a live attach reports live', live.info.attachMode === 'live', String(live.info.attachMode));
await live.sendPrompt({ text: 'do the thing' } as never);
check('a prompt becomes one prompt command', sent.length === 1 && sent[0]?.command.op === 'prompt', JSON.stringify(sent));
check('the command carries the text and the session', sent[0]?.command.text === 'do the thing' && sent[0]?.sessionId === UUID, JSON.stringify(sent[0]));

live.info.status = 'working';
await live.sendPrompt({ text: 'and also this', clientMessageId: 'send-2' } as never);
check(
  'a prompt typed mid-turn becomes steering',
  sent[1]?.command.op === 'steer',
  JSON.stringify(sent[1]?.command),
);
const steerEvents: { key?: string; clientKey?: string }[] = [];
const unsubscribe = live.subscribe((m) => {
  if (m.type === 'event' && m.name === 'steering.message') steerEvents.push(m.payload as { key?: string; clientKey?: string });
});
const modSeat = live as ClaudeModConnection;
const emitSteer = (key: string) => (modSeat as any).fanContent({
  type: 'event', name: 'steering.message', payload: { text: 'and also this', key, source: 'cosyncing-claude' },
});
modSeat.noteSteerAppend(sent[1]!.command.requestId, 'row-2');
check('a receipt alone creates no transcript event', steerEvents.length === 0);
emitSteer('row-2');
check('a receipt binds the confirmed row to its client', steerEvents[0]?.clientKey === 'send-2');
await live.sendPrompt({ text: 'and also this', clientMessageId: 'send-3' } as never);
emitSteer('row-3');
modSeat.noteSteerAppend(sent.at(-1)!.command.requestId, 'row-3');
check('a late receipt restates the exact row even for identical prompts',
  steerEvents[1]?.key === 'row-3' && !steerEvents[1].clientKey
    && steerEvents[2]?.key === 'row-3' && steerEvents[2].clientKey === 'send-3');
unsubscribe();

// A message Claude is still holding is a waiting row, and the same receipt names it.
const rows: { type: string; key?: string; clientKey?: string }[] = [];
const stopRows = live.subscribe((m) => { if (m.type === 'user-message') rows.push(m); });
await live.sendPrompt({ text: 'held words', clientMessageId: 'send-4' } as never);
const heldRow = { type: 'user-message', key: 'note:row-4', text: 'held words', sentAt: Date.now() };
(modSeat as any).fanContent({ ...heldRow, queued: true });
modSeat.noteSteerAppend(sent.at(-1)!.command.requestId, 'row-4');
(modSeat as any).fanContent({ ...heldRow, steeringId: 'row-4' });
check('a held message keeps its client through the receipt and the delivery',
  rows.map((row) => row.clientKey).join() === ',send-4,send-4', JSON.stringify(rows));

// An ordinary prompt has no receipt. It is matched by its words, but only to a row written after it.
live.info.status = 'idle';
rows.length = 0;
const beforeSend = Date.now() - 60_000;
await live.sendPrompt({ text: 'run it again', clientMessageId: 'send-5' } as never);
await live.sendPrompt({ text: 'run it again', clientMessageId: 'send-6' } as never);
const promptRow = (key: string, sentAt: number, extra = {}) => (modSeat as any).fanContent({ type: 'user-message', key, text: 'run it again', sentAt, ...extra });
promptRow('older', beforeSend);
promptRow('first', Date.now() + 5, { queued: true });
promptRow('second', Date.now() + 6);
promptRow('first', Date.now() + 5);
promptRow('typed-in-the-terminal', Date.now() + 7);
check('synced prompts carry the id of the exact send, in order, and nothing else does',
  rows.map((row) => `${row.key}=${row.clientKey ?? ''}`).join()
    === 'older=,first=send-5,second=send-6,first=send-5,typed-in-the-terminal=', JSON.stringify(rows));
stopRows();

// The broker acknowledges whatever returns, so a send that did not go out has to throw: the app then
// keeps the message and its files instead of showing them as sent.
const refusalOf = (sending: Promise<void>) => sending.then(() => '', (error: Error) => error.message);
const seen: { type?: string; name?: string; message?: string }[] = [];
live.subscribe((m: { type?: string; name?: string; message?: string }) => seen.push(m));
refuseNext = true;
const notQueued = await refusalOf(live.sendPrompt({ text: 'this will not land' } as never));
check('a refused message is refused to the app, with the reason', /everything cosyncing can queue/.test(notQueued), notQueued);
refuseNext = false;

// Files: the terminal's Claude reads them by path, also when the message has no words.
const inbox = join(workspace, '.cosyncing', 'inbox');
mkdirSync(inbox, { recursive: true });
const shot = { name: 'shot.png', mimeType: 'image/png', data: '', brokerPath: join(inbox, 'shot.png') };
writeFileSync(shot.brokerPath, 'png');
await live.sendPrompt({ text: '', files: [shot], clientMessageId: 'send-7' } as never);
check('a file without words reaches the terminal', sent.at(-1)?.command.op === 'prompt'
  && String(sent.at(-1)?.command.text).endsWith(`- shot.png (image/png) -> \`${shot.brokerPath}\``), JSON.stringify(sent.at(-1)));
live.info.status = 'working';
await live.sendPrompt({ text: 'look at this', files: [shot], clientMessageId: 'send-8' } as never);
check('a file sent mid-turn goes with its words', sent.at(-1)?.command.op === 'steer'
  && /^look at this\n\nAttached file/.test(String(sent.at(-1)?.command.text)), JSON.stringify(sent.at(-1)));
live.info.status = 'idle';
const beforeForeign = sent.length;
const foreign = await refusalOf(live.sendPrompt({ text: 'and this', files: [{ ...shot, brokerPath: transcriptPath }] } as never));
check('a file from outside the inbox is refused, words and all', /untrusted/.test(foreign) && sent.length === beforeForeign, foreign);


let stopped = 0;
const commands = await live.listCommands?.();
check('a live row advertises exactly the stop action', commands?.length === 1 && commands[0]?.name === 'stop', JSON.stringify(commands));
await live.runCommand?.('stop');
stopped = sent.filter((entry) => entry.command.op === 'abort').length;
check('the stop action becomes one abort command', stopped === 1, String(stopped));

// The refusals a user can act on are said in their own terms. A Stop with nothing running is not
// a malfunction, and a raw `no_active_turn` on the screen explains nothing to anyone who has not
// read the protocol.
const refusalWords: Record<string, string> = {};
for (const code of ['no_active_turn', 'stale_registration', 'queue_full', 'no_registration', 'anything_else']) {
  seen.length = 0;
  refuseWith = code;
  await live.runCommand?.('stop');
  refusalWords[code] = String(seen.find((m) => m.type === 'error')?.message ?? '');
}
refuseWith = undefined;
check(
  'Stop with nothing running says so in plain words',
  /Nothing is running in that terminal right now/.test(refusalWords.no_active_turn ?? ''),
  refusalWords.no_active_turn ?? '',
);
check(
  'a mod that has gone quiet says so too',
  /stopped reporting/.test(refusalWords.stale_registration ?? ''),
  refusalWords.stale_registration ?? '',
);
check(
  'and an unrecognised code keeps the honest generic sentence',
  refusalWords.anything_else === CLAUDE_MOD_COMMAND_REFUSAL,
  refusalWords.anything_else ?? '',
);


const beforeClose = sent.length;
const empty = await refusalOf(live.sendPrompt({ text: '   ' } as never));
check('an empty prompt queues nothing and is not reported as sent', sent.length === beforeClose && empty !== '', String(sent.length));
await live.close();

// A live attach with nothing behind it fails OPEN to observe, rather than queueing into a hole.
registry.delete(UUID);
const demoted = await withBridge.attach(enc(transcriptPath), 'live');
check(
  'a live attach with no fresh registration falls back to observe',
  demoted.info.attachMode === 'observe' && demoted.info.control?.terminalSync?.active !== true,
  `${demoted.info.attachMode} active=${String(demoted.info.control?.terminalSync?.active)}`,
);
await demoted.close();

// ── 4b. a mod that dies mid-attach stops the row reading Synced ───────────────
//
// The finding: an attach's control was decided once. A terminal that closes writes no transcript
// line, so neither the tail nor the watcher ever fires for it, and the row kept saying "Synced
// with your terminal" over a terminal that had shut down -- with a composer whose prompts were
// refused, and a Take over refused on the grounds that a mod was sharing the session. These drive
// the ONE path production has: attach live, then let a discovery pass find the registration gone.

fresh(UUID);
const dying = await withBridge.attach(enc(transcriptPath), 'live');
const frames: Record<string, unknown>[] = [];
dying.subscribe((m: Record<string, unknown>) => frames.push(m));
check('the attach starts synced', dying.info.attachMode === 'live' && dying.info.control?.terminalSync?.active === true,
  String(dying.info.attachMode));

// The terminal dies: the poll chain stops, and the registry calls the row stale. No transcript
// line is written by any of this, which is the whole problem.
stale(UUID);
await withBridge.discoverSessions();
check('a discovery pass that finds the registration gone demotes the attached row',
  dying.info.attachMode === 'observe' && dying.info.control?.terminalSync?.active === false,
  `${dying.info.attachMode} active=${String(dying.info.control?.terminalSync?.active)}`);
check('the demoted row stops claiming an active sync but keeps its attach',
  dying.info.control?.terminalSync?.supported === true && dying.info.control?.terminalSync?.syncAvailable === true,
  JSON.stringify(dying.info.control?.terminalSync));
check('the demoted row offers a takeover, because there is no longer a mod to collide with',
  dying.info.control?.drive?.supported === false && dying.info.control?.drive?.takeoverAvailable === true,
  JSON.stringify(dying.info.control?.drive));
check('the demotion is broadcast, not merely stored',
  frames.some((f) => f.type === 'metadata-update' && f.key === 'sessionInfo'),
  JSON.stringify(frames.map((f) => f.type)));
// CX2: a terminal closing is the ordinary end of a sync, not a failure. The restated control is
// what the row shows; an error row on every normal exit said something had gone wrong and that
// "nothing was sent" when nothing was being sent.
check('CX2: the demotion adds no error row: the restated control says it',
  !frames.some((f) => f.type === 'error'), JSON.stringify(frames.filter((f) => f.type === 'error')));

// A prompt sent after the loss must not be accepted and then vanish.
const sentBefore = sent.length;
const refused = await refusalOf(dying.sendPrompt({ text: 'is anyone there' } as never));
check('a prompt after the mod is gone queues nothing', sent.length === sentBefore, String(sent.length - sentBefore));
check('and it says so, rather than reporting a send', refused.includes('read-only'), refused.slice(0, 60));

// And the way back is the mod coming back -- not a manual repair.
fresh(UUID);
await withBridge.discoverSessions();
check('a mod that re-registers restores the synced row',
  dying.info.attachMode === 'live' && dying.info.control?.terminalSync?.active === true,
  `${dying.info.attachMode} active=${String(dying.info.control?.terminalSync?.active)}`);
const sentAfter = sent.length;
await dying.sendPrompt({ text: 'back again' } as never);
check('writes flow again once the registration is fresh', sent.length === sentAfter + 1, String(sent.length - sentAfter));
await dying.close();

// A closed connection stops being restated: the adapter must not hold it alive by its map.
const afterClose = dying.info.attachMode;
stale(UUID);
await withBridge.discoverSessions();
check('a closed connection is not re-written', dying.info.attachMode === afterClose, dying.info.attachMode);
fresh(UUID);

// ── 4c. a plain attach of a synced session is a seat in the sync ─────────────
//
// QR3: a tab opened without asking for a mode -- a resident or background one -- used to get a
// read-only mirror that nevertheless carried the synced control: a composer whose prompts it
// refused, and no way for a card the mod raised to reach it. A question asked while it was the only
// tab open was never answerable from the app. It is a seat now, one no permission is held for.
{
  const openQuestion = {
    requestId: 'toolu_open_q',
    kind: 'question' as const,
    toolName: 'AskUserQuestion',
    questions: [{ question: 'Which colour?', header: 'Colour', multiple: false, options: [{ label: 'Amber' }, { label: 'Teal' }] }],
  };
  let open: { generation: number; cards: (typeof openQuestion)[] } | undefined = { generation: 4, cards: [openQuestion] };
  const seats = new ClaudeAdapter({ modBridge: { ...bridge, openCards: (sessionId: string) => (sessionId === UUID ? open : undefined) } });
  stale(UUID);
  const mirror = await seats.attach(enc(transcriptPath));
  check('QR3: a plain attach of a session whose mod is not live is still a read-only mirror',
    typeof (mirror as Partial<ClaudeModConnection>).ingestRequest !== 'function' && mirror.info.attachMode === 'observe', mirror.info.attachMode);
  await mirror.close();

  fresh(UUID);
  const plain = await seats.attach(enc(transcriptPath)) as ClaudeModConnection;
  check('QR3: a plain attach of a synced session is a seat that draws the mod\'s cards, and takes no holds',
    typeof plain.ingestRequest === 'function' && plain.takesHolds === false, `takesHolds=${String(plain.takesHolds)}`);
  check('QR3: it keeps observe as its attach mode, so the Hub never joins it to a live seat', plain.info.attachMode === 'observe', plain.info.attachMode);
  check('QR3: and carries the synced control with full input',
    plain.info.control?.terminalSync?.active === true && plain.info.control.terminalSync.input === 'full', JSON.stringify(plain.info.control?.terminalSync));
  const openNow = () => plain.getPending().filter((m) => m.type === 'question-request') as unknown as { requestId: string; readOnly?: boolean }[];
  check('QR3: it is handed the question the broker is still holding open, answerable',
    openNow().length === 1 && openNow()[0]?.requestId === 'toolu_open_q' && openNow()[0]?.readOnly !== true, JSON.stringify(openNow()));
  check('QR3: once, however often it is asked', openNow().length === 1, JSON.stringify(openNow()));
  open = undefined;
  check('QR3: a broker with nothing open hands it nothing new, and takes nothing away', openNow().length === 1, JSON.stringify(openNow()));

  const sentBeforePlain = sent.length;
  await plain.sendPrompt({ text: 'from the plain tab' } as never);
  check('QR3: a prompt from the plain seat goes to the terminal, as a live seat\'s does',
    sent.length === sentBeforePlain + 1 && sent.at(-1)?.command.op === 'prompt' && sent.at(-1)?.command.text === 'from the plain tab' && sent.at(-1)?.sessionId === UUID,
    JSON.stringify(sent.at(-1)));

  // A question the app could not answer is drawn read-only. Only the broker saying that Claude's own
  // picker answered it closes it with an answer.
  const settledFrames: Record<string, unknown>[] = [];
  plain.subscribe((m: Record<string, unknown>) => { if (m.type === 'question-resolved') settledFrames.push(m); });
  plain.ingestRequest({ requestId: 'toolu_ro_q', kind: 'question', toolName: 'AskUserQuestion', questions: openQuestion.questions, readOnly: true, answerInTerminal: true });
  await plain.answerQuestion('toolu_ro_q', [['Amber']]);
  await plain.answerQuestion('toolu_ro_q', [['Amber']], { decidedBy: 'app' });
  check('QR2: a read-only question takes no answer from a seat', settledFrames.length === 0, JSON.stringify(settledFrames));
  await plain.answerQuestion('toolu_ro_q', [['Teal']], { decidedBy: 'band' });
  check('QR2: it closes with the answer Claude\'s picker took, saying the terminal gave it',
    settledFrames.length === 1 && settledFrames[0]?.decidedBy === 'band' && JSON.stringify(settledFrames[0]?.answers) === JSON.stringify([['Teal']]),
    JSON.stringify(settledFrames));

  // Both seats of one session are restated when the mod goes and comes back, each keeping its kind.
  const coWriter = await seats.attach(enc(transcriptPath), 'live') as ClaudeModConnection;
  check('QR3: a live attach beside it is a live seat, the one a permission is held for',
    coWriter.info.attachMode === 'live' && coWriter.takesHolds === true, `${coWriter.info.attachMode} takesHolds=${String(coWriter.takesHolds)}`);
  stale(UUID);
  await seats.discoverSessions();
  check('QR3: a mod that stops reporting demotes both seats',
    plain.info.control?.terminalSync?.active === false && coWriter.info.control?.terminalSync?.active === false && coWriter.info.attachMode === 'observe',
    `${String(plain.info.control?.terminalSync?.active)} ${String(coWriter.info.control?.terminalSync?.active)} ${coWriter.info.attachMode}`);
  fresh(UUID);
  await seats.discoverSessions();
  check('QR3: and its return restores both, the plain seat still observe and the live one live',
    plain.info.control?.terminalSync?.active === true && plain.info.attachMode === 'observe'
      && coWriter.info.control?.terminalSync?.active === true && coWriter.info.attachMode === 'live',
    `${plain.info.attachMode} ${coWriter.info.attachMode}`);
  // Closing one seat leaves the other restated: the adapter keeps a set per session, not one seat.
  await plain.close();
  stale(UUID);
  await seats.discoverSessions();
  check('QR3: closing one seat leaves the other one followed', coWriter.info.control?.terminalSync?.active === false,
    String(coWriter.info.control?.terminalSync?.active));
  await coWriter.close();
  fresh(UUID);
}

// ── 5. the row the mod inserted is steering; every other isMeta row is not ───
const callMeta = new Map();
const mapped: Record<string, unknown>[] = [];
const steerRow = {
  type: 'user',
  isMeta: true,
  uuid: 'steer-1',
  timestamp: '2026-10-04T09:05:00.000Z',
  origin: { kind: 'plugin', name: 'cosyncing-claude' },
  message: { role: 'user', content: [{ type: 'text', text: 'use the other approach' }] },
};
mapped.push(...(mapLine(steerRow, callMeta, new Set()) as Record<string, unknown>[]));
check('the mod’s row maps to one message', mapped.length === 1, JSON.stringify(mapped).slice(0, 160));
check('the mod’s row is a named steering event', mapped[0]?.type === 'event' && mapped[0]?.name === 'steering.message', JSON.stringify(mapped[0]));
check(
  'the steering event carries the text and who sent it',
  (mapped[0]?.payload as { text?: string; source?: string })?.text === 'use the other approach'
    && (mapped[0]?.payload as { source?: string })?.source === 'cosyncing-claude',
  JSON.stringify(mapped[0]?.payload),
);

const foreignMeta = mapLine(
  { type: 'user', isMeta: true, uuid: 'x1', message: { role: 'user', content: 'a system-injected string' } },
  callMeta, new Set(),
) as Record<string, unknown>[];
check('a foreign isMeta string row is still skipped', foreignMeta.length === 0, JSON.stringify(foreignMeta));

const sameShapeOtherPlugin = mapLine(
  {
    type: 'user', isMeta: true, uuid: 'x2',
    origin: { kind: 'plugin', name: 'some-other-mod' },
    message: { role: 'user', content: [{ type: 'text', text: 'not ours' }] },
  },
  callMeta, new Set(),
) as Record<string, unknown>[];
check(
  'another plugin’s isMeta row is not claimed as steering',
  !sameShapeOtherPlugin.some((m) => m.name === 'steering.message'),
  JSON.stringify(sameShapeOtherPlugin).slice(0, 120),
);

// ── 5b. the same append as Claude records it from 2.1.330: an attachment, not a user row ──────
const noteRow = (extra: Record<string, unknown>, uuid = 'note-line', timestamp = '2026-12-26T05:24:37.826Z') => ({
  type: 'attachment', uuid, timestamp, isSidechain: false,
  attachment: { type: 'plugin_note', plugin: 'cosyncing-claude', rowUuid: 'note-1', content: ['use the other approach'], sentAs: 'system', ...extra },
});
const mapNotes = (...lines: unknown[]) => mapTranscript(lines as never[]) as Record<string, any>[];
const delivered = mapNotes(noteRow({}));
check(
  'a delivered note is the same steering event, keyed by the row the append named',
  delivered.length === 1 && delivered[0]?.name === 'steering.message'
    && delivered[0]?.payload?.text === 'use the other approach' && delivered[0]?.payload?.key === 'note-1',
  JSON.stringify(delivered),
);
const held = noteRow({ content: [], heldContent: ['use the other approach'], sentAs: undefined }, 'held-line');
const waiting = mapNotes(held);
check(
  'a note Claude is holding is a waiting message, not a missing one',
  waiting.length === 1 && waiting[0]?.type === 'user-message' && waiting[0]?.queued === true
    && waiting[0]?.text === 'use the other approach',
  JSON.stringify(waiting),
);
const settled = mapNotes(held, { type: 'user', uuid: 'next', message: { content: 'next prompt' } }, noteRow({ sentAs: 'beside' }), noteRow({ sentAs: 'beside' }));
const settledRow = settled.at(-1);
check(
  'its delivery takes over that row, once',
  settled.map((m) => m.key).join() === `${waiting[0]?.key},next,${waiting[0]?.key}`
    && settledRow?.queued === undefined && settledRow?.steeringId === 'note-1',
  JSON.stringify(settled),
);
check(
  'another plugin’s note, a subagent’s and an empty one are not shown',
  mapNotes(noteRow({ plugin: 'some-other-mod' }), { ...noteRow({}), isSidechain: true }, noteRow({ content: [] })).length === 0,
);

// ── 6. a type the adapter does not know is reported once, per mapping run ─────
//
// The nine types the 2026-10-05 audit found and this list did not have are known now, and stay
// known: `atis-latch` sits in 137 of the 576 files scanned, so every reopened month-old session
// used to file an inbox item saying cosyncing had lost some of it. The event is for a type NOBODY
// has seen, which is why the probe below uses a name that is not in the corpus at all.
check('cost-state is a known type', CLAUDE_KNOWN_LINE_TYPES.has('cost-state'), '');
const auditedNine = ['agent-setting', 'artifact-autoreact-ledger', 'artifact-comment-monitor', 'atis-latch', 'continued-in', 'file-history-delta', 'frame-link', 'relocated', 'worktree-state'];
const stillUnknown = auditedNine.filter((type) => !CLAUDE_KNOWN_LINE_TYPES.has(type));
check(
  'every type the audit saw is on the known list',
  stillUnknown.length === 0,
  JSON.stringify(stillUnknown),
);
const unseen = 'not-a-line-type-in-the-corpus';
check('the probe type is genuinely unseen', !CLAUDE_KNOWN_LINE_TYPES.has(unseen), unseen);
const unknownTypes = new Set<string>();
const firstReport = mapLine({ type: unseen, value: 1 }, callMeta, new Set(), undefined, undefined, undefined, unknownTypes);
const secondReport = mapLine({ type: unseen, value: 2 }, callMeta, new Set(), undefined, undefined, undefined, unknownTypes);
check(
  'an unknown type is reported once as a named event',
  firstReport.length === 1 && firstReport[0]?.type === 'event' && firstReport[0]?.name === 'transcript.unknown-type',
  JSON.stringify(firstReport),
);
const unknownEvent = firstReport[0]?.type === 'event' ? firstReport[0] : undefined;
check(
  'the event names the type it did not know',
  (unknownEvent?.payload as { lineType?: string } | undefined)?.lineType === unseen,
  JSON.stringify(unknownEvent),
);
check('the second occurrence is silent', secondReport.length === 0, JSON.stringify(secondReport));

const knownSkipped = mapLine({ type: 'mode', mode: 'default' }, callMeta, new Set(), undefined, undefined, undefined, new Set());
check('a known sidecar type is skipped without a report', knownSkipped.length === 0, JSON.stringify(knownSkipped));

// `fork-context-ref` is written only into subagent transcripts, which the adapter maps and the
// first audit never read; it raised an unknown-type report on every subagent replay.
const forkContextRef = mapLine({ type: 'fork-context-ref', parentUuid: 'u1' }, callMeta, new Set(), undefined, undefined, undefined, new Set());
check(
  'a subagent fork-context-ref row is known and skipped without a report',
  CLAUDE_KNOWN_LINE_TYPES.has('fork-context-ref') && forkContextRef.length === 0,
  JSON.stringify(forkContextRef),
);

// Claude Code 2.1.330 resumes from a table naming every record type it writes (read from the build on
// 2026-11-24; 2.1.331's is the same), plus `repl-mode`, `hybrid-organization` and `host-row` handled beside
// it. Each one is a decision here.
const writtenBy2_1_330 = [
  'agent-color', 'agent-name', 'agent-setting', 'ai-title', 'api-request', 'api-request-blob', 'api-request-resumed',
  'api-request-shape', 'artifact-autoreact-ledger', 'artifact-comment-monitor', 'assistant', 'atis-latch', 'attachment',
  'attribution-snapshot', 'bridge-session', 'content-replacement', 'continued-in', 'cost-state', 'custom-title',
  'data-flow-incomplete', 'data-flow-records', 'derived-from', 'dev-mods', 'ended-by-model', 'file-history-delta',
  'file-history-snapshot', 'fork-context-ref', 'frame-link', 'history-suppression', 'isolation-latch', 'last-prompt',
  'memory-mode', 'mode', 'observer-ref', 'permission-mode', 'pr-link', 'progress', 'queue-operation', 'relocated',
  'resume-head-vouch', 'session-owner', 'summary', 'system', 'tag', 'tools-used', 'user', 'worktree-state',
  'repl-mode', 'hybrid-organization', 'host-row',
];
const undecided = writtenBy2_1_330.filter((type) => !CLAUDE_KNOWN_LINE_TYPES.has(type));
check('every record type Claude Code 2.1.330 writes is a decision', undecided.length === 0, JSON.stringify(undecided));
// The account record's shape as the host's transcripts carry it (500 rows); the identifiers are zeroed.
const owner = mapLine(
  { type: 'session-owner', accountUuid: '00000000-0000-4000-8000-000000000000', organizationUuid: '00000000-0000-4000-8000-000000000000', sessionId: '00000000-0000-4000-8000-000000000001' },
  callMeta, new Set(), undefined, undefined, undefined, new Set(),
);
check('a session-owner row maps to nothing at all: its account and organization ids go nowhere', owner.length === 0, JSON.stringify(owner));
// Code Mode, captured on Claude Code 2.1.332 (2026-12-02; the whole `-p` transcript is the mapping corpus
// case `captured-2.1.332-code-mode`). Fields these checks do not read are left out of each line. The
// model's script is a `REPL` call. Each call the script made is written twice: as `host-row` records,
// and as an `isVirtual` assistant/user pair with the `<synthetic>` model, which is the row.
{
  const script = {
    type: 'assistant', uuid: '15505540-5c9c-4422-90f6-9de1fdc644b6', isSidechain: false, madeBy: 'model',
    message: { model: 'claude-opus-5-5', id: 'msg_011Chd22H8TfeDj5ubTBZzLM', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01Fwsc69QFspup6yA1Pt7URo', name: 'REPL', input: { code: 'log(2+2); (await $`ls -la`.text())', description: 'Print 2+2 and list directory files' }, caller: { type: 'direct' } }], stop_reason: 'tool_use', usage: { input_tokens: 2, output_tokens: 96, cache_creation_input_tokens: 15230, cache_read_input_tokens: 0 } },
  };
  const hostRows = [
    { type: 'host-row', ranByToolUseId: 'toolu_01Fwsc69QFspup6yA1Pt7URo', rowUuid: '56ec9462-fbc1-4d81-843f-0b97a7374e26', block: { type: 'tool_use', id: 'toolu_cc_c0909acefb744fb5b4291975b92d23f0', name: 'Bash', input: { command: 'ls -la' } } },
    { type: 'host-row', ranByToolUseId: 'toolu_01Fwsc69QFspup6yA1Pt7URo', rowUuid: 'e03389af-465a-4873-8ef7-a091a7b11110', block: { type: 'tool_result', tool_use_id: 'toolu_cc_c0909acefb744fb5b4291975b92d23f0', content: 'This call finished. Its result was not saved.', is_error: false } },
  ];
  const virtualCall = {
    type: 'assistant', uuid: '56ec9462-fbc1-4d81-843f-0b97a7374e26', isVirtual: true, isSidechain: false, ranByToolUseId: 'toolu_01Fwsc69QFspup6yA1Pt7URo', madeBy: 'other',
    message: { model: '<synthetic>', id: '2b069ac2-9927-4055-8a51-47b9fcb9a972', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_cc_c0909acefb744fb5b4291975b92d23f0', name: 'Bash', input: { command: 'ls -la' } }], stop_reason: 'stop_sequence', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  };
  // The same build's interactive Code Mode wrote its script call with no description.
  const interactiveScript = {
    type: 'assistant', uuid: '03e6900b-5993-43f7-a7a3-d5aba328e501', isSidechain: false, madeBy: 'model',
    message: { model: 'claude-opus-5-5', id: 'msg_011Chd2GPnSupX5L7G53b37x', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01CNi63y6n5s1zcUwrtAUKXy', name: 'REPL', input: { code: 'log(2+2); (await $`ls -a`).stdout' }, caller: { type: 'direct' } }], stop_reason: 'tool_use', usage: { input_tokens: 2, output_tokens: 65, cache_creation_input_tokens: 8459, cache_read_input_tokens: 14365 } },
  };

  const reported = new Set<string>();
  const fromHostRows = hostRows.flatMap((line) => mapLine(line, callMeta, new Set(), undefined, undefined, undefined, reported));
  check('a Code Mode host-row is known and maps to nothing: the virtual pair is the row',
    CLAUDE_KNOWN_LINE_TYPES.has('host-row') && fromHostRows.length === 0 && reported.size === 0,
    JSON.stringify(fromHostRows));

  const scriptCard = mapLine(script, callMeta, new Set()).find((m) => m.type === 'tool-call') as any;
  check('a script call is an execute card titled with the description the model gave it',
    scriptCard?.toolName === 'REPL' && scriptCard.toolClass === 'execute' && scriptCard.title === 'Print 2+2 and list directory files',
    JSON.stringify(scriptCard));
  const plainCard = mapLine(interactiveScript, callMeta, new Set()).find((m) => m.type === 'tool-call') as any;
  check('a script call with no description keeps the tool name and no title',
    plainCard?.toolName === 'REPL' && plainCard.toolClass === 'execute' && !('title' in plainCard),
    JSON.stringify(plainCard));

  const fromVirtual = mapLine(virtualCall, callMeta, new Set());
  check('the call a script made is its own card, and its zero usage is no model call',
    fromVirtual.length === 1 && fromVirtual[0]?.type === 'tool-call' && (fromVirtual[0] as any).toolName === 'Bash'
      && (fromVirtual[0] as any).callId === 'toolu_cc_c0909acefb744fb5b4291975b92d23f0',
    JSON.stringify(fromVirtual));
}

// ── R4-8: one reading of the mod per row per roster tick ─────────────────────
// A reading is not free: the broker's status read sweeps holds, probes the pid and can retire the row.
// A counting bridge is the proof here, because the claim is a count.
{
  const extra = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  for (const id of extra) {
    writeFileSync(
      join(slugDir, `${id}.jsonl`),
      [
        line({ type: 'user', uuid: `u-${id}`, cwd: workspace, timestamp: '2026-10-04T09:10:00.000Z', sessionId: id, version: '2.1.292', message: { role: 'user', content: 'another prompt' } }),
        line({ type: 'assistant', uuid: `a-${id}`, sessionId: id, version: '2.1.292', timestamp: '2026-10-04T09:10:05.000Z', message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }),
      ].join('\n') + '\n',
    );
  }
  const reads = new Map<string, number>();
  /** A session whose terminal dies right after its first reading this tick. */
  let diesAfterFirstRead: string | undefined;
  const counting = new ClaudeAdapter({
    modBridge: {
      status: (sessionId: string) => {
        const count = (reads.get(sessionId) ?? 0) + 1;
        reads.set(sessionId, count);
        if (sessionId === diesAfterFirstRead && count > 1) return { live: false, present: true, reasons: ['pid-dead'] };
        return { live: true, present: true, reasons: [] };
      },
      send: () => ({ ok: true }),
      steeringEnabled: () => true,
    },
  });
  // One session attached live, so the tick's restatement of attachments is inside the count.
  reads.clear();
  const attached = await counting.attach(enc(transcriptPath), 'live');
  check('R4-8 a live attach reads the bridge status once', reads.get(UUID) === 1 && reads.size === 1,
    JSON.stringify(Object.fromEntries(reads)));
  reads.clear();
  const rows = (await counting.discoverSessions()).filter((row) => row.origin !== 'subagent');
  const total = [...reads.values()].reduce((sum, count) => sum + count, 0);
  check('R4-8 a tick over N rows reads the bridge status exactly N times',
    rows.length >= 3 && total === rows.length && [...reads.values()].every((count) => count === 1),
    `${rows.length} rows, ${total} reads: ${JSON.stringify(Object.fromEntries(reads))}`);
  const liveControl = JSON.stringify(rows.find((row) => row.id === enc(transcriptPath))?.control);
  reads.clear();
  diesAfterFirstRead = extra[0];
  const dying = (await counting.discoverSessions()).find((row) => row.id === enc(join(slugDir, `${extra[0]}.jsonl`)));
  check('R4-8 a row whose pid dies between two would-be reads is built from one consistent reading',
    dying?.attachMode === 'live' && JSON.stringify(dying?.control) === liveControl,
    `${dying?.attachMode} ${JSON.stringify(dying?.control)}`);
  await attached.close?.();
}

// ── R4-12: one version comparison for the gate, setup and the smoke ─────────
{
  const { claudeVersionAtLeast, CLAUDE_MOD_MIN_VERSION } = await import('../src/mod-presence.ts');
  check('R4-12 the floor is 2.1.288', CLAUDE_MOD_MIN_VERSION === '2.1.288', CLAUDE_MOD_MIN_VERSION);
  for (const [version, expected] of [
    ['2.1.290', true], ['v2.1.290', true], ['2.1.290 (Claude Code)', true], ['2.1.288', true], ['2.1.287', false],
    ['2.1.290-beta.1', true], ['2.1.288-rc.1', false], ['2.1.1000', true], ['', false], ['Claude Code', false],
  ] as const) {
    check(`R4-12 claudeVersionAtLeast(${JSON.stringify(version)}) is ${expected}`, claudeVersionAtLeast(version) === expected,
      String(claudeVersionAtLeast(version)));
  }
  check('R4-12 a pre-release orders below its release and above an earlier pre-release',
    claudeVersionAtLeast('2.1.290-rc.2', '2.1.290-rc.1') && !claudeVersionAtLeast('2.1.290-rc.1', '2.1.290-rc.2')
      && claudeVersionAtLeast('2.1.290-rc.10', '2.1.290-rc.9') && !claudeVersionAtLeast('2.1.290-rc.1', '2.1.290'));
}

// ── L-2 residual: an Observe attach after a Stop reads the mod's turn end ───────
// A Stop from the app writes no interruption row, so the transcript leaves the stopped turn open. An
// Observe attach made after the Stop never saw the live end, and replayed the turn as running.
{
  const STOPPED = '33333333-3333-4333-8333-333333333333';
  const stoppedPath = join(slugDir, `${STOPPED}.jsonl`);
  const startedAt = Date.parse('2026-10-09T09:00:00.000Z');
  writeFileSync(
    stoppedPath,
    [
      line({ type: 'user', uuid: 'u-stopped', cwd: workspace, timestamp: new Date(startedAt).toISOString(), sessionId: STOPPED, version: '2.1.295', message: { role: 'user', content: 'a long task' } }),
      line({ type: 'assistant', uuid: 'a-stopped', sessionId: STOPPED, version: '2.1.295', timestamp: new Date(startedAt + 2000).toISOString(), message: { id: 'm-stopped', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'Working' }], stop_reason: null, usage: { input_tokens: 3, output_tokens: 5 } } }),
    ].join('\n') + '\n',
  );
  let running = false;
  let endedAt: number | undefined;
  const turnBridge = { ...bridge, turnRunning: () => running, turnEndedAt: () => endedAt };
  const adapter = new ClaudeAdapter({ modBridge: turnBridge });
  const newestRun = async (on: InstanceType<typeof ClaudeAdapter>): Promise<string | undefined> => {
    const conn = await on.attach(enc(stoppedPath));
    const history = await conn.getHistory();
    await conn.close?.();
    const runs = history.filter((m) => m.type === 'run-summary') as { status?: string }[];
    return runs.at(-1)?.status;
  };
  check('L-2 residual: with no turn end from the mod, an Observe attach replays the open turn running',
    await newestRun(adapter) === 'running');
  endedAt = startedAt + 60_000;
  check('L-2 residual: once the mod says the turn ended after it started, an Observe attach replays it ended',
    await newestRun(adapter) === 'cancelled');
  running = true;
  check('L-2 residual: not while the mod says a turn is running', await newestRun(adapter) === 'running');
  running = false;
  endedAt = startedAt - 60_000;
  check('L-2 residual: nor when the end the mod remembers came before the turn started', await newestRun(adapter) === 'running');
  endedAt = startedAt + 60_000;
  check('L-2 residual: an adapter with no mod bridge replays the file as it is', await newestRun(withoutBridge) === 'running');
}

// PR-5: use the real attach path, so seeding cannot be bypassed by a seam's fake adapter.
{
  const { AgentRegistry } = await import('@cosyncing/adapter-api');
  const { Hub } = await import('../../../broker/src/sessions/hub.ts');
  const busyPath = join(slugDir, `${BUSY}.jsonl`);
  writeFileSync(busyPath, line({ type: 'user', uuid: 'u-busy', cwd: workspace,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'still running' } }) + '\n');
  fresh(BUSY);
  // The live CLI says busy, while the mod has not reported this turn's start to the broker.
  const adapter = new ClaudeAdapter({ modBridge: { ...bridge, turnRunning: () => false } });
  const agents = new AgentRegistry();
  agents.register(adapter);
  const hub = new Hub(agents);
  try {
    const mid = await hub.ensure('claude', enc(busyPath), 'live');
    await mid.conn.getHistory();
    check('PR-5 seed: a live attach mid-turn reads Working from transcript and CLI evidence',
      mid.conn.info.status === 'working' && mid.status === 'working', String(mid.status));
    check('PR-5 seed: the roster overlay keeps the attached session Working',
      hub.liveSnapshot().find((row) => row.info.id === enc(busyPath))?.status === 'working');
    // A pending card outranks that seed; opening a second client does not lose the card.
    (mid.conn as ClaudeModConnection).ingestRequest({ requestId: 'pr5-held', kind: 'permission', toolName: 'Write' });
    const joined = await hub.ensure('claude', enc(busyPath), 'live');
    check('PR-5 held: attaching while a card is held reads Needs input', joined.status === 'needs-input');
  } finally {
    await hub.dispose();
  }
  stale(BUSY);
  const fallback = await adapter.attach(enc(busyPath), 'live');
  check('PR-5 fallback seed: a stale mod attach falls back to Observe with Working status',
    fallback.info.attachMode === 'observe' && fallback.info.status === 'working', String(fallback.info.status));
  await fallback.close();

  // The transcript still ends the old turn and the CLI has no busy row, but the mod knows a
  // new turn began. This isolates the turnRunning raise from the transcript/CLI seed above.
  fresh(UUID);
  writeFileSync(transcriptPath, line({ type: 'assistant', uuid: 'a-pr5-ended',
    timestamp: new Date().toISOString(), message: { id: 'msg_pr5_ended', role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } }) + '\n');
  const raised = await new ClaudeAdapter({ modBridge: { ...bridge, turnRunning: () => true } }).attach(enc(transcriptPath), 'live');
  check('PR-5 turnRunning raise: the mod makes an attach Working before the transcript catches up',
    raised.info.status === 'working', String(raised.info.status));
  await raised.close();
}

// ── UM1: Claude's own word that its permission dialog is open ─────────────────
// With no mode on disk after a plan approval, the broker draws a note only once this says a dialog is
// open. The record's shape is the one 2.1.299 writes under `<configDir>/sessions/<pid>.json`.
{
  const { claudePermissionDialogOpen } = await import('../src/implementation.ts');
  const store = join(ROOT, 'dialog-store');
  mkdirSync(join(store, 'projects', '-work'), { recursive: true });
  mkdirSync(join(store, 'sessions'), { recursive: true });
  const transcriptAt = join(store, 'projects', '-work', `${UUID}.jsonl`);
  const recordAt = join(store, 'sessions', '4242.json');
  const record = (fields: Record<string, unknown>): void =>
    writeFileSync(recordAt, JSON.stringify({ pid: 4242, sessionId: UUID, kind: 'interactive', status: 'busy', ...fields }));
  check('UM1 reader: no record is nothing to tell, not a shut dialog', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === undefined);
  record({ status: 'waiting', waitingFor: 'permission prompt' });
  check('UM1 reader: a process waiting on a permission prompt has its dialog open', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === true);
  record({ status: 'waiting', waitingFor: 'input needed' });
  check('UM1 reader: one waiting on a question picker has no permission dialog open', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === false);
  record({ status: 'busy' });
  check('UM1 reader: nor does a busy one, whose call auto mode is settling', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === false);
  record({ sessionId: '22222222-2222-4222-8222-222222222222', status: 'waiting', waitingFor: 'permission prompt' });
  check("UM1 reader: a record of another session, a reused pid's, tells nothing", claudePermissionDialogOpen(transcriptAt, 4242, UUID) === undefined);
  record({ pid: 4243, status: 'waiting', waitingFor: 'permission prompt' });
  check('UM1 reader: nor does one that names another process', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === undefined);
  writeFileSync(recordAt, '{"pid": 4242, "sessionId"');
  check('UM1 reader: nor does one that does not parse', claudePermissionDialogOpen(transcriptAt, 4242, UUID) === undefined);
  record({ status: 'waiting', waitingFor: 'permission prompt' });
  check('UM1 reader: a transcript outside a projects folder has no store to read',
    claudePermissionDialogOpen(join(store, 'loose', `${UUID}.jsonl`), 4242, UUID) === undefined);
  check('UM1 reader: nor does a pid that is not one', claudePermissionDialogOpen(transcriptAt, 0, UUID) === undefined);
}

rmSync(ROOT, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
const { drainClaudeLiveStatusProbes } = await import('../src/implementation.ts');
await drainClaudeLiveStatusProbes();
process.exit(failed ? 1 : 0);
