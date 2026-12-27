/**
 * Claude DRIVEN-PROMPT ownership (physical-pass P1a/P1b/P1c). Zero cost: no `claude`, no model — the
 * child is a stdin-capturing fake and the transcript is a temp file the test appends to.
 *
 * The facts these checks encode were measured, not assumed. A cosyncing-DRIVEN prompt is recorded by
 * the CLI as a CONTENT-LESS `queue-operation` enqueue/dequeue pair and only then as the real user
 * line, so the transcript carries no queued bubble and nothing registers in `queuedSends.pending`.
 * Before this round the user's words existed only in the client's memory between send and delivery —
 * a page reload lost them. So the connection mints the row itself, replays it from getHistory() until
 * the transcript echo claims it, and refuses a send outright when no child was launched.
 *
 *   bun run packages/typescript/adapters/claude/test/test-claude-driven-queue.ts   (exit 0 = all pass)
 */
export {};
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_SUBMITTED_TEXTS_LIMIT, ClaudeResumeConnection, claudeCatalogOptions, claudeModelLabel, resumeArgs } from '../src/index.ts';
import { parseClaudeModels } from '../src/model-catalog.ts';
import type { ClaudeStore } from '../src/index.ts';
import type { AgentMessage, SessionInfo } from '../../../adapter-api/src/index.ts';

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const DIR = mkdtempSync(join(tmpdir(), 'ca-driven-'));
process.env.COSYNCING_HOME = DIR;
const store: ClaudeStore = { configDir: DIR, projectsRoot: join(DIR, 'projects'), bin: 'claude', isDefault: true };
let seq = 0;

type Harness = {
  conn: ClaudeResumeConnection;
  stdin: any[];
  msgs: AgentMessage[];
  path: string;
  um: () => any[];
  append: (o: any) => void;
  drain: () => void;
  history: () => Promise<AgentMessage[]>;
  historyUsers: () => Promise<any[]>;
  /** Answers the fake child gives control requests; unset leaves them unanswered. */
  answerControl?: (request: any) => Record<string, unknown> | undefined;
};

/** A connection on its OWN transcript whose relaunch is stubbed to install a fake child (no spawn).
 *  `installProc: false` models a spawn failure: relaunch returns false and leaves no process.
 *  `preLines` are in the transcript BEFORE the connection subscribes — the echo tail baselines past
 *  them, so only a history replay ever reads them (the attach-after-enqueue case). */
function newConn(installProc = true, preLines: any[] = []): Harness {
  const path = join(DIR, `sess-${++seq}.jsonl`);
  writeFileSync(path, preLines.map((o) => JSON.stringify(o) + '\n').join(''));
  const info: SessionInfo = { id: `sess-${seq}`, tool: 'claude', title: 'd', cwd: DIR, status: 'idle', attachMode: 'resume' };
  const conn = new ClaudeResumeConnection(store, path, info);
  const stdin: any[] = [];
  const answer = (line: any): void => {
    const response = line?.type === 'control_request' ? h.answerControl?.(line.request) : undefined;
    if (response) queueMicrotask(() => (conn as any).handleEvent({ type: 'control_response', response: { ...response, request_id: line.request_id } }));
  };
  const fakeProc = { stdin: { write: (s: string) => { for (const l of String(s).split('\n')) { const t = l.trim(); if (t) try { const line = JSON.parse(t); stdin.push(line); answer(line); } catch {} } return true; }, end: () => {} }, kill: () => {}, killed: false };
  (conn as any).relaunch = (): boolean => {
    if (!installProc) return false; // spawn threw — killProc() already nulled `proc`
    (conn as any).proc = fakeProc;
    return true;
  };
  const msgs: AgentMessage[] = [];
  conn.subscribe((m) => msgs.push(m));
  const um = () => msgs.filter((m: any) => m.type === 'user-message') as any[];
  const h: Harness = {
    conn, stdin, msgs, path, um,
    append: (o: any) => writeFileSync(path, JSON.stringify(o) + '\n', { flag: 'a' }),
    drain: () => (conn as any).drainUserEcho(),
    history: () => conn.getHistory(),
    historyUsers: async () => (await conn.getHistory()).filter((m: any) => m.type === 'user-message') as any[],
  };
  return h;
}

/** The transcript user line the CLI writes when it delivers a driven prompt. */
function userLine(uuid: string, text: string, timestamp = '2026-08-20T10:00:00.000Z'): any {
  return { type: 'user', uuid, timestamp, message: { role: 'user', content: [{ type: 'text', text }] } };
}
const nowIso = () => new Date().toISOString();
/** Let every pending promise continuation run (no timer): what a send would write, it has written. */
const settled = () => new Promise((resolve) => setImmediate(resolve));
const wrote = (h: Harness, text: string) => h.stdin.some((line: any) => line.type === 'user' && JSON.stringify(line).includes(text));
/** Run keys a broker would still hold as running after these messages. */
const openRuns = (msgs: AgentMessage[]): string[] => {
  const open = new Set<string>();
  for (const m of msgs as any[]) if (m.type === 'run-summary') m.status === 'running' ? open.add(m.key) : open.delete(m.key);
  return [...open];
};

async function main(): Promise<void> {
  // ── (a) idle send: one canonical row, one key, replayable, claimed by the echo ───────────────────
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'plain driven prompt' });
    const sent = h.um()[0];
    check('P1a: an idle driven send emits ONE user-message row',
      h.um().length === 1 && sent?.text === 'plain driven prompt' && typeof sent?.sentAt === 'number', JSON.stringify(h.um()));
    check('P1a: the row is app-keyed (no collision with transcript queued:<ts>:<len> keys) and NOT queued',
      String(sent?.key).startsWith('queued:app:') && sent?.queued === undefined, JSON.stringify(sent));
    const before = await h.historyUsers();
    check('P1a: getHistory replays the pending row before delivery (a reload keeps the words)',
      before.length === 1 && before[0].key === sent.key && before[0].text === 'plain driven prompt', JSON.stringify(before));

    h.append(userLine('deliv-1', 'plain driven prompt'));
    h.drain();
    check('P1b: the tail echo re-emits the SAME key (queued styling clears in place)',
      h.um().length === 2 && h.um()[1].key === sent.key && h.um()[1].queued === undefined, JSON.stringify(h.um()));
    const after = await h.historyUsers();
    check('P1a/P1b: after delivery the line appears ONCE in history, under the live key',
      after.length === 1 && after[0].key === sent.key && after[0].turnId === 'deliv-1', JSON.stringify(after));
    await h.conn.close();
  }

  // ── (b) send during a running turn: queued:true, replayable, cleared on delivery ─────────────────
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'first turn' }); // running = true, no result yet
    await h.conn.sendPrompt({ text: 'steered mid-turn' });
    const [first, steered] = h.um();
    check('P1a: a send while a turn runs is flagged queued (and the first one is not)',
      first?.queued === undefined && steered?.queued === true && steered?.text === 'steered mid-turn', JSON.stringify(h.um()));
    const pending = await h.historyUsers();
    check('P1a: getHistory carries the queued row before delivery',
      pending.length === 2 && pending[1].key === steered.key && pending[1].queued === true, JSON.stringify(pending));

    h.append(userLine('deliv-a', 'first turn'));
    h.append(userLine('deliv-b', 'steered mid-turn'));
    h.drain();
    const delivered = h.um().filter((u) => u.key === steered.key);
    check('P1b: the delivered steer re-emits its key WITHOUT the queued flag',
      delivered.length === 2 && delivered[1].queued === undefined, JSON.stringify(delivered));
    const done = await h.historyUsers();
    check('P1a: both rows are retired from the pending tail; the transcript lines carry their keys',
      (h.conn as any).pendingDriven.length === 0
        && done.length === 2
        && done[0].key === first.key && done[1].key === steered.key
        && done.every((u: any) => u.queued === undefined),
      JSON.stringify(done));
    await h.conn.close();
  }

  // ── (b2) a send Claude takes INTO the running turn: delivered by an attachment, never a user line ─
  // Captured on 2.1.307 and 2.1.345 (Drive, sdk-cli): the content-less enqueue is followed by a `remove`
  // with `reason: 'absorbed_mid_turn'` that DOES carry the text, and a `queued_command` attachment whose
  // prompt is text blocks — in either order. No user line follows, so the row used to stay queued for
  // good and the hub held the session for it.
  const absorbedLines = (text: string, id: string) => ({
    remove: { type: 'queue-operation', operation: 'remove', timestamp: nowIso(), content: text, reason: 'absorbed_mid_turn', commandUuid: `cmd-${id}`, deliveryId: `dlv-${id}` },
    attachment: {
      parentUuid: null, isSidechain: false, type: 'attachment', uuid: `att-${id}`, timestamp: nowIso(), renderedRole: 'system', entrypoint: 'sdk-cli',
      attachment: { type: 'queued_command', prompt: [{ type: 'text', text }], source_uuid: `cmd-${id}`, delivery_id: `dlv-${id}`, commandMode: 'prompt', rowSource: 'local', timestamp: nowIso(), hostsOwnTurn: true },
    },
  });
  for (const order of ['remove first (2.1.345)', 'attachment first (2.1.307)'] as const) {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'first turn' });
    const run = (h.msgs as any[]).find((m) => m.type === 'run-summary' && m.status === 'running');
    h.append(userLine('deliv-first', 'first turn', nowIso()));
    h.drain();
    await h.conn.sendPrompt({ text: 'absorbed mid-turn' });
    const queued = h.um().find((u) => u.text === 'absorbed mid-turn')!;
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso() }); // driven: no content
    const { remove, attachment } = absorbedLines('absorbed mid-turn', order.startsWith('remove') ? 'r' : 'a');
    for (const line of order.startsWith('remove') ? [remove, attachment] : [attachment, remove]) h.append(line);
    h.drain();
    const rows = h.um().filter((u) => u.key === queued.key);
    check(`absorbed, ${order}: the attachment re-emits the queued row's key WITHOUT the flag`,
      queued.queued === true && rows.length === 2 && rows[1].queued === undefined && rows[1].text === 'absorbed mid-turn', JSON.stringify(h.um()));
    check(`absorbed, ${order}: the delivery joins the running turn and the connection keeps driving`,
      !!run && rows[1]?.turnId === run.turnId && (h.conn as any).pendingDriven.length === 0 && (h.conn as any).demoted === false,
      JSON.stringify({ run, delivered: rows[1] }));
    const history = await h.history();
    const users = history.filter((m: any) => m.type === 'user-message') as any[];
    check(`absorbed, ${order}: history holds each prompt once, under its app key, delivered`,
      users.length === 2 && users[0].key !== queued.key && users[1].key === queued.key && users.every((u) => u.queued === undefined)
        && users[1].turnId === 'deliv-first',
      JSON.stringify(users));
    check(`absorbed, ${order}: the replay closes no run as cancelled (the turn carried on)`,
      !history.some((m: any) => m.type === 'run-summary' && m.status === 'cancelled'), JSON.stringify(history.filter((m: any) => m.type === 'run-summary')));
    await h.conn.close();
  }

  for (const diskFirst of [true, false]) {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'build' });
    h.append(userLine('open', 'build', nowIso()));
    const event = (o: unknown) => (h.conn as any).handleEvent(o);
    event({ type: 'assistant', message: { id: 'tool', content: [
      { type: 'tool_use', id: 'build', name: 'Bash', input: { command: 'make' } },
    ] } });
    await h.conn.sendPrompt({ text: 'check lint' });
    const result = { type: 'user', uuid: 'result', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'build', content: 'built' },
    ] } };
    if (!diskFirst) event(result);
    h.append(result);
    const { attachment } = absorbedLines('check lint', 'order');
    h.append({ ...attachment, parentUuid: 'result' });
    if (diskFirst) event(result);
    h.drain();
    const order = h.msgs.flatMap((m) => m.type === 'tool-result' ? [m.callId]
      : m.type === 'user-message' && m.steeringId ? [m.steeringId] : []);
    check(`Drive (disk first: ${diskFirst}): one result before its steer`,
      order.join(',') === 'build,dlv-order', JSON.stringify(order));
    await h.conn.close();
  }

  // A scheduled wakeup is queued by the CLI itself and delivered as a meta row. It settles its own
  // row, never an app send with the same words, and is not another writer's prompt.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'build' });
    h.append(userLine('open', 'build', nowIso()));
    h.drain();
    await h.conn.sendPrompt({ text: 'check CI' });
    const sent = h.um().at(-1);
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'check CI' });
    h.drain();
    const waiting = h.um().at(-1);
    h.append({ ...userLine('wake', 'check CI', nowIso()), isMeta: true, turnOrigin: 'scheduled' });
    h.drain();
    const woke = h.um().at(-1);
    check('a scheduled wakeup settles its own queued row and leaves Drive in place',
      waiting?.queued === true && waiting.key !== sent?.key && woke?.key === waiting.key && !woke?.queued
        && woke?.turnId === 'wake' && (h.conn as any).demoted === false
        && (h.conn as any).pendingDriven.some((p: any) => p.key === sent?.key), JSON.stringify(h.um()));
    await h.conn.close();
  }

  // Both the echo poll and the disk reader can encounter the delivery first.
  // A fresh cache has neither the app key nor the original in-memory queue.
  for (const echoFirst of [true, false]) {
    const h = newConn();
    const stored = async (conn: ClaudeResumeConnection) => {
      const snapshot = await conn.openHistorySnapshot();
      if (!snapshot) throw new Error('missing snapshot');
      const read = await snapshot.reader.read(Array.from({ length: snapshot.count }, (_, i) => i));
      if (!read || 'refusal' in read) throw new Error('missing stored rows');
      return read.messages.filter((m) => m.type === 'user-message');
    };
    await stored(h.conn);
    await h.conn.sendPrompt({ text: 'build' });
    const opener = userLine('open', 'build', nowIso());
    h.append(opener);
    h.drain();
    await h.conn.sendPrompt({ text: 'lint', clientMessageId: 'send-lint' });
    const pending = h.um().find((u) => u.text === 'lint');
    const enqueue = { type: 'queue-operation', operation: 'enqueue', timestamp: nowIso() };
    h.append(enqueue);
    const { remove, attachment } = absorbedLines('lint', 's');
    h.append(echoFirst ? remove : attachment);
    if (echoFirst) h.drain();
    await stored(h.conn);
    h.append(echoFirst ? attachment : remove);
    if (echoFirst) h.drain();
    const rows = await stored(h.conn);
    h.drain();
    check(`stored Drive (echo first: ${echoFirst}): one delivery on the first run, same key as live`,
      pending?.clientKey === 'send-lint' && rows.length === 2 && rows[1]?.key === pending.key
        && rows[1]?.turnId === 'open' && rows[1]?.steeringId === 'dlv-s' && !rows[1]?.queued
        && h.um().filter((u) => u.steeringId === 'dlv-s' && u.key === pending.key).length === 1,
      JSON.stringify(rows));
    await h.conn.close();
    const cold = newConn(true, [opener, enqueue, attachment, remove]);
    const rebuilt = await stored(cold.conn);
    check('cold SDK replay recovers the delivered steer without a queued link',
      rebuilt.length === 2 && rebuilt[1]?.steeringId === 'dlv-s' && rebuilt[1]?.turnId === 'open'
        && !rebuilt[1]?.queued && rebuilt[1]?.text === 'lint', JSON.stringify(rebuilt));
    await cold.conn.close();
  }

  // ── (b3) the reload race for an absorbed send: the replay meets the attachment before the tail ───
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'first turn' });
    h.append(userLine('deliv-first', 'first turn', nowIso()));
    await h.conn.sendPrompt({ text: 'absorbed before the tail' });
    const queued = h.um().find((u) => u.text === 'absorbed before the tail')!;
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso() });
    const { remove, attachment } = absorbedLines('absorbed before the tail', 'race');
    h.append(remove);
    h.append(attachment);
    const users = await h.historyUsers(); // getHistory() BEFORE drainUserEcho()
    check('absorbed race: the replay delivers the row once, under the app key, and retires it',
      users.length === 2 && users[1].key === queued.key && users[1].queued === undefined
        && (h.conn as any).pendingDriven.length === 0 && (h.conn as any).queuedSends.pending.length === 0,
      JSON.stringify(users));
    h.drain();
    const rows = h.um().filter((u) => u.key === queued.key);
    check('absorbed race: the tail then re-emits the SAME key, delivered (an idempotent upsert)',
      rows.length === 2 && rows[1].queued === undefined && !h.um().some((u) => u.key === 'att-race'), JSON.stringify(h.um()));
    await h.conn.close();
  }

  // ── (c) a dropped prompt stays queued — honest "typed, never delivered" ──────────────────────────
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'running turn' });
    await h.conn.sendPrompt({ text: 'dropped at turn end' });
    const dropped = h.um()[1];
    // The CLI drops a queued item with a content-less `remove` and NO user line ever follows.
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: '2026-08-20T10:00:05.000Z' });
    h.drain();
    const rows = await h.historyUsers();
    const stillQueued = rows.find((u: any) => u.key === dropped.key);
    check('P1a: a `remove`d driven prompt keeps its QUEUED row in getHistory (never silently vanishes)',
      !!stillQueued && stillQueued.queued === true && stillQueued.text === 'dropped at turn end', JSON.stringify(rows));
    await h.conn.close();
  }

  // ── (d) a slash command gets no pending row (its echo is a <command-name> wrapper) ───────────────
  {
    const h = newConn();
    const before = h.um().length;
    await h.conn.runCommand('compact');
    check('P1a: runCommand emits NO pending row (mapUser rewrites its echo, so the row could never clear)',
      h.um().length === before && (h.conn as any).pendingDriven.length === 0, JSON.stringify(h.um()));
    check('the command still reaches the child as a turn',
      h.stdin.some((o: any) => o?.message?.content?.some((c: any) => c.type === 'text' && c.text === '/compact')), JSON.stringify(h.stdin));
    check('P1a: getHistory carries no pending row for a slash command',
      (await h.historyUsers()).length === 0);
    await h.conn.close();
  }

  // ── (e) the stdout caveat ────────────────────────────────────────────────────────────────────────
  // Claude does NOT echo a submitted prompt on stdout: probed on 2.1.207, the native
  // `--input-format stream-json --output-format stream-json` flow emits no user event for a driven
  // prompt, and the delivery proof is the transcript line. handleEvent's `case 'user'` therefore stays
  // WITHOUT queuedSends — it is defensive/future-schema handling. This check pins that: a stdout user
  // event is keyed by its own uuid and leaves the pending row alone. Wire stdout only if a real
  // capture ever proves a submitted prompt can arrive there.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'stdout never echoes this' });
    const sent = h.um()[0];
    (h.conn as any).handleEvent({ type: 'user', uuid: 'stdout-1', message: { role: 'user', content: [{ type: 'text', text: 'stdout never echoes this' }] } });
    const echoed = h.um()[1];
    check('caveat: a stdout user event is keyed by its own uuid, not the pending key',
      echoed?.key === 'stdout-1:u' && echoed.key !== sent.key, JSON.stringify(echoed));
    const rows = await h.historyUsers();
    check('caveat: the pending row survives a stdout user event (only the transcript tail retires it)',
      (h.conn as any).pendingDriven.length === 1 && rows.some((u: any) => u.key === sent.key), JSON.stringify(rows));
    await h.conn.close();
  }

  // ── (f) a skill body on stdout is not a prompt ───────────────────────────────────────────────────
  // Captured on 2.1.347 (`claude -p --output-format stream-json --verbose`, a model `Skill` call): the
  // CLI writes the SKILL.md body to stdout as a user event stamped `isSynthetic:true` with no `isMeta`
  // (the transcript stamps the same row `isMeta:true`). It rendered as a bubble the user typed.
  {
    const h = newConn();
    (h.conn as any).handleEvent({ type: 'assistant', parent_tool_use_id: null, uuid: 'skill-call', message: { id: 'msg_skill', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'probe-skill' }, caller: { type: 'direct' } }] } });
    (h.conn as any).handleEvent({ type: 'user', parent_tool_use_id: null, uuid: 'skill-result', timestamp: '2026-12-17T00:19:58.614Z', tool_use_result: { success: true, commandName: 'probe-skill' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_skill', content: 'Launching skill: probe-skill' }] } });
    (h.conn as any).handleEvent({ type: 'user', parent_tool_use_id: null, uuid: 'skill-body', timestamp: '2026-12-17T00:19:58.613Z', isSynthetic: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /tmp/probe/.claude/skills/probe-skill\n\n# Probe Skill Body\n\nReply with exactly the word PROBED and nothing else.\n' }] } });
    check('skill: the synthetic skill body on stdout is not a user-message', h.um().length === 0, JSON.stringify(h.um()));
    check('skill: the Launching skill tool-result still renders',
      h.msgs.some((m: any) => m.type === 'tool-result' && /Launching skill: probe-skill/.test(JSON.stringify(m))), JSON.stringify(h.msgs.map((m: any) => m.type)));
    check('skill: the synthetic body leaves no trace of its text anywhere in the frames',
      !h.msgs.some((m: any) => JSON.stringify(m).includes('Probe Skill Body')), JSON.stringify(h.msgs));
    await h.conn.close();
  }

  // ── P1c: a failed (re)launch must reject the send, not swallow it ────────────────────────────────
  {
    const h = newConn(false); // relaunch returns false and installs no child (spawn threw)
    let rejected = '';
    try {
      await h.conn.sendPrompt({ text: 'never sent' });
    } catch (e) {
      rejected = String(e);
    }
    check('P1c: sendPrompt REJECTS when no child was launched', /was not sent/.test(rejected), rejected);
    check('P1c: no running status is published for a turn that never started',
      !h.msgs.some((m: any) => m.type === 'status' && m.status === 'running'), JSON.stringify(h.msgs));
    check('P1c: no user-message row is accepted', h.um().length === 0 && (h.conn as any).pendingDriven.length === 0);
    check('P1c: nothing is recorded in the echo-exoneration FIFO', (h.conn as any).submittedTexts.length === 0);
    check('P1c: getHistory has no pending row for the refused send', (await h.historyUsers()).length === 0);
    check('P1c: nothing was written to a dead stdin', h.stdin.length === 0);
    await h.conn.close();
  }

  // ── demotion KEEPS the pending row and its link: the prompt was already on the child's stdin ─────
  // Killing the child proves nothing about input it had buffered. If the line lands late the echo must
  // still take the app key; if it never lands the user's words must survive a reload. Only close() —
  // the end of the connection — drops the state.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'before demotion' });
    const sent = h.um()[0];
    (h.conn as any).demoteToObserve();
    const rows = await h.historyUsers();
    check('demotion: the accepted prompt still replays, queued, under its app key',
      (h.conn as any).pendingDriven.length === 1 && rows.length === 1 && rows[0].key === sent.key && rows[0].queued === true, JSON.stringify(rows));
    h.append(userLine('late-1', 'before demotion', nowIso()));
    h.drain();
    const late = h.um().filter((u: any) => u.key === sent.key);
    check('demotion: a late echo takes the app key and retires the row — no uuid-keyed twin',
      late.length === 2 && late[1].queued === undefined && (h.conn as any).pendingDriven.length === 0 && !h.um().some((u: any) => u.key === 'late-1:u'), JSON.stringify(h.um()));
    await h.conn.close();
    check('close: drops the pending state', (h.conn as any).pendingDriven.length === 0 && (h.conn as any).queuedSends.pending.length === 0);
  }

  // ── (f) the reload race: the transcript line lands BEFORE the 1 s tail tick ──────────────────────
  // getHistory() used to replay against a BLANK pending list, so a line the tail had not reached yet
  // was keyed by uuid while the app-keyed row was still appended as pending — two identities for one
  // prompt until the next full resync.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'replayed before the tail' });
    const sent = h.um()[0];
    h.append(userLine('early-1', 'replayed before the tail', nowIso()));
    const rows = await h.historyUsers(); // getHistory() BEFORE drainUserEcho()
    check('replay race: the delivered line appears ONCE, under the app key, not queued',
      rows.length === 1 && rows[0].key === sent.key && rows[0].turnId === 'early-1' && rows[0].queued === undefined, JSON.stringify(rows));
    check('replay race: the replay itself retires the pending row and its correlation link',
      (h.conn as any).pendingDriven.length === 0 && (h.conn as any).queuedSends.pending.length === 0);
    h.drain();
    check('replay race: the tail then re-emits the SAME key (an idempotent upsert, never a second identity)',
      h.um().length === 2 && h.um()[1].key === sent.key && h.um()[1].queued === undefined, JSON.stringify(h.um()));
    const again = await h.historyUsers();
    check('replay race: a later history read still holds exactly one row under that key',
      again.length === 1 && again[0].key === sent.key, JSON.stringify(again));
    await h.conn.close();
  }

  // ── (g) a dropped prompt must not lend its key to the next identical prompt ─────────────────────
  // The tail used to ignore `queue-operation: remove`, so the dropped prompt's link stayed pending and
  // the oldest-first text match handed its key to the next identical prompt's delivery.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'same words' });
    const first = h.um()[0];
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: nowIso() }); // the CLI dropped it
    h.drain();
    await h.conn.sendPrompt({ text: 'same words' });
    const second = h.um()[1];
    h.append(userLine('deliv-2', 'same words', nowIso()));
    h.drain();
    const delivered = h.um()[2];
    check("drop: the delivered line takes the SECOND prompt's key, not the dropped one's",
      delivered?.key === second.key && delivered.key !== first.key && delivered.queued === undefined, JSON.stringify(h.um()));
    const rows = await h.historyUsers();
    check('drop: history shows the dropped prompt still queued and the delivered one exactly once',
      rows.length === 2
        && rows.filter((u: any) => u.key === first.key && u.queued === true).length === 1
        && rows.filter((u: any) => u.key === second.key && u.queued === undefined).length === 1, JSON.stringify(rows));
    await h.conn.close();
  }

  // ── (h) an OLD identical prompt in the transcript cannot claim a new send's key on replay ───────
  {
    const h = newConn();
    h.append(userLine('old-1', 'continue', '2026-01-01T00:00:00.000Z')); // long before this send
    await h.conn.sendPrompt({ text: 'continue' });
    const sent = h.um()[0];
    const rows = await h.historyUsers();
    check('old line: the replay keeps the old line on its uuid key and the new send pending',
      rows.length === 2 && rows[0].key === 'old-1:u' && rows[1].key === sent.key && rows[1].turnId === undefined, JSON.stringify(rows));
    h.append(userLine('new-1', 'continue', nowIso()));
    const after = await h.historyUsers();
    check('old line: the NEW line, stamped after the send, claims the app key on replay',
      after.length === 2 && after[0].key === 'old-1:u' && after[1].key === sent.key && after[1].turnId === 'new-1', JSON.stringify(after));
    await h.conn.close();
  }

  // ── (i) a terminal-typed enqueue on the live tail: same bubble as the replay, claimed by its line ─
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'our own turn' });
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'typed in the terminal' });
    h.drain();
    const bubble = h.um().find((u: any) => u.text === 'typed in the terminal');
    check('terminal enqueue: the live tail emits the queued bubble the replay would',
      !!bubble && bubble.queued === true && String(bubble.key).startsWith('queued:') && !String(bubble.key).startsWith('queued:app:'), JSON.stringify(h.um()));
    h.append(userLine('term-1', 'typed in the terminal', nowIso()));
    h.drain();
    const delivered = h.um().filter((u: any) => u.key === bubble?.key);
    check('terminal enqueue: its user line takes over the bubble key and proves a second writer (demotion)',
      delivered.length === 2 && delivered[1].queued === undefined && (h.conn as any).demoted === true, JSON.stringify(delivered));
    await h.conn.close();
  }

  // ── (i2) a notification tag carrying an ATTRIBUTE is a notification, never a queued bubble ──────
  // The CLI's own tags are kept out of the queued bubbles by `isWrapper`, which matches the tag NAME
  // on a word boundary. A second, looser literal test used to trail it in `isRenderableEnqueue`, and
  // an attributed `<task-notification version="2">` defeats that copy — which reads as a hole where
  // one line becomes both a queued prompt and a card-resolving completion. It never was one, because
  // the strict test runs first. This pins the behaviour so the rule that actually decides it cannot
  // be loosened unnoticed now that the misleading duplicate is gone.
  {
    const h = newConn();
    const tagged = '<task-notification version="2">\n<tool-use-id>toolu_attr</tool-use-id>\n<status>completed</status>\n</task-notification>';
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: tagged });
    h.drain();
    check('an attributed task-notification never becomes a queued bubble',
      !h.um().some((u: any) => String(u.text ?? '').includes('task-notification')), JSON.stringify(h.um()));
    // ...while an ordinary terminal enqueue beside it still does, so the filter stays a filter.
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'an ordinary typed prompt' });
    h.drain();
    check('  and an ordinary terminal enqueue still does',
      h.um().some((u: any) => u.text === 'an ordinary typed prompt' && u.queued === true), JSON.stringify(h.um()));
    await h.conn.close();
  }

  // ── (j) a terminal retract names its message: it must not unlink the driven prompt beside it ─────
  // The queue mixes app-minted and terminal-typed entries. A `remove` with content (every terminal
  // retract since CLI 2.1.203) used to retire the OLDEST entry regardless — the driven one — so the
  // app prompt's later echo landed on a uuid key beside its row, which then replayed queued forever.
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'from the app' });
    const sent = h.um()[0];
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'typed in the terminal' });
    h.drain();
    const bubble = h.um().find((u: any) => u.text === 'typed in the terminal');
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: nowIso(), content: 'typed in the terminal' }); // retracted in the TUI
    h.drain();
    const pendingKeys = (h.conn as any).queuedSends.pending.map((p: any) => p.key);
    check('retract by content: the terminal link is retired and the driven link survives',
      pendingKeys.length === 1 && pendingKeys[0] === sent.key, JSON.stringify(pendingKeys));
    h.append(userLine('deliv-app', 'from the app', nowIso()));
    h.drain();
    const delivered = h.um().filter((u: any) => u.key === sent.key);
    check("retract by content: the app prompt's echo still takes its own key and clears the badge",
      delivered.length === 2 && delivered[1].queued === undefined && (h.conn as any).demoted === false, JSON.stringify(delivered));
    const rows = await h.historyUsers();
    check('retract by content: history has the app prompt once (delivered) and the retracted bubble once (queued)',
      rows.length === 2
        && rows.filter((u: any) => u.key === sent.key && u.queued === undefined).length === 1
        && rows.filter((u: any) => u.key === bubble?.key && u.queued === true).length === 1, JSON.stringify(rows));
    await h.conn.close();
  }

  // ── (k) a content-less remove is the CLI dropping a DRIVEN prompt, not the terminal's message ────
  {
    const h = newConn();
    await h.conn.sendPrompt({ text: 'from the app' });
    const sent = h.um()[0];
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'typed in the terminal' });
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: nowIso() }); // no content: the driven drop shape
    h.drain();
    const bubble = h.um().find((u: any) => u.text === 'typed in the terminal');
    const pendingKeys = (h.conn as any).queuedSends.pending.map((p: any) => p.key);
    check('content-less remove: retires the driven link, keeps the terminal link',
      pendingKeys.length === 1 && pendingKeys[0] === bubble?.key, JSON.stringify(pendingKeys));
    const rows = await h.historyUsers();
    check('content-less remove: the dropped app prompt replays queued, the terminal bubble too',
      rows.length === 2 && rows.every((u: any) => u.queued === true) && rows.some((u: any) => u.key === sent.key), JSON.stringify(rows));
    await h.conn.close();
  }

  // ── (l) an old CLI (≤ 2.1.202) retracts without content: that is the NEWEST enqueue, not the oldest
  // 659 of the corpus's 1,010 content-less removes are followed by a re-enqueue — the user edited the
  // message they had just typed. Retiring the oldest instead left the first message's delivery
  // without its link: a uuid-keyed row next to a bubble stuck queued.
  {
    const h = newConn();
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-06-01T10:00:00.000Z', content: 'first message' });
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-06-01T10:00:05.000Z', content: 'second draft' });
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: '2026-06-01T10:00:06.000Z' }); // retract (no content on that CLI)
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-06-01T10:00:09.000Z', content: 'second draft, edited' });
    h.append(userLine('old-d1', 'first message', '2026-06-01T10:00:20.000Z'));
    h.append(userLine('old-d2', 'second draft, edited', '2026-06-01T10:00:40.000Z'));
    // The replay emits each bubble at its enqueue line and again, same key, at its delivery; the client
    // reduces by key (last write wins), so assert on the reduced view.
    const byKey = new Map<string, any>();
    for (const u of await h.historyUsers()) byKey.set(u.key, u);
    const rows = [...byKey.values()];
    const texts = rows.map((u: any) => [u.text, u.queued === true ? 'queued' : 'delivered', u.key]);
    check('old-CLI retract: each delivered message is one row under its enqueue key (no uuid-keyed twin), the retracted draft stays queued',
      rows.length === 3 && rows.every((u: any) => String(u.key).startsWith('queued:'))
        && rows.find((u: any) => u.text === 'first message')?.queued === undefined
        && rows.find((u: any) => u.text === 'second draft')?.queued === true
        && rows.find((u: any) => u.text === 'second draft, edited')?.queued === undefined,
      JSON.stringify(texts));
    await h.conn.close();
  }

  // ── (m) identical text from both sources: the app's delivery takes the APP key ──────────────────
  // A terminal enqueue the tail never saw (it was in the file before attach) is seeded by the replay
  // AHEAD of the driven link; an oldest-first text match then handed the terminal key to the app
  // prompt's own echo, leaving the app row pending forever.
  {
    const h = newConn(true, [{ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'same words' }]);
    await h.conn.sendPrompt({ text: 'same words' });
    const sent = h.um()[0];
    const rows = await h.historyUsers(); // the replay registers the pre-attach terminal enqueue as a leftover
    const termKey = rows.find((u: any) => u.key !== sent.key)?.key;
    const pendingKeys = (h.conn as any).queuedSends.pending.map((p: any) => p.key);
    check('same words: the replay seeds the terminal link ahead of the driven link',
      pendingKeys.length === 2 && pendingKeys[0] === termKey && pendingKeys[1] === sent.key && String(termKey).startsWith('queued:') && !String(termKey).startsWith('queued:app:'), JSON.stringify(pendingKeys));
    h.append(userLine('deliv-same', 'same words', nowIso()));
    h.drain();
    const delivered = h.um().filter((u: any) => u.queued === undefined && u.text === 'same words' && u.key !== sent.key);
    check("same words: the echo takes the driven link's key, not the older terminal one",
      delivered.length === 0 && h.um().some((u: any) => u.key === sent.key && u.queued === undefined) && (h.conn as any).pendingDriven.length === 0 && (h.conn as any).demoted === false,
      JSON.stringify(h.um()));
    h.append({ type: 'queue-operation', operation: 'remove', timestamp: nowIso(), content: 'same words' }); // the terminal user retracts theirs
    h.drain();
    const after = await h.historyUsers();
    check('same words: after the retract, history has the app prompt delivered once and the terminal bubble queued once',
      (h.conn as any).queuedSends.pending.length === 0
        && after.filter((u: any) => u.key === sent.key && u.queued === undefined).length === 1
        && after.filter((u: any) => u.key === termKey && u.queued === true).length === 1
        && after.length === 2, JSON.stringify(after));
    await h.conn.close();
  }

  // ── (n) an OLD identical line cannot claim a live terminal link on replay ───────────────────────
  // The replay used to seed a COPY of every live link; a terminal link had no send time to fence it, so
  // an earlier identical line in the file took its key and the real delivery then fell to a uuid key.
  // Now the replay rebuilds a terminal link at its enqueue line, which only later lines can see.
  {
    const h = newConn(true, [userLine('old-same', 'same', '2026-01-01T00:00:00.000Z')]);
    await h.conn.sendPrompt({ text: 'our own turn' });
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: 'same' });
    h.drain();
    const bubble = h.um().find((u: any) => u.text === 'same');
    const rows = await h.historyUsers();
    check('old line vs terminal link: the replay keeps the old line on its uuid key and the link pending',
      rows.find((u: any) => u.turnId === 'old-same')?.key === 'old-same:u' && (h.conn as any).queuedSends.pending.some((p: any) => p.key === bubble?.key), JSON.stringify(rows));
    h.append(userLine('new-same', 'same', nowIso()));
    const byKey = new Map<string, any>();
    for (const u of await h.historyUsers()) byKey.set(u.key, u); // replay BEFORE the tail
    check('old line vs terminal link: the NEW line takes the bubble key on replay; the old line stays on uuid',
      byKey.get(bubble?.key)?.turnId === 'new-same' && byKey.has('old-same:u') && !byKey.has('new-same:u'), JSON.stringify([...byKey.values()]));
    h.drain();
    check('old line vs terminal link: the tail agrees — same key, one identity',
      !h.um().some((u: any) => u.key === 'new-same:u') && h.um().filter((u: any) => u.key === bubble?.key).length === 2 && !(h.conn as any).queuedSends.pending.some((p: any) => p.key === bubble?.key), JSON.stringify(h.um()));
    await h.conn.close();
  }

  // ── (o) a line written moments BEFORE a send cannot claim it: the fence is the file position ─────
  // The time fence had 5 s of backward slack, so an identical line stamped just before the send could
  // take the app key on replay. The fence is now the transcript's byte size at send time.
  {
    const h = newConn();
    h.append(userLine('just-before', 'go', nowIso()));
    await h.conn.sendPrompt({ text: 'go' });
    const sent = h.um()[0];
    const rows = await h.historyUsers();
    check('position fence: the earlier line keeps its uuid key and the send stays pending',
      rows.length === 2 && rows[0].key === 'just-before:u' && rows[1].key === sent.key && rows[1].queued === true, JSON.stringify(rows));
    h.append(userLine('after', 'go', nowIso()));
    const byKey = new Map<string, any>();
    for (const u of await h.historyUsers()) byKey.set(u.key, u);
    check('position fence: the line appended after the send claims the app key',
      byKey.size === 2 && byKey.get(sent.key)?.turnId === 'after' && byKey.get(sent.key)?.queued === undefined && byKey.has('just-before:u'), JSON.stringify([...byKey.values()]));
    await h.conn.close();
  }

  // ── (p) the two pending structures are bounded together ─────────────────────────────────────────
  {
    const h = newConn();
    for (let i = 0; i <= CLAUDE_SUBMITTED_TEXTS_LIMIT; i++) await h.conn.sendPrompt({ text: `p${i}` });
    const first = h.um()[0];
    const links = (h.conn as any).queuedSends.pending;
    check('bounded: an evicted driven row takes its correlation link with it',
      (h.conn as any).pendingDriven.length === CLAUDE_SUBMITTED_TEXTS_LIMIT && links.filter((p: any) => p.driven).length === CLAUDE_SUBMITTED_TEXTS_LIMIT && !links.some((p: any) => p.key === first.key), `${links.length}`);
    const base = Date.now();
    for (let i = 0; i < CLAUDE_SUBMITTED_TEXTS_LIMIT + 8; i++) h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(base + i).toISOString(), content: `t${i}` });
    h.drain();
    const term = (h.conn as any).queuedSends.pending.filter((p: any) => !p.driven);
    check('bounded: terminal links are capped at the same limit, oldest first, their bubbles untouched',
      term.length === CLAUDE_SUBMITTED_TEXTS_LIMIT && term[0].text === 't8' && h.um().filter((u: any) => /^t\d+$/.test(u.text)).length === CLAUDE_SUBMITTED_TEXTS_LIMIT + 8, `${term.length} ${term[0]?.text}`);
    await h.conn.close();
  }

  // ── P2: the adapter authors its own roster label (the client has no `fable` family entry) ────────
  {
    const table: [string, string | undefined][] = [
      ['claude-opus-4-8-20260701', 'Opus 4.8'],
      ['claude-fable-5', 'Fable 5'],
      ['claude-fable-5-2', 'Fable 5.2'], // the id Claude Code 2.1.330 records for the `fable` alias
      ['claude-sonnet-4-6', 'Sonnet 4.6'],
      ['claude-3-7-sonnet-20250219', 'Sonnet 3.7'],
      ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
      ['opus', 'Opus'],
      ['Claude-Fable-5', 'Fable 5'], // ids are compared case-insensitively
      ['wrapper-tail-model', undefined], // unknown family → no label, never an invented one
      ['MiniMax-M3', undefined],
      ['my-sonnet-fork', 'Sonnet'], // a wrapper whose id has the alias as a whole segment: family only, no fake version
      ['', undefined],
    ];
    const wrong = table.filter(([id, want]) => claudeModelLabel(id) !== want);
    check('P2: claudeModelLabel maps family + version, and answers undefined for an unknown family',
      wrong.length === 0, JSON.stringify(wrong.map(([id, want]) => ({ id, want, got: claudeModelLabel(id) }))));
  }

  // ── P2: a live `init` model reaches the roster with its authored label ───────────────────────────
  {
    const h = newConn();
    (h.conn as any).ingestInit({ model: 'claude-fable-5', permissionMode: 'default', slash_commands: [] });
    check('P2: a fable session reports currentModel.label = "Fable 5"',
      h.conn.info.currentModel?.label === 'Fable 5' && h.conn.info.currentModel?.modelID === 'claude-fable-5',
      JSON.stringify(h.conn.info.currentModel));
    check('P2: the label rides the metadata-update the client roster reads',
      h.msgs.some((m: any) => m.type === 'metadata-update' && m.value?.currentModel?.label === 'Fable 5'),
      JSON.stringify(h.msgs.filter((m: any) => m.type === 'metadata-update')));
    // The model picker preselects Claude's own default effort for the alias. Claude Code 2.1.321+
    // resolves `fable` to claude-fable-5-2, whose registry default is `medium`; the "Claude's default"
    // note sits on that one rung, not on `high`.
    const fable = (await h.conn.listModels()).find((m) => m.modelID === 'fable');
    const noted = (fable?.reasoningEfforts ?? []).filter((e) => e.description === "Claude's default").map((e) => e.effort);
    check('P2: the fable picker preselects medium and names it as Claude\'s default',
      fable?.defaultReasoningEffort === 'medium' && JSON.stringify(noted) === JSON.stringify(['medium']),
      JSON.stringify(fable));
    // The 2.1.330 registry: `opus`, `sonnet` and `haiku` resolve to the 5.5 models, which declare effort,
    // max and xhigh (so ultracode, which needs xhigh) and default to medium.
    const ladder = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
    const offered = await h.conn.listModels();
    const wrongAliases = ['opus', 'sonnet', 'haiku', 'fable'].filter((alias) => {
      const option = offered.find((m) => m.modelID === alias);
      return option?.defaultReasoningEffort !== 'medium'
        || JSON.stringify((option.reasoningEfforts ?? []).map((e) => e.effort)) !== JSON.stringify(ladder);
    });
    check('P2: every alias offers the 2.1.330 ladder with ultracode and preselects medium',
      wrongAliases.length === 0, JSON.stringify(offered.map((m) => ({ id: m.modelID, d: m.defaultReasoningEffort, e: m.reasoningEfforts?.map((x) => x.effort) }))));
    await h.conn.close();
  }

  // ── a concrete id narrower than its alias still clamps the launch's effort ──────────────────────
  {
    const effortArgs = (model: string, effort: string): string[] => {
      const args = resumeArgs('00000000-0000-4000-8000-000000000000', { model, effort, isDefault: true });
      const at = args.indexOf('--effort');
      return [at >= 0 ? args[at + 1]! : '', args.includes('--settings') ? 'settings' : ''].filter(Boolean);
    };
    const cases: [string, string, string[]][] = [
      ['sonnet', 'xhigh', ['xhigh']],
      ['haiku', 'ultracode', ['xhigh', 'settings']],
      ['claude-sonnet-4-6', 'xhigh', []], // registry: effort and max, no xhigh
      ['claude-sonnet-4-6', 'max', ['max']],
      ['claude-haiku-4-5-20251001', 'high', []], // registry: no effort control
      ['claude-sonnet-4-20250514', 'xhigh', []], // Sonnet 4's dated first-party id: no effort control
      ['claude-opus-4-20250514', 'xhigh', []], // Opus 4's dated first-party id: no effort control
      ['claude-opus-4-6', 'ultracode', []],
      ['claude-opus-5-5', 'xhigh', ['xhigh']],
    ];
    const wrong = cases.filter(([model, effort, want]) => JSON.stringify(effortArgs(model, effort)) !== JSON.stringify(want));
    check('launch clamps effort by the concrete model\'s registry ladder, the alias by today\'s',
      wrong.length === 0, JSON.stringify(wrong.map(([model, effort, want]) => ({ model, effort, want, got: effortArgs(model, effort) }))));
  }

  // ── Drive context usage comes from init model + authoritative result usage ─────────────────────
  for (const fixture of [
    { label: '200K', model: 'claude-opus-4-6', used: 175_010, max: 200_000, history: [] },
    // Fable 5.2 (the `fable` alias since Claude Code 2.1.321) has a native 1M window and carries no
    // `[1m]` marker; the meter divided by 200k until the id joined the native-1M set.
    { label: 'native 1M (Fable 5.2)', model: 'claude-fable-5-2', used: 175_010, max: 1_000_000, history: [] },
    {
      label: '1M',
      model: 'claude-opus-4-6[1m]',
      used: 175_010,
      max: 1_000_000,
      history: [
        {
          type: 'assistant',
          uuid: 'old-context-row',
          message: {
            id: 'old-context-message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'historical answer' }],
            usage: { input_tokens: 20, cache_read_input_tokens: 10 },
          },
        },
        { type: 'cost-state', modelUsage: { 'claude-sonnet-4-6': { inputTokens: 30 } } },
      ],
    },
  ]) {
    const h = newConn(true, fixture.history);
    await h.history();
    (h.conn as any).ingestInit({ model: fixture.model, permissionMode: 'default', slash_commands: [] });
    await h.history(); // non-empty replay must not replace the live init model/window seed
    await h.conn.sendPrompt({ text: `context ${fixture.label}` });
    h.msgs.length = 0;
    (h.conn as any).handleEvent({
      type: 'result',
      usage: {
        input_tokens: 10,
        output_tokens: 99,
        cache_read_input_tokens: fixture.used - 10,
        cache_creation_input_tokens: 0,
      },
    });
    const contexts = h.msgs.filter(
      (message: any) => message.type === 'metadata-update' && message.key === 'contextUsage',
    ) as any[];
    check(`Drive ${fixture.label}: result emits one authoritative composer context update`,
      contexts.length === 1
        && contexts[0].value?.used === fixture.used
        && contexts[0].value?.max === fixture.max,
      JSON.stringify(contexts));
    check(`Drive ${fixture.label}: output tokens do not inflate resident context`,
      contexts[0]?.value?.used !== fixture.used + 99,
      JSON.stringify(contexts));
    await h.conn.close();
  }

  {
    const h = newConn();
    await h.history();
    const emitResult = async (label: string): Promise<any[]> => {
      await h.conn.sendPrompt({ text: `context transition ${label}` });
      h.msgs.length = 0;
      (h.conn as any).handleEvent({
        type: 'result',
        usage: {
          input_tokens: 10,
          output_tokens: 99,
          cache_read_input_tokens: 175_000,
          cache_creation_input_tokens: 0,
        },
      });
      return h.msgs.filter(
        (message: any) => message.type === 'metadata-update' && message.key === 'contextUsage',
      ) as any[];
    };

    (h.conn as any).ingestInit({
      model: 'claude-opus-4-6[1m]',
      permissionMode: 'default',
      slash_commands: [],
    });
    const extended = await emitResult('1M');
    (h.conn as any).ingestInit({
      model: 'claude-opus-4-6',
      permissionMode: 'default',
      slash_commands: [],
    });
    const standard = await emitResult('200K');
    check('Drive context transition: a later untagged init revokes prior 1M evidence',
      extended.length === 1
        && JSON.stringify(extended[0].value) === JSON.stringify({ used: 175_010, max: 1_000_000 })
        && standard.length === 1
        && JSON.stringify(standard[0].value) === JSON.stringify({ used: 175_010, max: 200_000 }),
      JSON.stringify({ extended, standard }));
    await h.conn.close();
  }

  // ── CL-2: the window Claude Code reports wins over every list ────────────────────────────────────
  // Real `get_context_usage` answers from a scratch Claude Code 2.1.330 (2026-11-24, `detail: "summary"`,
  // no sign-in needed), trimmed to the fields the adapter reads plus their neighbours; categories, grid,
  // skills and memory files dropped. `claude-zeta-9-9` is an id no registry has; the 200k answers were
  // taken under CLAUDE_CODE_DISABLE_1M_CONTEXT=1, where the CLI runs even a native-1M model at 200k.
  {
    const captured = {
      unknown: { totalTokens: 14368, maxTokens: 1000000, rawMaxTokens: 1000000, autocompactSource: 'unknown-model', percentage: 1, model: 'claude-zeta-9-9', autoCompactThreshold: 967000, isAutoCompactEnabled: true, apiUsage: null },
      unknownNo1m: { totalTokens: 14369, maxTokens: 200000, rawMaxTokens: 200000, autocompactSource: 'unknown-model', percentage: 7, model: 'claude-zeta-9-9', autoCompactThreshold: 167000, isAutoCompactEnabled: true, apiUsage: null },
      opusNo1m: { totalTokens: 14455, maxTokens: 200000, rawMaxTokens: 200000, autocompactSource: 'model-default', percentage: 7, model: 'claude-opus-5-5', autoCompactThreshold: 167000, isAutoCompactEnabled: true, apiUsage: null },
      // Launched as `claude-sonnet-4-6[1m]`: the answer names the `[1m]` spelling and the 1M window.
      sonnet46OneM: { totalTokens: 20203, maxTokens: 1000000, rawMaxTokens: 1000000, autocompactSource: 'auto', percentage: 2, model: 'claude-sonnet-4-6[1m]', autoCompactThreshold: 967000, isAutoCompactEnabled: true, apiUsage: null },
      // Signed in (2026-11-27, model haiku): S1's answers before its first turn and after a turn of three
      // model calls, and S2's answer after a Stop. `totalTokens` is the count `/context` shows.
      s1Before: { totalTokens: 15223, maxTokens: 1000000, rawMaxTokens: 1000000, autocompactSource: 'model-default', percentage: 2, model: 'claude-haiku-5-5', autoCompactThreshold: 967000, isAutoCompactEnabled: true, apiUsage: null },
      s1After: { totalTokens: 23374, maxTokens: 1000000, rawMaxTokens: 1000000, autocompactSource: 'model-default', percentage: 2, model: 'claude-haiku-5-5', autoCompactThreshold: 967000, isAutoCompactEnabled: true, apiUsage: { input_tokens: 2, output_tokens: 5, cache_creation_input_tokens: 780, cache_read_input_tokens: 22592 } },
      s2AfterStop: { totalTokens: 24135, maxTokens: 1000000, rawMaxTokens: 1000000, autocompactSource: 'model-default', percentage: 2, model: 'claude-haiku-5-5', autoCompactThreshold: 967000, isAutoCompactEnabled: true, apiUsage: { input_tokens: 2, output_tokens: 5, cache_creation_input_tokens: 3194, cache_read_input_tokens: 20898 } },
    };
    // S1's `result` for that three-call turn: `usage` is the sum of the three calls (resident 65,739).
    const s1Result = { type: 'result', subtype: 'success', is_error: false, num_turns: 3, stop_reason: 'end_turn', terminal_reason: 'completed', total_cost_usd: 0.0026286300000000003, usage: { input_tokens: 6, cache_creation_input_tokens: 9980, cache_read_input_tokens: 55753, output_tokens: 149, iterations: [] } };
    // S2's `result` for the turn its Stop interrupted: every count is 0.
    const s2Interrupted = { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 2, stop_reason: null, terminal_reason: 'aborted_streaming', total_cost_usd: 0.0031776750000000005, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, iterations: [] } };
    /** Answers each `get_context_usage` with the next captured answer; later ones stay unanswered. */
    const answerInOrder = (h: Harness, answers: object[]) => {
      h.answerControl = (request) => {
        if (request.subtype !== 'get_context_usage') return undefined;
        const next = answers.shift();
        return next ? { subtype: 'success', response: next } : undefined;
      };
    };
    const result = (used: number) => ({
      type: 'result',
      usage: { input_tokens: 10, output_tokens: 99, cache_read_input_tokens: used - 10, cache_creation_input_tokens: 0 },
    });
    const meters = (h: Harness) => h.msgs.filter((m: any) => m.type === 'metadata-update' && m.key === 'contextUsage').map((m: any) => m.value);
    const asked = (h: Harness) => h.stdin.filter((line: any) => line.type === 'control_request' && line.request?.subtype === 'get_context_usage');

    for (const fixture of [
      { label: 'an id in no list', answer: captured.unknownNo1m, max: 200_000 },
      { label: 'a native-1M id the CLI runs at 200k', answer: captured.opusNo1m, max: 200_000 },
      { label: 'an id in no list, CLI default', answer: captured.unknown, max: 1_000_000 },
    ]) {
      const h = newConn();
      await h.history();
      h.answerControl = (request) => request.subtype === 'get_context_usage' ? { subtype: 'success', response: fixture.answer } : undefined;
      // The send launches the child; its `init` follows the first prompt, as the CLI's does.
      await h.conn.sendPrompt({ text: `cli window ${fixture.label}` });
      (h.conn as any).ingestInit({ model: fixture.answer.model, permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      await settled();
      h.msgs.length = 0;
      (h.conn as any).handleEvent(result(150_000));
      check(`CL-2 Drive (${fixture.label}): the meter divides by the window Claude Code reported`,
        JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: fixture.max }])
          && asked(h).every((line: any) => line.request.detail === 'summary') && asked(h).length >= 1,
        JSON.stringify({ meters: meters(h), asked: asked(h) }));
      await h.conn.close();
    }

    // An answer that lands after the turn's reading restates the meter once against the reported window;
    // the registry rule was on screen until then. Its request went out before the turn's `result`, so its
    // count describes the context before the turn: the reading stays the result's until the request queued
    // behind it answers.
    {
      const h = newConn();
      await h.history();
      await h.conn.sendPrompt({ text: 'late window' });
      (h.conn as any).ingestInit({ model: 'claude-opus-5-5', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      h.msgs.length = 0;
      (h.conn as any).handleEvent(result(150_000));
      const pending = asked(h);
      for (const line of pending) {
        (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: captured.opusNo1m } });
      }
      await settled();
      check('CL-2 Drive: a late answer restates the reading against the reported window, once',
        pending.length === 1 && JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: 1_000_000 }, { used: 150_000, max: 200_000 }]),
        JSON.stringify({ meters: meters(h), pending: pending.length }));
      const followUp = asked(h).slice(pending.length);
      for (const line of followUp) {
        (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: captured.opusNo1m } });
      }
      await settled();
      check('CL-2 Drive: a count asked for before the turn\'s result never replaces its reading; the follow-up request\'s count does',
        followUp.length === 1 && JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: 1_000_000 }, { used: 150_000, max: 200_000 }, { used: 14_455, max: 200_000 }]),
        JSON.stringify({ meters: meters(h), followUp: followUp.length }));
      await h.conn.close();
    }

    // The read in flight is refused while the turn's `result` arrives: the read that `result` asked for
    // still goes out, and its count becomes the reading.
    {
      const h = newConn();
      await h.history();
      await h.conn.sendPrompt({ text: 'refused window' });
      (h.conn as any).ingestInit({ model: 'claude-opus-5-5', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      h.msgs.length = 0;
      (h.conn as any).handleEvent(result(150_000));
      const refused = asked(h);
      for (const line of refused) {
        (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'error', request_id: line.request_id, error: 'refused by the fake' } });
      }
      await settled();
      const queued = asked(h).slice(refused.length);
      for (const line of queued) {
        (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: captured.opusNo1m } });
      }
      await settled();
      check('CL-2 Drive: a refused read still sends the read a result asked for while it was out',
        refused.length === 1 && queued.length === 1
          && JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: 1_000_000 }, { used: 14_455, max: 200_000 }]),
        JSON.stringify({ refused: refused.length, queued: queued.length, meters: meters(h) }));
      await h.conn.close();
    }

    // A switch from `X[1m]` to `X` changes the window. The window Claude Code reported for the `[1m]`
    // spelling stops holding at the switch, so with the read after it refused the registry decides:
    // Sonnet 4.6 is a 200k model. The only captured `[1m]` answer is Sonnet 4.6's.
    {
      const h = newConn();
      await h.history();
      h.answerControl = (request) => request.subtype === 'get_context_usage' ? { subtype: 'success', response: captured.sonnet46OneM } : undefined;
      await h.conn.sendPrompt({ text: 'on the 1M spelling' });
      (h.conn as any).ingestInit({ model: 'claude-sonnet-4-6[1m]', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      await settled();
      (h.conn as any).handleEvent(result(150_000));
      await settled();
      const onOneM = meters(h);
      h.answerControl = (request) => request.subtype === 'get_context_usage' ? { subtype: 'error', error: 'refused by the fake' } : { subtype: 'success' };
      await h.conn.sendPrompt({ text: 'on the 200k spelling', model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' } } as any);
      await settled();
      h.msgs.length = 0;
      (h.conn as any).handleEvent(result(150_000));
      await settled();
      const switched = h.stdin.some((line: any) => line.type === 'control_request' && line.request?.subtype === 'set_model' && line.request.model === 'claude-sonnet-4-6');
      check('CL-2 Drive: after a switch from X[1m] to X with the read refused, the meter divides by X\'s 200k',
        switched
          && JSON.stringify(onOneM) === JSON.stringify([{ used: 150_000, max: 1_000_000 }, { used: 20_203, max: 1_000_000 }])
          && JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: 200_000 }]),
        JSON.stringify({ switched, onOneM, meters: meters(h) }));
      await h.conn.close();
    }

    // A child older than the measured floor is never asked: it would count with the API and hold its exit.
    {
      const h = newConn();
      await h.history();
      await h.conn.sendPrompt({ text: 'old child' });
      (h.conn as any).ingestInit({ model: 'claude-zeta-9-9', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.311' });
      h.msgs.length = 0;
      (h.conn as any).handleEvent(result(150_000));
      await settled();
      check('CL-2 Drive: a child below 2.1.312 is not asked, and an unknown id on it reads 200k (CL-3)',
        asked(h).length === 0 && JSON.stringify(meters(h)) === JSON.stringify([{ used: 150_000, max: 200_000 }]),
        JSON.stringify({ meters: meters(h), asked: asked(h).length }));
      await h.conn.close();
    }

    // A turn of several model calls: its `result` sums them, so it is the reading only until Claude's own
    // count, asked for after every `result`, answers.
    {
      const h = newConn();
      await h.history();
      const answers: object[] = [captured.s1Before, captured.s1After];
      answerInOrder(h, answers);
      await h.conn.sendPrompt({ text: 'three calls' });
      (h.conn as any).ingestInit({ model: 'claude-haiku-5-5', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      await settled();
      const beforeTurn = meters(h);
      h.msgs.length = 0;
      (h.conn as any).handleEvent(s1Result);
      await settled();
      check('CL-2 Drive: after a turn of several model calls the meter ends at Claude Code\'s own count, not the summed result usage',
        beforeTurn.length === 0 && answers.length === 0
          && JSON.stringify(meters(h)) === JSON.stringify([{ used: 65_739, max: 1_000_000 }, { used: 23_374, max: 1_000_000 }]),
        JSON.stringify({ beforeTurn, meters: meters(h), unanswered: answers.length }));
      await h.conn.close();
    }

    // A Stop: the interrupted turn's `result` counts nothing, so the meter keeps its reading until the
    // answer asked for after it restates the reading with Claude's count.
    {
      const h = newConn();
      await h.history();
      const answers: object[] = [captured.s1Before, captured.s1After, captured.s2AfterStop];
      answerInOrder(h, answers);
      await h.conn.sendPrompt({ text: 'a turn that finishes' });
      (h.conn as any).ingestInit({ model: 'claude-haiku-5-5', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.330' });
      await settled();
      (h.conn as any).handleEvent(s1Result);
      await settled();
      await h.conn.sendPrompt({ text: 'a turn to stop' });
      await h.conn.runCommand('stop');
      h.msgs.length = 0;
      (h.conn as any).handleEvent(s2Interrupted);
      const atStop = meters(h);
      await settled();
      check('CL-2 Drive: a Stop\'s all-zero result never shows used 0, and Claude Code\'s next count restates the reading',
        h.stdin.some((line: any) => line.type === 'control_request' && line.request?.subtype === 'interrupt')
          && atStop.length === 0 && answers.length === 0
          && JSON.stringify(meters(h)) === JSON.stringify([{ used: 24_135, max: 1_000_000 }]),
        JSON.stringify({ atStop, meters: meters(h), unanswered: answers.length }));
      await h.conn.close();
    }

    // A child below 2.1.312 is never asked, so the `result` stays its reading; a Stop's all-zero result
    // still shows nothing.
    {
      const h = newConn();
      await h.history();
      await h.conn.sendPrompt({ text: 'old child, three calls' });
      (h.conn as any).ingestInit({ model: 'claude-haiku-5-5', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.311' });
      h.msgs.length = 0;
      (h.conn as any).handleEvent(s1Result);
      await h.conn.sendPrompt({ text: 'old child, a turn to stop' });
      await h.conn.runCommand('stop');
      (h.conn as any).handleEvent(s2Interrupted);
      await settled();
      check('CL-2 Drive: a child below 2.1.312 keeps the result\'s reading, and its Stop shows no used 0',
        asked(h).length === 0 && JSON.stringify(meters(h)) === JSON.stringify([{ used: 65_739, max: 1_000_000 }]),
        JSON.stringify({ meters: meters(h), asked: asked(h).length }));
      await h.conn.close();
    }
  }

  // ── every abnormal termination closes the live run exactly once ───────────────────────────────
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'stop this run' });
    h.msgs.length = 0;
    await h.conn.runCommand('stop');
    // Stop asks the child to interrupt; the child's aborted result settles the turn.
    (h.conn as any).handleEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' });
    (h.conn as any).finishLiveAbnormally('cancelled');
    const closed = h.msgs.filter((m: any) => m.type === 'run-summary' && m.status !== 'running') as any[];
    check('Stop asks the child to end the turn and spare its background agents and workflows',
      h.stdin.some((line: any) => line.type === 'control_request' && line.request?.subtype === 'interrupt'
        && line.request.cancel_queued === true && line.request.spare_background_tasks === true),
      JSON.stringify(h.stdin.filter((line: any) => line.type === 'control_request')));
    check('abnormal close: Stop emits exactly one cancelled summary before Idle',
      h.stdin.some((line: any) => line.type === 'control_request' && line.request?.subtype === 'interrupt')
        && closed.length === 1 && closed[0].status === 'cancelled'
        && h.msgs.findIndex((m: any) => m.type === 'run-summary') < h.msgs.findIndex((m: any) => m.type === 'status' && m.status === 'idle'),
      JSON.stringify(h.msgs));
    await h.conn.close();
  }
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'child exits' });
    const proc = (h.conn as any).proc;
    h.msgs.length = 0;
    (h.conn as any).handleChildExit(proc);
    (h.conn as any).handleChildExit(proc);
    const closed = h.msgs.filter((m: any) => m.type === 'run-summary' && m.status !== 'running') as any[];
    check('abnormal close: current child exit emits exactly one error summary before Idle',
      closed.length === 1 && closed[0].status === 'error'
        && h.msgs.findIndex((m: any) => m.type === 'run-summary') < h.msgs.findIndex((m: any) => m.type === 'status' && m.status === 'idle'),
      JSON.stringify(h.msgs));
    await h.conn.close();
  }
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'owned live run' });
    h.msgs.length = 0;
    h.append(userLine('foreign-user', 'foreign writer'));
    h.drain();
    (h.conn as any).finishLiveAbnormally('cancelled');
    const closed = h.msgs.filter((m: any) => m.type === 'run-summary' && m.status !== 'running') as any[];
    check('abnormal close: drive demotion emits exactly one cancelled summary before Idle',
      (h.conn as any).demoted === true && closed.length === 1 && closed[0].status === 'cancelled'
        && h.msgs.findIndex((m: any) => m.type === 'run-summary') < h.msgs.findIndex((m: any) => m.type === 'status' && m.status === 'idle'),
      JSON.stringify(h.msgs));
    await h.conn.close();
  }

  // ── a live model switch: the CLI's own `/model` record is not a second writer ───────────────────
  // Recorded on Claude Code 2.1.310: `set_model` on a warm child writes a meta caveat, a `/model
  // <model>` command row and its stdout row to the transcript. The broker-level fake writes no
  // transcript, so the echo tail's verdict on those rows can only be checked here.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'first turn' });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
    const sending = h.conn.sendPrompt({ text: 'on sonnet now', model: { providerID: 'anthropic', modelID: 'sonnet' } } as any);
    let request: any;
    for (let i = 0; i < 200 && !request; i++) {
      request = h.stdin.find((line: any) => line.type === 'control_request' && line.request?.subtype === 'set_model');
      if (!request) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: request?.request_id } });
    await sending;
    h.append(userLine('switch-1', 'first turn', nowIso()));
    h.append({ type: 'user', uuid: 'switch-caveat', isMeta: true, timestamp: nowIso(), message: { role: 'user', content: '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</local-command-caveat>' } });
    h.append({ type: 'user', uuid: 'switch-command', timestamp: nowIso(), message: { role: 'user', content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>' } });
    h.append({ type: 'user', uuid: 'switch-stdout', timestamp: nowIso(), message: { role: 'user', content: '<local-command-stdout>Set model to `sonnet (claude-sonnet-5-5)`</local-command-stdout>' } });
    h.append(userLine('switch-2', 'on sonnet now', nowIso()));
    h.drain();
    const setModelAt = h.stdin.findIndex((line: any) => line.type === 'control_request' && line.request?.subtype === 'set_model');
    const promptAt = h.stdin.findIndex((line: any) => line.type === 'user' && JSON.stringify(line).includes('on sonnet now'));
    check('live model switch: the CLI\'s own /model record keeps the drive, and the switch precedes the prompt',
      (h.conn as any).demoted === false && setModelAt >= 0 && setModelAt < promptAt,
      JSON.stringify({ demoted: (h.conn as any).demoted, setModelAt, promptAt }));
    await h.conn.close();
  }

  // ── Stop and the sends around it ────────────────────────────────────────────────────────────────
  // A prompt sent while the child is still settling a Stop's interrupt waits for that turn's result,
  // then starts a turn of its own: written earlier, it would be queued behind a turn whose result
  // closes the run, and the child would then run it with nobody tracking it.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'long work' });
    await h.conn.runCommand('stop');
    const sending = h.conn.sendPrompt({ text: 'do this instead' });
    await settled();
    const early = wrote(h, 'do this instead');
    (h.conn as any).handleEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' });
    await sending;
    const row = h.um().find((m: any) => m.text === 'do this instead');
    const runs = h.msgs.filter((m: any) => m.type === 'run-summary').map((m: any) => m.status);
    check('Stop: a prompt sent before the interrupted result is written after it, as its own turn',
      !early && wrote(h, 'do this instead') && row && !row.queued && runs.join(',') === 'running,cancelled,running',
      JSON.stringify({ early, row, runs }));
    await h.conn.close();
  }

  // A prompt queued behind a running turn joins that turn's run, and the child's queue drop on Stop
  // makes the broker re-read what is pending: a dropped prompt never reaches the transcript, so its
  // row stays queued, and nothing else would release the session it holds. The child's answer names
  // no dropped prompt (recorded on 2.1.310: ours carry no uuid).
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'busy' });
    await h.conn.sendPrompt({ text: 'queued behind' });
    await h.conn.runCommand('stop');
    const interrupt = h.stdin.find((line: any) => line.type === 'control_request' && line.request?.subtype === 'interrupt');
    (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: interrupt?.request_id, response: { still_queued: [], cancelled: [] } } });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' });
    await settled();
    check('Stop: a queued prompt opens no second run, and a queue drop resets pending state',
      interrupt?.request?.cancel_queued === true && openRuns(h.msgs).length === 0
        && h.msgs.filter((m: any) => m.type === 'run-summary').length === 2
        && h.msgs.some((m: any) => m.type === 'history-reset'),
      JSON.stringify(h.msgs.filter((m: any) => m.type === 'run-summary' || m.type === 'history-reset')));
    await h.conn.close();
  }

  // Only an abort ends a stopped turn as cancelled. A turn that ended for another reason before the
  // interrupt landed keeps its own outcome, error text included.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'about to fail' });
    await h.conn.runCommand('stop');
    h.msgs.length = 0;
    (h.conn as any).handleEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'model_error', result: 'API Error: overloaded' });
    const closed = h.msgs.find((m: any) => m.type === 'run-summary') as any;
    check('Stop: a result that is not an abort keeps its own outcome',
      closed?.status === 'error' && h.msgs.some((m: any) => m.type === 'error'),
      JSON.stringify(h.msgs));
    await h.conn.close();
  }

  // Stop with no turn of ours running still reaches the child (it may be busy on its own), and arms
  // no kill: there is no turn for a result to settle.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'done already' });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
    await h.conn.runCommand('stop');
    check('Stop: with no turn running, the interrupt is sent and no kill is armed',
      h.stdin.some((line: any) => line.request?.subtype === 'interrupt') && (h.conn as any).interruptPending === undefined);
    await h.conn.close();
  }

  // ── live switches: ordering, ultracode, and an unanswered model switch ──────────────────────────
  // Sends run one at a time. A send behind a live switch must not reach the child before the switch
  // and the prompt that asked for it.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'first turn' });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
    const switching = h.conn.sendPrompt({ text: 'switched send', model: { providerID: 'anthropic', modelID: 'sonnet' } } as any);
    const plain = h.conn.sendPrompt({ text: 'plain send' });
    await settled();
    const early = wrote(h, 'plain send');
    const request = h.stdin.find((line: any) => line.type === 'control_request' && line.request?.subtype === 'set_model');
    (h.conn as any).handleEvent({ type: 'control_response', response: { subtype: 'success', request_id: request?.request_id, response: { model: 'claude-sonnet-5-5' } } });
    await Promise.all([switching, plain]);
    const at = (text: string) => h.stdin.findIndex((line: any) => line.type === 'user' && JSON.stringify(line).includes(text));
    const published = h.msgs.find((m: any) => m.type === 'metadata-update' && m.key === 'sessionInfo' && m.value?.currentModel) as any;
    check('live switch: a later send waits behind it, and the session reports the model the child resolved',
      !early && at('switched send') >= 0 && at('switched send') < at('plain send')
        && published?.value?.currentModel?.modelID === 'claude-sonnet-5-5',
      JSON.stringify({ early, switched: at('switched send'), plain: at('plain send'), published }));
    await h.conn.close();
  }

  // A launch clamps ultracode away on a model without it; a live model switch does the same.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'ultracode turn' });
    Object.assign(h.conn as any, { launchModel: 'opus', launchEffort: 'ultracode' });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
    h.answerControl = () => ({ subtype: 'success' });
    // Haiku 4.5 has no effort control at all (on 2.1.330 the `haiku` alias names Haiku 5.5, which has xhigh).
    await h.conn.sendPrompt({ text: 'on haiku', model: { providerID: 'anthropic', modelID: 'claude-haiku-4-5' } } as any);
    const settings = h.stdin.filter((line: any) => line.request?.subtype === 'apply_flag_settings').map((line: any) => line.request.settings);
    check('live switch: moving to a model without ultracode turns ultracode off',
      JSON.stringify(settings) === JSON.stringify([{ ultracode: false }]), JSON.stringify(settings));
    await h.conn.close();
  }

  // Fast mode follows what Claude reports. A rate limit only pauses it; a model without it ends it, with
  // nothing to tell somebody who changed the model themselves.
  {
    const h = newConn();
    const speeds = () => h.msgs.filter((m: any) => m.type === 'metadata-update' && m.value?.currentServiceTier)
      .map((m: any) => m.value.currentServiceTier);
    const notices = () => h.msgs.filter((m: any) => m.type === 'notice');
    const report = (state: string, reason?: string) => (h.conn as any).handleEvent({
      type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed',
      fast_mode_state: state, ...(reason ? { fast_mode_disabled_reason: reason } : {}),
    });
    await h.history();
    h.answerControl = () => ({ subtype: 'success' });
    await h.conn.sendPrompt({ text: 'standard turn' });
    report('off', 'sdk_opt_in_required');
    const unasked = speeds().length === 0 && notices().length === 0;
    await h.conn.sendPrompt({ text: 'fast turn', model: { providerID: 'anthropic', modelID: 'claude-opus-5-5', serviceTier: 'fast' } } as any);
    report('on');
    report('cooldown');
    report('off', 'pending');
    const kept = h.conn.info.currentServiceTier === 'fast';
    report('off');
    await settled();
    const settings = h.stdin.filter((line: any) => line.request?.subtype === 'apply_flag_settings').map((line: any) => line.request.settings);
    check('fast mode: a pause keeps it, and a model without it ends it quietly and for good',
      unasked && kept && JSON.stringify(speeds()) === JSON.stringify(['fast', 'default']) && notices().length === 0
        && JSON.stringify(settings) === JSON.stringify([{ fastMode: true }, { fastMode: false }]),
      JSON.stringify({ unasked, kept, speeds: speeds(), notices: notices(), settings }));
    await h.conn.close();
  }

  // A list that says why fast mode is unavailable offers it on no model.
  {
    const listed = [{ value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', supportsFastMode: true }];
    const tiers = (reason?: string) => claudeCatalogOptions(parseClaudeModels(listed, reason)!)[0]!.serviceTiers?.map((tier) => tier.id);
    check('fast mode: offered unless Claude already says it cannot serve it',
      JSON.stringify([tiers(), tiers('pending'), tiers('disabled_by_env'), tiers('not_first_party')])
        === JSON.stringify([['fast'], ['fast'], undefined, undefined]),
      JSON.stringify([tiers(), tiers('disabled_by_env')]));
    const both = resumeArgs('00000000-0000-4000-8000-000000000000', { model: 'claude-opus-5-5', effort: 'ultracode', fast: true, isDefault: true });
    check('fast mode: a launch passes one settings value, and none without a model',
      both.filter((arg) => arg === '--settings').length === 1
        && both[both.indexOf('--settings') + 1] === '{"ultracode":true,"fastMode":true}'
        && !resumeArgs('00000000-0000-4000-8000-000000000000', { fast: true, isDefault: true }).includes('--settings'),
      both.join(' '));
  }

  // A child that exits before answering `set_model` may still have written its `/model` row: the
  // relaunch that applies the switch must not read that row as a second writer.
  {
    const h = newConn();
    await h.history();
    await h.conn.sendPrompt({ text: 'first turn' });
    (h.conn as any).handleEvent({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
    const sending = h.conn.sendPrompt({ text: 'after a lost switch', model: { providerID: 'anthropic', modelID: 'sonnet' } } as any);
    await settled();
    (h.conn as any).handleChildExit((h.conn as any).proc);
    await sending;
    h.append(userLine('lost-1', 'first turn', nowIso()));
    h.append({ type: 'user', uuid: 'lost-command', timestamp: nowIso(), message: { role: 'user', content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>' } });
    h.append(userLine('lost-2', 'after a lost switch', nowIso()));
    h.drain();
    check('live switch: an unanswered model switch keeps its /model row accounted for',
      (h.conn as any).demoted === false && wrote(h, 'after a lost switch'),
      JSON.stringify({ demoted: (h.conn as any).demoted }));
    await h.conn.close();
  }

  // ── (q) symptom 4: a background-agent wake is OUR OWN CHILD's turn, never a foreign writer ───────
  // Real flow (docs-internal 2026-08-28 diagnosis): the spawn turn ends with end_turn, the subagent
  // finishes minutes later, and the SAME child appends `<task-notification>` + continuation assistant
  // rows outside any driven turn. Before this round the first such row demoted the drive.
  const assistantLine = (uuid: string, id: string, text: string, stop: string | null, timestamp = nowIso()): any =>
    ({ type: 'assistant', uuid, timestamp, message: { id, role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text }], stop_reason: stop } });
  const wakeLine = (uuid: string, timestamp = nowIso()): any =>
    ({ type: 'user', uuid, timestamp, origin: { kind: 'task-notification' }, message: { role: 'user', content: [{ type: 'text', text: '<task-notification>\n<task-id>t1</task-id>\n<summary>Agent "explore" finished</summary>\n</task-notification>' }] } });
  // Tail-only wake ownership and foreign-writer refusal are exercised through
  // the live-child scenario in test-claude-jsonl.ts. The old private-state
  // tests granted a wake ownership without any stdout evidence.
  {
    const h = newConn(); // ownership proof by stdout echo, independent of any notification
    (h.conn as any).handleEvent({ type: 'assistant', message: { id: 'msg_ours', role: 'assistant', content: [{ type: 'text', text: 'streamed by our child' }] } });
    h.append(assistantLine('t-1', 'msg_ours', 'streamed by our child', 'end_turn'));
    h.drain();
    check('q: a transcript row whose message id OUR child streamed never convicts', (h.conn as any).demoted === false);
    await h.conn.close();
  }
  {
    // A driven session learns of a background agent from its child's stdout, but an agent that finishes
    // while the session is busy is reported only on the transcript's queued carriers, never on stdout.
    // The echo tail is the one reader of those lines here; missing them left the agent's card Running.
    const h = newConn();
    const queued = '<task-notification>\n<task-id>bgdrive</task-id>\n<tool-use-id>toolu_bg_drive</tool-use-id>\n<status>completed</status>\n</task-notification>';
    (h.conn as any).handleEvent({ type: 'assistant', message: { id: 'msg_spawn', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bg_drive', name: 'Agent', input: { description: 'Drive bg', prompt: 'x', run_in_background: true } }], stop_reason: 'tool_use' } });
    (h.conn as any).handleEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bg_drive', content: [{ type: 'text', text: 'Async agent launched successfully. agentId: bgdrive (internal ID).' }] }] } });
    check('q: a driven background-agent launch is pending until it reports',
      (h.conn as any).backgroundToolUseIds.has('toolu_bg_drive') && !(h.conn as any).notifiedToolUseIds.has('toolu_bg_drive'));
    h.append({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso(), content: queued });
    h.drain();
    check('q: a queued notification on the transcript ends a driven background agent',
      (h.conn as any).notifiedToolUseIds.has('toolu_bg_drive'), JSON.stringify([...(h.conn as any).notifiedToolUseIds]));
    await h.conn.close();
  }
  {
    const h = newConn(); // the detector itself is intact
    h.append(assistantLine('f-1', 'msg_f', 'foreign with no window and no streamed id', null));
    h.drain();
    check('q: a bare foreign assistant row still demotes (detector unweakened)', (h.conn as any).demoted === true);
    await h.conn.close();
  }
  {
    const h = newConn(); // the stdout wake event opens a real turn: status, tracker run, result closes it
    await h.history(); // installs the live runtime tracker (as a real drive attach does)
    await h.conn.sendPrompt({ text: 'seed the owned child' });
    (h.conn as any).handleEvent({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 } });
    h.msgs.length = 0;
    const before = h.msgs.length;
    (h.conn as any).handleEvent(wakeLine('wake-live'));
    const after = h.msgs.slice(before);
    const running = after.filter((m: any) => m.type === 'run-summary' && m.status === 'running') as any[];
    check('q: a task-notification stdout event flips running + emits status running',
      (h.conn as any).running === true && after.some((m: any) => m.type === 'status' && m.status === 'running'), JSON.stringify(after));
    check('q: the continuation run opens on the wake line uuid with NO association keys (append-only holds)',
      running.length === 1 && running[0].turnId === 'wake-live' && running[0].userMessageKey === undefined && running[0].assistantMessageKey === undefined,
      JSON.stringify(running));
    check('q: the wake event itself never renders as a user bubble', !after.some((m: any) => m.type === 'user-message'), JSON.stringify(after));
    (h.conn as any).handleEvent(wakeLine('wake-live-2')); // repeat wake mid-turn is a no-op
    check('q: a second wake while the continuation runs opens nothing new',
      h.msgs.filter((m: any) => m.type === 'run-summary' && m.status === 'running').length === 1);
    (h.conn as any).handleEvent({ type: 'result', usage: { input_tokens: 5, output_tokens: 7 } });
    const done = h.msgs.filter((m: any) => m.type === 'run-summary' && m.status === 'done') as any[];
    check('q: result closes the continuation with a done summary and idle status',
      (h.conn as any).running === false && done.length === 1 && done[0].key === running[0].key
        && (h.msgs.filter((m: any) => m.type === 'status') as any[]).at(-1)?.status === 'idle', JSON.stringify(done));
    check('q: the live continuation opens and closes as a background run, so it never notifies',
      running[0].origin === 'background' && done[0].origin === 'background', JSON.stringify([running[0], done[0]]));
    await h.conn.close();
  }
  {
    const h = newConn(); // output between wakes fences the first live continuation
    await h.history();
    await h.conn.sendPrompt({ text: 'seed the owned child' });
    (h.conn as any).handleEvent({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 } });
    h.msgs.length = 0;
    (h.conn as any).handleEvent(wakeLine('wake-output-1'));
    (h.conn as any).handleEvent({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'wake-output-message' } },
    });
    (h.conn as any).handleEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'partial continuation output' },
      },
    });
    (h.conn as any).handleEvent(wakeLine('wake-output-2'));
    const summaries = h.msgs.filter((m: any) => m.type === 'run-summary') as any[];
    const first = summaries.filter((m) => m.turnId === 'wake-output-1');
    const second = summaries.filter((m) => m.turnId === 'wake-output-2');
    check('q: output-bearing live continuation is cancelled before the next wake opens',
      first[0]?.status === 'running'
        && first.filter((m) => m.status !== 'running').map((m) => m.status).join(',') === 'cancelled'
        && new Set(first.map((m) => m.key)).size === 1
        && second.map((m) => m.status).join(',') === 'running'
        && summaries.findIndex((m) => m.turnId === 'wake-output-1' && m.status === 'cancelled')
          < summaries.findIndex((m) => m.turnId === 'wake-output-2' && m.status === 'running'),
      JSON.stringify(summaries));
    (h.conn as any).handleEvent({ type: 'result', usage: { input_tokens: 5, output_tokens: 7 } });
    check('q: result closes the second output-fenced continuation, not the first',
      h.msgs.some((m: any) => m.type === 'run-summary' && m.turnId === 'wake-output-2' && m.status === 'done')
        && !h.msgs.some((m: any) => m.type === 'run-summary' && m.turnId === 'wake-output-1' && m.status === 'done'));
    await h.conn.close();
  }
  {
    const h = newConn(); // message_start with no driven turn open = autonomous turn (fallback trigger)
    await h.history();
    await h.conn.sendPrompt({ text: 'seed the owned child' });
    (h.conn as any).handleEvent({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 } });
    h.msgs.length = 0;
    (h.conn as any).handleEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_auto' } } });
    check('q: message_start outside a driven turn opens an autonomous turn and records the id',
      (h.conn as any).running === true && (h.conn as any).childStreamedMessageIds.has('msg_auto'),
      JSON.stringify(h.msgs.filter((m: any) => m.type === 'status')));
    await h.conn.close();
  }

  // ── a run Claude Code ends without a reply says why ─────────────────────────────────────
  // Both frames are Claude Code 2.1.332's own, captured from a scratch `-p` stream-json child
  // (2026-12-02); only the long usage block of the first is shortened to its zero counts.
  {
    // Resuming a session started in Code Mode, in a run without Code Mode: refused before any model
    // call, with the reason only in `errors`.
    const refused = {
      type: 'result', subtype: 'error_during_execution', duration_ms: 0, duration_api_ms: 0, is_error: true, num_turns: 0,
      stop_reason: null, session_id: '1c6545f1-970c-4d49-92a0-cb7a2a7754fe', total_cost_usd: 0,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, iterations: [] },
      modelUsage: {}, permission_denials: [], uuid: 'c7ae4602-afb3-49de-816d-8029123684a7',
      errors: ["Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings (the Agent SDK's settings option)."],
      result_index: 0,
    };
    const h = newConn();
    (h.conn as any).handleEvent(refused);
    const errors = h.msgs.filter((m: any) => m.type === 'error') as any[];
    check('a run refused before any model call shows its reason as one error',
      errors.length === 1 && errors[0].message === refused.errors[0],
      JSON.stringify(errors));
    // An aborted run shows no error, as in Claude Code's own engine. The captured aborted results
    // above carry no `errors`; these are given an entry so the check proves the abort is what
    // keeps them quiet. `aborted_elsewhere` is no reason a capture showed: it stands for any other
    // `aborted_*` a later build adds.
    for (const reason of ['aborted_streaming', 'aborted_tools', 'aborted_elsewhere']) {
      h.msgs.length = 0;
      (h.conn as any).handleEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: reason, errors: ['an entry added for this check'] });
      check(`an aborted run shows no error (${reason})`, !h.msgs.some((m: any) => m.type === 'error'), JSON.stringify(h.msgs));
    }

    // The run's transcript folder was full: sent after the turn's `result`, as the child exits.
    h.msgs.length = 0;
    (h.conn as any).handleEvent({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: ['fe20a544-c651-45ba-9b52-151a74cf42ae'], uuid: 'bb64d77b-44fe-4d5f-9527-94e82b3677de', session_id: 'fe20a544-c651-45ba-9b52-151a74cf42ae' });
    const lost = h.msgs.filter((m: any) => m.type === 'error') as any[];
    check('lost transcript writes show one error naming the full disk',
      lost.length === 1
        && lost[0].message === "Claude Code could not save all of this session's transcript because the disk is full (ENOSPC). If this session is resumed, part of the conversation may be missing.",
      JSON.stringify(lost));
    await h.conn.close();
  }
}

await main().catch((e) => check('test threw', false, String(e)));
rmSync(DIR, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
