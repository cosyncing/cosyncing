# Kilo Code (experimental)

The CLI, authenticated serve, live HTTP/SSE, and SQLite contracts are measured
against Kilo Code 7.4.23, which is the supported FLOOR rather than a pin. That
version or newer offers local-store Observe plus broker-owned Create and live
Drive. Older versions remain Observe-only.

```bash
type -a kilo
kilo --version
cosyncing setup
cosy restart
cosy doctor
```

Setup does not install or update Kilo Code. `KILO_DATA_DIR` selects a deliberate
non-default data directory and `COSYNCING_KILO_BIN` selects a deliberate
nonstandard executable. With managed-runtime consent, cosyncing starts the
installed 7.4.23-or-newer binary on dedicated loopback port 4097 with generated Basic authentication. It
records and supervises only the process it owns. A user-managed server on port
4096 is never adopted, stopped, or reconfigured.

## Current behavior

- Parent sessions are discovered from bounded, read-only snapshots of
  `~/.local/share/kilo/kilo.db` and its SQLite WAL sidecars.
- Kilo-named databases take precedence over legacy `opencode*.db` names inside
  the Kilo data directory. Files outside that directory are never searched.
- User text, answers, reasoning, terminal summaries, model/provider,
  display-only agent state, and cache-aware token usage map through the shared
  OpenCode-lineage contract.
- Kilo's tool calls show as tool rows, in history and live: a command with its
  output and exit code, a written or edited file with its diff and line counts,
  a read with its path and preview, glob and grep with their counts, a web
  fetch with its address, and the to-do list. Kilo Code 7.4.23, 7.5.16 and
  7.8.40 store and stream the same tool parts field for field.
- Recent incomplete rows do not imply that a Kilo process is still live. A
  live-qualified row gets working/idle status only from the authenticated
  managed server.
- A WAL commit triggers a fresh snapshot. Retained-history replacement resets
  history and invalidates stale paging instead of joining two database states.
- Unknown parts become named neutral context, never user messages.
- New Session, prompt/cancel, native rename, model selection, and per-tool
  permission replies use authenticated HTTP. SSE supplies live status, model,
  token/cache/cost, run-summary, and message updates; replay retains the same
  stable identities.
- Questions from Kilo's `question` tool appear as question cards, including a
  question that was already waiting when the app attached or reconnected. An
  answer or a dismissal sent from the app reaches the waiting Kilo turn, and the
  turn continues. Measured against Kilo Code 7.5.16.
- When a background subagent finishes, or a scheduled wakeup fires (Kilo Code
  7.7 and newer), Kilo posts a report to the session and starts a turn by
  itself. That report shows as a context block, not as a message from you, and
  the turn keeps Drive. A prompt typed in another Kilo client still ends Drive.
  Measured against Kilo Code 7.5.16 and 7.8.32.
- While Kilo cannot reach the model provider and waits to retry, the session
  shows as working, not idle.
- The mode picker of a driven session lists Kilo's primary agents for the
  session's folder: Code, Ask, Debug, Plan, the deprecated Orchestrator, and
  any primary agent your Kilo configuration adds. Kilo's subagents and its
  internal agents are not listed. A choice applies from the next prompt you
  send, which names it, and Kilo records it for the session with that prompt.
  Until you choose, the picker shows the agent Kilo last recorded. Measured
  against Kilo Code 7.5.16 and 7.8.40.
- The permission mode selector of a driven session offers Default approvals and
  Auto-approve. Auto-approve is Kilo's own auto-approve rule for that one
  session: its tool calls run without asking. (`/auto-approve` in Kilo's
  terminal sets the same rule for every session.) A choice reaches Kilo just
  before the next prompt you send, and the selector shows the mode Kilo has
  for the session. Measured against Kilo Code 7.4.23, 7.5.16 and 7.8.40.
- Files you attach are copied to `.cosyncing/inbox` in the session's folder and
  named by path at the end of your prompt. Kilo's read tool opens them, an
  image as an image. Kilo keeps the prompt as sent, so the transcript shows
  the path note. Measured against Kilo Code 7.4.23, 7.5.16 and 7.8.40.
- A driven session can be handed to Kilo's own terminal: Resume in Kilo Code
  copies `cd <folder> && kilo --session <id>`, which opens exactly that session
  in Kilo's terminal interface, and the app goes back to Observe. Kilo's
  terminal is a separate process that does not join the managed server, so the
  hand-off ends the app's Drive of that session. Observed sessions offer the
  same command. Measured against Kilo Code 7.5.16 and 7.8.40.
- Fork copies a session, whole or up to a message you choose, into a new
  session in the same folder, using Kilo's own fork. Measured against Kilo Code
  7.4.23, 7.5.16 and 7.8.40.
- Transcript export runs `kilo export`, Kilo's own JSON document of the session,
  which cosyncing redacts before it is delivered. Measured against Kilo Code
  7.4.23, 7.5.16 and 7.8.40.
- The model list carries each model's context window as Kilo's catalog states
  it. A model whose window Kilo states as 0 has none.
- A session's model is read from Kilo's session record (`model.id`), in the
  live list and in a fork's answer. Kilo records `variant: "default"` when a
  model was chosen without a variant; cosyncing reports that as no variant, so
  the session's model matches its entry in the model list.
- Kilo's model catalog lists every provider it knows, 8.6 MB on 7.8.40. It
  loads whole, so the model list and Drive work on current Kilo Code.
- A document, page, image or other deliverable file that Kilo writes with its
  write tool inside the session's folder shows as a file card, as for other
  agents.
- Native child rows are Observe-only and require a live-server-qualified
  `parent_id` relationship. The installed physical capture confirmed native
  parent/child identity while keeping the child free of writer controls.

## Limits

- No context meter yet: the model's context window is known, but the context in
  use is not reported for Kilo sessions.
- No terminal join. While the managed server is Kilo Code 7.4.x, no resume
  command is offered: a second Kilo Code 7.4.23 process did not take a prompt
  while a 7.4.23 server ran. Kilo Code 7.5.16 and newer did.
- A fork opens Observe-only. Drive is offered for sessions the app created.
- No clone: Kilo has no copy of a session other than fork.
- No permission mode at creation: Kilo keeps the mode on a session that
  exists, so the first prompt sets it.
- Kilo cannot send a file to the app. Kilo's `send_file` tool delivers to Kilo's
  own cloud and mobile app, not to cosyncing, and cosyncing adds no tool to
  Kilo. Only files Kilo writes in the session's folder show as file cards.
- A mode chosen in the app reaches Kilo only with the next prompt. If the
  session is closed and opened again before then, the choice is gone and the
  picker shows the agent Kilo last recorded.
- A Kilo session goal (7.6 and newer) runs its later turns by itself, and Kilo
  marks those turns in no way that tells them apart from text another client
  could send. The first such turn ends Drive of that session; Observe continues.
- Kilo v2 (the `kilo2` binary, released as `0.0.0-v2-…`) is a separate product
  and is not supported yet. Its sessions are not shown, Create and Drive stay
  off while `kilo` is Kilo v2, and `cosy doctor` says so.
- The installed physical pass confirmed the managed host, Create/Drive, model
  propagation, exact answer, token telemetry, native rename, and child roster.
  Tool display, permission modes, files, terminal resume, fork, and export were
  measured against downloaded Kilo Code builds in a sandbox, not in an
  installed physical pass.
