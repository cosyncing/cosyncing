#!/usr/bin/env bun
export {};
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONTEXT_INJECTION_EVENT, type AgentMessage } from '@cosyncing/adapter-api';
import {
  grokContextUsage,
  grokMessageKey,
  grokPromptId,
  mapGrokInterruptedTail,
  mapGrokTranscript,
  mapGrokUpdate,
  type GrokUpdateRecord,
} from '../src/mapping.ts';
import { fixtureUpdates } from './fixtures/tree.ts';

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
function typed<T extends AgentMessage['type']>(messages: AgentMessage[], type: T): Extract<AgentMessage, { type: T }>[] {
  return messages.filter((message): message is Extract<AgentMessage, { type: T }> => message.type === type);
}

const records = fixtureUpdates();
const entries = records.map((record, lineIndex) => ({ record, lineIndex, offset: lineIndex * 100, length: 100 }));
const traces: string[] = [];
const mapped = mapGrokTranscript('019f9d70-e38e-7591-9a24-74a06ad89476', entries, (event) => traces.push(`${event.op}:${event.detail}`));

const users = typed(mapped, 'user-message');
check('only user_message_chunk becomes a human bubble', users.length === 1 && users[0]?.text === 'fixture prompt', JSON.stringify(users));
check('the user key is the durable event id', users[0]?.key === grokMessageKey('019f9d70-e38e-7591-9a24-74a06ad89476', records[0]!, 0), users[0]?.key);
check('answer and thought chunks retain their exact text',
  typed(mapped, 'model-output')[0]?.text === 'fixture answer'
    && typed(mapped, 'thinking')[0]?.text === 'fixture thought');
// Replay is COMPLETE text, never a delta. `delta` means "add this to whatever
// that key already holds", so a reader that streamed the turn and is then
// handed the durable history adds the answer to itself. Measured on installed
// v107 by attaching in `observe` to one session per harness: reasonix, cline,
// kilo and omp all replayed `text`; grok replayed `delta`, and grok was the
// only lane whose answer rendered more than once on screen.
check('replayed answer and thought rows are complete text, not deltas',
  typed(mapped, 'model-output').every((row) => row.delta === undefined && row.final === true)
    && typed(mapped, 'thinking').every((row) => row.delta === undefined),
  JSON.stringify([typed(mapped, 'model-output'), typed(mapped, 'thinking')]));
const streamedChunks = ['first', ' second', ' third'].map((text, index) => ({
  method: 'session/update',
  params: {
    sessionId: 'accumulate',
    _meta: { eventId: `answer-${index + 1}`, promptId: 'prompt-1', streamStartMs: 500 },
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  },
}));
const accumulated = typed(
  mapGrokTranscript('accumulate', streamedChunks.map((record, lineIndex) => ({
    record, lineIndex, offset: lineIndex * 100, length: 100,
  }))),
  'model-output',
);
check('one streamed answer replays as ONE complete row, in its first position',
  accumulated.length === 1 && accumulated[0]?.text === 'first second third',
  JSON.stringify(accumulated));
const sameTurnAnswer = mapGrokUpdate({
  method: 'session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'answer-2', promptId: 'prompt-1', streamStartMs: 100 },
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' continued' } },
  },
}, { sessionId: 's', lineIndex: 2 });
const firstTurnAnswer = mapGrokUpdate({
  method: 'session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'answer-1', promptId: 'prompt-1', streamStartMs: 100 },
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
  },
}, { sessionId: 's', lineIndex: 1 });
const nextTurnAnswer = mapGrokUpdate({
  method: 'session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'answer-3', promptId: 'prompt-2', streamStartMs: 200 },
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'next' } },
  },
}, { sessionId: 's', lineIndex: 3 });
check('streamed chunks share a turn-scoped key without colliding across turns',
  firstTurnAnswer[0]?.type === 'model-output'
    && sameTurnAnswer[0]?.type === 'model-output'
    && nextTurnAnswer[0]?.type === 'model-output'
    && firstTurnAnswer[0].key === sameTurnAnswer[0].key
    && firstTurnAnswer[0].key !== nextTurnAnswer[0].key,
  JSON.stringify({ firstTurnAnswer, sameTurnAnswer, nextTurnAnswer }));
const postToolAnswer = mapGrokUpdate({
  method: 'session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'answer-4', promptId: 'prompt-1', streamStartMs: 300 },
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after tool' } },
  },
}, { sessionId: 's', lineIndex: 4 });
check('a later model-call segment in the same turn keeps chronological identity',
  firstTurnAnswer[0]?.type === 'model-output'
    && postToolAnswer[0]?.type === 'model-output'
    && firstTurnAnswer[0].key !== postToolAnswer[0].key,
  JSON.stringify({ firstTurnAnswer, postToolAnswer }));

const calls = typed(mapped, 'tool-call');
const toolResults = typed(mapped, 'tool-result');
check('tool metadata supplies stable identity and the read-only lookup class',
  calls.some((call) => call.callId === 'call-1' && call.toolName === 'Read file' && call.toolClass === 'lookup')
    && toolResults.some((result) => result.callId === 'call-1' && result.toolClass === 'lookup' && result.result === 'fixture output'),
  JSON.stringify({ calls, toolResults }));
const taskActivities = typed(mapped, 'agent-activity').filter((row) => row.key === 'agent:task-1');
check('vendor retry and task updates map running and terminal activity on one stable key',
  typed(mapped, 'notice').length === 1
    && taskActivities.some((row) => row.status === 'running')
    && taskActivities.some((row) => row.status === 'done' && row.agentsDone === 1 && row.agentsTotal === 1)
    && typed(mapped, 'task-list-state').some((row) => row.status === 'done'),
  JSON.stringify(taskActivities));
const childId = '01a0561a-1148-7d30-bfe3-8b2775204822';
const parentId = '01a05612-d413-7182-b2c0-7908e41c9df3';
const spawned = mapGrokUpdate({
  method: '_x.ai/session/update',
  params: {
    sessionId: parentId,
    _meta: { eventId: 'subagent-spawned' },
    update: {
      sessionUpdate: 'subagent_spawned',
      subagent_id: childId,
      child_session_id: childId,
      parent_session_id: parentId,
      description: 'Return CHILD_SUBAGENT_OK',
    },
  },
}, { sessionId: parentId, lineIndex: 20 });
const finished = mapGrokUpdate({
  method: '_x.ai/session/update',
  params: {
    sessionId: parentId,
    _meta: { eventId: 'subagent-finished' },
    update: {
      sessionUpdate: 'subagent_finished',
      subagent_id: childId,
      child_session_id: childId,
      status: 'completed',
      tokens_used: 10_400,
      output: 'CHILD_SUBAGENT_OK',
    },
  },
}, { sessionId: parentId, lineIndex: 21 });
check('measured Grok subagent events share one activity key and terminate done',
  spawned[0]?.type === 'agent-activity'
    && finished[0]?.type === 'agent-activity'
    && spawned[0].key === `agent:${childId}`
    && finished[0].key === spawned[0].key
    && spawned[0].status === 'running'
    && finished[0].status === 'done'
    && finished[0].agentsDone === 1,
  JSON.stringify({ spawned, finished }));
const summary = typed(mapped, 'run-summary')[0];
check('turn_completed maps the measured stop reason and per-turn usage',
  summary?.status === 'done' && summary.tokens?.input === 11 && summary.tokens.output === 4,
  JSON.stringify(summary));
const cachedSummary = mapGrokUpdate({
  method: '_x.ai/session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'summary-cached', promptId: 'prompt-cached' },
    update: {
      sessionUpdate: 'turn_completed',
      prompt_id: 'prompt-cached',
      stop_reason: 'end_turn',
      usage: { inputTokens: 31, outputTokens: 7, cachedReadTokens: 19 },
    },
  },
}, { sessionId: 's', lineIndex: 10 });
check('turn_completed preserves measured cache-read usage',
  cachedSummary[0]?.type === 'run-summary' && cachedSummary[0].tokens?.cacheRead === 19,
  JSON.stringify(cachedSummary));
// Read off the installed v79 transcript: a 429 exhausts `retry_state` and Grok
// closes the turn with `stop_reason: "rate_limit"`, no usage and no answer.
// `done` renders a turn that produced nothing as one that finished normally.
const rateLimited = mapGrokUpdate({
  method: '_x.ai/session/update',
  params: {
    sessionId: 's',
    _meta: { eventId: 'summary-rate-limited' },
    update: {
      sessionUpdate: 'turn_completed',
      prompt_id: 'prompt-rate-limited',
      stop_reason: 'rate_limit',
      elapsed_ms: 2362,
    },
  },
}, { sessionId: 's', lineIndex: 11 });
check('a turn Grok ends on a rate limit is not a completed turn',
  rateLimited[0]?.type === 'run-summary'
    && rateLimited[0].status === 'error'
    && rateLimited[0].tokens === undefined,
  JSON.stringify(rateLimited));

// The measured shape: a real `turn_completed` carries `_meta` WITHOUT `promptId` and names its
// turn only in `update.prompt_id`. Every fixture above injects `_meta.promptId`, which is the one
// shape that never exercises the fallback — so this record is the regression guard. Its summary
// must share the turn id of the answers it completes, or the native usage it carries is orphaned.
const measuredSessionId = '01a0636b-51b2-72b2-afbb-ce0cee7a1150';
const measuredPromptId = '49b82b0b-1c50-4913-862e-c7c20b0783a5';
const measuredSummaryRecord = {
  timestamp: 1788374417,
  method: '_x.ai/session/update',
  params: {
    sessionId: measuredSessionId,
    update: {
      sessionUpdate: 'turn_completed',
      prompt_id: measuredPromptId,
      stop_reason: 'end_turn',
      usage: { inputTokens: 15_912, outputTokens: 56, cachedReadTokens: 0, reasoningTokens: 22 },
    },
    _meta: { eventId: `${measuredSessionId}-61`, agentTimestampMs: 1788374417179 },
  },
};
check('turn_completed without _meta.promptId still resolves its native prompt id',
  grokPromptId(measuredSummaryRecord) === measuredPromptId,
  JSON.stringify(grokPromptId(measuredSummaryRecord)));
const measuredSummary = mapGrokUpdate(measuredSummaryRecord, { sessionId: measuredSessionId, lineIndex: 4 });
check('turn_completed anchors its run summary to the turn that produced it, with native usage',
  measuredSummary[0]?.type === 'run-summary'
    && measuredSummary[0].turnId === `grok:${measuredSessionId}:turn:${measuredPromptId}`
    && measuredSummary[0].tokens?.input === 15_912
    && measuredSummary[0].tokens.output === 56,
  JSON.stringify(measuredSummary));

// `completedAt` is milliseconds to everything downstream. Grok's own `timestamp` is SECONDS, and
// this record proves it: the same instant appears as `1788374417` there and as `1788374417179` in
// `_meta.agentTimestampMs`. Passed through unconverted it made the transcript footer read
// "Finished at Jan 21, 1970 5:49 PM" on installed v69 -- before and after a reload, because the
// wrong unit was stored. The agent's own millisecond stamp is the oracle: the two must agree to
// within the second that the seconds form rounds away.
const measuredCompletedAt = measuredSummary[0]?.type === 'run-summary'
  ? measuredSummary[0].completedAt
  : undefined;
check('turn_completed reports its completion in milliseconds, not seconds',
  measuredCompletedAt === 1_788_374_417_000
    && Math.abs(measuredCompletedAt - 1_788_374_417_179) < 1_000,
  JSON.stringify({ measuredCompletedAt, agentTimestampMs: 1_788_374_417_179 }));

// G1: the row that OPENS a turn is the one row that cannot name it. Measured across 43 real
// sessions, a `user_message_chunk` carries no prompt id in any carrier — `params._meta` holds only
// `{agentTimestampMs, eventId}` and its own `update._meta` only `{modelId, promptIndex}` — while the
// answers and the completion of the same turn all carry it. Mapped per record, the prompt therefore
// lands on `turn-line:N` while its summary lands on `turn:<uuid>`, and the client
// (session_conversation_turns.dart) drops a summary it cannot bind, taking Grok's only carrier of
// per-turn token usage with it. Whole-transcript mapping must close that gap.
const measuredPromptRecord = {
  timestamp: 1788374400,
  method: '_x.ai/session/update',
  params: {
    sessionId: measuredSessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'measured prompt' },
      _meta: { modelId: 'grok-4', promptIndex: 0 },
    },
    _meta: { eventId: `${measuredSessionId}-2`, agentTimestampMs: 1788374400000 },
  },
};
const measuredAnswerRecord = {
  timestamp: 1788374410,
  method: '_x.ai/session/update',
  params: {
    sessionId: measuredSessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'measured answer' } },
    _meta: {
      eventId: `${measuredSessionId}-40`, agentTimestampMs: 1788374410000,
      promptId: measuredPromptId, streamStartMs: 1788374409000, chunkId: 3,
    },
  },
};
const secondPromptRecord = {
  timestamp: 1788374500,
  method: '_x.ai/session/update',
  params: {
    sessionId: measuredSessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'second prompt' },
      _meta: { modelId: 'grok-4', promptIndex: 1 },
    },
    _meta: { eventId: `${measuredSessionId}-90`, agentTimestampMs: 1788374500000 },
  },
};
const asEntries = (list: readonly unknown[]) => list.map((record, lineIndex) =>
  ({ record: record as typeof measuredSummaryRecord, lineIndex, offset: lineIndex * 100, length: 100 }));

const measuredTranscript = mapGrokTranscript(measuredSessionId,
  asEntries([measuredPromptRecord, measuredAnswerRecord, measuredSummaryRecord]));
const measuredPrompt = measuredTranscript.find((message) => message.type === 'user-message');
const measuredTurnSummary = measuredTranscript.find((message) => message.type === 'run-summary');
// The summary must also name the prompt row directly. The client binds a run summary by
// assistantMessageKey, else userMessageKey, else turnId (session_conversation_turns.dart), and the
// installed raw-wire harness binds it the same way. Grok published none of the three on the live
// path, so its per-turn token usage was discarded even when the turn plainly completed.
check('a measured run summary names the prompt row it completes',
  measuredTurnSummary?.type === 'run-summary'
    && measuredPrompt?.type === 'user-message'
    && measuredTurnSummary.userMessageKey === measuredPrompt.key,
  JSON.stringify({
    summaryUserMessageKey: measuredTurnSummary?.type === 'run-summary' ? measuredTurnSummary.userMessageKey : undefined,
    promptKey: measuredPrompt?.type === 'user-message' ? measuredPrompt.key : undefined,
  }));

check('a measured prompt row shares the turn id of the summary that completes it',
  measuredPrompt?.type === 'user-message'
    && measuredTurnSummary?.type === 'run-summary'
    && measuredPrompt.turnId === `grok:${measuredSessionId}:turn:${measuredPromptId}`
    && measuredTurnSummary.turnId === measuredPrompt.turnId,
  JSON.stringify({
    prompt: measuredPrompt?.type === 'user-message' ? measuredPrompt.turnId : undefined,
    summary: measuredTurnSummary?.type === 'run-summary' ? measuredTurnSummary.turnId : undefined,
  }));

// A prompt whose turn never completed must NOT borrow the next turn's identity.
const danglingTranscript = mapGrokTranscript(measuredSessionId,
  asEntries([measuredPromptRecord, secondPromptRecord, measuredAnswerRecord, measuredSummaryRecord]));
const dangling = danglingTranscript.filter((message) => message.type === 'user-message');
check('an unfinished turn keeps its line fallback instead of borrowing the next turn',
  dangling.length === 2
    && dangling[0]?.type === 'user-message'
    && dangling[0].turnId === `grok:${measuredSessionId}:turn-line:0`
    && dangling[1]?.type === 'user-message'
    && dangling[1].turnId === `grok:${measuredSessionId}:turn:${measuredPromptId}`,
  JSON.stringify(dangling.map((m) => (m.type === 'user-message' ? m.turnId : undefined))));

const unknownTraces: string[] = [];
const unknown = mapGrokUpdate({
  method: '_x.ai/session/update',
  params: { sessionId: 's', update: { sessionUpdate: 'future_vendor_value', payload: true } },
}, { sessionId: 's', lineIndex: 12, trace: (event) => unknownTraces.push(event.op) });
check('unknown additive values fail open to neutral context and trace',
  unknown[0]?.type === 'event'
    && unknown[0].name === CONTEXT_INJECTION_EVENT
    && unknownTraces.includes('unknown-session-update'),
  JSON.stringify({ unknown, unknownTraces }));

const garbage = mapGrokUpdate({ garbage: true }, { sessionId: 's', lineIndex: 13 });
check('garbage input is total and never becomes a user bubble',
  garbage.length === 1 && garbage[0]?.type === 'event', JSON.stringify(garbage));

const forgedUserRecord = {
  method: 'future/session/update',
  params: { sessionId: 's', update: { sessionUpdate: 'user_message_chunk', content: 'forged user' } },
};
const forgedUser = mapGrokUpdate(forgedUserRecord, { sessionId: 's', lineIndex: 14 });
check('an unmeasured method cannot forge a human bubble or interrupted turn',
  forgedUser.length === 1
    && forgedUser[0]?.type === 'event'
    && mapGrokInterruptedTail('s', [{ record: forgedUserRecord, lineIndex: 14, offset: 0, length: 1 }]) === undefined,
  JSON.stringify(forgedUser));

const interruptedRecords = records.slice(0, 1);
const interrupted = mapGrokInterruptedTail('s', interruptedRecords.map((record, lineIndex) => ({ record, lineIndex, offset: 0, length: 1 })));
check('an ownerless durable user tail becomes a cancelled run', interrupted?.type === 'run-summary' && interrupted.status === 'cancelled', JSON.stringify(interrupted));
check('a terminal boundary clears the interrupted-tail projection', mapGrokInterruptedTail('s', entries) === undefined);

const usage = grokContextUsage({ contextTokensUsed: 15, contextWindowTokens: 500_000 });
check('session aggregate emits only derived context usage, not a token-count reading',
  usage?.type === 'metadata-update'
    && usage.key === 'contextUsage'
    && (usage.value as { used?: number }).used === 15,
  JSON.stringify(usage));

// A real Grok 1.0.92 updates.jsonl (a 2026-11-24 capture, scrubbed of paths, host and the
// custom model's name). Six prompts through the adapter: a plain answer, a write that was
// approved, a write that was rejected, a long answer stopped mid-turn, one more answer, and
// one after a fresh adapter resumed the session, as after a broker restart. Grok ended the
// rejected turn itself (`stop_reason: cancelled`, `cancellationCategory: PermissionRejected`)
// and the stopped one as `MidTurnAbort`. The store also holds three `background_tasks`
// snapshots with an empty `tasks` list, one per `session/load` (Create's, then each Drive child's).
const capturedSessionId = '01a20cf4-7344-7f02-ace8-e17183132705';
const capturedEntries = readFileSync(join(import.meta.dir, 'fixtures', 'grok-1.0.92', 'updates.jsonl'), 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line, lineIndex) => ({ record: JSON.parse(line) as GrokUpdateRecord, lineIndex, offset: lineIndex * 1_000, length: line.length + 1 }));
const capturedTraces: string[] = [];
const captured = mapGrokTranscript(capturedSessionId, capturedEntries, (event) => capturedTraces.push(`${event.op}:${event.detail}`));
const emptySnapshots = capturedEntries.filter((entry) =>
  (entry.record.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate === 'background_tasks');
check('a captured Grok 1.0.92 transcript maps with no unmapped, malformed or traced rows',
  capturedEntries.length === 32
    && capturedTraces.length === 0
    && captured.every((message) => message.type !== 'event'),
  JSON.stringify({ capturedTraces, events: captured.filter((message) => message.type === 'event') }));
check('Grok 1.0.92\'s empty background_tasks snapshots show nothing',
  emptySnapshots.length === 3
    && emptySnapshots.every((entry) => mapGrokUpdate(entry.record, { sessionId: capturedSessionId, lineIndex: entry.lineIndex }).length === 0),
  JSON.stringify(emptySnapshots.map((entry) => entry.record)));
const capturedUsers = typed(captured, 'user-message');
const capturedRuns = typed(captured, 'run-summary');
check('the captured prompts and turn ends replay in order, each run naming its own prompt',
  capturedUsers.map((row) => row.text.split(' ').slice(0, 3).join(' ')).join('|')
      === 'Reply with exactly|Create a new|Create a new|Write the numbers|Reply with exactly|Reply with exactly'
    && capturedRuns.map((row) => row.status).join(',') === 'done,done,cancelled,cancelled,done,done'
    && capturedRuns.every((row, index) => row.userMessageKey === capturedUsers[index]?.key && row.turnId === capturedUsers[index]?.turnId)
    && capturedRuns[0]?.tokens?.input === 10_744 && capturedRuns[0]?.tokens?.output === 22,
  JSON.stringify({ users: capturedUsers.map((row) => row.key), runs: capturedRuns }));
const capturedResults = typed(captured, 'tool-result');
check('the captured approved tools complete and the rejected write is an error result',
  [...new Set(typed(captured, 'tool-call').map((row) => row.callId))].length === 4
    && capturedResults.length === 4
    && capturedResults.filter((row) => row.isError).map((row) => row.callId).join() === 'chatcmpl-tool-b80ce483fe189982'
    && typed(captured, 'tool-call').find((row) => row.callId === 'chatcmpl-tool-bc8150ad1ff620c0')?.toolClass === 'edit',
  JSON.stringify(capturedResults.map((row) => ({ callId: row.callId, isError: row.isError }))));
check('the captured stopped turn keeps the answer text Grok stored before Stop',
  typed(captured, 'model-output').map((row) => row.text?.trim()).join('|')
    === 'PONG|DONE|1 is the multiplicative identity —|AGAIN|RESUMED',
  JSON.stringify(typed(captured, 'model-output')));

// Grok 1.0.106, captured 2026-12-10 against a scripted model and scrubbed into
// fixtures/grok-1.0.106 from the capture runs `cap-106-content` and `cap-106`. content.updates.jsonl is
// six prompts sent over ACP: text + image, text + resource_link, text + embedded resource, an image
// with no text block, an empty text block + image, and text + image + resource_link.
// image-dropped.updates.jsonl is the same with a 16x16 image, which Grok refuses to pass on.
const fixture106 = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', 'grok-1.0.106', name), 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line, lineIndex) => ({ record: JSON.parse(line) as GrokUpdateRecord, lineIndex, offset: lineIndex * 1_000, length: line.length + 1 }));
const contentId = '01a25f41-0097-7942-ab6c-08ec991bcfdc';
const contentEntries = fixture106('content.updates.jsonl');
const contentTraces: string[] = [];
const content = mapGrokTranscript(contentId, contentEntries, (event) => contentTraces.push(`${event.op}:${event.detail}`));
const contentUsers = typed(content, 'user-message');
const contentRuns = typed(content, 'run-summary');
const attachmentBodies = typed(content, 'event')
  .filter((event) => (event.payload as { source?: unknown } | undefined)?.source === 'Grok attachment')
  .map((event) => String((event.payload as { body?: unknown }).body));
check('each prompt with a text block is one row, its images counted on it, and its attachment chunks open no turn',
  contentTraces.length === 0
    && contentUsers.map((row) => `${row.text}:${row.imageCount ?? 0}`).join('|')
      === 'CONTENT_A describe the attachments:1|CONTENT_B read the linked file:0|CONTENT_C use the embedded file:0|:1|CONTENT_D two attachments:1'
    && contentRuns.length === 6
    && contentUsers.every((row) => contentRuns.some((run) => run.userMessageKey === row.key && run.turnId === row.turnId)),
  JSON.stringify({ contentTraces, users: contentUsers, runs: contentRuns.map((run) => [run.turnId, run.userMessageKey]) }));
check('a linked or embedded file is shown as named context, never as a user row',
  attachmentBodies.length === 4
    && attachmentBodies.filter((body) => body.startsWith('Attached file: notes-link.txt\nType: text/plain\nLocation: file:///workspace/capture/notes-link.txt')).length === 2
    && attachmentBodies.some((body) => body.startsWith('Attached file: embedded.txt'))
    && attachmentBodies.includes('Attached image'),
  JSON.stringify(attachmentBodies));
check('an image sent with no text block, which Grok stores without one, is shown as context and its turn still ends',
  contentRuns.filter((run) => run.userMessageKey === undefined).length === 1,
  JSON.stringify(contentRuns.map((run) => run.userMessageKey ?? null)));
const imageChunk = contentEntries.find((entry) =>
  (entry.record.params as { update?: { content?: { type?: unknown } } }).update?.content?.type === 'image')!;
check('a live image chunk alone publishes nothing: its prompt row carries the count',
  mapGrokUpdate(imageChunk.record, { sessionId: contentId, lineIndex: imageChunk.lineIndex }).length === 0);
const dropped = mapGrokTranscript('01a25f40-3a97-7e63-a694-1f5388fde7a8', fixture106('image-dropped.updates.jsonl'));
check('Grok\'s note that it did not pass an image on is a notice with its own words, and the image still counts on its row',
  typed(dropped, 'notice').length === 2
    && typed(dropped, 'notice').every((notice) => notice.message === 'Image 1 was dropped before send: too small (16×16 = 256 px); images must have at least 512 total pixels.')
    && typed(dropped, 'user-message')[0]?.imageCount === 1,
  JSON.stringify({ notices: typed(dropped, 'notice'), users: typed(dropped, 'user-message') }));

// todo.updates.jsonl: one turn whose model called todo_write with two todos (1.0.106, 2026-12-10).
const todoId = '01a25f41-d63a-7db0-ace5-4404f6c41dea';
const todo = mapGrokTranscript(todoId, fixture106('todo.updates.jsonl'));
const plans = typed(todo, 'task-list-state');
check('the plan todo_write stores is the session\'s task list, with Grok\'s statuses and priorities',
  plans.length === 1
    && plans[0]?.key === `grok:${todoId}:plan`
    && plans[0]?.status === 'running'
    && plans[0]?.source === 'native'
    && plans[0]?.sourceTool === 'todo_write'
    && JSON.stringify(plans[0]?.items) === JSON.stringify([
      { id: '0', title: 'First step', status: 'in-progress', priority: 'normal' },
      { id: '1', title: 'Second step', status: 'open', priority: 'normal' },
    ])
    && typed(todo, 'event').length === 0,
  JSON.stringify({ plans, events: typed(todo, 'event') }));
const planOf = (entries: unknown[]) => mapGrokUpdate({
  method: 'session/update',
  params: { sessionId: todoId, update: { sessionUpdate: 'plan', entries } },
}, { sessionId: todoId, lineIndex: 0 });
const settledPlan = typed(planOf([
  { content: 'First step', priority: 'high', status: 'completed' },
  { content: 'Second step', priority: 'low', status: 'cancelled' },
]), 'task-list-state')[0];
const emptied = typed(planOf([]), 'task-list-state')[0];
check('a plan with every todo settled is done, and an emptied plan clears the panel',
  settledPlan?.status === 'done'
    && settledPlan.items.map((item) => `${item.status}:${item.priority}`).join() === 'done:high,cancelled:low'
    && emptied?.status === 'cleared' && emptied.items.length === 0,
  JSON.stringify({ settledPlan, emptied }));

// subagent.updates.jsonl: one turn that spawned a foreground subagent (1.0.106, 2026-12-10).
const subagentRun = mapGrokTranscript('01a25f43-6311-7f23-82e7-2ad5d268d4d1', fixture106('subagent.updates.jsonl'));
const subagentCards = typed(subagentRun, 'agent-activity');
check('a subagent card is named by the description the model gave it, and keeps that name when it finishes',
  subagentCards.length === 2
    && subagentCards.every((card) => card.key === 'agent:01a25f43-63aa-7b60-a6fa-a6a236fb483a'
      && card.title === 'Child probe' && card.subtitle === 'general-purpose')
    && subagentCards[0]?.status === 'running'
    && subagentCards[1]?.status === 'done' && subagentCards[1]?.elapsedMs === 112 && subagentCards[1]?.toolCalls === 0,
  JSON.stringify(subagentCards));
const finishedAlone = typed(mapGrokUpdate(fixture106('subagent.updates.jsonl')
  .find((entry) => (entry.record.params as { update?: { sessionUpdate?: unknown } }).update?.sessionUpdate === 'subagent_finished')!.record,
{ sessionId: '01a25f43-6311-7f23-82e7-2ad5d268d4d1', lineIndex: 0 }), 'agent-activity')[0];
check('a subagent_finished read without its spawn falls back to the child id',
  finishedAlone?.title === 'Grok subagent 01a25f43-63aa-7b60-a6fa-a6a236fb483a' && finishedAlone.status === 'done',
  JSON.stringify(finishedAlone));

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
