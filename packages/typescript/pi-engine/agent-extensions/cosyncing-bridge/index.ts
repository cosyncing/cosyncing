/**
 * cosyncing — Pi live bridge extension (Mode A).
 *
 * Installed globally at `~/.pi/agent/extensions/cosyncing-bridge/index.ts`, this loads inside
 * EVERY live `pi` session and relays it to the cosyncing broker so a phone/web client can view
 * and drive the SAME session the terminal is in — no second `pi` process, no JSONL corruption.
 *
 * Outbound: batches session events (status, streaming deltas, tool calls/results, finals, tokens)
 * to POST /pi/bridge/events. Inbound: long-polls GET /pi/bridge/commands and injects app prompts as
 * durable attributed custom messages (advertised skill commands are expanded to native skill
 * messages inside the extension), or
 * aborts via ctx.abort. It also registers a `send_file` tool (reuses the broker's
 * /api/tool/send_file endpoint). On shutdown it POSTs /pi/bridge/bye.
 *
 * Dormant when COSYNCING_NO_BRIDGE is set — that marks a pi the broker itself spawned (resume-under-
 * broker), which must not bridge back to the broker (a loop). See packages/typescript/pi-engine/src/bridge.ts.
 *
 * Dialect note: the pi route family, integration credential (env overrides, secrets record name and
 * `kind`), and event-source labels below are rewritten per dialect when a sibling tool's asset bytes
 * are stamped — a build-time constant per install, see bridge-asset.ts
 * piBridgeEmbeddedSourceForDialect. A sibling tool's installed extension calls its own broker routes
 * with its own integration record, never pi's.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync, readFileSync, mkdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
/*__COSYNCING_NATIVE_VERSION_IMPORT__*/

const CONFIG = readBridgeConfig();
const INTEGRATION = readPiIntegration();
// COSYNCING_BROKER and COSYNCING_PI_INTEGRATION_TOKEN remain source-development overrides. Packaged setup writes
// one owner-only integration record instead; the installed extension config never embeds a broker URL or the
// full shared broker token.
const BROKER = (process.env.COSYNCING_BROKER ?? INTEGRATION.internalUrl ?? 'http://127.0.0.1:7734').replace(/\/$/, '');
const TOKEN = (process.env.COSYNCING_PI_INTEGRATION_TOKEN ?? INTEGRATION.credential ?? '').trim();
const authHeaders = (): Record<string, string> => (TOKEN ? { 'x-cosyncing-integration-token': TOKEN } : {});
// The dialect rewrite stamps route literals, so the asset reads its own tool id from one.
const BRIDGE_TOOL = '/pi/bridge'.split('/')[1]!;
// The broker's answer to a hello whose attested native version it has not verified. This process's
// version cannot change while it runs, so that refusal is final; the other hello 409s are not.
const NATIVE_VERSION_REFUSED = 'OMP_BRIDGE_NATIVE_VERSION_UNVERIFIED';
const APPROVAL_MODE = (process.env.COSYNCING_BRIDGE_APPROVALS ?? CONFIG.approvalMode ?? 'dangerous').toLowerCase();
const CONFIGURED_APPROVAL_TIMEOUT_MS = Number(process.env.COSYNCING_BRIDGE_APPROVAL_TIMEOUT_MS ?? CONFIG.approvalTimeoutMs ?? 300_000);
// The host bounds `tool_call` handlers and fails them CLOSED, so a permission
// handler that blocks past the budget does not buy a longer approval window --
// it buys `Extension error (...cosyncing-bridge/index.ts): handler timed out
// after 30000ms` and a tool result the model cannot act on. Measured on omp
// 17.4.2: the model retried the read, retried it again, tried to write
// `xd://report_issue`, tried bash, then gave up. Four dead turns, no readable
// cause, and the configured 300_000 never reachable by construction.
//
// The budget is the host's `extensionHandlers.toolCallTimeoutMs`, default
// 30_000. That IS an operator setting, so an operator who wants a longer
// approval window raises it there and sets this to match; the two have to move
// together, because raising only one of them changes nothing. An extension
// cannot read the host's settings, hence the env override rather than a probe.
//
// Scope: this cap belongs to the `tool_call` gate ONLY. `ask_user` is a
// registered tool, and a registered tool's `execute` is not routed through the
// host's handler-timeout wrapper -- the wrapper exists precisely to stop a hung
// extension parking tool dispatch. Capping the question window there would cut
// a human's answer time from five minutes to twenty-five seconds for no reason
// the host imposes, so it keeps the configured value.
const HOST_HANDLER_BUDGET_MS = Number(process.env.COSYNCING_BRIDGE_HOST_HANDLER_BUDGET_MS ?? 30_000);
const APPROVAL_WAIT_CEILING_MS = Number.isFinite(HOST_HANDLER_BUDGET_MS) && HOST_HANDLER_BUDGET_MS > 5_000
  ? HOST_HANDLER_BUDGET_MS - 5_000
  : 25_000;
const APPROVAL_TIMEOUT_MS = Number.isFinite(CONFIGURED_APPROVAL_TIMEOUT_MS) && CONFIGURED_APPROVAL_TIMEOUT_MS > 0
  ? Math.min(CONFIGURED_APPROVAL_TIMEOUT_MS, APPROVAL_WAIT_CEILING_MS)
  : CONFIGURED_APPROVAL_TIMEOUT_MS;
const APPROVAL_TIMEOUT_CAPPED = Number.isFinite(CONFIGURED_APPROVAL_TIMEOUT_MS)
  && APPROVAL_TIMEOUT_MS !== CONFIGURED_APPROVAL_TIMEOUT_MS;
// The question window the host does not bound. Unchanged from before the cap.
const ASK_USER_TIMEOUT_MS = CONFIGURED_APPROVAL_TIMEOUT_MS;
// A `session_shutdown` handler gets its OWN budget, far smaller than the
// tool_call gate's above and not configurable from this side: the host prints
// `handler timed out after 2000ms` and moves on. This handler used to await an
// unbounded flush and then an unbounded `/pi/bridge/bye`, so under broker load
// every reviewed OMP exit -- parent, native child and approval run -- printed
// that timeout, and the shutdown REASON that tells the broker a reload from a
// quit could be lost with it. Losing it silently downgrades an explicit
// handover to disconnect-and-grace cleanup.
const SHUTDOWN_BUDGET_MS = Number(process.env.COSYNCING_BRIDGE_SHUTDOWN_BUDGET_MS ?? 2_000);
// Returned to the host rather than spent, so the handler resolves INSIDE the
// budget instead of exactly on it.
const SHUTDOWN_SAFETY_MS = 250;
// Reserved for `bye` before the flush may have the rest. `bye` carries the
// ownership boundary and cannot be reconstructed; buffered events can, from the
// native transcript on the next replay. So the transcript yields to it.
const SHUTDOWN_BYE_RESERVE_MS = 600;
// Every level the extension API sets, `max` included (Pi and omp both take it for a model that
// lists it). omp's `auto` is a selector its extension API does not take.
const PI_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const COLLAB_PROMPT_TYPE = 'collab-prompt';
const SKILL_PROMPT_TYPE = 'skill-prompt';
const REMOTE_USER_KEY_PREFIX = 'u:remote:';
const RPC_PROMPT_COMMAND = '__cosyncing_rpc_prompt';
let ownIdentity: { start: string; boot: string } | undefined;
let ownIdentityPromise: Promise<{ start: string; boot: string } | undefined> | undefined;

/** Node-compatible lifetime evidence, matching HostProcessProvider without using comm as identity. */
async function processIdentity(): Promise<{ start: string; boot: string } | undefined> {
  if (ownIdentity) return ownIdentity;
  if (!ownIdentityPromise) ownIdentityPromise = (async () => {
    try {
      if (process.platform === 'linux') {
        const stat = readFileSync('/proc/self/stat', 'utf8');
        return { start: stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]!, boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() };
      }
      const windows = process.platform === 'win32';
      const system = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      if (windows && !system) return undefined;
      const command = windows ? join(system!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'ps';
      const script = `Import-Module Microsoft.PowerShell.Utility; Import-Module CimCmdlets; (Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}').CreationDate.ToUniversalTime().ToString('o', [System.Globalization.CultureInfo]::InvariantCulture)`;
      const args = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script] : ['-o', 'lstart=', '-p', String(process.pid)];
      const start = await new Promise<string>((resolve, reject) => execFile(command, args, {
        timeout: 5000, encoding: 'utf8', windowsHide: true,
        env: windows ? { ...process.env, PSModulePath: join(system!, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } : { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
      return start ? { start, boot: '' } : undefined;
    } catch { return undefined; }
  })().then((value) => { ownIdentity = value; return value; }).finally(() => { ownIdentityPromise = undefined; });
  return ownIdentityPromise;
}

function boundedString(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

/** Exact, durable app-prompt carrier. Requiring every provenance field prevents an unrelated
 *  extension/custom row from claiming an app optimistic identity. */
function collabPromptCorrelation(message: any): { messageKey: string; clientKey?: string; sentAt: number } | undefined {
  // OMP preserves attribution; Pi 0.78.1 drops it while retaining the exact extension details.
  // Reject an explicit non-user attribution, but accept its known legacy omission.
  if (
    message?.customType !== COLLAB_PROMPT_TYPE
    || (message?.attribution !== undefined && message.attribution !== 'user')
  ) return undefined;
  const details = message?.details;
  if (!details || typeof details !== 'object' || details.from !== 'cosyncing') return undefined;
  const messageKey = boundedString(details.messageKey);
  if (!messageKey?.startsWith(REMOTE_USER_KEY_PREFIX)) return undefined;
  const clientKey = details.clientKey == null ? undefined : boundedString(details.clientKey);
  if (details.clientKey != null && !clientKey) return undefined;
  const sentAt = timeMs(details.sentAt);
  if (sentAt === undefined) return undefined;
  return { messageKey, ...(clientKey ? { clientKey } : {}), sentAt };
}

/** Compact transcript identity for the native expanded skill envelope. Never mirror the expanded
 *  skill body into the user bubble: the invocation is the user's action, while the body is injected
 *  model context. */
function skillPromptInvocation(message: any): { text: string; sentAt?: number } | undefined {
  if (
    message?.customType !== SKILL_PROMPT_TYPE
    || message?.display !== true
    || (message?.attribution !== undefined && message.attribution !== 'user')
  ) return undefined;
  const details = message?.details;
  if (!details || typeof details !== 'object') return undefined;
  const name = boundedString(details.name, 128);
  const path = boundedString(details.path, 4096);
  const args = details.args == null ? undefined : boundedString(details.args, 4096);
  // Cosyncing-injected skills carry a durable details clock; terminal-native skill prompts do not.
  const sentAt = timeMs(details.sentAt) ?? timeMs(message.timestamp);
  if (
    !name
    || !/^[A-Za-z0-9._:-]+$/.test(name)
    || !path
    || !isAbsolute(path)
    || (details.args != null && !args)
    || !Number.isInteger(details.lineCount)
    || details.lineCount < 0
    || details.lineCount > 1_000_000
  ) return undefined;
  return {
    text: `/skill:${name}${args ? ` ${args}` : ''}`,
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

function timeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Preserve Pi's native context snapshot without deriving it from cumulative session totals. */
function contextUsageEvent(ctx: any): { t: 'context-usage'; value: { tokens: number; contextWindow: number } } | undefined {
  let value: any;
  try {
    value = ctx?.getContextUsage?.();
  } catch {
    return undefined;
  }
  const tokens = value?.tokens;
  const contextWindow = value?.contextWindow;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return undefined;
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  return { t: 'context-usage', value: { tokens, contextWindow } };
}

export default function (pi: ExtensionAPI) {
  if (process.env.COSYNCING_NO_BRIDGE) {
    // Native RPC accepts only a plain prompt string, which cannot persist the app's correlation.
    // Register one broker-child-only transport command that injects the same durable custom row as
    // the live bridge. It never appears in a user's terminal session, and the adapter filters it
    // from the broker-owned child's command palette.
    pi.registerCommand(RPC_PROMPT_COMMAND, {
      handler: async (args: string, ctx: { isIdle(): boolean }) => {
        if (!args || args.length > 24 * 1024 * 1024 || !/^[A-Za-z0-9_-]+$/.test(args)) {
          throw new Error('Cosyncing RPC prompt payload is invalid.');
        }
        let payload: any;
        try {
          payload = JSON.parse(Buffer.from(args, 'base64url').toString('utf8'));
        } catch {
          throw new Error('Cosyncing RPC prompt payload is invalid.');
        }
        const text = typeof payload?.text === 'string' && payload.text.length <= 8 * 1024 * 1024
          ? payload.text
          : undefined;
        const messageKey = boundedString(payload?.messageKey);
        const clientKey = payload?.clientKey == null ? undefined : boundedString(payload.clientKey);
        const sentAt = timeMs(payload?.sentAt);
        const rawImages = Array.isArray(payload?.images) ? payload.images : [];
        const images = rawImages.map((image: any) => ({
          type: 'image' as const,
          data: typeof image?.data === 'string' ? image.data : '',
          mimeType: typeof image?.mimeType === 'string' ? image.mimeType : '',
        }));
        if (
          text === undefined
          || (!text.trim() && images.length === 0)
          || !messageKey?.startsWith(REMOTE_USER_KEY_PREFIX)
          || (payload?.clientKey != null && !clientKey)
          || sentAt === undefined
          || images.length > 16
          || images.some((image: any) => !image.data || !/^image\/[A-Za-z0-9.+-]+$/.test(image.mimeType))
        ) {
          throw new Error('Cosyncing RPC prompt payload is invalid.');
        }
        const content = images.length
          ? [...(text ? [{ type: 'text' as const, text }] : []), ...images]
          : text;
        pi.sendMessage({
          customType: COLLAB_PROMPT_TYPE,
          content,
          display: true,
          attribution: 'user',
          details: {
            from: 'cosyncing',
            messageKey,
            sentAt,
            ...(clientKey ? { clientKey } : {}),
          },
        }, {
          triggerTurn: true,
          ...(ctx.isIdle() ? {} : { deliverAs: 'steer' as const }),
        });
      },
    });
    return; // broker-owned child: no self-bridge
  }

  let id: string | undefined; // bridge session id (broker-assigned; base64url of the session file)
  let alive = false;
  let ended = false; // session_shutdown fired — stop re-hello attempts for good
  // Streaming key namespace. Pi's event stream carries NO message.id (always undefined in 0.78.1),
  // so this counter IS the per-turn key. It MUST advance on `turn_start` (fires once per LLM turn),
  // NOT `agent_start` (fires once per agent RUN). A single run can batch several queued prompts into
  // one run with one agent_start but N turn_starts; keying off agent_start kept `turn` constant, so
  // every reply's deltas collided on one key and the app merged them into a single bubble (later
  // turns vanished). See docs/project/implementation-status.md
  let turn = 0;
  /** The OPEN user turn — one summary per USER TURN, mirroring buildHistory (and the broker's
   *  JSONL mapper): a user message_start closes the previous turn and opens its own, a terminal
   *  stopReason closes at that message_end, agent_end closes whatever remains. One summary per
   *  RUN diverged from every reload as soon as a run batched queued steer/follow-up turns. */
  let currentRun:
    | {
        key: string;
        turnId: string;
        userMessageKey?: string;
        startedAt?: number;
        sawAssistantActivity?: boolean;
        lastAssistant?: { stopReason?: string; errored: boolean; completedAt?: number };
      }
    | undefined;
  /** When the current RUN began (agent_start). Only the FALLBACK turn anchor consumes it — the
   *  authoritative anchor is the opening user message itself. */
  let agentStartAt: number | undefined;
  /** Usage summed across the OPEN TURN's message_ends, reported on that turn's summary. */
  let currentRunTokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } | undefined;
  /** Usage entries (Pi's cache warms, omp's model usage) already counted, by entry id. */
  let countedUsage = new Set<string>();
  /** How far the session's entries were swept for usage, and the id of the last entry swept: a
   *  list that is shorter or holds another entry there is another session's, swept again whole. */
  let usageSwept = 0;
  let usageSweptId: string | undefined;
  let retryActive = false;
  let lastUserMessageKey: string | undefined;
  // Per-user-message key counter. Pi's UserMessage has NO id field (message_start emits a bare
  // Message), so we mint a stable `u<n>` key ourselves — without it the app can't dedupe a user
  // bubble and the in-attach-window history-push-plus-emit double-renders it. Seeded at session_start
  // from the count of existing user messages so live keys continue ABOVE the backfilled ones and a
  // reload (module restarts at 0) can't collide a new bubble onto a pre-reload one (mirrors `turn`).
  let userKeySeq = 0;
  let lastCtx: any; // most recent handler ctx — used to abort from the (ctx-less) poll loop
  let registrationEvents: { epoch: string; events: any[] } | undefined;
  let epoch = randomUUID();
  let generationAbort = new AbortController();
  let commandPollAbort = new AbortController();
  let generationFile: string | undefined;
  let pendingLifecycle = new Map<string, any>();
  let lastPostError: string | undefined;
  let helloRejected = false;
  let presenceFile: string | undefined;
  let presenceWarning: string | undefined;
  let presenceRetryAt = 0;
  let bridgeStatusText = '';
  const setBridgeStatus = (value: string, ctx = lastCtx): void => {
    bridgeStatusText = value;
    try { ctx?.ui?.setStatus?.('cosyncing', presenceWarning ? `${value} · ${presenceWarning}` : value); } catch { /* UI cannot change delivery success */ }
  };
  const adoptContext = (ctx: any): boolean => {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file && file !== generationFile) return false;
    lastCtx = ctx;
    return true;
  };
  const buf: any[] = []; // outbound event batch
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** Preserve native event order across batches. Without a chain, a timer flush
   *  and a size-triggered flush can POST concurrently, letting a later terminal
   *  summary reach the broker before the earlier running summary. */
  let flushChain: Promise<void> = Promise.resolve();
  // Tool-call args by callId — Pi's tool_execution_end carries no args, but the broker needs them to
  // recover the edited file's path for the canonical tool-result `path` chip. Cached at start, read
  // (and cleared) at end. See enrichPiToolResult in
  // packages/typescript/pi-engine/src/implementation.ts.
  const toolArgs = new Map<string, any>();
  const pendingPermissions = new Map<string, { resolve: (ok: boolean) => void; cleanup: () => void; scope: string }>();
  const pendingQuestions = new Map<string, { resolve: (answers: string[][] | null) => void; cleanup: () => void }>();
  // A terminal answer can race an already-queued app answer. Remember settled bridge questions so
  // the late command is ignored instead of being misclassified as an unresolvable native Pi dialog.
  const settledQuestions = new Set<string>();
  const approvedScopes = new Set<string>();

  // Pi may make the first tool call immediately after session_start, while the asynchronous bridge
  // hello is still one fetch microtask away from assigning `id`. Give that startup/re-link race a
  // short grace instead of falsely reporting "Not bridged" on an otherwise healthy connection.
  const waitForBridge = async (timeoutMs = 1500): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (!id && !ended && Date.now() < deadline) await sleep(25);
    return !!id;
  };

  const isBusyNow = (): boolean => {
    try {
      return !!lastCtx && typeof lastCtx.isIdle === 'function' && !lastCtx.isIdle();
    } catch {
      return false;
    }
  };

  const normalizeDeliverAs = (requested?: string): 'steer' | 'followUp' | undefined => {
    if (requested === 'steer' || requested === 'followUp') return requested;
    if (requested === 'nextTurn') return 'followUp';
    return isBusyNow() ? 'steer' : undefined;
  };

  const injectUserMessage = async (
    text: string,
    messageKey: unknown,
    clientKey: unknown,
    sentAt: unknown,
    requestedDeliverAs?: string,
  ): Promise<void> => {
    const durableMessageKey = boundedString(messageKey);
    const durableClientKey = clientKey == null ? undefined : boundedString(clientKey);
    const durableSentAt = timeMs(sentAt);
    if (
      !durableMessageKey?.startsWith(REMOTE_USER_KEY_PREFIX)
      || (clientKey != null && !durableClientKey)
      || durableSentAt === undefined
    ) {
      emit({ t: 'error', message: 'Remote input was rejected: missing or invalid durable correlation.' });
      return;
    }
    const deliverAs = normalizeDeliverAs(requestedDeliverAs);
    const message = {
      customType: COLLAB_PROMPT_TYPE,
      content: text,
      display: true,
      attribution: 'user' as const,
      details: {
        from: 'cosyncing',
        messageKey: durableMessageKey,
        sentAt: durableSentAt,
        ...(durableClientKey ? { clientKey: durableClientKey } : {}),
      },
    };
    try {
      pi.sendMessage(message, { triggerTurn: true, ...(deliverAs ? { deliverAs } : {}) });
      return;
    } catch (first) {
      // Pi throws if the agent started streaming after the broker queued the command but before this
      // extension injected it. Retry once using Pi's streaming-safe path, then make failure visible.
      if (!deliverAs) {
        try {
          pi.sendMessage(message, { triggerTurn: true, deliverAs: 'steer' });
          return;
        } catch (second) {
          emit({ t: 'error', message: `Remote input was not delivered: ${oneLine(second)}` });
          return;
        }
      }
      emit({ t: 'error', message: `Remote input was not delivered: ${oneLine(first)}` });
    }
  };

  /** Expand only a skill the native resource loader already admitted and the bridge advertised.
   *  OMP's sendUserMessage deliberately sets expandPromptTemplates:false, so forwarding `/skill:*`
   *  literally would send the command token to the model. Reproduce OMP's native skill-prompt
   *  envelope instead; unmeasured prompt templates remain unadvertised. */
  const injectSkillCommand = async (name: string, args: string, requestedDeliverAs?: string): Promise<void> => {
    const skillName = name.startsWith('skill:') ? name.slice('skill:'.length) : '';
    const skills = availableSkills(lastCtx);
    const skill = skillName ? skills.find((candidate) => candidate?.name === skillName) : undefined;
    if (!skill || typeof skill.filePath !== 'string' || typeof skill.baseDir !== 'string') {
      emit({ t: 'error', message: `Remote command was not delivered: skill /${name} is unavailable.` });
      return;
    }
    let body: string;
    try {
      // This asset is loaded in-process by BOTH hosts, and they do not share a runtime: omp is
      // `#!/usr/bin/env bun`, but Pi is `#!/usr/bin/env node` with `engines.node >= 22.19.0`.
      // `Bun.file` is therefore undefined under Pi; the ReferenceError was caught two lines below
      // and surfaced as "Remote command was not delivered: Bun is not defined", so every
      // app-invoked skill command failed there. `node:fs` is already imported and works on both.
      body = readFileSync(skill.filePath, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
    } catch (error) {
      emit({ t: 'error', message: `Remote command was not delivered: ${oneLine(error)}` });
      return;
    }
    const trimmedArgs = args.trim();
    const content = [
      `[IMPORTANT: User invoked the "${skillName}" skill; follow its instructions. Full skill below.]`,
      '',
      body,
      '',
      '---',
      '',
      `[Skill directory: ${skill.baseDir}]`,
      'Resolve relative paths in this skill (e.g. `scripts/foo.js`, `templates/config.yaml`) against this absolute directory; read referenced assets and templates; run scripts with the terminal tool when skill instructions call for it.',
      ...(trimmedArgs ? [`User: ${trimmedArgs}`] : []),
    ].join('\n').trim();
    const deliverAs = normalizeDeliverAs(requestedDeliverAs);
    const invocationSentAt = Date.now();
    const message = {
      customType: SKILL_PROMPT_TYPE,
      content,
      display: true,
      attribution: 'user',
      details: {
        name: skillName,
        path: skill.filePath,
        ...(trimmedArgs ? { args: trimmedArgs } : {}),
        lineCount: body ? body.split('\n').length : 0,
        sentAt: invocationSentAt,
      },
    };
    try {
      pi.sendMessage(message, { triggerTurn: true, ...(deliverAs ? { deliverAs } : {}) });
      return;
    } catch (first) {
      if (!deliverAs) {
        try {
          pi.sendMessage(message, { triggerTurn: true, deliverAs: 'steer' });
          return;
        } catch (second) {
          emit({ t: 'error', message: `Remote command was not delivered: ${oneLine(second)}` });
          return;
        }
      }
      emit({ t: 'error', message: `Remote command was not delivered: ${oneLine(first)}` });
    }
  };

  const normalizeThinkingLevel = (value: unknown): string | undefined => {
    const level = typeof value === 'string' ? value.trim() : '';
    return PI_THINKING_LEVELS.has(level) ? level : undefined;
  };

  const currentThinkingLevel = (): string | undefined => {
    try {
      return normalizeThinkingLevel(pi.getThinkingLevel?.());
    } catch {
      return undefined;
    }
  };

  const modelPayload = (model: any, thinkingLevel?: string): any | undefined => {
    if (!model?.id) return undefined;
    return {
      providerID: String(model.provider ?? ''),
      modelID: String(model.id),
      label: String(model.name ?? model.id),
      reasoning: model.reasoning === true,
      thinking: model.thinking && typeof model.thinking === 'object' ? model.thinking : undefined,
      thinkingLevelMap: model.thinkingLevelMap && typeof model.thinkingLevelMap === 'object' ? model.thinkingLevelMap : undefined,
      contextWindow: typeof model.contextWindow === 'number' && model.contextWindow > 0 ? model.contextWindow : undefined,
      ...(thinkingLevel ? { reasoningEffort: thinkingLevel } : {}),
    };
  };

  const modelCatalog = (ctx: any): any[] => {
    try {
      return (ctx?.modelRegistry?.getAvailable?.() ?? [])
        .map((m: any) => modelPayload(m))
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const relayModelState = (ctx: any): void => {
    if (!id) return;
    const thinkingLevel = currentThinkingLevel();
    emit({ t: 'model', model: modelPayload(ctx?.model, thinkingLevel), thinkingLevel, models: modelCatalog(ctx) });
  };

  const applyModel = async (providerID: string, modelID: string, reasoningEffort?: string): Promise<void> => {
    const ctx = lastCtx;
    const model = ctx?.modelRegistry?.find?.(providerID, modelID);
    if (!model) {
      emit({ t: 'error', message: `Model not found: ${providerID}/${modelID}` });
      return;
    }
    const modelEpoch = epoch;
    const ok = await pi.setModel(model);
    if (epoch !== modelEpoch) return;
    if (!ok) {
      emit({ t: 'error', message: `Model switch failed: no API key for ${providerID}/${modelID}` });
      return;
    }
    const effort = normalizeThinkingLevel(reasoningEffort);
    if (effort) pi.setThinkingLevel(effort as any);
    relayModelState(ctx ? { ...ctx, model } : { model });
  };

  /** Each generation owns its requests; shutdown cancels uploads before sending its fence. */
  const post = async (path: string, body: any, timeoutMs?: number, signal?: AbortSignal): Promise<any> => {
    const requestEpoch = body?.epoch;
    let responseStatus: number | undefined;
    let rejectedOwner = false;
    let unsupportedVersion = false;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = timeoutMs !== undefined && timeoutMs > 0 ? setTimeout(abort, timeoutMs) : undefined;
    try {
      const serialized = JSON.stringify(body);
      const bytes = Buffer.from(serialized, 'utf8');
      if (bytes.length > 32 * 1024 * 1024) throw new Error('bridge payload exceeds 32 MiB');
      const fragmented = bytes.length > 512 * 1024 && /\/(hello|events)$/.test(path);
      const transferId = randomUUID();
      const count = fragmented ? Math.ceil(bytes.length / (128 * 1024)) : 1;
      let value: any;
      for (let index = 0; index < count; index++) {
        const payload = fragmented ? JSON.stringify({ bridgeChunk: {
          transferId, epoch: requestEpoch, index, count, totalBytes: bytes.length,
          data: bytes.subarray(index * 128 * 1024, (index + 1) * 128 * 1024).toString('base64'),
        } }) : serialized;
        const r = await fetch(`${BROKER}${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(),
            ...(fragmented ? { 'x-cosyncing-bridge-transfer': '1' } : {}) }, body: payload, signal: controller.signal,
        });
        if (!r.ok) {
          responseStatus = r.status;
          if (r.status === 409 && path.endsWith('/hello')) {
            const rejection: any = await r.json().catch(() => ({}));
            rejectedOwner = typeof rejection?.error === 'string' && rejection.error.startsWith('session already bridged by another terminal');
            // Keyed on the broker's code, never the bare status: another terminal owning the session,
            // a runtime the broker cannot use yet, or a store collision can all clear while this runs.
            unsupportedVersion = rejection?.code === NATIVE_VERSION_REFUSED;
          }
          throw new Error(`HTTP ${r.status}`);
        }
        value = await r.json().catch(() => ({}));
        if (fragmented && index < count - 1 && value?.pending !== true) throw new Error('broker does not support bridge transfers');
      }
      if (requestEpoch === epoch && !ended) {
        if (lastPostError && alive) setBridgeStatus('📱 bridged');
        lastPostError = undefined;
      }
      return value;
    } catch (error) {
      if (requestEpoch === epoch && !ended && !signal?.aborted) {
        const version = unsupportedVersion ? boundedString(body?.nativeVersion, 64) : undefined;
        const detail = unsupportedVersion
          ? `${version ? `${BRIDGE_TOOL} ${version}` : `this ${BRIDGE_TOOL} version`} is not supported`
          : rejectedOwner ? 'another terminal is bridged; close it or /reload after it exits'
          : error instanceof Error && /^(HTTP \d+|bridge payload exceeds 32 MiB|broker does not support bridge transfers)$/.test(error.message)
            ? error.message : 'network request failed';
        lastPostError = `${path}: ${detail}`;
        setBridgeStatus(unsupportedVersion ? `📱 not synced: ${detail}` : `📱 disconnected: ${detail}`);
        // A version refusal answers the small admission hello, so it ends the loop there too.
        if (path.endsWith('/hello') && (unsupportedVersion || (body?.prepare !== true
          && (detail === 'bridge payload exceeds 32 MiB' || [400, 401, 403, 405, 410, 413, 415, 422].includes(responseStatus ?? 0))))) helloRejected = true;
      }
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };

  /** Wait for `work`, but never past `ms`. Resolves true only if the work won.
   *  The loser is ABANDONED, not cancelled: the point is to stop this handler
   *  overrunning the host's budget, and every `post` already swallows its own
   *  failures, so nothing here can surface as an unhandled rejection. */
  const waitAtMost = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
    if (!(ms > 0)) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work.then(() => true, () => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const lifecycleKey = (ev: any): string | undefined => ev?.t === 'status' ? 'status'
    : ev?.t === 'run-summary' ? `${ev.key}:${ev.status === 'running' ? 'start' : 'end'}` : undefined;
  const emit = (ev: any, expected = epoch): void => {
    if (expected !== epoch) return;
    const key = lifecycleKey(ev);
    if (key) {
      pendingLifecycle.set(key, ev);
      // Older turns remain in the native transcript; bye only carries a bounded recovery tail.
      while (pendingLifecycle.size > 65 || Buffer.byteLength(JSON.stringify([...pendingLifecycle.values()])) > 64 * 1024) {
        pendingLifecycle.delete(pendingLifecycle.keys().next().value!);
      }
    }
    if (!id) { if (registrationEvents?.epoch === epoch) registrationEvents.events.push(ev); return; }
    buf.push(ev);
    if (buf.length >= 32) return void flush();
    if (!flushTimer) flushTimer = setTimeout(flush, 60);
  };

  const flush = async (): Promise<void> => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
    if (!id || !buf.length) return flushChain;
    const flushId = id, flushEpoch = epoch, signal = generationAbort.signal, lifecycle = pendingLifecycle;
    const events = buf.splice(0, buf.length);
    flushChain = flushChain.then(async () => {
      if (signal.aborted) return;
      const result = await post('/pi/bridge/events', { id: flushId, epoch: flushEpoch, events }, undefined, signal);
      if (result) for (const ev of events) {
        const key = lifecycleKey(ev);
        if (key && lifecycle.get(key) === ev) lifecycle.delete(key);
      }
    });
    await flushChain;
  };

  const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

  const pollLoop = async (expected: string, signal: AbortSignal): Promise<void> => {
    while (!signal.aborted && epoch === expected && alive && id) {
      ensurePresence();
      let commands: any[] = [];
      try {
        const r = await fetch(`${BROKER}/pi/bridge/commands?id=${encodeURIComponent(id)}&epoch=${encodeURIComponent(expected)}`, { headers: authHeaders(), signal });
        if (ended || signal.aborted || epoch !== expected) return;
        if (r.status === 404 || r.status === 410) {
          alive = false;
          id = undefined;
          setBridgeStatus('📱 re-linking…');
          return;
        }
        if (!r.ok) {
          // Any other refusal (an omp runtime the broker cannot use right now, a credential it no
          // longer accepts) answers at once; without this backoff the poll spun on it.
          await pause(1500, signal);
          continue;
        }
        commands = (await r.json())?.commands ?? [];
      } catch {
        await pause(1500, signal);
        continue;
      }
      if (signal.aborted || epoch !== expected) return;
      for (const c of commands) {
        if (signal.aborted || epoch !== expected) return;
        try {
          if (c.kind === 'prompt' && c.text) {
            await injectUserMessage(c.text, c.messageKey, c.clientKey, c.sentAt, c.deliverAs);
          } else if (c.kind === 'command' && c.name) {
            await injectSkillCommand(String(c.name), String(c.args ?? ''), c.deliverAs);
          } else if (c.kind === 'abort') {
            lastCtx?.abort?.();
          } else if (c.kind === 'permission' && c.requestId) {
            resolvePermission(String(c.requestId), c.decision);
          } else if (c.kind === 'answer' || c.kind === 'reject-question') {
            const requestId = c.requestId ? String(c.requestId) : '';
            if (requestId && pendingQuestions.has(requestId)) {
              resolveQuestion(requestId, c.kind === 'reject-question' ? null : c.answers ?? []);
            } else if (requestId && settledQuestions.has(requestId)) {
              // The native Pi dialog won the race and already closed the app card.
            } else if (requestId) {
              // Pi native TUI select/input dialogs are still terminal-only because the extension API does
              // not receive those events. Only bridge-originated `ask_user` tool questions are resolvable.
              emit({ t: 'question-resolved', requestId });
              emit({ t: 'error', message: 'Answer interactive questions in the Pi terminal — a synced (bridged) Pi session relays permission prompts but not select/input dialogs.' });
            }
          } else if (c.kind === 'set-model' && c.modelID) {
            await applyModel(String(c.providerID ?? ''), String(c.modelID), c.reasoningEffort);
          } else if (c.kind === 'set-thinking-level' && c.reasoningEffort) {
            const effort = normalizeThinkingLevel(c.reasoningEffort);
            if (effort) {
              pi.setThinkingLevel(effort as any);
              relayModelState(lastCtx);
            }
          }
        } catch {
          /* ignore a bad command */
        }
      }
    }
  };

  const resolvePermission = (requestId: string, decision?: string): void => {
    const pending = pendingPermissions.get(requestId);
    if (!pending) return;
    pendingPermissions.delete(requestId);
    pending.cleanup();
    const ok = decision === 'approve' || decision === 'approve-session';
    if (decision === 'approve-session') approvedScopes.add(pending.scope);
    emit({ t: 'permission-resolved', requestId, decision: ok ? decision : 'reject' });
    pending.resolve(ok);
  };

  const resolveQuestion = (requestId: string, answers: string[][] | null): void => {
    const pending = pendingQuestions.get(requestId);
    if (!pending) return;
    pending.resolve(answers);
  };

  const canAskUserInTerminal = (params: any, ctx: any): boolean => {
    if (ctx?.mode && ctx.mode !== 'tui') return false;
    if (ctx?.hasUI === false) return false;
    const options = Array.isArray(params?.options) ? params.options : [];
    return options.length > 0
      ? typeof ctx?.ui?.select === 'function'
      : typeof ctx?.ui?.input === 'function';
  };

  const askUserInTerminal = async (params: any, ctx: any, signal: AbortSignal): Promise<string[][] | null> => {
    const options = (Array.isArray(params?.options) ? params.options : []).map((option: any) => ({
      label: typeof option === 'string' ? option : String(option?.label ?? ''),
      description: typeof option === 'string' || option?.description == null ? undefined : String(option.description),
    }));
    const question = String(params?.question ?? 'Input requested');
    const header = params?.header ? String(params.header) : '';
    const title = header ? `${header}: ${question}` : question;

    if (options.length === 0) {
      const answer = await ctx.ui.input(title, undefined, { signal });
      return answer === undefined ? null : [[answer]];
    }

    const usedDisplays = new Set<string>();
    const choices = options.map((option: { label: string; description?: string }, index: number) => {
      const base = option.description ? `${option.label} — ${option.description}` : option.label;
      let display = base;
      if (usedDisplays.has(display)) display = `${base} (${index + 1})`;
      usedDisplays.add(display);
      return { display, label: option.label };
    });

    if (params?.multiple !== true) {
      const selected = await ctx.ui.select(title, choices.map((choice: { display: string }) => choice.display), { signal });
      if (selected === undefined) return null;
      return [[choices.find((choice: { display: string }) => choice.display === selected)?.label ?? selected]];
    }

    const selectedLabels: string[] = [];
    const remaining = [...choices];
    let doneLabel = 'Done';
    while (usedDisplays.has(doneLabel)) doneLabel = `✓ ${doneLabel}`;
    while (remaining.length > 0) {
      const selected = await ctx.ui.select(
        selectedLabels.length === 0 ? title : `${title} (${selectedLabels.length} selected)`,
        [...remaining.map((choice: { display: string }) => choice.display), doneLabel],
        { signal },
      );
      if (selected === undefined) return null;
      if (selected === doneLabel) break;
      const index = remaining.findIndex((choice: { display: string }) => choice.display === selected);
      if (index < 0) continue;
      selectedLabels.push(remaining[index]!.label);
      remaining.splice(index, 1);
    }
    return [selectedLabels];
  };

  const askUser = (params: any, ctx: any, mirrorToApp: boolean): Promise<string[][] | null> => {
    const requestEpoch = epoch;
    const emitQuestion = (event: any) => emit(event, requestEpoch);
    const requestId = `ca-q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const options = Array.isArray(params?.options) ? params.options : [];
    return new Promise((resolve) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const dialogAbort = new AbortController();
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        ctx?.signal?.removeEventListener?.('abort', onAbort);
        dialogAbort.abort();
      };
      const finish = (answers: string[][] | null) => {
        if (settled) return;
        settled = true;
        if (mirrorToApp) {
          pendingQuestions.delete(requestId);
          settledQuestions.add(requestId);
        }
        cleanup();
        if (mirrorToApp) emitQuestion({ t: 'question-resolved', requestId });
        resolve(answers);
      };
      const onAbort = () => finish(null);
      if (ASK_USER_TIMEOUT_MS > 0) timeout = setTimeout(() => finish(null), ASK_USER_TIMEOUT_MS);
      ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
      if (mirrorToApp) {
        pendingQuestions.set(requestId, { resolve: (answers) => finish(answers), cleanup });
        emitQuestion({
          t: 'question-request',
          requestId,
          questions: [{
            header: params?.header ? String(params.header) : undefined,
            question: String(params?.question ?? 'Input requested'),
            options: options.map((o: any) => typeof o === 'string' ? { label: o } : { label: String(o?.label ?? ''), description: o?.description == null ? undefined : String(o.description) }),
            multiple: params?.multiple === true,
          }],
        });
      }
      if (canAskUserInTerminal(params, ctx)) {
        void askUserInTerminal(params, ctx, dialogAbort.signal)
          .then((answers) => finish(answers))
          .catch(() => {
            if (!mirrorToApp) finish(null);
          });
      }
    });
  };

  // `expired` is kept distinct from `reject` so the blocked tool can say the
  // approval was never answered rather than claim someone denied it.
  const requestPermission = (event: any, ctx: any, scope: string): Promise<'approve' | 'reject' | 'expired'> => {
    const requestEpoch = epoch;
    const emitPermission = (event: any) => emit(event, requestEpoch);
    const requestId = `ca-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<'approve' | 'reject' | 'expired'>((resolve) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        ctx?.signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = (verdict: 'approve' | 'reject' | 'expired') => {
        if (!pendingPermissions.has(requestId)) return;
        pendingPermissions.delete(requestId);
        cleanup();
        // An expiry is not a rejection, and the card the human looks at should
        // not say it was. `reject` renders as "Rejected" against a request
        // nobody touched, and the cap makes that a 25-second wait rather than a
        // five-minute one. `external` is the existing wire value for "settled,
        // but not by you, and no user choice is being reported" -- which is
        // exactly what a timeout is. The tool result carries the specifics.
        emitPermission({
          t: 'permission-resolved',
          requestId,
          decision: verdict === 'approve' ? 'approve' : verdict === 'expired' ? 'external' : 'reject',
        });
        resolve(verdict);
      };
      const onAbort = () => finish('reject');
      if (APPROVAL_TIMEOUT_MS > 0) timeout = setTimeout(() => finish('expired'), APPROVAL_TIMEOUT_MS);
      ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
      // `resolvePermission` deletes the entry before calling this, so it must
      // resolve directly rather than route back through the membership check.
      pendingPermissions.set(requestId, {
        resolve: (ok: boolean) => resolve(ok ? 'approve' : 'reject'),
        cleanup,
        scope,
      });
      emitPermission({
        t: 'permission-request',
        requestId,
        toolName: String(event?.toolName ?? 'tool'),
        title: permissionTitle(event),
        detail: permissionDetail(event),
      });
    });
  };

  // ── lifecycle: announce on start, tear down on shutdown ──
  const sayHello = async (expected: string, signal: AbortSignal): Promise<boolean> => {
    const ctx = lastCtx;
    const sessionFile = generationFile;
    if (!ctx || !sessionFile || ctx.sessionManager?.getSessionFile?.() !== sessionFile
      || ended || epoch !== expected || signal.aborted || helloRejected) return false;
    turn = entryCount(ctx);
    userKeySeq = countUserMessages(ctx);
    const thinkingLevel = currentThinkingLevel();
    const model = ctx.model;
    const nativeId = ctx.sessionManager.getSessionId?.();
    const metadata = {
      epoch: expected, sessionFile,
      ...(nativeId ? { nativeId } : {}),
      /*__COSYNCING_NATIVE_VERSION_PAYLOAD__*/
      cwd: ctx.cwd, title: sessionFile.split('/').pop(),
      model: modelPayload(model, thinkingLevel), thinkingLevel,
    };
    const prepared = await post('/pi/bridge/hello', { ...metadata, prepare: true, running: isBusyNow() }, undefined, signal);
    if (!prepared?.id || ended || epoch !== expected || signal.aborted
      || ctx.sessionManager?.getSessionFile?.() !== sessionFile) return false;
    const held = new Set<string>();
    const history = [...buildHistory(ctx, held), ...([contextUsageEvent(ctx)].filter(Boolean))];
    // The backfill counted the usage written so far, except what waits for the next turn; live
    // sweeps count the rest, into that turn, starting from the first entry still waiting.
    const written = sessionEntries(ctx);
    countedUsage = new Set(written.filter((entry: any) => entry?.id != null && entryUsage(entry))
      .map((entry: any) => String(entry.id)).filter((id: string) => !held.has(id)));
    const firstHeld = written.findIndex((entry: any) => entry?.id != null && held.has(String(entry.id)));
    markUsageSwept(written, firstHeld < 0 ? written.length : firstHeld);
    const running = isBusyNow();
    const restored = history.findLast((event: any) => event.t === 'run-summary' && event.status === 'running');
    // Reconstruct the OPEN turn, not just its replay row. A fresh extension may join while a
    // tool is outstanding; its next final/end must close this user's original key and clock.
    if (running && !currentRun && restored) {
      const branch = currentBranchEntries(ctx);
      const userIndex = branch.findLastIndex((entry: any) =>
        entry?.type === 'message' && entry.message?.role === 'user'
        || entry?.type === 'custom_message' && !!(collabPromptCorrelation(entry) || skillPromptInvocation(entry)));
      const last = branch.slice(userIndex + 1).findLast((entry: any) => entry?.message?.role === 'assistant'
        && !assistantRetryIsSuperseded(entry.message));
      currentRun = {
        key: restored.key, turnId: restored.turnId, userMessageKey: restored.userMessageKey,
        startedAt: restored.startedAt, sawAssistantActivity: !!last,
        ...(last ? { lastAssistant: {
          stopReason: last.message.stopReason, errored: !!last.message.error, completedAt: timeMs(last.timestamp),
        } } : {}),
      };
      currentRunTokens = restored.tokens ? { ...restored.tokens } : undefined;
      lastUserMessageKey = restored.userMessageKey;
    }
    const activeRun = running && currentRun ? {
      t: 'run-summary', key: currentRun.key, turnId: currentRun.turnId,
      userMessageKey: currentRun.userMessageKey, startedAt: currentRun.startedAt,
      status: 'running', source: 'pi-bridge',
    } : undefined;
    const duringHello: any[] = [];
    registrationEvents = { epoch: expected, events: duringHello };
    const res = await post('/pi/bridge/hello', {
      ...metadata,
      running,
      ...(activeRun ? { activeRun } : {}),
      models: modelCatalog(ctx),
      // Backfill the conversation so far — without this the app shows only events relayed AFTER
      // attach (a freshly-opened phone saw a blank session). Mapped to the same wire shapes as live.
      history,
      // The user's skills/templates so the palette isn't just /stop (best-effort; see buildCommands).
      commands: buildCommands(ctx),
    }, undefined, signal);
    if (registrationEvents?.epoch === expected) registrationEvents = undefined;
    if (ended || epoch !== expected || signal.aborted) return false;
    if (!res?.id) return false;
    id = res.id;
    alive = true;
    approvedScopes.clear();
    setBridgeStatus('📱 bridged', ctx);
    // Events that happened during a large snapshot upload follow it in native order.
    for (const event of duringHello ?? []) emit(event);
    return true;
  };

  // Registration is a LOOP, not a one-shot: the broker restarts routinely (upgrades, audits), and a
  // restart forgets every live bridge. A TUI that helloed the old broker must re-hello the new one or
  // it silently runs unbridged while the app diverges onto the resume adapter (issues-part2 item 3).
  // Hello failure = broker down → retry; pollLoop returning = registration lost (404) → re-hello.
  const bridgeLoops = new Set<string>();
  const bridgeLoop = async (expected: string, signal: AbortSignal): Promise<void> => {
    if (bridgeLoops.has(expected)) return;
    bridgeLoops.add(expected);
    try {
      while (!ended && epoch === expected && !signal.aborted && !helloRejected) {
        ensurePresence();
        if (!(await sayHello(expected, signal))) { if (!helloRejected) await pause(5000, signal); continue; }
        await pollLoop(expected, AbortSignal.any([signal, commandPollAbort.signal]));
        if (!ended && epoch === expected) await pause(1000, signal);
      }
    } finally { bridgeLoops.delete(expected); }
  };

  const releasePresence = (record: string | undefined, token: string): void => {
    if (!record) return;
    try {
      if (JSON.parse(readFileSync(record, 'utf8'))?.token === token) rmSync(record);
      try { rmdirSync(dirname(record)); rmdirSync(dirname(dirname(record))); } catch { /* other records remain */ }
    } catch { /* already released, replaced, or inaccessible */ }
  };

  const ensurePresence = (): void => {
    if (!generationFile || ended || Date.now() < presenceRetryAt) return;
    const claimedEpoch = epoch;
    presenceRetryAt = Date.now() + 5000;
    try {
      const canonical = existsSync(generationFile) ? realpathSync(generationFile)
        : join(realpathSync(dirname(generationFile)), basename(generationFile));
      const directory = join(dirname(canonical), '.cosyncing-presence', `${basename(canonical)}.owners`);
      const record = join(directory, `${process.pid}-${claimedEpoch}.json`);
      if (presenceFile === record) {
        try {
          const current = JSON.parse(readFileSync(record, 'utf8'));
          if (current.token === claimedEpoch && current.sessionFile === canonical && current.start && typeof current.boot === 'string') return;
        } catch { /* retry a failed or removed claim */ }
      } else {
        releasePresence(presenceFile, claimedEpoch);
        presenceFile = undefined;
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const write = (identity?: { start: string; boot: string }): void => {
        const temporary = `${record}.tmp`;
        writeFileSync(temporary, JSON.stringify({ schemaVersion: 3, platform: process.platform, pid: process.pid, ...identity,
          sessionFile: canonical, token: claimedEpoch }), { mode: 0o600 });
        renameSync(temporary, record);
      };
      write(ownIdentity); // unknown evidence still protects the file before asynchronous work
      presenceFile = record;
      presenceWarning = ownIdentity ? undefined : 'native ownership check pending';
      void processIdentity().then((identity) => {
        try {
          if (JSON.parse(readFileSync(record, 'utf8'))?.token !== claimedEpoch) return;
          if (identity) write(identity);
          if (epoch === claimedEpoch && presenceFile === record) {
            presenceWarning = identity ? undefined : 'native ownership could not be verified';
            if (bridgeStatusText) setBridgeStatus(bridgeStatusText);
          }
        } catch {
          if (epoch === claimedEpoch && presenceFile === record) {
            presenceWarning = 'native ownership could not be recorded';
            if (bridgeStatusText) setBridgeStatus(bridgeStatusText);
          }
        }
      });
    } catch {
      presenceWarning = 'native ownership could not be recorded';
      if (bridgeStatusText) setBridgeStatus(bridgeStatusText);
    }
  };

  const retire = async (reason: string | undefined): Promise<void> => {
    ended = true;
    alive = false;
    const closingEpoch = epoch, closingFile = generationFile, closingId = id;
    const closingAbort = generationAbort, closingLifecycle = pendingLifecycle;
    const closingPresence = presenceFile;
    commandPollAbort.abort();
    for (const requestId of [...pendingPermissions.keys()]) resolvePermission(requestId, 'reject');
    for (const requestId of [...pendingQuestions.keys()]) resolveQuestion(requestId, null);
    const endBy = Date.now() + Math.max(SHUTDOWN_BUDGET_MS - SHUTDOWN_SAFETY_MS, 0);
    const closingFlush = flush(); // capture the old buffer/chain before a switch installs its state
    await waitAtMost(closingFlush, endBy - Date.now() - SHUTDOWN_BYE_RESERVE_MS);
    closingAbort.abort();
    const byeBudget = Math.max(endBy - Date.now(), SHUTDOWN_BYE_RESERVE_MS);
    if (closingFile) await waitAtMost(post('/pi/bridge/bye', {
      id: closingId, sessionFile: closingFile, epoch: closingEpoch, reason,
      finalEvents: [...closingLifecycle.values()],
    }, byeBudget), byeBudget);
    releasePresence(closingPresence, closingEpoch);
    if (presenceFile === closingPresence) presenceFile = undefined;
    if (epoch === closingEpoch) id = undefined;
  };

  pi.on('session_start', async (_event: any, ctx: any) => {
    lastCtx = ctx;
    generationFile = ctx.sessionManager.getSessionFile?.();
    ensurePresence();
    if (generationFile) void bridgeLoop(epoch, generationAbort.signal);
  });

  // OMP changes contexts in this instance. Detach A synchronously before awaiting its bye.
  pi.on('session_switch' as any, async (event: any, ctx: any) => {
    const retirement = retire(event?.reason);
    epoch = randomUUID();
    generationAbort = new AbortController();
    commandPollAbort = new AbortController();
    generationFile = ctx.sessionManager.getSessionFile?.();
    lastCtx = ctx;
    id = undefined;
    ended = false;
    alive = false;
    currentRun = undefined;
    currentRunTokens = undefined;
    usageSwept = 0;
    usageSweptId = undefined;
    agentStartAt = undefined;
    retryActive = false;
    lastUserMessageKey = undefined;
    userKeySeq = countUserMessages(ctx);
    turn = entryCount(ctx);
    toolArgs.clear();
    approvedScopes.clear();
    settledQuestions.clear();
    commandsSent = false;
    registrationEvents = undefined;
    lastPostError = undefined;
    helloRejected = false;
    buf.length = 0;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    flushChain = Promise.resolve();
    pendingLifecycle = new Map();
    presenceFile = undefined;
    presenceWarning = undefined;
    presenceRetryAt = 0;
    // An identity callback for B must not replay A's successful bridge status
    // before B has actually completed registration.
    setBridgeStatus('📱 re-linking…', ctx);
    ensurePresence();
    const nextEpoch = epoch, nextSignal = generationAbort.signal;
    await retirement;
    if (generationFile && epoch === nextEpoch && !ended) void bridgeLoop(nextEpoch, nextSignal);
  });

  // Command/skill relay: make the bridged palette more than just /stop. Skills aren't loaded into the
  // resource loader at session_start, so we relay them as soon as they ARE available — on
  // resources_discover (fires right after start, usually before a phone attaches) and, as a fallback,
  // on the first turn's systemPromptOptions. emit() no-ops until `id` is set, so a resources_discover
  // that beats the hello round-trip simply defers to before_agent_start; either way the palette fills.
  let commandsSent = false;
  const relayCommands = (cmds: any[]): void => {
    if (commandsSent || !id || !cmds.length) return;
    commandsSent = true;
    emit({ t: 'commands', commands: cmds });
  };
  pi.on('resources_discover', (_e: any, ctx: any) => relayCommands(skillCommands(ctx)));
  pi.on('before_agent_start', (event: any) => relayCommands(commandsFromOptions((event as any)?.systemPromptOptions)));
  // omp (oh-my-pi) does not emit model_select/thinking_level_select. Both runtimes' `on()` is an
  // unvalidated Map insert that never throws, so a try/catch is the only possible guard: subscribing
  // to an absent event is a silent no-op there, and pi behavior is byte-for-byte what it was.
  try {
    pi.on('model_select', (_event: any, ctx: any) => {
      if (!adoptContext(ctx)) return;
      relayModelState(ctx);
    });
    pi.on('thinking_level_select', (_event: any, ctx: any) => {
      if (!adoptContext(ctx)) return;
      relayModelState(ctx);
    });
  } catch {
    /* dialect without these events — the model state relay rides get_state/model_change instead */
  }

  // Remote approval gate. Default is intentionally narrow (`dangerous` bash commands) so installing
  // the bridge does not make normal terminal editing depend on a phone. Broaden with:
  //   COSYNCING_BRIDGE_APPROVALS=mutating  # bash + edit/write
  //   COSYNCING_BRIDGE_APPROVALS=all       # every tool call
  //   COSYNCING_BRIDGE_APPROVALS=off       # disable
  pi.on('tool_call', async (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    const scope = approvalScope(event);
    if (!shouldRequestApproval(event) || !id || approvedScopes.has(scope)) return undefined;
    const verdict = await requestPermission(event, ctx, scope);
    if (verdict === 'expired') {
      return {
        block: true,
        reason: `No cosyncing approval arrived within ${Math.round(APPROVAL_TIMEOUT_MS / 1000)}s`
          + (APPROVAL_TIMEOUT_CAPPED
            ? `, the most this extension host allows to be waited for (its handler budget is ${HOST_HANDLER_BUDGET_MS / 1000}s, so the configured ${Math.round(CONFIGURED_APPROVAL_TIMEOUT_MS / 1000)}s cannot be honoured)`
            : '')
          + '. Nobody denied this; approve it in cosyncing and ask again.',
      };
    }
    if (verdict !== 'approve') return { block: true, reason: 'Denied from cosyncing' };
    return undefined;
  });

  pi.on('session_shutdown', async (event: any) => { await retire(event?.reason); });

  // ── outbound relays ──
  // agent_start = once per RUN (status only). turn_start = once per LLM turn → advance the key
  // namespace here so each turn's deltas/final get a distinct key (the multi-turn-merge fix).

  /** Close the open USER TURN with buildHistory's exact rules — status from the last assistant's
   *  terminal stopReason, completion only from message-end evidence (or the supplied run-end
   *  clock), duration only when both clocks agree, and NO summary for a prompt the agent never
   *  answered — so the live stream and the next backfill agree turn for turn, key for key. */
  const closeLiveTurn = (fallbackCompletedAt?: number): void => {
    const run = currentRun;
    currentRun = undefined;
    const tokens = currentRunTokens;
    currentRunTokens = undefined;
    retryActive = false;
    if (!run) return;
    let last = run.lastAssistant;
    // Assistant streaming without a message_end (degraded stream) still earns the summary;
    // a prompt with no assistant activity at all is suppressed, as buildHistory suppresses it.
    if (!last && run.sawAssistantActivity) last = { errored: false, completedAt: undefined };
    if (!last) return;
    const terminal = last.stopReason === 'stop'
      ? 'done'
      : last.stopReason === 'aborted'
        ? 'cancelled'
        : last.stopReason === 'error'
          ? 'error'
          : undefined;
    const completedAt = terminal ? last.completedAt ?? fallbackCompletedAt : fallbackCompletedAt ?? last.completedAt;
    const duration = run.startedAt != null && completedAt != null && completedAt >= run.startedAt
      ? completedAt - run.startedAt
      : undefined;
    if (!terminal && fallbackCompletedAt != null && run.userMessageKey) {
      try { pi.appendEntry('cosyncing-run-end', {
        key: run.key, userMessageKey: run.userMessageKey,
        completedAt, status: last.errored ? 'error' : 'done',
      }); } catch { /* unsupported older host; existing message evidence remains available */ }
    }
    emit({
      t: 'run-summary',
      key: run.key,
      turnId: run.turnId,
      userMessageKey: run.userMessageKey,
      status: last.errored ? 'error' : (terminal ?? 'done'),
      ...(run.startedAt != null ? { startedAt: run.startedAt } : {}),
      ...(completedAt != null ? { completedAt } : {}),
      ...(duration != null ? { totalRuntimeMs: duration } : {}),
      ...(tokens ? { tokens } : {}),
      source: 'pi-bridge',
    });
  };

  const markUsageSwept = (entries: any[], count: number): void => {
    usageSwept = count;
    usageSweptId = count > 0 ? String(entries[count - 1]?.id) : undefined;
  };

  /** Usage entries written since the last sweep (the extension API announces none) count toward
   *  the open turn: those written while it ran, and those written between turns, which a reload of
   *  the file counts toward the next turn too. Entries are only appended within a session, so each
   *  sweep reads on from where the last one stopped. */
  const sweepUsage = (ctx: any): void => {
    const entries = sessionEntries(ctx);
    if (usageSwept > entries.length
      || (usageSwept > 0 && String(entries[usageSwept - 1]?.id) !== usageSweptId)) markUsageSwept(entries, 0);
    for (let index = usageSwept; index < entries.length; index++) {
      const entry = entries[index];
      const usage = entryUsage(entry);
      if (!usage || entry?.id == null) continue;
      const id = String(entry.id);
      if (countedUsage.has(id)) continue;
      countedUsage.add(id);
      currentRunTokens = addUsage(currentRunTokens, usage);
    }
    markUsageSwept(entries, entries.length);
  };

  /** Pi normally emits turn_start BEFORE the user message_start. A fallback created at
   *  turn_start therefore becomes an orphan as soon as the real user turn opens. Wait until the
   *  first assistant event; only a degraded stream with no user event reaches this path. */
  const ensureLiveTurn = (): void => {
    if (currentRun) return;
    const startedAt = agentStartAt ?? Date.now();
    const fallbackTurn = `t${Math.max(turn, 1)}`;
    currentRun = {
      key: `pi:run:${fallbackTurn}`,
      turnId: fallbackTurn,
      userMessageKey: lastUserMessageKey,
      startedAt,
    };
    emit({
      t: 'run-summary',
      key: currentRun.key,
      turnId: currentRun.turnId,
      userMessageKey: currentRun.userMessageKey,
      startedAt,
      status: 'running',
      source: 'pi-bridge',
    });
  };

  pi.on('agent_start', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    // The run's start clock — consumed only by the FALLBACK turn anchor; the authoritative
    // anchor is the opening user message itself (message_start below).
    agentStartAt = timeMs(event?.timestamp) ?? Date.now();
    emit({ t: 'status', running: true });
  });
  pi.on('agent_end', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    toolArgs.clear(); // drop args of any uncompleted tool call
    if (event?.willContinue === true || event?.isTerminal === false || retryActive) {
      // OMP's ExtensionAPI declares `willContinue`; the RPC dialect declares
      // `isTerminal`. Either nonterminal boundary ends only an attempt, never
      // the native user turn.
      emit({ t: 'status', running: true });
      return;
    }
    // Whatever turn is still open closes at the run's end clock — a stream with no terminal
    // stopReason evidence (abort) or none of the message_* events at all (degraded).
    closeLiveTurn(timeMs(event?.timestamp) ?? Date.now());
    retryActive = false;
    agentStartAt = undefined;
    const contextUsage = contextUsageEvent(ctx);
    if (contextUsage) emit(contextUsage);
    emit({ t: 'status', running: false });
  });
  pi.on('turn_start', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    turn++;
    // Do not open summary state here: Pi emits turn_start before the user message_start. A runtime
    // that omits the user event falls back lazily at its first assistant event (ensureLiveTurn).
  });

  pi.on('message_start', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    // Every user message — typed in the terminal, queued while busy, or injected by us — is the source
    // for one user bubble. before_agent_start fires only ONCE per run, so queued prompts produced no
    // bubble; message_start fires per user message (the broker dedupes our optimistic echo by text).
    const m = event?.message;
    const correlation = m?.role === 'custom' ? collabPromptCorrelation(m) : undefined;
    const skill = m?.role === 'custom' ? skillPromptInvocation(m) : undefined;
    if (m?.role !== 'user' && !correlation && !skill) return;
    const text = skill?.text ?? contentText(m?.content);
    const imageCount = contentImageCount(m?.content);
    // Mint a stable per-message key (Pi gives none) so the broker/app dedupe this against the
    // in-window history copy and across reattaches — parity with OpenCode's keyed user-messages.
    // The ordinal advances for EVERY user message (buildHistory does the same), so live keys and
    // the next backfill's keys stay in one space even across empty-content messages.
    const ordinalKey = `u${userKeySeq++}`;
    const key = correlation?.messageKey ?? ordinalKey;
    lastUserMessageKey = key;
    if (text || imageCount > 0) emit({
      t: 'user',
      text,
      key,
      ...(correlation?.clientKey ? { clientKey: correlation.clientKey } : {}),
      ...(imageCount ? { imageCount } : {}),
      sentAt: correlation?.sentAt ?? skill?.sentAt ?? timeMs(m.timestamp ?? event?.timestamp) ?? Date.now(),
    });
    // A user message ENTERING the conversation is the user-turn boundary, exactly as its entry
    // is for buildHistory: it closes the previous turn and opens its own. One summary per RUN
    // instead left a single row spanning every queued steer/follow-up turn, so summary count,
    // keys, timing and token grouping all changed on the next backfill.
    closeLiveTurn();
    currentRun = {
      key: `pi:run:${key}`,
      turnId: key,
      userMessageKey: key,
      startedAt: correlation?.sentAt ?? skill?.sentAt ?? timeMs(m?.timestamp ?? event?.timestamp) ?? Date.now(),
    };
    emit({ t: 'run-summary', key: currentRun.key, turnId: key, userMessageKey: key, startedAt: currentRun.startedAt, status: 'running', source: 'pi-bridge' });
  });

  pi.on('message_update', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    const e = event?.assistantMessageEvent;
    if (!e) return;
    ensureLiveTurn();
    currentRun!.sawAssistantActivity = true;
    // Key by turn + content KIND (not the model-dependent contentIndex), so the final below always
    // shares the deltas' key and a reattach/history replay can't draw a second, misaligned bubble.
    if (e.type === 'text_delta') emit({ t: 'delta', kind: 'text', key: `t${turn}:t`, delta: e.delta });
    else if (e.type === 'thinking_delta') emit({ t: 'delta', kind: 'thinking', key: `t${turn}:r`, delta: e.delta });
  });

  pi.on('message_end', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    const m = event?.message;
    if (m?.role !== 'assistant') return;
    ensureLiveTurn();
    // Finalized snapshots for history backfill, keyed identically to the live deltas (see above).
    const text = contentText(m?.content);
    if (text) emit({ t: 'final', kind: 'text', key: `t${turn}:t`, text });
    const think = thinkingText(m?.content);
    if (think) emit({ t: 'final', kind: 'thinking', key: `t${turn}:r`, text: think });
    const u = m?.usage;
    if (u) {
      emit({ t: 'token', input: u.input, output: u.output, cost: u.cost?.total });
      // Summed for the OPEN TURN's summary. A run with tool calls has many message_ends
      // inside one turn — only a TERMINAL stopReason below ends the turn, so a mid-turn
      // toolUse end never stamps a premature completed footer.
      currentRunTokens = addUsage(currentRunTokens, u);
    }
    // Usage written while this turn ran (a cache warm, omp's judge or title) is this turn's too.
    sweepUsage(ctx);
    // The message's END clock is the live analog of the entry write time buildHistory reads —
    // the only authoritative completion evidence. A terminal stopReason closes the turn HERE,
    // as buildHistory closes on the entry, so a queued follow-up's next turn never inherits
    // this turn's span or usage.
    if (currentRun) {
      currentRun.lastAssistant = {
        stopReason: typeof m.stopReason === 'string' ? m.stopReason : undefined,
        errored: !!m.error,
        completedAt: timeMs(event?.timestamp) ?? Date.now(),
      };
      if (m.stopReason === 'stop' || m.stopReason === 'aborted') {
        closeLiveTurn();
      }
    }
  });

  pi.on('auto_retry_start', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    ensureLiveTurn();
    retryActive = true;
    if (currentRun) {
      emit({
        t: 'run-summary',
        key: currentRun.key,
        turnId: currentRun.turnId,
        userMessageKey: currentRun.userMessageKey,
        startedAt: currentRun.startedAt,
        status: 'running',
        source: 'pi-bridge',
      });
    }
    emit({
      t: 'retry',
      attempt: event?.attempt,
      max: event?.maxAttempts,
      message: String(event?.errorMessage ?? 'Transient API error; retrying.'),
    });
  });

  pi.on('auto_retry_end', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    const wasRetryActive = retryActive;
    retryActive = false;
    if (event?.success === false) {
      ensureLiveTurn();
      const completedAt = timeMs(event?.timestamp) ?? Date.now();
      const last = currentRun!.lastAssistant;
      if (last) {
        last.stopReason = 'error';
        last.errored = true;
      } else {
        currentRun!.lastAssistant = { stopReason: 'error', errored: true, completedAt };
      }
      emit({ t: 'error', message: String(event?.finalError ?? 'API retry gave up.') });
      closeLiveTurn(completedAt);
    } else if (wasRetryActive && currentRun) {
      emit({ t: 'status', running: true });
    }
  });

  pi.on('tool_execution_start', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    if (event?.toolCallId != null && event?.args !== undefined) toolArgs.set(String(event.toolCallId), event.args);
    emit({ t: 'tool-call', callId: event?.toolCallId, name: event?.toolName, args: event?.args });
  });
  pi.on('tool_execution_end', (event: any, ctx: any) => {
    if (!adoptContext(ctx)) return;
    const callId = event?.toolCallId != null ? String(event.toolCallId) : '';
    // Relay the rich `details` (diff/patch/truncation/exitCode) + originating args so the broker can
    // map them to the canonical diffstat/exit-code/path chips (shared tool-result enrichment).
    emit({
      t: 'tool-result',
      callId: event?.toolCallId,
      name: event?.toolName,
      isError: !!event?.isError,
      result: contentText(event?.result?.content),
      details: event?.result?.details,
      args: toolArgs.get(callId),
    });
    toolArgs.delete(callId);
  });

  // ── send_file tool (reuses the broker's existing endpoint; mirrors the OpenCode tool) ──
  pi.registerTool({
    name: 'send_file',
    label: 'Send file',
    description: 'Send a file from this workspace to the user in their cosyncing app. Pass the path of the file to deliver (create it first if needed). Use this when the user asks you to send/share/deliver a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path of the file to send (absolute, or relative to the workspace).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: any) {
      if (!id && !(await waitForBridge())) return { content: [{ type: 'text', text: 'Not bridged to the app right now.' }], details: {} };
      try {
        const r = await fetch(`${BROKER}/pi/bridge/send-file`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ id, path: params.path }),
        });
        const text = await r.text();
        return { content: [{ type: 'text', text: text || (r.ok ? 'sent' : 'failed') }], details: {} };
      } catch (e) {
        return { content: [{ type: 'text', text: `send_file failed: ${String(e)}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: 'ask_user',
    label: 'Ask user',
    description: 'Ask the user a question in Pi and their cosyncing app, then use the first answer. Use this for choices, confirmations, and short free-text input.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question to show to the user.' },
        header: { type: 'string', description: 'Short optional heading.' },
        options: {
          type: 'array',
          description: 'Optional answer choices. Leave empty for free-text input.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['label'],
                additionalProperties: false,
              },
            ],
          },
        },
        multiple: { type: 'boolean', description: 'Whether the user may choose multiple options.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
      const terminalAvailable = canAskUserInTerminal(params, ctx);
      const bridgeAvailable = !!id || (!terminalAvailable && await waitForBridge());
      if (!bridgeAvailable && !terminalAvailable) return { content: [{ type: 'text', text: 'No interactive user interface is available.' }], details: { cancelled: true } };
      const answers = await askUser(params, ctx, bridgeAvailable);
      if (!answers) return { content: [{ type: 'text', text: 'User did not answer.' }], details: { cancelled: true } };
      const flat = answers.flat().filter(Boolean);
      return { content: [{ type: 'text', text: flat.length ? flat.join('\n') : 'No answer provided.' }], details: { answers } };
    },
  });
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : '')).join('');
  return '';
}

function contentImageCount(content: unknown): number {
  return Array.isArray(content)
    ? content.filter((block: any) => block?.type === 'image').length
    : 0;
}

function readBridgeConfig(): { approvalMode?: string; approvalTimeoutMs?: number } {
  const roots = [
    process.env.COSYNCING_BRIDGE_CONFIG,
    join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'extensions', 'cosyncing-bridge', 'config.json'),
  ].filter(Boolean) as string[];
  for (const p of roots) {
    try {
      if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      /* ignore a malformed/missing config and use env/defaults */
    }
  }
  return {};
}

function readPiIntegration(): { schemaVersion?: number; kind?: string; internalUrl?: string; credential?: string } {
  const stateRoot = process.env.COSYNCING_HOME
    ?? join(homedir(), '__COSYNCING_STATE_DIRECTORY__');
  const path = process.env.COSYNCING_PI_INTEGRATION_FILE
    ?? join(stateRoot, 'secrets', 'pi-integration.json');
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value?.schemaVersion !== 1 || value?.kind !== 'pi-bridge') return {};
    if (typeof value.internalUrl !== 'string' || typeof value.credential !== 'string') return {};
    return value;
  } catch {
    return {};
  }
}

function shouldRequestApproval(event: any): boolean {
  if (APPROVAL_MODE === 'off' || APPROVAL_MODE === '0' || APPROVAL_MODE === 'false') return false;
  const toolName = String(event?.toolName ?? '');
  if (!toolName) return false;
  if (APPROVAL_MODE === 'all') return true;
  if (APPROVAL_MODE === 'mutating') return /^(bash|edit|write|patch|apply_patch|create|delete|move|rename)$/i.test(toolName);
  if (/^bash$/i.test(toolName)) return dangerousBashCommand(String(event?.input?.command ?? ''));
  return false;
}

function approvalScope(event: any): string {
  const toolName = String(event?.toolName ?? 'tool').toLowerCase();
  return `${toolName}:${stableInput(event?.input ?? {})}`;
}

export function dangerousBashCommand(command: string): boolean {
  if (/\bsudo\b/i.test(command)) return true;
  if (/\b(chmod|chown)\b.*\b777\b/i.test(command)) return true;
  if (/\bmkfs(?:\.\w+)?\b/i.test(command)) return true;
  if (/\bdd\b.+\bof=\/dev\//i.test(command)) return true;

  const words = shellWords(command);
  const rmAt = words.findIndex((w) => basenameOf(w) === 'rm');
  if (rmAt < 0) return false;
  const args = words.slice(rmAt + 1).filter((w) => w !== '--');
  return args.some((a) => a === '--force' || a === '--recursive' || /^-[A-Za-z]*[fRr][A-Za-z]*$/.test(a));
}

function shellWords(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '' = '';
  let esc = false;
  for (const ch of command) {
    if (esc) {
      cur += ch;
      esc = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      esc = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? '' : ch;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function basenameOf(cmd: string): string {
  return String(cmd).split('/').pop() ?? cmd;
}

function stableInput(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableInput).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableInput(obj[k])}`).join(',')}}`;
}

function permissionTitle(event: any): string {
  const toolName = String(event?.toolName ?? 'tool');
  if (toolName === 'bash') return 'Run shell command?';
  if (toolName === 'edit' || toolName === 'write') return `Run ${toolName} tool?`;
  return `Run ${toolName}?`;
}

function permissionDetail(event: any): string {
  const toolName = String(event?.toolName ?? 'tool');
  const input = event?.input ?? {};
  if (toolName === 'bash' && typeof input.command === 'string') return input.command;
  const path = input.path ?? input.file_path ?? input.filePath ?? input.filename;
  if (typeof path === 'string' && path) return `Path: ${path}`;
  try {
    return JSON.stringify(input, null, 2).slice(0, 1200);
  } catch {
    return '';
  }
}
/** Reasoning text from a Pi message's content parts ({type:'thinking', thinking} | {type:'reasoning', text}). */
function thinkingText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c: any) => (c?.type === 'thinking' ? (c.thinking ?? c.text ?? '') : c?.type === 'reasoning' ? (c.text ?? '') : ''))
    .join('');
}

function assistantRetryIsSuperseded(message: any): boolean {
  const recovery = message?.retryRecovery;
  return recovery?.kind === 'auto-retry'
    && (recovery.status === 'superseded' || recovery.status === 'recovered');
}

/** Active-leaf authority. getEntries() includes abandoned tree branches in both current Pi and OMP;
 *  getBranch() is the transcript the user actually sees and the model actually continues. */
function currentBranchEntries(ctx: any): any[] {
  try {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) return branch;
  } catch {
    /* older runtime: fall through to the legacy linear store */
  }
  try {
    const entries = ctx?.sessionManager?.getEntries?.();
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/** Map the session's stored entries to bridge wire events for history backfill. Pi entries are
 *  `{type:'message', id, message:{role:'user'|'assistant'|'toolResult', content:[…]}}`; content
 *  parts are `{type:'text'|'thinking'|'toolCall', …}`. Keyed by entry id so the app renders distinct
 *  bubbles (same keying discipline as the live relay). */
/** How many entries the session already has — used to seed the turn-key namespace above prior turns
 *  so a reload can't reuse a key the still-attached phone has already rendered (see session_start). */
function entryCount(ctx: any): number {
  return currentBranchEntries(ctx).length;
}

/** How many user messages the session already has — seeds the live user-key counter so it
 *  continues exactly above buildHistory's `u0..u(k-1)`. MUST mirror buildHistory's ordinal,
 *  which advances for EVERY user entry (empty content included) so the two key spaces stay
 *  aligned (no gap, no collision) and a live turn's summary key equals the key the next
 *  backfill gives the same turn. */
function countUserMessages(ctx: any): number {
  let n = 0;
  for (const e of currentBranchEntries(ctx)) {
    if (e?.type === 'message' && e.message?.role === 'user') n++;
    else if (e?.type === 'custom_message' && (collabPromptCorrelation(e) || skillPromptInvocation(e))) n++;
  }
  return n;
}

/** The usage of an entry that records spend outside any message: Pi's `usage` entries (cache warms)
 *  and omp's `model_usage` (titles, the auto-thinking judge, cache warms, discarded turns). Both
 *  runtimes count them in their own totals; they are never transcript rows. */
function entryUsage(entry: any): any {
  if (entry?.type !== 'usage' && entry?.type !== 'model_usage') return undefined;
  return entry.usage && typeof entry.usage === 'object' ? entry.usage : undefined;
}

/** Every entry the session holds, on any branch, in the order it was written. */
function sessionEntries(ctx: any): any[] {
  try {
    const entries = ctx?.sessionManager?.getEntries?.();
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function addUsage(
  sum: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } | undefined,
  usage: any,
): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } | undefined {
  if (!usage) return sum;
  let next = sum;
  for (const [field, value] of [
    ['input', usage.input],
    ['output', usage.output],
    ['cacheRead', usage.cacheRead],
    ['cacheWrite', usage.cacheWrite],
    ['cost', usage.cost?.total],
  ] as const) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      next ??= {};
      next[field] = (next[field] ?? 0) + value;
    }
  }
  return next;
}

/** The branch entries with every usage entry, on any branch, at the place it was written. A store
 *  whose entries carry no ids keeps the branch alone. */
function entriesWithUsage(ctx: any, branch: any[]): any[] {
  if (!branch.every((entry: any) => entry?.id != null)) return branch;
  let all: any[] | undefined;
  try {
    const entries = ctx?.sessionManager?.getEntries?.();
    if (Array.isArray(entries)) all = entries;
  } catch {
    /* the branch alone */
  }
  if (!all) return branch;
  const onBranch = new Set(branch.map((entry: any) => String(entry.id)));
  return all.filter((entry: any) => (entry?.id != null && onBranch.has(String(entry.id))) || entryUsage(entry));
}

/** `heldUsage` receives the ids of usage entries written after the last turn, which count toward
 *  the next one. */
function buildHistory(ctx: any, heldUsage?: Set<string>): any[] {
  const entries = currentBranchEntries(ctx);
  // Tool-call args by id (a toolResult's file path lives on the originating call) — same recovery the
  // live relay does via toolArgs, but resolved here across the stored entries.
  const histArgs = new Map<string, any>();
  for (const e of entries)
    if (e?.type === 'message' && e.message?.role === 'assistant' && Array.isArray(e.message.content))
      for (const p of e.message.content)
        if (p?.type === 'toolCall' && p.id != null) histArgs.set(String(p.id), p.arguments);
  // Validate uniqueness over the WHOLE snapshot before assigning an optimistic identity. If a
  // rewritten/forged transcript duplicates either identity, both physical rows fall back to their
  // distinct native entry ids and neither receives a clientKey.
  const correlationCounts = new Map<string, number>();
  const clientKeyCounts = new Map<string, number>();
  for (const e of entries) {
    if (e?.type !== 'custom_message') continue;
    const correlation = collabPromptCorrelation(e);
    if (!correlation) continue;
    correlationCounts.set(correlation.messageKey, (correlationCounts.get(correlation.messageKey) ?? 0) + 1);
    if (correlation.clientKey) {
      clientKeyCounts.set(correlation.clientKey, (clientKeyCounts.get(correlation.clientKey) ?? 0) + 1);
    }
  }
  const out: any[] = [];
  let i = 0;
  let u = 0; // user-message ordinal → `u0,u1,…`; live message_start continues this space (userKeySeq)
  let totalRuntimeMs = 0;
  let turnCount = 0;
  let updatedAt: number | undefined;
  // One summary per USER TURN, from evidence only — the same rules the broker's
  // JSONL mapper applies. A per-entry "done" summary put a completed footer on a
  // run still going (this backfill runs at every hello, including a reload
  // mid-run), and its span was inferred from adjacent message timestamps.
  let openTurn:
    | {
        userKey?: string;
        startedAt?: number;
        nativeEnd?: { completedAt: number; status: 'done' | 'error' | 'cancelled' };
        last?: { key: string; stopReason?: string; errored: boolean; completedAt?: number; anchor?: string };
        tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number };
      }
    | undefined;
  // Usage outside a message counts toward the turn open where it was written, and usage written
  // between turns toward the next turn (the broker's mapper rule).
  let held: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } | undefined;
  let heldIds: string[] = [];
  const opened = (turn: NonNullable<typeof openTurn>): NonNullable<typeof openTurn> => {
    if (held) turn.tokens = held;
    held = undefined;
    heldIds = [];
    return turn;
  };
  const closeTurn = (closed: boolean): void => {
    const turnState = openTurn;
    openTurn = undefined;
    if (!turnState || (!turnState.userKey && !turnState.last)) return;
    // No assistant entry = no run evidence: a closed prompt-only turn earns no
    // summary (one hollow "done" per prompt otherwise); only the trailing OPEN
    // turn may stand on the prompt alone, as `running`.
    if (closed && !turnState.last) return;
    const last = turnState.last;
    const terminal = last?.stopReason === 'stop'
      ? 'done'
      : last?.stopReason === 'aborted'
        ? 'cancelled'
        : last?.stopReason === 'error'
          ? 'error'
          : undefined;
    const status = !closed ? 'running' : turnState.nativeEnd?.status ?? (last?.errored ? 'error' : (terminal ?? 'done'));
    const startedAt = turnState.startedAt;
    const completedAt = closed ? turnState.nativeEnd?.completedAt ?? last?.completedAt : undefined;
    const duration = closed && startedAt != null && completedAt != null && completedAt >= startedAt
      ? completedAt - startedAt
      : undefined;
    const anchor = turnState.userKey ?? last!.key;
    const summary = {
      t: 'run-summary',
      key: `pi:run:${anchor}`,
      turnId: anchor,
      userMessageKey: turnState.userKey,
      assistantMessageKey: last?.anchor,
      status,
      ...(startedAt != null ? { startedAt } : {}),
      ...(completedAt != null ? { completedAt } : {}),
      ...(duration != null ? { totalRuntimeMs: duration } : {}),
      ...(turnState.tokens ? { tokens: turnState.tokens } : {}),
      source: 'pi-bridge-history',
    };
    out.push(summary);
    if (duration != null) {
      totalRuntimeMs += duration;
      turnCount++;
      if (completedAt != null) updatedAt = updatedAt == null ? completedAt : Math.max(updatedAt, completedAt);
    }
  };
  for (const e of entriesWithUsage(ctx, entries)) {
    const usage = entryUsage(e);
    if (usage) {
      if (openTurn) openTurn.tokens = addUsage(openTurn.tokens, usage);
      else {
        held = addUsage(held, usage);
        heldIds.push(String(e.id));
      }
      continue;
    }
    const key = String(e.id ?? `h${i++}`);
    if (e?.type === 'custom' && e.customType === 'cosyncing-run-end') {
      const end = e.data;
      if (openTurn?.userKey && end?.key === `pi:run:${openTurn.userKey}`
        && end.userMessageKey === openTurn.userKey && Number.isFinite(end.completedAt)
        && end.completedAt >= (openTurn.startedAt ?? 0) && ['done', 'error', 'cancelled'].includes(end.status)) {
        openTurn.nativeEnd = end;
        closeTurn(true);
      }
      continue;
    }
    if (e?.type === 'custom_message') {
      const correlation = collabPromptCorrelation(e);
      const skill = skillPromptInvocation(e);
      if (!correlation && !skill) continue;
      const ordinalKey = `u${u++}`;
      const unique = !!correlation
        && correlationCounts.get(correlation.messageKey) === 1
        && (!correlation.clientKey || clientKeyCounts.get(correlation.clientKey) === 1);
      const userKey = correlation ? (unique ? correlation.messageKey : key) : ordinalKey;
      const sentAt = correlation?.sentAt ?? skill?.sentAt ?? timeMs(e.timestamp);
      const text = skill?.text ?? contentText(e.content);
      const imageCount = contentImageCount(e.content);
      closeTurn(true);
      if (text || imageCount > 0) out.push({
        t: 'user',
        text,
        key: userKey,
        turnId: userKey,
        ...(unique && correlation?.clientKey ? { clientKey: correlation.clientKey } : {}),
        ...(imageCount ? { imageCount } : {}),
        sentAt,
      });
      openTurn = opened({ userKey, startedAt: sentAt });
      continue;
    }
    if (e?.type !== 'message') continue;
    const m = e.message ?? {};
    if (m.role === 'user') {
      const text = contentText(m.content);
      const imageCount = contentImageCount(m.content);
      const userKey = `u${u++}`;
      const sentAt = timeMs(m.timestamp ?? e.timestamp);
      // A later prompt proves the previous run ended even without a terminal stopReason.
      closeTurn(true);
      if (text || imageCount > 0) out.push({
        t: 'user', text, key: userKey, turnId: userKey, sentAt,
        ...(imageCount ? { imageCount } : {}),
      });
      openTurn = opened({ userKey, startedAt: sentAt });
    } else if (m.role === 'assistant') {
      const think = thinkingText(m.content);
      if (think) out.push({ t: 'final', kind: 'thinking', key: `${key}:r`, text: think });
      const text = contentText(m.content);
      if (text) out.push({ t: 'final', kind: 'text', key: `${key}:t`, text });
      if (Array.isArray(m.content))
        for (const p of m.content)
          if (p?.type === 'toolCall')
            out.push({ t: 'tool-call', callId: String(p.id ?? ''), name: String(p.name ?? 'tool'), args: p.arguments });
      openTurn ??= opened({});
      const supersededRetry = assistantRetryIsSuperseded(m);
      if (!supersededRetry) {
        openTurn.last = {
          key,
          stopReason: typeof m.stopReason === 'string' ? m.stopReason : undefined,
          errored: !!m.error,
          // Entry write time only: the message's own timestamp is its request-creation
          // time and must never stand in for completion.
          completedAt: timeMs(e.timestamp),
          anchor: text ? `${key}:t` : think ? `${key}:r` : undefined,
        };
      }
      if (m.usage) openTurn.tokens = addUsage(openTurn.tokens, m.usage);
      const terminal = !supersededRetry
        && (m.stopReason === 'stop' || m.stopReason === 'aborted' || m.stopReason === 'error' || !!m.error);
      if (terminal) closeTurn(true);
    } else if (m.role === 'toolResult') {
      const callId = String(m.toolCallId ?? m.callId ?? m.id ?? '');
      out.push({
        t: 'tool-result',
        callId,
        name: String(m.toolName ?? 'tool'),
        result: contentText(m.content),
        isError: !!m.isError,
        details: m.details,
        args: histArgs.get(callId),
      });
    }
  }
  // A backfill taken mid-run reports the trailing turn as running — never as a
  // completed footer the run has not earned yet.
  closeTurn(false);
  for (const id of heldIds) heldUsage?.add(id);
  if (turnCount) out.push({ t: 'runtime-totals', value: { totalRuntimeMs, turnCount, updatedAt, source: 'pi-bridge-history' } });
  return out;
}

/** Skills as SlashCommand-ish records, read from the resource loader (`ctx.resourceLoader.getSkills()`).
 *  Empty at session_start (skills load on resources_discover), so callers relay it later too. */
function skillCommands(ctx: any): any[] {
  const out: any[] = [];
  for (const s of availableSkills(ctx))
    if (s?.name) out.push({ name: `skill:${s.name}`, description: s.description ? String(s.description) : undefined, kind: 'prompt' });
  return dedupeCommands(out);
}

function availableSkills(ctx: any): any[] {
  try {
    const skills = ctx?.resourceLoader?.getSkills?.()?.skills;
    return Array.isArray(skills) ? skills : [];
  } catch {
    return [];
  }
}

/** Best-effort skills/templates at hello time (usually empty — skills load after session_start). */
function buildCommands(ctx: any): any[] {
  return skillCommands(ctx);
}

/** Skills from a before_agent_start `systemPromptOptions` — verified to carry the full skill list
 *  once the first turn begins. Prompt templates are intentionally not advertised: ExtensionAPI has
 *  no expanded-command action, and sendUserMessage disables their expansion. */
function commandsFromOptions(opts: any): any[] {
  if (!opts) return [];
  const out: any[] = [];
  for (const s of Array.isArray(opts.skills) ? opts.skills : [])
    if (s?.name) out.push({ name: `skill:${s.name}`, description: s.description ? String(s.description) : undefined, kind: 'prompt' });
  return dedupeCommands(out);
}

function dedupeCommands(cmds: any[]): any[] {
  const seen = new Set<string>();
  return cmds.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)));
}
function oneLine(err: unknown): string {
  return String(err instanceof Error ? err.message : err).replace(/\s+/g, ' ').slice(0, 180) || 'unknown error';
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
