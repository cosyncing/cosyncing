# Grok Build (experimental)

The local-store and ACP contract is physically measured against Grok Build 1.0.13,
1.0.24 and 1.0.92. The shipped adapter offers Observe plus authenticated Create and
Resume on **1.0.13 or newer** — newer builds are not enumerated and do not need
to be. Grok updates itself in place, so a gate keyed to a version list would cost
you Create and Resume every time it did.

Builds older than 1.0.13 stay Observe-only: a missing capability is the one thing
no later check can detect. Everything else is enforced where it is used and fails
closed on its own — the ACP protocol major at handshake, reusable authentication
before any prompt, session-directory shape during discovery, and Create's
requirement that ACP and the durable store return the same new UUID. A future
build that genuinely breaks the contract is refused there, with a message naming
what broke, rather than by a version comparison that cannot say why.

1.0.13 and 1.0.24 completed installed wire/client physical acceptance,
including model/mode propagation, exact output, and context usage. 1.0.92 was
driven through the adapter in a throwaway home: Create, Resume by a fresh
adapter as after a broker restart, prompts, an approved and a rejected
permission, and Stop. That run used a custom model with an API key, so its
cached-token sign-in was not exercised. Images and files, question requests,
rename, fork, task lists, subagent names and per-model context windows were
captured on 1.0.106 over raw ACP against a scripted model with an API key; the
adapter's handling of them is covered by regressions built from those captures,
not yet by a run of the adapter against 1.0.106.

Install the official Grok Build CLI, then confirm that a new login shell can
find the installed version:

```bash
type -a grok
grok --version
cosyncing setup
cosy restart
cosy doctor
```

The official CLI may be newer than any measured version. Doctor reports that as a
pass, noting the build is newer than the baseline; it is not a warning, because
warning on every ordinary Grok release would train you to ignore doctor. Create
is shown only once the running build advertises reusable cached-token
authentication. Run `grok login` first when that readiness check fails.

Setup does not install or update Grok Build and does not edit its state. It
records the validated executable path for the durable broker service. `GROK_HOME`
selects a non-default local store root, and `COSYNCING_GROK_BIN` selects a
deliberate nonstandard executable.

## Current behavior

- Stored sessions are discovered and replayed through bounded, read-only
  `summary.json`, `updates.jsonl`, and `signals.json` reads. Observe starts no
  Grok process.
- New Session and Resume use one broker-owned ACP stdio child. Creation grants
  Drive only after ACP and the durable store return the same new UUID. Resume is
  limited to durable app-created provenance. No Grok child starts during Observe.
- Answer and thinking chunks use separate lanes. Tool metadata and bounded raw
  input/output are preserved. Unknown update kinds become named neutral context,
  never user messages.
- Prompt queue, allow-once/reject permission, commands, model/mode relaunch, and
  cross-client writer sharing are covered by deterministic regressions. Foreign
  writes or transcript rewrites terminate and revoke the broker writer.
- While the app drives a session, the title Grok generates after the first
  prompt replaces the session title, unless you named the session. A name given
  at Create or by Rename is stored by Grok itself as the session's manual title
  (`_x.ai/session/rename`), so its auto-titler leaves it alone, Grok's own
  session lists show it, and it survives a broker restart. If the running Grok
  child reports a switch to another listed model, the current model follows;
  1.0.92 was seen sending that report only while it loaded a session.
- Rename is native for sessions this broker created: a driven session is
  renamed through its running child, any other through a short child of its own;
  neither touches the transcript. Clearing the name removes only the app's
  name: Grok's `/rename --auto` has no ACP route, so a stored manual title stays.
  Other sessions keep the app's display name instead. The 1.0.92 and 1.0.106
  binaries both carry the rename and fork requests; on a build that refuses
  rename, Rename and a name given at Create fall back to the app's display
  name.
- Fork uses Grok's `_x.ai/session/fork`, which copies the whole session to a new
  id in the same folder. The copy is a top-level session this broker created, so
  it can be driven. Grok forks only from the end, so a fork from a chosen
  message is refused.
- Images and files can be sent with a prompt. An image goes inline; any other
  file goes as an ACP `resource_link` to the copy the broker staged in the
  workspace inbox, and Grok reads it and passes its contents to the model. The
  prompt's text is always sent as its own block: Grok stores each block as a
  separate durable chunk, and the text chunk is what proves the prompt was the
  app's. The prompt row counts its images; a linked file shows as named context.
  When Grok does not pass an image on (1.0.106 refuses images under 8x8 pixels
  or under 512 pixels in total), its reason shows as a notice. An image is sent
  only to a Grok process whose `initialize` answer advertised image input
  (`promptCapabilities.image: true`, as 1.0.92 and 1.0.106 do); otherwise the
  prompt is refused before anything is sent, with that reason, and the session
  stays driven. Files are sent either way. Whether 1.0.13 and 1.0.24 advertise
  image input was not measured.
- Questions the model asks with Grok's `ask_user_question` tool arrive as
  `_x.ai/ask_user_question` and show as question cards, including multi-select.
  A picked label, several labels, or typed text is sent back in the shape Grok
  takes; dismissing the card tells Grok the user declined to answer. Stop, or
  Grok withdrawing the question, closes the card.
- The task list the model keeps with `todo_write` (ACP `plan`) shows as the
  session's task list, with Grok's statuses and priorities.
- A subagent card is named by the description the model gave the subagent, with
  its type, elapsed time and tool-call count. Its child session is listed under
  the parent and is Observe-only.
- The model picker shows each model's context window as Grok's catalogue states
  it (`totalContextTokens`): 500000 for Grok's hosted models on 1.0.106, a
  custom model's `context_window`, or Grok's 200000 default when it sets none.
- A custom model whose `[model.<key>]` key differs from the `model` id it names
  keeps Drive on Resume and when chosen in the model picker. Grok stores the id
  and loads the model under its key, so the app shows the key, as the model
  picker lists it. After a model switch, Drive continues only once Grok's stored
  summary no longer names the model that ran before the switch.
- In the default mode Grok 1.0.92 asks before writing a file and reads without
  asking. Rejecting a write ends the turn as cancelled: Grok stops the turn
  itself rather than letting the model continue.
- Stop is offered as an action while driving. It sends ACP `session/cancel`,
  drops prompts not yet delivered, and keeps Drive; the turn closes as
  cancelled when Grok answers the prompt with `stopReason: cancelled`. If the
  prompt has not answered 10 seconds after Stop, the writer is stopped and the
  session becomes read-only with a notice. Grok lists no stop command of its
  own; its bundled hook documentation counts a client `session/cancel` as a user
  interrupt. On 1.0.92 a Stop during a streamed answer closed the turn as
  cancelled 48 ms later, the partial answer stayed in the stored log, and Drive
  was kept.
- The terminal hint uses `grok --cwd <workspace> --resume <uuid>`. It is a
  handoff to a separate process, not live synchronization with the ACP child.

## Limits

- Drive is fail-closed below 1.0.13, without reusable cached-token auth, or for a
  session that lacks durable app-created provenance. A signed-out Grok 1.0.92
  set up with an API key offers `xai.api_key` and `grok.com` sign-in but no
  cached token, so Create stays hidden there until `grok login`.
- A real Stop has been measured on 1.0.92 only; older builds are covered by the
  conformance fake. 1.0.92 still reports `_meta.cancelRewind: true`, as 1.0.41
  did, but its stopped turn's log was not rewritten.
- True terminal synchronization is unavailable. A Grok session is held by one
  process; live sharing exists only through Grok's opt-in shared leader
  (`--leader`, or `use_leader = true`), which is off by default and which the
  adapter does not use (`--no-leader`). The native resume command is an explicit
  ownership handoff to a separate process.
- Clone is unavailable: Grok has no session clone (`grok clone` clones a git
  repository).
- Transcript export is unavailable: `grok export` writes Markdown only, and the
  app's export takes JSON or HTML.
- Artifact delivery is unavailable: Grok has no tool or ACP route that sends a
  file to the user for a session.
- Task lists and background tasks are read-only. Grok has no ACP route that
  changes the todo list; it can kill a background task (`_x.ai/task/kill`), but
  the app has no control that stops an activity card.
- A prompt is always sent with a text block. An image sent without one is
  stored by Grok with no text chunk at all, so such a prompt from the Grok
  terminal shows its image as context and its turn has no prompt row.
- A session this broker did not create, and a subagent session, keep the app's
  display name when renamed; a subagent session cannot be forked.
- Context usage is shown from the durable aggregate. Per-turn token usage is the
  native `turn_completed` report for that turn; cosyncing does not accumulate
  totals of its own.
