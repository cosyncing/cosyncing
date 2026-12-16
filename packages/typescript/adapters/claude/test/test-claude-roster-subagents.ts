/**
 * Claude ROSTER SUBAGENTS — depth-2 discovery of `<slug>/<uuid>/subagents/agent-*.jsonl` as
 * observe-only child rows (plan item 1).
 *
 * The generic parent/child machinery already works for codex, dsh and OpenCode: a child carries
 * `origin:'subagent'` + `parentThreadId` = the parent's PUBLISHED `nativeId`, and the client joins on
 * `(machine, tool, nativeId)`. Claude published no child row at all, so there was nothing to nest.
 *
 * What this fixture pins:
 *   1. lineage — parent nativeId (bridge id when it has one, else `claude-session:<uuid>`), child
 *      `origin`/`parentThreadId`/`nativeId`, and NO native identity invented for a childless parent.
 *   2. selection — only parent-spawned `subagents/agent-*.meta.json` with a `toolUseId` become rows;
 *      workflow-owned metas, meta-less transcripts and the nested `subagents/workflows/<run>/` agents
 *      stay out (they are summarized inside their workflow's activity card), and no subagent file is
 *      ever mistaken for a top-level session.
 *   3. containment — a child id is base64url of its own path, so `attach`'s realpath containment
 *      admits it unchanged, and a path outside every projects root is still refused.
 *   4. observe-only — a child advertises no Drive and no take-over, offers no terminal command that
 *      cannot work, and a driving attach on a child is refused before any process path.
 *   5. budget — a parent OUTSIDE the discovery cutoff contributes no child rows.
 *   6. status — Working needs the child to be alive by its launch (a foreground child inside an
 *      in-flight parent turn; a background child its parent has not heard back from) AND (a
 *      recently-appended child transcript OR a quiet one whose OWN last record leaves a tool call
 *      unanswered, bounded). A settled child decays on the flat window; the quiet-mid-tool-call case is
 *      the one the flat window used to misread as Idle.
 *   7. background agents — the real flow ends the parent's turn right after the async-launch ack, so the
 *      PARENT reads idle on its own status (no Stop over a terminal at its prompt) while each agent it is
 *      still waiting on reads Working on its OWN row; a notified or stopped agent is idle however fresh,
 *      and the session is still refused to a takeover while any agent is out.
 *
 *   bun run packages/typescript/adapters/claude/test/test-claude-roster-subagents.ts   (exit 0 = pass)
 */
export {};
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const dec = (s: string): string => Buffer.from(s, 'base64url').toString('utf8');

// ── fixture store ───────────────────────────────────────────────────────────────────────────────
// Own temp root per invocation. 'bun run check --repeat N' overlaps repetitions of the same task,
// so a fixed name let a sibling repetition wipe this fixture out from under a running one.
const ROOT = mkdtempSync(join(tmpdir(), 'ca-claude-roster-subagents-'));
const configDir = join(ROOT, 'claude');
const slugDir = join(configDir, 'projects', '-tmp-ca-subagents');
const cwd = join(ROOT, 'workspace');
const binDir = join(ROOT, 'bin'); // deliberately empty: no wrapper stores in this fixture
mkdirSync(slugDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
mkdirSync(binDir, { recursive: true });

const parentUuid = 'aaaaaaaa-1111-4222-8333-aaaaaaaaaaaa'; // has children, no bridge identity
const bridgeUuid = 'bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb'; // has children AND a bridge identity
const plainUuid = 'cccccccc-1111-4222-8333-cccccccccccc'; // no subagent tree at all
const coldUuid = 'dddddddd-1111-4222-8333-dddddddddddd'; // has children but sits outside the cutoff
const busyUuid = 'eeeeeeee-1111-4222-8333-eeeeeeeeeeee'; // turn IN FLIGHT: the only parent whose children can be Working

const transcriptOf = (uuid: string): string => join(slugDir, `${uuid}.jsonl`);
const subDirOf = (uuid: string): string => join(slugDir, uuid, 'subagents');

function writeSession(uuid: string, prompt: string): void {
  writeFileSync(
    transcriptOf(uuid),
    [
      JSON.stringify({ type: 'user', uuid: `${uuid}-u1`, timestamp: '2026-08-20T10:00:00.000Z', cwd, message: { content: prompt } }),
      JSON.stringify({
        type: 'assistant',
        uuid: `${uuid}-a1`,
        timestamp: '2026-08-20T10:01:00.000Z',
        message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] },
      }),
    ].join('\n') + '\n',
  );
}

/** One subagent pair under `<uuid>/subagents` (or a nested workflow run dir). */
function writeSubagent(dir: string, agent: string, meta: Record<string, unknown> | null, text: string): string {
  mkdirSync(dir, { recursive: true });
  if (meta) writeFileSync(join(dir, `${agent}.meta.json`), JSON.stringify(meta));
  const path = join(dir, `${agent}.jsonl`);
  writeFileSync(
    path,
    [
      JSON.stringify({ type: 'user', uuid: `${agent}-u1`, timestamp: '2026-08-20T10:00:10.000Z', cwd, message: { content: `run ${agent}` } }),
      JSON.stringify({
        type: 'assistant',
        uuid: `${agent}-a1`,
        timestamp: '2026-08-20T10:00:20.000Z',
        message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
      }),
    ].join('\n') + '\n',
  );
  return path;
}

/** One subagent transcript whose LAST record is a `tool_use` with no `tool_result`: the shape a real child
 *  leaves on disk for the whole duration of a long Bash/build call — quiet, and still working. */
function writeOpenToolSubagent(dir: string, agent: string, meta: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agent}.meta.json`), JSON.stringify(meta));
  const path = join(dir, `${agent}.jsonl`);
  writeFileSync(
    path,
    [
      JSON.stringify({ type: 'user', uuid: `${agent}-u1`, timestamp: '2026-08-20T10:00:10.000Z', cwd, message: { content: `run ${agent}` } }),
      JSON.stringify({
        type: 'assistant',
        uuid: `${agent}-a1`,
        timestamp: '2026-08-20T10:00:20.000Z',
        message: {
          model: 'claude-haiku-4-5-20251001',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: `${agent}-tool`, name: 'Bash', input: { command: 'bun run check' } }],
        },
      }),
    ].join('\n') + '\n',
  );
  return path;
}

writeSession(parentUuid, 'Roster subagent parent');
writeSession(plainUuid, 'Childless session');
writeSession(coldUuid, 'Cold parent with children');
writeFileSync(
  transcriptOf(bridgeUuid),
  [
    JSON.stringify({ type: 'user', uuid: 'bridge-u1', timestamp: '2026-08-20T10:00:00.000Z', cwd, message: { content: 'Bridged parent' } }),
    JSON.stringify({ type: 'bridge-session', bridgeSessionId: 'cse_bridgefixture' }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'bridge-a1',
      timestamp: '2026-08-20T10:01:00.000Z',
      message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] },
    }),
  ].join('\n') + '\n',
);

const alphaPath = writeSubagent(subDirOf(parentUuid), 'agent-alpha', { agentType: 'general-purpose', description: 'Audit the roster join', toolUseId: 'toolu_alpha' }, 'alpha finished');
const betaPath = writeSubagent(subDirOf(parentUuid), 'agent-beta', { agentType: 'code-reviewer', toolUseId: 'toolu_beta' }, 'beta finished');
// Workflow-owned meta (no toolUseId) — summarized inside its workflow card, never a standalone row.
const wfOwnedPath = writeSubagent(subDirOf(parentUuid), 'agent-wfowned', { agentType: 'workflow-subagent' }, 'workflow leg');
// A transcript with NO meta sidecar at all.
const noMetaPath = writeSubagent(subDirOf(parentUuid), 'agent-nometa', null, 'orphan leg');
// Depth-3: the nested live-workflow tree. Recognized by the path parser, never published as a row.
const nestedPath = writeSubagent(join(subDirOf(parentUuid), 'workflows', 'wf_run1'), 'agent-nested', { agentType: 'general-purpose', toolUseId: 'toolu_nested' }, 'nested leg');
const bridgeKidPath = writeSubagent(subDirOf(bridgeUuid), 'agent-bridgekid', { description: 'Bridge child', toolUseId: 'toolu_bk' }, 'bridge kid finished');
const coldKidPath = writeSubagent(subDirOf(coldUuid), 'agent-cold', { description: 'Cold child', toolUseId: 'toolu_cold' }, 'cold kid finished');

// A parent whose turn is IN FLIGHT — an unanswered Task `tool_use` plus the busy `agents --json` row below.
// Nothing about a child row can be 'working' unless the parent's own row is, so this fixture is what makes
// the status assertions below mean anything at all.
writeFileSync(
  transcriptOf(busyUuid),
  [
    JSON.stringify({ type: 'user', uuid: 'busy-u1', timestamp: '2026-08-20T10:00:00.000Z', cwd, message: { content: 'In-flight parent' } }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'busy-a1',
      timestamp: '2026-08-20T10:00:30.000Z',
      message: {
        model: 'claude-haiku-4-5-20251001',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Second review of fix commits' } }],
      },
    }),
  ].join('\n') + '\n',
);
// Four children, three of them deliberately quiet: mid-tool-call (the bug), settled, and mid-tool-call past
// the open-turn bound. The fourth is fresh, which the flat window already got right.
const quietWorkingKidPath = writeOpenToolSubagent(subDirOf(busyUuid), 'agent-quiet-working', { description: 'Quiet mid tool call', toolUseId: 'toolu_qw' });
const quietSettledKidPath = writeSubagent(subDirOf(busyUuid), 'agent-quiet-settled', { description: 'Settled child', toolUseId: 'toolu_qs' }, 'settled');
const openStaleKidPath = writeOpenToolSubagent(subDirOf(busyUuid), 'agent-open-stale', { description: 'Abandoned open call', toolUseId: 'toolu_os' });
const openFreshKidPath = writeOpenToolSubagent(subDirOf(busyUuid), 'agent-open-fresh', { description: 'Fresh open call', toolUseId: 'toolu_of' });

// A parent whose OWN turn is over while agents it launched in the background are still out — the
// shape of a real session after "Async agent launched" + end_turn. Each launch differs in exactly the
// way a child's verdict depends on.
const bgParentUuid = 'ffffffff-1111-4222-8333-ffffffffffff';
const bgLines: unknown[] = [
  { type: 'user', uuid: 'bgp-u1', timestamp: '2026-08-20T10:00:00.000Z', cwd, message: { content: 'Review and benchmark in the background' } },
];
const queuedNotification = (taskId: string, toolUseId: string): string =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>`;
const bgSpawn = (id: string, input: Record<string, unknown>, ack: string, n: number): void => {
  bgLines.push(
    { type: 'assistant', uuid: `bgp-a${n}`, timestamp: '2026-08-20T10:00:10.000Z', message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Agent', input }] } },
    { type: 'user', uuid: `bgp-r${n}`, timestamp: '2026-08-20T10:00:11.000Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: ack }] } },
  );
};
// The model wrote the flag as a STRING, and this ack is not the async-launch text, so only the flag
// classifies it.
bgSpawn('toolu_bg_string', { description: 'String flag', run_in_background: 'true' }, 'Agent started.', 1);
// Flagless, the ≥2.1.25x shape: the async-launch ack is the classification.
bgSpawn('toolu_bg_quiet', { description: 'Quiet benchmark' }, 'Async agent launched successfully. agentId: bgquiet (internal ID).', 2);
bgSpawn('toolu_bg_settled', { description: 'Settled review' }, 'Async agent launched successfully. agentId: bgsettled (internal ID).', 3);
bgSpawn('toolu_bg_notified', { description: 'Reported back' }, 'Async agent launched successfully. agentId: bgnotified (internal ID).', 4);
bgSpawn('toolu_bg_stopped', { description: 'Stopped by the parent' }, 'Async agent launched successfully. agentId: bgstopped (internal ID).', 5);
// A FOREGROUND agent: answered in the parent's turn, so it lives inside that turn.
bgSpawn('toolu_fg', { description: 'Foreground helper' }, 'The helper finished: all good.', 6);
// Finished while the parent was busy: the CLI QUEUED its notification, so it reaches the transcript
// only as `queue-operation` enqueue/remove plus an `attachment` — never as a `user` line.
bgSpawn('toolu_bg_queued', { description: 'Queued report' }, 'Async agent launched successfully. agentId: bgqueued (internal ID).', 7);
// A coordinator that REUSES its agents: after the first report it resumes the same agent with
// SendMessage, and each round's report names that round's SendMessage, never the launch.
bgSpawn('toolu_bg_resumed', { description: 'Resumed lane' }, 'Async agent launched successfully. agentId: bgresumed (internal ID).', 8);
bgSpawn('toolu_bg_round', { description: 'Resumed and reported' }, 'Async agent launched successfully. agentId: bground (internal ID).', 9);
bgLines.push(
  { type: 'assistant', uuid: 'bgp-stop', timestamp: '2026-08-20T10:00:20.000Z', message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_taskstop', name: 'TaskStop', input: { task_id: 'bgstopped' } }] } },
  { type: 'user', uuid: 'bgp-stopr', timestamp: '2026-08-20T10:00:21.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_taskstop', content: 'Stopped.' }] } },
  { type: 'user', uuid: 'bgp-n1', timestamp: '2026-08-20T10:00:30.000Z', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<tool-use-id>toolu_bg_notified</tool-use-id>\n<status>completed</status>\n</task-notification>' } },
  { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-08-20T10:00:31.000Z', content: queuedNotification('bgqueued', 'toolu_bg_queued') },
  { type: 'attachment', timestamp: '2026-08-20T10:00:31.000Z', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: queuedNotification('bgqueued', 'toolu_bg_queued') } },
  { type: 'queue-operation', operation: 'remove', timestamp: '2026-08-20T10:00:32.000Z', content: queuedNotification('bgqueued', 'toolu_bg_queued') },
  // The same carrier has no provenance, so a pasted prompt can carry the tag. Naming a running agent
  // is not enough to end it: the task id must be the one that agent's own ack recorded.
  { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-08-20T10:00:33.000Z', content: queuedNotification('not-bgquiet', 'toolu_bg_quiet') },
  { type: 'assistant', uuid: 'bgp-end', timestamp: '2026-08-20T10:00:40.000Z', message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Launched them; I will report back.' }] } },
);
const bgResume = (agent: string, id: string, n: number): unknown[] => [
  { type: 'assistant', uuid: `bgp-sm${n}`, timestamp: '2026-08-20T10:00:34.000Z', message: { model: 'claude-haiku-4-5-20251001', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to: agent, message: 'next task' } }] } },
  { type: 'user', uuid: `bgp-smr${n}`, timestamp: '2026-08-20T10:00:35.000Z', toolUseResult: { success: true, message: `Resuming agent ${agent}`, resumedAgentId: agent, revivedAgentId: agent }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: `{"success":true,"message":"Resuming agent ${agent}"}` }] } },
];
// Before the parent's end_turn, which stays its last record.
bgLines.splice(
  bgLines.length - 1,
  0,
  { type: 'user', uuid: 'bgp-n2', timestamp: '2026-08-20T10:00:33.500Z', origin: { kind: 'task-notification' }, message: { content: queuedNotification('bgresumed', 'toolu_bg_resumed') } },
  { type: 'user', uuid: 'bgp-n3', timestamp: '2026-08-20T10:00:33.600Z', origin: { kind: 'task-notification' }, message: { content: queuedNotification('bground', 'toolu_bg_round') } },
  ...bgResume('bgresumed', 'toolu_sm_resumed', 1),
  ...bgResume('bground', 'toolu_sm_round', 2),
  { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-08-20T10:00:38.000Z', content: queuedNotification('bground', 'toolu_sm_round') },
);
writeFileSync(transcriptOf(bgParentUuid), bgLines.map((line) => JSON.stringify(line)).join('\n') + '\n');
const bgStringPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bg-string', { description: 'String flag', toolUseId: 'toolu_bg_string' }, 'still going');
const bgQuietPath = writeOpenToolSubagent(subDirOf(bgParentUuid), 'agent-bg-quiet', { description: 'Quiet benchmark', toolUseId: 'toolu_bg_quiet' });
const bgSettledPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bg-settled', { description: 'Settled review', toolUseId: 'toolu_bg_settled' }, 'done, waiting to be read');
const bgNotifiedPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bg-notified', { description: 'Reported back', toolUseId: 'toolu_bg_notified' }, 'reported');
const bgStoppedPath = writeOpenToolSubagent(subDirOf(bgParentUuid), 'agent-bg-stopped', { description: 'Stopped by the parent', toolUseId: 'toolu_bg_stopped' });
const fgPath = writeSubagent(subDirOf(bgParentUuid), 'agent-fg', { description: 'Foreground helper', toolUseId: 'toolu_fg' }, 'helped');
const bgQueuedPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bg-queued', { description: 'Queued report', toolUseId: 'toolu_bg_queued', requestShape: 'background' }, 'reported');
// Round one ended on its report; the resume lands in the child as a prompt (the agent id is the file's).
const bgResumedPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bgresumed', { description: 'Resumed lane', toolUseId: 'toolu_bg_resumed', requestShape: 'background' }, 'round one report');
appendFileSync(bgResumedPath, JSON.stringify({ type: 'user', uuid: 'agent-bgresumed-u2', timestamp: '2026-08-20T10:00:35.100Z', message: { content: 'The coordinator sent a message while you were working:\nnext task' } }) + '\n');
const bgRoundPath = writeSubagent(subDirOf(bgParentUuid), 'agent-bground', { description: 'Resumed and reported', toolUseId: 'toolu_bg_round', requestShape: 'background' }, 'round two report');
// Launched where this parent's tail cannot see it (the launch scrolled out under a long continuation):
// only the newer CLIs' meta `requestShape` says it is a background agent.
const bgShapePath = writeSubagent(
  subDirOf(bgParentUuid),
  'agent-bg-shape',
  { description: 'Shape only', toolUseId: 'toolu_bg_shape', requestShape: 'background' },
  'still going',
);
// The parent's terminal is live (an alive pid = this process), so a takeover consults its owner.
mkdirSync(join(configDir, 'sessions'), { recursive: true });
writeFileSync(join(configDir, 'sessions', '9101.json'), JSON.stringify({ sessionId: bgParentUuid, pid: process.pid, cwd }));

// Recency: everything fresh except the cold parent (and its child), which sits 3h back.
const now = Date.now();
const old = new Date(now - 3 * 60 * 60_000);
const quiet = new Date(now - 5 * 60_000); // past the flat 120 s window, inside the 15 min open-turn window
const abandoned = new Date(now - 20 * 60_000); // past both windows
for (const p of [transcriptOf(parentUuid), transcriptOf(bridgeUuid), transcriptOf(plainUuid), transcriptOf(busyUuid), alphaPath, betaPath, wfOwnedPath, noMetaPath, nestedPath, bridgeKidPath, openFreshKidPath]) {
  utimesSync(p, new Date(now), new Date(now));
}
utimesSync(transcriptOf(coldUuid), old, old);
utimesSync(quietWorkingKidPath, quiet, quiet);
utimesSync(quietSettledKidPath, quiet, quiet);
utimesSync(openStaleKidPath, abandoned, abandoned);
utimesSync(coldKidPath, old, old);
for (const p of [transcriptOf(bgParentUuid), bgStringPath, bgNotifiedPath, bgStoppedPath, fgPath, bgShapePath, bgQueuedPath, bgResumedPath, bgRoundPath]) {
  utimesSync(p, new Date(now), new Date(now));
}
utimesSync(bgQuietPath, quiet, quiet);
utimesSync(bgSettledPath, quiet, quiet);

// A fake `claude agents --json` reporting two busy rows: the in-flight parent, and the background-agent
// parent, which the real CLI was observed reporting busy while it sat at its prompt waiting on its agents
// (its transcript's exact end_turn outranks that). Every other parent stays idle, so the fixture is
// clock-independent.
const fakeClaude = join(ROOT, 'fake-claude');
writeFileSync(
  fakeClaude,
  `#!/usr/bin/env bash
if [ "$1" = "agents" ] && [ "$2" = "--json" ]; then
  printf '%s\\n' '[{"sessionId":"${busyUuid}","status":"busy"},{"sessionId":"${bgParentUuid}","status":"busy"}]'
  exit 0
fi
exit 0
`,
);
chmodSync(fakeClaude, 0o755);

process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.COSYNCING_CLAUDE_BIN = fakeClaude;
process.env.COSYNCING_CLAUDE_WRAPPER_DIR = binDir;

const {
  ClaudeAdapter,
  drainClaudeLiveStatusProbes,
  claudeBackgroundAgentsOut,
  collectParentActivity,
  CLAUDE_SUBAGENT_OWNED_REASON,
  CLAUDE_TERMINAL_BUSY_CONFLICT,
  claudeSessionNativeId,
  claudeSubagentNativeId,
  claudeSubagentPathInfo,
  claudeSubagentStatus,
  claudeSubagentTranscripts,
  claudeSubagentTailState,
} = await import('../src/index.ts');

const adapter = new ClaudeAdapter();
const rows = (await adapter.discoverSessions()) as any[];
const byId = new Map<string, any>(rows.map((r) => [r.id, r]));
const parentRow = byId.get(enc(transcriptOf(parentUuid)));
const bridgeRow = byId.get(enc(transcriptOf(bridgeUuid)));
const plainRow = byId.get(enc(transcriptOf(plainUuid)));
const alphaRow = byId.get(enc(alphaPath));
const betaRow = byId.get(enc(betaPath));
const bridgeKidRow = byId.get(enc(bridgeKidPath));
const quietWorkingRow = byId.get(enc(quietWorkingKidPath));
const quietSettledRow = byId.get(enc(quietSettledKidPath));
const openStaleRow = byId.get(enc(openStaleKidPath));
const openFreshRow = byId.get(enc(openFreshKidPath));
const inFlightParentRow = byId.get(enc(transcriptOf(busyUuid)));

// ── 1. lineage ──────────────────────────────────────────────────────────────────────────────────
check('parent transcript is still a normal session row', !!parentRow && parentRow.origin === undefined, `rows=${rows.length}`);
check(
  'a parent WITH children and no bridge identity publishes claude-session:<uuid>',
  parentRow?.nativeId === claudeSessionNativeId(parentUuid),
  String(parentRow?.nativeId),
);
check(
  'a parent with NO subagent tree still publishes no nativeId (none invented store-wide)',
  !!plainRow && plainRow.nativeId === undefined,
  String(plainRow?.nativeId),
);
check(
  "a parent's real bridge identity is never overwritten by the lineage fallback",
  bridgeRow?.nativeId === 'claude-bridge:bridgefixture',
  String(bridgeRow?.nativeId),
);
check('both parent-spawned subagents become rows', !!alphaRow && !!betaRow, `alpha=${!!alphaRow} beta=${!!betaRow}`);
check('child rows carry origin subagent', alphaRow?.origin === 'subagent' && betaRow?.origin === 'subagent', `${alphaRow?.origin}/${betaRow?.origin}`);
check(
  "child parentThreadId equals the parent's PUBLISHED nativeId",
  alphaRow?.parentThreadId === parentRow?.nativeId && betaRow?.parentThreadId === parentRow?.nativeId,
  `${alphaRow?.parentThreadId} vs ${parentRow?.nativeId}`,
);
check(
  'each child carries its OWN nativeId, scoped by the parent uuid (dsh regression)',
  alphaRow?.nativeId === claudeSubagentNativeId(parentUuid, 'agent-alpha') && betaRow?.nativeId === claudeSubagentNativeId(parentUuid, 'agent-beta'),
  `${alphaRow?.nativeId} / ${betaRow?.nativeId}`,
);
check(
  'child and parent native namespaces can never collide',
  alphaRow?.nativeId !== parentRow?.nativeId && !String(alphaRow?.nativeId).startsWith('claude-session:'),
  String(alphaRow?.nativeId),
);
check(
  'a bridged parent lineages its child by the bridge id, not the uuid',
  bridgeKidRow?.parentThreadId === 'claude-bridge:bridgefixture',
  String(bridgeKidRow?.parentThreadId),
);
check('child title prefers the spawn description', alphaRow?.title === 'Audit the roster join', String(alphaRow?.title));
check('child title falls back to the agent type', betaRow?.title === 'code-reviewer', String(betaRow?.title));
check('child inherits the parent workspace', alphaRow?.cwd === cwd, String(alphaRow?.cwd));
check(
  'cold roster child carries the model from its own transcript without requiring attach',
  alphaRow?.model === 'claude-haiku-4-5-20251001'
    && alphaRow?.currentModel?.providerID === 'anthropic'
    && alphaRow?.currentModel?.modelID === 'claude-haiku-4-5-20251001',
  JSON.stringify({ model: alphaRow?.model, currentModel: alphaRow?.currentModel }),
);
check('child rows are idle while the parent has no turn in flight', alphaRow?.status === 'idle', String(alphaRow?.status));
// ── 1b. child status evidence ──────────────────────────────────────────────────────────────────────────
// Without this row being Working the four checks below would pass for a fixture that proved nothing.
check('fixture parent with an unanswered Task tool_use + busy row is Working', inFlightParentRow?.status === 'working', String(inFlightParentRow?.status));
check(
  'quiet child whose OWN last record is an unanswered tool_use is Working (the flat-window bug)',
  quietWorkingRow?.status === 'working',
  String(quietWorkingRow?.status),
);
check(
  'quiet child whose transcript SETTLED stays idle — no fabricated Working that nothing finishes',
  quietSettledRow?.status === 'idle',
  String(quietSettledRow?.status),
);
check(
  'open tool call past the open-turn window is idle (an abandoned child decays on its own)',
  openStaleRow?.status === 'idle',
  String(openStaleRow?.status),
);
check('fresh child under an in-flight parent is Working', openFreshRow?.status === 'working', String(openFreshRow?.status));
check(
  'claudeSubagentTailState: unanswered tool_use reads in-tool-call',
  claudeSubagentTailState(quietWorkingKidPath) === 'in-tool-call',
  String(claudeSubagentTailState(quietWorkingKidPath)),
);
check(
  'claudeSubagentTailState: a final-text tail reads final-text',
  claudeSubagentTailState(quietSettledKidPath) === 'final-text',
  String(claudeSubagentTailState(quietSettledKidPath)),
);

// ── 2. selection ────────────────────────────────────────────────────────────────────────────────
check('a workflow-owned meta (no toolUseId) publishes no row', !byId.has(enc(wfOwnedPath)));
check('a subagent transcript with no meta sidecar publishes no row', !byId.has(enc(noMetaPath)));
check('nested subagents/workflows/<run>/ agents publish no row', !byId.has(enc(nestedPath)));
check(
  'no subagent file is ever published as a top-level session row',
  rows.every((r) => r.origin === 'subagent' || !dec(r.id).includes(`${'/subagents/'}`)),
  rows.filter((r) => r.origin !== 'subagent' && dec(r.id).includes('/subagents/')).map((r) => dec(r.id)).join(','),
);
check(
  'claudeSubagentTranscripts returns exactly the parent-spawned pairs',
  claudeSubagentTranscripts(transcriptOf(parentUuid)).map((t) => t.agent).sort().join(',') === 'agent-alpha,agent-beta',
  claudeSubagentTranscripts(transcriptOf(parentUuid)).map((t) => t.agent).join(','),
);
check('claudeSubagentTranscripts on a childless session costs one failed readdir and returns []', claudeSubagentTranscripts(transcriptOf(plainUuid)).length === 0);

// ── 3. observe-only control ─────────────────────────────────────────────────────────────────────
check('child Drive is unavailable and unsupported', alphaRow?.control?.drive?.state === 'unavailable' && alphaRow?.control?.drive?.supported === false, JSON.stringify(alphaRow?.control?.drive));
check('child Drive names the ownership reason', alphaRow?.control?.drive?.reason === CLAUDE_SUBAGENT_OWNED_REASON, String(alphaRow?.control?.drive?.reason));
check(
  'child terminal sync is unsupported and inactive',
  alphaRow?.control?.terminalSync?.supported === false && alphaRow?.control?.terminalSync?.syncAvailable === false && alphaRow?.control?.terminalSync?.active === false,
  JSON.stringify(alphaRow?.control?.terminalSync),
);
check(
  'child offers NO terminal command (claude --resume agent-<id> is not a conversation)',
  alphaRow?.control?.terminalSync?.command === undefined && alphaRow?.control?.terminalSync?.label === undefined,
  JSON.stringify(alphaRow?.control?.terminalSync),
);
check('child attachMode is observe', alphaRow?.attachMode === 'observe', String(alphaRow?.attachMode));

// ── 4. budget: a parent outside the cutoff is never walked ──────────────────────────────────────
const windowed = (await adapter.discoverSessions({ updatedAfter: now - 60 * 60_000 })) as any[];
const windowedIds = new Set(windowed.map((r) => r.id));
check('cold parent is excluded by the cutoff', !windowedIds.has(enc(transcriptOf(coldUuid))), `rows=${windowed.length}`);
check('a parent outside the cutoff contributes NO child rows (its tree is never walked)', !windowedIds.has(enc(coldKidPath)));
check('a parent inside the cutoff still contributes its children', windowedIds.has(enc(alphaPath)) && windowedIds.has(enc(betaPath)));

// ── 5. containment + attach ─────────────────────────────────────────────────────────────────────
const childConn = (await adapter.attach(alphaRow.id, 'observe')) as any;
check('a child id survives attach realpath containment', !!childConn);
check(
  'attached child reproduces the lineage pair from its path alone',
  childConn.info.origin === 'subagent'
    && childConn.info.nativeId === claudeSubagentNativeId(parentUuid, 'agent-alpha')
    && childConn.info.parentThreadId === parentRow?.nativeId,
  JSON.stringify([childConn.info.origin, childConn.info.nativeId, childConn.info.parentThreadId]),
);
check('attached child keeps the roster title', childConn.info.title === 'Audit the roster join', String(childConn.info.title));
check(
  'attached child keeps the same model identity as its cold roster row',
  childConn.info.model === alphaRow.model
    && childConn.info.currentModel?.providerID === alphaRow.currentModel?.providerID
    && childConn.info.currentModel?.modelID === alphaRow.currentModel?.modelID,
  JSON.stringify({ roster: alphaRow.currentModel, attached: childConn.info.currentModel }),
);
// Attach must reproduce discovery's rule INCLUDING the child's own open-turn probe. It used to pass
// only the mtime, so opening a quiet child that was mid-tool-call flipped it to Idle in Session
// Detail while the roster row beside it still read Working — the disagreement the shared rule exists
// to prevent. Pinned on the attach path because pinning it on discovery alone left this one free.
const quietConn = (await adapter.attach(enc(quietWorkingKidPath), 'observe')) as any;
check(
  'attaching a quiet child mid-tool-call keeps it Working',
  quietConn.info.status === 'working',
  String(quietConn.info.status),
);
check(
  '  and attach agrees with the roster row for that same child',
  quietConn.info.status === byId.get(enc(quietWorkingKidPath))?.status,
  JSON.stringify({ attach: quietConn.info.status, roster: byId.get(enc(quietWorkingKidPath))?.status }),
);
check('attached child control is observe-only', childConn.info.control?.drive?.supported === false && childConn.info.control?.terminalSync?.supported === false, JSON.stringify(childConn.info.control?.drive));
const history = (await childConn.getHistory()) as any[];
check(
  'the child connection replays the CHILD transcript, not the parent',
  JSON.stringify(history).includes('alpha finished') && !JSON.stringify(history).includes('Roster subagent parent'),
  `frames=${history.length}`,
);
await childConn.close();

let resumeErr = '';
try {
  await adapter.attach(alphaRow.id, 'resume');
} catch (e) {
  resumeErr = String((e as Error).message ?? e);
}
check('a driving attach on a child is refused', resumeErr.includes('Observe-only') && resumeErr.includes(CLAUDE_SUBAGENT_OWNED_REASON), resumeErr);

let outsideErr = '';
try {
  await adapter.attach(enc('/etc/passwd'), 'observe');
} catch (e) {
  outsideErr = String((e as Error).message ?? e);
}
check('containment still refuses a path outside every projects root', outsideErr.includes('outside the known projects roots'), outsideErr);

// ── 6. path parser + status rule ────────────────────────────────────────────────────────────────
const alphaInfo = claudeSubagentPathInfo(alphaPath);
check(
  'claudeSubagentPathInfo parses a direct subagent path back to its parent',
  alphaInfo?.parentUuid === parentUuid && alphaInfo?.agent === 'agent-alpha' && alphaInfo?.parentTranscript === transcriptOf(parentUuid),
  JSON.stringify(alphaInfo),
);
const nestedInfo = claudeSubagentPathInfo(nestedPath);
check(
  'claudeSubagentPathInfo also recognizes the nested workflow form (so a crafted id lands observe-only)',
  nestedInfo?.parentUuid === parentUuid && nestedInfo?.agent === 'agent-nested' && nestedInfo?.workflowRun === 'wf_run1',
  JSON.stringify(nestedInfo),
);
check('claudeSubagentPathInfo returns undefined for a normal session transcript', claudeSubagentPathInfo(transcriptOf(parentUuid)) === undefined);
check('claudeSubagentStatus: parent working + fresh child → working', claudeSubagentStatus('working', { mtimeMs: now - 1_000 }, now) === 'working');
check('claudeSubagentStatus: parent working + no child mtime → idle', claudeSubagentStatus('working', {}, now) === 'idle');
check(
  'claudeSubagentStatus: quiet child mid-tool-call → working',
  claudeSubagentStatus('working', { mtimeMs: now - 10 * 60_000, openTurn: () => 'in-tool-call' }, now) === 'working',
);
check(
  'claudeSubagentStatus: quiet child with a settled tail → idle',
  claudeSubagentStatus('working', { mtimeMs: now - 10 * 60_000, openTurn: () => 'final-text' }, now) === 'idle',
);
check(
  'claudeSubagentStatus: quiet child with no probe offered → idle',
  claudeSubagentStatus('working', { mtimeMs: now - 10 * 60_000 }, now) === 'idle',
);
check(
  'claudeSubagentStatus: open tool call past the window → idle',
  claudeSubagentStatus('working', { mtimeMs: now - 16 * 60_000, openTurn: () => 'in-tool-call' }, now) === 'idle',
);
let probeCalls = 0;
const countingProbe = (): 'in-tool-call' => {
  probeCalls += 1;
  return 'in-tool-call';
};
claudeSubagentStatus('idle', { mtimeMs: now, openTurn: countingProbe }, now); // parent gate
claudeSubagentStatus('working', { mtimeMs: now - 1_000, openTurn: countingProbe }, now); // freshness wins
claudeSubagentStatus('working', { mtimeMs: now - 20 * 60_000, openTurn: countingProbe }, now); // past the bound
check('claudeSubagentStatus never probes where the answer cannot change', probeCalls === 0, `probes=${probeCalls}`);
check('claudeSubagentStatus: parent idle → idle whatever the child mtime', claudeSubagentStatus('idle', { mtimeMs: now }, now) === 'idle');
check('claudeSubagentStatus: no parent evidence → idle', claudeSubagentStatus(undefined, { mtimeMs: now }, now) === 'idle');
check(
  'claudeSubagentStatus: a pending background child outlives its parent\'s turn',
  claudeSubagentStatus('idle', { mtimeMs: now - 1_000, background: 'pending' }, now) === 'working'
    && claudeSubagentStatus(undefined, { mtimeMs: now - 1_000, background: 'pending' }, now) === 'working',
);
check(
  'claudeSubagentStatus: a pending background child still answers to its own transcript',
  claudeSubagentStatus('idle', { mtimeMs: now - 10 * 60_000, openTurn: () => 'in-tool-call', background: 'pending' }, now) === 'working'
    && claudeSubagentStatus('idle', { mtimeMs: now - 10 * 60_000, openTurn: () => 'final-text', background: 'pending' }, now) === 'idle'
    && claudeSubagentStatus('idle', { mtimeMs: now - 16 * 60_000, openTurn: () => 'in-tool-call', background: 'pending' }, now) === 'idle',
);
check(
  'claudeSubagentStatus: a background child its parent heard back from is idle however fresh',
  claudeSubagentStatus('working', { mtimeMs: now, background: 'ended' }, now) === 'idle'
    && claudeSubagentStatus('idle', { mtimeMs: now, background: 'ended' }, now) === 'idle',
);
claudeSubagentStatus('idle', { mtimeMs: now - 10 * 60_000, openTurn: countingProbe, background: 'ended' }, now);
check('claudeSubagentStatus never probes a child whose lifetime is over', probeCalls === 0, `probes=${probeCalls}`);

{
  // A queued carrier may only end a BACKGROUND launch. A foreground agent's result can name its own
  // agent id too, so the ack binding alone would let a pasted notification end it.
  const background = new Set<string>();
  const notified = new Set<string>();
  const extra = { killedAgentIds: new Set<string>(), agentIdToToolUseId: new Map<string, string>(), stopRequests: new Map<string, string>() };
  for (const ln of [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_fgq', name: 'Agent', input: { description: 'Foreground' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fgq', content: 'All good. agentId: fgq (use SendMessage to continue)' }] } },
    { type: 'queue-operation', operation: 'enqueue', content: queuedNotification('fgq', 'toolu_fgq') },
  ]) collectParentActivity(ln, new Set(), background, notified, new Map(), extra);
  check('a queued notification cannot end a foreground agent, even under its own agent id', !notified.has('toolu_fgq') && !background.has('toolu_fgq'), JSON.stringify([...notified]));
}

{
  // An agent id belongs to the launch that minted it. A later tool result that merely quotes the id —
  // a grep over transcripts, a SendMessage reply — must not take it over, or the agent's own queued
  // notification would no longer find its launch and the child would read Working for 30 minutes.
  const background = new Set<string>();
  const notified = new Set<string>();
  const extra = { killedAgentIds: new Set<string>(), agentIdToToolUseId: new Map<string, string>(), stopRequests: new Map<string, string>() };
  for (const ln of [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_own', name: 'Agent', input: { description: 'Own', run_in_background: true } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_own', content: 'Async agent launched successfully. agentId: ownagent (internal ID).' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_grep', name: 'Bash', input: { command: 'grep agentId *.jsonl' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_grep', content: 'x.jsonl: agentId: ownagent (internal ID).' }] } },
    { type: 'queue-operation', operation: 'enqueue', content: queuedNotification('ownagent', 'toolu_own') },
  ]) collectParentActivity(ln, new Set(), background, notified, new Map(), extra);
  check('a later tool result quoting an agent id does not take it from its launch',
    extra.agentIdToToolUseId.get('ownagent') === 'toolu_own' && notified.has('toolu_own'),
    JSON.stringify({ map: [...extra.agentIdToToolUseId], notified: [...notified] }));
}

// ── 7. background agents outlive their parent's turn ────────────────────────────────────────────
// The parent ended its turn after launching them; its own row says so. The work shows on the children.
const bgParentRow = byId.get(enc(transcriptOf(bgParentUuid)));
const bgStatus = (path: string): string | undefined => byId.get(enc(path))?.status;
check(
  'a parent whose turn ended after launching background agents reads idle on its own row',
  bgParentRow?.status === 'idle',
  `status=${bgParentRow?.status}`,
);
check(
  '  every one of its agents is still a child of that row',
  [bgStringPath, bgQuietPath, bgSettledPath, bgNotifiedPath, bgStoppedPath, fgPath, bgShapePath, bgQueuedPath, bgResumedPath, bgRoundPath].every(
    (path) => byId.get(enc(path))?.parentThreadId === bgParentRow?.nativeId,
  ),
);
check('a background agent launched with a STRING flag reads working while it writes', bgStatus(bgStringPath) === 'working', `status=${bgStatus(bgStringPath)}`);
check('a flagless background agent quiet mid-tool-call reads working', bgStatus(bgQuietPath) === 'working', `status=${bgStatus(bgQuietPath)}`);
check('a background agent known only by its meta requestShape reads working', bgStatus(bgShapePath) === 'working', `status=${bgStatus(bgShapePath)}`);
check('a background agent whose last record settled decays to idle', bgStatus(bgSettledPath) === 'idle', `status=${bgStatus(bgSettledPath)}`);
check('a background agent the parent was notified about is idle however fresh', bgStatus(bgNotifiedPath) === 'idle', `status=${bgStatus(bgNotifiedPath)}`);
check('a background agent the parent stopped is idle however open', bgStatus(bgStoppedPath) === 'idle', `status=${bgStatus(bgStoppedPath)}`);
check('a FOREGROUND agent does not outlive its parent\'s turn', bgStatus(fgPath) === 'idle', `status=${bgStatus(fgPath)}`);
check('a background agent whose notification was only QUEUED is idle however fresh', bgStatus(bgQueuedPath) === 'idle', `status=${bgStatus(bgQueuedPath)}`);
check('  while a queued notification that names a running agent under the wrong task id ends nothing', bgStatus(bgQuietPath) === 'working', `status=${bgStatus(bgQuietPath)}`);
check('a background agent the parent RESUMED after its report reads working again', bgStatus(bgResumedPath) === 'working', `status=${bgStatus(bgResumedPath)}`);
check('  its resume prompt reopens its tail', claudeSubagentTailState(bgResumedPath) === 'idle', `tail=${claudeSubagentTailState(bgResumedPath)}`);
check('a resumed agent whose round reported back (queued) is idle however fresh', bgStatus(bgRoundPath) === 'idle', `status=${bgStatus(bgRoundPath)}`);
const bgQuietConn = await adapter.attach(enc(bgQuietPath), 'observe');
check('attaching a working background agent agrees with its roster row', bgQuietConn.info.status === 'working', `status=${bgQuietConn.info.status}`);
await bgQuietConn.close();
check('the session is still busy for a takeover while its agents are out', claudeBackgroundAgentsOut(transcriptOf(bgParentUuid), Date.now()));
let bgTakeover: any;
try {
  const conn = await adapter.attach(enc(transcriptOf(bgParentUuid)), 'resume');
  await conn.close();
} catch (e) {
  bgTakeover = e;
}
check(
  '  so a takeover of its live terminal is refused, and says the agents are why',
  bgTakeover?.name === 'OwnershipConflictError'
    && bgTakeover?.conflict === CLAUDE_TERMINAL_BUSY_CONFLICT
    && /background agents/i.test(String(bgTakeover?.message)),
  String(bgTakeover),
);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
// Every suite that calls `discoverSessions()` and then `process.exit()` opens the
// same window: a background `agents --json` refresh still running when the
// process dies leaves an orphaned child behind. `14645766` closed it in one
// suite of four; these are the other three.
await drainClaudeLiveStatusProbes();
rmSync(ROOT, { recursive: true, force: true }); // this invocation's root only
process.exit(failed ? 1 : 0);
