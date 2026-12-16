import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@cosyncing/adapter-api';
import { ClaudeResumeConnection } from '../src/index.ts';

for (const existing of [true, false]) {
  test(`Drive completes after a stored-history attach (${existing ? 'existing' : 'new'} transcript)`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cosyncing-stored-drive-'));
    const previousHome = process.env.COSYNCING_HOME;
    process.env.COSYNCING_HOME = root;
    const path = join(root, 'fixture.jsonl');
    if (existing) writeFileSync(path, [
      { type: 'user', uuid: 'old-user', timestamp: '2026-10-14T10:00:00Z', message: { content: 'old turn' } },
      { type: 'assistant', uuid: 'old-answer', timestamp: '2026-10-14T10:00:01Z', message: {
        id: 'old-answer', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn',
      } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const connection = new ClaudeResumeConnection(
      { configDir: root, projectsRoot: root, bin: 'unused', isDefault: true }, path,
      { id: 'fixture', title: 'fixture', tool: 'claude', status: 'idle', attachMode: 'resume' },
    );
    const frames: AgentMessage[] = [];
    const drive = connection as any;
    drive.handlers.add((message: AgentMessage) => frames.push(message));
    // Exercise the real send/result mapping without launching a model process.
    drive.proc = { stdin: { write: () => true, end: () => {} }, kill: () => {}, killed: false };
    connection.getHistory = async () => { throw new Error('full replay must not seed Drive'); };
    try {
      await connection.openHistorySnapshot();
      await connection.sendPrompt({ text: 'new turn' });
      const running = frames.find((message) => message.type === 'run-summary' && message.status === 'running');
      assert(running?.type === 'run-summary');
      await connection.openHistorySnapshot(); // A refresh must preserve the live turn.
      drive.handleEvent({ type: 'result', is_error: false, usage: { input_tokens: 7, output_tokens: 3 } });
      const done = frames.find((message) => message.type === 'run-summary' && message.status === 'done');
      assert(done?.type === 'run-summary');
      assert.equal(done.key, running.key);
      assert.equal(done.tokens?.output, 3);
      const totals = frames.findLast((message) => message.type === 'metadata-update' && message.key === 'runtimeTotals');
      assert(totals?.type === 'metadata-update');
      assert.equal((totals.value as { turnCount: number }).turnCount, existing ? 2 : 1);
    } finally {
      await connection.close();
      if (previousHome === undefined) delete process.env.COSYNCING_HOME;
      else process.env.COSYNCING_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('stored-history Drive updates tasks created before attach', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-stored-tasks-'));
  const previousHome = process.env.COSYNCING_HOME;
  process.env.COSYNCING_HOME = root;
  const path = join(root, 'fixture.jsonl');
  writeFileSync(path, [
    { type: 'assistant', uuid: 'create', message: { content: [{ type: 'tool_use', id: 'create', name: 'TaskCreate', input: { subject: 'Existing task' } }] } },
    { type: 'user', uuid: 'created', message: { content: [{ type: 'tool_result', tool_use_id: 'create', content: 'Task #9 created successfully: Existing task' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const connection = new ClaudeResumeConnection(
    { configDir: root, projectsRoot: root, bin: 'unused', isDefault: true }, path,
    { id: 'fixture', title: 'fixture', tool: 'claude', status: 'idle', attachMode: 'resume' },
  );
  const frames: AgentMessage[] = [];
  const drive = connection as any;
  drive.handlers.add((message: AgentMessage) => frames.push(message));
  try {
    await connection.openHistorySnapshot();
    drive.handleEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'update', name: 'TaskUpdate', input: { taskId: '9', status: 'completed' } }] } });
    drive.handleEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'update', content: 'Updated task #9 status' }] } });
    const state = frames.findLast((message) => message.type === 'task-list-state');
    assert(state?.type === 'task-list-state');
    assert.deepEqual(state.items, [{ id: '9', title: 'Existing task', status: 'done' }]);
    const snapshot = await connection.openHistorySnapshot();
    assert(snapshot);
    const read = await snapshot.reader.read(Array.from({ length: snapshot.count }, (_, i) => i));
    assert(read && !('refusal' in read));
    const original = read.messages.findLast((message) => message.type === 'task-list-state');
    assert(original?.type === 'task-list-state');
    assert.equal(original.items[0]?.status, 'open', 'live state must not mutate the persisted replay checkpoint');
  } finally {
    await connection.close();
    if (previousHome === undefined) delete process.env.COSYNCING_HOME;
    else process.env.COSYNCING_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a background agent resumed with SendMessage stays a running card on a stored-history Drive attach', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-stored-rounds-'));
  const previousHome = process.env.COSYNCING_HOME;
  process.env.COSYNCING_HOME = root;
  const path = join(root, 'fixture.jsonl');
  const notification = (taskId: string, toolUseId: string): string =>
    `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>`;
  const resumedAt = '2026-12-15T05:46:12.346Z';
  // The shape of a coordinator that reuses one lane: launch, first report, resume, and a late report
  // naming the launch again (an earlier round's), all before the parent's turn ends.
  writeFileSync(path, [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-11T13:52:00Z', message: { content: 'run the lanes' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-11T13:53:00Z', message: { id: 'a1', content: [{ type: 'tool_use', id: 'launch', name: 'Agent', input: { description: 'Lane C', run_in_background: true } }] } },
    { type: 'user', uuid: 'r1', timestamp: '2026-12-11T13:53:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'launch', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: lanec (internal ID)' }] }] } },
    { type: 'user', uuid: 'n1', timestamp: '2026-12-11T14:00:00Z', origin: { kind: 'task-notification' }, message: { content: notification('lanec', 'launch') } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-15T05:46:11Z', message: { id: 'a2', content: [{ type: 'tool_use', id: 'resume1', name: 'SendMessage', input: { to: 'lanec', message: 'next task' } }] } },
    { type: 'user', uuid: 'r2', timestamp: resumedAt, toolUseResult: { success: true, message: 'Resuming agent lanec', resumedAgentId: 'lanec', revivedAgentId: 'lanec' }, message: { content: [{ type: 'tool_result', tool_use_id: 'resume1', content: [{ type: 'text', text: '{"success":true,"message":"Resuming agent lanec"}' }] }] } },
    { type: 'user', uuid: 'n2', timestamp: '2026-12-15T05:46:20Z', origin: { kind: 'task-notification' }, message: { content: notification('lanec', 'launch') } },
    { type: 'assistant', uuid: 'a3', timestamp: '2026-12-15T05:46:30Z', message: { id: 'a3', content: [{ type: 'text', text: 'Lane C resumed.' }], stop_reason: 'end_turn' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const subagents = join(root, 'fixture', 'subagents');
  mkdirSync(subagents, { recursive: true });
  writeFileSync(join(subagents, 'agent-lanec.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Lane C', toolUseId: 'launch', requestShape: 'background' }));
  // Round one ended on final text; the resume lands as a prompt, and round two sits in a tool call.
  writeFileSync(join(subagents, 'agent-lanec.jsonl'), [
    { type: 'user', timestamp: '2026-12-11T13:53:04Z', message: { content: 'You are lane C.' } },
    { type: 'assistant', timestamp: '2026-12-11T13:59:00Z', message: { id: 'c1', content: [{ type: 'text', text: 'Round one report.' }] } },
    { type: 'user', timestamp: '2026-12-15T05:46:12.325Z', message: { content: 'The coordinator sent a message while you were working:\nnext task' } },
    { type: 'assistant', timestamp: '2026-12-15T05:46:17Z', message: { id: 'c2', content: [{ type: 'tool_use', id: 'wait', name: 'Bash', input: { command: 'gh run watch' } }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const connection = new ClaudeResumeConnection(
    { configDir: root, projectsRoot: root, bin: 'unused', isDefault: true }, path,
    { id: 'fixture', title: 'fixture', tool: 'claude', status: 'idle', attachMode: 'resume' },
  );
  const frames: AgentMessage[] = [];
  const drive = connection as any;
  drive.handlers.add((message: AgentMessage) => frames.push(message));
  drive.proc = { stdin: { write: () => true, end: () => {} }, kill: () => {}, killed: false };
  const card = (from: readonly AgentMessage[]) =>
    from.findLast((message) => message.type === 'agent-activity' && message.key === 'agent:launch');
  try {
    await connection.openHistorySnapshot();
    const attached = card(frames);
    assert(attached?.type === 'agent-activity');
    assert.equal(attached.status, 'running', 'the launch\'s first report must not end a later round');
    assert.equal(attached.startedAtMs, Date.parse(resumedAt), 'a resumed round is timed from its resume');

    // The client drops running cards when a turn ends; a background round must come straight back.
    const before = frames.length;
    drive.handleEvent({ type: 'result', is_error: false, usage: { input_tokens: 7, output_tokens: 3 } });
    const after = frames.slice(before);
    const idle = after.findIndex((message) => message.type === 'status' && message.status === 'idle');
    assert(idle >= 0);
    const resent = card(after.slice(idle + 1));
    assert(resent?.type === 'agent-activity', 'the running card follows the turn-end status');
    assert.equal(resent.status, 'running');

    // The round's own report, queued while the parent was busy, ends it.
    appendFileSync(path, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-15T06:30:00Z', content: notification('lanec', 'resume1') }) + '\n');
    const snapshot = await connection.openHistorySnapshot();
    assert(snapshot);
    const read = await snapshot.reader.read(Array.from({ length: snapshot.count }, (_, i) => i));
    assert(read && !('refusal' in read));
    const ended = card(read.messages);
    assert(ended?.type === 'agent-activity');
    assert.equal(ended.status, 'done');
  } finally {
    await connection.close();
    if (previousHome === undefined) delete process.env.COSYNCING_HOME;
    else process.env.COSYNCING_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
