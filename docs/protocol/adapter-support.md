# Adapter support and evidence

The broker presents one protocol across Claude Code, Codex, OpenCode, Pi, omp,
Kimi Code, DeepSeek Harness, Antigravity, Reasonix, Grok Build, Cline, and Kilo
Code. The generated matrix below covers the nine whose claims carry the
required evidence. omp, Reasonix, Grok Build, Cline, and Kilo Code remain
experimental because their upstream contracts are version-sensitive, but their
measured shipped postures have completed installed physical acceptance. Kimi
Code, DeepSeek Harness, and Antigravity are also described under
[experimental adapters](#experimental-adapters).
Support claims are generated from `support-matrix-claims.ts` and must have the
evidence level required by `trace-manifest.ts`.

Evidence levels are:

- `L0`: static or unit evidence.
- `L1`: component or browser evidence.
- `L2`: broker and adapter integration evidence.
- `L3`: opt-in real-agent/runtime evidence.
- `D`: capability discovery evidence.

Run these checks from the repository root:

```bash
bun run scripts/broker/tests_traces/check-trace-manifest.ts
bun run scripts/broker/tests_traces/check-support-matrix-coverage.ts
bun run scripts/broker/tests_traces/render-support-matrix.ts --write
```

<!-- BEGIN GENERATED SUPPORT MATRIX -->

| Function | Claude Code | Codex | OpenCode | Pi | omp | Reasonix | Grok Build | Cline | Kilo Code |
|---|---|---|---|---|---|---|---|---|---|
| F01 discover/history/reattach | full: JSONL observe plus Drive/resume | full: rollout observe plus app-server resume/live | full: shared-server plus private observe | full: JSONL/RPC observe plus bridge | full: JSONL/RPC observe plus bridge | full: bounded file-store observe plus ACP create/load and cross-client reattach | full: bounded local-store Observe plus authenticated ACP create/load, Drive, and cross-client reattach on 1.0.13 or newer | partial: bounded parent/subagent Observe plus isolated managed-Hub Create/Drive and cross-client reattach on 3.0.61 or newer; a replacement Hub epoch revokes Drive | full: bounded SQLite Observe plus authenticated managed-server create, live attach, and restart reattach on 7.4.23 or newer |
| F02 true sync | partial: mod true sync over the local broker socket: prompt, steer, stop and approvals both ways on a terminal session the user owns; not offered on native Windows or below Claude Code 2.1.288, where the session keeps Observe and Take over | full: managed app-server live thread | full: V1 shared `serve` plus `attach` TUI; V2 shared service plus `opencode <dir> -s <id>` | full: bridge extension | partial: bridge true-sync is physically proved for the measured version; reusable L3 TUI drift coverage remains outside the tracked matrix | n/a: broker-owned ACP has no terminal join; exact --resume session targeting is unpinned | n/a: a Grok session is held by one process; live sharing needs Grok's opt-in leader daemon, which the adapter does not use (--no-leader); exact-id terminal resume is a separate handoff | n/a: cline --id starts a separate handoff process; no measured channel joins that process to the broker-owned Hub Drive | n/a: exact-session `kilo --session <id>` resume is a separate handoff process, offered when the managed serve is 7.5.16 or newer; no terminal-join channel exists |
| F03 prompt/queue/stop | full: Drive prompt/stop; a terminal session synced through the mod also takes prompt, steer and stop (F02) | full: Drive/live; queued steer guarded | full: shared server; private Drive partial but prompt path covered | full: resume/bridge; queue semantics partial but prompt/stop path covered | full: resume/bridge; queue semantics partial but prompt/stop path covered | full: ACP prompt FIFO, pending replay, cancel, and detected ownership-loss stop | full: authenticated ACP Drive serializes prompts, reconciles durable echoes, cancels turns, and revokes on ownership loss | full: isolated Hub Drive serializes run.start, reconciles queued echoes after terminal reply plus durable reread, aborts turns, and revokes on ownership loss | full: authenticated prompt_async, abort, echo correlation, and broker-owned single-writer boundaries ship on the managed host |
| F04 answer/thinking streaming | partial: externally launched hooks are block-level; Drive is fuller | full: app-server streaming; observe rollout limited | full: answer/thinking lanes | partial: live tool-output streaming thinner than RPC history | partial: live tool-output streaming thinner than RPC history | partial: ACP answer/thinking lanes converge with flat replay; tool progress is terminal-only | partial: ACP answer/thinking chunks share one live/replay fold; installed streaming/final convergence is proved, while upstream chunk cadence remains undocumented | partial: live Hub answer/reasoning events and stored blocks converge through canonical presentation; native flush granularity remains unverified | partial: live SSE and SQLite replay share answer/reasoning semantics and stable part identity; installed streaming/final convergence is proved, while upstream chunk cadence remains undocumented |
| F05 tool display | full: common Claude tools, TodoWrite, diffs | full: exec/patch/read/search plus subagent control suppression | full: bash/edit/read/search summaries | full: common built-ins after enrichment | full: common built-ins after shared-engine enrichment | partial: ACP tool titles and bounded text results (live content text, stored rows) are preserved without path/diff enrichment | partial: ACP tool metadata, arguments, and bounded results are preserved without unmeasured path/diff promotion | partial: live Hub and stored tool identities, names, bounded payloads, and subagent activity render without guessed path/diff promotion | partial: captured bash/write/read/edit/glob/grep/todowrite/webfetch parts, identical on 7.4.23, 7.5.16 and 7.8.40, map with exit codes, paths, diffs and counts |
| F06 permissions | full: PreToolUse hooks and Drive; L3 app-answer exists | full: app-server permission path | full: SSE/REST permission path | full: bridge permission and RPC confirm | full: bridge permission and RPC confirm | full: per-tool ACP permission cards round-trip canonical allow/reject decisions | partial: 1.0.92 asks permission for file writes in the default mode; allow-once and reject settle the card, and a reject ends the turn as cancelled (measured 2026-11-24); 1.0.13 and 1.0.24 issued no permission request | full: managed-Hub per-tool approval cards round-trip approve/reject and are cancelled on stop, close, or ownership loss | full: authenticated per-tool HTTP/SSE permission requests and replies preserve actionable ownership |
| F07 questions | full: AskUserQuestion and Drive | full: app-server tool/MCP questions | full: SSE/REST question channel | partial: resume/RPC select works; live bridge ask_user works; native TUI dialogs terminal-only | partial: resume/RPC select and 19.1.0 HTML forms work, and withdrawn forms close; live bridge ask_user works; native TUI dialogs terminal-only | partial: captured ACP ask requests on 1.25.2 and 2.61.0 round-trip as single-choice question cards; multi-select and free text are not offered; a dismissal ends the turn natively | partial: Drive answers the captured 1.0.106 _x.ai/ask_user_question (single choice, multi-select, typed answer, dismissal; Stop or Grok's withdrawal closes the card); Observe shows no question cards | partial: sessions created on Hub core 0.2.1 or newer carry Cline's ask_question tool; its question and options open a question card that also takes typed text, the answer returns through capability.respond, and dismissal reaches Cline as its own did-not-answer tool error; Observe shows no question cards | partial: the captured 7.5.16 question tool becomes a question card, also when already waiting at attach; an answer or dismissal from the app reaches the waiting turn |
| F08 model/effort/mode display/override | full: display plus Drive overrides; hooks locked when not injectable | full: display and Drive overrides | full: model/agent display and override | full: model/thinking display and override | full: model/thinking display and override | full: provider/model identity; in-session switch through session/set_config_option on 1.25.2 and 2.61.0; effort levels for the running model; readOnly and dontAsk on 2.61.0 | full: durable labels plus ACP model, effort, and mode selection survive create, relaunch, replay, and restart | partial: durable labels plus configured provider/model and ask/auto/plan mode propagate at managed creation; on Hub core 0.2.1 or newer a prompt may switch to another model the profile lists for the session's provider (session.update_connection); other providers and reasoning effort are not offered | partial: provider model labels and model selection propagate through create, live SSE, replay, and restart; Drive offers Kilo's primary agents and its per-session auto-approve rule as the permission mode, each applied with the next prompt; no create-time mode |
| F09 slash commands/skills/templates | partial: native command discovery; hooks cannot inject prompt commands | partial: native slash/skills where app-server exposes them | full: server command registry; documented TUI built-ins tracked separately | full: get_commands registry; TUI/RPC-only gaps tracked separately | full: get_available_commands registry; pinned native drift gate remains follow-up work | partial: captured ACP command catalog and native /explore result on 2.61.0 and 1.25.2; 1.25.2 custom and MCP-prompt commands store their expansion and end Drive | partial: ACP command catalogs and invocation ship on 1.0.13 or newer; native command breadth remains narrower than terminal documentation | n/a: the measured Hub answers prompt_commands.* with unsupported_command and lists no plugin commands; Drive advertises only its lifecycle Stop action | n/a: the measured store exposes no command registry and Observe has no prompt-command path |
| F10 todo/task list | full: TodoWrite to task-list-state | full: update_plan to task-list-state | full: todowrite to task-list-state | n/a: no native todo tool | n/a: no mapped native todo tool | partial: ACP plan updates and stored todo_write calls map to one task panel; host-advanced steps are live-only; no mutation controls | partial: ACP plan updates from todo_write and task_completed snapshots map to native task-list state; Grok exposes no ACP route that changes todos | n/a: Cline's tasks tool and Hub task.* commands manage workspace-wide tasks, not a per-session list; no session todo state exists | partial: captured todowrite parts map to task-list-state on 7.4.23, 7.5.16 and 7.8.40; no mutation controls |
| F11 subagents/workflows/activity | full: Task plus UltraCode/workflow activity | full: spawn/wait-derived subagents | partial: OpenCode 1 and foreground OpenCode 2 task/subagent progress; subagent sessions are nested Observe-only roster rows (7 days, 32 per parent, parent listed) and OpenCode 1 parents answer their subagents' permissions and questions; OpenCode 2.3 background subagents and shells are background rows while the parent reads idle, from job events on 2.4 and bounded job-list reads on 2.3, with no progress inside a running job | n/a: no native subagent/workflow concept | n/a: native subagent events are deliberately outside the v1 adapter | partial: finished sub-agent transcripts are Observe-only child rows with origin subagent and parentThreadId (captured on 1.25.2 and 2.61.0); a running sub-agent lives only in Reasonix memory | partial: background-task activity and subagent cards named by spawn description and type, with elapsed time and tool counts; exact native parent/child metadata publishes a linked child roster row; child sessions remain Observe-only | partial: spawn_agent activity and measured parent/subagent document identities render; team/workflow controls remain unsupported | partial: a live-qualified native parent_id capture publishes linked child rows as Observe-only with no child writer controls |
| F12 user-to-agent files | full: native file/image input through Drive | full: inbox path read by Codex | full: single and multi-file input | full: byte-exact inbox upload | full: byte-exact inbox upload | partial: workspace-inbox files go as @ references whose stored echo is pinned on 1.25.2 and 2.61.0; the model reads them with its own tools; no inline images | partial: images inline and staged workspace-inbox files as resource links; Grok stores one durable chunk per block and the prompt row counts its images (captured on 1.0.106 over raw ACP, not through the adapter) | partial: on Hub core 0.2.1 or newer, PNG/JPEG/GIF/WebP files go as run.start images and other text files by workspace-inbox path; Cline persists both on the prompt's own row, which Drive matches exactly (captured on 3.0.75 and 3.0.76); binary non-image files are refused | partial: files are staged in the session's workspace inbox and named by path in the prompt text; Kilo stores that text verbatim and reads the files (captured on 7.4.23, 7.5.16 and 7.8.40) |
| F13 agent-to-user artifacts | partial: maps native SendUserFile records, auto-surfaces its native Write of a deliverable file inside cwd, app-driven sessions deliver through a per-session outbox directory the broker launches Claude with, and mod-synced terminals through one their registration is issued and the mod sets with $.env.set; Observe-only terminal sessions have none | partial: threads the broker creates or cold-loads deliver through a per-thread outbox directory set in that thread's own config; threads a terminal loaded have none, and the shared cwd outbox stays closed | full: session-qualified send_file plus exact native write events | full: session-qualified bridge send-file route | full: session-qualified bridge send-file route | n/a: Reasonix ACP sends text only and has no artifact route | n/a: none of the 24 tools Grok 1.0.106 lists sends a file to the user, and no session-qualified delivery route exists | n/a: artifact.created is declared but never emitted by Hub core 0.2.2 and assistant.media carries only model-generated media; no session-qualified delivery route exists | partial: a native write of a deliverable inside cwd auto-surfaces; Kilo's send_file delivers to Kilo's own cloud, so no session-qualified delivery route exists |
| F14 lifecycle/history mutation | partial: resume/Drive/stop; fork/rename/export gaps | partial: observe/resume/live; archive/delete/fork UI gaps | partial: rename/fork plus stop/compact/undo/redo; export mapped (needs L2); timeline gap remains | partial: create/reload/quit/fork/clone/name covered; switch excluded by review; export mapped (needs L2) | partial: create/reload/quit/name/export covered; fork on omp 19.1.0 (bare fork copies the whole session), none on 17.4.2; clone is unavailable through RPC | partial: durable create/load/cancel and rewrite reset; rename, fork, and export have no ACP method or CLI command | partial: create, durable load, cancel, history reset, exact-id terminal handoff, native rename of app-created sessions, and whole-session fork ship; clone (none) and export (Markdown only) are unsupported | partial: managed create/resume/stop, Observe rewrite reset, native rename, and exact-id terminal handoff ship; replacement-Hub resume, fork, clone, and export are unsupported (session.fork is unsupported_command; session.restore needs a git checkpoint; cline history export starts the default Hub) | partial: create, live attach, cancel, native rename, retained-history reset, native fork (whole or before a message), `kilo export` JSON, and exact-session terminal handoff ship; clone is unsupported |
| F15 runtime/tokens/context/status | full: runtime/status/token display with hooks caveat | full: runtime/status; no fabricated token split | full: runtime/status/tokens plus per-step context used from native tokens over the catalog limit.context window | full: runtime/status/tokens plus exact native used/max context stats | full: runtime/status/tokens plus exact native used/max context stats | partial: assistant runtime, status, cumulative tokens, and cost map with monotonic partial-update merging; context used/max on 2.61.0 Drive only (ACP usage_update) | partial: turn completion, status, per-turn tokens, run summaries, and aggregate context usage map without fabricated cumulative totals; each model carries its totalContextTokens window | partial: live Hub status/tokens plus durable run summaries, cache-inclusive token metrics, and cost render without double-counting; each model carries the contextWindow Cline's catalog states; no per-request resident usage exists, so there is no context meter | partial: live status, run summaries, model identity, cache-aware tokens, and cost render; per-step context used from native tokens over the catalog limit.context window |
| F16 security/auth/boundaries | full: hook path auth/data-loss hardening; broader read auth follow-up | partial: path/id guards; app-server auth follows native daemon | partial: path/artifact guards; shared-server auth is native deployment concern | partial: bridge token/auth plus path guards; broader read auth follow-up | partial: separately scoped bridge token/auth plus path guards; broader read auth follow-up | partial: local stdio, component-checked store reads, schema/path/frame bounds, and ownership fences; native per-write identity is unmeasured | partial: no-follow bounded store reads, authenticated floored-version ACP, path/frame limits, provenance, and foreign-writer demotion ship | partial: no-follow bounded snapshots plus owner-only Hub discovery, isolated profile/port, floored-version gate, frame bounds, epoch fencing, and foreign-run demotion ship | partial: no-follow bounded SQLite, floored-version Basic-auth host, dedicated-port ownership proof, origin-bound credentials, and writer demotion ship |

<!-- END GENERATED SUPPORT MATRIX -->

The generated table describes protocol support, not a promise that every
upstream agent exposes every feature. A partial or unavailable cell must remain
explicit rather than being inferred from tool names in client code.

## Codex background commands

Driven and shared-runtime Codex connections observe background commands on the
app-server connection that already owns their session. The adapter never starts
a server, loads an unrelated thread, or calls `clean` or `terminate` to observe
commands. Rollout-only Observe sessions do not advertise live command cards.
The new surface requires client contract revision 26 for safe reconnect
reconciliation. Older clients keep existing Codex functionality; this does not
raise the minimum supported Codex version or the general client minimum.
Native control-socket symlinks are supported for read-only routing and runtime
identity. Dangling or non-socket targets remain unknown; this does not grant
permission to start, stop or claim the target process.

Capabilities are independent of the general Codex version requirement:

| Evidence available | Behavior |
| --- | --- |
| Validated running-terminal list | Reconcile running commands, including on idle threads |
| Correlated command lifecycle notifications | Record exact exit code, outcome and duration; a command still open when its turn ends can be shown without list support |
| Command output notifications | Show a bounded available tail, marked truncated because Codex may omit output already returned at yield |
| Paginated item history plus a retained command identity | Recover the exact result after reconnecting to the same runtime |
| Missing or stale runtime evidence | Withdraw the running card without claiming success or failure |

Real isolated captures verified live success and failure on Codex 0.142.5 and
0.155.1, and disconnected bounded-history recovery on 0.155.1. The measured
0.142.5 binary lacks `thread/items/list` and advertises a per-turn item endpoint
that replies “not supported yet”; its live command results remain supported,
but bounded offline recovery is unavailable. The adapter probes the declared
legacy endpoint rather than using a version cutoff. This evidence sample is
not a version allowlist. Production-daemon, joined-terminal and phone physical
acceptance remain separate from these isolated captures and fixture tests.

The adapter retains up to 128 identities per session and caches up to 32 active
or recently closed session ledgers for six hours in broker memory. Reconnect recovery is
limited to those identities and the newest 128 native history items; it is not
a complete historical job archive. A broker restart loses this memory. A native
runtime replacement starts a different identity scope. Commands completed before
they were observed cannot safely be reconstructed as background work from the
rollout alone. Existing session, history and control support remain available
when a runtime lacks one of these background capabilities.

Only attached product clients enable reconciliation. The normal interval is five
seconds, with bounded transient-error backoff to ten seconds. One sweep permits
four pages of 32 running rows and, when exact completion is missing, four
history requests of at most 32 items. Legacy history discovery and capability
probes consume the same four-request budget; discovery inspects four recent
turn IDs. Requests are serial, each has a 1.5-second timeout, and
overlapping sweeps coalesce. A response over 128 KiB is rejected after receipt.
Malformed, failed, repeated or capped pagination never counts as an empty list.
Running evidence expires after 30 seconds and is withdrawn on the next sweep.

At most 16 running cards and eight recent finished cards are included in current
overlays. Each output preview is at most 4 KiB and 40 lines; unchanged cards are
not re-emitted, and changing running output has a five-second minimum interval.
Thus steady preview text is bounded to 12.8 KiB/s per attached client, plus
bounded labels, identities and JSON framing. Exact completion and withdrawal
transitions bypass that delay. Every completion is delivered before the result
window is applied. Finished cards remain available for dismissal in the client.
Reconnect replays retained outcomes without automatically dismissing older
results. A bounded `codex.background-running-snapshot` event reconciles missing
running identities even when individual withdrawals were evicted or broker
memory was lost. It never removes completed results or another agent's cards.

Cursor reconnects also replay retained withdrawals and exact outcomes outside
that display window, without withdrawing completed results. Those older catch-up
frames omit output and are bounded by the same 128 retained identities
(at most 129 frames including current cards and running-state reconciliation).
They repair missed live updates without resetting transcript history.
This reconciliation has the same in-memory retention limits described above.
On notification-only runtimes, fresh nonempty output matching an admitted
command and its exact turn can restore a stale card. Empty output, another
turn, replayed starts, and output after a terminal outcome cannot reopen it.

## Experimental adapters

Kimi Code is not yet part of the generated stable support matrix. Its source
adapter is registered by default and served to any client that can decode its
integration kind. It connects to the local server `kimi web` starts, which
cosyncing never installs, and currently covers discovery and read-only observe
for every session on that server, plus Drive — prompts, approvals, question
replies, interruption, model selection, mode selection, file and image
attachments, and the server's own slash commands — for the sessions cosyncing
created, session creation and rename, explicit takeover for the ones it did not,
and returning Drive to the terminal. Mode selection covers Kimi's three approval
modes and its plan mode. Agent switching is not offered: Kimi's server has no
route that lists its agent profiles, and Kimi Code 2.7 and newer accept a
profile only when a session is created. The physical acceptance its claims will
rest on remains follow-up work. See
[Kimi Code setup](../supported_agents/kimi.md).

DeepSeek Harness is not yet part of the generated stable support matrix. Its
source adapter is registered by default and served to any client that can decode
its integration kind. It connects to a `dsh web` host that cosyncing never
installs, and currently covers discovery, bounded history, shared foreground
live control, create, rename and fork, prompt resolution, model and
permission-preset selection, the host's own slash commands, image attachments,
file attachments and read-only subagent sessions on 0.2, reconnect, and session
removal. Background resident subscription and final UI presentation remain
follow-up work.

An installed service may start and restart a locally launchable host, acting
only on a process it can prove it started. See
[DeepSeek Harness setup](../supported_agents/dsh.md).

Antigravity is not yet part of the generated stable support matrix. Its source
adapter is registered by default and served to any client that can decode its
integration kind. It reads the `agy` CLI's own conversation store — there is no
server, and nothing to install beyond the CLI — and currently covers discovery
and read-only observe for every stored conversation, Drive through a
broker-owned `agy` child that starts on the first prompt, a cross-client join
that shares one Drive between two clients, release to a terminal writer,
session creation, and model selection with reasoning efforts read from the
CLI's live catalog. On CLI 1.5.27 and later that child is the CLI's ACP server
(`agy acp`), which adds image and file input, approvals, Stop, failed-turn
reporting and a context meter; older CLI versions keep the text-only
stream-json Drive and refuse attachments with the version they need. See
[Antigravity setup](../supported_agents/antigravity.md).

omp has evidence-backed rows in the generated matrix and completed terminal,
wire, and installed-client physical acceptance. It reuses the shared Pi engine
through an omp-specific dialect, store, credentials, and packaged bridge; it
does not alias Pi state. See [omp setup](../supported_agents/omp.md).

Reasonix has evidence-backed rows in the generated matrix and completed its
installed wire/client physical acceptance. Observe reads its bounded local store;
Resume and create use one broker-owned ACP child per driven session. Joined
clients share that writer, and a detectable foreign durable write demotes it.
Native per-write identity remains unmeasured, so an exact same-text collision
remains an explicit coexistence limitation. An open session can switch model in
place, files reach Reasonix as workspace-inbox `@` references, its questions are
answered in the app, and finished sub-agents appear as Observe-only child rows.
Reasonix has no verified terminal join or durable-store usage totals; live ACP usage updates supply
cumulative tokens and cost, and on 2.61.0 a Drive connection also maps the
context-window reading (`usage_update` used/size).
See [Reasonix setup](../supported_agents/reasonix.md).

Grok Build has evidence-backed rows in the generated matrix and completed its
installed wire/client physical acceptance. Observe reads its
bounded local store and starts no process. Version 1.0.13 or newer with
reusable cached authentication adds broker-owned ACP Create/Resume, prompt/cancel, approvals,
commands, model/effort/mode controls, and cross-client Drive. Captured on
1.0.106, Drive also sends images and workspace files, answers Grok's questions,
renames sessions this broker created natively, and forks whole sessions.
Older versions stay Observe-only. See
[Grok Build setup](../supported_agents/grok-build.md).

Cline has evidence-backed rows in the generated matrix. Default-profile Observe
reads bounded rewritten parent and subagent snapshots, across every schema
version listed in `CLINE_OBSERVE_VERSIONS`, and starts no
process. App-created sessions use an isolated broker-owned Hub on dedicated
port 25464 for Create/Resume, prompt/Stop, approvals, create-time model/mode,
and shared cross-client Drive, plus, on Hub core 0.2.1 or newer, images and
files, Cline's questions, and same-provider model switching. A terminal native reply plus an exact durable
reread replaces the queued echo. A replacement Hub epoch revokes Drive rather
than attempting Cline's unsafe stale-pid same-id reactivation. Setup never
reads Cline provider settings from disk. See
[Cline setup](../supported_agents/cline.md).

Kilo Code has evidence-backed rows in the generated matrix and completed its
managed-host, wire, and installed-client physical acceptance. SQLite Observe starts
no process. Version 7.4.23 or newer adds authenticated Create/Drive, prompt/cancel,
permission replies, model and approval-mode selection, file input by workspace
path, native rename, fork and export through a broker-owned loopback host on
dedicated port 4097. Captured native tool parts render. With a 7.5.16 or newer
host, a session can be handed to `kilo --session <id>` in a terminal; that is a
separate process, not a join. A user server on port 4096 remains unmanaged. See
[Kilo Code setup](../supported_agents/kilocode.md).

## Context window reporting

Codex, Grok Build 1.0.13, Pi, and omp can supply an attributable
`contextUsage` value with `{used, max}`. Codex derives it from native
token-count events, Grok from its durable signals file, and the Pi-family
adapters from the native `getContextUsage()` result exposed by RPC or bridge.
The client holds no model-to-window table and must not acquire one.

The denominator can also travel with the model: `ModelOption.contextWindow` is
the window the agent's own catalog states for that provider and model, and is
absent when the catalog states none. An adapter whose session stream reports
the context in use but no window sends `contextUsage` as `{used}` alone, and
the client measures it against the current model's `contextWindow`. An
adapter's own `max` always wins. With neither, the client renders **nothing**;
a catalog window alone, without a reading, never creates a meter.

OpenCode and Kilo Code send `{used}` alone, from the latest model step's five
disjoint token buckets, and state each model's `contextWindow` from their
catalog's `limit.context`; a limit of 0 is no window. Pi and omp list `contextWindow` on
every model as well, and Grok Build from its ACP model state's
`totalContextTokens`. Invalid or incomplete Pi-family context readings are
discarded.

The field is optional and additive. A client from before it ignores it, and a
broker from before it omits it; either way the meter appears only for a full
`{used, max}` pair, as before.

Two derivation hazards are documented on the `token-count` type in
`packages/typescript/protocol/src/index.ts`: cache-bucket semantics differ
per adapter, and cumulative totals must never be forwarded as per-reading
figures. Read that comment before computing anything from token buckets.

## Claude control boundary

Claude opens in read-only Observe. Drive is an explicit broker-owned Take-over
path that resumes the session in place; a takeover against a terminal that is
mid-turn is refused, and a terminal that writes later demotes the drive back to
Observe (two writers on one transcript would fork its history). The experimental
channel path is not a supported true-live control surface because current
runtime evidence does not provide the required permission-answer authority.
The packaged floor is therefore Observe plus Take over, on every host and every
version. On Linux, macOS and WSL hosts with Claude Code 2.1.288 or newer, setup can
also install a Claude Code mod, and a session you run in your own terminal then syncs
through it: prompts, a stop, and permission or question answers cross in both
directions while the terminal keeps the session. That route is consented at setup,
gated on the session's own permission mode, and fails open to Observe plus Take over
whenever anything about it is missing; see [Claude true sync](../supported_agents/claude-true-sync.md).
It is a separate surface from Take over, and while a mod is registered and reporting,
Take over is refused for that session rather than adding a second writer. The
experimental channel path remains unsupported: the required permission-answer
authority is not evidenced there. Source-only hook and coexistence harnesses are
contributor evidence; they do not change the packaged support claim.

## Managed runtime freshness

Long-lived managed runtimes are inspected through agent-owned providers. Binary
or configuration drift is a freshness condition, not an outage: automatic
restart waits indefinitely until the provider proves its native safety gate.
Unknown state fails closed.

The default Codex policy requires no attached threads. The optional idle policy
requires explicit informed confirmation and still blocks working, needs-input,
or unknown threads. OpenCode uses its own managed-session activity evidence.
Automatic updates have no force-after-timeout path. A manual per-runtime restart
or global restart requires explicit confirmation, rechecks lifecycle permission
at the mutation boundary, and re-inspects the runtime afterward. Confirmed Codex
recovery may terminate a stalled daemon only after independently verifying its
process identity. A missing control socket never proves that the old process
exited or released its thread writer locks. Concurrent restart requests share
one operation, and failed replacement verification remains an error.

Identical automatic restart failures (the same error for the same restart input:
pending changes, versions, configuration occurrence and any provider runtime
input, such as the Codex PID receipts) pause automatic restarts after three
attempts. A runtime input the failed attempt left behind, such as the receipt
of a daemon it started that then failed verification, counts as the same input.
The status then reports `error` with the failure and the pause. A `current`
probe, a restart input the failed attempts did not produce or a confirmed
manual restart re-arms them; the runtime-update attention item stays the one
occurrence.

The manual restart is a recovery control, not an update control. It stays
offered when the provider reports no pending change, because a wedged runtime
reports none: a terminal that will not start or a session create that fails is
invisible to the freshness probe. Clients gate it on `managed`, never on pending
drift. `managed` is the broker's own claim to the runtime's lifecycle, and it is
the only claim the restart route can honour: a provider that does not own the
runtime can only refuse, and that refusal caches an error state every connected
client then reads. Starting a runtime the broker does not currently own is a
different action and is not offered here.

A client must not describe a runtime as having failed its activity check merely
because the status carries no blocker count. Providers report counts only where
they have them: the Codex provider measures loaded-thread activity solely to
decide whether a pending change may be applied, so a current runtime carries
none, and the OpenCode provider gates on managed-session activity and never
sends counts at all. An absent count is not a probe result.
