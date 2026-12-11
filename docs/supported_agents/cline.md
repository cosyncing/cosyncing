# Cline (experimental)

The shipped adapter is measured against Cline CLI 3.0.60, 3.0.61, 3.0.75 and
3.0.76, and Hub cores 0.0.82, 0.2.1 (the Hub that 3.0.75 ships) and 0.2.2 (the
Hub that 3.0.76 ships). The floors are
3.0.61 and core 0.0.82, not pins: a newer CLI or Hub is admitted, because the
wire contracts that matter -- Hub protocol `v1`, the ACP agent identity, and
the on-disk snapshot schema -- are each checked structurally at use.

**Drive requires CLI 3.0.61 or newer**, even though 3.0.60 was measured. Drive
runs through the managed Hub, and 3.0.60 ships `@cline/core 0.0.81`, below the
0.0.82 Hub floor. The CLI floor is derived from that relationship rather than
chosen, so it cannot advertise a version whose own Hub the broker would refuse.
3.0.60 remains fully supported for Observe.

The adapter has two deliberately separate paths:

- The user's default Cline profile remains process-free and Observe-only.
- App-created sessions use an isolated Cline profile and a broker-owned Hub on
  dedicated loopback port 25464 for Create, Resume, prompts, Stop, approvals,
  and live output. The broker never adopts or reconfigures a user's Hub.

Versions below the floor, unreadable versions, and unowned Hub processes fail
closed. A snapshot written in a format newer than `CLINE_OBSERVE_VERSIONS`
lists is not replayed until that format is captured, which `cosy doctor`
reports as a warning while leaving Create, Drive and Resume available.

Install the measured official Cline CLI, then confirm that a new login shell can find it:

```bash
type -a cline
cline --version
cosyncing setup
cosy restart
cosy doctor
```

Use Cline's own authentication flow to configure the isolated profile before
enabling Create. `COSYNCING_CLINE_PROFILE_DIR` can select an absolute profile
path; its default is `~/.cosyncing/agents/cline`.
With Cline 3.0.75 or newer, New Session offers the providers that the managed
Hub reports configured in that profile, each with the models Cline lists for
it, and no further setting is needed. Cline's list for an OpenAI-compatible
endpoint is its own placeholder (`gpt-4o`), not the endpoint's models, so name
such a model with the pair below.
`COSYNCING_CLINE_PROVIDER` and `COSYNCING_CLINE_MODEL` select one exact
non-secret provider/model pair for managed sessions. When both are set they
replace the Hub's list, and they are required with an older Cline.
`COSYNCING_CLINE_HUB_PORT` can replace the dedicated port when needed. Run
`cosyncing setup` from that configured shell so the installed service retains
those non-secret values. When the profile has no provider settings and the
service lacks the pair, `cosy doctor` reports `cline.create-configuration` as a
warning and New Session stays unavailable; restarting the broker does not
change that, configuring a provider or rerunning setup does.

Setup does not install or update Cline, copy credentials, or read
`data/settings/providers.json`; doctor checks only that the managed profile's
`settings/providers.json` exists. `CLINE_DIR` selects a non-default Observe root,
`CLINE_DATA_DIR` selects its Observe data directory, and
`COSYNCING_CLINE_BIN` selects a deliberate nonstandard executable.

## Current behavior

- Parent sessions are discovered from `<data>/sessions/<id>/<id>.json` and
  `<id>.messages.json` through bounded, read-only, no-follow reads.
- Measured `agent_*.messages.json` siblings appear as nested subagent sessions.
  Their native id and parent native id remain separate. This includes the ones
  the managed Hub writes for sessions created here, which are Observe-only.
- Answer, thinking, user text, tool calls/results, and `spawn_agent` activity
  map from the rewritten message document. Unknown blocks become named neutral
  context, never user messages.
- A snapshot shrink, reorder, or content rewrite resets history and invalidates
  stale paging instead of joining two transcript versions.
- A row that claims to be running but whose pid is dead is shown as interrupted,
  never as live.
- Token input is already cache-inclusive in the measured store. Cache read and
  write values are retained as subsets and are not added again.
- New Session appears only when a floor-or-newer binary, a configured model
  (from the pair, or from a provider the Hub reports configured), a ready
  isolated Hub, and broker ownership proof all agree. Provider/model and
  Ask/Auto/Plan mode propagate into native `session.create`. A session keeps
  its mode, and its model unless switched (see below). With the pair set,
  Resume needs the session's model to be the pair's model; without the pair, it
  needs the session's provider to be one the Hub still reports configured.
- Hub Drive serializes prompts. A queued user row becomes durable only after a
  terminal native run reply and an exact transcript reread identify one causal
  native user row. Joined app clients reuse that one writer.
- Native approval cards support approve/reject. Stop aborts the run and retires
  every pending prompt and approval.
- Live answer, reasoning, tool, usage, and status events feed the common client
  surfaces; the bounded native message document remains replay authority.
  A `spawn_agent` subagent streams on its parent's session: its card appears
  when the call starts and carries the subagent's own token usage, while its
  text and usage stay out of the parent's answer and token count.
- With Hub core 0.2.1 or newer (Cline 3.0.75 and later), a driven session also
  takes the following. On an older Hub each is refused with that reason.
  - Attachments. PNG, JPEG, GIF and WebP files go to Cline as images; any
    other file goes as a text file that Cline reads from the session's inbox
    into the prompt. Cline stores both on the prompt's own row, so the prompt
    shows its image count and each file appears as the context the model
    received. A binary file that is not one of those images is refused before
    sending, because Cline would read nothing from it. Each attachment may be
    up to 4 MiB, with at most 16 per prompt. Cline keeps attachments inside the
    session transcript, so a prompt whose attachments would take the transcript
    past the 32 MiB a session may hold is refused.
  - Questions. Sessions created here add Cline's `ask_question` tool. Its
    question and options open the existing question card, and the answer,
    picked or typed, goes back to Cline as the tool's result. Dismissing the
    card tells Cline that the user did not answer. Cline asks only the
    connection that created the session, so the session records that
    connection's id and a later Resume reconnects under it.
  - Model switch. A driven session lists the models that the managed profile
    offers for the session's own provider, and a prompt sent with another of
    them runs on it: the switch reaches Cline before that prompt's turn starts
    (`session.update_connection`), and the session keeps the new model.
- The model list shows each model's context window as Cline's own catalog
  states it.
- Native rename updates a parent title through the exact-id CLI route.
- A replacement broker client can rejoin while the same managed Hub process is
  alive and the durable boundary is unchanged.

## Limits

- Existing sessions outside the isolated managed profile remain Observe-only.
  Subagent rows are also Observe-only.
- A Hub-process replacement changes the native epoch and revokes Drive for its
  old sessions. Their durable snapshots remain observable. Cline can
  seed a same-id runtime from messages, but its persisted pid/status remains
  stale, so cosyncing does not advertise that unsafe restart path.
- Permission mode is fixed at session creation. A model switch stays within the
  session's provider. For a switch to another provider, Cline replaces only the
  provider id, and what it then does with the first provider's connection
  settings is unmeasured.
- Sessions created on a Hub older than core 0.2.1, or before this release,
  have no `ask_question` tool. If the connection a question is meant for is
  gone, Cline waits 7 s and then returns "The app running this task
  disconnected before it could respond" to the model as the tool's result.
- Parent rows offer `cline --id <sessionId>` as a separate terminal handoff.
  It does not join the broker-owned Drive. Subagent rows have no independent
  terminal handoff.
- Pending tools from Observe snapshots are display-only. Actionable approvals
  exist only on the owned managed-Hub writer.
- Artifact delivery is unsupported. The Hub declares an `artifact.created`
  event that core 0.2.2 never sends, and `assistant.media` carries only media
  the model generated, so Cline has no signal for a file it wants delivered.
- Todo mutation is unsupported. Cline's `tasks` tool and the Hub's `task.*`
  commands manage workspace-wide tasks, both durable to-dos and scheduled
  runs, rather than a per-session list. A session has no task list to show or
  edit.
- Slash commands are limited to Stop. The Hub answers `prompt_commands.list`
  and `prompt_commands.execute` with `unsupported_command`, and
  `plugins.commands.list` returns no commands for a default profile.
- Fork, clone and export are unsupported. The Hub answers `session.fork` with
  `unsupported_command`, and `session.restore` needs a workspace git
  checkpoint, which these sessions do not create. `cline history export`
  writes an HTML page, but when no Hub is running it starts Cline's default
  Hub, the one on the user's own Hub address. cosyncing therefore does not run
  it.
- True terminal coexistence is unsupported: `cline --id` runs in its own
  process against the default profile and does not join the broker-owned Hub.
- There is no context meter. Cline's catalog gives each model's context window,
  but the Hub reports usage only as running totals for a turn and a session,
  never what one request held in context, so the client does not fabricate a
  context meter.
