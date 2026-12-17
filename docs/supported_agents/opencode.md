# OpenCode

cosyncing supports OpenCode **1.17.19 or newer in the 1.x line** and
**2.2.0 or newer in the 2.x line**. Both use the `opencode` command.

For OpenCode 1, the official install script and the stable npm package are
supported:

```bash
curl -fsSL https://opencode.ai/install | bash
npm install --global opencode-ai
```

OpenCode 2 is published as the `@opencode/cli` npm package. The opencode.ai
website, Homebrew and Scoop now install OpenCode 2, and a Homebrew upgrade
moves an existing install to it. Keep your existing generation unless you
intend to upgrade.

OpenCode discontinued session sharing in 1.19.1. With OpenCode 1.19.1 or newer,
the `/share` and `/unshare` actions are not offered.

Verify the installation and runtime:

```bash
opencode --version
cosyncing setup
cosy doctor
```

## Shared sessions

With OpenCode 1, setup may route terminal `opencode` through cosyncing's
managed shared `serve`. An independently started server remains unowned and
is not stopped or replaced.

In WSL with mirrored networking, that server can be a Windows `opencode.exe`.
A routed terminal then gives it the folder in its Windows form, such as
`\\wsl.localhost\Ubuntu\home\me`, and the agent's commands run on Windows,
not inside WSL. If you edit the routing script
(`~/.cosyncing/shell/opencode-shim.sh`), setup leaves it unchanged and says
so. Move it aside and run setup again to get the packaged script back.

With OpenCode 1, the session list asks the shared server only about folders
where OpenCode's storage shows a session updated in the last 7 days. A session
in another folder is listed from that storage, like a session the server does
not list: it opens in Observe, and Drive sends its prompts through
`opencode run`. Folders the storage has no session in are still asked.

With OpenCode 2, first run `opencode` or `opencode service start` on the broker
host. cosyncing discovers that user's running service from its local
registration and uses its credentials. cosyncing does not start, stop,
restart, pair or migrate an OpenCode 2 service. A stopped service appears
unavailable until you start it.

Both generations support live prompts, stop, approvals, model and agent
selection, rename, fork, compact, undo/redo, files and confirmed transcript
export. OpenCode 2 uses its native command catalog; share and unshare are
not offered. Forms that require external input, conditions or patterns stay
visible and ask you to answer in the terminal.

OpenCode 2.3 runs subagents, and shell commands that outlast their timeout,
in the background. The session shows as idle while they run, and each one
shows as a background subagent or command row until it ends. OpenCode 2.4
reports each change as it happens. With OpenCode 2.3, cosyncing asks for the
session's jobs when a turn ends and every two seconds while one runs and the
session is open; a job that ended unseen is removed without an outcome. When
one finishes, OpenCode starts a new turn in that session by itself, and the
app shows that turn's answer and summary like any other turn.

A session that OpenCode's `task` tool starts for a subagent is listed under
the session that started it. OpenCode's own terminal shows no prompt in a
subagent's session, and cosyncing opens it in Observe only: it cannot be
driven, forked or synced to a terminal. Subagent sessions updated in the last
7 days are listed, at most 32 per parent, and only while their parent is
listed. A subagent's permission and question requests also appear on its
parent session, as they do in OpenCode's terminal: the parent shows as needing
input, and you answer them there. OpenCode 2 asks them in the subagent's own
session (measured on 2.4.2 and 2.5.1), and the answer goes back to that
session. Only a direct subagent's requests appear on a parent.

The context meter divides the context in use by the context window OpenCode's
model catalog states for the session's model (`limit.context`). OpenCode
reports 0 for a model whose limit it does not know, and such a model shows no
meter. The context in use is the latest model step's input, output,
reasoning, cache-read and cache-write tokens, which OpenCode counts
separately; its own terminal adds them up the same way.

A session archived in OpenCode leaves the session list at the next refresh,
as it leaves OpenCode's own list, and is read-only while it stays open.
Restoring it in OpenCode brings its row back.

For OpenCode 2, the terminal sync hint opens the same session with:

```bash
opencode <directory> -s <session-id>
```

On Linux and WSL, a matching terminal process lights the synced badge.
Standalone terminals and terminals naming another server do not. Switching
sessions inside a terminal can leave its launch arguments unchanged, so the
badge may under-report presence. Other platforms still support joining the
session through the command, without process-based presence detection.

## Service selection

`OPENCODE_URL` explicitly selects a service for either generation. An explicit
URL takes precedence over discovery; cosyncing does not fall back to another
service when it fails. For OpenCode 2, a local registration supplies credentials
only when its origin matches that URL. An authenticated explicit service has
no pasteable sync command, since the command cannot carry its credentials.
A password-less explicit service uses `opencode --server <url> <directory>
-s <session-id>`.

Automatic OpenCode 2 discovery accepts only a loopback registration. A wildcard
or non-loopback registration, stale process identity, missing credentials or
unsupported service version is explained by `cosy doctor`. Remote
password-protected services without matching local registration credentials
are not supported.

## Upgrading from OpenCode 1

`opencode upgrade --major` replaces the command with OpenCode 2. Running turns
on cosyncing's owned V1 server finish before it retires at idle. The broker
starts no replacement. Starting OpenCode 2 runs OpenCode's own importer;
sessions keep their native IDs. Sessions not yet imported remain read-only
while the import is running. After completion, the V2 roster is authoritative,
and doctor reports any V1 sessions the importer omitted.

OpenCode does not import later V1 writes after that one-time import. Older
imports can also omit non-git sessions. cosyncing does not repair or rerun
that migration.

There is a short terminal routing gap immediately after an upgrade: if the
old V1 server is still listening and V2 has never started, a bare `opencode`
may be routed to the removed `attach` command. The terminal reports an error.
Retry after the old server retires; an idle server is checked every 20 seconds,
and a running turn delays retirement until it finishes.

See the [official OpenCode installation guide](https://opencode.ai/docs/).
