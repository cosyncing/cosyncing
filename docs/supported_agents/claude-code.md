# Claude Code

cosyncing requires Claude Code 2.1.207 or newer. Anthropic's standard npm
installation is supported:

```bash
npm install --global @anthropic-ai/claude-code
```

Anthropic also provides a native installer for macOS, Linux, and WSL:

```bash
curl -fsSL https://claude.ai/install.sh | bash
```

If Claude Code is npm-managed, it belongs to the active Node/npm prefix.
Changing Node or removing an old version-manager directory can therefore hide
the `claude` command until it is reinstalled. Follow the shared [PATH,
preflight, and Node migration guide](README.md#the-two-path-environments).

Run `claude doctor` to check the upstream installation type. Then reconcile the
broker service:

```bash
type -a claude
claude --version
claude doctor
cosyncing setup
cosy restart
cosy doctor
```

cosyncing reads Claude's local transcripts. Sessions begin in Observe mode and
can be switched to Take over. On Claude Code 2.1.288 or newer, setup can also
offer [true sync](claude-true-sync.md): a Claude Code mod, installed by Claude's
own plugin commands, that lets cosyncing mirror a session you are running in
your terminal and answer its approvals from the app. That install is a separate,
declinable setup question. Claude's own commands record the install, in two
settings keys and in Claude's plugin records (`plugins/known_marketplaces.json`
and `plugins/installed_plugins.json`), and setup installs no legacy hook.

## Models, effort, and the context meter

The model picker shows the models your installed Claude Code offers, each with
its version and effort levels. The current models come first (`opus`, `sonnet`,
`haiku`, `fable`) and follow Claude to newer versions. Older models are listed
below them and stay on the version you pick. cosyncing asks Claude Code for the
list without running a turn, so a new model appears once your Claude Code
offers it, and an `availableModels` setting is respected. If Claude Code gives
no list, the picker offers the four aliases without versions. When a session
runs a specific older model, cosyncing drops an effort that model does not accept:
Sonnet 4.6 and Opus 4.6 have no extra high or ultracode, and Haiku 4.5 has no
effort setting.

On models where Claude Code offers
[fast mode](https://code.claude.com/docs/en/fast-mode), you can choose **Fast**
under **Reasoning effort** in the composer's model menu in Take over, or in the
**Speed** field when you start a session. Fast mode costs more per token, and a
Claude subscription pays for it with usage credits even when the plan has usage
left. Switching in the middle of a session also bills the conversation so far
again, so it is cheapest to choose at the start.

The choice applies to that session only. cosyncing does not change your Claude
settings, and a session starts fast only when you choose it, even if you use
`/fast` in a terminal. When Claude turns fast mode off, because usage credits
are off, for example, the session shows the reason, continues at standard speed,
and stays there until you choose Fast again. A session that cosyncing has let go,
such as after a restart, also continues at standard speed. For a session running
in a terminal, use `/fast` there.

In Take over, on Claude Code 2.1.312 or newer, the composer's context meter
shows Claude Code's own count of the context after each turn, the figure
`/context` shows, and divides by the window Claude Code reports for the
session. That window follows a `[1m]` model name,
`CLAUDE_CODE_DISABLE_1M_CONTEXT`, and a configured compaction window. A
stopped turn keeps the previous reading until Claude Code counts again. In
[true sync](claude-true-sync.md), the mod reads the same window from Claude
Code after each turn, and the meter divides by it from then on. The first
reading follows Claude Code's first count in the session. In Observe mode, in
true sync before that first reading, and on an older Claude Code in Take over,
the meter uses this order for the window instead:

1. A `[1m]` model name, a model Claude runs at 1M by default, or a reading
   already over 200k: 1M.
2. A model Claude Code lists at 200k: 200k.
3. A model Claude Code does not list: 1M when the transcript was written by
   Claude Code 2.1.323 or newer, which assumes 1M for such a model, and 200k
   before that.

A session cosyncing only reads cannot see `CLAUDE_CODE_DISABLE_1M_CONTEXT`, so
its meter can divide by 1M while Claude compacts at 200k.

A local Claude CLI/Drive session does not expose the native `SendUserFile`
tool. cosyncing can render a `SendUserFile` record when one is already present
in a Claude transcript, but the installed skill cannot create one.

A session you drive from the app (created there, or taken over) can still send
you a file. cosyncing starts its Claude process with `COSYNCING_SESSION_OUTBOX`
set to a directory of its own,
`<session folder>/.cosyncing/session-outbox/<random name>/`, and Claude's Bash
commands inherit it. The installed cosyncing skill tells Claude to copy a
finished file there (under a temporary dot name, then renamed); cosyncing takes
it within a second or two, shows it on that session only, and removes it from
the directory. Two sessions in the same folder get two unrelated directories,
and a file is accepted only while the session that owns the directory is open
in cosyncing. When the app connection closes, the directory is removed, so a
late copy fails instead of reaching a later session. Links, folders and files
over 64 MiB are discarded. cosyncing writes a `.gitignore` that ignores
everything under `.cosyncing/session-outbox/`.

A terminal session synced through the [cosyncing mod](claude-true-sync.md) gets
a directory of its own too. When the mod registers an interactive terminal, the
broker issues the directory and the mod puts it in `COSYNCING_SESSION_OUTBOX`
for the commands Claude starts from then on. A file copied there goes to that
session's tab in the app; while no app tab has the session open, it waits in the
directory and arrives when one does. `/clear`, a resume and the end of the
session clear the variable or replace it with the next session's directory, and
the old directory is removed. Nothing is issued while true sync is switched off,
or for a `claude -p` run. If your organization's managed settings stop a plugin
from setting environment variables, the mod leaves the variable unset.

A terminal session that is only read in Observe has no such directory, and
Claude there leaves generated files in the workspace.

Ask Claude to write the file into the workspace instead when no directory is
available. A successful Write of a deliverable inside the session's own
directory is surfaced as a downloadable file artifact on that session, bound to
the write that produced it. Source churn, a write outside the session directory,
and a write that failed all surface nothing. Do not use a shared
`.cosyncing/outbox` directory.

## Code Mode

Claude Code's experimental Code Mode (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`)
has the model write scripts that call its tools. In a Code Mode session
cosyncing reads, each script is one card, titled with the model's own
description of the script when it gave one, and each tool call the script
makes is its own card with its result. A question or background work started
from inside a script may not show as a question card or as background work.

Take over cannot continue a session that was started in Code Mode: Claude Code
refuses to resume it without Code Mode, and the session shows Claude Code's
reason as an error.

## Errors in Take over

When Claude Code ends a Take over turn with a reason and no reply, the session
shows the reason as an error. When Claude Code reports, as it exits, that it
could not save part of the session's transcript because the disk or the disk
quota was full, the session shows that as an error too. Resuming the session
later may miss part of the conversation.

## Transcript export

When transcript export is turned on, a Claude session exports as its own
transcript file, newline-delimited JSON, with every conversation record kept as
Claude wrote it. The export leaves out the records Claude Code writes to name
the account and organization a session runs under (`session-owner`,
`hybrid-organization`, `history-suppression`) and its request journals
(`api-request` and the other `api-request-*` records). Where other records
repeat the account e-mail address or an account or organization id, such as
the `session_context` and `credential_org` attachments, the value is replaced.
A line that is not a complete JSON record, such as the last line of a session
that is still being written, is left out.

See Anthropic's [Claude Code setup guide](https://docs.anthropic.com/en/docs/claude-code/getting-started).
