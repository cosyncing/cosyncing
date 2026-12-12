/**
 * Drive: every write is the host's own contract, or it refuses.
 *
 * The properties asserted here are each a way a driven session loses the user's
 * words or lies about what happened:
 *
 *  1. Attaching costs NOTHING. The child spawns on the first prompt, never on
 *     attach, because every `agy` invocation pays a full workspace init.
 *  2. The invocation contract is exact — and `--print` is NEVER passed. On
 *     ≤1.1.17 it swallows the next flag as its prompt; on 1.1.18+ it is an error.
 *  3. An accepted prompt is DURABLE before the child admits it, and survives a
 *     `getHistory()` replay — otherwise a page refresh deletes what the user typed.
 *  4. The delivering transcript line CLAIMS that row's key instead of minting a
 *     second one, and a byte fence stops a line written before the send from
 *     claiming it — repeated prompts ("continue", "yes") recur verbatim.
 *  5. A send against a dead child REJECTS before touching run state.
 *  6. Demotion keeps accepted prompts; only close() drops them.
 *  7. A turn whose stream closes with no `result` SURFACES — that is the measured
 *     exit-0 trap, and a silent version of it hangs forever.
 *  8. Turn outcome is read from `result`, never from an exit code.
 *
 * Sections 23–35 are the Drive over `agy acp` (agy 1.5.27+): the same properties on
 * that transport, plus what only it has (approvals, Stop, attachments, Create).
 *
 * The real `agy` is never spawned: the child is a scripted fake that speaks the
 * measured wire and records its argv and stdin (stream-json) or every frame (`agy acp`).
 *
 *   bun run packages/typescript/adapters/antigravity/test/test-agy-drive.ts   (exit 0 = all pass)
 */
export {};
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentMessage, FileInput, SessionInfo } from '@cosyncing/adapter-api';
import { PRODUCT_IDENTITY, SessionCreateTemporarilyUnavailableError } from '@cosyncing/adapter-api';
import {
  AGY_ACP_DRIVE_MIN_VERSION,
  AGY_ACP_NETWORK_FAILURE,
  AGY_ACP_TURN_FAILURE_PREFIX,
  AGY_CANCELED_STATUS,
  AGY_MAX_STEP_TEXT_BYTES,
  AGY_PROVIDER_ID,
  AGY_STEP_TRUNCATION_NOTE,
  AgyAcpDriveConnection,
  AgyAdapter,
  AgyDriveConnection,
  AgyLineFramer,
  agyCommandState,
  agyDriveArgs,
  agyStepKey,
  agyStepStatusForState,
  isTerminalStreamState,
  truncateToUtf8Bytes,
  type AgyTrace,
} from '../src/index.ts';
import { buildAgyFixtureTree, FIXTURE, jsonl, writeFakeAgyBinary, type AgyFakeScript } from './fixtures/tree.ts';
import {
  loadAgyAcpCapture,
  writeFakeAgyAcpBinary,
  type AgyAcpCapturedTurn,
  type AgyAcpFakeBinary,
  type AgyAcpFakeScript,
  type AgyAcpTurnAction,
} from './fixtures/acp-fake.ts';

/** Verbatim agy 1.5.16/1.5.18 output on modes (AG-4) — see `_provenance` in the file. */
const MODES_1_5_16 = await Bun.file(new URL('./fixtures/agy-1.5.16-modes.json', import.meta.url)).json() as {
  versionStdout: string;
  stderr: { modeDefaultRefused: string; modeAutoUnavailable: string };
  signedIn: {
    versionStdout: Record<'1.5.16' | '1.5.18', string>;
    /** `agy models` stdout, `id<TAB>name` per line. */
    modelsStdout: string;
    launches: Record<'settingsAuto', { args: string[]; stderr: string }>;
    /** One `init` line, verbatim but for `<conversation>` and `<workspace>`. */
    init: string;
  };
};

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const CONVERSATION = FIXTURE.conversationIds.withTranscript;

/** Poll until `predicate` holds. Test synchronization, not production polling. */
async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/**
 * Wait until the transcript tail has consumed every byte now in the file. The honest barrier for "nothing more
 * arrived": rows are emitted while a chunk is processed, so once the offset reaches the file's size no further row
 * can come from what was written. A fixed sleep guessed how long the drain takes and was wrong on a loaded machine.
 */
async function tailed(h: { connection: unknown; transcriptPath: string }): Promise<void> {
  const reached = await waitFor(
    () => (h.connection as { offset: number }).offset >= statSync(h.transcriptPath).size,
  );
  if (!reached) throw new Error('the transcript tail never consumed the file');
}

/**
 * A LONE surrogate — a high one with no low after it, or a low one with no high
 * before it. Matching the bare range `[\uD800-\uDFFF]` would be wrong: a correct
 * emoji is a surrogate PAIR and both of its halves live in that range, so the
 * naive test flags every valid emoji as damaged.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Round-tripping through UTF-8 is the real proof: a lone surrogate comes back as U+FFFD. */
function isValidUtf8(text: string): boolean {
  return Buffer.from(text, 'utf8').toString('utf8') === text && !LONE_SURROGATE.test(text);
}

/** A transcript `USER_INPUT` line, wrapped exactly the way agy writes one. */
function userInputStep(stepIndex: number, text: string): Record<string, unknown> {
  return {
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${new Date().toISOString()}.\n</ADDITIONAL_METADATA>`,
  };
}

const RESULT_OK = {
  conversation_id: CONVERSATION,
  status: 'SUCCESS',
  response: 'ok',
  duration_seconds: 1.2,
  num_turns: 1,
  usage: { input: 120, output: 30, thinking: 7, cache_read: 64 },
};

const INIT_EVENT = {
  init: {},
  conversation_id: CONVERSATION,
  model: 'gemini-3.5-flash-low',
  cwd: '/fixture/demo-project',
  permission_mode: 'request-review',
  tools: ['run_command', 'view_file'],
};

interface Harness {
  connection: AgyDriveConnection;
  messages: AgentMessage[];
  users(): Array<{ key?: string; text: string; queued?: boolean }>;
  /** Structured degradations. A bounded reader that drops data must SAY it dropped data. */
  traces: AgyTrace[];
  statuses(): string[];
  errors(): string[];
  transcriptPath: string;
  fake: ReturnType<typeof writeFakeAgyBinary>;
  cleanup(): void;
}

function newDrive(
  script: AgyFakeScript,
  options: { transcriptSteps?: number; noSubscribe?: boolean; tailReadMaxBytes?: number; mode?: string } = {},
): Harness {
  const tree = buildAgyFixtureTree({
    transcriptSteps: options.transcriptSteps ?? 3,
    withoutSettlement: true,
  });
  const fake = writeFakeAgyBinary(join(tree.dir, 'bin'), script);
  const info: SessionInfo = {
    id: CONVERSATION,
    nativeId: CONVERSATION,
    tool: 'agy',
    title: 'Demo Project Review',
    status: 'idle',
    attachMode: 'resume',
  };
  const traces: AgyTrace[] = [];
  const connection = new AgyDriveConnection({
    roots: tree.roots,
    conversationId: CONVERSATION,
    info,
    binary: fake.path,
    trace: (trace) => traces.push(trace),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.tailReadMaxBytes !== undefined ? { tailReadMaxBytes: options.tailReadMaxBytes } : {}),
  });
  const messages: AgentMessage[] = [];
  // Subscribing is what starts the transcript tail, so a harness WITHOUT a
  // subscriber exercises the replay-only path — the one where a delivered prompt
  // is first seen by `getHistory()` rather than by the tail.
  if (!options.noSubscribe) connection.subscribe((message) => messages.push(message));
  return {
    connection,
    messages,
    traces,
    users: () => messages.filter((m) => m.type === 'user-message') as never,
    statuses: () => messages.filter((m) => m.type === 'status').map((m) => (m as { status: string }).status),
    errors: () => messages.filter((m) => m.type === 'error').map((m) => (m as { message: string }).message),
    transcriptPath: tree.transcriptPath,
    fake,
    cleanup: () => {
      void connection.close();
      tree.cleanup();
    },
  };
}

// ── 1. The invocation contract ──────────────────────────────────────────────
{
  const args = agyDriveArgs(CONVERSATION, { model: 'gemini-3.5-flash-low', mode: 'plan' });
  check('the child is never given --print', !args.includes('--print') && !args.includes('--prompt'), args.join(' '));
  check('the conversation is resumed in place',
    args[0] === '--conversation' && args[1] === CONVERSATION, args.join(' '));
  check('both stream-json formats are set',
    args.includes('--output-format=stream-json') && args.includes('--input-format=stream-json'), args.join(' '));
  check('model and mode ride as separate argv entries (never fused onto --print)',
    args.includes('--model') && args[args.indexOf('--model') + 1] === 'gemini-3.5-flash-low'
      && args.includes('--mode') && args[args.indexOf('--mode') + 1] === 'plan',
    args.join(' '));
  const bare = agyDriveArgs(undefined);
  check('a new session omits --conversation and adopts the id from init',
    !bare.includes('--conversation') && bare.includes('--input-format=stream-json'), bare.join(' '));
}

// ── 3. The minted pending row (Q7) ──────────────────────────────────────────
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'first prompt' });

    const minted = h.users().find((row) => row.text === 'first prompt');
    check('the prompt gets a row IMMEDIATELY, before the child admits it', !!minted, JSON.stringify(minted));
    check('the row is keyed in the adapter-minted namespace',
      !!minted?.key?.startsWith('queued:agy:'), String(minted?.key));
    check('a first prompt on an idle session is NOT flagged queued',
      minted?.queued === undefined, JSON.stringify(minted));

    // A page refresh is exactly this: attach, replay getHistory(), and nothing else.
    const replay = await h.connection.getHistory();
    const replayed = replay.filter((m) => m.type === 'user-message' && (m as { text: string }).text === 'first prompt');
    check('the pending row SURVIVES a getHistory() replay (a refresh keeps the words)',
      replayed.length === 1, `${replayed.length} rows`);
    check('the replayed row keeps the SAME key it was minted under',
      (replayed[0] as { key?: string }).key === minted?.key, String((replayed[0] as { key?: string }).key));
    // Replayed, it is undelivered whatever the session was doing when it was sent. Unqueued, it
    // counted toward the cursor a client resumes from, so the first step written before its
    // delivering line broke that cursor.
    check('the replayed row is flagged queued: it has not been delivered yet',
      (replayed[0] as { queued?: boolean }).queued === true, JSON.stringify(replayed[0]));

    // A second prompt while the turn is still running is the queued case.
    await h.connection.sendPrompt({ text: 'second prompt' });
    const second = h.users().find((row) => row.text === 'second prompt');
    check('a prompt sent during a live turn is flagged queued', second?.queued === true, JSON.stringify(second));
  } finally {
    h.cleanup();
  }
}

// ── 4. The delivering line claims the key; the byte fence holds ─────────────
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'continue' });
    const minted = h.users().find((row) => row.text === 'continue')!;
    const before = h.users().length;

    // agy writes the delivering line itself, AFTER our send.
    appendFileSync(h.transcriptPath, jsonl([userInputStep(50, 'continue')]));
    await waitFor(() => h.users().length > before);
    await tailed(h);

    const delivered = h.users().filter((row) => row.text === 'continue');
    check('the delivering transcript line does NOT mint a second row',
      delivered.length === 2, `${delivered.length} rows for one prompt`);
    check('the delivering line CLAIMS the minted key, so the queued bubble clears in place',
      delivered[1]!.key === minted.key, `${String(delivered[1]!.key)} vs ${String(minted.key)}`);
    check('the delivered row is no longer flagged queued', delivered[1]!.queued === undefined);

    // Once claimed, the row is durable upstream — the replay must stop re-adding ours.
    const replay = await h.connection.getHistory();
    const replayedContinues = replay.filter(
      (m) => m.type === 'user-message' && (m as { text: string }).text === 'continue',
    );
    check('after delivery the replay carries the transcript row ONCE, not the pending row too',
      replayedContinues.length === 1, `${replayedContinues.length} rows`);
    check('the replayed row still carries the minted key (one identity across the transition)',
      (replayedContinues[0] as { key?: string }).key === minted.key,
      String((replayedContinues[0] as { key?: string }).key));
  } finally {
    h.cleanup();
  }
}

// ── 5. A repeated prompt cannot claim a line written BEFORE its send ────────
{
  // The transcript ALREADY contains "yes" before the connection ever sends one.
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    appendFileSync(h.transcriptPath, jsonl([userInputStep(60, 'yes')]));
    await h.connection.getHistory();
    const sizeBeforeSend = statSync(h.transcriptPath).size;

    await h.connection.sendPrompt({ text: 'yes' });
    const minted = h.users().find((row) => row.text === 'yes' && row.key?.startsWith('queued:agy:'))!;
    check('the send minted its own row even though an identical line already existed', !!minted, String(minted?.key));

    // Re-read history. The replay walks the OLD "yes" line, which sits at a byte
    // offset BELOW the fence — it must not be able to claim the pending key.
    //
    // The discriminator is the KEY the old line ends up with, not its `queued`
    // flag: an unqueued pending row and a delivered transcript row both lack the
    // flag, so keying the assertion on it would pass for the wrong reason.
    const replay = await h.connection.getHistory();
    const yesRows = replay.filter((m) => m.type === 'user-message' && (m as { text: string }).text === 'yes') as
      Array<{ key?: string; queued?: boolean }>;
    const oldLineKey = `agy:${CONVERSATION}:60`;
    check('the replay carries exactly two "yes" rows: the old transcript line and our pending one',
      yesRows.length === 2, JSON.stringify(yesRows.map((r) => r.key)));
    check('an identical line written BEFORE the send keeps its OWN step key',
      yesRows.some((row) => row.key === oldLineKey), JSON.stringify(yesRows.map((r) => r.key)));
    check('an identical line written BEFORE the send cannot claim the pending key',
      !yesRows.some((row) => row.key === minted.key && row.key === oldLineKey)
        && yesRows.filter((row) => row.key === minted.key).length === 1,
      JSON.stringify(yesRows.map((r) => r.key)));
    check('the pending row is still replayed, still waiting for its own delivery',
      yesRows.some((row) => row.key === minted.key),
      JSON.stringify(yesRows.map((r) => ({ k: r.key, q: r.queued }))));
    check('the fence was taken at the transcript size at send time', sizeBeforeSend > 0, String(sizeBeforeSend));

    // Now the REAL delivery lands, after the fence.
    const before = h.users().length;
    appendFileSync(h.transcriptPath, jsonl([userInputStep(61, 'yes')]));
    await waitFor(() => h.users().length > before);
    await tailed(h);
    const claimed = h.users().filter((row) => row.text === 'yes' && row.key === minted.key);
    check('the line written AFTER the send does claim it', claimed.length >= 1, `${claimed.length}`);
  } finally {
    h.cleanup();
  }
}

// ── 6. A send against a dead child rejects BEFORE run state ─────────────────
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    // Point the connection at a binary that cannot spawn.
    (h.connection as unknown as { binary: string }).binary = join('/nonexistent', 'agy-does-not-exist');
    const before = h.messages.length;

    let rejected = false;
    let message = '';
    try {
      await h.connection.sendPrompt({ type: undefined, text: 'this must not vanish' } as never);
    } catch (error) {
      rejected = true;
      message = String(error);
    }
    check('a send with no launchable child REJECTS rather than silently dropping the prompt', rejected, message);

    const after = h.messages.slice(before);
    check('it did not publish a running turn',
      !after.some((m) => m.type === 'status' && (m as { status: string }).status === 'running'),
      after.map((m) => m.type).join(','));
    check('it minted no pending row for a prompt that was never written',
      !after.some((m) => m.type === 'user-message' && (m as { text: string }).text === 'this must not vanish'),
      after.map((m) => m.type).join(','));
  } finally {
    h.cleanup();
  }
}

// ── 7. Foreign write self-demotes, keeps prompts, keeps the tail ────────────
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'ours' });
    const minted = h.users().find((row) => row.text === 'ours')!;
    check('the connection starts out driving', h.connection.driving === true);

    const before = h.messages.length;
    // A prompt WE never sent appears: a terminal took the conversation.
    appendFileSync(h.transcriptPath, jsonl([userInputStep(70, 'typed in a terminal')]));
    await waitFor(() => h.connection.driving === false);
    await tailed(h);

    check('a USER_EXPLICIT line we did not submit self-demotes the connection',
      h.connection.driving === false);
    const after = h.messages.slice(before);
    check('the demotion broadcasts the new posture to every subscriber',
      after.some((m) => m.type === 'metadata-update'
        && (m as { key: string }).key === 'sessionInfo'
        && JSON.stringify((m as { value: unknown }).value).includes('observing')),
      after.filter((m) => m.type === 'metadata-update').map((m) => JSON.stringify(m)).join(','));
    check('the demotion says so in words', after.some((m) => m.type === 'notice'));

    // The tail must keep running: the session is still watchable.
    const usersBefore = h.users().length;
    appendFileSync(h.transcriptPath, jsonl([{
      step_index: 71, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-08-25T10:00:00Z', content: 'still following along',
    }]));
    await waitFor(() => h.messages.some((m) => m.type === 'model-output'
      && String((m as { text?: string }).text).includes('still following along')));
    check('demotion does NOT kill the transcript tail',
      h.messages.some((m) => m.type === 'model-output'
        && String((m as { text?: string }).text).includes('still following along')),
      `users ${usersBefore}`);

    // Reflection §6: demotion keeps the accepted prompts.
    const replay = await h.connection.getHistory();
    check('demotion KEEPS the accepted prompts (they were already written to stdin)',
      replay.some((m) => m.type === 'user-message' && (m as { key?: string }).key === minted.key),
      JSON.stringify(replay.filter((m) => m.type === 'user-message').map((m) => (m as { key?: string }).key)));

    let sendRefused = false;
    try {
      await h.connection.sendPrompt({ text: 'after demotion' });
    } catch {
      sendRefused = true;
    }
    check('a demoted connection refuses to write', sendRefused);

    // Only close() drops them.
    await h.connection.close();
    const afterClose = await h.connection.getHistory();
    check('only close() drops the pending rows',
      !afterClose.some((m) => m.type === 'user-message' && (m as { key?: string }).key === minted.key));
  } finally {
    h.cleanup();
  }
}

// ── 7b. A transcript rewritten under the drive demotes it at once ───────────
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'ours' });
    appendFileSync(h.transcriptPath, jsonl([userInputStep(70, 'ours')]));
    await tailed(h);
    check('our own delivered prompt leaves the drive driving', h.connection.driving === true);

    const before = h.messages.length;
    // Another program rewrites a line already read, keeping the file the same size.
    const original = readFileSync(h.transcriptPath, 'utf8');
    const rewritten = original.replace('ours', 'OURS');
    writeFileSync(h.transcriptPath, rewritten);
    await waitFor(() => h.connection.driving === false);
    check('an in-place rewrite of read bytes demotes the drive at once', h.connection.driving === false);
    const after = h.messages.slice(before);
    check('the demotion broadcasts the observing posture',
      after.some((m) => m.type === 'metadata-update' && JSON.stringify((m as { value: unknown }).value).includes('observing')));
    const resets = after.filter((m) => m.type === 'history-reset');
    check('the view reloads once, saying why', resets.length === 1
      && String((resets[0] as { notice?: string }).notice).includes('changed outside the app'),
      JSON.stringify(resets));
    check('no second notice beside the reload\'s', !after.some((m) => m.type === 'notice'),
      after.filter((m) => m.type === 'notice').map((m) => JSON.stringify(m)).join(','));
    check('the rewrite is named in the trace',
      h.traces.some((trace) => trace.op === 'drive-demoted' && trace.detail.includes('changed outside the app')));
    let refused = false;
    try {
      await h.connection.sendPrompt({ text: 'after the rewrite' });
    } catch {
      refused = true;
    }
    check('the next prompt is refused before the child', refused);
  } finally {
    h.cleanup();
  }
}

// ── 9. result drives the outcome; usage becomes token-count ─────────────────
{
  const h = newDrive({
    init: INIT_EVENT,
    turns: [[
      { step_update: {}, conversation_id: CONVERSATION, step_index: 40, state: 'STEP_RUNNING', step_type: 'agent_response', text_delta: 'partial ' },
      { step_update: {}, conversation_id: CONVERSATION, step_index: 40, state: 'STEP_DONE', step_type: 'agent_response', text_delta: 'answer', usage: { input: 5, output: 2 } },
      RESULT_OK,
    ]],
  });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'go' });
    await waitFor(() => h.messages.some((m) => m.type === 'token-count'));

    const output = h.messages.find((m) => m.type === 'model-output' && String((m as { text?: string }).text).includes('partial answer'));
    check('step_update deltas accumulate into ONE model-output row', !!output,
      JSON.stringify(h.messages.filter((m) => m.type === 'model-output')));
    check('the live step is keyed by the SAME agyStepKey the replay would use',
      String((output as { key?: string })?.key).startsWith(`agy:${CONVERSATION}:40`),
      String((output as { key?: string })?.key));

    const tokens = h.messages.find((m) => m.type === 'token-count') as
      { input?: number; output?: number; cacheRead?: number } | undefined;
    check('the result usage becomes a token-count', !!tokens, JSON.stringify(tokens));
    check('input/output/cache_read map onto the contract fields',
      tokens?.input === 120 && tokens.output === 30 && tokens.cacheRead === 64, JSON.stringify(tokens));
    check('the unmapped `thinking` bucket is NOT silently folded into output',
      tokens?.output === 30, JSON.stringify(tokens));

    check('the turn ends idle after its result',
      await waitFor(() => {
        const statuses = h.messages.filter((m) => m.type === 'status');
        return statuses.length >= 2 && (statuses[statuses.length - 1] as { status: string }).status === 'idle';
      }),
      h.messages.filter((m) => m.type === 'status').map((m) => (m as { status: string }).status).join(','));
    check('a SUCCESS result raises no error', !h.messages.some((m) => m.type === 'error'),
      h.messages.filter((m) => m.type === 'error').map((m) => JSON.stringify(m)).join(','));
  } finally {
    h.cleanup();
  }
}

// ── 11. init re-derives the MODEL; the mode comes from the launch ───────────
//
// TWO AXES, and `init` answers the wrong one. `--mode` takes `default`,
// `accept-edits` or `plan`; `init.permission_mode` reports `request-review`
// under ALL THREE and under no `--mode` at all (MEASURED 2026-08-25, 1.1.20) —
// it is the auto-approval policy, which has no flag. So the model IS re-derived
// from the live child and the mode is NOT: `currentMode` is the posture this
// connection launched with, because nothing else knows it.
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] }, { mode: 'plan' });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'go' });
    await waitFor(() => h.messages.some((m) => m.type === 'metadata-update'));

    check('the live init re-derives the model rather than trusting what attach decided',
      h.connection.info.currentModel?.modelID === 'gemini-3.5-flash-low',
      JSON.stringify(h.connection.info.currentModel));
    check('the mode published is the one we LAUNCHED with, not the one init reported',
      h.connection.info.currentMode === 'plan',
      JSON.stringify({ currentMode: h.connection.info.currentMode, initReported: INIT_EVENT.permission_mode }));
    check('the contract field is `currentMode`; `permissionMode` never appears on info',
      !('permissionMode' in h.connection.info));
    check('init reporting a different value is TRACED rather than silently ignored',
      h.traces.some((trace) => trace.op === 'drive-init-permission-mode-ignored'),
      h.traces.map((trace) => trace.op).join(','));
    // The LAUNCH mode is on `info` before anyone can subscribe, which is what the
    // attach snapshot carries. A mid-session CHANGE is the case that needs a
    // broadcast, because by then the clients are already watching — and a mode
    // switch is exactly what would otherwise leave every row on the old posture.
    await h.connection.sendPrompt({ text: 'switch posture', permissionMode: 'accept-edits' });
    check('a mid-session mode change is BROADCAST, not merely stored',
      await waitFor(() => h.messages.some((m) => m.type === 'metadata-update'
        && (m as { key: string }).key === 'sessionInfo'
        && JSON.stringify((m as { value: unknown }).value).includes('"currentMode":"accept-edits"'))),
      h.messages.filter((m) => m.type === 'metadata-update').map((m) => JSON.stringify(m)).join(' | '));
    // The child writes its argv on startup, so this is read AFTER the spawn lands
    // rather than immediately after the parent-side broadcast.
    check('the switched-to mode is one agy accepts, and reaches the argv',
      await waitFor(() => (h.fake.argv() ?? []).join(' ').includes('--mode accept-edits')),
      (h.fake.argv() ?? []).join(' '));
    check('the re-derived model is broadcast too',
      h.messages.some((m) => m.type === 'metadata-update'
        && JSON.stringify((m as { value: unknown }).value).includes('gemini-3.5-flash-low')),
      h.messages.filter((m) => m.type === 'metadata-update').map((m) => JSON.stringify(m)).join(' | '));
  } finally {
    h.cleanup();
  }
}

{
  // agy 1.5.16 and 1.5.18 send `init` WITHOUT `model` when no `--model` was passed
  // (MEASURED signed in, 2026-11-27; this is one captured line, scrubbed). `model`
  // is where the Drive re-derived the row's model from the live child. A child
  // launched with `--model` (a model switch from the app) shows that model, with
  // the catalog's label; one launched without it publishes none, and the row keeps
  // the model it had. The fake serves the captured `agy models` list.
  const captured = JSON.parse(MODES_1_5_16.signedIn.init) as Record<string, unknown> & { init: Record<string, unknown> };
  const h = newDrive({
    init: captured,
    defaultTurn: [RESULT_OK],
    version: MODES_1_5_16.signedIn.versionStdout['1.5.16'].trim(),
    models: MODES_1_5_16.signedIn.modelsStdout.split('\n').filter((line) => line.trim()),
  });
  try {
    await h.connection.getHistory();
    await h.connection.listModels();
    const before = JSON.stringify(h.connection.info.currentModel ?? null);
    await h.connection.sendPrompt({ text: 'go' });
    check('the 1.5.16 init is read: its permission_mode is traced, not taken as the mode',
      await waitFor(() => h.traces.some((trace) => trace.op === 'drive-init-permission-mode-ignored'))
        && h.connection.info.currentMode === 'default',
      h.traces.map((trace) => trace.op).join(','));
    check('the captured init carries no model, at either level',
      !('model' in captured) && !('model' in captured.init) && captured.init.permission_mode === 'request-review',
      Object.keys(captured.init).join(','));
    check('launched without --model, the row keeps the model it had and the drive publishes none from init',
      !(h.fake.argv() ?? []).includes('--model')
        && JSON.stringify(h.connection.info.currentModel ?? null) === before
        && !h.messages.some((m) => m.type === 'metadata-update'
          && JSON.stringify((m as { value: unknown }).value).includes('currentModel')),
      `${before} -> ${JSON.stringify(h.connection.info.currentModel ?? null)}`);

    // A model switch from the app: the turn ends, the next prompt names another model.
    await waitFor(() => h.statuses().includes('idle'));
    await h.connection.sendPrompt({
      text: 'switch model',
      model: { providerID: AGY_PROVIDER_ID, modelID: 'gemini-3.8-flash-high' },
    });
    check('the switch relaunches the child with --model',
      await waitFor(() => h.fake.launches() === 2
        && (h.fake.argv() ?? []).join(' ').includes('--model gemini-3.8-flash-high')),
      (h.fake.argv() ?? []).join(' '));
    check('after the model-less init, the row shows the launched model with the catalog\'s label',
      await waitFor(() => h.connection.info.currentModel?.modelID === 'gemini-3.8-flash-high')
        && h.connection.info.currentModel?.label === 'Gemini 3.8 Flash (High)'
        && h.messages.some((m) => m.type === 'metadata-update'
          && JSON.stringify((m as { value: unknown }).value).includes('"modelID":"gemini-3.8-flash-high"')),
      JSON.stringify(h.connection.info.currentModel));
  } finally {
    h.cleanup();
  }
}

// ── 11b. A mode agy would not apply never becomes `currentMode` ─────────────
//
// agy does not apply a `--mode` it does not recognize: it warns and runs in its
// own startup mode (MEASURED 1.5.16, AG-4). So passing one leaves the child in a
// mode the row does not name: the client believes X, the session is Y
// (reflection §11). Such a value is replaced by Default before launch.
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] }, { mode: 'request-review' });
  try {
    check('an off-vocabulary launch mode is refused before it can be advertised; the row names Default',
      h.connection.info.currentMode === 'default',
      JSON.stringify({ currentMode: h.connection.info.currentMode }));
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'go', permissionMode: 'full-access' });
    await waitFor(() => h.fake.launches() === 1);
    const launched = h.fake.argv() ?? [];
    check('a per-turn mode agy does not have launches Default instead, with a trace',
      !launched.includes('--mode') && !launched.includes('full-access')
        && h.traces.some((trace) => trace.op === 'drive-mode-rejected'),
      `${launched.join(' ')} / ${h.traces.map((trace) => trace.op).join(',')}`);
    check('the dropped mode never reaches `currentMode` either',
      h.connection.info.currentMode === 'default',
      String(h.connection.info.currentMode));
  } finally {
    h.cleanup();
  }
}

// ── 11c. Every launch names its mode, for the agy that runs it (AG-4) ───────
//
// Since agy 1.5.7 a launch that names no mode runs in Auto wherever agy offers
// it (changelog and docs), and on 1.5.16 `--mode default` is refused (MEASURED
// 2026-11-24). So the first child of a session nobody chose a mode for must still be
// launched in Default, pinned with session settings; Auto is a choice, launched
// with its own session setting, because print mode refuses `--mode auto` before
// it restores the sign-in (MEASURED signed in, 2026-11-27, 1.5.16 and 1.5.18).
// Before 1.5.7 Auto is `--mode auto`, and agy's "not available" answer to it
// clears the row and says so. The fake prints the version and the stderr lines
// agy printed, verbatim (`fixtures/agy-1.5.16-modes.json`).
/** The notices a harness's connection emitted, oldest first. */
const notices = (h: Harness): string[] =>
  h.messages.filter((m) => m.type === 'notice').map((m) => (m as { message: string }).message);
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK], version: MODES_1_5_16.versionStdout.trim() });
  try {
    check('before any launch the row names Default — the mode the first child will be launched in',
      h.connection.info.currentMode === 'default', String(h.connection.info.currentMode));
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'no mode chosen' });
    await waitFor(() => h.fake.launches() === 1 && (h.fake.argv() ?? []).length > 0);
    const argv = h.fake.argv() ?? [];
    check('1.5.16, no mode chosen: the child is pinned to Default, never left to agy\'s Auto',
      argv.includes('--settings') && argv[argv.indexOf('--settings') + 1] === '{"agentMode":""}'
        && !argv.includes('--mode'),
      argv.join(' '));
    check('…and the row says Default', h.connection.info.currentMode === 'default', String(h.connection.info.currentMode));
    const modes = await h.connection.listModes();
    check('1.5.16 offers Auto in the existing picker',
      modes.map((mode) => mode.value).join(',') === 'default,accept-edits,auto,plan',
      modes.map((mode) => mode.value).join(','));
  } finally {
    h.cleanup();
  }
}
for (const version of ['1.5.16', '1.5.18'] as const) {
  // Auto from 1.5.7 is the session setting the signed-in capture saw reach Auto,
  // with nothing on stderr; no `--mode` rides along, so agy has no `--mode` to refuse.
  const captured = MODES_1_5_16.signedIn.launches.settingsAuto;
  const h = newDrive({
    init: INIT_EVENT,
    defaultTurn: [RESULT_OK],
    version: MODES_1_5_16.signedIn.versionStdout[version].trim(),
    ...(captured.stderr ? { stderr: captured.stderr } : {}),
  });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'go auto', permissionMode: 'auto' });
    await waitFor(() => h.fake.launches() === 1 && (h.fake.argv() ?? []).length > 0);
    const argv = h.fake.argv() ?? [];
    check(`${version}: Auto launches with the captured \`--settings {"agentMode":"auto"}\` and no --mode`,
      argv.join(' ').endsWith(captured.args.join(' ')) && !argv.includes('--mode')
        && argv.filter((arg) => arg === '--settings').length === 1,
      argv.join(' '));
    check(`${version}: the row names Auto, the mode the child was launched in`,
      h.connection.info.currentMode === 'auto'
        && h.messages.some((m) => m.type === 'metadata-update'
          && JSON.stringify((m as { value: unknown }).value) === '{"currentMode":"auto"}'),
      String(h.connection.info.currentMode));
    await h.connection.sendPrompt({ text: 'still auto' });
    check(`${version}: no mode notice and no mode warning on this route`,
      !notices(h).some((message) => /\bmode\b/i.test(message))
        && !h.traces.some((trace) => trace.op === 'drive-mode-warning')
        && h.connection.info.currentMode === 'auto' && h.fake.launches() === 1,
      `${notices(h).join(' | ')}; ${h.traces.map((trace) => trace.op).join(',')}`);
  } finally {
    h.cleanup();
  }
}
{
  // Before 1.5.7 Auto is `--mode auto`. agy's "not available" answer to it (the
  // line captured on 1.5.16) leaves the child in agy's own startup mode, which
  // nothing pinned, so the row is cleared rather than left on Auto, and the user is told.
  const h = newDrive({
    init: INIT_EVENT,
    defaultTurn: [RESULT_OK],
    version: '1.5.6',
    stderr: MODES_1_5_16.stderr.modeAutoUnavailable,
  });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'go auto', permissionMode: 'auto' });
    await waitFor(() => h.fake.launches() === 1 && (h.fake.argv() ?? []).length > 0);
    const argv = h.fake.argv() ?? [];
    check('before 1.5.7 Auto rides `--mode auto`, with no --settings flag',
      argv.slice(argv.indexOf('--mode'), argv.indexOf('--mode') + 2).join(' ') === '--mode auto'
        && !argv.includes('--settings'),
      argv.join(' '));
    check('the row first names the mode the child was launched in',
      h.messages.some((m) => m.type === 'metadata-update'
        && JSON.stringify((m as { value: unknown }).value) === '{"currentMode":"auto"}'),
      h.messages.filter((m) => m.type === 'metadata-update').map((m) => JSON.stringify(m)).join(' | '));
    check('agy\'s "not available" warning clears the row: nothing pinned Default underneath',
      await waitFor(() => h.connection.info.currentMode === undefined),
      String(h.connection.info.currentMode));
    check('the user is told Auto is not available and the session runs in agy\'s own mode',
      notices(h).some((message) => /Auto mode is not available.*the mode Antigravity starts in on its own/.test(message)),
      notices(h).join(' | '));
    check('the warning is traced', h.traces.some((trace) => trace.op === 'drive-mode-warning'),
      h.traces.map((trace) => trace.op).join(','));
  } finally {
    h.cleanup();
  }
}
{
  // An agy older than Auto: the stored Auto launches Default, the picker drops Auto, and nothing pins settings.
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK], version: '1.1.20' }, { mode: 'auto' });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'old agy' });
    await waitFor(() => h.fake.launches() === 1 && (h.fake.argv() ?? []).length > 0);
    const argv = h.fake.argv() ?? [];
    check('before 1.5.7 Default rides `--mode default`, with no --settings flag that agy lacks',
      argv.slice(argv.indexOf('--mode'), argv.indexOf('--mode') + 2).join(' ') === '--mode default'
        && !argv.includes('--settings'),
      argv.join(' '));
    check('a stored Auto on an agy without Auto ends as Default on the row, and the user is told',
      h.connection.info.currentMode === 'default' && notices(h).some((message) => /has no Auto mode/.test(message)),
      `${String(h.connection.info.currentMode)}; ${notices(h).join(' | ')}`);
    const modes = await h.connection.listModes();
    check('the picker offers no Auto on an agy that predates it',
      modes.map((mode) => mode.value).join(',') === 'default,accept-edits,plan', modes.map((mode) => mode.value).join(','));
  } finally {
    h.cleanup();
  }
}
{
  // A refused `--mode` (the captured 1.5.16 line, on a version this adapter still
  // encodes with `--mode default`) leaves the child in a mode nobody named.
  const h = newDrive({
    init: INIT_EVENT,
    defaultTurn: [RESULT_OK],
    version: '1.5.6',
    stderr: MODES_1_5_16.stderr.modeDefaultRefused,
  });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'refused' });
    check('a mode agy refused is cleared from the row rather than left as the one asked for',
      await waitFor(() => h.connection.info.currentMode === undefined),
      String(h.connection.info.currentMode));
    check('…explicitly, so clients drop the old posture',
      h.messages.some((m) => m.type === 'metadata-update'
        && JSON.stringify((m as { value: unknown }).value) === '{}'
        && 'currentMode' in ((m as { value: Record<string, unknown> }).value)),
      h.messages.filter((m) => m.type === 'metadata-update').map((m) => JSON.stringify(m)).join(' | '));
    check('and the user is told agy did not accept it',
      notices(h).some((message) => /did not accept the Default mode/.test(message)),
      notices(h).join(' | '));
  } finally {
    h.cleanup();
  }
}

// ── 13. The adapter's registry (Q9) ─────────────────────────────────────────
{
  const tree = buildAgyFixtureTree();
  try {
    const fake = writeFakeAgyBinary(join(tree.dir, 'bin'), { init: INIT_EVENT, defaultTurn: [RESULT_OK] });
    const adapter = new AgyAdapter({
      roots: tree.roots,
      env: { PATH: join(tree.dir, 'bin') },
      trace: () => {},
    });

    const rowsBefore = await adapter.discoverSessions();
    check('before any drive, every roster row reports observing',
      rowsBefore.every((row) => row.control?.drive.state === 'observing'),
      JSON.stringify(rowsBefore.map((r) => r.control?.drive.state)));

    const drive = await adapter.attach(CONVERSATION, 'resume');
    check('a resume attach returns a drive connection', drive instanceof AgyDriveConnection);
    check('attach registered it as driving', adapter.isDriving(CONVERSATION) === true);
    check('the child is STILL not spawned by attach alone', fake.argv() === undefined);

    const rowsDuring = await adapter.discoverSessions();
    const driven = rowsDuring.find((row) => row.id === CONVERSATION);
    check('EVERY client\'s roster row reports the drive, not just the driver\'s',
      driven?.control?.drive.state === 'driving', JSON.stringify(driven?.control?.drive));
    const others = rowsDuring.filter((row) => row.id !== CONVERSATION);
    check('an unrelated row is unaffected',
      others.every((row) => row.control?.drive.state === 'observing'),
      JSON.stringify(others.map((r) => r.control?.drive.state)));

    await drive.close();
    check('closing the registered owner deregisters it', adapter.isDriving(CONVERSATION) === false);
  } finally {
    tree.cleanup();
  }
}

// ── 14. A relaunch mid-turn SETTLES the generation it abandoned ─────────────
//
// The trap is that the abandoned turn cannot settle itself. `killChild()` clears
// `this.proc` before the child's `exit` fires, so the exit handler's "have we
// already replaced this child?" guard returns early — correctly, since that
// handler must never end the REPLACEMENT's turn. Nothing else was closing the
// books, so `awaitingResult` stayed elevated and the next turn's single `result`
// decremented it to a non-zero number: the session never went idle again.
{
  const h = newDrive({
    init: INIT_EVENT,
    // Launch 1 answers nothing at all — a turn genuinely in flight when the
    // relaunch happens. Launch 2 answers normally.
    turnsByLaunch: [[[]], [[RESULT_OK]]],
    defaultTurn: [],
  });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'first, which never answers' });
    await waitFor(() => h.fake.stdin().length === 1);
    check('the first turn is in flight',
      h.statuses().join(',') === 'running', h.statuses().join(','));

    // An EXPLICIT model switch is the one thing that relaunches mid-conversation.
    await h.connection.sendPrompt({
      text: 'second, with a different model',
      model: { providerID: 'google-antigravity', modelID: 'gemini-4-pro-preview' },
    });
    check('the model switch actually relaunched the child',
      await waitFor(() => h.fake.launches() === 2), `${h.fake.launches()} launches`);

    check('the abandoned turn is named to the user, not just dropped',
      h.errors().some((message) => /cancelled without a result/i.test(message)),
      h.errors().join(' | '));
    check('the abandoned turn is traced',
      h.traces.some((trace) => trace.op === 'drive-turn-abandoned-by-relaunch'),
      h.traces.map((trace) => trace.op).join(','));
    check('the relaunch published idle before starting the new turn',
      h.statuses().slice(0, 3).join(',') === 'running,idle,running', h.statuses().join(','));

    // THE assertion. Under the leak, `awaitingResult` was 2 and the replacement's
    // single `result` took it to 1 — so this final idle never arrived and the
    // client sat on a spinner forever.
    check('the replacement turn CAN return the session to idle',
      await waitFor(() => h.statuses()[h.statuses().length - 1] === 'idle'),
      h.statuses().join(','));

    check('a cold start settles nothing and emits no spurious error',
      h.errors().filter((message) => /cancelled without a result/i.test(message)).length === 1,
      h.errors().join(' | '));
  } finally {
    h.cleanup();
  }
}

// ── 14b. A send behind a relaunching send reaches the new child ─────────────
//
// A send that switches the mode relaunches the child, and reads the agy version
// first (AG-4), which yields. A plain send issued meanwhile wrote to the child
// about to be replaced, and the relaunch then cancelled that turn. Sends run one
// at a time, so the plain send waits and reaches the new child behind the switch.
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'warm the child' });
    await waitFor(() => h.statuses()[h.statuses().length - 1] === 'idle');

    // Neither send is awaited before the other is issued.
    const switching = h.connection.sendPrompt({ text: 'switch the mode', permissionMode: 'accept-edits' });
    const plain = h.connection.sendPrompt({ text: 'right behind the switch' });
    const outcomes = await Promise.allSettled([switching, plain]);
    check('a mode-switch send and a plain send issued behind it are both accepted',
      outcomes.every((outcome) => outcome.status === 'fulfilled'),
      outcomes.map((outcome) => outcome.status).join(','));

    const prompts = (): unknown[] => h.fake.stdin().map((line) => (line.message as { content?: unknown } | undefined)?.content);
    // The first child is killed before the second spawns, and only the second is ever written the
    // switch's prompt, so a prompt recorded after it went to the second child.
    check('the plain send reaches the new child, after the switch\'s own prompt',
      await waitFor(() => h.fake.launches() === 2 && prompts().length === 3)
        && JSON.stringify(prompts()) === JSON.stringify(['warm the child', 'switch the mode', 'right behind the switch'])
        && (h.fake.argv() ?? []).join(' ').includes('--mode accept-edits'),
      `${h.fake.launches()} launches; ${JSON.stringify(prompts())}; ${(h.fake.argv() ?? []).join(' ')}`);
    check('no turn is cancelled by the relaunch, and both turns end on the new child',
      await waitFor(() => h.statuses()[h.statuses().length - 1] === 'idle')
        && !h.traces.some((trace) => trace.op === 'drive-turn-abandoned-by-relaunch')
        && !h.errors().some((message) => /cancelled without a result/i.test(message))
        && !h.messages.some((m) => m.type === 'run-summary' && (m as { status?: string }).status === 'cancelled'),
      `${h.statuses().join(',')}; ${h.traces.map((trace) => trace.op).join(',')}; ${h.errors().join(' | ')}`);
  } finally {
    h.cleanup();
  }
}

// ── 16. Ownership is proved by the consumed claim, never by matching text ────
//
// The removed fallback exonerated any tail prompt whose text matched one of the
// last 32 sends. Those strings outlived delivery, so a terminal typing a common
// prompt — "continue", "yes", "run the tests" — was waved through and two
// writers ran at once. The byte-fenced key claim is consumed exactly once, which
// is the whole difference between "our prompt arrived" and "that text arrived
// again".
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'continue' });
    const minted = h.users().find((row) => row.text === 'continue')!;

    // OUR prompt's delivery: appended past the fence, so it claims the key.
    appendFileSync(h.transcriptPath, jsonl([userInputStep(90, 'continue')]));
    await tailed(h);
    check('our own prompt delivering does NOT demote', h.connection.driving === true);

    // The key SURVIVES delivery: the mapper re-keys that transcript line to the
    // same key on every re-read, which is what keeps the user's words stable
    // across a reload. What must not survive is the minted row ALONGSIDE it —
    // once the transcript carries the prompt, the replay is its record, and a
    // still-pending row would put two copies under one key in one history.
    const replay = await h.connection.getHistory();
    const underTheKey = replay.filter(
      (m) => m.type === 'user-message' && (m as { key?: string }).key === minted.key,
    );
    check('the delivering line consumed the pending row, leaving ONE row under that key',
      underTheKey.length === 1, `${underTheKey.length} rows under ${minted.key}`);

    // The SAME words again, from a terminal. Nothing is left to claim.
    appendFileSync(h.transcriptPath, jsonl([userInputStep(91, 'continue')]));
    const demoted = await waitFor(() => h.connection.driving === false);
    check('the SAME text arriving a second time self-demotes (the claim was consumed)',
      demoted, `driving=${h.connection.driving}`);
    check('the demotion is stated', h.messages.some((m) => m.type === 'notice'));
  } finally {
    h.cleanup();
  }
}

// ── 17. The live stream retains nothing unbounded ───────────────────────────
{
  // A single stdout line larger than the reader's cap. The reader buffers until
  // a newline, so before the cap this grew broker memory by the whole line.
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK], oversizedLineBytes: 2 * 1024 * 1024 });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'after the noise' });

    check('an oversized stream line is dropped rather than buffered',
      await waitFor(() => h.traces.some((trace) => trace.op === 'drive-stream-line-oversized')),
      h.traces.map((trace) => trace.op).join(','));
    check('dropping it is SAID, not swallowed',
      h.errors().some((message) => /too large to read/i.test(message)), h.errors().join(' | '));
    // Resync: the tail of the dropped line must not be reported as bad JSON, and
    // the next real line must parse.
    check('the reader resyncs at the next newline and the turn still completes',
      await waitFor(() => h.statuses()[h.statuses().length - 1] === 'idle'),
      h.statuses().join(','));
    check('the dropped line is not misreported as unparseable JSON',
      !h.traces.some((trace) => trace.op === 'drive-stream-unparseable'),
      h.traces.map((trace) => trace.op).join(','));
  } finally {
    h.cleanup();
  }
}

{
  // One step whose accumulated deltas pass the per-step cap. Each delta is a
  // legal line; it is the SUM that has to be bounded.
  const deltas: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 10; i += 1) {
    deltas.push({
      type: 'step_update',
      conversation_id: CONVERSATION,
      step_index: 500,
      step_type: 'agent_response',
      state: 'STEP_RUNNING',
      text_delta: 'w'.repeat(600 * 1024),
    });
  }
  deltas.push({
    type: 'step_update',
    conversation_id: CONVERSATION,
    step_index: 500,
    step_type: 'agent_response',
    state: 'STEP_DONE',
  });
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [...deltas, RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'stream a lot' });
    check('a step past the accumulated-text cap is capped',
      await waitFor(() => h.traces.some((trace) => trace.op === 'drive-step-text-oversized')),
      h.traces.map((trace) => trace.op).join(','));

    const flushed = await waitFor(() => h.messages.some(
      (m) => m.type === 'model-output' && String((m as { text?: string }).text).includes(AGY_STEP_TRUNCATION_NOTE),
    ));
    check('the capped step RENDERS its cap rather than ending mid-sentence', flushed,
      h.messages.filter((m) => m.type === 'model-output')
        .map((m) => String((m as { text?: string }).text).length).join(','));

    const output = h.messages.find(
      (m) => m.type === 'model-output' && String((m as { text?: string }).text).includes(AGY_STEP_TRUNCATION_NOTE),
    ) as { text?: string } | undefined;
    const emitted = (output?.text ?? '').length;
    const streamed = 10 * 600 * 1024;
    check('the capped step is far smaller than what was streamed at it',
      emitted > 0 && emitted < streamed,
      `${emitted} emitted of ${streamed} streamed`);
  } finally {
    h.cleanup();
  }
}

{
  // Many steps that never settle. The map is keyed by an index the CHILD picks,
  // so without a ceiling a misbehaving stream grows it forever.
  const opens: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 400; i += 1) {
    opens.push({
      type: 'step_update',
      conversation_id: CONVERSATION,
      step_index: 1000 + i,
      step_type: 'agent_response',
      state: 'STEP_RUNNING',
      text_delta: `step ${i}`,
    });
  }
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [...opens, RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'open many steps' });
    check('the open-step table is bounded',
      await waitFor(() => h.traces.some((trace) => trace.op === 'drive-open-steps-overflow')),
      h.traces.filter((trace) => trace.op === 'drive-open-steps-overflow').length.toString());
    // §9: collapse, never delete. An evicted step is FLUSHED, so what it had is
    // still rendered rather than silently discarded.
    check('an evicted step is flushed, not discarded',
      await waitFor(() => h.messages.filter((m) => m.type === 'model-output').length > 100),
      h.messages.filter((m) => m.type === 'model-output').length.toString());
    check('the turn still completes',
      await waitFor(() => h.statuses()[h.statuses().length - 1] === 'idle'), h.statuses().join(','));
  } finally {
    h.cleanup();
  }
}

// ── 19. Retirement is source-independent; only demotion is tail-only ────────
//
// The owner's repro. With NO subscriber there is no tail, so the delivering line
// is first seen by the REPLAY inside `getHistory()`. The mapper consumes the
// byte-fenced link on that path too — it does not care which path admitted the
// line — but the retirement used to sit behind a `source !== 'tail'` early
// return, so `pendingRows` kept the row and `extraHistoryRows()` appended it
// again: two identical rows under one key, in one history payload.
{
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] }, { noSubscribe: true });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'delivered with nobody listening' });
    const pending = (await h.connection.getHistory()).filter(
      (m) => m.type === 'user-message'
        && String((m as { text: string }).text) === 'delivered with nobody listening',
    );
    check('before delivery the minted row stands in for the prompt',
      pending.length === 1, `${pending.length} rows`);
    const key = (pending[0] as { key?: string }).key!;

    // agy writes the line. Nothing is subscribed, so only a replay will see it.
    appendFileSync(h.transcriptPath, jsonl([userInputStep(95, 'delivered with nobody listening')]));

    const replay = await h.connection.getHistory();
    const rows = replay.filter((m) => m.type === 'user-message' && (m as { key?: string }).key === key);
    check('an unsubscribed delivery leaves EXACTLY ONE row under the key',
      rows.length === 1, `${rows.length} rows under ${key}`);
    check('the surviving row still carries the words the user typed',
      String((rows[0] as { text?: string })?.text) === 'delivered with nobody listening',
      JSON.stringify(rows.map((m) => (m as { text?: string }).text)));

    // Re-reading must stay idempotent: a second replay re-keys the same line to
    // the same key rather than minting a second row.
    const again = await h.connection.getHistory();
    check('a second replay is still exactly one row under that key',
      again.filter((m) => m.type === 'user-message' && (m as { key?: string }).key === key).length === 1);

    // Retiring on the replay path must NOT have made replays demote: every user
    // line in a replay is history, so an ordinary attach to a used conversation
    // would otherwise demote itself instantly.
    check('a replay containing prompts we never sent does NOT demote',
      h.connection.driving === true, `driving=${h.connection.driving}`);
  } finally {
    h.cleanup();
  }
}

{
  // The other half of the split: a foreign line arriving LIVE still demotes.
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    await h.connection.getHistory();
    appendFileSync(h.transcriptPath, jsonl([userInputStep(96, 'typed in a terminal')]));
    check('a foreign line on the TAIL still demotes after the retirement change',
      await waitFor(() => h.connection.driving === false), `driving=${h.connection.driving}`);
  } finally {
    h.cleanup();
  }
}

// ── 20. The step-text cap is a BYTE budget, not a code-unit one ─────────────
{
  // A CJK body: 3 UTF-8 bytes per character, 1 UTF-16 code unit each. Against a
  // `.length` check this passed at ~3× the stated budget.
  const cjk = '数据处理与分析'.repeat(40_000);
  const deltas: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 6; i += 1) {
    deltas.push({
      type: 'step_update',
      conversation_id: CONVERSATION,
      step_index: 700,
      step_type: 'agent_response',
      state: 'STEP_RUNNING',
      text_delta: cjk,
    });
  }
  deltas.push({
    type: 'step_update',
    conversation_id: CONVERSATION,
    step_index: 700,
    step_type: 'agent_response',
    state: 'STEP_DONE',
  });
  const h = newDrive({ init: INIT_EVENT, defaultTurn: [...deltas, RESULT_OK] });
  try {
    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: 'stream multibyte' });
    const arrived = await waitFor(() => h.messages.some(
      (m) => m.type === 'model-output' && String((m as { text?: string }).text).includes(AGY_STEP_TRUNCATION_NOTE),
    ));
    check('a multibyte step past the cap is truncated', arrived,
      h.traces.filter((t) => t.op === 'drive-step-text-oversized').length.toString());

    const output = h.messages.find(
      (m) => m.type === 'model-output' && String((m as { text?: string }).text).includes(AGY_STEP_TRUNCATION_NOTE),
    ) as { text?: string } | undefined;
    const body = (output?.text ?? '').replace(`\n\n${AGY_STEP_TRUNCATION_NOTE}`, '');
    const bytes = Buffer.byteLength(body, 'utf8');
    check('the CJK body lands within the BYTE budget, not 3x over it',
      bytes <= AGY_MAX_STEP_TEXT_BYTES,
      `${bytes} bytes vs cap ${AGY_MAX_STEP_TEXT_BYTES} (${body.length} code units)`);
    check('the truncated body is still valid UTF-8 (no split code point)', isValidUtf8(body));
  } finally {
    h.cleanup();
  }
}

{
  // Emoji are the surrogate-pair case: a code-unit cut can land between halves.
  // Every budget from 1 to 64, so a cut is forced at each position inside the
  // 4-byte emoji, the 3-byte CJK character and the 1-byte ASCII one.
  const body = '🙂中a'.repeat(50);
  let allWithin = true;
  let allValid = true;
  let worst = '';
  for (let cap = 1; cap <= 64; cap += 1) {
    const cut = truncateToUtf8Bytes(body, cap);
    const bytes = Buffer.byteLength(cut.text, 'utf8');
    if (bytes > cap) { allWithin = false; worst = `cap ${cap} produced ${bytes} bytes`; }
    if (!isValidUtf8(cut.text)) { allValid = false; worst = `cap ${cap} produced invalid UTF-8`; }
  }
  check('every budget from 1 to 64 bytes stays within budget', allWithin, worst);
  check('every budget from 1 to 64 bytes yields valid UTF-8 (never a split pair)', allValid, worst);
  check('a 7-byte budget fits the emoji plus the CJK character and stops',
    truncateToUtf8Bytes(body, 7).text === '🙂中',
    JSON.stringify(truncateToUtf8Bytes(body, 7).text));
  check('a 3-byte budget cannot fit the 4-byte emoji and yields nothing',
    truncateToUtf8Bytes(body, 3).text === '', JSON.stringify(truncateToUtf8Bytes(body, 3).text));
  check('a body already inside its budget is returned untouched',
    truncateToUtf8Bytes('hello', 64).text === 'hello'
    && truncateToUtf8Bytes('hello', 64).truncated === false);
}

// ── 21. The stdout framer bounds a line however it is chunked ───────────────
{
  // The defect: the cap was checked only on the unterminated remainder, so an
  // over-cap line that arrived WITH its newline was framed and handled whole.
  // Both arrival shapes must now be refused identically.
  const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

  const framer = new AgyLineFramer(16);
  const wholeLine = framer.push(bytes('x'.repeat(40) + '\n'));
  check('an over-cap line arriving complete in ONE chunk is dropped',
    wholeLine.length === 1 && wholeLine[0]!.dropped && wholeLine[0]!.reason === 'oversized'
    && wholeLine[0]!.bytes === 40,
    JSON.stringify(wholeLine));

  const split = new AgyLineFramer(16);
  const a = split.push(bytes('y'.repeat(10)));
  const b = split.push(bytes('y'.repeat(10)));
  const c = split.push(bytes('y'.repeat(10) + '\n'));
  check('an over-cap line SPLIT across chunks is dropped too',
    a.length === 0
    && b.some((f) => f.dropped && f.reason === 'oversized')
    && c.every((f) => f.dropped),
    `${JSON.stringify(a)} | ${JSON.stringify(b)} | ${JSON.stringify(c)}`);

  const resync = new AgyLineFramer(16);
  resync.push(bytes('z'.repeat(40)));
  const after = resync.push(bytes('tail-of-it\n{"ok":1}\n'));
  check('the framer resyncs and delivers the NEXT line intact',
    after.filter((f) => !f.dropped).map((f) => f.text).join('') === '{"ok":1}',
    JSON.stringify(after));

  const ok = new AgyLineFramer(1024);
  check('ordinary lines pass through unchanged',
    ok.push(bytes('{"a":1}\n{"b":2}\n')).map((f) => f.text).join('|') === '{"a":1}|{"b":2}');

  // Byte-aware, not code-unit-aware: 7 CJK characters are 21 UTF-8 bytes.
  const multibyte = new AgyLineFramer(20);
  const cjkFrames = multibyte.push(bytes('数据处理与分析\n'));
  check('a line under the code-unit count but OVER the byte cap is dropped',
    cjkFrames.length === 1 && cjkFrames[0]!.dropped,
    `${'数据处理与分析'.length} code units, ${Buffer.byteLength('数据处理与分析', 'utf8')} bytes`);

  // Offsets stay honest across a drop, or the drive's byte fence would drift.
  const offsets = new AgyLineFramer(8);
  const mixed = offsets.push(bytes('ab\n' + 'c'.repeat(30) + '\nde\n'));
  check('a dropped frame still reports the bytes it occupied',
    mixed.map((f) => f.bytes).join(',') === '2,30,2', JSON.stringify(mixed.map((f) => f.bytes)));

  // ── The owner's exact repro, at the framer ──────────────────────────────
  //
  // An 8-byte line, `aaaa界\n`, cut INSIDE 界 (3 bytes: E7 95 8C) by a range
  // boundary. Decoding each range on its own gave "aaaa�" and "��\n",
  // and re-encoding those charged 7 + 7 = 14 bytes for an 8-byte line.
  const line = Buffer.from('aaaa界\n', 'utf8');
  check('the repro line really is 8 bytes with the cut inside the character',
    line.length === 8 && (line[5]! & 0xc0) === 0x80, `${line.length} bytes`);

  const straddle = new AgyLineFramer(64);
  const firstHalf = straddle.push(line.subarray(0, 5));
  const secondHalf = straddle.push(line.subarray(5));
  check('a character split across ranges yields NO frame until it is whole',
    firstHalf.length === 0, JSON.stringify(firstHalf));
  check('the reassembled line decodes intact — no replacement characters',
    secondHalf.length === 1
    && secondHalf[0]!.text === 'aaaa界'
    && !secondHalf[0]!.text.includes('�'),
    JSON.stringify(secondHalf));
  check('it frames as 7 content bytes + newline = 8, not 14',
    secondHalf[0]!.bytes + 1 === 8, `${secondHalf[0]!.bytes + 1} bytes charged`);

  // Every cut position inside a 4-byte emoji and a 3-byte character.
  const mixedLine = Buffer.from('a🙂b界c\n', 'utf8');
  let allIntact = true;
  for (let cut = 0; cut <= mixedLine.length; cut += 1) {
    const f = new AgyLineFramer(64);
    const produced = [...f.push(mixedLine.subarray(0, cut)), ...f.push(mixedLine.subarray(cut))];
    const kept = produced.filter((frame) => !frame.dropped);
    if (kept.length !== 1 || kept[0]!.text !== 'a🙂b界c' || kept[0]!.bytes !== mixedLine.length - 1) {
      allIntact = false;
    }
  }
  check('a line stays intact and correctly measured for EVERY cut position',
    allIntact, `${mixedLine.length - 1} content bytes`);
}

// ── 22. Ownership survives a character split across a drain boundary ────────
//
// The consequence the finding is really about. The byte-offset fence decides
// whether a transcript line delivers a prompt THIS connection sent. When the
// per-drain read cut a multibyte character, both halves decoded to U+FFFD, so
// the delivering line's text no longer matched what we sent — the claim failed,
// the line looked like somebody else's write, and the connection demoted itself
// off a conversation it legitimately owned.
{
  const PROMPT = '继续处理这个问题';
  // Derive the drain bound from the line that must be cut, so the boundary lands
  // inside the prompt's own CJK rather than somewhere incidental.
  const delivering = Buffer.from(jsonl([userInputStep(120, PROMPT)]), 'utf8');
  const cjkAt = delivering.indexOf(Buffer.from('继', 'utf8'));
  const DRAIN = cjkAt + 1;

  const h = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] }, { tailReadMaxBytes: DRAIN });
  try {
    check('the drain boundary falls inside the prompt’s own multibyte character',
      cjkAt > 0 && (delivering[DRAIN]! & 0xc0) === 0x80,
      `drain=${DRAIN}, byte=0x${delivering[DRAIN]!.toString(16)}`);

    await h.connection.getHistory();
    await h.connection.sendPrompt({ text: PROMPT });
    const minted = h.users().find((row) => row.text === PROMPT)!;
    check('the prompt minted a fenced pending row', minted?.key !== undefined, JSON.stringify(minted));

    // agy writes the delivering line. The tail will cut it mid-character.
    appendFileSync(h.transcriptPath, delivering);

    // Let the tail drain across the boundary and settle either way — a demotion
    // is the failure mode under test, so waiting on "still driving" would pass
    // vacuously by timing out.
    await tailed(h);

    check('(3) the fenced key claim still lands on the delivering line',
      h.connection.driving === true, `driving=${h.connection.driving}`);
    check('the split prompt was NOT mistaken for a foreign write',
      !h.messages.some((m) => m.type === 'notice'
        && /taken over in a terminal/.test((m as { message: string }).message)),
      h.messages.filter((m) => m.type === 'notice').length.toString());

    // And the row is not duplicated: the claim consumed the pending row.
    const replay = await h.connection.getHistory();
    const rows = replay.filter((m) => m.type === 'user-message'
      && String((m as { text: string }).text).includes(PROMPT));
    check('exactly one row carries the prompt after delivery',
      rows.length === 1, `${rows.length} rows`);
    check('the delivered text is intact — no replacement characters',
      rows.length === 1 && !String((rows[0] as { text: string }).text).includes('�'),
      JSON.stringify(rows.map((m) => (m as { text: string }).text)));
  } finally {
    h.cleanup();
  }
}

// ══ Drive over `agy acp` (agy 1.5.27+) ═══════════════════════════════════════
//
// The child is `fixtures/acp-fake.ts`, which answers from `agy-1.5.27-acp.json`: frames and
// transcript lines captured from agy 1.5.27 itself. Each turn appends the transcript lines agy
// wrote for that prompt (re-indexed to follow the fixture tree's steps) and sends the updates and
// the response agy sent.

const ACP = await loadAgyAcpCapture();

interface AcpHarness {
  connection: AgyAcpDriveConnection;
  messages: AgentMessage[];
  fake: AgyAcpFakeBinary;
  transcriptPath: string;
  home: string;
  workspace: string;
  inbox: string;
  dir: string;
  users(): Array<{ key: string; text: string; queued?: boolean; clientKey?: string; imageCount?: number }>;
  errors(): string[];
  notices(): string[];
  summaries(): Array<{ status: string; turnId: string; userMessageKey?: string; tokens?: Record<string, number> }>;
  of<T extends AgentMessage['type']>(type: T): Array<Extract<AgentMessage, { type: T }>>;
  /** The step index the next appended line takes. */
  nextStep(): number;
  cleanup(): void;
}

/** A Drive over the fake, subscribed and replayed the way a client attaches (the replay primes the tail). */
async function newAcpDrive(
  script: Partial<AgyAcpFakeScript> = {},
  options: { mode?: string; model?: string } = {},
): Promise<AcpHarness> {
  const tree = buildAgyFixtureTree({ transcriptSteps: 3, withoutSettlement: true });
  const workspace = join(tree.dir, 'ws', 'proj');
  const inbox = join(workspace, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox');
  mkdirSync(inbox, { recursive: true });
  const fake = writeFakeAgyAcpBinary(join(tree.dir, 'bin'), {
    capture: ACP,
    transcriptPath: tree.transcriptPath,
    home: tree.dir,
    workspace,
    ...script,
  });
  const info: SessionInfo = {
    id: CONVERSATION,
    nativeId: CONVERSATION,
    tool: 'agy',
    title: 'Demo Project Review',
    status: 'idle',
    attachMode: 'resume',
    cwd: workspace,
    ...(options.model ? { currentModel: { providerID: AGY_PROVIDER_ID, modelID: options.model } } : {}),
  };
  const connection = new AgyAcpDriveConnection({
    roots: tree.roots,
    conversationId: CONVERSATION,
    info,
    binary: fake.path,
    trace: () => {},
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
  });
  const messages: AgentMessage[] = [];
  connection.subscribe((message) => messages.push(message));
  await connection.getHistory();
  const of = <T extends AgentMessage['type']>(type: T) =>
    messages.filter((m) => m.type === type) as Array<Extract<AgentMessage, { type: T }>>;
  return {
    connection,
    messages,
    fake,
    transcriptPath: tree.transcriptPath,
    home: tree.dir,
    workspace,
    inbox,
    dir: tree.dir,
    users: () => of('user-message') as never,
    errors: () => of('error').map((m) => m.message),
    notices: () => of('notice').map((m) => (m as { message: string }).message),
    summaries: () => of('run-summary') as never,
    of,
    nextStep: () => {
      const lines = readFileSync(tree.transcriptPath, 'utf8').split('\n').filter((line) => line.trim());
      return lines.length === 0 ? 0 : Number((JSON.parse(lines[lines.length - 1]!) as { step_index: number }).step_index) + 1;
    },
    cleanup: () => {
      void connection.close();
      tree.cleanup();
    },
  };
}

/** Captured lines, renumbered to follow the steps already in the fixture transcript. */
function reindexed(lines: Array<Record<string, unknown>>, start: number): Array<Record<string, unknown>> {
  return lines.map((line, index) => ({ ...line, step_index: start + index }));
}

/** A captured turn as the fake plays it: the prompt's line first, as agy writes it, then the rest. */
function capturedTurn(turn: AgyAcpCapturedTurn, start: number, hold: AgyAcpTurnAction[] = []): AgyAcpTurnAction[] {
  const [user, ...rest] = reindexed(turn.transcript, start);
  return [
    { append: [user!] },
    ...hold,
    ...turn.updates.map((update) => ({ update })),
    ...(rest.length > 0 ? [{ append: rest }] : []),
    { result: turn.result },
  ];
}

/** A text-only prompt's line, from the captured second prompt of `basic` with other words in it. */
function capturedUserInput(stepIndex: number, text: string): Record<string, unknown> {
  const template = ACP.userInputTemplate as { content: string };
  return {
    ...ACP.userInputTemplate,
    step_index: stepIndex,
    content: template.content.replace('<USER_REQUEST>\nhello two\n</USER_REQUEST>', `<USER_REQUEST>\n${text}\n</USER_REQUEST>`),
  };
}

function capturedTokens(result: Record<string, unknown>): Record<string, number> {
  const usage = result.usage as { inputTokens: number; outputTokens: number; cachedReadTokens: number };
  return { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cachedReadTokens };
}

// ── 23. [acp] Attach spawns nothing; the first prompt starts `agy acp` and resumes (#3) ──
{
  const start = 3;
  const h = await newAcpDrive({ turns: [capturedTurn(ACP.turn, start), [{ append: [capturedUserInput(start + 2, 'again')] }, { result: ACP.turn.result }]] });
  try {
    await h.connection.getHistory();
    check('[acp] attach and replay start no child', h.fake.launches().length === 0, JSON.stringify(h.fake.launches()));

    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => h.summaries().length === 1);
    const launches = h.fake.launches();
    check('[acp] the first prompt starts one `agy acp` child in the session directory',
      launches.length === 1 && JSON.stringify(launches[0]!.argv) === '["acp"]' && launches[0]!.cwd === h.workspace,
      JSON.stringify(launches));
    const methods = h.fake.received().filter((frame) => typeof frame.msg.method === 'string').map((frame) => frame.msg.method);
    check('[acp] the child is resumed in place, then given its mode, then the prompt',
      JSON.stringify(methods.slice(0, 4)) === JSON.stringify(['initialize', 'session/resume', 'session/set_mode', 'session/prompt']),
      methods.join(','));
    const resume = h.fake.calls('session/resume')[0]?.msg.params as Record<string, unknown> | undefined;
    check('[acp] session/resume names this conversation and directory, with no MCP servers',
      resume?.sessionId === CONVERSATION && resume?.cwd === h.workspace && JSON.stringify(resume?.mcpServers) === '[]',
      JSON.stringify(resume));
    check('[acp] nothing is replayed through the child (no session/load) and nothing created (no session/new)',
      h.fake.calls('session/load').length === 0 && h.fake.calls('session/new').length === 0);
    check('[acp] no model is set when none was chosen', h.fake.calls('session/set_model').length === 0);

    await h.connection.sendPrompt({ text: 'again' });
    await waitFor(() => h.summaries().length === 2);
    check('[acp] a later prompt reuses the child', h.fake.launches().length === 1, `${h.fake.launches().length} launches`);
  } finally {
    h.cleanup();
  }
}

// ── 24. [acp] The queued row is minted at send and claimed by the delivering line (#5) ──
{
  const start = 3;
  const gate = join(tmpdir(), `agy-acp-gate-${process.pid}-24`);
  const h = await newAcpDrive({ turns: [capturedTurn(ACP.turn, start, [{ awaitFile: gate }])] });
  try {
    await h.connection.sendPrompt({ text: ACP.turn.prompt, clientMessageId: 'client-24' });
    const minted = h.users()[0];
    check('[acp] an accepted prompt shows at once under a queued key with its client key',
      minted?.text === ACP.turn.prompt && minted.key.startsWith('queued:agy:') && minted.clientKey === 'client-24',
      JSON.stringify(minted));
    const before = await h.connection.getHistory();
    check('[acp] a replay before delivery keeps the accepted row',
      before.some((m) => m.type === 'user-message' && (m as { key?: string }).key === minted?.key));

    await waitFor(() => readFileSync(h.transcriptPath, 'utf8').includes(ACP.turn.prompt));
    await tailed(h);
    writeFileSync(gate, '');
    await waitFor(() => h.summaries().length === 1);
    const after = (await h.connection.getHistory()).filter((m) => m.type === 'user-message'
      && (m as { text: string }).text === ACP.turn.prompt) as Array<{ key: string; clientKey?: string }>;
    check('[acp] the delivering line claims the row: one row, the same key and client key',
      after.length === 1 && after[0]!.key === minted?.key && after[0]!.clientKey === 'client-24',
      JSON.stringify(after));
    const live = h.users().filter((u) => u.text === ACP.turn.prompt);
    check('[acp] the live tail re-emits the row under the minted key, no longer queued (no second row)',
      new Set(live.map((u) => u.key)).size === 1 && live.at(-1)?.queued === undefined,
      JSON.stringify(live));
  } finally {
    rmSync(gate, { force: true });
    h.cleanup();
  }
}

// ── 25. [acp] The prompt response ends the turn: run-summary, token-count, context meter (#8) ──
{
  const start = 3;
  const h = await newAcpDrive({ turns: [capturedTurn(ACP.turn, start)] });
  try {
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => h.summaries().length === 1 && h.of('status').some((m) => m.status === 'idle'));
    const summary = h.summaries()[0];
    const user = h.users()[0];
    check('[acp] one run-summary, done, keyed by the step that delivered the prompt',
      summary?.status === 'done' && summary.turnId === agyStepKey(CONVERSATION, start) && summary.userMessageKey === user?.key,
      JSON.stringify(summary));
    const tokens = h.of('token-count')[0] as Record<string, unknown> | undefined;
    const expected = capturedTokens(ACP.turn.result);
    check('[acp] token-count carries the response\'s input, output and cache-read tokens',
      tokens?.input === expected.input && tokens?.output === expected.output && tokens?.cacheRead === expected.cacheRead,
      JSON.stringify(tokens));
    check('[acp] the run-summary carries the same tokens', JSON.stringify(summary?.tokens) === JSON.stringify(expected),
      JSON.stringify(summary?.tokens));
    const usage = ACP.turn.updates.find((u) => u.sessionUpdate === 'usage_update') as { used: number; size: number };
    const meter = h.of('metadata-update').filter((m) => m.key === 'contextUsage').map((m) => m.value as { used: number; max: number });
    check('[acp] usage_update feeds the context meter (used of the window size)',
      meter.some((v) => v.used === usage.used && v.max === usage.size), JSON.stringify(meter));
    const statuses = h.of('status').map((m) => m.status);
    check('[acp] status runs, then goes idle when the queue is empty',
      statuses[0] === 'running' && statuses[statuses.length - 1] === 'idle', statuses.join(','));
    check('[acp] the reply row comes from the transcript',
      h.of('model-output').some((m) => String((m as { text?: string }).text).includes('FIXTURE_OK')),
      h.messages.map((m) => m.type).join(','));
  } finally {
    h.cleanup();
  }
}

// ── 26. [acp] A prompt sent during a turn waits for it: one response per prompt, in order (#6) ──
//
// Sent at once, agy would fold the second prompt into the running turn (MEASURED `concurrent`:
// the first request ends at once with no usage, the second carries both). The Drive sends it only
// after the first response.
{
  const start = 3;
  const gate = join(tmpdir(), `agy-acp-gate-${process.pid}-26`);
  const h = await newAcpDrive({
    turns: [
      capturedTurn(ACP.turn, start, [{ awaitFile: gate }]),
      [{ append: [reindexed([ACP.userInputTemplate], start + 2)[0]!] }, { result: ACP.turn.result }],
    ],
  });
  try {
    check('[acp] the captured steering shape: a concurrent first prompt ends with no usage',
      ACP.steering.first.usage === undefined && ACP.steering.second.usage !== undefined);
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await h.connection.sendPrompt({ text: 'hello two' });
    await waitFor(() => h.fake.calls('session/prompt').length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    check('[acp] the second prompt is not sent while the first turn runs',
      h.fake.calls('session/prompt').length === 1, `${h.fake.calls('session/prompt').length} prompts sent`);
    check('[acp] the second row shows as queued', h.users()[1]?.queued === true, JSON.stringify(h.users()));
    writeFileSync(gate, '');
    await waitFor(() => h.summaries().length === 2);
    const prompts = h.fake.calls('session/prompt').map((frame) =>
      ((frame.msg.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text));
    check('[acp] the second prompt goes out after the first response, in order',
      JSON.stringify(prompts) === JSON.stringify([ACP.turn.prompt, 'hello two']), JSON.stringify(prompts));
    const summaries = h.summaries();
    check('[acp] each prompt gets its own run-summary, in order, under its own row',
      summaries.length === 2 && summaries[0]!.userMessageKey === h.users()[0]!.key
        && summaries[1]!.userMessageKey === h.users()[1]!.key
        && summaries[0]!.turnId === agyStepKey(CONVERSATION, start)
        && summaries[1]!.turnId === agyStepKey(CONVERSATION, start + 2),
      JSON.stringify(summaries));
    check('[acp] each prompt gets its own token-count', h.of('token-count').length === 2);
  } finally {
    rmSync(gate, { force: true });
    h.cleanup();
  }
}

// ── 27. A failed model call is a failed turn, on both transports (#9) ───────
{
  const start = 3;
  const h = await newAcpDrive({ turns: [capturedTurn(ACP.failedTurn, start), capturedTurn(ACP.turn, start + 1)] });
  try {
    check('[acp] the captured failure: end_turn, no usage, and agy\'s error chunk',
      ACP.failedTurn.result.stopReason === 'end_turn' && ACP.failedTurn.result.usage === undefined
        && ACP.failedTurn.updates.some((u) => String((u.content as { text?: string } | undefined)?.text).includes(AGY_ACP_TURN_FAILURE_PREFIX)));
    await h.connection.sendPrompt({ text: ACP.failedTurn.prompt });
    await waitFor(() => h.summaries().length === 1);
    check('[acp] the turn surfaces as an error carrying agy\'s reason',
      h.errors().some((e) => e.startsWith('Antigravity reported an error') && e.includes('Error 400')), JSON.stringify(h.errors()));
    check('[acp] its run-summary is error', h.summaries()[0]?.status === 'error', JSON.stringify(h.summaries()));
    check('[acp] a failed turn reports no tokens', h.of('token-count').length === 0);
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => h.summaries().length === 2);
    check('[acp] the next prompt runs normally after a failure', h.summaries()[1]?.status === 'done', JSON.stringify(h.summaries()));
  } finally {
    h.cleanup();
  }

  const s = newDrive({ init: INIT_EVENT, defaultTurn: [ACP.failedTurn.streamJsonResult] });
  try {
    await s.connection.sendPrompt({ text: ACP.failedTurn.prompt });
    await waitFor(() => s.messages.some((m) => m.type === 'run-summary'));
    check('[stream-json] the captured ERROR result surfaces as an error with agy\'s reason',
      s.errors().some((e) => e.startsWith('Antigravity reported ERROR') && e.includes('Error 400')), JSON.stringify(s.errors()));
    const summary = s.messages.find((m) => m.type === 'run-summary') as { status?: string } | undefined;
    check('[stream-json] its run-summary is error', summary?.status === 'error', JSON.stringify(summary));
  } finally {
    s.cleanup();
  }
}

// ── 27b. Every captured failure class is a failed turn with agy's reason ────────
//
// `failureClasses` (agy 1.5.27, 2026-12-11): the Gemini stand-in answered 429, 500 or 503, or closed
// the connection. agy retried 429, 503 and the dropped connection itself, writing one ERROR_MESSAGE
// row per attempt; each class then ended `end_turn` with no usage.
for (const [name, captured, reason] of [
  ['HTTP 429', ACP.failureClasses.http429, 'Error 429'],
  ['HTTP 500', ACP.failureClasses.http500, 'Error 500'],
  ['HTTP 503', ACP.failureClasses.http503, 'Error 503'],
  ['a dropped connection', ACP.failureClasses.connectionDropped, 'There was a network issue connecting to the server'],
] as const) {
  const start = 3;
  const attempts = captured.transcript.filter((row) => row.type === 'ERROR_MESSAGE').length;
  const h = await newAcpDrive({ turns: [capturedTurn(captured, start), capturedTurn(ACP.turn, start + captured.transcript.length)] });
  try {
    check(`[acp] ${name}: the captured turn ended end_turn with no usage`,
      captured.result.stopReason === 'end_turn' && captured.result.usage === undefined);
    await h.connection.sendPrompt({ text: captured.prompt });
    await waitFor(() => h.summaries().length === 1);
    await tailed(h);
    const failure = h.errors().filter((e) => e.startsWith('Antigravity reported an error'));
    check(`[acp] ${name}: the turn surfaces once as an error carrying agy's reason`,
      failure.length === 1 && failure[0]!.includes(reason) && !failure[0]!.includes('⚠'), JSON.stringify(h.errors()));
    check(`[acp] ${name}: its run-summary is error, with no tokens`,
      h.summaries()[0]?.status === 'error' && h.of('token-count').length === 0, JSON.stringify(h.summaries()));
    check(`[acp] ${name}: each attempt agy recorded shows as its own error row (${attempts})`,
      h.errors().filter((e) => e.startsWith('API error (attempt ')).length === attempts, JSON.stringify(h.errors()));
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => h.summaries().length === 2);
    check(`[acp] ${name}: the next prompt runs normally`, h.summaries()[1]?.status === 'done' && h.connection.driving,
      JSON.stringify(h.summaries()));
  } finally {
    h.cleanup();
  }
}
check('[acp] the dropped-connection chunk is matched whole, not as the executor-error prefix',
  ACP.failureClasses.connectionDropped.updates.some((u) =>
    String((u.content as { text?: string } | undefined)?.text).trim() === AGY_ACP_NETWORK_FAILURE)
    && !AGY_ACP_NETWORK_FAILURE.startsWith(AGY_ACP_TURN_FAILURE_PREFIX));
{
  const s = newDrive({ init: INIT_EVENT, defaultTurn: [ACP.failureClasses.streamJsonHttp500Result] });
  try {
    await s.connection.sendPrompt({ text: ACP.failureClasses.http500.prompt });
    await waitFor(() => s.messages.some((m) => m.type === 'run-summary'));
    const summary = s.messages.find((m) => m.type === 'run-summary') as { status?: string } | undefined;
    check('[stream-json] the captured 500 result is an error turn with agy\'s reason',
      s.errors().some((e) => e.startsWith('Antigravity reported ERROR') && e.includes('Error 500')) && summary?.status === 'error',
      JSON.stringify(s.errors()));
  } finally {
    s.cleanup();
  }
}

// ── 28. [acp] A terminal writer takes the conversation: the Drive stops at once (#12) ──
//
// The held ACP session never sees a terminal turn and would reuse its step indices (MEASURED
// `foreign`), so the foreign line ends the Drive before it can write again.
{
  const start = 3;
  const gate = join(tmpdir(), `agy-acp-gate-${process.pid}-28`);
  const h = await newAcpDrive({ turns: [capturedTurn(ACP.turn, start, [{ awaitFile: gate }])] });
  try {
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => readFileSync(h.transcriptPath, 'utf8').includes(ACP.turn.prompt));
    await tailed(h);
    appendFileSync(h.transcriptPath, jsonl([capturedUserInput(h.nextStep(), 'typed in a terminal')]));
    await waitFor(() => !h.connection.driving && h.summaries().length === 1);
    check('[acp] a foreign prompt on the tail ends the Drive', h.connection.driving === false);
    check('[acp] the user is told the conversation was taken over',
      h.notices().some((n) => /taken over in a terminal/.test(n)), JSON.stringify(h.notices()));
    check('[acp] the turn in flight is closed cancelled', h.summaries()[0]?.status === 'cancelled', JSON.stringify(h.summaries()));
    check('[acp] the posture is observing, with takeover offered',
      h.of('metadata-update').some((m) => JSON.stringify(m.value).includes('"state":"observing"')
        && JSON.stringify(m.value).includes('"takeoverAvailable":true')));
    let refused = '';
    await h.connection.sendPrompt({ text: 'one more' }).catch((error: Error) => { refused = error.message; });
    check('[acp] a later send is refused before any row', /taken over/.test(refused) && !h.users().some((u) => u.text === 'one more'),
      refused);
    check('[acp] the child was sent nothing more', h.fake.calls('session/prompt').length === 1);
    check('[acp] the foreign prompt stays in the conversation',
      h.users().some((u) => u.text === 'typed in a terminal'), JSON.stringify(h.users()));
  } finally {
    rmSync(gate, { force: true });
    h.cleanup();
  }
}

// ── 29. [acp] The model is applied after every resume and per prompt (#15) ──
{
  const ids = ((ACP.sessionNew.models as { availableModels: Array<{ modelId: string }> }).availableModels).map((m) => m.modelId);
  const chosen = 'gemini-3.8-flash-high';
  const other = ids.find((id) => id !== chosen && id !== (ACP.sessionResume.models as { currentModelId: string }).currentModelId)!;
  check('[acp] the captured catalog offers the variant the model-mode capture launched', ids.includes(chosen), ids.join(','));
  const start = 3;
  const h = await newAcpDrive({
    turns: [
      [{ append: [capturedUserInput(start, 'first')] }, { result: ACP.turn.result }],
      [{ append: [capturedUserInput(start + 1, 'second')] }, { result: ACP.turn.result }],
    ],
  }, { model: chosen });
  try {
    await h.connection.sendPrompt({ text: 'first' });
    await waitFor(() => h.summaries().length === 1);
    const methods = h.fake.received().map((frame) => frame.msg.method).filter(Boolean);
    const setModel = h.fake.calls('session/set_model').map((frame) => (frame.msg.params as { modelId: string }).modelId);
    check('[acp] the session\'s model is set right after resume, before the mode and the prompt',
      JSON.stringify(methods.slice(1, 4)) === JSON.stringify(['session/resume', 'session/set_model', 'session/set_mode'])
        && setModel[0] === chosen,
      `${methods.join(',')} / ${setModel.join(',')}`);
    check('[acp] the row reports the applied model',
      h.connection.info.currentModel?.modelID === chosen, JSON.stringify(h.connection.info.currentModel));

    await h.connection.sendPrompt({ text: 'second', model: { providerID: AGY_PROVIDER_ID, modelID: other } });
    await waitFor(() => h.summaries().length === 2);
    const order = h.fake.received().map((frame) => frame.msg.method).filter(Boolean);
    const lastPrompt = order.lastIndexOf('session/prompt');
    check('[acp] a model chosen with a prompt is set before that prompt, on the same child',
      order[lastPrompt - 1] === 'session/set_model'
        && (h.fake.calls('session/set_model').at(-1)?.msg.params as { modelId?: string }).modelId === other
        && h.fake.launches().length === 1,
      order.join(','));

    let refused = '';
    await h.connection.sendPrompt({ text: 'third', model: { providerID: AGY_PROVIDER_ID, modelID: 'no-such-model' } });
    await waitFor(() => h.summaries().length === 3);
    refused = h.errors().at(-1) ?? '';
    check('[acp] a model agy does not offer fails that prompt with agy\'s reason, and it is never sent',
      refused.includes(ACP.setModelUnknown.message.split(':')[0]!) && h.summaries()[2]?.status === 'error'
        && h.fake.calls('session/prompt').length === 2,
      refused);
    check('[acp] the refused prompt\'s row does not linger as a pending send',
      !(await h.connection.getHistory()).some((m) => m.type === 'user-message' && (m as { text: string }).text === 'third'
        && (m as { queued?: boolean }).queued === true));
  } finally {
    h.cleanup();
  }
}

{
  // A conversation recorded on a model agy no longer offers: the launch keeps agy's model and says so.
  const retired = 'gemini-retired-model';
  const agyDefault = (ACP.sessionResume.models as { currentModelId: string }).currentModelId;
  const h = await newAcpDrive({
    turns: [[{ append: [capturedUserInput(3, 'still works')] }, { result: ACP.turn.result }]],
  }, { model: retired });
  try {
    await h.connection.sendPrompt({ text: 'still works' });
    await waitFor(() => h.summaries().length === 1);
    check('[acp] a row model agy refuses does not block the prompt',
      h.summaries()[0]?.status === 'done' && h.fake.calls('session/prompt').length === 1, JSON.stringify(h.summaries()));
    check('[acp] the session stays on agy\'s model, and the user is told',
      h.connection.info.currentModel?.modelID === agyDefault
        && h.notices().some((n) => n.includes(retired) && n.includes(agyDefault)),
      `${JSON.stringify(h.connection.info.currentModel)} ${JSON.stringify(h.notices())}`);
  } finally {
    h.cleanup();
  }
}

// ── 30. [acp] Every launch sets the mode; Auto refused runs in Default and says so (#16/#17) ──
{
  const start = 3;
  const plan = await newAcpDrive({
    turns: [
      [{ append: [capturedUserInput(start, 'plan it')] }, { result: ACP.turn.result }],
      [{ append: [capturedUserInput(start + 1, 'now edit')] }, { result: ACP.turn.result }],
    ],
  }, { mode: 'plan' });
  try {
    await plan.connection.sendPrompt({ text: 'plan it' });
    await waitFor(() => plan.summaries().length === 1);
    const modes = () => plan.fake.calls('session/set_mode').map((frame) => (frame.msg.params as { modeId: string }).modeId);
    check('[acp] the launch sets the mode the conversation was driven in', modes()[0] === 'plan', modes().join(','));
    check('[acp] currentMode follows agy\'s current_mode_update', plan.connection.info.currentMode === 'plan');
    await plan.connection.sendPrompt({ text: 'now edit', permissionMode: 'accept-edits' });
    await waitFor(() => plan.summaries().length === 2);
    const order = plan.fake.received().map((frame) => frame.msg.method).filter(Boolean);
    check('[acp] a mode chosen with a prompt is set before that prompt, on the same child',
      modes().at(-1) === 'accept-edits' && order[order.lastIndexOf('session/prompt') - 1] === 'session/set_mode'
        && plan.fake.launches().length === 1,
      `${modes().join(',')} / ${order.join(',')}`);
    check('[acp] the row reports the new mode', plan.connection.info.currentMode === 'accept-edits');
  } finally {
    plan.cleanup();
  }

  const auto = await newAcpDrive({
    autoRefused: true,
    turns: [[{ append: [capturedUserInput(start, 'go')] }, { result: ACP.turn.result }]],
  }, { mode: 'auto' });
  try {
    await auto.connection.sendPrompt({ text: 'go' });
    await waitFor(() => auto.summaries().length === 1);
    const modes = auto.fake.calls('session/set_mode').map((frame) => (frame.msg.params as { modeId: string }).modeId);
    check('[acp] Auto is asked for, and Default set when agy refuses it',
      JSON.stringify(modes) === JSON.stringify(['auto', 'default']), modes.join(','));
    check('[acp] the user is told, with agy\'s reason',
      auto.notices().some((n) => n.includes('Auto') && n.includes(ACP.setModeAutoRefused.message) && n.includes('Default')),
      JSON.stringify(auto.notices()));
    check('[acp] currentMode says Default, and the prompt still ran',
      auto.connection.info.currentMode === 'default' && auto.summaries()[0]?.status === 'done',
      `${auto.connection.info.currentMode} ${JSON.stringify(auto.summaries())}`);
  } finally {
    auto.cleanup();
  }
}

// ── 31. Approvals: the approval card over `agy acp`; none over stream-json (#27) ──
{
  const start = 3;
  const turn = ACP.permissionTurn;
  const { sessionId: _captured, ...request } = turn.request;
  const permissionPlan = (from: number): AgyAcpTurnAction[] => {
    const [user, ...rest] = reindexed(turn.transcript, from);
    return [
      { append: [user!] },
      { permission: request },
      ...turn.updatesAfter.map((update) => ({ update })),
      { append: rest },
      { result: turn.result },
    ];
  };
  const h = await newAcpDrive({ turns: [permissionPlan(start), permissionPlan(start + turn.transcript.length)] });
  try {
    await h.connection.sendPrompt({ text: turn.prompt });
    await waitFor(() => h.of('permission-request').length === 1);
    const card = h.of('permission-request')[0]!;
    const toolCall = turn.request.toolCall as { toolCallId: string; title: string; name: string };
    check('[acp] agy\'s request_permission becomes an approval card',
      card.requestId === toolCall.toolCallId && card.title === toolCall.title && card.toolName === toolCall.name
        && JSON.stringify(card.options) === '["approve","reject"]',
      JSON.stringify(card));
    check('[acp] the card names what agy will run', String(card.detail).includes('echo fixture-cmd'), String(card.detail));
    check('[acp] a client that attaches while agy waits sees the card',
      (h.connection.getPending() as Array<{ requestId?: string }>).some((m) => m.requestId === card.requestId));
    let offered = '';
    await h.connection.respondPermission(card.requestId, 'approve-session').catch((error: Error) => { offered = error.message; });
    check('[acp] a decision agy did not offer is refused', /did not offer/.test(offered), offered);
    await h.connection.respondPermission(card.requestId, 'approve');
    await waitFor(() => h.summaries().length === 1);
    const answer = h.fake.received().find((frame) => frame.msg.method === undefined && frame.msg.result !== undefined
      && JSON.stringify(frame.msg.result).includes('outcome'));
    check('[acp] approve answers agy with its allow option, as the capture did',
      JSON.stringify(answer?.msg.result) === JSON.stringify(turn.answer), JSON.stringify(answer?.msg.result));
    check('[acp] the card closes with the decision',
      h.of('permission-resolved').some((m) => m.requestId === card.requestId && m.decision === 'approve'));
    check('[acp] the approved turn completes', h.summaries()[0]?.status === 'done');

    // Unanswered, then stopped: agy is told `cancelled` (a denial) and the card closes.
    await h.connection.sendPrompt({ text: turn.prompt });
    await waitFor(() => h.of('permission-request').length === 2);
    await h.connection.runCommand('stop');
    await waitFor(() => h.summaries().length === 2);
    const answers = h.fake.received().filter((frame) => frame.msg.method === undefined && JSON.stringify(frame.msg.result ?? '').includes('outcome'));
    check('[acp] Stop answers an open approval cancelled',
      JSON.stringify(answers.at(-1)?.msg.result) === JSON.stringify({ outcome: { outcome: 'cancelled' } }),
      JSON.stringify(answers.at(-1)?.msg.result));
    check('[acp] and closes its card as decided elsewhere',
      h.of('permission-resolved').some((m) => m.decision === 'external'));
    check('[acp] the stopped turn is cancelled', h.summaries()[1]?.status === 'cancelled', JSON.stringify(h.summaries()));
  } finally {
    h.cleanup();
  }

  const s = newDrive({ init: INIT_EVENT, defaultTurn: [RESULT_OK] });
  try {
    let refused = '';
    await s.connection.respondPermission('any', 'approve').catch((error: Error) => { refused = error.message; });
    check('[stream-json] approvals are not relayed (headless agy decides by its own policy)',
      /cannot relay/.test(refused), refused);
  } finally {
    s.cleanup();
  }
}

// ── 32. Stop: session/cancel over `agy acp`; no Stop over stream-json (#29) ──
{
  const start = 3;
  const h = await newAcpDrive({
    turns: [
      [{ append: [capturedUserInput(start, 'long task')] }, { awaitCancel: true }],
      capturedTurn(ACP.turn, start + 1),
    ],
  });
  try {
    const idle = await h.connection.runCommand('stop');
    check('[acp] Stop with no turn running says so', /no turn running/.test(String((idle as { notice?: string })?.notice)),
      JSON.stringify(idle));
    await h.connection.sendPrompt({ text: 'long task' });
    await waitFor(() => h.fake.calls('session/prompt').length === 1);
    const result = await h.connection.runCommand('stop');
    check('[acp] Stop is accepted', (result as { notice?: string })?.notice === 'Stop requested.', JSON.stringify(result));
    await waitFor(() => h.summaries().length === 1);
    const cancel = h.fake.calls('session/cancel')[0];
    check('[acp] Stop sends session/cancel for this conversation',
      (cancel?.msg.params as { sessionId?: string } | undefined)?.sessionId === CONVERSATION && cancel?.msg.id === undefined,
      JSON.stringify(cancel?.msg));
    check('[acp] the cancelled response closes the turn cancelled, with no error',
      h.summaries()[0]?.status === 'cancelled' && h.errors().length === 0,
      `${JSON.stringify(h.summaries())} ${JSON.stringify(h.errors())}`);
    await h.connection.sendPrompt({ text: ACP.turn.prompt });
    await waitFor(() => h.summaries().length === 2);
    check('[acp] the next prompt runs normally', h.summaries()[1]?.status === 'done' && h.fake.launches().length === 1);
    let other = '';
    await h.connection.runCommand('compact').catch((error: Error) => { other = error.message; });
    check('[acp] other commands are refused as prompt text', /as prompt text/.test(other), other);
  } finally {
    h.cleanup();
  }
  check('[stream-json] the stream-json Drive has no Stop (the broker answers command-unsupported)',
    typeof (AgyDriveConnection.prototype as { runCommand?: unknown }).runCommand !== 'function');
}

// ── 33. [acp] Attachments: sent as captured, claimed, and shown as file cards (#30) ──
//
// Each case replays one captured prompt: the test stages the same files in the workspace inbox,
// sends the prompt the way the broker hands it over (files with their staged path), and the fake
// appends the line agy wrote for it. `two-links` (a PNG sent as a link) and `raw-uri` (an
// unencoded URI) are prompts this Drive never sends; their lines are replayed in the observe suite.
{
  const SENT = ['attach/text-image-file', 'attach/image-only', 'attach/file-only', 'attach/untrimmed-text',
    'attach-names/encoded-uri', 'attach-names/percent-uri', 'attach-names/two-images-one-file'];
  const cases = ACP.attachments.filter((entry) => SENT.includes(entry.scenario));
  check('[acp] every sent attachment case is in the capture', cases.length === SENT.length, `${cases.length}`);
  const start = 3;
  const h = await newAcpDrive({
    turns: cases.map((entry, index) => [
      { append: reindexed([entry.userInput], start + index) },
      { result: entry.result },
    ]),
  });
  try {
    for (const [index, entry] of cases.entries()) {
      const text = entry.prompt.filter((block) => block.type === 'text').map((block) => String(block.text)).join('');
      const files: FileInput[] = [];
      let image = 0;
      for (const block of entry.prompt) {
        if (block.type === 'image') {
          const name = `image-${++image}.png`;
          const path = join(h.inbox, name);
          writeFileSync(path, Buffer.from(String(block.data), 'base64'));
          files.push({ name, mimeType: String(block.mimeType), brokerPath: path });
        } else if (block.type === 'resource_link') {
          const path = fileURLToPath(String(block.uri).replace('<workspace>', h.workspace));
          writeFileSync(path, 'fixture attachment\n');
          files.push({ name: String(block.name), mimeType: String(block.mimeType), brokerPath: path });
        }
      }
      const rowsBefore = h.users().length;
      await h.connection.sendPrompt({ text, files });
      await waitFor(() => h.summaries().length === index + 1);
      await tailed(h);

      const sent = h.fake.calls('session/prompt').at(-1)?.msg.params as { prompt: Array<Record<string, unknown>> };
      const expected = JSON.parse(JSON.stringify(entry.prompt).replaceAll('<workspace>', h.workspace));
      check(`[acp] ${entry.scenario}: the blocks sent are the captured ones (text as typed, images, then links)`,
        JSON.stringify(sent.prompt) === JSON.stringify(expected), JSON.stringify(sent.prompt).slice(0, 300));

      const live = h.users().slice(rowsBefore);
      const row = live.at(-1);
      check(`[acp] ${entry.scenario}: agy's line claims the row (one key, the queued one)`,
        new Set(live.map((u) => u.key)).size === 1 && row?.key.startsWith('queued:agy:') === true
          && row.queued === undefined,
        JSON.stringify(live));
      const media = (entry.userInput.media as Array<{ uri: string; mime_type: string }> | undefined) ?? [];
      const links = entry.prompt.filter((block) => block.type === 'resource_link')
        .map((block) => fileURLToPath(String(block.uri).replace('<workspace>', h.workspace)));
      const cards = h.of('file-artifact').filter((card) => card.userMessageKey === row?.key);
      const wantPaths = [...media.map((m) => m.uri.replace('<home>', h.home)), ...links];
      check(`[acp] ${entry.scenario}: one file card per attachment under the row, images first, keyed in order`,
        JSON.stringify(cards.map((c) => c.path)) === JSON.stringify(wantPaths)
          && cards.every((c, i) => c.artifactKey === `${row?.key}:attachment:${i}`),
        JSON.stringify(cards.map((c) => [c.path, c.artifactKey])));
      check(`[acp] ${entry.scenario}: the row shows the typed words and its image count`,
        row?.text === text.trim() && (row?.imageCount ?? 0) === media.length, JSON.stringify(row));
    }

    const replay = await h.connection.getHistory();
    const liveCards = h.of('file-artifact').map((c) => `${c.userMessageKey}|${c.artifactKey}|${c.path}`);
    const replayCards = replay.filter((m) => m.type === 'file-artifact')
      .map((m) => { const c = m as { userMessageKey?: string; artifactKey?: string; path: string }; return `${c.userMessageKey}|${c.artifactKey}|${c.path}`; });
    check('[acp] a replay names every card exactly as the live tail did',
      JSON.stringify(replayCards) === JSON.stringify(liveCards), `${replayCards.length} vs ${liveCards.length}`);

    let outside = '';
    const stray = join(h.workspace, 'notes.txt');
    writeFileSync(stray, 'x');
    await h.connection.sendPrompt({ text: 'outside', files: [{ name: 'notes.txt', mimeType: 'text/plain', brokerPath: stray }] })
      .catch((error: Error) => { outside = error.message; });
    check('[acp] a file outside the workspace inbox is refused before any row',
      /outside the workspace inbox/.test(outside) && !h.users().some((u) => u.text === 'outside'), outside);
  } finally {
    h.cleanup();
  }
}

// ── 34. The transport follows the installed agy; older agy refuses attachments (#26, #30) ──
{
  const cases: Array<{ version?: string; acp: boolean }> = [
    { version: ACP.version, acp: true },
    { version: '1.6.0', acp: true },
    { version: '1.5.26', acp: false },
    { acp: false },
  ];
  for (const { version, acp } of cases) {
    const tree = buildAgyFixtureTree({ withoutSettlement: true });
    try {
      const fake = writeFakeAgyAcpBinary(join(tree.dir, 'bin'), { capture: ACP, ...(version ? { version } : {}) });
      const adapter = new AgyAdapter({ roots: tree.roots, env: { PATH: join(tree.dir, 'bin') }, trace: () => {} });
      const drive = await adapter.attach(CONVERSATION, 'resume');
      const label = version ?? 'an unreadable version';
      check(`agy ${label}: the Drive runs over ${acp ? '`agy acp`' : 'stream-json'}`,
        (drive instanceof AgyAcpDriveConnection) === acp && (drive instanceof AgyDriveConnection) === !acp);
      check(`agy ${label}: attach still starts no child (only the version probe ran)`, fake.launches().length === 0,
        JSON.stringify(fake.launches()));
      if (!acp) {
        let refused = '';
        const messages: AgentMessage[] = [];
        drive.subscribe((message) => messages.push(message));
        await drive.sendPrompt({ text: 'see attached', files: [{ name: 'notes.txt', mimeType: 'text/plain', brokerPath: '/x' }] })
          .catch((error: Error) => { refused = error.message; });
        check(`[stream-json] agy ${label}: an attachment is refused with the version it needs`,
          refused.includes(AGY_ACP_DRIVE_MIN_VERSION) && (version ? refused.includes(version) : /could not be read/.test(refused)),
          refused);
        check(`[stream-json] agy ${label}: the refused prompt leaves no row and starts nothing`,
          !messages.some((m) => m.type === 'user-message') && fake.launches().length === 0);
      }
      await drive.close();
    } finally {
      tree.cleanup();
    }
  }
  const tree = buildAgyFixtureTree({ withoutSettlement: true });
  try {
    check('the adapter takes attachments (an older agy refuses them per prompt, with the reason)',
      new AgyAdapter({ roots: tree.roots, env: { PATH: '' } }).capabilities.supportsNativeFileInput === true);
  } finally {
    tree.cleanup();
  }
}

// ── 35. Create over `agy acp`: agy names the conversation; the pending row stands in (#14) ──
{
  const tree = buildAgyFixtureTree({ withoutSettlement: true });
  try {
    const workspace = join(tree.dir, 'ws', 'new');
    mkdirSync(workspace, { recursive: true });
    const created = 'c0ffee00-0000-4000-8000-000000000a01';
    const fake = writeFakeAgyAcpBinary(join(tree.dir, 'bin'), {
      capture: ACP,
      version: ACP.version,
      models: ACP.models,
      newSessionId: created,
      transcriptPath: join(tree.roots.appData, 'brain', created, '.system_generated', 'logs', 'transcript.jsonl'),
      turns: [[{ append: [capturedUserInput(0, 'first words')] }, { result: ACP.turn.result }]],
    });
    const adapter = new AgyAdapter({ roots: tree.roots, env: { PATH: join(tree.dir, 'bin') }, trace: () => {} });
    const row = await adapter.createSession({ directory: workspace, title: 'Made in the app' });
    check('[acp] Create returns the id agy chose', row.id === created && row.title === 'Made in the app' && row.cwd === workspace,
      JSON.stringify({ id: row.id, title: row.title, cwd: row.cwd }));
    const create = fake.calls('session/new')[0]?.msg.params as { cwd?: string; mcpServers?: unknown } | undefined;
    check('[acp] Create asks agy for a session in the chosen directory',
      create?.cwd === workspace && JSON.stringify(create?.mcpServers) === '[]' && fake.launches()[0]?.cwd === workspace,
      JSON.stringify(create));

    // agy makes the conversation's brain directory at once (MEASURED `new-then-kill`), with no transcript.
    mkdirSync(join(tree.roots.appData, 'brain', created), { recursive: true });
    const rows = (await adapter.discoverSessions()).filter((r) => r.id === created);
    check('[acp] before the first prompt the roster shows one row, the app\'s',
      rows.length === 1 && rows[0]!.title === 'Made in the app' && rows[0]!.cwd === workspace, JSON.stringify(rows));

    const drive = await adapter.attach(created, 'resume');
    await drive.getHistory();
    check('[acp] the created session attaches as an `agy acp` Drive with the app\'s title and directory',
      drive instanceof AgyAcpDriveConnection && drive.info.title === 'Made in the app' && drive.info.cwd === workspace);
    const messages: AgentMessage[] = [];
    drive.subscribe((message) => messages.push(message));
    await drive.sendPrompt({ text: 'first words' });
    await waitFor(() => messages.some((m) => m.type === 'run-summary'));
    const resume = fake.calls('session/resume')[0]?.msg.params as { sessionId?: string } | undefined;
    check('[acp] the first prompt resumes agy\'s conversation', resume?.sessionId === created, JSON.stringify(resume));
    await drive.close();
    const after = (await adapter.discoverSessions()).filter((r) => r.id === created);
    check('[acp] once agy writes the transcript, the store\'s row replaces the record', after.length === 1, JSON.stringify(after));
  } finally {
    tree.cleanup();
  }

  const signedOut = buildAgyFixtureTree({ withoutSettlement: true });
  try {
    writeFakeAgyAcpBinary(join(signedOut.dir, 'bin'), { capture: ACP, version: ACP.version, signedOut: true });
    const adapter = new AgyAdapter({ roots: signedOut.roots, env: { PATH: join(signedOut.dir, 'bin') }, trace: () => {} });
    let refusal: unknown;
    await adapter.createSession({ directory: signedOut.dir }).catch((error) => { refusal = error; });
    check('[acp] Create while agy is signed out is the typed, retryable refusal',
      refusal instanceof SessionCreateTemporarilyUnavailableError
        && (refusal as SessionCreateTemporarilyUnavailableError).detailCode === 'agy-sign-in-required',
      String(refusal));
  } finally {
    signedOut.cleanup();
  }
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
