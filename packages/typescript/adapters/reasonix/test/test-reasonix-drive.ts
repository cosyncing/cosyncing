#!/usr/bin/env bun
export {};
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage, HistorySourceIdentity, PromptInput, SessionInfo } from '@cosyncing/adapter-api';
import {
  isReasonixDurablePromptEcho,
  isReasonixEchoAtReservedRow,
  isReasonixSlashLine,
  mapReasonixSessionUpdate,
  reasonixPromptWithFiles,
  ReasonixDriveConnection,
  type ReasonixAcpTransport,
  type ReasonixDriveOpenOptions,
} from '../src/drive.ts';
import { ReasonixCorrelationRegistry } from '../src/correlation.ts';
import { ReasonixObserveConnection } from '../src/observe.ts';
import type { AcpRequestPermissionParams, AcpSessionUpdateParams } from '@cosyncing/acp-client';
import { AcpRpcError } from '@cosyncing/acp-client';
import type { ReasonixDisplayEntry, ReasonixTranscriptRecord } from '../src/mapping.ts';
import type {
  ReasonixApprovalMode,
  ReasonixSessionUsage,
  ReasonixStoredSession,
  ReasonixTranscriptRead,
} from '../src/store.ts';
import { readReasonixTranscript, reasonixHistorySourceIdentity } from '../src/store.ts';

class TestDriveConnection extends ReasonixDriveConnection {
  constructor(
    session: ReasonixStoredSession,
    info: SessionInfo,
    transport: ReasonixAcpTransport,
    options: ReasonixDriveOpenOptions = {},
  ) {
    super(session, info, transport, options);
    // Count the debounced watcher drains, so a test can wait for "a drain that began after my write has finished"
    // instead of sleeping for a few debounce periods.
    const self = this as unknown as { drain(): Promise<void> };
    const drain = self.drain.bind(this);
    self.drain = async () => {
      this.drainsStarted += 1;
      try { await drain(); } finally { this.drainsFinished += 1; }
    };
  }

  private drainsStarted = 0;
  private drainsFinished = 0;

  /** The drain count before a write, for a {@link settleWatcher} call that something else is awaited before. */
  watcherMark(): number {
    return this.drainsStarted;
  }

  /**
   * Resolves once a watcher drain that began after `since` has finished (the subscriber must have started the watcher).
   * The default mark is this call, which is only right when nothing is awaited between the write and this call: the
   * write's own debounced drain can otherwise start, or finish, first, and no later write would start the one awaited.
   */
  async settleWatcher(since = this.drainsStarted, timeoutMs = 10_000): Promise<void> {
    const target = since + 1;
    if (!await waitFor(() => this.drainsFinished >= target, timeoutMs)) throw new Error('the watcher never drained after the write');
  }

  pushDurableUser(
    record: ReasonixTranscriptRecord,
    display: ReasonixDisplayEntry,
    messages: AgentMessage[],
  ): void {
    this.onTailRecord(record, display.index, display, messages);
  }

  pushHistorySnapshot(
    records: ReasonixTranscriptRecord[],
    displayEntries: ReasonixDisplayEntry[],
    messages: AgentMessage[],
    byteLength: number,
  ): void {
    this.onHistorySnapshot(records, displayEntries, messages, byteLength);
  }

  rewriteHistory(): void {
    this.onHistoryRewrite();
  }

  pushStatus(params: unknown): void {
    this.acceptStatusExtension({ method: '_reasonix.io/session/status_update', params });
  }

  pushNativeMetadata(mode: ReasonixApprovalMode, usage: ReasonixSessionUsage): void {
    this.recordCurrentMode(mode);
    this.recordSessionUsage(usage);
  }

  pushAuthoritativeMode(mode: ReasonixApprovalMode): void {
    this.recordAuthoritativeMode(mode);
  }

  pushUpdate(params: AcpSessionUpdateParams): void {
    this.acceptUpdate(params);
  }

  clearPendingCreateForTest(): void {
    (this as unknown as { pendingCreate?: ReasonixDriveOpenOptions['pendingCreate'] }).pendingCreate = undefined;
  }

  /** A delivered turn whose ACP return and durable user-row claim have both happened. */
  seedResolvedDrivenTurnForTest(key: string, userIndex: number): void {
    (this as unknown as { drivenTurns?: Map<string, { userIndex?: number; resolved: boolean }> })
      .drivenTurns?.set(key, { userIndex, resolved: true });
  }

  askPermission(params: AcpRequestPermissionParams) {
    return this.requestPermission(params);
  }
}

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
/**
 * The broker attention policy's run rule (`handleRunSummary`), reduced to its
 * pairing: a live `running` opens an observation by key, the next terminal with
 * that key closes it, and only `done` or `error` notifies.
 */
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

class FakeTransport implements ReasonixAcpTransport {
  alive = true;
  prompts: string[] = [];
  cancels: string[] = [];
  closed = false;
  private release?: () => void;
  private finished = false;

  async sessionPrompt(params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) {
    this.prompts.push(params.prompt[0]?.text ?? '');
    if (!this.finished) await new Promise<void>((resolve) => { this.release = resolve; });
    if (this.closed) throw new Error('fake transport closed');
    return { stopReason: 'end_turn' };
  }
  sessionCancel(sessionId: string): void { this.cancels.push(sessionId); }
  finish(): void { this.finished = true; this.release?.(); }
  async close(): Promise<void> { this.closed = true; this.alive = false; this.finish(); }
}

class ThrowingCancelTransport extends FakeTransport {
  override sessionCancel(): void { throw new Error('fixture EPIPE'); }
}

/** Scrubbed 2026-11-24 capture of Reasonix 2.61.0. */
const capturedV261 = JSON.parse(readFileSync(
  join(import.meta.dir, 'fixtures', 'reasonix-v2.61.0-capture.json'),
  'utf8',
)) as {
  created: { final: { transcript: string } };
  migrated: { continued: { transcript: string } };
  wire: Record<string, any>;
};
/**
 * Scrubbed 2026-12-10 captures of Reasonix 2.61.0 and 1.25.2 (raw ACP and an adapter-driven run):
 * `ask` permission requests and the answers Reasonix received, stored prompt texts for file
 * references and a native command, the command catalog, and the rows of a turn whose question was
 * dismissed.
 */
type SurfaceVersion = 'v2.61.0' | 'v1.25.2';
const surface = JSON.parse(readFileSync(
  join(import.meta.dir, 'fixtures', 'reasonix-surface-capture.json'),
  'utf8',
)) as Record<SurfaceVersion, {
  ask: { requests: AcpRequestPermissionParams[]; answers: unknown[] };
  availableCommands: { sessionUpdate: string; [key: string]: unknown };
  commandRawContent: string[];
  fileRawContents: string[];
  adapterRawContents: string[];
  dismissedQuestionTurn: ReasonixTranscriptRecord[];
  askCancelledPromptError?: { code: number; message: string; data?: unknown };
  renderedCommands?: {
    rows: Array<{ sent: string; rawContent: string }>;
    secondRuntimeLoad: { code: number; message: string };
  };
}>;
const capturedRows = (text: string): ReasonixTranscriptRecord[] =>
  text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as ReasonixTranscriptRecord);

const root = mkdtempSync(join(tmpdir(), 'cosyncing-reasonix-drive-'));
const dir = join(root, 'sessions');
mkdirSync(dir);
const id = 'drive-session';
const transcriptPath = join(dir, `${id}.jsonl`);
const displayIndexPath = join(dir, `${id}.display-index.json`);
const eventIndexPath = join(dir, `${id}.event-index.json`);
const initial = [
  { role: 'user', content: 'same text', raw_content: 'same text', createdAt: 1 },
  { role: 'assistant', content: 'old answer', reasoning_content: '', workDurationMs: 1 },
];
const lines = initial.map((row) => JSON.stringify(row));
const offsets = [0, Buffer.byteLength(`${lines[0]}\n`)];
writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, entries: [
  { index: 0, offset: offsets[0], length: Buffer.byteLength(`${lines[0]}\n`), role: 'user', authored_turn: 0 },
  { index: 1, offset: offsets[1], length: Buffer.byteLength(`${lines[1]}\n`), role: 'assistant', authored_turn: 0 },
] })}\n`);
writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: Buffer.byteLength(`${lines.join('\n')}\n`), revision: 1 })}\n`);
writeFileSync(join(dir, `${id}.jsonl.meta`), `${JSON.stringify({ id, schema_version: 2 })}\n`);
writeFileSync(join(dir, `${id}.acp.json`), `${JSON.stringify({ sessionId: id, status: { state: 'idle' } })}\n`);

const session: ReasonixStoredSession = {
  id,
  title: 'Drive fixture',
  cwd: root,
  status: 'idle',
  driveEligible: true,
  layout: 'global',
  storeRoot: root,
  transcriptPath,
  metaPath: join(dir, `${id}.jsonl.meta`),
  acpMetadataPath: join(dir, `${id}.acp.json`),
  eventIndexPath,
  eventLogPath: join(dir, `${id}.events.jsonl`),
  displayIndexPath,
};
const info: SessionInfo = {
  id,
  nativeId: id,
  tool: 'reasonix',
  title: session.title,
  cwd: root,
  status: 'idle',
  attachMode: 'resume',
};

function writeDurableRows(rows: ReasonixTranscriptRecord[], revision: number, authoredTurns?: readonly number[]): {
  entries: ReasonixDisplayEntry[];
  byteLength: number;
} {
  const serialized = rows.map((row) => JSON.stringify(row));
  let byteLength = 0;
  const entries = serialized.map((line, index): ReasonixDisplayEntry => {
    const role = typeof rows[index]?.role === 'string' ? rows[index]!.role : 'unknown';
    const entry: ReasonixDisplayEntry = {
      index,
      offset: byteLength,
      length: Buffer.byteLength(`${line}\n`),
      role,
      authoredTurn: authoredTurns?.[index] ?? Math.floor(index / 2),
      ...(role === 'user' ? { startsTurn: true } : {}),
    };
    byteLength += Buffer.byteLength(`${line}\n`);
    return entry;
  });
  writeFileSync(transcriptPath, `${serialized.join('\n')}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({
    schema_version: 1,
    revision,
    revision_known: true,
    transcript_size: byteLength,
    entries: entries.map((entry) => ({
      index: entry.index,
      offset: entry.offset,
      length: entry.length,
      role: entry.role,
      authored_turn: entry.authoredTurn,
      ...(entry.startsTurn === undefined ? {} : { starts_turn: entry.startsTurn }),
    })),
  })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: 0, revision })}\n`);
  return { entries, byteLength };
}

function restoreOriginalInitialRows(): void {
  writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, entries: [
    { index: 0, offset: offsets[0], length: Buffer.byteLength(`${lines[0]}\n`), role: 'user', authored_turn: 0 },
    { index: 1, offset: offsets[1], length: Buffer.byteLength(`${lines[1]}\n`), role: 'assistant', authored_turn: 0 },
  ] })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({
    schema_version: 1,
    log_size: Buffer.byteLength(`${lines.join('\n')}\n`),
    revision: 1,
  })}\n`);
}

try {
  const boundedRegistry = new ReasonixCorrelationRegistry({ maxSessions: 1, maxEntriesPerSession: 1 });
  const boundedRows: ReasonixTranscriptRecord[] = [
    { role: 'user', raw_content: 'bounded first' },
    { role: 'user', raw_content: 'bounded second' },
  ];
  const boundedLines = boundedRows.map((row) => `${JSON.stringify(row)}\n`);
  const boundedEntries: ReasonixDisplayEntry[] = [
    { index: 0, offset: 0, length: Buffer.byteLength(boundedLines[0]!), role: 'user' },
    {
      index: 1,
      offset: Buffer.byteLength(boundedLines[0]!),
      length: Buffer.byteLength(boundedLines[1]!),
      role: 'user',
    },
  ];
  const boundedRead: ReasonixTranscriptRead = {
    records: boundedRows,
    displayEntries: boundedEntries,
    issues: [],
    byteLength: Buffer.byteLength(boundedLines.join('')),
    durablePrefixBytes: Buffer.from(boundedLines.join('')),
  };
  const boundedIdentity: HistorySourceIdentity = {
    sourceId: 'bounded-source',
    revision: '1',
    appendPosition: boundedRead.byteLength,
  };
  boundedRegistry.remember('bounded-session', boundedRead, boundedIdentity, boundedEntries[0]!, 'bounded first', {
    key: 'queued:first',
    clientKey: 'client:first',
  });
  boundedRegistry.remember('bounded-session', boundedRead, boundedIdentity, boundedEntries[1]!, 'bounded second', {
    key: 'queued:second',
    clientKey: 'client:second',
  });
  const evictedEntryMessages: AgentMessage[] = [{
    type: 'user-message',
    key: 'reasonix:bounded-session:message:0',
    text: 'bounded first',
  }];
  const retainedEntryMessages: AgentMessage[] = [{
    type: 'user-message',
    key: 'reasonix:bounded-session:message:1',
    text: 'bounded second',
  }];
  boundedRegistry.applyRecord(
    'bounded-session', boundedRead, boundedIdentity, boundedRows[0]!, 0, boundedEntries[0], evictedEntryMessages,
  );
  boundedRegistry.applyRecord(
    'bounded-session', boundedRead, boundedIdentity, boundedRows[1]!, 1, boundedEntries[1], retainedEntryMessages,
  );
  boundedRegistry.remember('replacement-session', boundedRead, boundedIdentity, boundedEntries[1]!, 'bounded second', {
    key: 'queued:replacement',
  });
  const evictedSessionMessages: AgentMessage[] = [{
    type: 'user-message',
    key: 'reasonix:bounded-session:message:1',
    text: 'bounded second',
  }];
  boundedRegistry.applyRecord(
    'bounded-session', boundedRead, boundedIdentity, boundedRows[1]!, 1, boundedEntries[1], evictedSessionMessages,
  );
  // Reasonix prepends its own turn-routing block to the user record it
  // persists, so the durable text is not the text we sent. Measured on a
  // reattached session: the drive matched its own prompt echo against a string
  // starting `<capability-route` and demoted itself on a foreign user write
  // that was the agent talking to itself.
  const routeBlock = '<capability-route version="1">\n'
    + 'Relevant capabilities for this turn:\n'
    + '- source:skills require: the user explicitly referenced this skill\n'
    + '</capability-route>\n\n';
  const sentPrompt = 'Use your shell tool to run exactly: rm -f /tmp/marker && touch /tmp/marker.';
  check('a durable echo carrying Reasonix\u2019s own capability-route preamble is still this prompt',
    isReasonixDurablePromptEcho(`${routeBlock}${sentPrompt}`, sentPrompt));
  check('the preamble is tolerated alongside the one trailing newline ACP already strips',
    isReasonixDurablePromptEcho(`${routeBlock}${sentPrompt}`, `${sentPrompt}\n`));
  check('an unprefixed exact echo still matches, and an unrelated row still does not',
    isReasonixDurablePromptEcho(sentPrompt, sentPrompt)
      && !isReasonixDurablePromptEcho(`${routeBlock}totally different text`, sentPrompt)
      && !isReasonixDurablePromptEcho('totally different text', sentPrompt)
      && !isReasonixDurablePromptEcho(undefined, sentPrompt));
  check('stripping is anchored to a closed leading block, not any mention of the tag',
    !isReasonixDurablePromptEcho(`prefix <capability-route version="1"></capability-route>\n${sentPrompt}`, sentPrompt)
      && !isReasonixDurablePromptEcho(`<capability-route version="1">\n${sentPrompt}`, sentPrompt));
  check('the shared correlation registry enforces per-session and session-count bounds',
    evictedEntryMessages[0]?.type === 'user-message'
      && evictedEntryMessages[0].key === 'reasonix:bounded-session:message:0'
      && retainedEntryMessages[0]?.type === 'user-message'
      && retainedEntryMessages[0].key === 'queued:second'
      && retainedEntryMessages[0].clientKey === 'client:second'
      && evictedSessionMessages[0]?.type === 'user-message'
      && evictedSessionMessages[0].key === 'reasonix:bounded-session:message:1',
    JSON.stringify({ evictedEntryMessages, retainedEntryMessages, evictedSessionMessages }));

  const currentCorrelationSnapshot = async () => {
    const [read, identity] = await Promise.all([
      readReasonixTranscript(session),
      reasonixHistorySourceIdentity(session),
    ]);
    if (!identity) throw new Error('correlation fixture has no stable history identity');
    return { read, identity };
  };
  const rememberFirstFixtureRow = async (
    registry: ReasonixCorrelationRegistry,
    value: { key: string; clientKey?: string },
  ) => {
    const snapshot = await currentCorrelationSnapshot();
    const display = snapshot.read.displayEntries[0];
    const record = snapshot.read.records[0];
    const text = typeof record?.raw_content === 'string' ? record.raw_content
      : typeof record?.content === 'string' ? record.content
        : undefined;
    if (!display || text === undefined) throw new Error('correlation fixture first row is incomplete');
    registry.remember(session.id, snapshot.read, snapshot.identity, display, text, value);
  };

  const historyFirstRegistry = new ReasonixCorrelationRegistry();
  const historyFirstObserve = new ReasonixObserveConnection({
    session, info, correlationRegistry: historyFirstRegistry,
  });
  const historyFirstReplay = await historyFirstObserve.getHistory();
  const historyFirstLive: AgentMessage[] = [];
  historyFirstObserve.subscribe((message) => historyFirstLive.push(message));
  await rememberFirstFixtureRow(historyFirstRegistry, {
    key: 'queued:observe-first-history',
    clientKey: 'client:observe-first-history',
  });
  const historyFirstRepaired = await historyFirstObserve.getHistory();
  check('an Observe-first history replay is reset and repaired when Drive later records correlation',
    historyFirstReplay.some((message) => message.type === 'user-message'
      && message.key === `reasonix:${id}:message:0`)
      && historyFirstLive.filter((message) => message.type === 'history-reset').length === 1
      && historyFirstRepaired.some((message) => message.type === 'user-message'
        && message.key === 'queued:observe-first-history'
        && message.clientKey === 'client:observe-first-history'
        && message.queued === false),
    JSON.stringify({ historyFirstLive, historyFirstRepaired }));
  await historyFirstObserve.close();

  const captureFirstRegistry = new ReasonixCorrelationRegistry();
  const captureFirstObserve = new ReasonixObserveConnection({
    session, info, correlationRegistry: captureFirstRegistry,
  });
  const captureBefore: AgentMessage[] = [];
  await captureFirstObserve.captureHistorySnapshot({
    accept(message) { captureBefore.push(message); return true; },
  });
  const captureFirstLive: AgentMessage[] = [];
  captureFirstObserve.subscribe((message) => captureFirstLive.push(message));
  await rememberFirstFixtureRow(captureFirstRegistry, {
    key: 'queued:observe-first-capture',
    clientKey: 'client:observe-first-capture',
  });
  const captureAfter: AgentMessage[] = [];
  await captureFirstObserve.captureHistorySnapshot({
    accept(message) { captureAfter.push(message); return true; },
  });
  check('an Observe-first indexed capture is reset and repaired after later Drive correlation',
    captureBefore.some((message) => message.type === 'user-message'
      && message.key === `reasonix:${id}:message:0`)
      && captureFirstLive.filter((message) => message.type === 'history-reset').length === 1
      && captureAfter.some((message) => message.type === 'user-message'
        && message.key === 'queued:observe-first-capture'
        && message.clientKey === 'client:observe-first-capture'
        && message.queued === false),
    JSON.stringify({ captureFirstLive, captureAfter }));
  await captureFirstObserve.close();

  writeDurableRows(initial, 89);
  const tailFirstRegistry = new ReasonixCorrelationRegistry();
  const tailFirstObserve = new ReasonixObserveConnection({ session, info, correlationRegistry: tailFirstRegistry });
  await tailFirstObserve.getHistory();
  const tailFirstLive: AgentMessage[] = [];
  tailFirstObserve.subscribe((message) => tailFirstLive.push(message));
  const tailFirstRecord: ReasonixTranscriptRecord = {
    role: 'user', content: 'observe-first tail', raw_content: 'observe-first tail', createdAt: 9,
  };
  writeDurableRows([...initial, tailFirstRecord], 90);
  await waitFor(() => tailFirstLive.some((message) => message.type === 'user-message'
    && message.text === 'observe-first tail'));
  const tailFirstSnapshot = await currentCorrelationSnapshot();
  const tailFirstDisplay = tailFirstSnapshot.read.displayEntries[2];
  if (!tailFirstDisplay) throw new Error('correlation tail fixture has no display row');
  const resetsBeforeTailCorrelation = tailFirstLive.filter((message) => message.type === 'history-reset').length;
  tailFirstRegistry.remember(
    session.id,
    tailFirstSnapshot.read,
    tailFirstSnapshot.identity,
    tailFirstDisplay,
    'observe-first tail',
    { key: 'queued:observe-first-tail', clientKey: 'client:observe-first-tail' },
  );
  const tailFirstRepaired = await tailFirstObserve.getHistory();
  check('an Observe-first watcher tail is reset and repaired after later Drive correlation',
    tailFirstLive.some((message) => message.type === 'user-message'
      && message.text === 'observe-first tail'
      && message.key === `reasonix:${id}:message:2`)
      && tailFirstLive.filter((message) => message.type === 'history-reset').length
        === resetsBeforeTailCorrelation + 1
      && tailFirstRepaired.some((message) => message.type === 'user-message'
        && message.key === 'queued:observe-first-tail'
        && message.clientKey === 'client:observe-first-tail'
        && message.queued === false),
    JSON.stringify({ tailFirstLive, tailFirstRepaired }));
  await tailFirstObserve.close();
  writeDurableRows(initial, 91);

  const staggeredRecord: ReasonixTranscriptRecord = {
    role: 'user', content: 'staggered second row', raw_content: 'staggered second row', createdAt: 12,
  };
  writeDurableRows([...initial, staggeredRecord], 96);
  const staggeredSnapshot = await currentCorrelationSnapshot();
  const staggeredFirstDisplay = staggeredSnapshot.read.displayEntries[0];
  const staggeredSecondDisplay = staggeredSnapshot.read.displayEntries[2];
  if (!staggeredFirstDisplay || !staggeredSecondDisplay) {
    throw new Error('staggered correlation fixture is incomplete');
  }
  const staggeredRegistry = new ReasonixCorrelationRegistry();
  const staggeredObserve = new ReasonixObserveConnection({ session, info, correlationRegistry: staggeredRegistry });
  await staggeredObserve.getHistory();
  staggeredRegistry.remember(
    session.id,
    staggeredSnapshot.read,
    staggeredSnapshot.identity,
    staggeredFirstDisplay,
    'same text',
    { key: 'queued:staggered-first', clientKey: 'client:staggered-first' },
  );
  const staggeredFirstRepair = await staggeredObserve.getHistory();
  const staggeredLive: AgentMessage[] = [];
  staggeredObserve.subscribe((message) => staggeredLive.push(message));
  staggeredRegistry.remember(
    session.id,
    staggeredSnapshot.read,
    staggeredSnapshot.identity,
    staggeredSecondDisplay,
    'staggered second row',
    { key: 'queued:staggered-second', clientKey: 'client:staggered-second' },
  );
  const staggeredSecondRepair = await staggeredObserve.getHistory();
  check('repairing one deferred correlation retains a later uncorrelated row notification',
    staggeredFirstRepair.some((message) => message.type === 'user-message'
      && message.key === 'queued:staggered-first')
      && staggeredLive.filter((message) => message.type === 'history-reset').length === 1
      && staggeredSecondRepair.some((message) => message.type === 'user-message'
        && message.key === 'queued:staggered-second'
        && message.clientKey === 'client:staggered-second'),
    JSON.stringify({ staggeredLive, staggeredSecondRepair }));
  await staggeredObserve.close();

  const refusingRegistry = new ReasonixCorrelationRegistry();
  const refusingObserve = new ReasonixObserveConnection({ session, info, correlationRegistry: refusingRegistry });
  await refusingObserve.getHistory();
  refusingRegistry.remember(
    session.id,
    staggeredSnapshot.read,
    staggeredSnapshot.identity,
    staggeredFirstDisplay,
    'same text',
    { key: 'queued:refused-capture', clientKey: 'client:refused-capture' },
  );
  const refusedCapture = await refusingObserve.captureHistorySnapshot({ accept() { return false; } });
  const refusingLive: AgentMessage[] = [];
  refusingObserve.subscribe((message) => refusingLive.push(message));
  check('a resource-limited capture cannot consume a deferred correlation reset',
    refusedCapture !== undefined
      && 'refusal' in refusedCapture
      && refusedCapture.refusal === 'resource-limit'
      && refusingLive.filter((message) => message.type === 'history-reset').length === 1,
    JSON.stringify({ refusedCapture, refusingLive }));
  await refusingObserve.close();
  writeDurableRows(initial, 97);

  const demotedClaimRegistry = new ReasonixCorrelationRegistry();
  const demotedClaimTransport = new FakeTransport();
  const demotedClaimDrive = new TestDriveConnection(session, info, demotedClaimTransport, {
    correlationRegistry: demotedClaimRegistry,
  });
  await demotedClaimDrive.getHistory();
  const demotedClaimTurn = demotedClaimDrive.sendPrompt({
    text: 'claimed before demotion', clientMessageId: 'client:claimed-before-demotion',
  });
  await waitFor(() => demotedClaimTransport.prompts.length === 1);
  writeDurableRows([...initial, {
    role: 'user', content: 'claimed before demotion', raw_content: 'claimed before demotion', createdAt: 10,
  }], 92);
  const claimedBeforeDemotion = await demotedClaimDrive.getHistory();
  check('Drive establishes shared correlation before the non-rewrite demotion fixture',
    claimedBeforeDemotion.some((message) => message.type === 'user-message'
      && message.text === 'claimed before demotion'
      && message.clientKey === 'client:claimed-before-demotion'),
    JSON.stringify(claimedBeforeDemotion));
  demotedClaimTransport.finish();
  await demotedClaimTurn;
  demotedClaimDrive.demote('fixture non-rewrite demotion.');
  await demotedClaimDrive.getHistory();
  const afterClaimDemotionObserve = new ReasonixObserveConnection({
    session, info, correlationRegistry: demotedClaimRegistry,
  });
  const afterClaimDemotionHistory = await afterClaimDemotionObserve.getHistory();
  check('a non-rewrite demotion cannot republish an already claimed correlation on replay',
    afterClaimDemotionHistory.some((message) => message.type === 'user-message'
      && message.text === 'claimed before demotion'
      && message.key === `reasonix:${id}:message:2`
      && message.clientKey === undefined),
    JSON.stringify(afterClaimDemotionHistory));
  await afterClaimDemotionObserve.close();
  await demotedClaimDrive.close();

  writeDurableRows(initial, 93);
  const demotedPendingRegistry = new ReasonixCorrelationRegistry();
  const demotedPendingTransport = new FakeTransport();
  const demotedPendingDrive = new TestDriveConnection(session, info, demotedPendingTransport, {
    correlationRegistry: demotedPendingRegistry,
  });
  await demotedPendingDrive.getHistory();
  const demotedPendingTurn = demotedPendingDrive.sendPrompt({
    text: 'matching foreign row after demotion', clientMessageId: 'client:foreign-after-demotion',
  });
  void demotedPendingTurn.catch(() => {});
  await waitFor(() => demotedPendingTransport.prompts.length === 1);
  demotedPendingDrive.demote('fixture demotion with an accepted pending prompt.');
  writeDurableRows([...initial, {
    role: 'user',
    content: 'matching foreign row after demotion',
    raw_content: 'matching foreign row after demotion',
    createdAt: 11,
  }], 94);
  await demotedPendingDrive.getHistory();
  const afterPendingDemotionObserve = new ReasonixObserveConnection({
    session, info, correlationRegistry: demotedPendingRegistry,
  });
  const afterPendingDemotionHistory = await afterPendingDemotionObserve.getHistory();
  check('a matching durable row arriving after demotion never inherits the accepted pending correlation',
    afterPendingDemotionHistory.some((message) => message.type === 'user-message'
      && message.text === 'matching foreign row after demotion'
      && message.key === `reasonix:${id}:message:2`
      && message.clientKey === undefined)
      && demotedPendingDrive.getPending().some((message) => message.type === 'user-message'
        && message.clientKey === 'client:foreign-after-demotion'
        && message.queued === true),
    JSON.stringify({ afterPendingDemotionHistory, pending: demotedPendingDrive.getPending() }));
  await afterPendingDemotionObserve.close();
  await demotedPendingDrive.close();
  await demotedPendingTurn.catch(() => {});
  restoreOriginalInitialRows();

  const progressUpdate = mapReasonixSessionUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'progress-call',
    status: 'in_progress',
    rawOutput: { message: 'halfway' },
  });
  const failedUpdate = mapReasonixSessionUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'failed-call',
    title: 'Bash',
    status: 'failed',
    rawOutput: { message: 'blocked: context canceled' },
  });
  check('nonterminal tool updates do not masquerade as completed tool results',
    progressUpdate.length === 0
      && failedUpdate[0]?.type === 'tool-result'
      && failedUpdate[0].isError === true
      && failedUpdate[0].toolName === 'Bash',
    JSON.stringify({ progressUpdate, failedUpdate }));

  const oversizedToolCall = mapReasonixSessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'oversized-call',
    title: 'Bash',
    rawInput: { command: 'x'.repeat(70 * 1024) },
  })[0];
  const oversizedToolResult = mapReasonixSessionUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'oversized-call',
    title: 'Bash',
    status: 'completed',
    rawOutput: { output: 'y'.repeat(70 * 1024) },
  })[0];
  check('oversized ACP tool input and output are replaced by bounded omission markers',
    oversizedToolCall?.type === 'tool-call'
      && typeof oversizedToolCall.args === 'string'
      && oversizedToolCall.args.includes('exceeded 65536 bytes')
      && oversizedToolResult?.type === 'tool-result'
      && typeof oversizedToolResult.result === 'string'
      && oversizedToolResult.result.includes('exceeded 65536 bytes'),
    JSON.stringify({ oversizedToolCall, oversizedToolResult }));
  const oversizedToolIdentity = mapReasonixSessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'native-tool-id'.repeat(10_000),
    title: 'native tool title'.repeat(10_000),
  }, 'reasonix-tool:bounded-fallback')[0];
  check('oversized native tool ids and titles cannot become retained live identities',
    oversizedToolIdentity?.type === 'tool-call'
      && oversizedToolIdentity.callId === 'reasonix-tool:bounded-fallback'
      && oversizedToolIdentity.title === 'Reasonix tool',
    JSON.stringify(oversizedToolIdentity));

  // A created session holds no user row until Reasonix stores the first prompt: model that (a system-only snapshot)
  // for both pending-create checks. The earlier fixture turn left on disk is a foreign first write, so any watcher
  // drain in their window rightly demoted them, and Bun 1.3.8 delivers a write made before the watcher existed.
  writeDurableRows([{ role: 'system', content: 'created-session system context' }], 98);
  const pendingIdentityTransport = new FakeTransport();
  const pendingIdentity = new TestDriveConnection(session, info, pendingIdentityTransport, {
    pendingCreate: { cwd: root, discover: async () => undefined },
  });
  const pendingIdentitySeen: AgentMessage[] = [];
  pendingIdentity.subscribe((message) => pendingIdentitySeen.push(message));
  const pendingIdentityTurn = pendingIdentity.sendPrompt({ text: 'first created prompt' });
  await waitFor(() => pendingIdentityTransport.prompts.length === 1);

  pendingIdentity.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unkeyed first answer' } },
  });
  pendingIdentity.clearPendingCreateForTest();
  // (a late chunk after materialization follows synchronously: nothing to wait for)
  pendingIdentity.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late unkeyed first answer' } },
  });
  pendingIdentity.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'tool_call', toolCallId: 'pending-create-tool', title: 'Bash' },
  });
  await waitFor(() => pendingIdentitySeen.some((message) => message.type === 'tool-call'
    && message.callId === 'pending-create-tool'));
  check('the entire pending-create turn withholds keyless assistant chunks after materialization',
    !pendingIdentitySeen.some((message) => message.type === 'model-output')
      && pendingIdentitySeen.some((message) => message.type === 'tool-call'
        && message.callId === 'pending-create-tool'),
    JSON.stringify(pendingIdentitySeen));
  await pendingIdentity.close();
  await pendingIdentityTurn.catch(() => {});

  // R4: a first post-create turn reserves no assistant index (`reservePromptIndex` returns
  // undefined while `pendingCreate`), so `awaitingAssistantIndexes` is empty. The session is
  // legitimately WORKING at that moment, and EVERY working posture is `driveEligible: false`
  // (`store.ts:408`), so the drain's posture check read our own in-flight turn as another writer
  // and demoted — force-killing the ACP child mid-turn. Own connection and own posture writes, so
  // the materialization test above is untouched.
  const postureTransport = new FakeTransport();
  const postureIdentity = new TestDriveConnection(session, info, postureTransport, {
    pendingCreate: { cwd: root, discover: async () => undefined },
  });
  const postureSeen: AgentMessage[] = [];
  postureIdentity.subscribe((message) => postureSeen.push(message));
  const postureTurn = postureIdentity.sendPrompt({ text: 'first created prompt under a working posture' });
  await waitFor(() => postureTransport.prompts.length === 1);
  writeFileSync(join(dir, `${id}.acp.json`),
    `${JSON.stringify({ sessionId: id, status: { state: 'working' } })}\n`);
  await postureIdentity.settleWatcher();
  check('a first post-create turn is not demoted by its own working posture',
    !postureSeen.some((message) => message.type === 'notice'
      && /another active writer/u.test(String((message as { message?: string }).message ?? ''))),
    JSON.stringify(postureSeen.filter((m) => m.type === 'notice')));
  writeFileSync(join(dir, `${id}.acp.json`),
    `${JSON.stringify({ sessionId: id, status: { state: 'idle' } })}\n`);
  await postureIdentity.close();
  await postureTurn.catch(() => {});
  restoreOriginalInitialRows();

  const transport = new FakeTransport();
  const correlationRegistry = new ReasonixCorrelationRegistry();
  const connection = new TestDriveConnection(session, info, transport, { correlationRegistry });
  const seen: AgentMessage[] = [];
  connection.subscribe((message) => seen.push(message));
  await connection.getHistory();

  const sending = connection.sendPrompt({ text: 'same text', clientMessageId: 'client-1' });
  const promptStarted = await waitFor(() => transport.prompts.length === 1);
  const pending = connection.getPending();
  // Prompt admission mints a queued row before the child completes: conformance C09 (reasonix). The later checks need the queue state.
  if (!promptStarted || pending.length !== 1) throw new Error('prompt admission did not queue the prompt');
  connection.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before tool' } },
  });
  connection.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'tool_call', toolCallId: 'tool-boundary', title: 'Bash' },
  });
  connection.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after tool' } },
  });
  const beforeTool = seen.find((message) => message.type === 'model-output' && message.delta === 'before tool');
  const afterTool = seen.find((message) => message.type === 'model-output' && message.delta === 'after tool');
  check('post-tool live deltas omit an unproved durable assistant key',
    beforeTool?.type === 'model-output' && typeof beforeTool.key === 'string'
      && afterTool?.type === 'model-output' && afterTool.key === undefined,
    JSON.stringify({ beforeTool, afterTool }));
  const replay = await connection.getHistory();
  const replayedPending = replay.at(-1);
  const pendingRow = pending[0];
  check('the pending row survives a history replay with its client correlation',
    replayedPending?.type === 'user-message'
      && pendingRow?.type === 'user-message'
      && replayedPending.key === pendingRow.key
      && replayedPending.clientKey === 'client-1');

  const delivered = JSON.stringify({ role: 'user', content: 'same text', raw_content: 'same text', createdAt: 2 });
  const deliveredOffset = Buffer.byteLength(`${lines.join('\n')}\n`);
  // The replay below is awaited before the watcher check, so mark the drains before the write.
  const beforeDeliveredWrite = connection.watcherMark();
  appendFileSync(transcriptPath, `${delivered}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, entries: [
    { index: 0, offset: offsets[0], length: Buffer.byteLength(`${lines[0]}\n`), role: 'user', authored_turn: 0 },
    { index: 1, offset: offsets[1], length: Buffer.byteLength(`${lines[1]}\n`), role: 'assistant', authored_turn: 0 },
    { index: 2, offset: deliveredOffset, length: Buffer.byteLength(`${delivered}\n`), role: 'user', authored_turn: 1 },
  ] })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: deliveredOffset + Buffer.byteLength(`${delivered}\n`), revision: 2 })}\n`);
  const raceReplay = await connection.getHistory();
  const replayedEchoes = raceReplay.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message',
  ).filter((message) => pendingRow?.type === 'user-message' && message.key === pendingRow.key);
  check('an immediate replay claims the durable echo without appending the queued row',
    connection.getPending().length === 0
      && replayedEchoes.length === 1
      && replayedEchoes[0]?.type === 'user-message'
      && replayedEchoes[0].queued === false
      && replayedEchoes[0].clientKey === 'client-1',
    JSON.stringify(replayedEchoes));
  await connection.settleWatcher(beforeDeliveredWrite);
  check('the watcher cannot resurrect a prompt already reconciled by replay',
    connection.getPending().length === 0);
  const secondReplay = await connection.getHistory();
  const secondEcho = secondReplay.find(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message'
      && pendingRow?.type === 'user-message'
      && message.key === pendingRow.key,
  );
  check('every later replay reapplies the queued key and client correlation',
    secondEcho?.queued === false && secondEcho.clientKey === 'client-1',
    JSON.stringify(secondEcho));
  const lateObserve = new ReasonixObserveConnection({ session, info, correlationRegistry });
  const lateObserveReplay = await lateObserve.getHistory();
  const lateObserveEcho = lateObserveReplay.find(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message'
      && message.text === 'same text'
      && message.sentAt === 2,
  );
  check('a fresh Observe replay keeps the Drive-assigned key and client correlation',
    pendingRow?.type === 'user-message'
      && lateObserveEcho?.key === pendingRow.key
      && lateObserveEcho?.clientKey === 'client-1'
      && lateObserveEcho?.queued === false,
    JSON.stringify(lateObserveEcho));
  await lateObserve.close();
  const echo = replayedEchoes[0];
  check('only a matching line beyond the byte fence claims the queued key',
    echo?.type === 'user-message'
      && pendingRow?.type === 'user-message'
      && echo.key === pendingRow.key
      && echo.clientKey === 'client-1',
    JSON.stringify(echo));
  transport.finish();
  await sending;

  const replacement = JSON.stringify({
    role: 'user',
    content: 'foreign replacement',
    raw_content: 'foreign replacement',
    createdAt: 3,
  });
  writeFileSync(transcriptPath, `${lines.join('\n')}\n${replacement}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, entries: [
    { index: 0, offset: offsets[0], length: Buffer.byteLength(`${lines[0]}\n`), role: 'user', authored_turn: 0 },
    { index: 1, offset: offsets[1], length: Buffer.byteLength(`${lines[1]}\n`), role: 'assistant', authored_turn: 0 },
    { index: 2, offset: deliveredOffset, length: Buffer.byteLength(`${replacement}\n`), role: 'user', authored_turn: 1 },
  ] })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({
    schema_version: 1,
    log_size: deliveredOffset + Buffer.byteLength(`${replacement}\n`),
    revision: 3,
  })}\n`);
  await connection.settleWatcher();
  const rewrittenReplay = await connection.getHistory();
  const replacementRow = rewrittenReplay.find(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message'
      && message.text === 'foreign replacement',
  );
  check('a history rewrite clears old offset correlation before replay',
    replacementRow?.key === `reasonix:${id}:message:2`
      && replacementRow.clientKey === undefined
      && pendingRow?.type === 'user-message'
      && replacementRow.key !== pendingRow.key,
    JSON.stringify(replacementRow));
  const rewrittenObserve = new ReasonixObserveConnection({ session, info, correlationRegistry });
  const rewrittenObserveReplay = await rewrittenObserve.getHistory();
  const rewrittenObserveRow = rewrittenObserveReplay.find(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message'
      && message.text === 'foreign replacement',
  );
  check('a fresh Observe cannot inherit correlation after the writer detects a rewrite',
    rewrittenObserveRow?.key === `reasonix:${id}:message:2`
      && rewrittenObserveRow.clientKey === undefined,
    JSON.stringify(rewrittenObserveRow));
  await rewrittenObserve.close();
  let rewrittenRejected = false;
  try { await connection.sendPrompt({ text: 'after rewrite' }); } catch { rewrittenRejected = true; }
  check('a history rewrite demotes and closes the writer before another prompt',
    seen.some((message) => message.type === 'history-reset')
      && transport.cancels.includes(id)
      && transport.closed
      && rewrittenRejected,
    JSON.stringify({ seen, cancels: transport.cancels, closed: transport.closed }));
  await connection.close();

  writeDurableRows(initial, 4);
  const unsettledToolTransport = new FakeTransport();
  const unsettledTool = new TestDriveConnection(session, info, unsettledToolTransport);
  await unsettledTool.getHistory();
  const unsettledFirst = unsettledTool.sendPrompt({ text: 'tool turn without durable finale' });
  await waitFor(() => unsettledToolTransport.prompts.length === 1);
  unsettledTool.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'tool_call', toolCallId: 'unsettled-tool', title: 'Bash' },
  });
  writeDurableRows([
    ...initial,
    { role: 'user', content: 'tool turn without durable finale', raw_content: 'tool turn without durable finale' },
  ], 5);
  unsettledToolTransport.finish();
  await unsettledFirst;
  let unsettledSecondRefused = false;
  try { await unsettledTool.sendPrompt({ text: 'must wait for tool-turn rebase' }); } catch { unsettledSecondRefused = true; }
  check('a tool turn without a later durable assistant blocks the next guessed native index',
    unsettledSecondRefused
      && unsettledToolTransport.prompts.length === 1
      && !unsettledTool.driving,
    JSON.stringify(unsettledToolTransport.prompts));
  await unsettledTool.close();

  writeDurableRows(initial, 6);
  const rebasedToolTransport = new FakeTransport();
  const rebasedTool = new TestDriveConnection(session, info, rebasedToolTransport);
  await rebasedTool.getHistory();
  const rebasedFirst = rebasedTool.sendPrompt({ text: 'tool turn with durable finale' });
  await waitFor(() => rebasedToolTransport.prompts.length === 1);
  rebasedTool.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'tool_call', toolCallId: 'rebased-tool', title: 'Bash' },
  });
  writeDurableRows([
    ...initial,
    { role: 'user', content: 'tool turn with durable finale', raw_content: 'tool turn with durable finale' },
    { role: 'tool', content: 'tool result' },
    { role: 'assistant', content: 'final answer after tool' },
  ], 7);
  rebasedToolTransport.finish();
  await rebasedFirst;
  await rebasedTool.sendPrompt({ text: 'safe after durable tool rebase' });
  check('a later durable assistant rebases the next tool-turn prompt onto the measured row count',
    rebasedToolTransport.prompts.length === 2 && rebasedTool.driving,
    JSON.stringify(rebasedToolTransport.prompts));
  await rebasedTool.close();

  writeDurableRows(initial, 8);

  const validDisplayAfterRewrite = readFileSync(displayIndexPath, 'utf8');
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, entries: [] })}\n`);
  const incompleteIndexTransport = new FakeTransport();
  const incompleteIndex = ReasonixDriveConnection.fromTransport(session, info, incompleteIndexTransport);
  let incompleteHistoryRejected = false;
  try { await incompleteIndex.getHistory(); } catch { incompleteHistoryRejected = true; }
  let incompleteIndexRejected = false;
  try { await incompleteIndex.sendPrompt({ text: 'must not guess an index' }); } catch { incompleteIndexRejected = true; }
  check('an incomplete display index is refused by history and cannot pre-authorize Drive',
    incompleteHistoryRejected
      && incompleteIndexRejected
      && incompleteIndexTransport.prompts.length === 0
      && incompleteIndex.getPending().length === 0);
  await incompleteIndex.close();
  writeFileSync(displayIndexPath, validDisplayAfterRewrite);

  const deadTransport = new FakeTransport();
  deadTransport.alive = false;
  const dead = ReasonixDriveConnection.fromTransport(session, info, deadTransport);
  const countBeforeDeadSend = dead.getPending().length;
  let deadRejected = false;
  try { await dead.sendPrompt({ text: 'must not enqueue' }); } catch { deadRejected = true; }
  check('a send against a dead child rejects before touching pending state',
    deadRejected && dead.getPending().length === countBeforeDeadSend);
  await dead.close();

  let terminalErrorAlive = true;
  const terminalErrorTransport: ReasonixAcpTransport = {
    get alive() { return terminalErrorAlive; },
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        {
          role: 'user',
          content: 'durable native error',
          raw_content: 'durable native error',
          createdAt: 13,
        },
        { role: 'assistant', content: 'native tool failed', workDurationMs: 1 },
      ], 9);
      return { stopReason: 'error' };
    },
    sessionCancel() {},
    async close() { terminalErrorAlive = false; },
  };
  const terminalError = ReasonixDriveConnection.fromTransport(session, info, terminalErrorTransport);
  const terminalErrorSeen: AgentMessage[] = [];
  terminalError.subscribe((message) => terminalErrorSeen.push(message));
  await terminalError.getHistory();
  let terminalErrorRejected = false;
  try {
    await terminalError.sendPrompt({ text: 'durable native error', clientMessageId: 'native-error-client' });
  } catch { terminalErrorRejected = true; }
  const terminalErrorHistory = await terminalError.getHistory();
  check('a measured error stopReason with a durable user row is terminal without destroying Drive',
    !terminalErrorRejected
      && terminalError.driving
      && terminalErrorSeen.some((message) => message.type === 'error'
        && message.message === 'Reasonix ended the turn with an error.')
      && terminalErrorHistory.some((message) => message.type === 'user-message'
        && message.text === 'durable native error'
        && message.clientKey === 'native-error-client'),
    JSON.stringify({ terminalErrorSeen, terminalErrorHistory }));
  // The mapper stamps every durable footer `done`, and history must keep
  // agreeing with live by key, so a failed turn cannot carry an `error` footer.
  // It still notifies once rather than staying silent.
  const terminalErrorKey = `reasonix:${id}:message:3:summary`;
  await waitFor(() => runNotifications(terminalErrorSeen).length > 0);
  check('an ACP error stop still pairs its durable footer once, as done, because history maps that row done',
    runSummaries(terminalErrorSeen, 'running').length === 1
      && JSON.stringify(runNotifications(terminalErrorSeen)) === JSON.stringify([`done:${terminalErrorKey}`])
      && !runSummaries(terminalErrorSeen).some((frame) => frame.status === 'error'),
    JSON.stringify(runSummaries(terminalErrorSeen)));
  await terminalError.close();
  writeDurableRows(initial, 8);

  // Reasonix 2.61.0 ends a provider failure with a JSON-RPC error, `data.code` `turn_failed`, after
  // storing the user row and a `local_only` interrupted row; the same child answered the next prompt.
  // It is one failed turn, settled like 1.25.2's stopReason `error`, and keeps Drive.
  const capturedFailure = capturedV261.wire.turnFailed.error as { code: number; message: string; data: unknown };
  const capturedInterruptedRow = capturedRows(capturedV261.created.final.transcript)
    .find((row) => row.local_only === true && row.content === undefined);
  let turnFailedAlive = true;
  const turnFailedTransport: ReasonixAcpTransport = {
    get alive() { return turnFailedAlive; },
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        { role: 'user', content: 'provider outage turn', raw_content: 'provider outage turn', createdAt: 14 },
        capturedInterruptedRow!,
      ], 9);
      throw new AcpRpcError(capturedFailure.code, capturedFailure.message, capturedFailure.data);
    },
    sessionCancel() {},
    async close() { turnFailedAlive = false; },
  };
  const turnFailed = ReasonixDriveConnection.fromTransport(session, info, turnFailedTransport);
  const turnFailedSeen: AgentMessage[] = [];
  turnFailed.subscribe((message) => turnFailedSeen.push(message));
  await turnFailed.getHistory();
  let turnFailedRejected: unknown;
  try {
    await turnFailed.sendPrompt({ text: 'provider outage turn' });
  } catch (error) { turnFailedRejected = error; }
  check('2.61.0: a captured turn_failed provider error ends the turn as an error and keeps Drive',
    capturedInterruptedRow !== undefined
      && turnFailedRejected === undefined
      && turnFailed.driving
      && turnFailedSeen.some((message) => message.type === 'error'
        && message.message.startsWith('Reasonix ended the turn with an error: ')
        && message.message.includes('status 503')),
    JSON.stringify({ error: String(turnFailedRejected), seen: turnFailedSeen.filter((message) => message.type === 'error') }));
  await turnFailed.close();
  writeDurableRows(initial, 8);

  // A prompt admitted before 2.61.0's settlement of the previous turn has landed took its byte fence
  // on the longer, unsettled file. The settlement shortens that earlier user row, so the new prompt's
  // echo sits below the fence; the accepted settlement pulls the fence back and the echo stays its own.
  const unsettledUser = {
    role: 'user',
    content: '<workspace>\n/srv/ws\n</workspace>\n\nfailed before the queued prompt',
    raw_content: 'failed before the queued prompt',
    createdAt: 18,
  };
  writeDurableRows([...initial, unsettledUser, capturedInterruptedRow!], 9);
  const settlementTransport: ReasonixAcpTransport = {
    alive: true,
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        { ...unsettledUser, content: unsettledUser.raw_content },
        capturedInterruptedRow!,
        { role: 'user', content: 'queued behind the failure', raw_content: 'queued behind the failure', createdAt: 19 },
        { role: 'assistant', content: 'answered after the settlement', workDurationMs: 1 },
      ], 10);
      return { stopReason: 'end_turn' };
    },
    sessionCancel() {},
    async close() {},
  };
  const settlementRace = ReasonixDriveConnection.fromTransport(session, info, settlementTransport);
  const settlementSeen: AgentMessage[] = [];
  settlementRace.subscribe((message) => settlementSeen.push(message));
  await settlementRace.getHistory();
  let settlementRejected: unknown;
  try {
    await settlementRace.sendPrompt({ text: 'queued behind the failure', clientMessageId: 'queued-behind-client' });
  } catch (error) { settlementRejected = error; }
  const settlementHistory = await settlementRace.getHistory();
  check('2.61.0: a prompt whose byte fence predates a shrinking settlement still owns its echo and keeps Drive',
    settlementRejected === undefined
      && settlementRace.driving
      && !settlementSeen.some((message) => message.type === 'history-reset')
      && settlementHistory.filter((message) => message.type === 'user-message'
        && message.text === 'queued behind the failure').length === 1
      && settlementHistory.some((message) => message.type === 'user-message'
        && message.text === 'queued behind the failure'
        && message.clientKey === 'queued-behind-client'),
    JSON.stringify({
      error: String(settlementRejected),
      notices: settlementSeen.filter((message) => message.type === 'notice'),
      users: settlementHistory.filter((message) => message.type === 'user-message'),
    }));
  await settlementRace.close();
  writeDurableRows(initial, 8);

  let otherRpcAlive = true;
  const otherRpcTransport: ReasonixAcpTransport = {
    get alive() { return otherRpcAlive; },
    async sessionPrompt() {
      throw new AcpRpcError(capturedFailure.code, capturedFailure.message, { code: 'internal_error' });
    },
    sessionCancel() {},
    async close() { otherRpcAlive = false; },
  };
  const otherRpc = ReasonixDriveConnection.fromTransport(session, info, otherRpcTransport);
  await otherRpc.getHistory();
  let otherRpcRejected = false;
  try { await otherRpc.sendPrompt({ text: 'any other ACP failure' }); } catch { otherRpcRejected = true; }
  check('any other JSON-RPC prompt error still fails closed and ends Drive',
    otherRpcRejected && !otherRpc.driving);
  await otherRpc.close();
  writeDurableRows(initial, 8);

  // A turn answered from another transcript (upstream rule S2 moves a continued 1.x session to a new
  // one) is no longer this connection's: the captured 2.61.0 answer names its own session's file.
  const capturedAnswer = capturedV261.wire.promptResult.result as Record<string, unknown>;
  const movedTransport: ReasonixAcpTransport = {
    alive: true,
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        { role: 'user', content: 'moved turn', raw_content: 'moved turn', createdAt: 15 },
        { role: 'assistant', content: 'elsewhere', workDurationMs: 1 },
      ], 9);
      return capturedAnswer;
    },
    sessionCancel() {},
    async close() {},
  };
  const moved = ReasonixDriveConnection.fromTransport(session, info, movedTransport);
  await moved.getHistory();
  let movedRejected = false;
  try { await moved.sendPrompt({ text: 'moved turn' }); } catch { movedRejected = true; }
  check('2.61.0: an answer naming another session transcript ends Drive',
    movedRejected && !moved.driving);
  await moved.close();
  writeDurableRows(initial, 8);
  const ownAnswer = JSON.parse(JSON.stringify(capturedAnswer).replace(/[0-9a-f-]{36}\.jsonl/, `${id}.jsonl`)) as Record<string, unknown>;
  const ownTransport: ReasonixAcpTransport = {
    alive: true,
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        { role: 'user', content: 'own turn', raw_content: 'own turn', createdAt: 16 },
        { role: 'assistant', content: 'here', workDurationMs: 1 },
      ], 9);
      return ownAnswer;
    },
    sessionCancel() {},
    async close() {},
  };
  const own = ReasonixDriveConnection.fromTransport(session, info, ownTransport);
  await own.getHistory();
  let ownRejected: unknown;
  try { await own.sendPrompt({ text: 'own turn' }); } catch (error) { ownRejected = error; }
  check('2.61.0: an answer naming this session transcript under _meta keeps Drive',
    ownRejected === undefined && own.driving,
    String(ownRejected));
  await own.close();
  writeDurableRows(initial, 8);

  // A 1.25.2 session continued on 2.61.0 (captured): a reasoning-only step, then a `host_authored`
  // user row Reasonix wrote itself, then the answer. The host row is context, not a foreign write,
  // and the turn closes on the answer, not on the empty step before it.
  const migratedRows = capturedRows(capturedV261.migrated.continued.transcript);
  const hostTransport: ReasonixAcpTransport = {
    alive: true,
    async sessionPrompt() {
      writeDurableRows([
        ...initial,
        { ...migratedRows[3]!, raw_content: 'continued on 2.61.0' },
        migratedRows[4]!,
        migratedRows[5]!,
        migratedRows[6]!,
      ], 9);
      return { stopReason: 'end_turn' };
    },
    sessionCancel() {},
    async close() {},
  };
  const hostTurn = ReasonixDriveConnection.fromTransport(session, info, hostTransport);
  const hostSeen: AgentMessage[] = [];
  hostTurn.subscribe((message) => hostSeen.push(message));
  await hostTurn.getHistory();
  let hostRejected: unknown;
  try { await hostTurn.sendPrompt({ text: 'continued on 2.61.0' }); } catch (error) { hostRejected = error; }
  const hostHistory = await hostTurn.getHistory();
  await waitFor(() => runNotifications(hostSeen).length > 0);
  check('2.61.0: a host-authored continuation row keeps Drive and replays as context, not a user bubble',
    migratedRows[5]?.host_authored === true
      && hostRejected === undefined
      && hostTurn.driving
      && hostHistory.filter((message) => message.type === 'user-message').map((message) => message.text).join('|')
        === 'same text|continued on 2.61.0'
      && hostHistory.some((message) => message.type === 'event'
        && (message.payload as { source?: string }).source === 'Reasonix host continuation'),
    JSON.stringify({ error: String(hostRejected), users: hostHistory.filter((message) => message.type === 'user-message') }));
  check('2.61.0: the continued turn notifies once, on the answer after the host row',
    JSON.stringify(runNotifications(hostSeen)) === JSON.stringify([`done:reasonix:${id}:message:5:summary`]),
    JSON.stringify(runSummaries(hostSeen)));
  await hostTurn.close();
  writeDurableRows(initial, 8);

  // Captured 2.61.0 telemetry: `usage_update` is the context reading (and the session cost when
  // every priced event has one); the status update carries the session totals at
  // `status.usage.cumulative`, as 1.25.2's does.
  const usageTransport = new FakeTransport();
  // Its own session object: a connection records cumulative usage on `session.usage`, and the
  // captured totals would otherwise outrank, by the monotone rule, every later suite's smaller ones.
  const usageConnection = new TestDriveConnection({ ...session }, info, usageTransport);
  const usageSeen: AgentMessage[] = [];
  usageConnection.subscribe((message) => usageSeen.push(message));
  const asThisSession = <T extends { sessionId?: unknown }>(params: T): T => ({ ...params, sessionId: id });
  usageConnection.pushUpdate(asThisSession(capturedV261.wire.usageUpdate.params));
  const unpricedContext = usageSeen.filter((message) => message.type === 'metadata-update' && message.key === 'contextUsage');
  usageConnection.pushStatus(asThisSession(capturedV261.wire.pricedStatusCompletion.params));
  const statusOnlyUsage = usageSeen.filter((message): message is Extract<AgentMessage, { type: 'metadata-update' }> =>
    message.type === 'metadata-update' && message.key === 'sessionUsage').at(-1);
  usageConnection.pushUpdate(asThisSession(capturedV261.wire.pricedUsageUpdate.params));
  const contextRows = usageSeen.filter((message): message is Extract<AgentMessage, { type: 'metadata-update' }> =>
    message.type === 'metadata-update' && message.key === 'contextUsage');
  const sessionUsageRows = usageSeen.filter((message): message is Extract<AgentMessage, { type: 'metadata-update' }> =>
    message.type === 'metadata-update' && message.key === 'sessionUsage');
  const pricedUpdate = capturedV261.wire.pricedUsageUpdate.params.update as { used: number; size: number; cost: { amount: number } };
  const pricedTotals = capturedV261.wire.pricedStatusCompletion.params.status.usage.cumulative as {
    promptTokens: number; estimatedCost: number;
  };
  check('2.61.0: usage_update maps to the context reading, never to an unmapped event',
    unpricedContext.length === 1
      && JSON.stringify(contextRows.at(-1)?.value) === JSON.stringify({ used: pricedUpdate.used, max: pricedUpdate.size })
      && !usageSeen.some((message) => message.type === 'event'),
    JSON.stringify(contextRows));
  check('2.61.0: the status envelope alone carries the complete USD cost, before any priced usage_update',
    (statusOnlyUsage?.value as { cost?: number } | undefined)?.cost === pricedTotals.estimatedCost
      && (statusOnlyUsage?.value as { input?: number } | undefined)?.input === pricedTotals.promptTokens,
    JSON.stringify(statusOnlyUsage));
  check('2.61.0: status_update totals at status.usage.cumulative carry tokens and the complete USD cost',
    sessionUsageRows.length >= 1
      && (sessionUsageRows.at(-1)?.value as { input?: number }).input === pricedTotals.promptTokens
      && (sessionUsageRows.at(-1)?.value as { cost?: number }).cost === pricedTotals.estimatedCost
      && pricedTotals.estimatedCost === pricedUpdate.cost.amount,
    JSON.stringify(sessionUsageRows));
  const usageHistory = await usageConnection.getHistory();
  check('2.61.0: a late joiner replays the latest context reading',
    usageHistory.some((message) => message.type === 'metadata-update' && message.key === 'contextUsage'
      && JSON.stringify(message.value) === JSON.stringify({ used: pricedUpdate.used, max: pricedUpdate.size })),
    JSON.stringify(usageHistory.filter((message) => message.type === 'metadata-update')));
  // The broker's cached history pages come from a captured snapshot, not from getHistory.
  const usageCaptured: AgentMessage[] = [];
  await usageConnection.captureHistorySnapshot({
    accept(message) { usageCaptured.push(message); return true; },
  });
  check('2.61.0: a captured history snapshot carries the latest context reading too',
    usageCaptured.some((message) => message.type === 'metadata-update' && message.key === 'contextUsage'
      && JSON.stringify(message.value) === JSON.stringify({ used: pricedUpdate.used, max: pricedUpdate.size })),
    JSON.stringify(usageCaptured.filter((message) => message.type === 'metadata-update')));
  await usageConnection.close();

  // One planning turn captured on 1.25.2 and 2.61.0 (see test-reasonix-mapping.ts): the live `plan`
  // updates drive the task panel, and complete_step advances it past what the transcript stores.
  const capturedPlan = JSON.parse(readFileSync(
    join(import.meta.dir, 'fixtures', 'reasonix-plan-capture.json'),
    'utf8',
  )) as Record<'v1.25.2' | 'v2.61.0', { live: AcpSessionUpdateParams[]; transcript: string }>;
  type PanelFrame = Extract<AgentMessage, { type: 'task-list-state' }>;
  type ResultFrame = Extract<AgentMessage, { type: 'tool-result' }>;
  const panels = (frames: readonly AgentMessage[]) =>
    frames.filter((frame): frame is PanelFrame => frame.type === 'task-list-state');
  const toolResults = (frames: readonly AgentMessage[]) =>
    frames.filter((frame): frame is ResultFrame => frame.type === 'tool-result');
  const unmapped = (frames: readonly AgentMessage[]) => frames.filter((frame) => frame.type === 'event'
    && (frame.payload as { source?: string }).source === 'Reasonix live update (unmapped)');
  const planKey = `reasonix:${id}:plan`;
  let planRevision = 200;
  for (const label of ['v1.25.2', 'v2.61.0'] as const) {
    const planRows = capturedRows(capturedPlan[label].transcript);
    const planTurns = planRows.map((_, index) => (index === 0 ? 0 : 1));
    // The system and prompt rows are stored when the turn's updates begin.
    writeDurableRows(planRows.slice(0, 2), planRevision++, planTurns);
    const planConnection = new TestDriveConnection({ ...session }, info, new FakeTransport());
    const planSeen: AgentMessage[] = [];
    planConnection.subscribe((message) => planSeen.push(message));
    await planConnection.getHistory();
    for (const params of capturedPlan[label].live) planConnection.pushUpdate({ ...params, sessionId: id });
    const livePanels = panels(planSeen);
    const liveResults = new Map(toolResults(planSeen).map((frame) => [frame.callId, frame.result] as const));
    const liveCount = planSeen.length;
    check(`${label}: live plan updates drive one task panel, ending with every step done`,
      livePanels.length >= 3
        && livePanels.every((panel) => panel.key === planKey && panel.source === 'native' && panel.sourceTool === 'todo_write')
        && livePanels.at(-1)?.status === 'done'
        && livePanels.at(-1)?.items.every((item) => item.status === 'done') === true
        && unmapped(planSeen).length === 0,
      JSON.stringify(livePanels).slice(0, 800));

    writeDurableRows(planRows, planRevision++, planTurns);
    const tailed = await waitFor(() => planSeen.slice(liveCount)
      .some((frame) => frame.type === 'model-output' && frame.final === true), 10_000);
    const tailFrames = planSeen.slice(liveCount);
    const tailResults = toolResults(tailFrames);
    check(`${label}: the stored todo_write rows the tail appends do not take the panel back`,
      tailed
        && panels(tailFrames).length === 0
        && tailResults.length === 5
        && !planSeen.some((frame) => frame.type === 'notice'),
      JSON.stringify(tailFrames.map((frame) => frame.type)));
    check(`${label}: each live tool result is the text of the stored row the tail appends for it`,
      tailResults.every((frame) => !liveResults.has(frame.callId) || liveResults.get(frame.callId) === frame.result)
        && tailResults.filter((frame) => liveResults.has(frame.callId)).length >= 4,
      JSON.stringify({ live: [...liveResults], tail: tailResults }).slice(0, 800));

    planConnection.pushUpdate({ sessionId: id, update: { sessionUpdate: 'plan', entries: [{ content: ' ', status: 'pending' }] } });
    check(`${label}: a plan with nothing to show stays an unmapped update and keeps the panel`,
      unmapped(planSeen).length === 1 && panels(planSeen).length === livePanels.length,
      JSON.stringify(unmapped(planSeen)));

    const planHistory = await planConnection.getHistory();
    const planCaptured: AgentMessage[] = [];
    await planConnection.captureHistorySnapshot({
      accept(message) { planCaptured.push(message); return true; },
    });
    check(`${label}: a replay and a captured history snapshot end on the live plan, after the stored ones`,
      panels(planHistory).length === 3
        && JSON.stringify(panels(planHistory).at(-1)) === JSON.stringify(livePanels.at(-1))
        && panels(planHistory)[1]?.status === 'running'
        && JSON.stringify(panels(planCaptured).at(-1)) === JSON.stringify(livePanels.at(-1)),
      JSON.stringify({ history: panels(planHistory), captured: panels(planCaptured).at(-1) }).slice(0, 800));

    planConnection.demote('Fixture demotion.');
    const demotedHistory = await planConnection.getHistory();
    check(`${label}: a demoted connection replays the stored plans only`,
      panels(demotedHistory).length === 2 && panels(demotedHistory).at(-1)?.status === 'running',
      JSON.stringify(panels(demotedHistory).at(-1)));
    await planConnection.close();
  }
  writeDurableRows(initial, planRevision++);

  // A Reasonix tool turn persists one assistant row per model step, and v1.25.2
  // stamps `workDurationMs` on every one (upstream internal/agent/run_loop.go),
  // so the mapper writes a `done` footer per step. Only the last closes the
  // turn, and only a live `running` with that footer's key lets the broker
  // notify.
  const toolTurnRows = (
    prompt: string,
    final: string,
  ): ReasonixTranscriptRecord[] => [
    ...initial,
    { role: 'user', content: prompt, raw_content: prompt, createdAt: 60 },
    {
      role: 'assistant',
      content: 'checking the workspace',
      workDurationMs: 4,
      tool_calls: [{ id: 'call-step', name: 'bash', arguments: '{"command":"ls"}' }],
    },
    { role: 'tool', name: 'bash', tool_call_id: 'call-step', content: 'README.md' },
    { role: 'assistant', content: final, workDurationMs: 9 },
  ];
  const toolTurnAuthored = [0, 0, 1, 1, 1, 1];
  const stepKey = `reasonix:${id}:message:3:summary`;
  const finalKey = `reasonix:${id}:message:5:summary`;
  const hasFrame = (frames: readonly AgentMessage[], key: string, status: RunSummaryFrame['status']) =>
    runSummaries(frames, status).some((frame) => frame.key === key);

  // Preferred order: the ACP turn has returned before the tail appends its rows.
  writeDurableRows(initial, 60);
  let appendedAlive = true;
  const appendedTransport: ReasonixAcpTransport = {
    get alive() { return appendedAlive; },
    async sessionPrompt() { return { stopReason: 'end_turn' }; },
    sessionCancel() {},
    async close() { appendedAlive = false; },
  };
  const appended = new TestDriveConnection(session, info, appendedTransport);
  const appendedLive: AgentMessage[] = [];
  appended.subscribe((message) => appendedLive.push(message));
  await appended.getHistory();
  await appended.sendPrompt({ text: 'tool turn appended after return' });
  const runningBeforeRows = runSummaries(appendedLive, 'running').length;
  writeDurableRows(toolTurnRows('tool turn appended after return', 'appended final answer'), 61, toolTurnAuthored);
  await waitFor(() => hasFrame(appendedLive, finalKey, 'done'));
  const appendedRunning = runSummaries(appendedLive, 'running');
  const appendedFinal = runSummaries(appendedLive, 'done').filter((frame) => frame.key === finalKey);
  check('a driven tool turn opens one running on the footer that closes it, just before that footer',
    runningBeforeRows === 0
      && appendedRunning.length === 1
      && appendedRunning[0]?.key === finalKey
      && appendedRunning[0].turnId === appendedFinal[0]?.turnId
      && appendedFinal.length === 1
      && appendedLive.indexOf(appendedRunning[0]!) < appendedLive.indexOf(appendedFinal[0]!)
      && hasFrame(appendedLive, stepKey, 'done')
      && JSON.stringify(runNotifications(appendedLive)) === JSON.stringify([`done:${finalKey}`]),
    JSON.stringify(runSummaries(appendedLive)));
  // A same-content sidecar write wakes the watcher; neither it nor a replay is a live turn.
  writeFileSync(eventIndexPath, readFileSync(eventIndexPath));
  await appended.settleWatcher();
  await appended.getHistory();
  check('no second running follows the paired terminal on a later drain or replay',
    runSummaries(appendedLive, 'running').length === 1
      && runNotifications(appendedLive).length === 1,
    JSON.stringify(runSummaries(appendedLive)));
  await appended.close();

  // Fallback order: the tail published the closing footer before the ACP return.
  writeDurableRows(initial, 62);
  let publishedAlive = true;
  const publishedLive: AgentMessage[] = [];
  const publishedTransport: ReasonixAcpTransport = {
    get alive() { return publishedAlive; },
    async sessionPrompt(params) {
      writeDurableRows(toolTurnRows(params.prompt[0]?.text ?? '', 'published final answer'), 63, toolTurnAuthored);
      await waitFor(() => hasFrame(publishedLive, finalKey, 'done'));
      return { stopReason: 'end_turn' };
    },
    sessionCancel() {},
    async close() { publishedAlive = false; },
  };
  const published = new TestDriveConnection(session, info, publishedTransport);
  published.subscribe((message) => publishedLive.push(message));
  await published.getHistory();
  await published.sendPrompt({ text: 'tool turn published before return' });
  const publishedRunning = runSummaries(publishedLive, 'running');
  const runningAt = publishedRunning[0] ? publishedLive.indexOf(publishedRunning[0]) : -1;
  const tailFinalAt = publishedLive.findIndex((frame) => frame.type === 'run-summary'
    && frame.key === finalKey && frame.status === 'done');
  const resent = publishedLive[runningAt + 1];
  check('a closing footer published before the ACP return is re-sent once, unchanged, right after running',
    publishedRunning.length === 1
      && publishedRunning[0]?.key === finalKey
      && tailFinalAt >= 0
      && tailFinalAt < runningAt
      && resent?.type === 'run-summary'
      && resent.key === finalKey
      && resent.status === 'done'
      && JSON.stringify(resent) === JSON.stringify(publishedLive[tailFinalAt])
      && JSON.stringify(runNotifications(publishedLive)) === JSON.stringify([`done:${finalKey}`]),
    JSON.stringify(runSummaries(publishedLive)));
  writeFileSync(eventIndexPath, readFileSync(eventIndexPath));
  await published.settleWatcher();
  await published.getHistory();
  check('the re-sent pairing is not repeated by a later drain or replay',
    runSummaries(publishedLive, 'running').length === 1
      && runNotifications(publishedLive).length === 1,
    JSON.stringify(runSummaries(publishedLive)));
  await published.close();

  // A user Stop mid tool turn leaves a durable step footer, which is not a finished turn.
  writeDurableRows(initial, 64);
  let stoppedAlive = true;
  const stoppedLive: AgentMessage[] = [];
  const stoppedTransport: ReasonixAcpTransport = {
    get alive() { return stoppedAlive; },
    async sessionPrompt(params) {
      const prompt = params.prompt[0]?.text ?? '';
      writeDurableRows([
        ...toolTurnRows(prompt, 'unused').slice(0, 4),
        {
          role: 'tool',
          name: 'bash',
          tool_call_id: 'call-step',
          content: 'interrupted',
          tool_execution: { state: 'cancelled' },
        },
      ], 65, [0, 0, 1, 1, 1]);
      await waitFor(() => hasFrame(stoppedLive, stepKey, 'done'));
      return { stopReason: 'cancelled' };
    },
    sessionCancel() {},
    async close() { stoppedAlive = false; },
  };
  const stopped = new TestDriveConnection(session, info, stoppedTransport);
  stopped.subscribe((message) => stoppedLive.push(message));
  await stopped.getHistory();
  await stopped.sendPrompt({ text: 'tool turn stopped by the user' });
  writeFileSync(eventIndexPath, readFileSync(eventIndexPath)); // wake the watcher once, then wait for that drain
  await stopped.settleWatcher();
  check('a cancelled tool turn raises no running, so its durable step footer cannot notify',
    stopped.driving
      && hasFrame(stoppedLive, stepKey, 'done')
      && runSummaries(stoppedLive, 'running').length === 0
      && runNotifications(stoppedLive).length === 0,
    JSON.stringify(runSummaries(stoppedLive)));
  await stopped.close();

  // One connection across a tool turn: the call ACP showed live is the call history keeps, under
  // the same id, next to its result, for this connection and for one that attaches afterwards.
  writeDurableRows(initial, 67);
  let toolAlive = true;
  const toolLive: AgentMessage[] = [];
  let toolDrive: TestDriveConnection | undefined;
  const toolTransport: ReasonixAcpTransport = {
    get alive() { return toolAlive; },
    async sessionPrompt(params) {
      toolDrive!.pushUpdate({
        sessionId: id,
        update: {
          sessionUpdate: 'tool_call', toolCallId: 'call-step', title: 'bash', kind: 'execute', status: 'pending',
          rawInput: { command: 'ls' },
        },
      });
      writeDurableRows(toolTurnRows(params.prompt[0]?.text ?? '', 'tool call final answer'), 68, toolTurnAuthored);
      await waitFor(() => hasFrame(toolLive, finalKey, 'done'));
      return { stopReason: 'end_turn' };
    },
    sessionCancel() {},
    async close() { toolAlive = false; },
  };
  toolDrive = new TestDriveConnection(session, info, toolTransport);
  toolDrive.subscribe((message) => toolLive.push(message));
  await toolDrive.getHistory();
  await toolDrive.sendPrompt({ text: 'tool turn with a live call' });
  const liveCall = toolLive.find((message) => message.type === 'tool-call');
  const toolHistory = await toolDrive.getHistory();
  const keptCalls = toolHistory.filter((message) => message.type === 'tool-call');
  const keptResultAt = toolHistory.findIndex((message) => message.type === 'tool-result' && message.callId === 'call-step');
  check('the call the drive showed live is the call its history keeps, just before its result',
    liveCall?.type === 'tool-call'
      && liveCall.callId === 'call-step'
      && keptCalls.length === 1
      && JSON.stringify(keptCalls[0]) === JSON.stringify(liveCall)
      && toolHistory.indexOf(keptCalls[0]!) === keptResultAt - 1,
    JSON.stringify({ liveCall, keptCalls, keptResultAt }));
  check('every call row this connection sent for the turn is that one row',
    toolLive.filter((message) => message.type === 'tool-call')
      .every((message) => JSON.stringify(message) === JSON.stringify(liveCall)),
    JSON.stringify(toolLive.filter((message) => message.type === 'tool-call')));
  const reloaded = await new ReasonixObserveConnection({ session, info }).getHistory();
  check('a client attaching after the turn holds the same call',
    JSON.stringify(reloaded.filter((message) => message.type === 'tool-call')) === JSON.stringify(keptCalls),
    JSON.stringify(reloaded.filter((message) => message.type === 'tool-call')));
  await toolDrive.close();

  // Race order for a created session: its initial snapshot publishes only after
  // the first turn has returned and been claimed. The snapshot is catch-up and
  // must carry no running; the pairing follows it.
  const lateSnapshotRows: ReasonixTranscriptRecord[] = toolTurnRows('created turn returned first', 'late final')
    .slice(initial.length);
  const lateFinalKey = `reasonix:${id}:message:3:summary`;
  const lateSnapshot = new TestDriveConnection(session, info, new FakeTransport(), {
    pendingCreate: { cwd: root, discover: async () => ({ ...session }) },
  });
  lateSnapshot.seedResolvedDrivenTurnForTest('queued:reasonix:late-snapshot.1', 0);
  const lateSnapshotLive: AgentMessage[] = [];
  lateSnapshot.subscribe((message) => lateSnapshotLive.push(message));
  writeDurableRows(lateSnapshotRows, 66, [0, 0, 0, 0]);
  await waitFor(() => runNotifications(lateSnapshotLive).length > 0);
  const lateRunning = runSummaries(lateSnapshotLive, 'running');
  const lateRunningAt = lateRunning[0] ? lateSnapshotLive.indexOf(lateRunning[0]) : -1;
  const lateSnapshotFooterAt = lateSnapshotLive.findIndex((frame) => frame.type === 'run-summary'
    && frame.key === lateFinalKey && frame.status === 'done');
  const latePaired = lateSnapshotLive[lateRunningAt + 1];
  check('a created initial snapshot published after its turn returned still carries no running; the pair follows it',
    lateRunning.length === 1
      && lateRunning[0]?.key === lateFinalKey
      && lateSnapshotFooterAt >= 0
      && lateSnapshotFooterAt < lateRunningAt
      && latePaired?.type === 'run-summary'
      && latePaired.key === lateFinalKey
      && latePaired.status === 'done'
      && JSON.stringify(runNotifications(lateSnapshotLive)) === JSON.stringify([`done:${lateFinalKey}`]),
    JSON.stringify(runSummaries(lateSnapshotLive)));
  await lateSnapshot.close();
  writeDurableRows(initial, 8);

  for (const stopReason of [undefined, 'future_stop']) {
    let malformedAlive = true;
    const malformedTransport: ReasonixAcpTransport = {
      get alive() { return malformedAlive; },
      async sessionPrompt() { return stopReason === undefined ? {} : { stopReason }; },
      sessionCancel() {},
      async close() { malformedAlive = false; },
    };
    const malformed = ReasonixDriveConnection.fromTransport(session, info, malformedTransport);
    await malformed.getHistory();
    let malformedRejected = false;
    try { await malformed.sendPrompt({ text: `malformed ${String(stopReason)}` }); } catch { malformedRejected = true; }
    check(`a ${stopReason === undefined ? 'missing' : 'unknown'} stopReason fails closed and demotes Drive`,
      malformedRejected && !malformed.driving && malformed.getPending().length === 1);
    await malformed.close();
  }

  const permissionTransport = new FakeTransport();
  const permissionConnection = new TestDriveConnection(session, info, permissionTransport);
  const interactionSeen: AgentMessage[] = [];
  permissionConnection.subscribe((message) => interactionSeen.push(message));
  permissionConnection.pushStatus({
    sessionId: id,
    sequence: 1,
    status: { state: 'idle', usage: { cumulative: {
      promptTokens: 9,
      completionTokens: 3,
      reasoningTokens: 2,
      cacheHitTokens: 4,
      cacheMissTokens: 5,
      estimated: true,
      estimatedCost: 0.01,
      source: 'executor',
      costComplete: false,
    } } },
  });
  permissionConnection.pushStatus({
    sessionId: id,
    sequence: 1,
    status: { state: 'idle', usage: { cumulative: { promptTokens: 99, completionTokens: 1 } } },
  });
  permissionConnection.pushStatus({
    sessionId: id,
    sequence: 2,
    status: { state: 'idle', usage: { cumulative: {
      promptTokens: 12,
      completionTokens: 4,
      cacheHitTokens: 6,
      cacheMissTokens: 6,
      estimated: false,
      estimatedCost: 0.02,
      source: 'executor',
      costComplete: true,
    } } },
  });
  permissionConnection.pushStatus({ sessionId: id, sequence: Number.MAX_SAFE_INTEGER, status: null });
  permissionConnection.pushStatus({ sessionId: id, sequence: 3, status: { state: 'running' } });
  const usageRows = interactionSeen.filter((message): message is Extract<AgentMessage, { type: 'metadata-update' }> =>
    message.type === 'metadata-update' && message.key === 'sessionUsage');
  check('status parsing emits monotone cumulative usage without token-count double counting',
    interactionSeen.every((message) => message.type !== 'token-count')
      && interactionSeen.some((message) => message.type === 'status' && message.status === 'running')
      && usageRows.length === 2
      && (usageRows[0]?.value as { input?: number; cacheReadSubset?: number; cost?: number }).input === 9
      && (usageRows[0]?.value as { cacheReadSubset?: number }).cacheReadSubset === 4
      && !Object.prototype.hasOwnProperty.call(usageRows[0]?.value ?? {}, 'cost')
      && (usageRows[1]?.value as { input?: number; cost?: number }).input === 12
      && (usageRows[1]?.value as { cost?: number }).cost === 0.02,
    JSON.stringify(usageRows));
  permissionConnection.pushAuthoritativeMode('yolo');
  const rowsBeforeStaleDisk = interactionSeen.length;
  permissionConnection.pushNativeMetadata('ask', {
    promptTokens: 8,
    completionTokens: 3,
    cacheHitTokens: 4,
    cacheMissTokens: 4,
  });
  check('a delayed metadata snapshot cannot roll back ACP-confirmed mode or cumulative usage',
    permissionConnection.info.currentMode === 'yolo'
      && interactionSeen.length === rowsBeforeStaleDisk,
    JSON.stringify(interactionSeen.slice(rowsBeforeStaleDisk)));
  permissionConnection.pushNativeMetadata('yolo', {
    estimated: false,
    estimatedCost: 0.01,
    source: 'executor',
    costComplete: true,
  });
  const correctedUsage = interactionSeen.filter((message): message is Extract<AgentMessage, { type: 'metadata-update' }> =>
    message.type === 'metadata-update' && message.key === 'sessionUsage').at(-1);
  check('a partial cost correction preserves previously known cumulative buckets',
    (correctedUsage?.value as { input?: number; output?: number; cost?: number }).input === 12
      && (correctedUsage?.value as { output?: number }).output === 4
      && (correctedUsage?.value as { cost?: number }).cost === 0.01,
    JSON.stringify(correctedUsage));
  const permissionRoundTrip = permissionConnection.askPermission({
    sessionId: id,
    toolCall: {
      toolCallId: 'permission-round-trip',
      title: 'Edit workspace',
      rawInput: { path: '/tmp/example.ts', patch: 'bounded detail' },
    },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow Bash(<rule>) for this session', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const permissionCard = permissionConnection.getPending().find(
    (message) => message.type === 'permission-request' && message.requestId === 'permission-round-trip',
  );
  check('permission cards expose canonical decisions and preserve bounded native tool detail',
    permissionCard?.type === 'permission-request'
      && JSON.stringify(permissionCard.options) === JSON.stringify(['approve', 'approve-rule', 'reject'])
      && permissionCard.toolName === 'Edit workspace'
      && permissionCard.detail?.includes('/tmp/example.ts') === true,
    JSON.stringify(permissionCard));
  const duplicatePermission = await permissionConnection.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'permission-round-trip', title: 'Duplicate' },
    options: [],
  });
  const foreignSessionPermission = await permissionConnection.askPermission({
    sessionId: 'another-session',
    toolCall: { toolCallId: 'foreign-session-permission', title: 'Foreign' },
    options: [],
  });
  check('duplicate and foreign-session permission requests cancel without replacing the resolver',
    duplicatePermission.outcome.outcome === 'cancelled'
      && foreignSessionPermission.outcome.outcome === 'cancelled'
      && permissionConnection.getPending().filter((message) => message.type === 'permission-request').length === 1);
  await permissionConnection.respondPermission('permission-round-trip', 'approve-rule');
  const permissionSelection = await permissionRoundTrip;
  check('canonical approve-rule maps back to the measured native allow-always option',
    permissionSelection.outcome.outcome === 'selected'
      && permissionSelection.outcome.optionId === 'allow_always',
    JSON.stringify(permissionSelection));

  const oversizedPermissionResult = permissionConnection.askPermission({
    sessionId: id,
    toolCall: {
      toolCallId: 'native-id-'.repeat(8_000),
      title: 'Oversized title '.repeat(5_000),
    },
    options: [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
  });
  const oversizedPermissionCard = permissionConnection.getPending().find(
    (message) => message.type === 'permission-request' && message.requestId.startsWith('reasonix-permission:'),
  );
  check('oversized native permission ids are replaced and retained card fields stay bounded',
    oversizedPermissionCard?.type === 'permission-request'
      && oversizedPermissionCard.requestId.length < 128
      && oversizedPermissionCard.title.length <= 512,
    oversizedPermissionCard?.type === 'permission-request'
      ? `id=${oversizedPermissionCard.requestId.length} title=${oversizedPermissionCard.title.length}`
      : 'missing');
  if (oversizedPermissionCard?.type === 'permission-request') {
    await permissionConnection.respondPermission(oversizedPermissionCard.requestId, 'reject');
  }
  check('the replacement permission id still resolves the native request',
    (await oversizedPermissionResult).outcome.outcome === 'selected');

  const unsupportedOptions = await permissionConnection.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'unsupported-options', title: 'Unknown choice vocabulary' },
    options: [{ optionId: 'x'.repeat(513), name: 'Allow once', kind: 'allow_once' }],
  });
  check('permissions with no safely representable native option cancel immediately',
    unsupportedOptions.outcome.outcome === 'cancelled'
      && !permissionConnection.getPending().some((message) => message.type === 'permission-request'
        && message.requestId === 'unsupported-options'));
  const misleadingPermission = await permissionConnection.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'misleading-option', title: 'Misleading option' },
    options: [{ optionId: 'never_allow', name: 'Never allow', kind: 'never_allow' }],
  });
  const excessivePermission = await permissionConnection.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'excessive-options', title: 'Too many options' },
    options: Array.from({ length: 65 }, (_unused, index) => ({
      optionId: `allow_${index}`,
      name: `Allow ${index}`,
      kind: index === 0 ? 'allow_once' : 'unknown',
    })),
  });
  check('unknown permission vocabulary and over-cap option sets fail closed as a whole',
    misleadingPermission.outcome.outcome === 'cancelled'
      && excessivePermission.outcome.outcome === 'cancelled');

  const unprovedQuestion = await permissionConnection.askPermission({
    sessionId: id,
    toolCall: {
      toolCallId: 'ask-q42-choice',
      title: 'Ask user',
      rawInput: {
        id: 'q42',
        question: 'Which path should Reasonix take?',
        options: [
          { label: 'Alpha', description: 'Use the first path.' },
          { label: 'Beta', description: 'Use the second path.' },
        ],
        multi: false,
      },
    },
    options: [
      { optionId: 'q42:1', name: 'Alpha' },
      { optionId: 'q42:2', name: 'Beta' },
      { optionId: 'q42:cancel', name: 'Cancel' },
    ],
  });
  check('an ask request outside the captured shape (lower-case option fields, no native kinds) is cancelled, not shown',
    unprovedQuestion.outcome.outcome === 'cancelled'
      && !permissionConnection.getPending().some((message) => message.type === 'question-request'));

  const stoppedPermission = permissionConnection.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'stop-pending', title: 'Pending during Stop' },
    options: [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
  });
  const stopCommands = await permissionConnection.listCommands();
  const stopResult = await permissionConnection.runCommand('stop');
  check('Stop is advertised once and settles pending interactive requests through the app command path',
    stopCommands.filter((command) => command.name === 'stop' && command.kind === 'action').length === 1
      && stopResult?.notice === 'Stop requested.'
      && permissionTransport.cancels.includes(id)
      &&
    (await stoppedPermission).outcome.outcome === 'cancelled'
      && permissionConnection.getPending().every((message) => message.type !== 'permission-request'
        && message.type !== 'question-request')
      && interactionSeen.some((message) => message.type === 'permission-resolved'
        && message.requestId === 'stop-pending'));
  await permissionConnection.close();

  const throwingCancelTransport = new ThrowingCancelTransport();
  const throwingCancel = new TestDriveConnection(session, info, throwingCancelTransport);
  const throwingPermission = throwingCancel.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'throwing-stop', title: 'Pipe races exit' },
    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  });
  throwingCancel.cancel();
  check('Stop settles interactive requests even when session/cancel races a broken pipe',
    (await throwingPermission).outcome.outcome === 'cancelled'
      && throwingCancel.getPending().length === 0);
  await throwingCancel.close();

  const modelDisabledTransport = new FakeTransport();
  const modelDisabled = new TestDriveConnection(session, info, modelDisabledTransport);
  let modelSelectionRefused = false;
  try {
    await modelDisabled.sendPrompt({
      text: 'unproved model selection',
      model: { providerID: 'provider', modelID: 'model' },
    });
  } catch { modelSelectionRefused = true; }
  check('a model selection on a connection that cannot confirm it natively is refused before queueing or native delivery',
    modelSelectionRefused
      && modelDisabledTransport.prompts.length === 0
      && modelDisabled.getPending().length === 0);
  await modelDisabled.close();

  const closeTransport = new FakeTransport();
  const closeQueued = new TestDriveConnection(session, info, closeTransport);
  await closeQueued.getHistory();
  const closeFirst = closeQueued.sendPrompt({ text: 'already native before close' });
  await waitFor(() => closeTransport.prompts.length === 1);
  const closeSecond = closeQueued.sendPrompt({ text: 'queued behind close' });
  await closeQueued.close();
  await Promise.allSettled([closeFirst, closeSecond]);
  check('close prevents a queued-but-not-started prompt from reaching ACP',
    JSON.stringify(closeTransport.prompts) === JSON.stringify(['already native before close']));

  const foreignTransport = new FakeTransport();
  const foreign = new TestDriveConnection(session, info, foreignTransport);
  const foreignSeen: AgentMessage[] = [];
  foreign.subscribe((message) => foreignSeen.push(message));
  await foreign.getHistory();
  const permission = foreign.askPermission({
    sessionId: id,
    toolCall: { toolCallId: 'foreign-permission', title: 'Pending write', rawInput: { command: 'touch file' } },
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
  });
  const foreignSending = foreign.sendPrompt({ text: 'ours' });
  await waitFor(() => foreign.getPending().some((message) => message.type === 'user-message'));
  const foreignRecord = { role: 'user', content: 'terminal write', raw_content: 'terminal write', createdAt: 3 };
  const foreignLine = JSON.stringify(foreignRecord);
  const foreignOffset = deliveredOffset + Buffer.byteLength(`${delivered}\n`);
  foreign.pushDurableUser(
    foreignRecord,
    { index: 3, offset: foreignOffset, length: Buffer.byteLength(`${foreignLine}\n`), role: 'user', authoredTurn: 2 },
    [{ type: 'user-message', text: 'terminal write', key: 'native-foreign' }],
  );
  check('a foreign user line self-demotes and keeps accepted pending prompts',
    foreign.getPending().length === 1
      && foreignSeen.some((message) => message.type === 'metadata-update'),
    JSON.stringify({ pending: foreign.getPending(), seen: foreignSeen }));
  const permissionResult = await permission;
  let stalePermissionRejected = false;
  try { await foreign.respondPermission('foreign-permission', 'approve'); } catch { stalePermissionRejected = true; }
  check('demotion cancels the native turn, closes the writer, and settles permissions',
    foreignTransport.cancels.includes(id)
      && foreignTransport.closed
      && permissionResult.outcome.outcome === 'cancelled'
      && stalePermissionRejected);
  const postDemoteCount = foreignSeen.length;
  foreign.pushStatus({ sessionId: id, sequence: 99, status: { state: 'running' } });
  foreign.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late buffered output' } },
  });
  check('buffered child status and output are ignored after demotion',
    foreignSeen.length === postDemoteCount);
  let demotedRejected = false;
  try { await foreign.sendPrompt({ text: 'after demotion' }); } catch { demotedRejected = true; }
  // Demotion refuses subsequent writes: conformance C14 (reasonix).
  if (!demotedRejected) throw new Error('a demoted connection accepted a write');
  await foreignSending.catch(() => {});
  await foreign.close();

  const idleTailRows: ReasonixTranscriptRecord[] = [
    ...initial,
    { role: 'user', content: 'abandoned native prompt', raw_content: 'abandoned native prompt', createdAt: 4 },
  ];
  writeDurableRows(idleTailRows, 19);
  const idleDriveTransport = new FakeTransport();
  const idleDrive = new TestDriveConnection(session, info, idleDriveTransport);
  const idleDriveReplay = await idleDrive.getHistory();
  check('an idle Drive connection does not hide an interrupted pre-existing native user tail',
    idleDriveReplay.some((message) => message.type === 'run-summary'
      && message.status === 'cancelled'
      && message.userMessageKey === `reasonix:${id}:message:2`),
    JSON.stringify(idleDriveReplay));
  await idleDrive.close();

  // Reset the durable fixture for delayed-flush/cancellation queue tests.
  const baseSnapshot = writeDurableRows(initial, 20);

  const rewritePendingTransport = new FakeTransport();
  const rewritePending = new TestDriveConnection(session, info, rewritePendingTransport);
  await rewritePending.getHistory();
  const rewritePendingSend = rewritePending.sendPrompt({ text: 'same text after rewrite', clientMessageId: 'rewrite-client' });
  await waitFor(() => rewritePending.getPending().some((message) => message.type === 'user-message'));
  const rewriteQueued = rewritePending.getPending().find(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message',
  );
  rewritePending.rewriteHistory();
  const rewriteText = 'same text after rewrite';
  const rewriteRecord: ReasonixTranscriptRecord = { role: 'user', content: rewriteText, raw_content: rewriteText };
  const rewriteDisplay: ReasonixDisplayEntry = {
    index: 2,
    offset: baseSnapshot.byteLength,
    length: Buffer.byteLength(`${JSON.stringify(rewriteRecord)}\n`),
    role: 'user',
    authoredTurn: 1,
    startsTurn: true,
  };
  const rewrittenNative: AgentMessage = {
    type: 'user-message',
    text: rewriteText,
    key: `reasonix:${id}:message:2`,
  };
  rewritePending.pushHistorySnapshot(
    [...initial, rewriteRecord],
    [...baseSnapshot.entries, rewriteDisplay],
    [rewrittenNative],
    rewriteDisplay.offset + rewriteDisplay.length + 1,
  );
  check('a history rewrite cannot transfer a queued key to an identical foreign replacement',
    rewrittenNative.type === 'user-message'
      && rewrittenNative.key === `reasonix:${id}:message:2`
      && rewrittenNative.clientKey === undefined
      && rewritePending.getPending().some((message) => message.type === 'user-message'
        && message.key === rewriteQueued?.key && message.queued === true),
    JSON.stringify({ native: rewrittenNative, pending: rewritePending.getPending() }));
  await rewritePendingSend.catch(() => {});
  await rewritePending.close();

  let cancelledThenNextCall = 0;
  let cancelledThenNextAlive = true;
  const cancelledThenNextTransport: ReasonixAcpTransport = {
    get alive() { return cancelledThenNextAlive; },
    async sessionPrompt(params) {
      cancelledThenNextCall += 1;
      const text = params.prompt[0]?.text ?? '';
      // `createdAt` here has to be BYTE-IDENTICAL to what the first call wrote
      // for the same row, which is `5 + 1`. Writing 5 rewrites row 2 of the
      // durable prefix between revision 21 and 22, and the drive is right to
      // call that a history rewrite: it demotes to read-only and resets. It
      // only stayed hidden because the debounced watcher usually never
      // publishes the intermediate 4-row snapshot, so nothing had recorded the
      // prefix it was about to contradict. When the watcher did land there,
      // this scenario failed for the fixture's reason and not its own.
      const current = cancelledThenNextCall === 1 ? [...initial] : [
        ...initial,
        { role: 'user', content: 'cancelled persisted user', raw_content: 'cancelled persisted user', createdAt: 6 },
        { role: 'tool', name: '__reasonix_local_only__', tool_call_id: '__reasonix_local_only__' },
      ];
      const rows: ReasonixTranscriptRecord[] = [
        ...current,
        { role: 'user', content: text, raw_content: text, createdAt: 5 + cancelledThenNextCall },
        ...(cancelledThenNextCall === 1
          ? [{ role: 'tool', name: '__reasonix_local_only__', tool_call_id: '__reasonix_local_only__' } satisfies ReasonixTranscriptRecord]
          : [{ role: 'assistant', content: 'next answer', workDurationMs: 1 } satisfies ReasonixTranscriptRecord]),
      ];
      writeDurableRows(rows, 20 + cancelledThenNextCall);
      return { stopReason: cancelledThenNextCall === 1 ? 'cancelled' : 'end_turn' };
    },
    sessionCancel() {},
    async close() { cancelledThenNextAlive = false; },
  };
  const cancelledThenNext = new TestDriveConnection(session, info, cancelledThenNextTransport);
  const cancelledThenNextLive: AgentMessage[] = [];
  cancelledThenNext.subscribe((message) => cancelledThenNextLive.push(message));
  await cancelledThenNext.getHistory();
  await cancelledThenNext.sendPrompt({ text: 'cancelled persisted user', clientMessageId: 'cancelled-persisted' });
  const cancelledFirstReplay = await cancelledThenNext.getHistory();
  await cancelledThenNext.sendPrompt({ text: 'prompt after cancelled user', clientMessageId: 'after-cancelled' });
  const cancelledThenNextReplay = await cancelledThenNext.getHistory();
  check('a cancelled persisted user without an assistant rebases the next native index',
    cancelledThenNext.driving
      && cancelledThenNext.getPending().length === 0
      && cancelledThenNextLive.some((message) => message.type === 'run-summary'
        && message.status === 'cancelled'
        && message.userMessageKey?.startsWith('queued:reasonix:'))
      && cancelledFirstReplay.some((message) => message.type === 'run-summary'
        && message.status === 'cancelled'
        && message.userMessageKey?.startsWith('queued:reasonix:'))
      && cancelledThenNextReplay.some((message) => message.type === 'user-message'
        && message.text === 'prompt after cancelled user'
        && message.clientKey === 'after-cancelled'),
    JSON.stringify({ pending: cancelledThenNext.getPending(), live: cancelledThenNextLive,
      cancelledFirstReplay, replay: cancelledThenNextReplay }));
  const nextTurnKey = `reasonix:${id}:message:5:summary`;
  await waitFor(() => runNotifications(cancelledThenNextLive).length > 0);
  check('a cancelled turn raises no running while the next driven turn pairs its footer once',
    runSummaries(cancelledThenNextLive, 'running').length === 1
      && runSummaries(cancelledThenNextLive, 'running')[0]?.key === nextTurnKey
      && runSummaries(cancelledThenNextLive, 'cancelled').length > 0
      && JSON.stringify(runNotifications(cancelledThenNextLive)) === JSON.stringify([`done:${nextTurnKey}`]),
    JSON.stringify(runSummaries(cancelledThenNextLive)));
  await cancelledThenNext.close();

  for (const terminalReason of ['end_turn', 'refusal'] as const) {
    writeDurableRows(initial, 30);
    let call = 0;
    let terminalAlive = true;
    const firstText = `${terminalReason} persisted user`;
    const secondText = `${terminalReason} next prompt`;
    const terminalTransport: ReasonixAcpTransport = {
      get alive() { return terminalAlive; },
      async sessionPrompt(params) {
        call += 1;
        const text = params.prompt[0]?.text ?? '';
        const rows: ReasonixTranscriptRecord[] = call === 1
          ? [...initial, { role: 'user', content: text, raw_content: text }]
          : [
            ...initial,
            { role: 'user', content: firstText, raw_content: firstText },
            { role: 'user', content: secondText, raw_content: secondText },
            { role: 'assistant', content: 'terminal next answer', workDurationMs: 1 },
          ];
        writeDurableRows(rows, 30 + call);
        return { stopReason: call === 1 ? terminalReason : 'end_turn' };
      },
      sessionCancel() {},
      async close() { terminalAlive = false; },
    };
    const terminal = new TestDriveConnection(session, info, terminalTransport);
    await terminal.getHistory();
    await terminal.sendPrompt({ text: firstText, clientMessageId: `${terminalReason}-first` });
    await terminal.sendPrompt({ text: secondText, clientMessageId: `${terminalReason}-second` });
    const replay = await terminal.getHistory();
    check(`${terminalReason} without an assistant row rebases the next prompt index`,
      terminal.driving
        && terminal.getPending().length === 0
        && replay.some((message) => message.type === 'user-message'
          && message.text === secondText && message.clientKey === `${terminalReason}-second`),
      JSON.stringify(replay));
    await terminal.close();
  }

  writeDurableRows(initial, 22);

  const preflightTransport = new FakeTransport();
  preflightTransport.finish();
  const preflight = new TestDriveConnection(session, info, preflightTransport);
  const preflightSeen: AgentMessage[] = [];
  preflight.subscribe((message) => preflightSeen.push(message));
  await preflight.getHistory();
  const preflightForeign = { role: 'user', content: 'foreign before send', raw_content: 'foreign before send' };
  const preflightRows = [...initial, preflightForeign];
  const preflightLines = preflightRows.map((row) => JSON.stringify(row));
  let preflightOffset = 0;
  const preflightDisplay = preflightLines.map((line, index) => {
    const role = preflightRows[index]!.role;
    const entry = {
      index,
      offset: preflightOffset,
      length: Buffer.byteLength(`${line}\n`),
      role,
      authored_turn: Math.floor(index / 2),
      ...(role === 'user' ? { starts_turn: true } : {}),
    };
    preflightOffset += Buffer.byteLength(`${line}\n`);
    return entry;
  });
  writeFileSync(transcriptPath, `${preflightLines.join('\n')}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, revision: 21, entries: preflightDisplay })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: preflightOffset, revision: 21 })}\n`);
  let preflightRejected = false;
  try { await preflight.sendPrompt({ text: 'must not reach ACP' }); } catch { preflightRejected = true; }
  check('prompt admission detects an already-durable foreign user row before touching ACP',
    preflightRejected
      && preflightTransport.prompts.length === 0
      && !preflight.driving
      && preflight.getPending().length === 0
      && preflightSeen.some((message) => message.type === 'user-message'
        && message.text === 'must not reach ACP' && message.queued === true)
      && preflightSeen.some((message) => message.type === 'history-reset'),
    JSON.stringify({ prompts: preflightTransport.prompts, pending: preflight.getPending(), seen: preflightSeen }));
  await preflight.close();

  writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, revision: 22, entries: [
    { index: 0, offset: offsets[0], length: Buffer.byteLength(`${lines[0]}\n`), role: 'user', authored_turn: 0, starts_turn: true },
    { index: 1, offset: offsets[1], length: Buffer.byteLength(`${lines[1]}\n`), role: 'assistant', authored_turn: 0 },
  ] })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({
    schema_version: 1,
    log_size: Buffer.byteLength(`${lines.join('\n')}\n`),
    revision: 22,
  })}\n`);

  const delayedTransport = new FakeTransport();
  delayedTransport.finish();
  const delayed = new TestDriveConnection(session, info, delayedTransport);
  const delayedLive: AgentMessage[] = [];
  delayed.subscribe((message) => delayedLive.push(message));
  await delayed.getHistory();
  const delayedFirst = delayed.sendPrompt({ text: 'delayed first', clientMessageId: 'delayed-client-1' });
  const delayedSecond = delayed.sendPrompt({ text: 'delayed second', clientMessageId: 'delayed-client-2' });
  const delayedPending = delayed.getPending().filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message',
  );
  await Promise.all([delayedFirst, delayedSecond]);
  check('concurrent joined-client admissions retain FIFO order before any durable flush',
    JSON.stringify(delayedTransport.prompts) === JSON.stringify(['delayed first', 'delayed second'])
      && delayedPending.length === 2
      && delayedPending[0]?.text === 'delayed first'
      && delayedPending[1]?.text === 'delayed second',
    JSON.stringify({ prompts: delayedTransport.prompts, pending: delayedPending }));

  const delayedRows = [
    ...initial,
    { role: 'user', content: 'delayed first', raw_content: 'delayed first', createdAt: 4 },
    { role: 'assistant', content: 'delayed answer one', workDurationMs: 2 },
    { role: 'user', content: 'delayed second', raw_content: 'delayed second', createdAt: 5 },
    { role: 'assistant', content: 'delayed answer two', workDurationMs: 3 },
  ];
  const delayedLines = delayedRows.map((row) => JSON.stringify(row));
  let delayedOffset = 0;
  const delayedDisplay = delayedLines.map((line, index) => {
    const role = delayedRows[index]!.role;
    const entry = {
      index,
      offset: delayedOffset,
      length: Buffer.byteLength(`${line}\n`),
      role,
      authored_turn: Math.floor(index / 2),
      ...(role === 'user' ? { starts_turn: true } : {}),
    };
    delayedOffset += Buffer.byteLength(`${line}\n`);
    return entry;
  });
  writeFileSync(transcriptPath, `${delayedLines.join('\n')}\n`);
  writeFileSync(displayIndexPath, `${JSON.stringify({ schema_version: 1, revision: 23, entries: delayedDisplay })}\n`);
  writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: delayedOffset, revision: 23 })}\n`);
  const delayedReplay = await delayed.getHistory();
  // A same-content sidecar write gives the debounced watcher a deterministic
  // post-replay event; replay itself must not consume the live tail.
  writeFileSync(eventIndexPath, `${JSON.stringify({ schema_version: 1, log_size: delayedOffset, revision: 23 })}\n`);
  const delayedDelivered = await waitFor(() => delayed.getPending().length === 0
    && delayedLive.filter((message) => message.type === 'user-message' && message.queued === false).length >= 2, 3_000);
  const deliveredUsers = delayedLive.filter(
    (message): message is Extract<AgentMessage, { type: 'user-message' }> => message.type === 'user-message' && message.queued === false,
  );
  check('normal end_turn keeps speculative indexes until a delayed two-turn flush reconciles in order',
    delayedDelivered
      && delayed.driving
      && delayedReplay.some((message) => message.type === 'user-message' && message.key === delayedPending[0]?.key)
      && deliveredUsers.some((message) => message.key === delayedPending[0]?.key && message.clientKey === 'delayed-client-1')
      && deliveredUsers.some((message) => message.key === delayedPending[1]?.key && message.clientKey === 'delayed-client-2'),
    JSON.stringify({
      driving: delayed.driving,
      pending: delayed.getPending(),
      deliveredUsers,
      replayUsers: delayedReplay.filter((message) => message.type === 'user-message'),
      live: delayedLive,
    }));

  const streamedBase = writeDurableRows(initial, 24);
  const streamedTransport = new FakeTransport();
  const streamed = new TestDriveConnection(session, info, streamedTransport);
  const streamedLive: AgentMessage[] = [];
  streamed.subscribe((message) => streamedLive.push(message));
  await streamed.getHistory();
  const streamedTurn = streamed.sendPrompt({ text: 'streamed delayed row' });
  await waitFor(() => streamedTransport.prompts.length === 1);
  streamed.pushUpdate({
    sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'retained live answer' } },
  });
  const streamedUserRows: ReasonixTranscriptRecord[] = [
    ...initial,
    { role: 'user', content: 'streamed delayed row', raw_content: 'streamed delayed row' },
  ];
  writeDurableRows(streamedUserRows, 25);
  streamedTransport.finish();
  await streamedTurn;
  streamed.pushStatus({ sessionId: id, sequence: 1, status: { state: 'idle' } });
  check('native idle cannot clear streamed output while its assistant row is still delayed',
    streamedLive.some((message) => message.type === 'model-output' && message.delta === 'retained live answer')
      && !streamedLive.some((message) => message.type === 'status' && message.status === 'idle'),
    JSON.stringify(streamedLive));
  const streamedCompleteRows: ReasonixTranscriptRecord[] = [
    ...streamedUserRows,
    { role: 'assistant', content: 'retained live answer' },
  ];
  const streamedComplete = writeDurableRows(streamedCompleteRows, 26);
  streamed.pushHistorySnapshot(
    streamedCompleteRows,
    streamedComplete.entries,
    [],
    streamedComplete.byteLength,
  );
  check('the deferred native idle publishes after the assistant row becomes durable',
    streamedLive.some((message) => message.type === 'status' && message.status === 'idle'),
    JSON.stringify(streamedLive));
  await streamed.close();
  writeDurableRows(delayedRows, 23);

  const claimedOffset = delayedDisplay[2]!.offset;
  delayed.pushDurableUser(
    { role: 'user', content: 'foreign duplicate offset', raw_content: 'foreign duplicate offset' },
    { index: 2, offset: claimedOffset, length: 24, role: 'user', authoredTurn: 1 },
    [{ type: 'user-message', text: 'foreign duplicate offset', key: 'native-duplicate-offset' }],
  );
  check('reusing a claimed offset and index for different text demotes instead of re-keying the foreign row',
    !delayed.driving
      && delayedLive.some((message) => message.type === 'metadata-update'));
  await delayed.close();

  let cancellationAlive = true;
  const cancellationTransport: ReasonixAcpTransport & { closed: boolean } = {
    get alive() { return cancellationAlive; },
    closed: false,
    async sessionPrompt() { return { stopReason: 'cancelled' }; },
    sessionCancel() {},
    async close() { this.closed = true; cancellationAlive = false; },
  };
  const cancellation = new TestDriveConnection(session, info, cancellationTransport);
  const cancellationLive: AgentMessage[] = [];
  cancellation.subscribe((message) => cancellationLive.push(message));
  await cancellation.getHistory();
  await cancellation.sendPrompt({ text: 'cancelled without durable row', clientMessageId: 'cancel-client' });
  const cancellationReplay = await cancellation.getHistory();
  let postCancelRejected = false;
  try { await cancellation.sendPrompt({ text: 'must not inherit uncertain index' }); } catch { postCancelRejected = true; }
  check('cancelled/no-row ambiguity demotes and preserves one replayable queued row before later writes',
    !cancellation.driving
      && cancellationTransport.closed
      && postCancelRejected
      && cancellationReplay.some((message) => message.type === 'user-message'
        && message.text === 'cancelled without durable row'
        && message.queued === true
        && message.clientKey === 'cancel-client')
      && cancellationLive.some((message) => message.type === 'metadata-update'),
    JSON.stringify({ replay: cancellationReplay, live: cancellationLive }));
  await cancellation.close();

  const eventAheadBase = writeDurableRows(initial, 30);
  const eventAheadBaseDisplay = eventAheadBase.entries.map((entry) => ({
    index: entry.index,
    offset: entry.offset,
    length: entry.length,
    role: entry.role,
  }));
  writeFileSync(session.displayIndexPath, `${JSON.stringify({
    schema_version: 1,
    revision: 30,
    revision_known: true,
    transcript_size: eventAheadBase.byteLength,
    message_count: initial.length,
    entries: eventAheadBaseDisplay,
  })}\n`);
  const eventAheadDigest = 'a'.repeat(64);
  const eventAheadTipDigest = 'b'.repeat(64);
  const eventAheadWriter = 'event-ahead-fixture';
  const eventAheadRows: ReasonixTranscriptRecord[] = [
    ...initial,
    {
      role: 'user',
      content: 'accepted event-ahead refusal',
      raw_content: 'accepted event-ahead refusal',
      createdAt: 31,
    },
    {
      role: 'assistant',
      content: 'refused after durable event append',
      workDurationMs: 1,
      tool_execution: { name: 'shell', status: 'completed' },
    },
    { role: 'tool', name: 'shell', content: 'tool request persisted', tool_call_id: 'event-tool' },
    { role: 'tool', name: 'shell', content: 'tool result persisted', tool_call_id: 'event-tool' },
  ];
  const eventAheadLog = [
    {
      schema_version: 1,
      type: 'replace',
      revision: 30,
      messages: initial,
      content_digest: eventAheadDigest,
      writer_id: eventAheadWriter,
    },
    {
      schema_version: 1,
      type: 'append',
      revision: 31,
      base_revision: 30,
      message_index: initial.length,
      messages: eventAheadRows.slice(initial.length),
      content_digest: eventAheadTipDigest,
      writer_id: eventAheadWriter,
    },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n';
  let eventAheadAlive = true;
  const eventAheadTransport: ReasonixAcpTransport & { closed: boolean } = {
    get alive() { return eventAheadAlive; },
    closed: false,
    async sessionPrompt() {
      writeFileSync(session.eventLogPath, eventAheadLog);
      writeFileSync(session.eventIndexPath, `${JSON.stringify({
        schema_version: 1,
        log_size: Buffer.byteLength(eventAheadLog),
        message_count: eventAheadRows.length,
        revision: 31,
        writer_id: eventAheadWriter,
        content_digest: eventAheadTipDigest,
      })}\n`);
      writeFileSync(session.metaPath, `${JSON.stringify({
        id,
        schema_version: 2,
        revision: 31,
        writer_id: eventAheadWriter,
        content_digest: eventAheadTipDigest,
      })}\n`);
      return { stopReason: 'refusal' };
    },
    sessionCancel() {},
    async close() { this.closed = true; eventAheadAlive = false; },
  };
  const eventAhead = new TestDriveConnection(session, info, eventAheadTransport);
  const eventAheadLive: AgentMessage[] = [];
  eventAhead.subscribe((message) => eventAheadLive.push(message));
  await eventAhead.getHistory();
  let eventAheadRejected = false;
  try {
    await eventAhead.sendPrompt({
      text: 'accepted event-ahead refusal',
      clientMessageId: 'event-ahead-client',
    });
  } catch {
    eventAheadRejected = true;
  }
  const eventAheadReplay = await eventAhead.getHistory();
  const freshEventAheadObserve = new ReasonixObserveConnection({ session, info: { ...info, attachMode: 'observe' } });
  const freshEventAheadReplay = await freshEventAheadObserve.getHistory();
  check('a validated event-journal append outranks stale flat/display sidecars without NACK or data loss',
    !eventAheadRejected
      && eventAhead.driving
      && eventAheadReplay.some((message) => message.type === 'user-message'
        && message.text === 'accepted event-ahead refusal'
        && message.clientKey === 'event-ahead-client')
      && eventAheadReplay.some((message) => message.type === 'model-output'
        && message.text === 'refused after durable event append')
      && freshEventAheadReplay.some((message) => message.type === 'user-message'
        && message.text === 'accepted event-ahead refusal')
      && freshEventAheadReplay.some((message) => message.type === 'model-output'
        && message.text === 'refused after durable event append'),
    JSON.stringify({ eventAheadRejected, driving: eventAhead.driving, eventAheadLive,
      eventAheadReplay, freshEventAheadReplay }));

  const eventAheadSerialized = eventAheadRows.map((row) => JSON.stringify(row));
  let eventAheadOffset = 0;
  let eventAheadTurn = 0;
  const eventAheadDisplay = eventAheadSerialized.map((line, index) => {
    const role = eventAheadRows[index]?.role;
    if (role === 'user' && index >= initial.length) eventAheadTurn += 1;
    const entry = {
      index,
      offset: eventAheadOffset,
      length: Buffer.byteLength(`${line}\n`),
      role,
      authored_turn: index < initial.length ? eventAheadBase.entries[index]?.authoredTurn : eventAheadTurn,
      ...(role === 'user' ? { starts_turn: true } : {}),
    };
    eventAheadOffset += entry.length;
    return entry;
  });
  writeFileSync(session.transcriptPath, `${eventAheadSerialized.join('\n')}\n`);
  writeFileSync(session.displayIndexPath, `${JSON.stringify({
    schema_version: 1,
    revision: 31,
    revision_known: true,
    transcript_size: eventAheadOffset,
    message_count: eventAheadRows.length,
    entries: eventAheadDisplay,
  })}\n`);
  const convergedEventAheadReplay = await eventAhead.getHistory();
  check('flat/display catch-up to the reconciled event revision preserves Drive ownership and identities',
    eventAhead.driving
      && convergedEventAheadReplay.some((message) => message.type === 'user-message'
        && message.text === 'accepted event-ahead refusal'
        && message.clientKey === 'event-ahead-client'),
    JSON.stringify({ driving: eventAhead.driving, convergedEventAheadReplay }));
  await freshEventAheadObserve.close();
  await eventAhead.close();

  const capTransport = new FakeTransport();
  const capped = new TestDriveConnection(session, info, capTransport);
  await capped.getHistory();
  const capSends = Array.from({ length: 129 }, (_unused, index) =>
    capped.sendPrompt({ text: `bounded-${index}` }).then(() => undefined, (error: unknown) => error));
  await waitFor(() => capped.getPending().filter((message) => message.type === 'user-message').length === 128);
  const capLast = await capSends[128];
  check('concurrent admissions cannot race past the 128-prompt retained bound',
    capped.getPending().filter((message) => message.type === 'user-message').length === 128
      && capLast instanceof Error,
    `pending=${capped.getPending().length} last=${String(capLast)}`);
  await capped.close();
  await Promise.all(capSends);

  let initFailureAlive = true;
  const initFailureTransport: ReasonixAcpTransport & { closed: boolean } = {
    get alive() { return initFailureAlive; },
    closed: false,
    async initialize() { throw new Error('fixture session/load refused'); },
    async sessionPrompt() { return { stopReason: 'end_turn' }; },
    sessionCancel() {},
    async close() { this.closed = true; initFailureAlive = false; },
  };
  const initFailure = new TestDriveConnection(session, info, initFailureTransport);
  const initFailureLive: AgentMessage[] = [];
  initFailure.subscribe((message) => initFailureLive.push(message));
  let initFailed = false;
  try { await initFailure.listCommands(); } catch { initFailed = true; }
  check('command-discovery initialization failure demotes the attached writer and broadcasts posture',
    initFailed
      && !initFailure.driving
      && initFailureTransport.closed
      && initFailureLive.some((message) => message.type === 'metadata-update'),
    JSON.stringify(initFailureLive));
  await initFailure.close();

  // ---- Captured 2026-12-10 on 2.61.0 and 1.25.2 (reasonix-surface-capture.json) ----
  writeDurableRows(initial, 900);
  type QuestionCard = Extract<AgentMessage, { type: 'question-request' }>;
  const questionCard = (connection: TestDriveConnection, requestId: unknown): QuestionCard | undefined =>
    connection.getPending().find((message): message is QuestionCard =>
      message.type === 'question-request' && message.requestId === requestId);
  for (const version of ['v2.61.0', 'v1.25.2'] as const) {
    const captured = surface[version];
    const askTransport = new FakeTransport();
    const asking = new TestDriveConnection({ ...session }, { ...info }, askTransport);
    const askSeen: AgentMessage[] = [];
    asking.subscribe((message) => askSeen.push(message));
    await asking.getHistory();
    const [library, scope, dismissed] = captured.ask.requests;
    const libraryAnswer = asking.askPermission({ ...library!, sessionId: id });
    const libraryCard = questionCard(asking, library!.toolCall?.toolCallId);
    check(`${version}: an ask question is one single-choice card with its header and choices and no free text`,
      JSON.stringify(libraryCard?.questions) === JSON.stringify([{
        question: 'Which library should the probe use?',
        header: 'Library',
        options: [{ label: 'Alpha', description: 'The first path' }, { label: 'Beta', description: 'The second path' }],
        freeText: false,
      }]),
      JSON.stringify(libraryCard));
    if (libraryCard) await asking.answerQuestion(libraryCard.requestId, [['Beta']]);
    const scopeAnswer = asking.askPermission({ ...scope!, sessionId: id });
    const scopeCard = questionCard(asking, scope!.toolCall?.toolCallId);
    if (scopeCard) await asking.answerQuestion(scopeCard.requestId, [['Narrow']]);
    const answered = [await libraryAnswer, await scopeAnswer];
    check(`${version}: each chosen label answers with the native option Reasonix received, one question at a time`,
      JSON.stringify(answered) === JSON.stringify(captured.ask.answers.slice(0, 2))
        && JSON.stringify(scopeCard?.questions[0]?.options)
          === JSON.stringify([{ label: 'Narrow' }, { label: 'Wide', description: 'Touch every caller' }])
        && askSeen.filter((message) => message.type === 'question-resolved').length === 2,
      JSON.stringify({ answered, scopeCard }));
    const dismissedAnswer = asking.askPermission({ ...dismissed!, sessionId: id });
    const dismissedCard = questionCard(asking, dismissed!.toolCall?.toolCallId);
    if (dismissedCard) await asking.rejectQuestion(dismissedCard.requestId);
    check(`${version}: dismissing a question selects Reasonix's own Cancel option`,
      JSON.stringify(await dismissedAnswer) === JSON.stringify(captured.ask.answers[2])
        && asking.getPending().length === 0,
      JSON.stringify(captured.ask.answers[2]));
    await asking.close();
  }

  const shapeTransport = new FakeTransport();
  const shapes = new TestDriveConnection({ ...session }, { ...info }, shapeTransport);
  await shapes.getHistory();
  const capturedAsk = surface['v2.61.0'].ask.requests[0]!;
  const capturedAskInput = capturedAsk.toolCall?.rawInput as { options: Array<{ Label: string; Description: string }> };
  const shapeOutcomes = await Promise.all([
    { ...capturedAsk, toolCall: { ...capturedAsk.toolCall, toolCallId: 'ask-shape-multi', rawInput: { ...capturedAskInput, multi: true } } },
    { ...capturedAsk, toolCall: { ...capturedAsk.toolCall, toolCallId: 'ask-shape-extra' },
      options: [...capturedAsk.options ?? [], { optionId: 'q1:3', name: 'Gamma', kind: 'allow_once' }] },
    { ...capturedAsk, toolCall: { ...capturedAsk.toolCall, toolCallId: 'ask-shape-kind' },
      options: (capturedAsk.options ?? []).map((option) => ({ ...option, kind: 'allow_always' })) },
  ].map((params) => shapes.askPermission({ ...params, sessionId: id })));
  check('a multi-select ask, an unlisted native option or another option kind is cancelled, not shown as a question',
    shapeOutcomes.every((outcome) => outcome.outcome.outcome === 'cancelled')
      && !shapes.getPending().some((message) => message.type === 'question-request'),
    JSON.stringify(shapeOutcomes));
  await shapes.close();

  const inbox = join(root, '.cosyncing', 'inbox');
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, 'cap-note.txt'), 'note body\n');
  writeFileSync(join(inbox, 'cap note.txt'), 'note body\n');
  const noteFile = { name: 'cap-note.txt', mimeType: 'text/plain', brokerPath: join(inbox, 'cap-note.txt') };
  const spacedFile = { name: 'cap note.txt', mimeType: 'text/plain', brokerPath: join(inbox, 'cap note.txt') };
  const composedNote = reasonixPromptWithFiles(root, 'CAP_FILE summarize the attached note.', [noteFile]);
  const composedSpaced = reasonixPromptWithFiles(root, 'CAP_FILE summarize the attached note.', [spacedFile]);
  check('a broker-staged file becomes the @ reference text both versions stored verbatim, spaces escaped their way',
    (['v2.61.0', 'v1.25.2'] as const).every((version) =>
      surface[version].fileRawContents[0] === composedNote
        && surface[version].adapterRawContents.includes(composedSpaced)
        && isReasonixDurablePromptEcho(surface[version].fileRawContents[0], composedNote)),
    JSON.stringify({ composedNote, composedSpaced }));
  const fileTransport = new FakeTransport();
  fileTransport.finish();
  const filing = new TestDriveConnection({ ...session }, { ...info }, fileTransport);
  await filing.getHistory();
  await filing.sendPrompt({ text: 'CAP_FILE summarize the attached note.', files: [noteFile], clientMessageId: 'file-client' });
  const queuedFileRow = filing.getPending().find((message) => message.type === 'user-message');
  check('Drive delivers attached files as references in the one prompt text, and queues that same text',
    JSON.stringify(fileTransport.prompts) === JSON.stringify([composedNote])
      && queuedFileRow?.type === 'user-message' && queuedFileRow.text === composedNote
      && queuedFileRow.clientKey === 'file-client',
    JSON.stringify({ prompts: fileTransport.prompts, queuedFileRow }));
  await filing.close();
  writeFileSync(join(root, 'outside.txt'), 'outside\n');
  const refusedTransport = new FakeTransport();
  refusedTransport.finish();
  const refusing = new TestDriveConnection({ ...session }, { ...info }, refusedTransport);
  await refusing.getHistory();
  const refusals = await Promise.all([
    { text: 'outside the inbox', files: [{ name: 'outside.txt', mimeType: 'text/plain', brokerPath: join(root, 'outside.txt') }] },
    { text: 'missing from the inbox', files: [{ name: 'gone.txt', mimeType: 'text/plain', brokerPath: join(inbox, 'gone.txt') }] },
    { text: 'inline bytes only', files: [{ name: 'inline.txt', mimeType: 'text/plain', data: 'aW5saW5l' }] },
    { text: 'an inline image', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] } as PromptInput,
  ].map((input) => refusing.sendPrompt(input).then(() => 'sent', (error: unknown) => String(error))));
  check('a file outside the broker inbox, a missing one, inline bytes and an inline image are refused before queueing',
    refusals.every((outcome) => outcome !== 'sent')
      && refusedTransport.prompts.length === 0
      && refusing.getPending().length === 0
      && refusing.driving,
    JSON.stringify(refusals));
  await refusing.close();

  class SwitchingTransport extends FakeTransport {
    readonly order: string[] = [];
    async configureModel(selection: PromptInput['model']): Promise<{ value: string; changed: boolean } | undefined> {
      if (!selection) return undefined;
      this.order.push(`model:${selection.providerID}/${selection.modelID}`);
      return { value: `${selection.providerID}/${selection.modelID}`, changed: true };
    }
    override async sessionPrompt(params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) {
      this.order.push('prompt');
      return super.sessionPrompt(params);
    }
  }
  const switching = new SwitchingTransport();
  switching.finish();
  let catalogChanges = 0;
  const switched = new TestDriveConnection({ ...session }, { ...info }, switching, {
    onCatalogChange: () => { catalogChanges += 1; },
  });
  const switchSeen: AgentMessage[] = [];
  switched.subscribe((message) => switchSeen.push(message));
  await switched.getHistory();
  await switched.sendPrompt({ text: 'CAP_MODEL first turn', model: { providerID: 'fixture', modelID: 'fixture-model-b' } });
  check('a model Reasonix confirms before the prompt moves the row, the composer and the catalog to it',
    JSON.stringify(switching.order) === JSON.stringify(['model:fixture/fixture-model-b', 'prompt'])
      && switched.info.model === 'fixture/fixture-model-b'
      && switched.info.currentModel?.modelID === 'fixture-model-b'
      && catalogChanges === 1
      && switchSeen.some((message) => message.type === 'metadata-update' && message.key === 'sessionInfo'
        && (message.value as { model?: unknown }).model === 'fixture/fixture-model-b'),
    JSON.stringify({ order: switching.order, info: switched.info, catalogChanges }));
  await switched.close();

  const commandTransport = new FakeTransport();
  commandTransport.finish();
  const commanding = new TestDriveConnection({ ...session }, { ...info }, commandTransport);
  await commanding.getHistory();
  commanding.pushUpdate({ sessionId: id, update: surface['v2.61.0'].availableCommands });
  const capturedCommands = await commanding.listCommands();
  await commanding.runCommand('explore', 'CAP_LOCATE where is cap-note.txt');
  const sentCommand = commandTransport.prompts[0] ?? '';
  check('the captured command catalog is offered whole and a native command is sent as its slash line',
    JSON.stringify(capturedCommands.map((command) => command.name)) === JSON.stringify([
      'stop', 'explore', 'init', 'install-capability', 'locate', 'reasonix-guide', 'research', 'review', 'security-review', 'test',
    ])
      && capturedCommands.every((command) => command.name === 'stop' || (command.kind === 'prompt' && !!command.description))
      && sentCommand === '/explore CAP_LOCATE where is cap-note.txt',
    JSON.stringify({ capturedCommands, sentCommand }));
  check('the command line is its own durable echo: 2.61.0 stores it as sent, 1.25.2 as the rendered skill',
    surface['v2.61.0'].commandRawContent[0] === sentCommand
      && surface['v1.25.2'].commandRawContent[0] !== sentCommand
      && isReasonixDurablePromptEcho(surface['v1.25.2'].commandRawContent[0], sentCommand)
      && !isReasonixDurablePromptEcho(surface['v1.25.2'].commandRawContent[0], '/explore another question')
      && !isReasonixDurablePromptEcho(surface['v1.25.2'].commandRawContent[0], '/review CAP_LOCATE where is cap-note.txt'),
    JSON.stringify(surface['v1.25.2'].commandRawContent[0]?.slice(0, 80)));
  await commanding.close();

  // 1.25.2 stores a custom command or an MCP prompt sent as a slash line as its rendered text
  // (captured 2026-12-11), and refuses a second Reasonix runtime on a session one already holds. The
  // row at the index this connection reserved for the slash prompt is its echo; a plain prompt still
  // needs its text back.
  {
    const rendered = surface['v1.25.2'].renderedCommands!;
    check('the captured slash renders are not their sent text, the plain line is, and a second runtime was refused',
      rendered.rows.filter((row) => isReasonixSlashLine(row.sent)).length === 3
        && rendered.rows.every((row) => isReasonixSlashLine(row.sent) === (row.rawContent !== row.sent))
        && rendered.rows.filter((row) => isReasonixSlashLine(row.sent))
          .every((row) => !isReasonixDurablePromptEcho(row.rawContent, row.sent) && isReasonixEchoAtReservedRow(row.rawContent, row.sent))
        && !isReasonixEchoAtReservedRow('CAP_CUSTOM hello Alice Bob, first arg Alice.\nSecond line stays.', 'CAP plain line')
        && /in use by another Reasonix process/.test(rendered.secondRuntimeLoad.message),
      JSON.stringify(rendered.rows));
    const renderedCase = async (sent: string, rawContent: string, index: number, revision: number) => {
      const { byteLength } = writeDurableRows(initial, revision);
      const transport = new FakeTransport();
      const connection = new TestDriveConnection({ ...session }, { ...info }, transport);
      const seen: AgentMessage[] = [];
      connection.subscribe((message) => seen.push(message));
      await connection.getHistory();
      const sending = connection.sendPrompt({ text: sent, clientMessageId: `client:${revision}` });
      sending.catch(() => {});
      await waitFor(() => transport.prompts.length === 1);
      const queued = connection.getPending().find((message) => message.type === 'user-message');
      const record = { role: 'user', content: rawContent, raw_content: rawContent, createdAt: 5 };
      const line = JSON.stringify(record);
      const native: AgentMessage[] = [{ type: 'user-message', text: rawContent, key: `reasonix:${id}:message:${index}` }];
      connection.pushDurableUser(
        record,
        { index, offset: byteLength, length: Buffer.byteLength(`${line}\n`), role: 'user', authoredTurn: 1 },
        native,
      );
      const result = {
        driving: connection.driving,
        pending: connection.getPending().filter((message) => message.type === 'user-message').length,
        claimedKey: native[0]?.type === 'user-message' ? native[0].key : undefined,
        queuedKey: queued?.type === 'user-message' ? queued.key : undefined,
      };
      transport.finish();
      await sending.catch(() => {});
      await connection.close();
      return result;
    };
    let revision = 940;
    for (const row of rendered.rows.filter((candidate) => isReasonixSlashLine(candidate.sent))) {
      const claimed = await renderedCase(row.sent, row.rawContent, 2, revision++);
      check(`a rendered ${row.sent.split(' ')[0]} row at the reserved index is the prompt's own echo, and Drive stays`,
        claimed.driving && claimed.pending === 0 && !!claimed.queuedKey && claimed.claimedKey === claimed.queuedKey,
        JSON.stringify(claimed));
    }
    const [firstSlash] = rendered.rows;
    const elsewhere = await renderedCase(firstSlash!.sent, firstSlash!.rawContent, 3, revision++);
    check('a rendered row at an index the slash prompt did not reserve is still a foreign write',
      !elsewhere.driving, JSON.stringify(elsewhere));
    const plain = await renderedCase('CAP plain line', firstSlash!.rawContent, 2, revision++);
    check('a plain prompt whose reserved row holds other text is still a foreign write',
      !plain.driving, JSON.stringify(plain));
    restoreOriginalInitialRows();
  }

  // A dismissed question ends the turn with the ask tool's row last; the next prompt is still admitted.
  for (const version of ['v2.61.0', 'v1.25.2'] as const) {
    writeDurableRows(initial, version === 'v2.61.0' ? 910 : 920);
    const captured = surface[version];
    let releaseDismissed!: () => void;
    const dismissedGate = new Promise<void>((resolve) => { releaseDismissed = resolve; });
    let promptCalls = 0;
    const dismissTransport = new FakeTransport();
    dismissTransport.finish();
    const answerPrompt = dismissTransport.sessionPrompt.bind(dismissTransport);
    dismissTransport.sessionPrompt = async (params) => {
      promptCalls += 1;
      if (promptCalls > 1) return answerPrompt(params);
      dismissTransport.prompts.push(params.prompt[0]?.text ?? '');
      await dismissedGate;
      const failure = captured.askCancelledPromptError;
      if (failure) throw new AcpRpcError(failure.code, failure.message, failure.data);
      return { stopReason: 'error' };
    };
    const dismissing = new TestDriveConnection({ ...session }, { ...info }, dismissTransport);
    const dismissSeen: AgentMessage[] = [];
    dismissing.subscribe((message) => dismissSeen.push(message));
    await dismissing.getHistory();
    const turn = dismissing.sendPrompt({ text: 'CAP_ASKX this one is dismissed' });
    await waitFor(() => dismissTransport.prompts.length === 1);
    dismissing.pushUpdate({ sessionId: id, update: { sessionUpdate: 'tool_call', toolCallId: 'call_cap_ask_2', title: 'ask' } });
    const askAnswer = dismissing.askPermission({ ...captured.ask.requests[2]!, sessionId: id });
    const card = questionCard(dismissing, captured.ask.requests[2]!.toolCall?.toolCallId);
    if (card) await dismissing.rejectQuestion(card.requestId);
    await askAnswer;
    writeDurableRows(
      [...initial, ...captured.dismissedQuestionTurn],
      version === 'v2.61.0' ? 911 : 921,
      [0, 0, ...captured.dismissedQuestionTurn.map(() => 1)],
    );
    releaseDismissed();
    await turn.catch(() => undefined);
    let nextError = '';
    await dismissing.sendPrompt({ text: 'after the dismissed question' }).catch((error: unknown) => { nextError = String(error); });
    check(`${version}: a turn ended by a dismissed question keeps Drive, says why, and admits the next prompt`,
      dismissing.driving
        && nextError === ''
        && JSON.stringify(dismissTransport.prompts) === JSON.stringify(['CAP_ASKX this one is dismissed', 'after the dismissed question'])
        && dismissSeen.some((message) => message.type === 'error'
          && message.message === 'Reasonix ended the turn because its question was dismissed.'),
      JSON.stringify({ driving: dismissing.driving, nextError, prompts: dismissTransport.prompts }));
    await dismissing.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
