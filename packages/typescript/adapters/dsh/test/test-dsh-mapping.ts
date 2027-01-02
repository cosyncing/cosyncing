/**
 * The mapping boundary: the plugin-foundation contract.
 *
 * Three properties are asserted here because they are what makes this adapter
 * survive an ecosystem of thousands of plugins it will never enumerate:
 *
 *  1. The fold is TOTAL. A real 21-event turn maps exactly; an event type this
 *     build has never seen becomes an honest activity record instead of a throw
 *     or a silent drop; `ignorable` is the one licence to omit.
 *  2. Tool cards come from the host-computed `view` and NOTHING else — no tool
 *     name is ever branched on — and an absent or unknown card falls back to the
 *     product's documented generic JSON card.
 *  3. The projection store is generic: higher-seq-wins, seeded from the history
 *     tail's consistent cut, unknown keys kept and readable but never forwarded
 *     as raw dsh-shaped values.
 *
 * Every input is a SANITIZED CAPTURE from a real dsh 0.1.0-rc.6 host, or a
 * hand-built event whose shape comes from the upstream contract.
 *
 *   bun run packages/typescript/adapters/dsh/test/test-dsh-mapping.ts   (exit 0 = all pass)
 */
export {};
import { CONTEXT_INJECTION_BODY_MAX_UNITS, CONTEXT_INJECTION_EVENT } from '@cosyncing/adapter-api';
import {
  createDshMapState,
  DSH_NOTICE_MAX_CHARS,
  dshMessageKey,
  dshProjectionMessages,
  DshProjectionStore,
  DSH_SUBAGENT_DRIVE_REASON,
  foldDshSurface,
  mapDshApproval,
  mapDshEvent,
  mapDshHistory,
  mapDshQuestion,
  mapDshSession,
  mapToolCallView,
  mapToolResultView,
  parseDshUsageSample,
  type DshHistoryEntry,
} from '../src/mapping.ts';

const FIXTURE = await Bun.file(new URL('./fixtures/dsh-0.1.0-rc.6.json', import.meta.url)).json() as {
  sessionList: { body: { result: { value: { items: Array<Record<string, unknown>> } } } };
  historyTail: { body: { result: { value: { events: DshHistoryEntry[]; projections: unknown } } } };
};

const HISTORY = FIXTURE.historyTail.body.result.value;
const SESSION_ID = 'session-7723d8e8-cf1c-4e0a-8748-3a600aa396fc';

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function typesOf(messages: Array<{ type: string }>): string {
  return messages.map((message) => message.type).join(',');
}

// ── 1. A real turn folds exactly ────────────────────────────────────────────

{
  const state = createDshMapState(SESSION_ID, false);
  const rows = mapDshHistory(HISTORY.events, state) as Array<Record<string, unknown>>;
  check(
    'the captured 21-event turn folds to its canonical rows',
    typesOf(rows as Array<{ type: string }>)
      === 'metadata-update,run-summary,user-message,event,event,metadata-update,model-output,token-count,run-summary',
    typesOf(rows as Array<{ type: string }>),
  );

  const human = rows.find((row) => row.type === 'user-message') as { text?: string; key?: string; sentAt?: number };
  check(
    'the human prompt is the only user bubble, keyed by its native message id',
    human?.text === 'Reply with exactly: OK'
      && human.key === dshMessageKey(SESSION_ID, '2adee810-fbb9-4924-a0d7-3a79318cef62')
      && typeof human.sentAt === 'number',
    JSON.stringify(human),
  );

  // Injected context is agent-visible material the user never typed. It carries
  // the provider-neutral context name so ONE client presentation can fold it,
  // and it names its origin without the reader ever seeing the wire syntax.
  const injected = rows.filter((row) =>
    row.type === 'event' && row.name === CONTEXT_INJECTION_EVENT
  ) as Array<{ payload: { source: string; body: string; truncated?: boolean } }>;
  check(
    'injected context becomes context events naming their origin, never human bubbles',
    injected.length === 2
      && injected[0]!.payload.source === '@deepseek-ai/dsh-system-prompt'
      && injected[1]!.payload.source === 'skill-catalog'
      && injected.every((row) =>
        row.payload.body.length > 0 && row.payload.body.length <= CONTEXT_INJECTION_BODY_MAX_UNITS
      ),
    injected.map((row) => `${row.payload.source}: ${row.payload.body.length} units`).join(' | '),
  );
  // These two blocks are short enough that the old notice bound never bit, so
  // the capture alone proves nothing about clipping — the oversized case below
  // is what covers it. What this does prove: an unclipped body claims nothing,
  // and carries no ellipsis the adapter added.
  check(
    'a whole context body claims no truncation and gains no ellipsis',
    injected.every((row) =>
      row.payload.truncated === undefined && !row.payload.body.endsWith('…')
    ),
    injected.map((row) => `${row.payload.body.length}/${row.payload.truncated}`).join(' | '),
  );
  // The context ceiling is a DIFFERENT policy from the notice bound, not a
  // rename of it: a notice is a one-line banner, a context body is folded away
  // and read on demand. Pinned so a later tidy-up cannot quietly re-merge them.
  check(
    'the context ceiling is far larger than the notice bound',
    CONTEXT_INJECTION_BODY_MAX_UNITS > DSH_NOTICE_MAX_CHARS * 4,
    `${CONTEXT_INJECTION_BODY_MAX_UNITS} vs ${DSH_NOTICE_MAX_CHARS}`,
  );
  check(
    'no injected context is left as an unfoldable notice',
    !rows.some((row) => row.type === 'notice'
      && String((row as { message?: string }).message ?? '').startsWith('Context added by')),
  );

  const output = rows.find((row) => row.type === 'model-output') as { text?: string; final?: boolean; key?: string };
  check(
    'the assembled assistant message is the final model output',
    output?.text === 'OK' && output.final === true && output.key === `dsh:${SESSION_ID}:turn1:step1`,
    JSON.stringify(output),
  );

  const usage = rows.find((row) => row.type === 'token-count') as { input?: number; output?: number; cacheRead?: number };
  check(
    'per-step usage rides token-count (never the cumulative tokenUsage projection)',
    usage?.input === 7987 && usage.output === 2 && usage.cacheRead === 1792,
    JSON.stringify(usage),
  );

  const runs = rows.filter((row) => row.type === 'run-summary') as Array<{ status: string; turnId: string }>;
  check(
    'the turn opens and closes as one run-summary identity',
    runs.length === 2 && runs[0]!.status === 'running' && runs[1]!.status === 'done'
      && runs[0]!.turnId === runs[1]!.turnId,
    JSON.stringify(runs),
  );

  const closed = runs[1]! as Record<string, unknown>;
  check(
    'the closed turn carries native turn elapsed time plus the model/tool work split',
    closed.totalRuntimeMs === 2572 && closed.agentRuntimeMs === 2458 && closed.executionRuntimeMs === 0,
    JSON.stringify(closed),
  );

  const turnTokens = closed.tokens as Record<string, number> | undefined;
  check(
    'the closed turn carries the folded per-turn usage',
    turnTokens?.input === 7987 && turnTokens?.output === 2
      && turnTokens?.cacheRead === 1792 && turnTokens?.cacheWrite === 0,
    JSON.stringify(turnTokens),
  );

  check(
    'the bounded fold publishes NO session-wide totals of its own',
    !rows.some((row) => row.type === 'metadata-update' && (row as { key?: string }).key === 'runtimeTotals'),
    typesOf(rows as Array<{ type: string }>),
  );

  check(
    'history replays the assembled message, not the token chunks it was built from',
    !rows.some((row) => row.type === 'thinking')
      && rows.filter((row) => row.type === 'model-output').length === 1,
  );

  // The generic activity floor still must not appear for a turn this adapter
  // fully understands. The canonical context event is exempt because it is the
  // opposite of a fallback: a deliberate, named mapping the client renders. An
  // unrecognized `dsh.*` event would still fail this.
  check(
    'a fully recognized turn produces no opaque activity records',
    !rows.some((row) => row.type === 'event' && row.name !== CONTEXT_INJECTION_EVENT),
    typesOf(rows as Array<{ type: string }>),
  );
}

// ── 2. Verbatim passthrough with no allowlist ───────────────────────────────

{
  const state = createDshMapState(SESSION_ID, true);
  const unknown = mapDshEvent(
    { event: { type: 'community-plugin/did-a-thing', seq: 99, time: 1, data: { secret: 'payload' } } },
    state,
  ) as Array<{ type: string; name?: string; payload?: Record<string, unknown> }>;
  check(
    'an event type this build has never seen becomes an honest activity record',
    unknown.length === 1 && unknown[0]!.type === 'event' && unknown[0]!.name === 'dsh.session-event'
      && unknown[0]!.payload?.eventType === 'community-plugin/did-a-thing'
      && unknown[0]!.payload?.seq === 99,
    JSON.stringify(unknown),
  );
  check(
    'the activity record carries no dsh-shaped payload out of the package',
    !JSON.stringify(unknown).includes('secret'),
  );

  const ignorable = mapDshEvent(
    { event: { type: 'community-plugin/noise', seq: 100, time: 1, ignorable: true } },
    state,
  );
  check('an ignorable event is omitted entirely', ignorable.length === 0);

  // A pathological injection is still bounded — but it says it was clipped, so
  // the client can tell the reader the block is a prefix rather than showing a
  // body that simply stops.
  const huge = 'x'.repeat(CONTEXT_INJECTION_BODY_MAX_UNITS + 500);
  const clipped = mapDshEvent(
    {
      event: {
        type: 'user/message',
        seq: 105,
        time: 1,
        data: { source: { kind: 'plugin', plugin: 'huge-plugin' }, content: [{ type: 'text', text: huge }] },
      },
    },
    state,
  ) as Array<{ payload?: { body?: string; truncated?: boolean } }>;
  check(
    'an oversized context body is clipped at the shared ceiling and declares it',
    clipped.length === 1
      && clipped[0]!.payload?.body?.length === CONTEXT_INJECTION_BODY_MAX_UNITS
      && clipped[0]!.payload?.truncated === true,
    `${clipped[0]?.payload?.body?.length} truncated=${clipped[0]?.payload?.truncated}`,
  );
  check(
    'a clipped body carries no adapter-invented ellipsis that could pass for provider text',
    !clipped[0]!.payload!.body!.endsWith('…'),
  );

  // The ceiling is measured in UTF-16 code units, so a cut can land between the
  // halves of an emoji. Half a surrogate pair is not a character — it renders as
  // a replacement glyph and is ill-formed wherever the payload is re-encoded.
  const emojiEdge = `${'x'.repeat(CONTEXT_INJECTION_BODY_MAX_UNITS - 1)}😀tail`;
  const emojiClipped = mapDshEvent(
    {
      event: {
        type: 'user/message',
        seq: 106,
        time: 1,
        data: { source: { kind: 'plugin', plugin: 'emoji-plugin' }, content: [{ type: 'text', text: emojiEdge }] },
      },
    },
    state,
  ) as Array<{ payload?: { body?: string; truncated?: boolean } }>;
  const emojiBody = emojiClipped[0]!.payload!.body!;
  check(
    'a cut that would split an emoji backs off instead of leaving half of one',
    !/[\uD800-\uDBFF]$/.test(emojiBody)
      && emojiBody.length === CONTEXT_INJECTION_BODY_MAX_UNITS - 1
      && emojiClipped[0]!.payload!.truncated === true,
    `len=${emojiBody.length} lastCode=${emojiBody.charCodeAt(emojiBody.length - 1)}`,
  );
  check(
    'the well-formed body survives a JSON round trip unchanged',
    JSON.parse(JSON.stringify({ body: emojiBody })).body === emojiBody,
  );

  // The host wraps injected material the same way Kimi does. The protocol says
  // a context body arrives already unwrapped, and the client renders it
  // verbatim, so a forwarded wrapper puts raw tags back on screen.
  const wrapped = mapDshEvent(
    {
      event: {
        type: 'user/message',
        seq: 107,
        time: 1,
        data: {
          source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
          content: [{ type: 'text', text: '<system-reminder>\nStay on task.\n</system-reminder>' }],
        },
      },
    },
    state,
  ) as Array<{ payload?: { source?: string; body?: string } }>;
  check(
    'a wrapped host block is unwrapped, keeping the plugin id as its origin',
    wrapped[0]!.payload?.body === 'Stay on task.'
      && wrapped[0]!.payload?.source === '@deepseek-ai/dsh-system-prompt',
    JSON.stringify(wrapped[0]!.payload),
  );
  check(
    'no context body reaches the client still carrying wrapper syntax',
    !wrapped[0]!.payload!.body!.includes('<system-reminder>'),
    JSON.stringify(wrapped[0]!.payload?.body),
  );

  const structurallyBroken = [
    { type: 'tool/call', seq: 101, time: 1, data: {} },
    { type: 'tool/result', seq: 102, time: 1, data: {} },
    { type: 'user/message', seq: 103, time: 1, data: { content: [] } },
    { type: 'assistant/message', seq: 104, time: 1, data: {} },
  ];
  let threw = false;
  for (const event of structurallyBroken) {
    try {
      mapDshEvent({ event }, state);
    } catch {
      threw = true;
    }
  }
  check('a structurally broken event degrades instead of throwing', !threw);
}

// ── 3. Surface folding ──────────────────────────────────────────────────────

{
  const entries: DshHistoryEntry[] = [
    { event: { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'one' }], source: { kind: 'user' }, id: 'm1' }, surfaceOp: 'append' } },
    { event: { type: 'turn/start', seq: 2, time: 1, data: { turn: 1 } } },
    { event: { type: 'user/message', seq: 3, time: 1, data: { content: [{ type: 'text', text: 'two' }], source: { kind: 'user' }, id: 'm2' }, surfaceOp: 'append' } },
    { event: { type: 'user/message', seq: 4, time: 1, data: { content: [{ type: 'text', text: 'summary' }], source: { kind: 'user' }, id: 'm3' }, surfaceOp: { op: 'replace', start: 1, end: 3 }, sourceEventSeqs: [1, 3] } },
  ];
  const folded = foldDshSurface(entries).map((entry) => entry.event.seq);
  check(
    'a compaction replace shadows its range and takes the range position',
    JSON.stringify(folded) === JSON.stringify([4, 2]),
    JSON.stringify(folded),
  );
  const state = createDshMapState(SESSION_ID, false);
  const texts = (mapDshHistory(entries, state) as Array<{ type: string; text?: string }>)
    .filter((row) => row.type === 'user-message')
    .map((row) => row.text);
  check(
    'shadowed surface nodes never reach the transcript',
    JSON.stringify(texts) === JSON.stringify(['summary']),
    JSON.stringify(texts),
  );
}

{
  // Captured from rc.2's native /compact command. Its range fields differ from
  // the retained rc.6 form above, and a checkpoint is injected context, not a
  // human prompt. Log-only rows inside the range survive the surface rewrite.
  const fixture = await Bun.file(new URL('./fixtures/dsh-0.2.0-rc.2-compaction.json', import.meta.url)).json() as {
    replacement: DshHistoryEntry;
  };
  const entries: DshHistoryEntry[] = [
    { event: { type: 'user/message', seq: 11, time: 1, data: { id: 'old-human', source: { kind: 'user' }, content: [{ type: 'text', text: 'old prompt' }] }, surfaceOp: 'append' } },
    { event: { type: 'turn/start', seq: 13, time: 1, data: { turn: 1 } } },
    { event: { type: 'assistant/message', seq: 15, time: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] } }, surfaceOp: 'append' } },
    { event: { type: 'user/message', seq: 25, time: 1, data: { id: 'old-human-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'another old prompt' }] }, surfaceOp: 'append' } },
    fixture.replacement,
    { event: { type: 'user/message', seq: 36, time: 1, data: { id: 'new-human', source: { kind: 'user' }, content: [{ type: 'text', text: 'after compaction' }] }, surfaceOp: 'append' } },
  ];
  const folded = foldDshSurface(entries).map((entry) => entry.event.seq);
  check('captured rc.2 startSeq/endSeq shadows the inclusive surface range while retaining log-only rows',
    JSON.stringify(folded) === JSON.stringify([34, 13, 36]), JSON.stringify(folded));
  const rows = mapDshHistory(entries, createDshMapState(SESSION_ID, false));
  const checkpoint = rows.filter((row) => row.type === 'event' && row.name === CONTEXT_INJECTION_EVENT) as Array<{ type: 'event'; payload?: { source?: string; body?: string } }>;
  check('rc.2 compacted transcript has one checkpoint context, no shadowed prompt/reply, and its later prompt',
    checkpoint.length === 1 && checkpoint[0]?.type === 'event'
      && checkpoint[0].payload?.source === 'compact-checkpoint'
      && checkpoint[0].payload?.body === 'Compaction fixture checkpoint.'
      && !rows.some((row) => (row.type === 'user-message' || row.type === 'model-output') && row.text?.startsWith('old'))
      && rows.filter((row) => row.type === 'user-message').length === 1,
    JSON.stringify(rows.map((row) => row.type)));
  const nested: DshHistoryEntry = {
    event: { ...fixture.replacement.event, seq: 37,
      surfaceOp: { op: 'replace', startSeq: 34, endSeq: 36 } },
  };
  check('later rc.2 replacements shadow an earlier checkpoint across concatenated pages',
    JSON.stringify(foldDshSurface([...entries, nested]).map((entry) => entry.event.seq)) === JSON.stringify([37, 13]));
}

// ── 4. Tool views: one vocabulary, generic fallback always ──────────────────

{
  const state = createDshMapState(SESSION_ID, true);
  const call = mapDshEvent({
    event: {
      type: 'tool/call',
      seq: 200,
      time: 1,
      data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"ls -la"}' },
    },
    view: { for: 'call', view: { card: 'terminal', title: 'ls -la', cwd: '/w' } },
  }, state) as Array<Record<string, unknown>>;
  check(
    'a terminal call view becomes an execute-class command semantic',
    call[0]!.type === 'tool-call' && call[0]!.toolClass === 'execute'
      && (call[0]!.semantic as { kind: string; command: string; cwd?: string }).kind === 'command'
      && (call[0]!.semantic as { cwd?: string }).cwd === '/w'
      && JSON.stringify(call[0]!.args) === '{"command":"ls -la"}',
    JSON.stringify(call[0]),
  );

  const result = mapDshEvent({
    event: {
      type: 'tool/result',
      seq: 201,
      time: 1,
      data: { turn: 1, step: 1, message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'total 0' }] }] } },
    },
    view: { for: 'result', view: { card: 'terminal', output: 'total 0', exitCode: 0 } },
  }, state) as Array<Record<string, unknown>>;
  check(
    'a terminal result view carries exit state and pairs with its call name',
    result[0]!.type === 'tool-result' && result[0]!.toolName === 'bash' && result[0]!.exitCode === 0
      && (result[0]!.semantic as { state: string }).state === 'completed',
    JSON.stringify(result[0]),
  );

  const failed = mapToolResultView({ for: 'result', view: { card: 'terminal', output: 'boom', exitCode: 2 } }, undefined);
  check('a non-zero exit is a failed command state', (failed.semantic as { state: string }).state === 'failed');

  const read = mapToolResultView({
    for: 'result',
    view: { card: 'read', path: '/w/a.ts', offset: 10, totalLines: 40, lines: [{ number: 10, text: 'const a = 1' }] },
  }, undefined);
  check(
    'a read result view becomes a lookup-class file-read semantic',
    read.toolClass === 'lookup' && read.path === '/w/a.ts'
      && (read.semantic as { startLine?: number; totalLines?: number; preview?: string }).startLine === 10
      && (read.semantic as { totalLines?: number }).totalLines === 40
      && (read.semantic as { preview?: string }).preview === 'const a = 1',
    JSON.stringify(read),
  );

  const grep = mapToolResultView({
    for: 'result',
    view: { card: 'search', shape: 'matches', truncated: true, total: 9, files: [{ path: 'a.ts', matches: [{ lineNumber: 3, line: 'hit' }] }] },
  }, undefined);
  check(
    'a grouped search result view becomes a search semantic with its truncation flag',
    (grep.semantic as { kind: string; matchCount?: number; truncated?: boolean }).kind === 'search'
      && (grep.semantic as { matchCount?: number }).matchCount === 9
      && (grep.semantic as { truncated?: boolean }).truncated === true,
    JSON.stringify(grep),
  );

  const glob = mapToolResultView({
    for: 'result',
    view: { card: 'search', shape: 'paths', truncated: false, total: 2, paths: ['a.ts', 'b.ts'] },
  }, undefined);
  check(
    'a path search result view keeps its paths as search groups',
    (glob.semantic as { fileCount?: number }).fileCount === 2,
    JSON.stringify(glob.semantic),
  );

  const web = mapToolResultView({
    for: 'result',
    view: { card: 'web', kind: 'search', truncated: false, sources: [{ url: 'https://example.test', title: 'T' }] },
  }, undefined);
  check(
    'a web result view becomes a web semantic',
    (web.semantic as { kind: string; results?: unknown[] }).kind === 'web'
      && ((web.semantic as { results?: unknown[] }).results ?? []).length === 1,
    JSON.stringify(web.semantic),
  );

  const diff = mapToolResultView({
    for: 'result',
    view: { card: 'diff', diffs: [{ path: 'a.txt', oldText: null, newText: 'hello' }] },
  }, undefined);
  check(
    'a diff result view becomes an edit-class unified diff for a created file',
    diff.toolClass === 'edit' && diff.path === 'a.txt'
      && (diff.diff ?? '').includes('--- /dev/null') && (diff.diff ?? '').includes('+hello'),
    JSON.stringify(diff.diff),
  );

  // The whole point: NO view, and a card from a plugin this build never heard
  // of, both land on the documented generic JSON card.
  const absent = mapToolResultView(undefined, { anything: [1, 2, 3] });
  const alien = mapToolResultView({ for: 'result', view: { card: 'holographic-widget', title: 'Held' } }, { raw: true });
  check(
    'an absent view falls back to the generic JSON card',
    typeof absent.result === 'string' && absent.result.includes('anything'),
    String(absent.result),
  );
  check(
    'an unknown card keeps its title and still renders through the generic card',
    alien.title === 'Held' && typeof alien.result === 'string' && alien.result.includes('raw'),
    JSON.stringify(alien),
  );
  check(
    'an unknown CALL card degrades to a titled generic card',
    mapToolCallView({ for: 'call', view: { card: 'holographic-widget', title: 'Doing' } }).title === 'Doing'
      && mapToolCallView(undefined).toolClass === 'other',
  );

  const source = await Bun.file(new URL('../src/mapping.ts', import.meta.url)).text();
  check(
    'the mapping branches on no native tool name',
    !/\b(bash|grep|glob|web_search|web_fetch|todowrite|TodoWrite)\b\s*(===|==|:)/.test(source),
  );
}

// ── 5. Live streaming ───────────────────────────────────────────────────────

{
  const live = createDshMapState(SESSION_ID, true);
  const delta = mapDshEvent({
    event: { type: 'assistant/chunk', seq: 300, time: 1, data: { turn: 2, step: 1, chunk: { type: 'text-delta', index: 0, text: 'He' } } },
  }, live) as Array<{ type: string; delta?: string; key?: string }>;
  const reasoning = mapDshEvent({
    event: { type: 'assistant/chunk', seq: 301, time: 1, data: { turn: 2, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'hmm' } } },
  }, live) as Array<{ type: string; delta?: string }>;
  const assembled = mapDshEvent({
    event: { type: 'assistant/message', seq: 302, time: 1, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } }, surfaceOp: 'append' },
  }, live) as Array<{ type: string; key?: string }>;
  check(
    'live chunks stream deltas under the key their assembled message replaces',
    delta[0]!.type === 'model-output' && delta[0]!.delta === 'He'
      && reasoning[0]!.type === 'thinking'
      && assembled[0]!.key === delta[0]!.key,
    `${delta[0]!.key} vs ${assembled[0]!.key}`,
  );

  const empty = mapDshEvent({
    event: { type: 'assistant/message', seq: 303, time: 1, data: { turn: 2, step: 2, message: { role: 'assistant', content: [] }, usage: { inputTokens: 5, outputTokens: 0 } }, surfaceOp: 'append' },
  }, live) as Array<{ type: string }>;
  check(
    'an empty assembled message is a truncation artifact: usage only, no transcript row',
    empty.length === 1 && empty[0]!.type === 'token-count',
    typesOf(empty),
  );

  const aborted = mapDshEvent({
    event: { type: 'turn/end', seq: 304, time: 1, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  }, live) as Array<{ type: string; status?: string; semantic?: { kind: string; reason?: string } }>;
  check(
    'a user-cancelled turn closes as cancelled with a user interruption notice',
    aborted.length === 2 && aborted[0]!.status === 'cancelled'
      && aborted[1]!.semantic?.kind === 'interruption' && aborted[1]!.semantic?.reason === 'user',
    JSON.stringify(aborted),
  );

  const hookAborted = mapDshEvent({
    event: { type: 'turn/end', seq: 305, time: 1, data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'budget' } } } },
  }, live) as Array<{ semantic?: { reason?: string } }>;
  check(
    'a non-user abort cause (hook/parent/disposed) does not claim the user reason',
    hookAborted[1]!.semantic?.reason === 'generic',
    JSON.stringify(hookAborted),
  );
}

// ── 6. Generic projection store ─────────────────────────────────────────────

{
  const store = new DshProjectionStore();
  const seeded = store.seed(HISTORY.projections);
  check(
    'the history tail projections block seeds every key as one consistent cut',
    seeded.includes('title') && seeded.includes('tokenUsage') && seeded.includes('permissions')
      && store.seqOf('title') === 20,
    `${store.size} keys`,
  );

  store.apply('title', 'newer', 21);
  store.apply('title', 'older', 5);
  check('higher-seq-wins, and a late lower-seq value is refused', store.get('title') === 'newer');

  // Equal-seq is a REPLAY, not new information: upstream rejects seq <= held,
  // so a history seed at seq 20 cannot overwrite a live value held at seq 20.
  const replayed = new DshProjectionStore();
  check(
    'an equal-sequence value is rejected, so a seed cannot overwrite a live value at the same seq',
    replayed.apply('title', 'live', 20) === true
      && replayed.apply('title', 'seeded', 20) === false
      && replayed.get('title') === 'live',
  );

  // A seed is a STALE-OK baseline: a held row the cut omits and does not
  // postdate was removed upstream and is cleared, but a row NEWER than the
  // cut is live state the cut merely predates (the host advanced while the
  // history RPC was in flight) and is always preserved. Only
  // session/subscribed's lastSeq proves a restarted host, so
  // previous-generation cleanup is truncate(), not seed().
  const reconciled = new DshProjectionStore();
  reconciled.apply('sessionStats', { turns: 1, llmMs: 1, toolMs: 1 }, 18);
  reconciled.apply('removed-plugin/state', { gone: true }, 20);
  reconciled.apply('title', 'kept', 20);
  reconciled.apply('live-plugin/state', { fresh: true }, 30);
  reconciled.seed({ asOfSeq: 20, values: { title: 'kept' } });
  check(
    'seeding clears omitted rows at or below the cut but preserves every row newer than it',
    reconciled.get('removed-plugin/state') === undefined
      && reconciled.get('sessionStats') === undefined
      && JSON.stringify(reconciled.get('live-plugin/state')) === JSON.stringify({ fresh: true })
      && reconciled.get('title') === 'kept'
      && reconciled.keys().length === 2,
    reconciled.keys().join(','),
  );
  reconciled.truncate(20);
  check(
    "truncate(lastSeq) discards rows beyond a restarted host's tail and keeps the rest",
    reconciled.get('live-plugin/state') === undefined
      && reconciled.get('title') === 'kept'
      && reconciled.keys().length === 1,
    reconciled.keys().join(','),
  );

  // `in` consults the prototype chain: a held projection literally named
  // "constructor" would masquerade as supplied by every baseline. The
  // reconciliation must test own properties only.
  const prototypeNamed = new DshProjectionStore();
  prototypeNamed.apply('constructor', { x: 1 }, 10);
  prototypeNamed.seed({ asOfSeq: 20, values: {} });
  check(
    'an omitted projection named constructor clears against an empty baseline',
    prototypeNamed.get('constructor') === undefined && prototypeNamed.size === 0,
    prototypeNamed.keys().join(','),
  );

  store.apply('community-plugin/widget-state', { anything: true }, 30);
  check(
    'an unknown projection key is kept and readable',
    store.keys().includes('community-plugin/widget-state'),
  );
  check(
    'an unknown projection key emits nothing on the wire',
    dshProjectionMessages('community-plugin/widget-state', { anything: true }).length === 0,
  );
  check(
    'the cumulative tokenUsage projection is deliberately not forwarded as token-count',
    dshProjectionMessages('tokenUsage', store.get('tokenUsage')).length === 0,
  );

  const statsTotals = dshProjectionMessages('sessionStats', store.get('sessionStats')) as Array<Record<string, unknown>>;
  check(
    'the authoritative sessionStats projection carries whole-session runtimeTotals (no window wall clock)',
    statsTotals.length === 1 && statsTotals[0]!.key === 'runtimeTotals'
      && JSON.stringify(statsTotals[0]!.value)
        === JSON.stringify({ agentRuntimeMs: 2458, executionRuntimeMs: 0, turnCount: 1, source: 'dsh' }),
    JSON.stringify(statsTotals),
  );
  check(
    'a malformed sessionStats value publishes nothing',
    dshProjectionMessages('sessionStats', { turns: 1 }).length === 0
      && dshProjectionMessages('sessionStats', { turns: -1, llmMs: 0, toolMs: 0 }).length === 0
      && dshProjectionMessages('sessionStats', { turns: 1.5, llmMs: 0, toolMs: 0 }).length === 0
      && dshProjectionMessages('sessionStats', { turns: 1, llmMs: Number.NaN, toolMs: 0 }).length === 0,
  );
  // A fork child's sessionStats folds the whole PHYSICAL log upstream, so it
  // includes the inherited parent prefix the parent already publishes — no
  // runtimeTotals until a seed-aware totals source exists.
  check(
    'sessionStats totals are suppressed for a fork child (parentThreadId)',
    dshProjectionMessages('sessionStats', { turns: 2, llmMs: 100, toolMs: 5 }, { forkedChild: true }).length === 0
      && dshProjectionMessages('title', 'A session', { forkedChild: true }).length === 1,
  );

  const title = dshProjectionMessages('title', 'A session') as Array<Record<string, unknown>>;
  const pressure = dshProjectionMessages('contextPressure', { pressureTokens: 9779, contextWindow: 1_000_000 }) as Array<Record<string, unknown>>;
  check(
    'named consumers map title and context pressure to canonical metadata',
    title[0]!.key === 'sessionInfo'
      && pressure[0]!.key === 'contextUsage'
      && JSON.stringify(pressure[0]!.value) === JSON.stringify({ used: 9779, max: 1_000_000 }),
    JSON.stringify([title[0], pressure[0]]),
  );

  const todos = dshProjectionMessages('todos', [
    { content: 'first', status: 'completed' },
    { content: 'second', status: 'in_progress' },
  ]) as Array<{ type: string; items: Array<{ status: string }> }>;
  check(
    'the todo projection becomes one task-list-state panel',
    todos[0]!.type === 'task-list-state' && todos[0]!.items.length === 2
      && todos[0]!.items[0]!.status === 'done' && todos[0]!.items[1]!.status === 'in-progress',
    JSON.stringify(todos[0]),
  );

  const goal = dshProjectionMessages('goal', {
    goal: { id: 'g1', revision: 1, objective: 'Ship it', phase: 'active', maxGoalRounds: 5 },
    roundsStarted: 1,
    createdAt: 10,
    updatedAt: 11,
  }) as Array<{ type: string; title?: string; status: string }>;
  check(
    'the goal projection becomes a goal-state row, and null clears it',
    goal[0]!.type === 'goal-state' && goal[0]!.title === 'Ship it' && goal[0]!.status === 'active'
      && (dshProjectionMessages('goal', null) as Array<{ status: string }>)[0]!.status === 'cleared',
    JSON.stringify(goal[0]),
  );
}

// ── 7. Sessions, questions, approvals ───────────────────────────────────────

{
  const summary = FIXTURE.sessionList.body.result.value.items[0]!;
  const session = mapDshSession(summary)!;
  const unnamed = mapDshSession({ ...summary, projections: undefined }, { workspaceTitle: 'Project name' })!;
  check('a workspace is project metadata, never an invented conversation title',
    unnamed.title === '' && unnamed.projectName === 'Project name');
  const selected = mapDshSession({ ...summary, projections: { asOfSeq: 10, values: {
    modelSelection: { lastUsed: { provider: 'old', model: 'previous' },
      next: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' } },
  } } })!;
  check('cached selection seeds the cold roster and next intent takes precedence over lastUsed',
    selected.currentModel?.providerID === 'deepseek'
      && selected.currentModel.modelID === 'deepseek-flash'
      && selected.currentModel.reasoningEffort === 'high'
      && selected.model === 'deepseek-flash');
  check(
    "the summary's permissions projection seeds currentMode on the row — the chip is set before the first session frame",
    session.currentMode === 'workspace-write'
      && mapDshSession({ ...summary, projections: undefined })!.currentMode === undefined,
    String(session.currentMode),
  );
  check(
    'a captured session row maps with its projected title and drive-owner control state',
    session.id === SESSION_ID
      && session.title === 'cosyncing spike (safe to delete)'
      && session.attachMode === 'live'
      && session.status === 'idle'
      && session.control?.drive.supported === true
      && session.control?.drive.state === 'driving',
    JSON.stringify(session.control),
  );
  // dsh has NO terminal UI, so terminal sync is structurally impossible — not
  // merely inactive. Claiming an active shared channel would misrank the owner
  // projection as terminal-sync and surface a "Synced" affordance for a
  // terminal that cannot exist; mutation authority already flows from drive.
  check(
    'terminal sync is reported structurally impossible, never active',
    session.control?.terminalSync.supported === false
      && session.control?.terminalSync.syncAvailable === false
      && session.control?.terminalSync.active === false
      && typeof session.control?.terminalSync.reason === 'string',
    JSON.stringify(session.control?.terminalSync),
  );
  // Declared on the row, not left for the client to infer from `attachModes`.
  // dsh advertises `live` as its only attach mode and refuses observe, so there
  // is no read-only session for terminal handoff to leave attached — the broker
  // refuses the call, and a client that offered the control anyway would be
  // offering a guaranteed failure. Asserted on BOTH postures because a host
  // going unreachable must not accidentally re-enable it.
  check(
    'every dsh row states that terminal handoff is unavailable',
    session.control?.drive.handoffAvailable === false
      && mapDshSession(summary, { driveSupported: false })!.control?.drive.handoffAvailable === false,
    JSON.stringify(session.control?.drive),
  );
  check('a row with no sessionId is refused', mapDshSession({}) === undefined);
  check(
    'a running session reports working, and an unreachable host drops DRIVE, never to a mislabeled observe',
    mapDshSession({ ...summary, running: true })!.status === 'working'
      && mapDshSession(summary, { driveSupported: false })!.attachMode === 'live'
      && mapDshSession(summary, { driveSupported: false })!.control?.drive.supported === false,
  );

  const question = mapDshQuestion('rpc-q1', {
    sessionId: SESSION_ID,
    questions: [{
      id: 'q1',
      question: 'Which approach?',
      header: 'Plan',
      options: [{ label: 'A', description: 'first' }, { label: 'B' }],
      multiSelect: true,
      intent: { kind: 'plan-review', approve: 'A' },
    }],
  })!;
  const card = question.message as { type: string; requestId: string; questions: Array<{ options: unknown[]; multiple?: boolean }> };
  check(
    'a question card is identified by the frame rpcId and keeps its native ids for the answer',
    card.type === 'question-request' && card.requestId === 'rpc-q1'
      && JSON.stringify(question.ids) === JSON.stringify(['q1'])
      && card.questions[0]!.options.length === 2 && card.questions[0]!.multiple === true,
    JSON.stringify(question),
  );
  check(
    'the native multiSelect flag survives for the answer path, per question',
    JSON.stringify(question.multiSelect) === JSON.stringify([true])
      && JSON.stringify(
        mapDshQuestion('rpc-q1b', { sessionId: SESSION_ID, questions: [{ id: 'q', question: 'One?' }] })!.multiSelect,
      ) === JSON.stringify([false]),
  );
  check(
    'a presentation intent stays a hint and never gates answerability',
    !JSON.stringify(card).includes('plan-review'),
  );
  check(
    'an empty question batch is refused rather than shown as a blank card',
    mapDshQuestion('rpc-q2', { sessionId: SESSION_ID, questions: [] }) === undefined,
  );

  // A plan-review question REQUIRES `detail` — it carries the plan under
  // review — and the canonical per-question shape has no separate body field.
  const planReview = mapDshQuestion('rpc-q3', {
    sessionId: SESSION_ID,
    questions: [{
      id: 'q1',
      question: 'Approve this plan?',
      detail: '## Plan\n1. read\n2. write',
      options: [{ label: 'Approve' }, { label: 'Decline' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    }],
  })!;
  const planCard = planReview.message as { questions: Array<{ question: string }> };
  check(
    'a plan-review question carries its plan: detail joins the question text',
    planCard.questions[0]!.question.includes('Approve this plan?')
      && planCard.questions[0]!.question.includes('## Plan\n1. read\n2. write'),
    JSON.stringify(planCard.questions[0]),
  );

  // The host validates answers index-aligned against its own registry (one
  // answer per question, ids matching per position), so a malformed item must
  // degrade in place rather than be skipped — skipping it would desync every
  // later answer and make the whole request unanswerable.
  const ragged = mapDshQuestion('rpc-q4', {
    sessionId: SESSION_ID,
    questions: [
      { id: 'q1', options: [{ label: 'A' }] },
      { id: 'q2', question: 'Second?', options: [{ label: 'B' }] },
    ],
  })!;
  const raggedCard = ragged.message as { questions: Array<{ question: string }> };
  check(
    'a question item with no text degrades to a placeholder in place, keeping answer alignment',
    JSON.stringify(ragged.ids) === JSON.stringify(['q1', 'q2'])
      && ragged.optionLabels.length === 2
      && raggedCard.questions.length === 2
      && raggedCard.questions[0]!.question === '(question text missing)'
      && raggedCard.questions[1]!.question === 'Second?',
    JSON.stringify({ ids: ragged.ids, questions: raggedCard.questions }),
  );

  const approval = mapDshApproval('rpc-a1', {
    sessionId: SESSION_ID,
    approvalId: 'ap-1',
    toolName: 'bash',
    reason: 'writes outside the workspace',
  })!;
  const permission = approval.message as { type: string; requestId: string; options: string[]; detail?: string };
  check(
    'an approval card is identified by the frame rpcId and offers only the two real outcomes',
    permission.type === 'permission-request' && permission.requestId === 'rpc-a1'
      && JSON.stringify(permission.options) === JSON.stringify(['approve', 'reject'])
      && permission.detail === 'writes outside the workspace',
    JSON.stringify(permission),
  );
  check(
    'an approval with no approvalId is refused',
    mapDshApproval('rpc-a2', { sessionId: SESSION_ID }) === undefined,
  );
}

// ── 8. Turn timing and usage fold ───────────────────────────────────────────

{
  // One two-step turn with a matched tool pair: model time sums
  // step/start → assistant/message per step, tool time sums the matched
  // tool/call → tool/result pair, and active time is the turn's wall clock.
  const state = createDshMapState(SESSION_ID, false);
  const feed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, state) as Array<Record<string, unknown>>;
  feed(1, 1000, 'turn/start', { turn: 1 });
  feed(2, 1100, 'step/start', { turn: 1, step: 1 });
  feed(3, 1600, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 100, outputTokens: 10 } });
  feed(4, 1700, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' });
  feed(5, 1900, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ toolCallId: 'c1', content: 'ok' }] } });
  feed(6, 1950, 'step/end', { turn: 1, step: 1 });
  feed(7, 2000, 'step/start', { turn: 1, step: 2 });
  feed(8, 2400, 'assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] }, usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 25 } });
  feed(9, 2450, 'step/end', { turn: 1, step: 2 });
  const closedRows = feed(10, 2500, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  const closed = closedRows[0]!;
  check(
    'a closed turn carries native elapsed time, the model/tool split, and folded usage',
    closed.type === 'run-summary' && closed.status === 'done'
      && closed.totalRuntimeMs === 1500 && closed.agentRuntimeMs === 900 && closed.executionRuntimeMs === 200
      && JSON.stringify(closed.tokens) === JSON.stringify({ input: 150, output: 15, cacheRead: 25, cacheWrite: 0 }),
    JSON.stringify(closed),
  );
  check(
    'the fold emits no session-wide totals — those come from the sessionStats projection',
    closedRows.length === 1,
    JSON.stringify(closedRows),
  );

  // A turn/end with no in-window turn/start cannot be timed: the row closes
  // with NO timing or usage fields, and totals do not move — no fake zeroes.
  const orphan = createDshMapState(SESSION_ID, false);
  const orphanRows = mapDshEvent({
    event: { type: 'turn/end', seq: 20, time: 9000, data: { turn: 7, reason: { kind: 'completed' } } },
  }, orphan) as Array<Record<string, unknown>>;
  check(
    'a turn whose start fell outside the fold window closes untimed and moves no totals',
    orphanRows.length === 1 && orphanRows[0]!.type === 'run-summary'
      && orphanRows[0]!.totalRuntimeMs === undefined && orphanRows[0]!.agentRuntimeMs === undefined
      && orphanRows[0]!.tokens === undefined,
    JSON.stringify(orphanRows),
  );

  // A fresh turn fences its unterminated predecessor as cancelled WITHOUT
  // inventing a completion time or a totals contribution.
  const fenced = createDshMapState(SESSION_ID, false);
  const fenceFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, fenced) as Array<Record<string, unknown>>;
  fenceFeed(1, 1000, 'turn/start', { turn: 1 });
  const fenceRows = fenceFeed(2, 2000, 'turn/start', { turn: 2 });
  const fenceEnd = fenceFeed(3, 2600, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  check(
    'a new turn fences the open one as cancelled with no invented timing',
    fenceRows.length === 2 && fenceRows[0]!.status === 'cancelled' && fenceRows[0]!.completedAt === undefined
      && fenceRows[0]!.totalRuntimeMs === undefined && fenceRows[1]!.status === 'running',
    JSON.stringify(fenceRows),
  );
  check(
    'the properly closed successor still carries its native timing',
    fenceEnd.length === 1 && fenceEnd[0]!.status === 'done'
      && fenceEnd[0]!.totalRuntimeMs === 600 && fenceEnd[0]!.agentRuntimeMs === 0
      && fenceEnd[0]!.executionRuntimeMs === 0,
    JSON.stringify(fenceEnd),
  );

  // Re-folding the same history must not corrupt state: a fresh fold state per
  // read (observe.ts enforces this) sees the same events produce the same rows.
  const refoldA = mapDshHistory(HISTORY.events, createDshMapState(SESSION_ID, false)) as Array<Record<string, unknown>>;
  const refoldB = mapDshHistory(HISTORY.events, createDshMapState(SESSION_ID, false)) as Array<Record<string, unknown>>;
  check(
    'two independent folds of the same window produce identical rows',
    JSON.stringify(refoldA) === JSON.stringify(refoldB),
  );

  // A cancelled step assembles no message (untimed, per upstream) and a tool
  // call left unresolved at turn/end is dropped; both are measured zeroes on
  // a fully-observed turn, not absent fields.
  const cancelled = createDshMapState(SESSION_ID, false);
  const cancelFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, cancelled) as Array<Record<string, unknown>>;
  cancelFeed(1, 1000, 'turn/start', { turn: 1 });
  cancelFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  cancelFeed(3, 1200, 'tool/call', { turn: 1, step: 1, callId: 'cx', name: 'bash', arguments: '{}' });
  cancelFeed(4, 1300, 'step/end', { turn: 1, step: 1 });
  const cancelEnd = cancelFeed(5, 1400, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } });
  const cancelSummary = cancelEnd[0]!;
  check(
    'a cancelled step and an unresolved tool call are measured zeroes, never fabricated time',
    cancelSummary.status === 'cancelled' && cancelSummary.totalRuntimeMs === 400
      && cancelSummary.agentRuntimeMs === 0 && cancelSummary.executionRuntimeMs === 0
      && cancelSummary.tokens === undefined,
    JSON.stringify(cancelSummary),
  );

  // An early usage chunk counts even when its request never assembles a final
  // message; when the final message DOES land, it replaces the chunk instead
  // of double-counting it (tokdash's replace-not-add fold).
  const chunkOnly = createDshMapState(SESSION_ID, true);
  const chunkFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, chunkOnly) as Array<Record<string, unknown>>;
  chunkFeed(1, 1000, 'turn/start', { turn: 1 });
  chunkFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  chunkFeed(3, 1500, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 700, outputTokens: 3 } } });
  const chunkEnd = chunkFeed(4, 1600, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } });
  check(
    'a chunk-only usage sample survives a failed request',
    JSON.stringify((chunkEnd[0] as { tokens?: unknown }).tokens)
      === JSON.stringify({ input: 700, output: 3, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(chunkEnd[0]),
  );

  const replaced = createDshMapState(SESSION_ID, true);
  const replaceFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, replaced) as Array<Record<string, unknown>>;
  replaceFeed(1, 1000, 'turn/start', { turn: 1 });
  replaceFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  replaceFeed(3, 1500, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 700, outputTokens: 3 } } });
  replaceFeed(4, 1550, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, usage: { inputTokens: 800, outputTokens: 4 } });
  const replaceEnd = replaceFeed(5, 1600, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'the finalized message replaces its earlier usage chunk for the same step',
    JSON.stringify((replaceEnd[0] as { tokens?: unknown }).tokens)
      === JSON.stringify({ input: 800, output: 4, cacheRead: 0, cacheWrite: 0 })
      && (replaceEnd[0] as { agentRuntimeMs?: number }).agentRuntimeMs === 450,
    JSON.stringify(replaceEnd[0]),
  );
}

// ── 9. Usage and timestamp validation ───────────────────────────────────────

{
  // Tokdash parity: both input and output required, every bucket finite and
  // non-negative, cache buckets optionally absent, all-zero samples skipped.
  check(
    'a usage sample needs both input and output, non-negative finite buckets, and a non-zero total',
    parseDshUsageSample({ inputTokens: 5, outputTokens: 7 }) !== undefined
      && parseDshUsageSample({ inputTokens: 5 }) === undefined
      && parseDshUsageSample({ outputTokens: 7 }) === undefined
      && parseDshUsageSample({ inputTokens: 0, outputTokens: 7, cacheReadTokens: -3 }) === undefined
      && parseDshUsageSample({ inputTokens: -1, outputTokens: 7 }) === undefined
      && parseDshUsageSample({ inputTokens: Number.NaN, outputTokens: 7 }) === undefined
      && parseDshUsageSample({ inputTokens: Number.POSITIVE_INFINITY, outputTokens: 7 }) === undefined
      && parseDshUsageSample({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) === undefined
      && parseDshUsageSample({ inputTokens: '5', outputTokens: 7 }) === undefined
      && parseDshUsageSample(null) === undefined,
  );
  check(
    'reasoning tokens are never folded — dsh already includes them in output',
    JSON.stringify(parseDshUsageSample({ inputTokens: 5, outputTokens: 7, reasoningTokens: 99, cacheWriteTokens: 2 }))
      === JSON.stringify({ input: 5, output: 7, cacheRead: 0, cacheWrite: 2 }),
  );

  // An invalid sample produces NO token-count row and no turn usage, instead of
  // a partial or negative reading.
  const badUsage = createDshMapState(SESSION_ID, false);
  const badRows = mapDshEvent({
    event: { type: 'assistant/message', seq: 40, time: 5, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 0, outputTokens: 7, cacheReadTokens: -3 } } },
  }, badUsage) as Array<{ type: string }>;
  check(
    'a sample with a negative cache bucket is rejected outright',
    badRows.length === 1 && badRows[0]!.type === 'model-output',
    typesOf(badRows),
  );

  // Reversed or unusable endpoints: pairs are dropped, and a turn whose own
  // endpoints disagree closes with NO timing, tokens, or totals — the status
  // row still lands.
  const reversed = createDshMapState(SESSION_ID, false);
  const reversedFeed = (seq: number, time: unknown, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, reversed) as Array<Record<string, unknown>>;
  reversedFeed(1, 2000, 'turn/start', { turn: 1 });
  reversedFeed(2, 2100, 'step/start', { turn: 1, step: 1 });
  reversedFeed(3, 2050, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 3, outputTokens: 1 } });
  reversedFeed(4, 2200, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' });
  reversedFeed(5, 2150, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ toolCallId: 'c1', content: 'ok' }] } });
  const reversedEnd = reversedFeed(6, 1000, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'reversed turn endpoints close the row without timing or tokens',
    reversedEnd.length === 1 && reversedEnd[0]!.status === 'done'
      && reversedEnd[0]!.totalRuntimeMs === undefined && reversedEnd[0]!.agentRuntimeMs === undefined
      && reversedEnd[0]!.executionRuntimeMs === undefined && reversedEnd[0]!.tokens === undefined,
    JSON.stringify(reversedEnd[0]),
  );

  const missingTime = createDshMapState(SESSION_ID, false);
  const missingFeed = (seq: number, time: unknown, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, missingTime) as Array<Record<string, unknown>>;
  missingFeed(1, 'not-a-time', 'turn/start', { turn: 1 });
  missingFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  missingFeed(3, Number.NaN, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 3, outputTokens: 1 } });
  missingFeed(4, 1200, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' });
  missingFeed(5, Number.POSITIVE_INFINITY, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ toolCallId: 'c1', content: 'ok' }] } });
  const missingEnd = missingFeed(6, 1600, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'string and non-finite timestamps drop their pairs and leave the turn untimed',
    missingEnd.length === 1 && missingEnd[0]!.totalRuntimeMs === undefined
      && missingEnd[0]!.agentRuntimeMs === undefined && missingEnd[0]!.tokens === undefined,
    JSON.stringify(missingEnd[0]),
  );

  // A turn with valid endpoints but a reversed STEP pair reports the pair as
  // dropped (model time absent from the sum) while the turn itself times.
  const droppedPair = createDshMapState(SESSION_ID, false);
  const pairFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, droppedPair) as Array<Record<string, unknown>>;
  pairFeed(1, 1000, 'turn/start', { turn: 1 });
  pairFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  pairFeed(3, 1050, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 3, outputTokens: 1 } });
  const pairEnd = pairFeed(4, 1600, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'a reversed step pair is dropped while the turn itself still times',
    pairEnd[0]!.totalRuntimeMs === 600 && pairEnd[0]!.agentRuntimeMs === 0
      && JSON.stringify(pairEnd[0]!.tokens) === JSON.stringify({ input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(pairEnd[0]),
  );

  // Raw invalid timestamps must never reach canonical rows: only VALIDATED
  // times are spread, so a malformed turn/start or turn/end leaves the field
  // absent instead of publishing "bad" as a timestamp.
  const rawTimes = createDshMapState(SESSION_ID, false);
  const rawFeed = (seq: number, time: unknown, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, rawTimes) as Array<Record<string, unknown>>;
  const rawStart = rawFeed(1, 'bad', 'turn/start', { turn: 1 });
  const rawEnd = rawFeed(2, 'bad', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'invalid turn timestamps stay out of startedAt and completedAt entirely',
    rawStart.length === 1 && !('startedAt' in rawStart[0]!)
      && rawEnd.length === 1 && !('completedAt' in rawEnd[0]!),
    JSON.stringify([rawStart[0], rawEnd[0]]),
  );

  // Usage from an event with an unusable timestamp is not accepted: no
  // token-count row, no fold contribution — even when the turn itself times.
  const untimedUsage = createDshMapState(SESSION_ID, false);
  const untimedFeed = (seq: number, time: unknown, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, untimedUsage) as Array<Record<string, unknown>>;
  untimedFeed(1, 1000, 'turn/start', { turn: 1 });
  untimedFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  const untimedMessage = untimedFeed(3, Number.NaN, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 3, outputTokens: 1 } });
  untimedFeed(4, 'bad', 'assistant/chunk', { turn: 1, step: 2, chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } } });
  const untimedEnd = untimedFeed(5, 1600, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  check(
    'usage without a usable event time produces no reading and no fold contribution',
    untimedMessage.every((row) => row.type !== 'token-count')
      && untimedEnd[0]!.totalRuntimeMs === 600 && untimedEnd[0]!.tokens === undefined,
    JSON.stringify([untimedMessage, untimedEnd[0]]),
  );
}

// ── 10. Fork seed boundary ──────────────────────────────────────────────────

{
  // Events before the LAST session/end-seed came from a constructor seed
  // (resume/fork/replay): they render as transcript but never feed this
  // lifecycle's timing or usage — tokdash skips the same prefix via the
  // header's seedLength, which the wire does not expose. The marker TRAILS
  // the prefix it closes, so the batch fold locates it up front.
  const forked = mapDshHistory([
    { event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
    { event: { type: 'step/start', seq: 2, time: 1100, data: { turn: 1, step: 1 } } },
    { event: { type: 'assistant/message', seq: 3, time: 1500, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'parent reply' }] }, usage: { inputTokens: 500, outputTokens: 50 } }, surfaceOp: 'append' } },
    { event: { type: 'step/end', seq: 4, time: 1550, data: { turn: 1, step: 1 } } },
    { event: { type: 'turn/end', seq: 5, time: 1600, data: { turn: 1, reason: { kind: 'completed' } } } },
    { event: { type: 'session/end-seed', seq: 6, time: 1700, data: {} } },
    { event: { type: 'turn/start', seq: 7, time: 1800, data: { turn: 2 } } },
    { event: { type: 'step/start', seq: 8, time: 1850, data: { turn: 2, step: 1 } } },
    { event: { type: 'assistant/message', seq: 9, time: 2000, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'child reply' }] }, usage: { inputTokens: 10, outputTokens: 2 } }, surfaceOp: 'append' } },
    { event: { type: 'step/end', seq: 10, time: 2050, data: { turn: 2, step: 1 } } },
    { event: { type: 'turn/end', seq: 11, time: 2100, data: { turn: 2, reason: { kind: 'completed' } } } },
  ], createDshMapState(SESSION_ID, false)) as Array<Record<string, unknown>>;
  const closes = forked.filter((row) => row.type === 'run-summary' && row.status === 'done');
  const tokenRows = forked.filter((row) => row.type === 'token-count');
  check(
    'the seed prefix renders as transcript but carries no usage readings',
    forked.some((row) => row.type === 'model-output' && (row as { text?: string }).text === 'parent reply')
      && tokenRows.length === 1
      && JSON.stringify(tokenRows[0]) === JSON.stringify({ type: 'token-count', input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }),
    `${tokenRows.length} token-count rows`,
  );
  check(
    'an inherited parent turn closes untimed while the child turn times normally',
    closes.length === 2
      && closes[0]!.totalRuntimeMs === undefined && closes[0]!.tokens === undefined
      && closes[1]!.totalRuntimeMs === 300 && closes[1]!.agentRuntimeMs === 150
      && JSON.stringify(closes[1]!.tokens) === JSON.stringify({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(closes),
  );

  // With a boundary established, an UNREADABLE seq (missing, string, NaN)
  // cannot be proven post-seed: it fails closed into the seeded prefix — no
  // token-count, no timing or usage contribution — while the transcript row
  // still renders.
  const unreadableSeq = createDshMapState(SESSION_ID, false);
  const seqFeed = (seq: unknown, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, unreadableSeq) as Array<Record<string, unknown>>;
  seqFeed(6, 1700, 'session/end-seed', {});
  seqFeed(7, 1800, 'turn/start', { turn: 2 });
  seqFeed(8, 1850, 'step/start', { turn: 2, step: 1 });
  const noSeqMessage = seqFeed(undefined, 2000, 'assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'child reply' }] }, usage: { inputTokens: 10, outputTokens: 2 } });
  const noSeqEnd = seqFeed(11, 2100, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  check(
    'with a seed boundary, an unreadable seq is excluded from usage and timing',
    noSeqMessage.some((row) => row.type === 'model-output')
      && noSeqMessage.every((row) => row.type !== 'token-count')
      && noSeqEnd[0]!.totalRuntimeMs === 300 && noSeqEnd[0]!.agentRuntimeMs === 0
      && noSeqEnd[0]!.tokens === undefined,
    JSON.stringify([noSeqMessage, noSeqEnd[0]]),
  );

  // Without a boundary the same event still counts — the fail-closed rule is
  // scoped to sessions with a proven seeded prefix.
  const noBoundary = createDshMapState(SESSION_ID, false);
  const freeFeed = (seq: unknown, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } as never }, noBoundary) as Array<Record<string, unknown>>;
  freeFeed(1, 1000, 'turn/start', { turn: 1 });
  freeFeed(2, 1100, 'step/start', { turn: 1, step: 1 });
  const freeMessage = freeFeed(undefined, 1500, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 3, outputTokens: 1 } });
  check(
    'without a seed boundary, an unreadable seq still counts (nothing to be excluded from)',
    freeMessage.some((row) => row.type === 'token-count'),
    JSON.stringify(freeMessage),
  );

  // A user message typed inside an open turn carries that turn's id so the
  // client can attach the turn-keyed `run-summary` to the segment this row
  // opens; outside a turn (and after turn/end) there is no id to carry.
  const turnKeyed = createDshMapState(SESSION_ID, false);
  const keyedFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, turnKeyed) as Array<Record<string, unknown>>;
  const userEvent = (id: string, text: string) =>
    ({ content: [{ type: 'text', text }], source: { kind: 'user' }, id });
  const outsideTurn = keyedFeed(1, 900, 'user/message', userEvent('m0', 'before any turn'));
  keyedFeed(2, 1000, 'turn/start', { turn: 1 });
  const insideTurn = keyedFeed(3, 1100, 'user/message', userEvent('m1', 'steer the turn'));
  keyedFeed(4, 2000, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  const afterTurn = keyedFeed(5, 2100, 'user/message', userEvent('m2', 'after the turn'));
  check(
    'a user message inside an open turn carries its turnId; outside a turn it carries none',
    outsideTurn[0]!.type === 'user-message' && outsideTurn[0]!.turnId === undefined
      && insideTurn[0]!.type === 'user-message' && insideTurn[0]!.turnId === `dsh:${SESSION_ID}:turn1`
      && afterTurn[0]!.type === 'user-message' && afterTurn[0]!.turnId === undefined,
    JSON.stringify([outsideTurn[0], insideTurn[0], afterTurn[0]]),
  );
}

// ── 11. Foreground spawn/workflow agent-activity ────────────────────────────

{
  // The host's spawn/orchestration tools (request/header, fixture seq 11) are
  // the one tool-name branch: a FOREGROUND call/result pair brackets a real
  // child run, so it also emits the canonical agent-activity bar. Background
  // spawns default `run_in_background: true` and return a durable id
  // immediately — their pair brackets nothing and stays a plain tool card.
  const spawnState = createDshMapState(SESSION_ID, true);
  const spawnFeed = (seq: number, time: number, type: string, data: Record<string, unknown>) =>
    mapDshEvent({ event: { type, seq, time, data } }, spawnState) as Array<Record<string, unknown>>;
  spawnFeed(1, 1000, 'turn/start', { turn: 1 });
  const fgCall = spawnFeed(2, 1100, 'tool/call', {
    turn: 1, step: 1, callId: 'sp-1', name: 'subagent',
    arguments: JSON.stringify({ description: 'Audit token usage', prompt: 'Count tokens in src/', run_in_background: false }),
  });
  const fgBar = fgCall[1]!;
  check(
    'a foreground subagent call opens a running agent-activity bar titled from its input',
    fgCall.length === 2 && fgCall[0]!.type === 'tool-call'
      && fgBar.type === 'agent-activity' && fgBar.kind === 'subagent'
      && fgBar.key === 'agent:sp-1' && fgBar.title === 'Audit token usage'
      && fgBar.status === 'running' && fgBar.startedAtMs === 1100
      && fgBar.agentsDone === 0 && fgBar.agentsTotal === 1,
    JSON.stringify(fgCall),
  );
  const fgResult = spawnFeed(3, 1900, 'tool/result', {
    turn: 1, step: 1,
    message: { role: 'tool', content: [{ toolCallId: 'sp-1', content: [{ type: 'text', text: 'done report' }] }] },
  });
  const fgDone = fgResult[1]!;
  check(
    'the result closes the bar as done with its start and the elapsed of the parent tool wait',
    fgResult.length === 2 && fgResult[0]!.type === 'tool-result'
      && fgDone.type === 'agent-activity' && fgDone.key === 'agent:sp-1'
      && fgDone.status === 'done' && fgDone.startedAtMs === 1100 && fgDone.elapsedMs === 800
      && fgDone.agentsDone === 1 && fgDone.agentsTotal === 1,
    JSON.stringify(fgResult),
  );

  // A failed foreground run closes its bar as error, not done.
  const errCall = spawnFeed(4, 2000, 'tool/call', {
    turn: 1, step: 2, callId: 'sp-2', name: 'subagent_fork',
    arguments: { description: 'Review this diff', prompt: 'Look at the diff', run_in_background: false },
  });
  const errResult = spawnFeed(5, 2600, 'tool/result', {
    turn: 1, step: 2,
    message: { role: 'tool', content: [{ toolCallId: 'sp-2', content: [{ type: 'text', text: 'boom' }], isError: true }] },
  });
  check(
    'a foreground subagent_fork failure closes its bar as error',
    errCall.length === 2 && (errCall[1] as { kind?: string }).kind === 'subagent'
      && errResult.length === 2
      && (errResult[1] as { status?: string; elapsedMs?: number }).status === 'error'
      && (errResult[1] as { elapsedMs?: number }).elapsedMs === 600,
    JSON.stringify(errResult),
  );

  // Title fallback mirrors opencode: description, else the prompt's first line,
  // else a generic label.
  const noDesc = spawnFeed(6, 3000, 'tool/call', {
    turn: 1, step: 3, callId: 'sp-3', name: 'subagent',
    arguments: { prompt: '\nFirst line of the task\nrest', run_in_background: false },
  });
  const bareCall = spawnFeed(7, 3100, 'tool/call', {
    turn: 1, step: 3, callId: 'sp-4', name: 'subagent',
    arguments: { run_in_background: false },
  });
  check(
    'the bar title falls back to the prompt first line, then to a generic label',
    (noDesc[1] as { title?: string }).title === 'First line of the task'
      && (bareCall[1] as { title?: string }).title === 'Subagent task',
    JSON.stringify([noDesc[1], bareCall[1]]),
  );

  // `workflow` runs in the foreground by contract, so every pair qualifies;
  // the bar is kind 'workflow', keyed by the wf: convention, titled by meta.
  const wfCall = spawnFeed(8, 4000, 'tool/call', {
    turn: 1, step: 4, callId: 'wf-1', name: 'workflow',
    arguments: { script: 'return 1', meta: { name: 'audit-files', description: 'Audit every file' } },
  });
  const wfResult = spawnFeed(9, 5200, 'tool/result', {
    turn: 1, step: 4,
    message: { role: 'tool', content: [{ toolCallId: 'wf-1', content: [{ type: 'text', text: '1' }] }] },
  });
  check(
    'a workflow call/result pair maps to a workflow-kind bar titled from meta',
    wfCall.length === 2
      && (wfCall[1] as Record<string, unknown>).type === 'agent-activity'
      && (wfCall[1] as Record<string, unknown>).key === 'wf:wf-1'
      && (wfCall[1] as Record<string, unknown>).kind === 'workflow'
      && (wfCall[1] as Record<string, unknown>).title === 'audit-files'
      && (wfCall[1] as Record<string, unknown>).subtitle === 'Audit every file'
      && (wfResult[1] as Record<string, unknown>).status === 'done'
      && (wfResult[1] as Record<string, unknown>).elapsedMs === 1200,
    JSON.stringify([wfCall[1], wfResult[1]]),
  );

  // BACKGROUND spawns: explicit true and absent (the host default) alike — the
  // pair returns a durable id immediately, so no bar; the plain tool card and
  // its result stay exactly as today. The roster's origin:'subagent' linkage
  // covers the child instead.
  for (const [callId, args] of [
    ['bg-1', { description: 'Background audit', prompt: 'x', run_in_background: true }],
    ['bg-2', { description: 'Default background', prompt: 'x' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const bgCall = spawnFeed(10, 6000, 'tool/call', { turn: 1, step: 5, callId, name: 'subagent', arguments: args });
    const bgResult = spawnFeed(11, 6050, 'tool/result', {
      turn: 1, step: 5,
      message: { role: 'tool', content: [{ toolCallId: callId, content: [{ type: 'text', text: 'agent-abc' }] }] },
    });
    check(
      `a background spawn (${callId}) emits NO agent-activity bar, only the plain tool card`,
      bgCall.length === 1 && bgCall[0]!.type === 'tool-call'
        && bgResult.length === 1 && bgResult[0]!.type === 'tool-result'
        && bgResult[0]!.toolName === 'subagent',
      JSON.stringify([bgCall, bgResult]),
    );
  }

  // The control tools are not spawns: plain cards, no bar.
  for (const [callId, name, args] of [
    ['ctl-1', 'list_agents', { scope: 'children' }],
    ['ctl-2', 'interrupt_agent', { agent_id: 'agent-abc' }],
  ] as Array<[string, string, Record<string, unknown>]>) {
    const ctlCall = spawnFeed(12, 7000, 'tool/call', { turn: 1, step: 6, callId, name, arguments: args });
    const ctlResult = spawnFeed(13, 7100, 'tool/result', {
      turn: 1, step: 6,
      message: { role: 'tool', content: [{ toolCallId: callId, content: [{ type: 'text', text: 'ok' }] }] },
    });
    check(
      `${name} stays a plain tool card pair with no agent-activity`,
      ctlCall.length === 1 && ctlCall[0]!.type === 'tool-call'
        && ctlResult.length === 1 && ctlResult[0]!.type === 'tool-result',
      JSON.stringify([ctlCall, ctlResult]),
    );
  }

  // A result whose call fell outside the fold window has no bar to close and
  // must not invent one.
  const orphanState = createDshMapState(SESSION_ID, true);
  const orphanResult = mapDshEvent({
    event: {
      type: 'tool/result', seq: 20, time: 9000,
      data: { turn: 9, step: 1, message: { role: 'tool', content: [{ toolCallId: 'unseen', content: 'ok' }] } },
    },
  }, orphanState) as Array<Record<string, unknown>>;
  check(
    'a result without an in-window call closes no bar',
    orphanResult.length === 1 && orphanResult[0]!.type === 'tool-result',
    JSON.stringify(orphanResult),
  );

  // An unusable result timestamp drops the elapsed figure rather than
  // publishing a measured-looking zero — the bar still closes.
  const untimedState = createDshMapState(SESSION_ID, true);
  mapDshEvent({
    event: {
      type: 'tool/call', seq: 30, time: 8000,
      data: { turn: 1, step: 1, callId: 'sp-t', name: 'subagent', arguments: { description: 'Timed?', prompt: 'x', run_in_background: false } },
    },
  }, untimedState);
  const untimedResult = mapDshEvent({
    event: {
      type: 'tool/result', seq: 31, time: Number.NaN,
      data: { turn: 1, step: 1, message: { role: 'tool', content: [{ toolCallId: 'sp-t', content: 'ok' }] } },
    } as never,
  }, untimedState) as Array<Record<string, unknown>>;
  check(
    'an unusable result time closes the bar without an elapsed figure',
    untimedResult.length === 2
      && (untimedResult[1] as Record<string, unknown>).status === 'done'
      && (untimedResult[1] as Record<string, unknown>).elapsedMs === undefined,
    JSON.stringify(untimedResult[1]),
  );

  // An unparsable argument string cannot prove run_in_background: false, so it
  // fails closed to the plain card.
  const brokenState = createDshMapState(SESSION_ID, true);
  const brokenCall = mapDshEvent({
    event: {
      type: 'tool/call', seq: 40, time: 9000,
      data: { turn: 1, step: 1, callId: 'sp-b', name: 'subagent', arguments: '{not json' },
    },
  }, brokenState) as Array<Record<string, unknown>>;
  check(
    'an unparsable spawn argument string emits no bar',
    brokenCall.length === 1 && brokenCall[0]!.type === 'tool-call',
    JSON.stringify(brokenCall),
  );
}

// ── 9. Roster lineage: the client's parent/child join ───────────────────────

{
  // The client's nesting is agent-neutral and needs BOTH halves of the link.
  // Its lookup table is built ONLY from rows carrying `nativeId`
  // (session_roster_projection.dart, identity `(machine, tool, nativeId)`), so
  // a child publishing `parentThreadId` alone resolves to nothing and renders
  // as an unrelated top-level row. This is that exact join, asserted here.
  const summary = FIXTURE.sessionList.body.result.value.items[0]!;
  const parent = mapDshSession(summary)!;
  const child = mapDshSession({
    ...summary,
    sessionId: 'session-child-1f2e',
    origin: 'subagent',
    parentSessionId: SESSION_ID,
  })!;
  check(
    "the child's parentThreadId resolves to the parent's nativeId — the client's roster join",
    child.parentThreadId === parent.nativeId
      && parent.nativeId === SESSION_ID
      && child.origin === 'subagent',
    JSON.stringify({ parent: parent.nativeId, child: child.parentThreadId }),
  );
  check(
    'every dsh row carries nativeId, not just the ones that happen to be parents',
    child.nativeId === 'session-child-1f2e'
      && mapDshSession({ ...summary, sessionId: 'plain' })!.nativeId === 'plain',
  );
}

// ── 10. Background-subagent settlements are tool blocks, not messages ───────

{
  // The literals come from `@deepseek-ai/dsh-subagent`'s `settlementSummary()`
  // and `deliverReport()`. Kept verbatim: the settled source carries NO
  // structural outcome (kind/form/summary/senderSessionId only), so the
  // package's own English line is the only evidence of how the child ended.
  const CHILD = 'session-child-9a3b';
  const settlement = (text: string, seq = 200): DshHistoryEntry => ({
    event: {
      type: 'user/message', seq, time: 7000,
      data: {
        content: [{ type: 'text', text }],
        source: { kind: 'subagent-settled', form: 'notice', summary: text, senderSessionId: CHILD },
        id: 'settle-1',
      },
    } as never,
  });

  const failureText = `Background subagent ${CHILD} failed before it finished.It left no closing message.`;
  const failure = mapDshEvent(settlement(failureText), createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
  check(
    'a settled notice becomes exactly one tool-call + tool-result, never a user bubble or context event',
    failure.length === 2
      && failure[0]!.type === 'tool-call'
      && failure[1]!.type === 'tool-result'
      && failure.every((row) => row.toolName === 'subagent')
      && failure[0]!.title === 'Background subagent settled'
      && JSON.stringify(failure[0]!.args) === JSON.stringify({ subagent: CHILD })
      && failure[1]!.result === failureText
      && !failure.some((row) => row.type === 'user-message')
      && !failure.some((row) => row.type === 'event' && row.name === CONTEXT_INJECTION_EVENT),
    JSON.stringify(failure),
  );
  check(
    'a failed settlement is an error card',
    failure[1]!.isError === true,
    JSON.stringify(failure[1]),
  );

  // The ONE success arm upstream has. Every other stopReason — aborted,
  // max-tokens, refusal, error, and a variant the package cannot name — says
  // "before it finished", and upstream reports those as unfinished rather than
  // silently as success. This adapter draws the line in the same place.
  const okText = `Background subagent ${CHILD} finished and will do no further work unless you send it more.It left no closing message.`;
  const settled = mapDshEvent(settlement(okText), createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
  check(
    'a completed settlement carries no error state',
    settled.length === 2 && settled[1]!.isError === undefined,
    JSON.stringify(settled[1]),
  );

  for (const [name, text] of [
    ['aborted', `Background subagent ${CHILD} was stopped before it finished.`],
    ['refusal', `Background subagent ${CHILD} declined the task.`],
    ['max-tokens', `Background subagent ${CHILD} ran out of room before it finished.`],
    ['an unnameable stopReason', `Background subagent ${CHILD} ended abnormally (quantum) before it finished.`],
  ] as const) {
    const rows = mapDshEvent(settlement(text), createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
    check(`${name} is an unfinished ending, not a silent success`, rows[1]!.isError === true, JSON.stringify(rows[1]));
  }

  // A REPORT is content the child chose to send. It says nothing about how the
  // child ended, so it never carries an error state — a different kind for a
  // different fact, exactly as upstream separates the two source types.
  const reportText = `Background subagent ${CHILD} reported:all clear`;
  const report = mapDshEvent({
    event: {
      type: 'user/message', seq: 201, time: 7100,
      data: {
        content: [{ type: 'text', text: reportText }],
        source: { kind: 'subagent-report', form: 'relay', senderSessionId: CHILD },
        id: 'report-1',
      },
    } as never,
  }, createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
  check(
    'a child report is its own tool block with no error state',
    report.length === 2
      && report[0]!.type === 'tool-call' && report[1]!.type === 'tool-result'
      && report[0]!.title === 'Background subagent reported'
      && report[1]!.result === reportText
      && report[1]!.isError === undefined,
    JSON.stringify(report),
  );

  // One card PER EVENT: the key is the child id plus the event's own native
  // message id, never live-ness or a claimed correlation to the parent's
  // spawning tool/call. The same event replays onto the same card; a later
  // report or the settlement from that child gets its own, because the client
  // reduces tool rows by callId and a shared key let the generic settlement
  // overwrite the child's report.
  const live = mapDshEvent(settlement(failureText), createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
  const replay = mapDshEvent(settlement(failureText), createDshMapState(SESSION_ID, false)) as Array<Record<string, unknown>>;
  check(
    'the same settlement event keys identically live and on replay',
    live[0]!.callId === replay[0]!.callId
      && live[0]!.callId === `dsh:${SESSION_ID}:subagent:${CHILD}:settle-1`
      && replay[0]!.callId === replay[1]!.callId,
    `${String(live[0]!.callId)} vs ${String(replay[0]!.callId)}`,
  );
  check(
    'a report and the settlement from ONE child are distinct cards, so the settlement cannot overwrite the report',
    report[0]!.callId !== live[0]!.callId
      && report[0]!.callId === `dsh:${SESSION_ID}:subagent:${CHILD}:report-1`,
    `${String(report[0]!.callId)} vs ${String(live[0]!.callId)}`,
  );
  const unnumbered = mapDshEvent({
    event: {
      type: 'user/message', seq: 321, time: 7000,
      data: {
        content: [{ type: 'text', text: failureText }],
        source: { kind: 'subagent-settled', form: 'notice', summary: failureText, senderSessionId: CHILD },
      },
    } as never,
  }, createDshMapState(SESSION_ID, false)) as Array<Record<string, unknown>>;
  check(
    'a settlement the host left unnumbered falls back to its seq, which dsh history replays unchanged',
    unnumbered[0]!.callId === `dsh:${SESSION_ID}:subagent:${CHILD}:321`,
    String(unnumbered[0]!.callId),
  );

  // The default stays the default: a kind this build has never seen is still
  // agent-visible material the user never typed.
  const unknownKind = mapDshEvent({
    event: {
      type: 'user/message', seq: 202, time: 7200,
      data: {
        content: [{ type: 'text', text: 'catalog body' }],
        source: { kind: 'skill-catalog', form: 'catalog' },
        id: 'cat-1',
      },
    } as never,
  }, createDshMapState(SESSION_ID, true)) as Array<Record<string, unknown>>;
  check(
    'a non-subagent, non-user source is still context injection, naming its own kind',
    unknownKind.length === 1
      && unknownKind[0]!.type === 'event'
      && unknownKind[0]!.name === CONTEXT_INJECTION_EVENT
      && (unknownKind[0]!.payload as { source: string }).source === 'skill-catalog',
    JSON.stringify(unknownKind),
  );
}

// rc.2 carries tool content and error state on the tool message itself.
{
  const images = await Bun.file(new URL('./fixtures/dsh-0.2.0-rc.2-images.json', import.meta.url)).json() as { userEvents: DshHistoryEntry['event'][] };
  check('both image-only and captioned native echoes were captured', images.userEvents.length === 2);
  for (const event of images.userEvents) {
    const row = mapDshEvent({ event }, createDshMapState(SESSION_ID, true))[0];
    check('a captured durable image echo retains its image count and native identity', row?.type === 'user-message' && row.imageCount === 1 && !!row.key);
  }
  const fixture = await Bun.file(new URL('./fixtures/dsh-0.2.0-rc.2-tool.json', import.meta.url)).json() as {
    follow: Array<{ event: DshHistoryEntry['event'] }>;
  };
  const state = createDshMapState(SESSION_ID, true);
  mapDshEvent(fixture.follow[0]!, state);
  const result = mapDshEvent(fixture.follow[1]!, state)[0];
  check('the real rc.2 read result retains its visible content and call correlation',
    result?.type === 'tool-result' && result.callId === 'call-fixture' && result.toolName === 'read'
      && typeof result.result === 'string' && result.result.includes('Local fixture content.') && !result.isError);
  const failed = structuredClone(fixture.follow[1]!);
  (failed.event.data as { message: { isError: boolean } }).message.isError = true;
  const error = mapDshEvent(failed, state)[0];
  check('native rc.2 tool failures keep their error flag on the visible result', error?.type === 'tool-result' && error.isError === true);
  const legacy = mapDshEvent({ event: { type: 'tool/result', seq: 100, time: 1,
    data: { message: { role: 'tool', source: { kind: 'tool', callId: 'legacy' }, content: [{ toolCallId: 'legacy', content: 'legacy output' }] } } } }, state)[0];
  check('legacy nested tool results retain their old content path', legacy?.type === 'tool-result' && String(legacy.result).includes('legacy output'));

  for (const text of ['', 'Caption']) {
    const rows = mapDshEvent({ event: { type: 'user/message', seq: 101, time: 1, data: {
      id: 'image-echo', source: { kind: 'user' }, content: [
        ...(text ? [{ type: 'text', text }] : []),
        { type: 'image', attachment: { attachmentId: 'opaque-image-id', mediaType: 'image/png', bytes: 68, width: 1, height: 1 } },
      ],
    } } }, state);
    check(`a ${text ? 'captioned' : 'textless'} native image echo retains its user identity and image count`,
      rows.length === 1 && rows[0]?.type === 'user-message' && rows[0].text === text
        && rows[0].imageCount === 1 && rows[0].key === dshMessageKey(SESSION_ID, 'image-echo'));
  }
}

// Files, forks and subagent children, from the 0.2 captures (both builds).
{
  const CAPTURE = await Bun.file(new URL('./fixtures/dsh-0.2-files-forks-subagents.json', import.meta.url)).json() as Record<string, any>;
  for (const version of ['0.2.0-rc.2', '0.2.2-rc.5']) {
    const run = CAPTURE[version];
    const sessionId = run.childRow.parentSessionId as string;
    const state = createDshMapState(sessionId, true);
    const echoed = mapDshEvent({ event: run.fileUserEvent }, state);
    const user = echoed[0];
    const file = echoed[1];
    const uploaded = run.upload.envelope.result.value.file;
    check(`${version}: a captured text-and-file echo is one user row owning one file card`,
      echoed.length === 2 && user?.type === 'user-message' && user.text === 'Read the attached file.'
        && user.key === dshMessageKey(sessionId, run.fileUserEvent.data.id) && user.imageCount === undefined
        && file?.type === 'file-artifact' && file.userMessageKey === user.key && file.name === uploaded.name
        && file.size === uploaded.bytes && file.mimeType === 'application/octet-stream' && file.url === undefined
        && file.artifactKey === file.path && file.path.startsWith(`dsh-file:${sessionId}:`),
      JSON.stringify(echoed));
    const only = mapDshEvent({ event: run.fileOnlyUserEvent }, state);
    check(`${version}: a captured file-only echo still gets an empty user row that owns both files`,
      only.length === 3 && only[0]?.type === 'user-message' && only[0].text === ''
        && only.slice(1).every((row) => row.type === 'file-artifact' && row.userMessageKey === (only[0] as { key?: string }).key)
        && new Set(only.slice(1).map((row) => (row as { artifactKey?: string }).artifactKey)).size === 2,
      JSON.stringify(only));

    const child = mapDshSession(run.childRow)!;
    check(`${version}: a captured subagent row nests under its parent and is read-only with the reason`,
      child.origin === 'subagent' && child.parentThreadId === sessionId && child.attachMode === 'live'
        && child.control?.drive.supported === false && child.control.drive.state === 'unavailable'
        && child.control.drive.reason === DSH_SUBAGENT_DRIVE_REASON,
      JSON.stringify(child.control));
    const fork = mapDshSession(run.forkRow)!;
    check(`${version}: a captured fork row is an ordinary drivable session`,
      fork.origin === undefined && fork.control?.drive.supported === true
        && fork.parentThreadId === (run.forkRow.parentSessionId as string | undefined),
      JSON.stringify({ parent: fork.parentThreadId, control: fork.control?.drive }));
    const pressure = run.childContextPressure as { pressureTokens: number; contextWindow: number };
    const usage = dshProjectionMessages('contextPressure', pressure)[0];
    check(`${version}: the context reading carries the window the host configured, which the model catalog does not publish`,
      usage?.type === 'metadata-update' && JSON.stringify(usage.value) === JSON.stringify({ used: pressure.pressureTokens, max: 123456 })
        && !JSON.stringify(run.modelCatalog).includes('123456'));
  }
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
