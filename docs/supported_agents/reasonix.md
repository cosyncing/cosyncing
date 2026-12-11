# Reasonix (experimental)

Reasonix 2.61.0 and 1.25.2 are supported. Upstream development has ended:
2.61.0 is the final release and the Reasonix repository is archived.

Version rule: Drive, Create and Resume need exactly 2.61.0 or 1.25.2. Every
other version opens stored sessions in Observe mode only. 1.x releases after
1.25.2 were not measured, and from 1.38.8 they keep new sessions in a
`sessions-v4` store this adapter does not list. 2.x releases before 2.61.0 were
not measured. `cosy doctor` reports any other version as `version-unverified`
and recommends 2.61.0.

`npm install --global reasonix` installs 2.61.0 now that no later release will
appear. Pin it anyway, then confirm that a new login shell can find it:

```bash
npm install --global reasonix@2.61.0
type -a reasonix
reasonix --version
cosyncing setup
cosy restart
cosy doctor
```

Setup does not install Reasonix, edit its configuration, or start a daemon.
The adapter reads Reasonix's local session store and starts a workspace-scoped
`reasonix acp` child when a resumed app connection requests the native command
catalog. Observe-only connections do not start Reasonix.
`REASONIX_HOME` is honored when Reasonix uses a non-default store root.
The broker checks the installed version about once an hour, and again on the
next refresh after the `reasonix` executable is reinstalled or replaced. When
`reasonix` on the `PATH` is a version-manager shim, the broker sees the shim,
which does not change when the manager switches versions behind it: after such
a switch, run `cosy restart` or allow up to an hour before Drive follows the
new version.

## Moving from 1.25.2 to 2.61.0

Both versions share the same session store, so sessions keep their ids. A
1.25.2 session continued from the app on 2.61.0 keeps its id and its files.
Reasonix's own upgrade notes say its terminal interface moves a continued 1.x
session to a new session; the ACP connection the app uses did not do this when
measured. If a turn is ever answered from another session's transcript, Drive
stops and the session stays readable in Observe mode.

Sessions that a 1.x release from 1.38.8 on keeps in `sessions-v4/`, and the
`v4-<id>.jsonl` copies 2.x makes when its terminal opens one, are not listed.

## Current behavior

- Stored sessions are discovered and replayed in read-only Observe mode without
  starting Reasonix.
- Resume loads the same durable session through a broker-owned ACP child and
  requests its command catalog before the first prompt. New
  sessions are offered only when the CLI is available and the ACP id appears in
  the durable store.
- On 2.61.0 the ACP child starts with `--permission-mode yolo`, the flag under
  which Reasonix offers all five approval modes. A new session starts at that
  flag's mode, so the adapter sets it to Ask (or the mode you chose) before it
  runs anything. 1.25.2 has no such flag and starts without it.
- Approval modes: Ask, Auto and Yolo on both versions, and Read only and
  Don't ask on 2.61.0. A session saved in any of them shows that mode.
- A driven session lists the models its Reasonix child offers. Choosing another
  model switches it in place before the next prompt; Reasonix stores the new
  model and the session row follows it. Effort levels are listed for the model
  Reasonix is running, as Reasonix offers them for that model.
- Prompts are queued in order, survive reattach before Reasonix flushes them,
  and reconcile with the durable transcript without duplicate rows.
- Attached files are saved in the workspace's `.cosyncing/inbox/` folder and
  named in the prompt as Reasonix `@` references
  (`@.cosyncing/inbox/<name>`, a space escaped with a backslash). Reasonix
  keeps that text as the prompt, and the model reads the file with its own
  tools. On 2.61.0 an image named this way is attached for a model that reads
  images.
- Answer and reasoning output stream in separate lanes. Per-turn runtime,
  cumulative token counters, and USD cost are shown when ACP attributes them to
  the session. Partial usage updates merge without lowering token counters or
  double-counting cache buckets. A cost Reasonix states in another currency is
  not shown.
- On 2.61.0 a driven session also shows its context-window use, which
  Reasonix reports before each answer.
- A tool's text result is shown as soon as the tool finishes. Reasonix
  shortens a live result to 8,000 bytes; after a reload the stored result is
  shown, up to 64 KiB.
- The task list the model keeps with `todo_write` is shown as the session's
  task panel, live and after a reload. While the app drives the session, the
  panel also follows the steps Reasonix marks done when `complete_step` signs
  one off.
- A turn that fails at the model provider ends with an error message and the
  session stays writable; the next prompt can retry.
- Continuation instructions Reasonix writes into the transcript on 2.61.0 are
  shown as context, not as user messages.
- Per-tool ACP permission requests can be approved once, approved as a rule, or
  rejected from the app.
- Questions the model asks with Reasonix's `ask` tool are shown one at a time
  as question cards; pick one option to answer. Dismissing a card ends the
  Reasonix turn, which Reasonix reports as an error; the session stays
  writable.
- The resumed child's slash commands are offered as Reasonix publishes them
  (on 2.61.0: explore, init, install-capability, locate, reasonix-guide,
  research, review, security-review and test; 1.25.2 has no locate). Invoking
  one sends `/<name> <arguments>` through the same writer. 1.25.2 stores a
  skill command as the expanded skill text; the adapter recognizes that as the
  command it sent. It stores a custom command as its rendered body and an MCP
  prompt as the text the MCP server returned, with nothing naming the line
  sent; for a line that starts with `/`, the row at the position the adapter
  reserved for it is taken as its echo. That is safe because Reasonix lets
  only one process write a session: while the Drive's process holds it, a
  second `reasonix acp` is refused (measured on 1.25.2). A prompt without the
  slash still needs its own text back.
- Sub-agent runs (the explore, locate, research, review and security-review
  commands, and sub-agents the model starts itself) are listed as read-only
  child rows under the session that ran them.
- Multiple clients join the same Drive connection and one ACP stdin. A
  detectable foreign transcript write cancels that writer and demotes every
  joined client to read-only Observe.

## Limits

- Reasonix has no verified terminal join channel. The app's ACP child and an
  independently resumed TUI must not write the same session together.
- The store does not expose a measured per-write native writer identity. An
  external writer that races the broker with the exact expected prompt text at
  the exact expected row can therefore be indistinguishable from the broker's
  own echo. This is a residual native-identity limitation, not a safe
  coexistence mode; do not run another writer against a driven session.
- Reasonix sends only text over ACP, so it has no way to deliver a file to the
  app.
- Rename, fork and export are not available: Reasonix's ACP connection has no
  method for them, and its `session` command only lists, shows and recovers
  sessions.
- Neither version puts a file's contents into the prompt over ACP; the model
  sees the reference and reads the file itself. 1.25.2 does not attach images.
  Images sent the older inline way, rather than as files, are refused.
- A question takes exactly one option: Reasonix accepts one selected option per
  question, so multiple choice and typed answers are not offered. A question in
  any other shape is dismissed, which ends the turn.
- A sub-agent row appears once the sub-agent finishes, because Reasonix keeps a
  running sub-agent in memory and writes it at the end. Sub-agent rows cannot
  be driven; drive the session that ran them.
- 1.25.2 offers only the Ask, Auto and Yolo approval modes.
- On 1.25.2 a program that edits a session's files directly, without taking
  Reasonix's session lease, is not detected while a slash command's row is
  awaited: its row at that position would be taken as the command's.
- An MCP prompt is listed among the commands only when its server finished
  connecting before the session opened (measured on 1.25.2); it can still be
  sent as `/mcp__<server>__<prompt>`.
- Reasonix states a context window for each provider, not for each model, so
  the model picker shows none.
- Reasonix does not store the task list that `complete_step` advances. After a
  reload, and on Observe-only connections, the panel shows the last list the
  model wrote with `todo_write`, which can trail steps signed off after it.
  Reasonix's own session reload shows the same list.
- Durable tool rows replay their bounded result, name, and call id. They do not
  retain the live tool-call arguments, so a reattached client cannot reconstruct
  the earlier tool-call card in full.
- The store has no attributable per-session context totals, so Observe-only
  connections and 1.25.2 show no context-window use.

See the [official Reasonix site](https://reasonix.io/).
