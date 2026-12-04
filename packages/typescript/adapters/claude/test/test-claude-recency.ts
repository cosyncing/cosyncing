/**
 * Claude discovery recency/status tests.
 *
 * Offline: a fake `claude agents --json` reports the fixture as busy while the transcript mtime is fresh.
 * The adapter must use the last timestamped conversation line, not mtime-only sidecar churn, for both
 * updatedAt and the working freshness gate.
 *
 *   bun packages/typescript/adapters/claude/test/test-claude-recency.ts
 */
export {};
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`);
}

// Own temp root per invocation. 'bun run check --repeat N' overlaps repetitions of the same task,
// so a fixed name let a sibling repetition wipe this fixture out from under a running one.
const ROOT = mkdtempSync(join(tmpdir(), 'ca-claude-recency-'));
const configDir = join(ROOT, 'claude');
const projectDir = join(configDir, 'projects', '-tmp-ca-recency');
const cwd = join(ROOT, 'workspace');
const wrapperBinDir = join(ROOT, 'bin');
const wrapperConfigDir = join(ROOT, 'wrapper-claude');
const wrapperProjectDir = join(wrapperConfigDir, 'projects', '-tmp-ca-wrapper');
mkdirSync(projectDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
mkdirSync(wrapperBinDir, { recursive: true });
mkdirSync(wrapperProjectDir, { recursive: true });

const uuid = 'aaaaaaaa-1111-4222-8333-aaaaaaaaaaaa';
const transcript = join(projectDir, `${uuid}.jsonl`);
const bgUuid = 'bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb';
const bgTranscript = join(projectDir, `${bgUuid}.jsonl`);
const forkAUuid = 'cccccccc-1111-4222-8333-aaaaaaaaaaaa';
const forkBUuid = 'dddddddd-1111-4222-8333-aaaaaaaaaaaa';
const forkA = join(projectDir, `${forkAUuid}.jsonl`);
const forkB = join(projectDir, `${forkBUuid}.jsonl`);
const firstUserUuid = 'shared-first-user-uuid';
const wrapperUuid = 'eeeeeeee-1111-4222-8333-aaaaaaaaaaaa';
const wrapperTranscript = join(wrapperProjectDir, `${wrapperUuid}.jsonl`);
const fableUuid = 'ffffffff-1111-4222-8333-aaaaaaaaaaaa';
const fableTranscript = join(projectDir, `${fableUuid}.jsonl`);
const oldTs = Date.parse('2026-07-01T10:59:00.000Z');
// REAL wall clock, not a literal: the background-pending window (30 min) and the freshness gate are
// measured against Date.now() inside the adapter — a hard-coded "now" made these checks rot within
// minutes of being written (passed for the author, failed on re-run).
const now = Date.now();
// The freshness gate is a FALLBACK: it decides only when the transcript carries no exact latest-turn
// marker. Every ordinary conversation line is such a marker (a non-empty assistant turn, a plain user
// turn, a tool_result), and exact `active` authority is qualified by the live `agents --json` row
// rather than by recency — so a fixture built from ordinary lines reads Working off the busy row below
// and never reaches the gate at all. To pin the gate this transcript must be markerless: `isMeta` and
// `<command-name>` wrapper lines are timestamped conversation events (so `lastConversationTs` still
// sees the OLD 10:59 event) that deliberately yield no turn authority.
writeFileSync(
  transcript,
  [
    JSON.stringify({ type: 'user', uuid: 'u1', isMeta: true, timestamp: '2026-07-01T10:58:00.000Z', cwd, message: { content: 'Caveat: this session was resumed.' } }),
    JSON.stringify({ type: 'user', uuid: 'u2', timestamp: '2026-07-01T10:59:00.000Z', cwd, message: { content: '<command-name>/status</command-name>' } }),
    JSON.stringify({ type: 'permission-mode', permissionMode: 'default' }),
    JSON.stringify({ type: 'bridge-session', bridgeSessionId: 'sidecar-touch-without-conversation' }),
  ].join('\n') + '\n',
);
utimesSync(transcript, new Date(now), new Date(now));

writeFileSync(
  bgTranscript,
  [
    JSON.stringify({ type: 'user', uuid: 'bgu1', timestamp: new Date(now - 6 * 60_000).toISOString(), cwd, message: { content: 'Spawn background worker' } }),
    JSON.stringify({ type: 'assistant', uuid: 'bga1', timestamp: new Date(now - 5 * 60_000).toISOString(), message: { model: 'claude-haiku-4-5-20251001', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Task', input: { description: 'sleep', run_in_background: true } }] } }),
    JSON.stringify({ type: 'user', uuid: 'bgu2', timestamp: new Date(now - 5 * 60_000 + 1000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Async agent launched successfully.' }] } }),
  ].join('\n') + '\n',
);
utimesSync(bgTranscript, new Date(now), new Date(now));
// The launched agent's own transcript, still writing. Its row is where the background work shows.
const bgSubagents = join(projectDir, bgUuid, 'subagents');
mkdirSync(bgSubagents, { recursive: true });
writeFileSync(join(bgSubagents, 'agent-bgworker.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'sleep', toolUseId: 'toolu_bg' }));
writeFileSync(
  join(bgSubagents, 'agent-bgworker.jsonl'),
  JSON.stringify({ type: 'user', uuid: 'bgc1', isSidechain: true, timestamp: new Date(now - 4 * 60_000).toISOString(), message: { content: 'sleep' } }) + '\n',
);
utimesSync(join(bgSubagents, 'agent-bgworker.jsonl'), new Date(now - 10_000), new Date(now - 10_000));

for (const file of [forkA, forkB]) {
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'mode', mode: 'build' }),
      JSON.stringify({ type: 'queue-operation', operation: 'noop' }),
      JSON.stringify({ type: 'user', uuid: firstUserUuid, timestamp: '2026-07-02T10:00:00.000Z', cwd, message: { content: 'Lineage source prompt' } }),
      JSON.stringify({ type: 'assistant', uuid: 'lineage-assistant', timestamp: '2026-07-02T10:01:00.000Z', message: { model: 'claude-haiku-4-5-20251001', content: [{ type: 'text', text: 'ok' }] } }),
    ].join('\n') + '\n',
  );
}

writeFileSync(
  wrapperTranscript,
  [
    JSON.stringify({ type: 'user', uuid: 'wrapper-user', timestamp: '2026-07-04T12:00:00.000Z', cwd, message: { content: 'Wrapper prompt' } }),
    JSON.stringify({ type: 'assistant', uuid: 'wrapper-a1', timestamp: '2026-07-04T12:01:00.000Z', message: { model: 'wrapper-base-model', content: [{ type: 'text', text: 'base' }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'wrapper-a2', timestamp: '2026-07-04T12:02:00.000Z', message: { model: 'wrapper-tail-model', content: [{ type: 'text', text: 'tail' }] } }),
  ].join('\n') + '\n',
);

// P2: the client's family table has no `fable` entry, so the roster showed no model at all for a Fable
// session while Opus/Sonnet/Haiku rendered from the same client-side derivation. The label has to be
// authored by the adapter, which is the only party that knows Claude's tiers.
writeFileSync(
  fableTranscript,
  [
    JSON.stringify({ type: 'user', uuid: 'fable-user', timestamp: '2026-07-05T09:00:00.000Z', cwd, message: { content: 'Fable prompt' } }),
    JSON.stringify({ type: 'assistant', uuid: 'fable-a1', timestamp: '2026-07-05T09:01:00.000Z', message: { model: 'claude-fable-5', content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n') + '\n',
);

const fakeWrapper = join(wrapperBinDir, 'claude-testwrap');
writeFileSync(
  fakeWrapper,
  `#!/usr/bin/env bash
export CLAUDE_CONFIG_DIR="${wrapperConfigDir}"
export ANTHROPIC_MODEL="wrapper-base-model"
if [ "$1" = "agents" ] && [ "$2" = "--json" ]; then
  printf '%s\n' '[]'
  exit 0
fi
exec claude "$@"
`,
);
chmodSync(fakeWrapper, 0o755);

const fakeClaude = join(ROOT, 'fake-claude');
writeFileSync(
  fakeClaude,
  `#!/usr/bin/env bash
if [ "$1" = "agents" ] && [ "$2" = "--json" ]; then
  printf '%s\n' '[{"sessionId":"${uuid}","status":"busy"}]'
  exit 0
fi
exit 0
`,
);
chmodSync(fakeClaude, 0o755);

process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.COSYNCING_CLAUDE_BIN = fakeClaude;
process.env.COSYNCING_CLAUDE_WRAPPER_DIR = wrapperBinDir;

const { ClaudeAdapter, claudeTranscriptTurnAuthorityResult, drainClaudeLiveStatusProbes } = await import('../src/index.ts');
const adapter = new ClaudeAdapter();
const rows = await adapter.discoverSessions();
const id = Buffer.from(transcript).toString('base64url');
const bgId = Buffer.from(bgTranscript).toString('base64url');
const forkAId = Buffer.from(forkA).toString('base64url');
const forkBId = Buffer.from(forkB).toString('base64url');
const wrapperId = Buffer.from(wrapperTranscript).toString('base64url');
const row = rows.find((s: any) => s.id === id);
const bgRow = rows.find((s: any) => s.id === bgId);
const forkARow = rows.find((s: any) => s.id === forkAId);
const forkBRow = rows.find((s: any) => s.id === forkBId);

check('fixture row discovered', !!row, `rows=${rows.length}`);
check('discoverSessions updatedAt uses last timestamped conversation line, not fresh mtime', !!row && Math.abs((row.updatedAt ?? 0) - oldTs) <= 1000, `updatedAt=${row?.updatedAt} expected=${oldTs}`);
check('fresh sidecar mtime does not keep raw busy row working', row?.status === 'idle', `status=${row?.status}`);
// A launched background agent is the CHILD's work, not the parent's: the parent row reports its own
// turn, so opening it never offers Stop over a terminal sitting at its prompt, and the child row reads
// Working on its own evidence (the client rolls it up to the parent's roster pill).
check('recent unnotified background task leaves the parent row on its own status', bgRow?.status === 'idle', `status=${bgRow?.status}`);
const bgChildRow = rows.find((s: any) => s.origin === 'subagent' && s.title?.includes('sleep'));
check('  while the background agent\'s own row reads working', bgChildRow?.status === 'working', `status=${bgChildRow?.status} title=${bgChildRow?.title}`);
check('fork fixtures carry the same first-user lineageId', forkARow?.lineageId === firstUserUuid && forkBRow?.lineageId === firstUserUuid, JSON.stringify([forkARow?.lineageId, forkBRow?.lineageId]));
const wrapperConn = await adapter.attach(wrapperId, 'observe') as any;
check('wrapper attach currentModel uses transcript tail model over wrapper default', wrapperConn.info.currentModel?.modelID === 'wrapper-tail-model', JSON.stringify(wrapperConn.info.currentModel));
check('unknown (wrapper) model carries NO authored label — an invented one would be worse than none', wrapperConn.info.currentModel?.label === undefined, JSON.stringify(wrapperConn.info.currentModel));
await wrapperConn.close();
const fableId = Buffer.from(fableTranscript).toString('base64url');
check('fable fixture row discovered', rows.some((s: any) => s.id === fableId), `rows=${rows.length}`);
const fableConn = await adapter.attach(fableId, 'observe') as any;
check('P2: a fable session carries the adapter-authored currentModel.label the roster reads', fableConn.info.currentModel?.label === 'Fable 5' && fableConn.info.currentModel?.modelID === 'claude-fable-5', JSON.stringify(fableConn.info.currentModel));
await fableConn.close();

// Permission failure after atomic replacement is a store fault that the HTTP
// harness cannot portably arrange. A previous generation must not stay final.
if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  const replacement = `${wrapperTranscript}.replacement`;
  writeFileSync(replacement, JSON.stringify({ type: 'user', uuid: 'replacement-user', cwd, message: { content: 'Replacement prompt' } }) + '\n');
  chmodSync(replacement, 0);
  renameSync(replacement, wrapperTranscript);
  try {
    const unreadable = (await adapter.discoverSessions()).find((row) => row.id === wrapperId);
    check('a failed replacement scan never publishes the previous Claude title as final',
      unreadable?.titlePending === true && await adapter.resolveSessionTitle(wrapperId) === undefined,
      JSON.stringify(unreadable));
  } finally { chmodSync(wrapperTranscript, 0o600); }
  const recovered = (await adapter.discoverSessions()).find((row) => row.id === wrapperId);
  check('a readable replacement recovers its own title', recovered?.title === 'Replacement prompt' && !recovered.titlePending, JSON.stringify(recovered));
}

// The cold title backlog skips records that cannot change the title. Two transcripts put the title
// exactly where a wrong skip would lose it: a custom title deep in a long backlog, behind a decoy
// record that only mentions "ai-title"; and a first prompt only the backlog can see (the head is one
// oversized record) while a LATER prompt is the transcript's last line.
const backlogFiller = (tag: string, count: number): string[] => Array.from({ length: count }, (_, index) =>
  JSON.stringify({ type: 'assistant', uuid: `${tag}-${index}`, cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { model: 'claude-backlog', role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(6 * 1024) }], stop_reason: 'tool_use' } }));
const midTitleTranscript = join(wrapperProjectDir, '99999999-1111-4222-8333-999999999991.jsonl');
writeFileSync(midTitleTranscript, [
  JSON.stringify({ type: 'user', uuid: 'mid-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Head prompt' } }),
  ...backlogFiller('mid-a', 600),
  JSON.stringify({ type: 'custom-title', customTitle: 'Mid backlog title', sessionId: '99999999-1111-4222-8333-999999999991' }),
  ...backlogFiller('mid-b', 600),
  // `"page-title"` puts the title marker's bytes in an ordinary record, so it is parsed, not skipped.
  JSON.stringify({ type: 'user', uuid: 'mid-decoy', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'grep hit: {"type":"ai-title","aiTitle":"Decoy"}' }] },
    toolUseResult: { 'page-title': 'ai-title' } }),
  JSON.stringify({ type: 'assistant', uuid: 'mid-end', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { model: 'claude-backlog', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
].join('\n') + '\n');
const earlyPromptTranscript = join(wrapperProjectDir, '99999999-1111-4222-8333-999999999992.jsonl');
writeFileSync(earlyPromptTranscript, [
  JSON.stringify({ type: 'progress', data: 'x'.repeat(200 * 1024) }),
  JSON.stringify({ type: 'user', uuid: 'early-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Early real prompt' } }),
  ...backlogFiller('early', 600),
  JSON.stringify({ type: 'user', uuid: 'later-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Later prompt' } }),
].join('\n') + '\n');
const backlogIds = [midTitleTranscript, earlyPromptTranscript].map((path) => Buffer.from(path).toString('base64url'));
// Each sweep advances a pending backlog within its own bounds; a handful always settles these few MiB.
let backlogRows: any[] = [];
for (let sweep = 0; sweep < 20; sweep += 1) {
  const swept = await adapter.discoverSessions();
  backlogRows = backlogIds.map((id) => swept.find((row) => row.id === id));
  if (backlogRows.every((row) => row && !row.titlePending)) break;
}
check('a custom title deep in the cold title backlog is found, and a record that only mentions one is not a title',
  backlogRows[0]?.title === 'Mid backlog title' && !backlogRows[0]?.titlePending, JSON.stringify(backlogRows[0]));
check('a first prompt only the backlog can see outranks a later prompt at the tail',
  backlogRows[1]?.title === 'Early real prompt' && !backlogRows[1]?.titlePending, JSON.stringify(backlogRows[1]));

// A record over 1 MiB with a long string in a field that is not text leaves the title projection
// opaque. An image the Read tool returned is such a record (its base64 copy in `toolUseResult`), but it
// is a tool's result, a kind the title rules never read a title from, so the session keeps its title:
// here the custom title written after it.
const imageBytes = 'A'.repeat(1100 * 1024);
const imageTranscript = join(wrapperProjectDir, '99999999-1111-4222-8333-999999999993.jsonl');
writeFileSync(imageTranscript, [
  JSON.stringify({ type: 'user', uuid: 'image-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Image head prompt' } }),
  JSON.stringify({ type: 'user', uuid: 'image-read', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { role: 'user', content: [{ tool_use_id: 'read-image', type: 'tool_result',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBytes } }] }] },
    toolUseResult: { type: 'image', file: { base64: imageBytes, type: 'image/png' } } }),
  JSON.stringify({ type: 'custom-title', customTitle: 'Written after the image', sessionId: '99999999-1111-4222-8333-999999999993' }),
  ...backlogFiller('image', 680),
  JSON.stringify({ type: 'assistant', uuid: 'image-end', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { model: 'claude-backlog', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
].join('\n') + '\n');

// A record of a kind that can be a title keeps the projection's rules: a tool's result followed by a
// text part (a prompt) is opaque the same way, and an opaque title is never published, even with a
// custom title after it. The text part comes after the first megabyte, so the title pass reads that
// record again, projected, and then stops there instead of reading the rest of the transcript.
const promptTranscript = join(wrapperProjectDir, '99999999-1111-4222-8333-999999999994.jsonl');
writeFileSync(promptTranscript, [
  JSON.stringify({ type: 'user', uuid: 'prompt-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Prompt head prompt' } }),
  JSON.stringify({ type: 'user', uuid: 'prompt-image', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { role: 'user', content: [
      { tool_use_id: 'read-image', type: 'tool_result',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1600 * 1024) } }] },
      { type: 'text', text: 'Sent with the image' },
    ] },
    toolUseResult: { type: 'image', file: { base64: imageBytes, type: 'image/png' } } }),
  JSON.stringify({ type: 'custom-title', customTitle: 'Written after the prompt', sessionId: '99999999-1111-4222-8333-999999999994' }),
  ...backlogFiller('prompt', 1000),
  JSON.stringify({ type: 'assistant', uuid: 'prompt-end', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { model: 'claude-backlog', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
].join('\n') + '\n');
let promptScanned = 0;
for (let call = 0; call < 20; call += 1) {
  const scanned = (await claudeTranscriptTurnAuthorityResult(promptTranscript)).scannedBytes;
  promptScanned += scanned;
  if (scanned === 0) break;
}
// A tool's result nested deeper than the projection follows is not read for its kind either, so it
// keeps the projection's rules too.
const nested = (depth: number, inner: unknown): unknown => depth === 0 ? inner : [nested(depth - 1, inner)];
const deepTranscript = join(wrapperProjectDir, '99999999-1111-4222-8333-999999999995.jsonl');
writeFileSync(deepTranscript, [
  JSON.stringify({ type: 'user', uuid: 'deep-user', cwd, timestamp: '2026-07-01T11:00:00.000Z', message: { content: 'Deep head prompt' } }),
  JSON.stringify({ type: 'user', uuid: 'deep-result', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { role: 'user', content: [{ tool_use_id: 'deep', type: 'tool_result', content: nested(70, imageBytes) }] } }),
  JSON.stringify({ type: 'custom-title', customTitle: 'Written after the deep result', sessionId: '99999999-1111-4222-8333-999999999995' }),
  JSON.stringify({ type: 'assistant', uuid: 'deep-end', cwd, timestamp: '2026-07-01T11:00:00.000Z',
    message: { model: 'claude-backlog', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
].join('\n') + '\n');
for (let call = 0; call < 20; call += 1) {
  if ((await claudeTranscriptTurnAuthorityResult(deepTranscript)).scannedBytes === 0) break;
}
const largeRecordIds = [imageTranscript, promptTranscript, deepTranscript].map((path) => Buffer.from(path).toString('base64url'));
let largeRecordRows: any[] = [];
for (let sweep = 0; sweep < 20; sweep += 1) {
  const swept = await adapter.discoverSessions();
  largeRecordRows = largeRecordIds.map((id) => swept.find((row) => row.id === id));
  if (largeRecordRows[0] && !largeRecordRows[0].titlePending) break;
}
check('an image the Read tool returned, over 1 MiB, does not take the session\'s title away',
  largeRecordRows[0]?.title === 'Written after the image' && !largeRecordRows[0]?.titlePending, JSON.stringify(largeRecordRows[0]));
check('a record over 1 MiB that can hold a prompt still leaves the title unpublished, as before',
  !!largeRecordRows[1] && !largeRecordRows[1].title && largeRecordRows[1].titlePending === true, JSON.stringify(largeRecordRows[1]));
check('  and the title pass leaves the rest of that transcript unread',
  promptScanned < statSync(promptTranscript).size, `scanned=${promptScanned} of ${statSync(promptTranscript).size}`);
check('a tool result nested past the projection\'s depth limit keeps its rules',
  !!largeRecordRows[2] && !largeRecordRows[2].title && largeRecordRows[2].titlePending === true, JSON.stringify(largeRecordRows[2]));

// One tail read serves three facts with three windows. The newest model and a later timestamp sit
// between 256 and 512 KiB from the end, a background launch with them, and the last 256 KiB hold
// neither model nor anything newer than an old timestamp: the model widens past 256 KiB, the
// recency stays inside it, and the background-agent ledger reads 512 KiB.
const tailUuid = '13131313-1111-4222-8333-131313131313';
const tailTranscript = join(projectDir, `${tailUuid}.jsonl`);
const nearTs = '2026-07-03T10:00:00.000Z';
writeFileSync(tailTranscript, [
  JSON.stringify({ type: 'user', uuid: 'tail-user', cwd, timestamp: '2026-07-03T09:00:00.000Z', message: { content: 'Tail windows prompt' } }),
  JSON.stringify({ type: 'assistant', uuid: 'tail-deep', cwd, timestamp: '2026-07-03T09:01:00.000Z',
    message: { model: 'claude-deep-model', content: [{ type: 'text', text: 'deep' }] } }),
  ...Array.from({ length: 50 }, (_, index) => JSON.stringify({ type: 'progress', uuid: `tail-deep-${index}`, data: 'd'.repeat(6 * 1024) })),
  JSON.stringify({ type: 'assistant', uuid: 'tail-band', cwd, timestamp: new Date(now - 5 * 60_000).toISOString(),
    message: { model: 'claude-band-model', content: [{ type: 'tool_use', id: 'toolu_band', name: 'Task', input: { description: 'band worker', run_in_background: true } }] } }),
  JSON.stringify({ type: 'user', uuid: 'tail-band-ack', cwd, timestamp: new Date(now - 60_000).toISOString(),
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_band', content: 'Async agent launched successfully.' }] } }),
  ...Array.from({ length: 50 }, (_, index) => JSON.stringify({ type: 'user', uuid: `tail-near-${index}`, cwd, timestamp: nearTs,
    message: { content: [{ type: 'tool_result', tool_use_id: `near-${index}`, content: 'n'.repeat(6 * 1024) }] } })),
].join('\n') + '\n');
const tailSubagents = join(projectDir, tailUuid, 'subagents');
mkdirSync(tailSubagents, { recursive: true });
writeFileSync(join(tailSubagents, 'agent-bandworker.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'band worker', toolUseId: 'toolu_band' }));
const tailChild = join(tailSubagents, 'agent-bandworker.jsonl');
writeFileSync(tailChild, JSON.stringify({ type: 'user', uuid: 'band-child', isSidechain: true, timestamp: new Date(now - 4 * 60_000).toISOString(), message: { content: 'band worker' } }) + '\n');
utimesSync(tailChild, new Date(now - 10_000), new Date(now - 10_000));
const tailRows = await adapter.discoverSessions();
const tailRow = tailRows.find((row) => row.id === Buffer.from(tailTranscript).toString('base64url'));
const tailChildRow = tailRows.find((row) => row.id === Buffer.from(tailChild).toString('base64url'));
check('the latest model is read past the last 256 KiB when those hold none',
  tailRow?.model === 'claude-band-model', `model=${tailRow?.model}`);
check('  while recency stays within the last 256 KiB',
  tailRow?.updatedAt === Date.parse(nearTs), `updatedAt=${tailRow?.updatedAt} expected=${Date.parse(nearTs)}`);
check('  and the background launch 300 KiB from the end still keeps its agent\'s row working',
  tailChildRow?.status === 'working', `status=${tailChildRow?.status}`);

// Rows that share a workspace ask the filesystem about it once per sweep, never across sweeps: a
// workspace created or removed shows on the next sweep.
const sharedWorkspace = join(ROOT, 'shared-workspace');
const sharedIds = ['14141414-1111-4222-8333-141414141411', '14141414-1111-4222-8333-141414141412'].map((sessionUuid) => {
  const path = join(projectDir, `${sessionUuid}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'user', uuid: `${sessionUuid}-u`, cwd: sharedWorkspace, timestamp: '2026-07-04T09:00:00.000Z', message: { content: 'Shared workspace prompt' } }) + '\n');
  return Buffer.from(path).toString('base64url');
});
const sharedDriveStates = async (): Promise<(string | undefined)[]> => {
  const swept = await adapter.discoverSessions();
  return sharedIds.map((sharedId) => swept.find((row) => row.id === sharedId)?.control?.drive?.state);
};
const missingStates = await sharedDriveStates();
mkdirSync(sharedWorkspace, { recursive: true });
const createdStates = await sharedDriveStates();
rmSync(sharedWorkspace, { recursive: true, force: true });
const removedStates = await sharedDriveStates();
check('a missing workspace leaves both of its rows undrivable',
  missingStates.every((state) => state === 'unavailable'), JSON.stringify(missingStates));
check('  a created one shows on the next sweep',
  createdStates.every((state) => state === 'observing'), JSON.stringify(createdStates));
check('  and so does its removal',
  removedStates.every((state) => state === 'unavailable'), JSON.stringify(removedStates));

const cancelTranscript = join(wrapperProjectDir, 'ffffffff-ffff-4fff-8fff-ffffffffffff.jsonl');
writeFileSync(cancelTranscript, JSON.stringify({ type: 'user', uuid: 'cancel-user', cwd, message: { content: 'Cancel this scan' } }) + '\n');
const padding = JSON.stringify({ type: 'progress', data: 'x'.repeat(256 * 1024) }) + '\n';
for (let index = 0; index < 80; index++) appendFileSync(cancelTranscript, padding);
const cancellation = new AbortController();
let cancelled = false;
try {
  await adapter.discoverSessions({ signal: cancellation.signal, onWork: (work) => {
    if (work.kind === 'decode-file' && work.source === cancelTranscript) setImmediate(() => cancellation.abort());
  } });
} catch (error) { cancelled = (error as Error).name === 'AbortError'; }
check('discovery cancellation interrupts a yielded title scan on its last transcript', cancellation.signal.aborted && cancelled);

// A store whose `agents --json` never answers is killed after 2 s. The stores before it are read
// while it runs, and once it has failed, the next sweep takes the empty answer that failure gave
// instead of waiting for it again; its rows are the same either way.
const hungConfigDir = join(ROOT, 'hung-claude');
const hungProjectDir = join(hungConfigDir, 'projects', '-tmp-ca-hung');
mkdirSync(hungProjectDir, { recursive: true });
const hungTranscript = join(hungProjectDir, '15151515-1111-4222-8333-151515151515.jsonl');
writeFileSync(hungTranscript, JSON.stringify({ type: 'user', uuid: 'hung-user', cwd, timestamp: '2026-07-06T09:00:00.000Z', message: { content: 'Hung probe prompt' } }) + '\n');
const hungWrapper = join(wrapperBinDir, 'claude-hungprobe');
writeFileSync(
  hungWrapper,
  `#!/usr/bin/env bash
export CLAUDE_CONFIG_DIR="${hungConfigDir}"
if [ "$1" = "agents" ] && [ "$2" = "--json" ]; then
  exec sleep 30
fi
exec claude "$@"
`,
);
chmodSync(hungWrapper, 0o755);
const hungId = Buffer.from(hungTranscript).toString('base64url');
const firstSweepStarted = performance.now();
// Set from a callback, so held in an object: a `let` would stay narrowed to undefined here.
const firstDecode: { ms?: number } = {};
const hungFirst = (await adapter.discoverSessions({ onWork: (work) => {
  if (work.kind === 'decode-file' && firstDecode.ms === undefined && work.source.startsWith(projectDir)) {
    firstDecode.ms = performance.now() - firstSweepStarted;
  }
} })).find((row) => row.id === hungId);
const firstSweepMs = performance.now() - firstSweepStarted;
const secondSweepStarted = performance.now();
const hungSecond = (await adapter.discoverSessions()).find((row) => row.id === hungId);
const secondSweepMs = performance.now() - secondSweepStarted;
check('a hung agents probe does not hold back the transcripts of the stores before it',
  firstDecode.ms !== undefined && firstDecode.ms < 1200, `firstDecodeMs=${firstDecode.ms} sweepMs=${firstSweepMs}`);
check('  the next sweep does not wait for it again',
  secondSweepMs < firstSweepMs - 1000, `first=${Math.round(firstSweepMs)} second=${Math.round(secondSweepMs)}`);
check('  and its store\'s rows are the same in both sweeps',
  !!hungFirst && hungFirst.status === 'idle' && JSON.stringify(hungFirst) === JSON.stringify(hungSecond), JSON.stringify([hungFirst, hungSecond]));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
// Every suite that calls `discoverSessions()` and then `process.exit()` opens the
// same window: a background `agents --json` refresh still running when the
// process dies leaves an orphaned child behind. `14645766` closed it in one
// suite of four; these are the other three.
await drainClaudeLiveStatusProbes();
rmSync(ROOT, { recursive: true, force: true }); // this invocation's root only
process.exit(failed ? 1 : 0);
