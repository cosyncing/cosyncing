#!/usr/bin/env bun
export {};
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import type { AgentMessage } from '@cosyncing/adapter-api';
import { mapKiloPart, validateKiloMessage, validateKiloPart } from '../src/mapping.ts';
import { discoverKiloStore, readKiloHistory } from '../src/store.ts';
import { buildKiloFixtureTree } from './fixtures/database.ts';

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const text = mapKiloPart({ id: 'p1', type: 'text', text: 'answer' })[0];
const thought = mapKiloPart({ id: 'p2', type: 'reasoning', text: 'thought' })[0];
check('text and reasoning retain provider-issued part identity',
  text?.type === 'model-output' && text.key === 'p1'
    && thought?.type === 'thinking' && thought.key === 'p2');

const tool = mapKiloPart({
  id: 'p3', type: 'tool', callID: 'call-1', tool: 'read',
  state: { status: 'completed', input: { filePath: 'src/a.ts' }, output: 'ok' },
});
// A finished tool keeps its call beside its result in history, as the live stream emitted it.
const toolResult = tool.find((message) => message.type === 'tool-result');
check('a synthetic shared-lineage tool shape preserves canonical read semantics without claiming Kilo capture',
  tool.length === 2
    && tool[0]?.type === 'tool-call' && tool[0].callId === 'call-1'
    && toolResult?.type === 'tool-result'
    && toolResult.callId === 'call-1'
    && toolResult.semantic?.kind === 'file-read'
    && toolResult.semantic.path === 'src/a.ts',
  JSON.stringify(tool));

check('measured step boundary parts remain non-rendering lifecycle records',
  mapKiloPart({ type: 'step-start' }).length === 0 && mapKiloPart({ type: 'step-finish' }).length === 0);

check('empty measured content parts remain non-rendering instead of becoming unknown context',
  mapKiloPart({ id: 'empty-text', type: 'text', text: '' }).length === 0
    && mapKiloPart({ id: 'empty-reasoning', type: 'reasoning', text: '' }).length === 0);

check('malformed nested tool fields fail the Kilo storage validator before shared mapping',
  !validateKiloPart({
    id: 'bad-tool', type: 'tool', tool: 'bash',
    state: { status: 'completed', input: { command: { bad: true } }, output: 'ok', metadata: {} },
  }));

const traces: string[] = [];
const unknown = mapKiloPart({ type: 'future-kilo-part', secret: 'withheld' }, true,
  (event) => traces.push(`${event.op}:${event.detail}`));
check('unknown parts become named neutral context and trace, never human text',
  unknown[0]?.type === 'event' && traces.some((trace) => trace.startsWith('unknown-part:')),
  JSON.stringify({ unknown, traces }));

// Captured tool parts (fixtures/kilo-tools.json: the kilo.db rows of one prompt that called each
// native tool, on 7.4.23, 7.5.16 and 7.8.40, and the live frames of one bash call on 7.8.40).
interface CapturedRow { id: string; message_id?: string; time_created: number; time_updated: number; data: Record<string, any> }
interface CapturedSession { sessionID: string; messages: CapturedRow[]; parts: CapturedRow[]; liveBash?: any[]; inbox?: CapturedSession }
const captured = JSON.parse(readFileSync(new URL('./fixtures/kilo-tools.json', import.meta.url), 'utf8')) as Record<string, CapturedSession>;
const CAPTURED_VERSIONS = ['v7.4.23', 'v7.5.16', 'v7.8.40'] as const;
type ToolRow = Extract<AgentMessage, { type: 'tool-call' | 'tool-result' }>;
const toolParts = (version: string) => captured[version]!.parts.filter((row) => row.data.type === 'tool');
const mapRow = (row: CapturedRow) => mapKiloPart({ id: row.id, messageID: row.message_id, ...row.data });
const resultOf = (rows: AgentMessage[]) => rows.find((row): row is Extract<AgentMessage, { type: 'tool-result' }> => row.type === 'tool-result');
const callOf = (rows: AgentMessage[]) => rows.find((row): row is Extract<AgentMessage, { type: 'tool-call' }> => row.type === 'tool-call');

for (const version of CAPTURED_VERSIONS) {
  const session = captured[version]!;
  const invalidMessages = session.messages.filter((row) => !validateKiloMessage(row.data)).map((row) => row.id);
  const invalidParts = session.parts.filter((row) => !validateKiloPart(row.data)).map((row) => `${row.data.type}:${row.data.tool ?? ''}`);
  check(`every captured ${version} message and part of a tool-calling turn passes the Kilo storage validators`,
    session.messages.length === 12 && session.parts.length === 34
      && invalidMessages.length === 0 && invalidParts.length === 0,
    JSON.stringify({ invalidMessages, invalidParts }));
}

const projected = (version: string) => toolParts(version).map((row) =>
  JSON.stringify(mapRow(row).map((message) => {
    const { callId: _callId, ...rest } = message as ToolRow;
    return rest;
  })));
check('the captured tool parts of 7.4.23, 7.5.16 and 7.8.40 map to the same canonical rows',
  toolParts('v7.4.23').length === 10
    && CAPTURED_VERSIONS.every((version) => JSON.stringify(projected(version)) === JSON.stringify(projected('v7.8.40'))),
  CAPTURED_VERSIONS.map((version) => projected(version).length).join(','));

const capturedTool = (tool: string, pick: (row: CapturedRow) => boolean = () => true) => {
  const row = toolParts('v7.8.40').find((candidate) => candidate.data.tool === tool && pick(candidate));
  return row ? mapRow(row) : [];
};
/** A row's tool semantic, read field by field (`ToolSemantic` is a union over its `kind`). */
const semanticOf = (row: ToolRow | undefined) => (row?.semantic ?? {}) as Record<string, unknown>;
const bashOk = capturedTool('bash', (row) => row.data.state.metadata?.exit === 0);
const bashOkResult = resultOf(bashOk);
check('a captured bash call maps to a command row with its output and exit code',
  semanticOf(callOf(bashOk)).kind === 'command' && semanticOf(callOf(bashOk)).command === 'echo TOOL_OK'
    && bashOkResult?.result === 'TOOL_OK\n' && bashOkResult.exitCode === 0 && bashOkResult.isError === false,
  JSON.stringify(bashOk));
const bashFailed = resultOf(capturedTool('bash', (row) => row.data.state.metadata?.exit === 3));
check('a captured bash call that exits 3 is a failed command with its stderr and exit code',
  bashFailed?.isError === true && bashFailed.exitCode === 3 && bashFailed.result === 'TOOL_ERR\n'
    && semanticOf(bashFailed).kind === 'command' && semanticOf(bashFailed).state === 'failed',
  JSON.stringify(bashFailed));
const written = resultOf(capturedTool('write'));
check('a captured write result names the written file and its change, as the write auto-surface reads it',
  written?.toolName === 'write' && written.isError === false && written.pending === false
    && written.path === '/fixture/workspace/report.html'
    && written.fileChanges?.[0]?.path === '/fixture/workspace/report.html'
    && written.fileChanges[0]?.additions === 2 && written.fileChanges[0]?.deletions === 0
    && written.diff?.includes('+<p>alpha</p>') === true,
  JSON.stringify(written));
const read = capturedTool('read', (row) => row.data.state.status === 'completed');
const readResult = resultOf(read);
check('a captured read is a file read of its path with Kilo\'s preview',
  semanticOf(callOf(read)).kind === 'file-read' && semanticOf(callOf(read)).path === '/fixture/workspace/report.html'
    && semanticOf(readResult).preview === '<h1>report</h1>\n<p>alpha</p>'
    && String(readResult?.result).includes('1: <h1>report</h1>'),
  JSON.stringify(read));
const edited = resultOf(capturedTool('edit'));
check('a captured edit result carries its diff and line counts',
  edited?.path === '/fixture/workspace/report.html' && edited.fileChanges?.[0]?.additions === 1
    && edited.fileChanges[0]?.deletions === 1 && edited.diff?.includes('+<p>beta</p>') === true,
  JSON.stringify(edited));
const globbed = resultOf(capturedTool('glob'));
const grepped = resultOf(capturedTool('grep'));
check('captured glob and grep results are searches with Kilo\'s counts',
  semanticOf(globbed).kind === 'search' && semanticOf(globbed).fileCount === 1
    && semanticOf(grepped).kind === 'search' && semanticOf(grepped).query === 'beta'
    && semanticOf(grepped).scope === '*.html' && semanticOf(grepped).matchCount === 1,
  JSON.stringify({ globbed, grepped }));
const todos = capturedTool('todowrite');
const todo = todos[0];
check('a captured todowrite is the task list it set',
  todos.length === 1 && todo?.type === 'task-list-state'
    && JSON.stringify(todo.items.map((item) => [item.title, item.status]))
      === JSON.stringify([['Check the report', 'done'], ['Ship the report', 'in-progress']]),
  JSON.stringify(todos));
const missing = resultOf(capturedTool('read', (row) => row.data.state.status === 'error'));
check('a captured read of a missing file is a failed read with Kilo\'s error',
  missing?.isError === true && missing.result === 'File not found: /fixture/workspace/missing.txt'
    && missing.path === '/fixture/workspace/missing.txt',
  JSON.stringify(missing));
const fetched = resultOf(capturedTool('webfetch'));
check('a captured webfetch is a web lookup of its address',
  semanticOf(fetched).kind === 'web' && semanticOf(fetched).url === 'http://fixture.invalid/page'
    && fetched?.isError === false,
  JSON.stringify(fetched));

const liveFrames = (captured['v7.8.40']!.liveBash ?? []).map((frame) => frame.properties.part);
const liveRows = liveFrames.map((part) => mapKiloPart(part, false));
check('the captured live frames of one bash call map pending, then running, then the finished result',
  liveFrames.length >= 3 && liveFrames[0].state.status === 'pending'
    && resultOf(liveRows[0]!)?.pending === true
    && liveRows.some((rows, index) => liveFrames[index].state.status === 'running'
      && semanticOf(callOf(rows)).state === 'running' && resultOf(rows)?.pending === true)
    && liveFrames.at(-1).state.status === 'completed'
    && resultOf(liveRows.at(-1)!)?.pending === false && resultOf(liveRows.at(-1)!)?.exitCode === 0
    && new Set(liveRows.flatMap((rows) => rows.map((row) => (row as ToolRow).callId))).size === 1,
  JSON.stringify(liveFrames.map((part) => part.state.status)));

// The same rows, read as stored sessions through the store's own SQLite reader: the tool turn, and the
// captured prompt that named two files under `.cosyncing/inbox` by path (how a file reaches Kilo).
const storeTree = buildKiloFixtureTree();
try {
  const database = new Database(storeTree.databasePath);
  const plant = (session: CapturedSession, title: string): void => {
    database.query(`insert into session
      (id, parent_id, slug, directory, title, model, revert, agent, time_created, time_updated, time_archived)
      values (?, null, ?, ?, ?, ?, null, ?, ?, ?, null)`)
      .run(session.sessionID, title, join(storeTree.dataRoot, 'workspace'), title,
        JSON.stringify({ id: 'fixture', providerID: 'fixture', variant: 'default' }), 'code',
        session.messages[0]!.time_created, session.messages.at(-1)!.time_updated);
    for (const row of session.messages) {
      database.query('insert into message values (?, ?, ?, ?, ?)')
        .run(row.id, session.sessionID, row.time_created, row.time_updated, JSON.stringify(row.data));
    }
    for (const row of session.parts) {
      database.query('insert into part values (?, ?, ?, ?, ?, ?)')
        .run(row.id, row.message_id!, session.sessionID, row.time_created, row.time_updated, JSON.stringify(row.data));
    }
  };
  const tools = captured['v7.8.40']!;
  const inbox = tools.inbox!;
  plant(tools, 'tools');
  plant(inbox, 'inbox');
  database.close();
  const stored = await discoverKiloStore({ env: { KILO_DATA_DIR: storeTree.dataRoot }, homeDir: storeTree.root });
  const historyOf = async (id: string) => {
    const session = stored.find((candidate) => candidate.id === id);
    return session ? await readKiloHistory(session) : undefined;
  };
  const history = await historyOf(tools.sessionID);
  const storedResults = (history?.messages ?? []).filter((row): row is Extract<AgentMessage, { type: 'tool-result' }> => row.type === 'tool-result');
  check('a stored session of the captured tool rows reads whole, with every tool result in it',
    !!history && storedResults.length === 9
      && storedResults.some((row) => row.toolName === 'bash' && row.exitCode === 3 && row.isError === true)
      && storedResults.some((row) => row.toolName === 'write' && row.path === '/fixture/workspace/report.html')
      && history.messages.some((row) => row.type === 'task-list-state'),
    JSON.stringify(storedResults.map((row) => [row.toolName, row.isError])));
  const inboxHistory = await historyOf(inbox.sessionID);
  const sentText = inbox.parts.find((row) => row.message_id === inbox.messages[0]!.id && row.data.type === 'text')?.data.text;
  const readPaths = (inboxHistory?.messages ?? []).flatMap((row) => row.type === 'tool-call' && row.toolName === 'read'
    ? [String(semanticOf(row).path)] : []);
  check('a captured prompt naming inbox files is stored as sent, and Kilo read each file from its path',
    typeof sentText === 'string'
      && sentText.endsWith('Attached file(s) - read them from these paths:\n'
        + '- notes.txt (text/plain) -> `/fixture/workspace/.cosyncing/inbox/notes.txt`\n'
        + '- dot.png (image/png) -> `/fixture/workspace/.cosyncing/inbox/dot.png`')
      && inboxHistory?.messages.filter((row) => row.type === 'user-message').map((row) => (row as { text?: string }).text)
        .join('|') === sentText
      && readPaths.includes('/fixture/workspace/.cosyncing/inbox/notes.txt')
      && readPaths.includes('/fixture/workspace/.cosyncing/inbox/dot.png'),
    JSON.stringify({ sentText, readPaths }));
} finally {
  storeTree.cleanup();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
