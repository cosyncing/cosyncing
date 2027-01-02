import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeObserveConnection } from '../src/index.ts';
import type { AgentMessage } from '@cosyncing/adapter-api';

test('stored history drains notifications received during indexing without another file event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-stored-tail-'));
  const previousHome = process.env.COSYNCING_HOME;
  process.env.COSYNCING_HOME = root;
  const path = join(root, 'fixture.jsonl');
  const row = (i: number) => JSON.stringify({ type: 'user', uuid: `user-${i}`, message: { content: `row ${i}` } }) + '\n';
  writeFileSync(path, row(0));
  const connection = new ClaudeObserveConnection(path, {
    id: 'fixture', title: 'fixture', tool: 'claude', status: 'idle', attachMode: 'observe',
  });
  // Control the file notifications and pause precisely after a prefix has been
  // captured; filesystem debounce timing cannot exercise this race reliably.
  const tail = connection as unknown as {
    drainTail(): void;
    storedTailFlight?: Promise<void>;
    handlers: Set<(message: AgentMessage) => void>;
  };
  let release: (() => void) | undefined;
  try {
    await connection.openHistorySnapshot();
    const seen: string[] = [];
    tail.handlers.add((message) => { if (message.type === 'user-message') seen.push(message.text); });
    const open = connection.openHistorySnapshot.bind(connection);
    let entered!: () => void;
    const captured = new Promise<void>((resolve) => { entered = resolve; });
    const paused = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    connection.openHistorySnapshot = async () => {
      const snapshot = await open();
      if (first) { first = false; entered(); await paused; }
      return snapshot;
    };
    appendFileSync(path, row(1));
    tail.drainTail();
    await captured;
    appendFileSync(path, row(2));
    tail.drainTail();
    tail.drainTail(); // Multiple notifications must coalesce, not duplicate rows.
    release!();
    await tail.storedTailFlight;
    assert.deepEqual(seen, ['row 1', 'row 2']);
  } finally {
    release?.();
    await connection.close();
    if (previousHome === undefined) delete process.env.COSYNCING_HOME;
    else process.env.COSYNCING_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test('stored terminal queue is transient and delivery follows the intervening work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-steer-tail-'));
  const previousHome = process.env.COSYNCING_HOME;
  process.env.COSYNCING_HOME = root;
  const path = join(root, 'fixture.jsonl');
  const append = (row: unknown) => appendFileSync(path, JSON.stringify(row) + '\n');
  append({ type: 'user', uuid: 'opener', message: { content: 'build' } });
  const open = () => new ClaudeObserveConnection(path, {
    id: 'fixture', title: 'fixture', tool: 'claude', status: 'idle', attachMode: 'observe',
  });
  let connection = open();
  const read = async () => {
    const snapshot = await connection.openHistorySnapshot();
    assert(snapshot);
    const rows = await snapshot.reader.read(Array.from({ length: snapshot.count }, (_, i) => i));
    assert(rows && !('refusal' in rows));
    return { stable: snapshot.stableCount, rows: rows.messages };
  };
  try {
    const before = await read();
    append({ type: 'queue-operation', operation: 'enqueue', content: 'lint', timestamp: '2026-10-10T10:00:00Z' });
    const waiting = await read();
    assert.equal(waiting.stable, before.stable);
    const queued = waiting.rows.at(-1);
    assert(queued?.type === 'user-message' && queued.queued);
    await connection.close();
    connection = open();
    assert.deepEqual((await read()).rows, waiting.rows);
    append({ type: 'assistant', uuid: 'work', message: { id: 'work', content: [{ type: 'text', text: 'still building' }] } });
    const delivery = { type: 'attachment', isSidechain: false, uuid: 'native',
      attachment: { type: 'queued_command', origin: { kind: 'human' }, commandMode: 'prompt', delivery_id: 'one', prompt: 'lint' } };
    append(delivery);
    append({ ...delivery, uuid: 'duplicate' });
    const delivered = await read();
    const users = delivered.rows.filter((m) => m.type === 'user-message');
    assert.equal(users.length, 2);
    assert.equal(users[1]?.key, queued.key);
    assert.equal(users[1]?.steeringId, 'one');
    assert.equal(users[1]?.turnId, 'opener');
    assert(!users[1]?.queued);
    assert.equal(delivered.rows.at(-1), users[1]);
    assert(delivered.rows.some((m) => m.type === 'model-output' && m.text === 'still building'));
    assert.equal(delivered.rows.filter((m) => m.type === 'run-summary').length, 1);
    append({ ...delivery, uuid: 'other', attachment: { ...delivery.attachment, delivery_id: 'another' } });
    const cold = await read();
    assert(cold.rows.some((m) => m.type === 'user-message' && m.steeringId === 'another' && m.turnId === 'opener'));
    append({ type: 'queue-operation', operation: 'enqueue', content: 'draft', timestamp: '2026-10-10T10:01:00Z' });
    append({ type: 'queue-operation', operation: 'remove', content: 'draft' });
    append({ type: 'user', uuid: 'later', message: { content: 'next turn' } });
    await read();
    await connection.close();
    connection = open();
    const reopened = await read();
    const prompts = reopened.rows.filter((m) => m.type === 'user-message');
    assert.deepEqual(prompts.slice(-2).map((m) => [m.text, Boolean(m.queued)]), [['draft', true], ['next turn', false]]);
    assert.equal(reopened.stable, reopened.rows.length);
    // Claude queues prompts of its own and delivers them as meta rows (2.1.291 to 2.1.358). They
    // settle and open a run like a typed prompt; a meta row nothing queued stays hidden.
    const resume = 'Your claude.ai usage limit has reset. Continue the task.';
    append({ type: 'queue-operation', operation: 'enqueue', content: resume, timestamp: '2026-10-10T11:00:00Z' });
    const held = (await read()).rows.at(-1);
    assert(held?.type === 'user-message' && held.queued);
    append({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-10-10T11:00:00Z' });
    append({ type: 'user', uuid: 'auto', isMeta: true, origin: { kind: 'auto-continuation' }, turnOrigin: 'auto_continuation',
      timestamp: '2026-10-10T11:00:01Z', message: { role: 'user', content: resume } });
    append({ type: 'user', uuid: 'note', isMeta: true, turnCompanion: true, message: { role: 'user', content: 'Earlier notes no longer apply.' } });
    await read();
    await connection.close();
    connection = open();
    const resumed = await read();
    const own = resumed.rows.filter((m) => m.type === 'user-message' && m.key === held.key);
    assert.deepEqual(own.map((m) => m.type === 'user-message' && [m.text, m.turnId, Boolean(m.queued)]), [[resume, 'auto', false]]);
    assert(!resumed.rows.some((m) => m.type === 'user-message' && m.text.startsWith('Earlier notes')));
    assert(resumed.rows.some((m) => m.type === 'run-summary' && m.turnId === 'auto' && m.status === 'running'));
    assert.equal(resumed.stable, resumed.rows.length);
    // What the app sent through the mod into a running turn is a `plugin_note` (2.1.330 to 2.1.358).
    const note = (rowUuid: string, attachment: object) => append({ type: 'attachment', isSidechain: false, uuid: `line-${rowUuid}`,
      timestamp: '2026-10-10T11:05:00Z', attachment: { type: 'plugin_note', plugin: 'cosyncing-claude', rowUuid, ...attachment } });
    note('taken', { content: ['use the staging host'], sentAs: 'system' });
    note('kept', { content: [], heldContent: ['and tag it'] });
    const steered = await read();
    const steer = steered.rows.find((m) => m.type === 'user-message' && m.steeringId === 'taken');
    assert(steer?.type === 'user-message');
    assert.deepEqual([steer.text, steer.turnId, Boolean(steer.queued)], ['use the staging host', 'auto', false]);
    const kept = steered.rows.at(-1);
    assert(kept?.type === 'user-message' && kept.queued && kept.text === 'and tag it');
    assert.equal(steered.stable, steered.rows.length - 1);
    // The held one survives a reopen, and is delivered into the turn that is open by then.
    await connection.close();
    connection = open();
    append({ type: 'user', uuid: 'after', timestamp: '2026-10-10T12:00:00Z', message: { content: 'ship it' } });
    note('kept', { content: ['and tag it'], sentAs: 'beside' });
    const tagged = await read();
    assert.deepEqual(tagged.rows.filter((m) => m.type === 'user-message' && m.key === kept.key)
      .map((m) => m.type === 'user-message' && [Boolean(m.queued), m.steeringId, m.turnId]), [[false, 'kept', 'after']]);
    assert.equal(tagged.rows.at(-1)?.type, 'user-message');
    assert.equal(tagged.stable, tagged.rows.length);
  } finally {
    await connection.close();
    if (previousHome === undefined) delete process.env.COSYNCING_HOME;
    else process.env.COSYNCING_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
