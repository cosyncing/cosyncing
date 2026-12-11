---
name: cosyncing
description: "Interact with the user's cosyncing app: deliver generated files and artifacts to the user's phone or browser."
---

This skill covers interactions with the user's cosyncing app.

## Send a file to the user

Use the agent's native, session-bound file-delivery tool when one is available:

- OpenCode: `send_file`
- Pi: the cosyncing bridge `send_file` action

Pass the finished workspace file to that tool. The integration binds delivery to
the exact broker, agent, and native session before cosyncing surfaces it.

Without such a tool, check your shell environment for `COSYNCING_SESSION_OUTBOX`.
cosyncing sets it only for a session it started or configured (a Claude Code
session driven from the app or running the cosyncing mod, a Codex thread opened
from the app), and the directory it names belongs to that one session. Copy the
finished file in under a temporary name that starts with a dot, then rename it
to the name the user should see:

```sh
cp report.pdf "$COSYNCING_SESSION_OUTBOX/.report.pdf.part" \
  && mv "$COSYNCING_SESSION_OUTBOX/.report.pdf.part" "$COSYNCING_SESSION_OUTBOX/report.pdf"
```

On Windows, in PowerShell (`-ErrorAction Stop` keeps a failed copy from being
renamed):

```powershell
$outbox = $env:COSYNCING_SESSION_OUTBOX
Copy-Item -LiteralPath report.pdf -Destination (Join-Path $outbox '.report.pdf.part') -ErrorAction Stop
Move-Item -LiteralPath (Join-Path $outbox '.report.pdf.part') -Destination (Join-Path $outbox 'report.pdf') -Force -ErrorAction Stop
```

In Git Bash on Windows, use the `cp` and `mv` lines above unchanged, keeping
the variable in double quotes: it holds a Windows path.

cosyncing takes the file within a second or two and removes it from that
directory; the copy in the workspace stays. Links, folders, and files over
64 MiB are discarded. Never create that directory yourself and never use a path
you did not read from your own environment: if the variable is unset or its
directory does not exist, delivery is unavailable for this session.

Do not place files in `<cwd>/.cosyncing/outbox/`; it is shared by every session
using that directory and is not a safe ownership channel. If neither a native
session-bound delivery tool nor `COSYNCING_SESSION_OUTBOX` is available
(including Codex sessions that cosyncing did not open and Claude Code sessions
it neither drives nor reaches through the cosyncing mod), tell the user that
direct artifact delivery is unavailable and leave the file in the workspace.
Claude transcripts that already contain a native `SendUserFile` result can
still be rendered, but the local CLI/Drive session does not expose that tool for
this skill to call.
