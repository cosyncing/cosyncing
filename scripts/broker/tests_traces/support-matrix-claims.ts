import type { AgentId } from './scenarios.ts';
import type { EvidenceLevel, TaxonomyFunction } from './trace-manifest.ts';

export type SupportLevel = 'full' | 'partial' | 'n/a';

export interface SupportClaim {
  agent: AgentId;
  fn: TaxonomyFunction;
  support: SupportLevel;
  summary: string;
  /**
   * Override the default evidence level when a function has unusual evidence needs. `D` means an exact drift
   * scan is required, not a minimum ordered level.
   */
  requiredLevel?: EvidenceLevel;
  capabilityIds?: string[];
  reviewedNativeVersions?: Partial<Record<AgentId, string>>;
}

export const FULL_SUPPORT_MIN_LEVEL: Record<TaxonomyFunction, EvidenceLevel> = {
  F01: 'L2',
  F02: 'L3',
  F03: 'L2',
  F04: 'L2',
  F05: 'L1',
  F06: 'L2',
  F07: 'L1',
  F08: 'L1',
  F09: 'D',
  F10: 'L1',
  F11: 'L1',
  F12: 'L2',
  F13: 'L1',
  F14: 'L1',
  F15: 'L1',
  F16: 'L1',
};

export const PARTIAL_SUPPORT_MIN_LEVEL: Record<TaxonomyFunction, EvidenceLevel> = {
  F01: 'L0',
  F02: 'L0',
  F03: 'L0',
  F04: 'L0',
  F05: 'L0',
  F06: 'L0',
  F07: 'L0',
  F08: 'L0',
  F09: 'D',
  F10: 'L0',
  F11: 'L0',
  F12: 'L0',
  F13: 'L0',
  F14: 'L0',
  F15: 'L0',
  F16: 'L0',
};

function claim(
  agent: AgentId,
  fn: TaxonomyFunction,
  support: SupportLevel,
  summary: string,
  requiredLevel?: EvidenceLevel,
  extra?: Pick<SupportClaim, 'capabilityIds' | 'reviewedNativeVersions'>,
): SupportClaim {
  return { agent, fn, support, summary, ...(requiredLevel ? { requiredLevel } : {}), ...(extra ?? {}) };
}

export const SUPPORT_MATRIX_CLAIMS: SupportClaim[] = [
  // F01 discover/history/reattach
  claim('claude', 'F01', 'full', 'JSONL observe plus Drive/resume'),
  claim('codex', 'F01', 'full', 'rollout observe plus app-server resume/live'),
  claim('opencode', 'F01', 'full', 'shared-server plus private observe'),
  claim('pi', 'F01', 'full', 'JSONL/RPC observe plus bridge'),
  claim('omp', 'F01', 'full', 'JSONL/RPC observe plus bridge'),
  claim('reasonix', 'F01', 'full', 'bounded file-store observe plus ACP create/load and cross-client reattach'),
  claim('grok', 'F01', 'full', 'bounded local-store Observe plus authenticated ACP create/load, Drive, and cross-client reattach on 1.0.13 or newer'),
  claim('cline', 'F01', 'partial', 'bounded parent/subagent Observe plus isolated managed-Hub Create/Drive and cross-client reattach on 3.0.61 or newer; a replacement Hub epoch revokes Drive'),
  claim('kilo', 'F01', 'full', 'bounded SQLite Observe plus authenticated managed-server create, live attach, and restart reattach on 7.4.23 or newer'),

  // F02 true sync
  // Stays `partial` on evidence, not on capability: a full claim needs an L3 entry in
  // `trace-manifest.ts`, and the mod's real-agent proof runs in the tier-2 smoke harness, which is
  // excluded from `check` and is not a tracked matrix entry. The sentence describes what the mod
  // actually does, including where it is refused.
  claim('claude', 'F02', 'partial', 'mod true sync over the local broker socket: prompt, steer, stop and approvals both ways on a terminal session the user owns; not offered on native Windows or below Claude Code 2.1.288, where the session keeps Observe and Take over'),
  claim('codex', 'F02', 'full', 'managed app-server live thread'),
  claim('opencode', 'F02', 'full', 'V1 shared `serve` plus `attach` TUI; V2 shared service plus `opencode <dir> -s <id>`'),
  claim('pi', 'F02', 'full', 'bridge extension'),
  claim('omp', 'F02', 'partial', 'bridge true-sync is physically proved for the measured version; reusable L3 TUI drift coverage remains outside the tracked matrix'),
  claim('reasonix', 'F02', 'n/a', 'broker-owned ACP has no terminal join; exact --resume session targeting is unpinned'),
  claim('grok', 'F02', 'n/a', 'a Grok session is held by one process; live sharing needs Grok\'s opt-in leader daemon, which the adapter does not use (--no-leader); exact-id terminal resume is a separate handoff'),
  claim('cline', 'F02', 'n/a', 'cline --id starts a separate handoff process; no measured channel joins that process to the broker-owned Hub Drive'),
  claim('kilo', 'F02', 'n/a', 'exact-session `kilo --session <id>` resume is a separate handoff process, offered when the managed serve is 7.5.16 or newer; no terminal-join channel exists'),

  // F03 prompt/queue/stop
  claim('claude', 'F03', 'full', 'Drive prompt/stop; a terminal session synced through the mod also takes prompt, steer and stop (F02)'),
  claim('codex', 'F03', 'full', 'Drive/live; queued steer guarded'),
  claim('opencode', 'F03', 'full', 'shared server; private Drive partial but prompt path covered'),
  claim('pi', 'F03', 'full', 'resume/bridge; queue semantics partial but prompt/stop path covered'),
  claim('omp', 'F03', 'full', 'resume/bridge; queue semantics partial but prompt/stop path covered'),
  claim('reasonix', 'F03', 'full', 'ACP prompt FIFO, pending replay, cancel, and detected ownership-loss stop'),
  claim('grok', 'F03', 'full', 'authenticated ACP Drive serializes prompts, reconciles durable echoes, cancels turns, and revokes on ownership loss'),
  claim('cline', 'F03', 'full', 'isolated Hub Drive serializes run.start, reconciles queued echoes after terminal reply plus durable reread, aborts turns, and revokes on ownership loss'),
  claim('kilo', 'F03', 'full', 'authenticated prompt_async, abort, echo correlation, and broker-owned single-writer boundaries ship on the managed host'),

  // F04 answer/thinking streaming
  claim('claude', 'F04', 'partial', 'externally launched hooks are block-level; Drive is fuller'),
  claim('codex', 'F04', 'full', 'app-server streaming; observe rollout limited'),
  claim('opencode', 'F04', 'full', 'answer/thinking lanes'),
  claim('pi', 'F04', 'partial', 'live tool-output streaming thinner than RPC history'),
  claim('omp', 'F04', 'partial', 'live tool-output streaming thinner than RPC history'),
  claim('reasonix', 'F04', 'partial', 'ACP answer/thinking lanes converge with flat replay; tool progress is terminal-only'),
  claim('grok', 'F04', 'partial', 'ACP answer/thinking chunks share one live/replay fold; installed streaming/final convergence is proved, while upstream chunk cadence remains undocumented'),
  claim('cline', 'F04', 'partial', 'live Hub answer/reasoning events and stored blocks converge through canonical presentation; native flush granularity remains unverified'),
  claim('kilo', 'F04', 'partial', 'live SSE and SQLite replay share answer/reasoning semantics and stable part identity; installed streaming/final convergence is proved, while upstream chunk cadence remains undocumented'),

  // F05 tool display
  claim('claude', 'F05', 'full', 'common Claude tools, TodoWrite, diffs'),
  claim('codex', 'F05', 'full', 'exec/patch/read/search plus subagent control suppression'),
  claim('opencode', 'F05', 'full', 'bash/edit/read/search summaries'),
  claim('pi', 'F05', 'full', 'common built-ins after enrichment'),
  claim('omp', 'F05', 'full', 'common built-ins after shared-engine enrichment'),
  claim('reasonix', 'F05', 'partial', 'ACP tool titles and bounded text results (live content text, stored rows) are preserved without path/diff enrichment'),
  claim('grok', 'F05', 'partial', 'ACP tool metadata, arguments, and bounded results are preserved without unmeasured path/diff promotion'),
  claim('cline', 'F05', 'partial', 'live Hub and stored tool identities, names, bounded payloads, and subagent activity render without guessed path/diff promotion'),
  claim('kilo', 'F05', 'partial', 'captured bash/write/read/edit/glob/grep/todowrite/webfetch parts, identical on 7.4.23, 7.5.16 and 7.8.40, map with exit codes, paths, diffs and counts'),

  // F06 permissions
  claim('claude', 'F06', 'full', 'PreToolUse hooks and Drive; L3 app-answer exists'),
  claim('codex', 'F06', 'full', 'app-server permission path'),
  claim('opencode', 'F06', 'full', 'SSE/REST permission path'),
  claim('pi', 'F06', 'full', 'bridge permission and RPC confirm'),
  claim('omp', 'F06', 'full', 'bridge permission and RPC confirm'),
  claim('reasonix', 'F06', 'full', 'per-tool ACP permission cards round-trip canonical allow/reject decisions'),
  // Measured 2026-09-03 on the pinned 1.0.13 through the installed broker: three tool classes
  // -- shell inside the session directory, shell outside it, and the native file-edit tool --
  // each executed with no `session/request_permission` reaching the client. The binary does
  // ship the method, so this is not a removed capability: cosyncing implements no client-side
  // `fs`/`terminal` (acp-client/src/dispatch.ts handles only session/request_permission and
  // session/update), so `clientCapabilities: {}` is honest and Grok runs every tool in-process
  // with nothing to ask this client about. The round-trip is real but is exercised only by
  // `writeFakeGrokBinary`, which does send the request; the shipped agent does not.
  claim('grok', 'F06', 'partial', '1.0.92 asks permission for file writes in the default mode; allow-once and reject settle the card, and a reject ends the turn as cancelled (measured 2026-11-24); 1.0.13 and 1.0.24 issued no permission request'),
  claim('cline', 'F06', 'full', 'managed-Hub per-tool approval cards round-trip approve/reject and are cancelled on stop, close, or ownership loss'),
  claim('kilo', 'F06', 'full', 'authenticated per-tool HTTP/SSE permission requests and replies preserve actionable ownership'),

  // F07 questions
  claim('claude', 'F07', 'full', 'AskUserQuestion and Drive'),
  claim('codex', 'F07', 'full', 'app-server tool/MCP questions'),
  claim('opencode', 'F07', 'full', 'SSE/REST question channel'),
  claim('pi', 'F07', 'partial', 'resume/RPC select works; live bridge ask_user works; native TUI dialogs terminal-only'),
  claim('omp', 'F07', 'partial', 'resume/RPC select and 19.1.0 HTML forms work, and withdrawn forms close; live bridge ask_user works; native TUI dialogs terminal-only'),
  claim('reasonix', 'F07', 'partial', 'captured ACP ask requests on 1.25.2 and 2.61.0 round-trip as single-choice question cards; multi-select and free text are not offered; a dismissal ends the turn natively'),
  claim('grok', 'F07', 'partial', 'Drive answers the captured 1.0.106 _x.ai/ask_user_question (single choice, multi-select, typed answer, dismissal; Stop or Grok\'s withdrawal closes the card); Observe shows no question cards'),
  claim('cline', 'F07', 'partial', 'sessions created on Hub core 0.2.1 or newer carry Cline\'s ask_question tool; its question and options open a question card that also takes typed text, the answer returns through capability.respond, and dismissal reaches Cline as its own did-not-answer tool error; Observe shows no question cards'),
  claim('kilo', 'F07', 'partial', 'the captured 7.5.16 question tool becomes a question card, also when already waiting at attach; an answer or dismissal from the app reaches the waiting turn'),

  // F08 model/effort/mode display/override
  claim('claude', 'F08', 'full', 'display plus Drive overrides; hooks locked when not injectable'),
  claim('codex', 'F08', 'full', 'display and Drive overrides'),
  claim('opencode', 'F08', 'full', 'model/agent display and override'),
  claim('pi', 'F08', 'full', 'model/thinking display and override'),
  claim('omp', 'F08', 'full', 'model/thinking display and override'),
  claim('reasonix', 'F08', 'full', 'provider/model identity; in-session switch through session/set_config_option on 1.25.2 and 2.61.0; effort levels for the running model; readOnly and dontAsk on 2.61.0'),
  claim('grok', 'F08', 'full', 'durable labels plus ACP model, effort, and mode selection survive create, relaunch, replay, and restart'),
  claim('cline', 'F08', 'partial', 'durable labels plus configured provider/model and ask/auto/plan mode propagate at managed creation; on Hub core 0.2.1 or newer a prompt may switch to another model the profile lists for the session\'s provider (session.update_connection); other providers and reasoning effort are not offered'),
  claim('kilo', 'F08', 'partial', 'provider model labels and model selection propagate through create, live SSE, replay, and restart; Drive offers Kilo\'s primary agents and its per-session auto-approve rule as the permission mode, each applied with the next prompt; no create-time mode'),

  // F09 slash commands/skills/templates
  claim('claude', 'F09', 'partial', 'native command discovery; hooks cannot inject prompt commands'),
  claim('codex', 'F09', 'partial', 'native slash/skills where app-server exposes them'),
  claim('opencode', 'F09', 'full', 'server command registry; documented TUI built-ins tracked separately'),
  claim('pi', 'F09', 'full', 'get_commands registry; TUI/RPC-only gaps tracked separately'),
  claim('omp', 'F09', 'full', 'get_available_commands registry; pinned native drift gate remains follow-up work', 'L2'),
  claim('reasonix', 'F09', 'partial', 'captured ACP command catalog and native /explore result on 2.61.0 and 1.25.2; 1.25.2 custom and MCP-prompt commands store their expansion and end Drive', 'L2'),
  claim('grok', 'F09', 'partial', 'ACP command catalogs and invocation ship on 1.0.13 or newer; native command breadth remains narrower than terminal documentation', 'L2'),
  claim('cline', 'F09', 'n/a', 'the measured Hub answers prompt_commands.* with unsupported_command and lists no plugin commands; Drive advertises only its lifecycle Stop action'),
  claim('kilo', 'F09', 'n/a', 'the measured store exposes no command registry and Observe has no prompt-command path'),

  // F10 todo/task list
  claim('claude', 'F10', 'full', 'TodoWrite to task-list-state'),
  claim('codex', 'F10', 'full', 'update_plan to task-list-state'),
  claim('opencode', 'F10', 'full', 'todowrite to task-list-state'),
  claim('pi', 'F10', 'n/a', 'no native todo tool'),
  claim('omp', 'F10', 'n/a', 'no mapped native todo tool'),
  claim('reasonix', 'F10', 'partial', 'ACP plan updates and stored todo_write calls map to one task panel; host-advanced steps are live-only; no mutation controls'),
  claim('grok', 'F10', 'partial', 'ACP plan updates from todo_write and task_completed snapshots map to native task-list state; Grok exposes no ACP route that changes todos'),
  claim('cline', 'F10', 'n/a', 'Cline\'s tasks tool and Hub task.* commands manage workspace-wide tasks, not a per-session list; no session todo state exists'),
  claim('kilo', 'F10', 'partial', 'captured todowrite parts map to task-list-state on 7.4.23, 7.5.16 and 7.8.40; no mutation controls'),

  // F11 subagents/workflows/activity
  claim('claude', 'F11', 'full', 'Task plus UltraCode/workflow activity'),
  claim('codex', 'F11', 'full', 'spawn/wait-derived subagents'),
  claim('opencode', 'F11', 'partial', 'OpenCode 1 and foreground OpenCode 2 task/subagent progress; subagent sessions are nested Observe-only roster rows (7 days, 32 per parent, parent listed) and OpenCode 1 parents answer their subagents\' permissions and questions; OpenCode 2.3 background subagents and shells are background rows while the parent reads idle, from job events on 2.4 and bounded job-list reads on 2.3, with no progress inside a running job'),
  claim('pi', 'F11', 'n/a', 'no native subagent/workflow concept'),
  claim('omp', 'F11', 'n/a', 'native subagent events are deliberately outside the v1 adapter'),
  claim('reasonix', 'F11', 'partial', 'finished sub-agent transcripts are Observe-only child rows with origin subagent and parentThreadId (captured on 1.25.2 and 2.61.0); a running sub-agent lives only in Reasonix memory'),
  claim('grok', 'F11', 'partial', 'background-task activity and subagent cards named by spawn description and type, with elapsed time and tool counts; exact native parent/child metadata publishes a linked child roster row; child sessions remain Observe-only'),
  claim('cline', 'F11', 'partial', 'spawn_agent activity and measured parent/subagent document identities render; team/workflow controls remain unsupported'),
  claim('kilo', 'F11', 'partial', 'a live-qualified native parent_id capture publishes linked child rows as Observe-only with no child writer controls'),

  // F12 user-to-agent files
  claim('claude', 'F12', 'full', 'native file/image input through Drive'),
  claim('codex', 'F12', 'full', 'inbox path read by Codex'),
  claim('opencode', 'F12', 'full', 'single and multi-file input'),
  claim('pi', 'F12', 'full', 'byte-exact inbox upload'),
  claim('omp', 'F12', 'full', 'byte-exact inbox upload'),
  claim('reasonix', 'F12', 'partial', 'workspace-inbox files go as @ references whose stored echo is pinned on 1.25.2 and 2.61.0; the model reads them with its own tools; no inline images'),
  claim('grok', 'F12', 'partial', 'images inline and staged workspace-inbox files as resource links; Grok stores one durable chunk per block and the prompt row counts its images (captured on 1.0.106 over raw ACP, not through the adapter)'),
  claim('cline', 'F12', 'partial', 'on Hub core 0.2.1 or newer, PNG/JPEG/GIF/WebP files go as run.start images and other text files by workspace-inbox path; Cline persists both on the prompt\'s own row, which Drive matches exactly (captured on 3.0.75 and 3.0.76); binary non-image files are refused'),
  claim('kilo', 'F12', 'partial', 'files are staged in the session\'s workspace inbox and named by path in the prompt text; Kilo stores that text verbatim and reads the files (captured on 7.4.23, 7.5.16 and 7.8.40)'),

  // F13 agent-to-user artifacts
  claim('claude', 'F13', 'partial', 'maps native SendUserFile records, auto-surfaces its native Write of a deliverable file inside cwd, app-driven sessions deliver through a per-session outbox directory the broker launches Claude with, and mod-synced terminals through one their registration is issued and the mod sets with $.env.set; Observe-only terminal sessions have none'),
  claim('codex', 'F13', 'partial', 'threads the broker creates or cold-loads deliver through a per-thread outbox directory set in that thread\'s own config; threads a terminal loaded have none, and the shared cwd outbox stays closed'),
  claim('opencode', 'F13', 'full', 'session-qualified send_file plus exact native write events'),
  claim('pi', 'F13', 'full', 'session-qualified bridge send-file route'),
  claim('omp', 'F13', 'full', 'session-qualified bridge send-file route'),
  claim('reasonix', 'F13', 'n/a', 'Reasonix ACP sends text only and has no artifact route'),
  claim('grok', 'F13', 'n/a', 'none of the 24 tools Grok 1.0.106 lists sends a file to the user, and no session-qualified delivery route exists'),
  claim('cline', 'F13', 'n/a', 'artifact.created is declared but never emitted by Hub core 0.2.2 and assistant.media carries only model-generated media; no session-qualified delivery route exists'),
  claim('kilo', 'F13', 'partial', 'a native write of a deliverable inside cwd auto-surfaces; Kilo\'s send_file delivers to Kilo\'s own cloud, so no session-qualified delivery route exists'),

  // F14 lifecycle/history mutation
  claim('claude', 'F14', 'partial', 'resume/Drive/stop; fork/rename/export gaps'),
  claim('codex', 'F14', 'partial', 'observe/resume/live; archive/delete/fork UI gaps'),
  claim('opencode', 'F14', 'partial', 'rename/fork plus stop/compact/undo/redo; export mapped (needs L2); timeline gap remains', undefined, {
    capabilityIds: [
      'opencode.server.session.rename',
      'opencode.server.session.fork',
      'opencode.cli.export',
      'opencode.server.session.timeline',
    ],
    reviewedNativeVersions: { opencode: '1.16.2' },
  }),
  claim('pi', 'F14', 'partial', 'create/reload/quit/fork/clone/name covered; switch excluded by review; export mapped (needs L2)', undefined, {
    capabilityIds: ['pi.rpc.set_session_name', 'pi.rpc.fork', 'pi.rpc.clone', 'pi.rpc.export_html'],
    reviewedNativeVersions: { pi: '1.6.0' },
  }),
  claim('omp', 'F14', 'partial', 'create/reload/quit/name/export covered; fork on omp 19.1.0 (bare fork copies the whole session), none on 17.4.2; clone is unavailable through RPC', undefined, {
    reviewedNativeVersions: { omp: '19.1.0' },
  }),
  claim('reasonix', 'F14', 'partial', 'durable create/load/cancel and rewrite reset; rename, fork, and export have no ACP method or CLI command', undefined, {
    reviewedNativeVersions: { reasonix: '2.61.0' },
  }),
  claim('grok', 'F14', 'partial', 'create, durable load, cancel, history reset, exact-id terminal handoff, native rename of app-created sessions, and whole-session fork ship; clone (none) and export (Markdown only) are unsupported', undefined, {
    reviewedNativeVersions: { grok: '1.0.106' },
  }),
  claim('cline', 'F14', 'partial', 'managed create/resume/stop, Observe rewrite reset, native rename, and exact-id terminal handoff ship; replacement-Hub resume, fork, clone, and export are unsupported (session.fork is unsupported_command; session.restore needs a git checkpoint; cline history export starts the default Hub)', undefined, {
    reviewedNativeVersions: { cline: '3.0.76' },
  }),
  claim('kilo', 'F14', 'partial', 'create, live attach, cancel, native rename, retained-history reset, native fork (whole or before a message), `kilo export` JSON, and exact-session terminal handoff ship; clone is unsupported', undefined, {
    reviewedNativeVersions: { kilo: '7.4.23' },
  }),

  // F15 runtime/tokens/context/status
  claim('claude', 'F15', 'full', 'runtime/status/token display with hooks caveat'),
  claim('codex', 'F15', 'full', 'runtime/status; no fabricated token split'),
  claim('opencode', 'F15', 'full', 'runtime/status/tokens plus per-step context used from native tokens over the catalog limit.context window'),
  claim('pi', 'F15', 'full', 'runtime/status/tokens plus exact native used/max context stats'),
  claim('omp', 'F15', 'full', 'runtime/status/tokens plus exact native used/max context stats'),
  claim('reasonix', 'F15', 'partial', 'assistant runtime, status, cumulative tokens, and cost map with monotonic partial-update merging; context used/max on 2.61.0 Drive only (ACP usage_update)'),
  claim('grok', 'F15', 'partial', 'turn completion, status, per-turn tokens, run summaries, and aggregate context usage map without fabricated cumulative totals; each model carries its totalContextTokens window'),
  claim('cline', 'F15', 'partial', 'live Hub status/tokens plus durable run summaries, cache-inclusive token metrics, and cost render without double-counting; each model carries the contextWindow Cline\'s catalog states; no per-request resident usage exists, so there is no context meter'),
  claim('kilo', 'F15', 'partial', 'live status, run summaries, model identity, cache-aware tokens, and cost render; per-step context used from native tokens over the catalog limit.context window'),

  // F16 security/auth/boundaries
  claim('claude', 'F16', 'full', 'hook path auth/data-loss hardening; broader read auth follow-up'),
  claim('codex', 'F16', 'partial', 'path/id guards; app-server auth follows native daemon'),
  claim('opencode', 'F16', 'partial', 'path/artifact guards; shared-server auth is native deployment concern'),
  claim('pi', 'F16', 'partial', 'bridge token/auth plus path guards; broader read auth follow-up'),
  claim('omp', 'F16', 'partial', 'separately scoped bridge token/auth plus path guards; broader read auth follow-up'),
  claim('reasonix', 'F16', 'partial', 'local stdio, component-checked store reads, schema/path/frame bounds, and ownership fences; native per-write identity is unmeasured'),
  claim('grok', 'F16', 'partial', 'no-follow bounded store reads, authenticated floored-version ACP, path/frame limits, provenance, and foreign-writer demotion ship'),
  claim('cline', 'F16', 'partial', 'no-follow bounded snapshots plus owner-only Hub discovery, isolated profile/port, floored-version gate, frame bounds, epoch fencing, and foreign-run demotion ship'),
  claim('kilo', 'F16', 'partial', 'no-follow bounded SQLite, floored-version Basic-auth host, dedicated-port ownership proof, origin-bound credentials, and writer demotion ship'),
];
