# Codex

cosyncing requires Codex 0.144.5 or newer. The managed daemon, session
creation, a turn through the daemon and history replay were last checked with
Codex 0.171.0. For the managed app-server and terminal sync, install Codex with
OpenAI's official standalone installer.

On macOS or Linux:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

On Windows:

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
```

The installer can detect an existing npm-managed Codex and offer to remove it.
Open a new terminal after installation so the standalone command is on `PATH`.

The npm package can provide a `codex` executable on any platform, but it does
not satisfy cosyncing's standalone-package check. Without the standalone
package, cosyncing can inspect supported local data but reports the
broker-managed daemon and terminal sync as unavailable. A deliberately
external app-server socket is the only supported exception.

Verify the installation and reconcile the broker service:

```bash
codex --version
cosyncing setup
cosy doctor
```

## Multiple accounts

With the broker's `CODEX_HOME` unset, cosyncing also discovers existing sessions
in homes such as `~/.codex2` and `~/.codex-work`. The suffix can contain letters,
digits, underscores and hyphens. The home and its `sessions` directory must be
real directories. Shell aliases and wrapper scripts are never executed.

Start the second account as usual, for example with
`CODEX_HOME="$HOME/.codex2" codex`. Its running daemon provides terminal sync
on supported platforms. cosyncing uses that account's own index, configuration
and control socket. New sessions and automatic daemon management stay with
the primary account. To restrict discovery to one account, set `CODEX_HOME`
for the broker itself.

## Rewound conversations

Editing an earlier message in a Codex terminal makes Codex continue the same
thread in a new file. cosyncing shows such a thread as one session with the
history Codex kept; the turns that were rewound are not shown. The earlier files
hold the start of that history, so do not delete them.

## Messages between sessions

A Codex session can send a message to another one with Codex's own
`send_message_to_thread` tool, or start one with `create_thread`. The receiving
session shows it as **Message from** the sender, by the sender's Codex name. In
the sending session the tool row has the message icon and reads **Message to**
the recipient.

A message an agent sends with the `codex queue` command also shows as **Message
from** the sender. Codex records no sender on such a message, so cosyncing looks
for the command in the logs of your other Codex sessions. A message it cannot
trace, such as one you queued from your own shell, shows as yours.

Messages between a Codex agent and its subagents read the same way. Codex
encrypts their text in its records, so the opened row shows only that it was
encrypted.

## Session control boundaries

Codex permits one active writer for a thread. Codex Desktop uses its own
private app-server connection rather than cosyncing's shared daemon. If
Desktop retains the active writer, **Take over** is refused and the session
stays read-only in cosyncing. Conversely, Desktop cannot drive the same thread
while cosyncing owns it. Use **Detach** or close the current writer before
transferring control.

This is not a blanket restriction on sessions created in Codex Desktop. An
idle Desktop session that no longer has an active writer can be resumed by
cosyncing. The native resume result, not the session title, origin, size, or
contents, decides whether control can transfer.

Multiple foreground cosyncing clients can join the same broker-owned Codex
Drive session. A later client reuses the broker's current session owner rather
than starting another native Resume, while each connection keeps its own
mutation authority. Background Observe connections remain read-only and do not
join or start model work.

Live two-way terminal sync is available for Codex CLI sessions joined to the
managed daemon with the **Sync with a terminal** command shown by cosyncing
(`codex resume --remote ...`). Codex Desktop and CLI sessions running their own
app-server do not share that synchronized owner. A plain `codex resume` can
auto-connect to a reachable default daemon when its launch settings allow
reuse; use the generated `--remote` command to select cosyncing's daemon
explicitly.

Sessions cosyncing drives run on the shared Codex daemon whenever it is
reachable. A terminal can join at any time with **Sync with a terminal**,
including while a turn is running, without interrupting that turn. The app and
terminal then prompt and stop the same session.

When the daemon cannot host a session, cosyncing drives it with a private
process and explains why terminal sync is unavailable. This includes a stopped
or unreachable daemon, disabled terminal sync, and a provider defined only in
a profile file.

Restarting the shared daemon interrupts unfinished app and terminal turns.
cosyncing marks an open turn interrupted, clears its terminal presence, and
reconnects to the replacement daemon when you next prompt it.

**Start a synced terminal session in the current project.** Define a shell function, replacing `my-profile`
with your profile:
```sh
codex-my() { codex -p my-profile --remote "unix://$HOME/.codex/app-server-control/app-server-control.sock" -C "$PWD" "$@"; }
```
Keep `-C "$PWD"`. Without it, Codex starts the new session in the shared daemon's folder instead of your
project. cosyncing starts and restarts the daemon from your home folder.

**Rejoin an existing session** with the app's **Sync with a terminal** command, not `codex-my resume <id>`.
The shorthand's `-C` would move the session to your current folder. The app's command keeps the session where
it is and includes its model, profile or provider. cosyncing keeps listing a moved session under the folder it
was created in.

The shorthand runs on the shared daemon, so the merged base catalog in
[Third-party models](#third-party-models-codex-profiles) decides its reviewer.

## Speed

Where Codex's catalog lists a faster speed for a model, such as Fast, you can
choose it under **Reasoning effort** in the composer's model menu, or in the
**Speed** field when you start a session. The names and descriptions, including
any extra usage, come from Codex. A model with no faster speed shows no choice.

The choice applies to that session from its next turn and stays until you change
it, in cosyncing or with `/fast` in a synced terminal. It is not remembered for
new sessions, and cosyncing does not change `config.toml`.

## Third-party models (Codex profiles)

Use a profile to select a third-party provider and model. This setup also
applies to Codex used without cosyncing. The steps below were checked with
Codex 0.162.1. cosyncing reads your Codex configuration and never edits it.
If you set `CODEX_HOME`, use that folder in place of `~/.codex` below.

### 1. Define the provider in the base configuration

Put the provider definition in `~/.codex/config.toml`. Use the environment
variable named by `env_key` to supply its API key:

```toml
# ~/.codex/config.toml
[model_providers.my-provider]
name = "My provider"
base_url = "https://llm.example.com/v1"
wire_api = "responses"
env_key = "MY_PROVIDER_API_KEY"
```

The provider must support the configured API.

Codex 0.162.1 loads `$CODEX_HOME/.env` when its runtime processes start,
including a daemon started without the provider key in its environment.
With the default Codex home, put the key in `~/.codex/.env`:

```dotenv
MY_PROVIDER_API_KEY=your-provider-key
```

Protect the file, using your configured Codex home if it differs:

```bash
chmod 600 "${CODEX_HOME:-$HOME/.codex}/.env"
```

Restart the affected Codex processes after changing the file. A variable
exported only in a terminal that connects to an already-running daemon does
not change that daemon's environment. cosyncing's service does not inherit
arbitrary variables exported in your shell; the file supplies the key when
cosyncing starts or restarts the daemon.

### 2. Select the provider, model and catalog in a profile

Create `~/.codex/my-profile.config.toml` and select it with
`codex -p my-profile`:

```toml
# ~/.codex/my-profile.config.toml
model_provider = "my-provider"
model = "my-model"
model_catalog_json = "/absolute/path/to/my-profile-models.json"
approvals_reviewer = "auto_review"
```

Replace the names and catalog path with your own. The catalog must contain
complete native model entries supported by your Codex version, including the
entry whose `slug` is `my-model`. Keep the other fields those entries require;
a model name alone is not a complete catalog.

A plain `codex -p my-profile` starts an embedded session on its own app-server
and cannot live-sync with cosyncing. Codex 0.162.1 shows this startup warning:
“Running without the shared background server: --profile requires embedded mode.”

To join an existing profile session from a terminal, use the app's **Sync
with a terminal** command. It includes the session's model, profile or provider.

### 3. Set the reviewer override in the profile catalog

On Codex 0.162.1, automatic permission review sends its request through the
session's provider. The default reviewer model is `codex-auto-review`; a
third-party provider that does not serve it declines the escalation.

In each third-party entry in the profile catalog, set
`auto_review_model_override` to that entry's own slug. For example, these
fields belong in an existing complete entry, rather than forming a complete
catalog:

```json
{"slug": "my-model", "auto_review_model_override": "my-model"}
```

An embedded `codex -p my-profile` session loads the profile's catalog at
startup. Its reviewer needs the override there even when cosyncing is not
used. An override selects a model; approval still depends on the reviewer's
decision.

### 4. Give the shared daemon a merged base catalog

The shared daemon and unprofiled app-server read the base configuration.
Passing a profile catalog with `thread/start` or `thread/resume` does not
change the reviewer catalog already loaded by that process.

Get the installed release's complete bundled catalog with
`codex debug models --bundled`. Build a merged catalog from those entries,
`~/.codex/models_cache.json` when available, and the profile catalogs you pass
as arguments. Keep one entry per slug and preserve the native entries' reviewer
settings. Cached OpenAI entries take precedence over bundled entries only when
the installed release wrote the cache. Once a merged base catalog is in place,
Codex stops refreshing that cache, so on later runs the bundled entries are
newer. Use distinct third-party slugs so they do not replace native models.

For example, after setting the profile overrides in step 3:

```sh
codex_config_home="${CODEX_HOME:-$HOME/.codex}"
codex_version="$(codex --version | awk '{print $NF}')"
codex debug models --bundled > "$codex_config_home/bundled-models.json"
python3 - "$codex_version" "$codex_config_home/bundled-models.json" \
  "$codex_config_home/merged-models.json" \
  "$codex_config_home/my-profile-models.json" <<'PYTHON'
import json
import sys
from pathlib import Path

version = sys.argv[1]
bundled, output, *profiles = map(Path, sys.argv[2:])
cache = bundled.parent / 'models_cache.json'
cached = json.loads(cache.read_text()) if cache.exists() else {}
# Later sources win. A cache from an older release must not replace this
# release's bundled entries; its extra slugs are still kept.
sources = [bundled, cache] if cached.get('client_version') == version else [cache, bundled]
models = {}
for source in sources:
    if source.exists():
        for entry in json.loads(source.read_text())['models']:
            models[entry['slug']] = entry
native_slugs = set(models)
for source in profiles:
    for entry in json.loads(source.read_text())['models']:
        slug = entry['slug']
        if slug in native_slugs:
            continue  # Keep the bundled/cached native entry and its reviewer settings.
        entry = dict(entry, auto_review_model_override=slug)
        if slug in models and models[slug] != entry:
            raise SystemExit(f'Conflicting profile entries for {slug}; use distinct slugs.')
        models[slug] = entry

def rank(entry):
    # Native entries first, in Codex's picker order; profile entries keep theirs.
    if entry['slug'] in native_slugs:
        return (0, entry.get('priority', 0))
    return (1, 0)
output.write_text(json.dumps({'models': sorted(models.values(), key=rank)}, indent=2) + '\n')
print(f'Wrote {len(models)} models to {output}')
PYTHON
```

Add more profile catalog paths to the command when needed. The script writes
the merged catalog; it keeps native entries with bundled/cached slugs and adds
own-slug reviewer overrides to the other entries. Keep the overrides in each
profile catalog too, as in step 3.

Run the script again after each Codex update, then restart the daemon as in
step 5. With the merged catalog in place, a new OpenAI model reaches the
Codex picker, and the app's Default model group, only through the regenerated
catalog. The app lists the catalog's native entries under Default and each
profile's models under that profile.

Set the generated `merged-models.json` path at the top level of the base
configuration, **before any `[model_providers.…]` table**. Replace
`<Codex home>` below with the absolute Codex home used by the command above:

```toml
# Top-level settings in ~/.codex/config.toml
model_catalog_json = "<Codex home>/merged-models.json"

# The provider tables from step 1 follow these top-level settings.
```

Run `codex debug models`, without `-p`, to check the catalog the base
configuration loads.

Keep the profile-specific catalog setting from step 2. It supplies the
embedded profile session; the merged base catalog supplies the daemon.
The plain OpenAI `codex` picker also lists third-party models from the merged
catalog. Select those models through their provider profile.

With a provider defined only in a profile file, cosyncing can still drive
that session, but terminal sync is unavailable: the shared daemon cannot
resolve its provider. The app shows **Sync with your terminal (unavailable)**
and explains why.

### 5. Restart the daemon from home

While nothing is running, restart from your home folder so the daemon loads
the updated base configuration and catalog:

```bash
cd ~ && codex app-server daemon restart
```

A restarted daemon takes the folder the restart ran from. Restarting also
interrupts unfinished turns, so wait until they have finished. Restart an
embedded profile session separately to reload its profile catalog.

cosyncing also notices base configuration changes and can restart its managed
Codex runtime when its safety condition is met (by default, once no session is
attached).

### 6. Regenerate catalogs after updates

The merged catalog is a snapshot. Regenerate it after a Codex update or any
profile catalog edit, preserving the new native entries and the third-party
reviewer overrides. Then restart the affected processes as in step 5.

### 7. Check the cosyncing setup

If you use cosyncing, run:

```bash
cosy doctor
```

It warns when a non-OpenAI model selected in the base configuration or a
profile uses automatic review without its startup reviewer override.

### 8. Choose manual approval when preferred

Set `approvals_reviewer = "user"` in the base configuration or profile to
answer eligible permission escalations yourself. In cosyncing, selecting
**Ask permission** lets you answer its approval cards yourself.

For the configuration keys and profile-file locations, see the
[official Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

## Questions from Codex

Codex can ask two kinds of questions, and cosyncing renders both as the same
question card used by every agent.

A blocking question (for example in Plan mode) pauses Codex until you answer;
the session shows **Needs input** and answering responds to Codex directly.

A non-blocking question (`request_user_input_async`, Codex 0.154 and newer)
does not pause Codex: the session follows its **Working** or **Idle** status,
and the card stays open alongside the running output. Answering sends your
reply as an ordinary follow-up message that Codex reads at its next input
boundary — during the current turn when one is running, or as a new turn when
the asking turn already finished. Dismissing the card only dismisses it in
cosyncing, matching the terminal's skip, which Codex does not record anywhere.

A terminal answer can resolve the app card while cosyncing is attached. Codex
sends these as quoted question titles followed by the answer, without a question
identifier. The app resolves a card only after answers for all its questions
arrive; repeated titles are ambiguous and leave the card open. Terminal skips
publish no event, so they cannot dismiss the app's card.

Reconnecting an app to the same running broker connection retains its pending
cards. If the broker's Codex connection closes or the thread is reopened, Codex
does not re-offer unanswered async questions. The history then shows read-only
cards.

## Recovering a stalled daemon

If terminal resumes report **This conversation is open in another app** and
the managed Codex runtime is unavailable, a daemon may still hold writer locks
after losing its control socket. The Agents and usage panel keeps independently
verified version information and offers **Restart** when that daemon's process
identity can be verified.

A confirmed restart first requests graceful shutdown. If it stalls, cosyncing
rechecks the old daemon's identity, terminates only that process, and verifies
its exit before starting a replacement. This can interrupt unfinished turns;
saved conversation history remains available. Resume your terminal explicitly
with **Sync with a terminal** after recovery. Do not delete writer-lock files.

Automatic runtime updates continue to wait for their configured safety gate
and never escalate a stalled shutdown to forced termination. An unreadable or
changed process identity also prevents forced recovery. Restart failures appear
in the runtime status and broker logs.

After three identical automatic failures, automatic restarts pause until the
installed Codex version, the daemon or its configuration changes; **Restart**
still tries immediately. On Linux, cosyncing identifies the daemon by the boot ID
and start time that Codex 0.156 and later record, so a host suspend or clock
change does not block a restart. Older receipts record only a start time; when it
no longer matches, cosyncing refuses to restart until you restart Codex yourself
while nothing is running.

Codex 0.169 and newer save feature overrides given to
`codex app-server daemon start` or `restart` (`--enable <feature>`,
`--disable <feature>` or `-c features.<name>=true|false`) and run the daemon
with them. cosyncing restarts such a daemon with the same overrides. Any other
`-c` setting on the daemon's command line prevents cosyncing from restarting
it. Codex itself clears saved overrides when a stopped daemon is started without
them; that includes the plain start cosyncing uses when it finds the daemon
stopped, for example after a reboot.

Codex has no agent-to-user file tool. A thread cosyncing creates, or loads
when you open it in Drive, gets a delivery directory of its own,
`<thread folder>/.cosyncing/session-outbox/<random name>/`, through the
thread's own configuration: cosyncing sets
`shell_environment_policy.set.COSYNCING_SESSION_OUTBOX` for that thread only,
so its shell commands see `COSYNCING_SESSION_OUTBOX` and other threads on the
same app-server do not. Your own `shell_environment_policy` settings are kept;
an `include_only` list that leaves out `COSYNCING_SESSION_OUTBOX` hides it. The
installed cosyncing skill tells Codex to copy a finished file there (under a
temporary dot name, then renamed); cosyncing takes it within a second or two,
shows it on that thread only, and removes it from the directory. Links, folders
and files over 64 MiB are discarded, and cosyncing writes a `.gitignore` that
ignores everything under `.cosyncing/session-outbox/`.

Codex fixes a thread's configuration when it loads the thread. A thread that was
already loaded without a working directory (started or resumed in a terminal, or
configured by an earlier run of the broker, whose directories are removed when
it stops) has none until the app-server unloads it, and Codex there leaves
generated files in the workspace. While no app connection
holds the thread, its directory is removed, so a late copy fails instead of
reaching a later connection; files written into a recreated directory in the
meantime are discarded when the app returns. Do not use a shared
`.cosyncing/outbox` directory.

See the [official Codex CLI documentation](https://developers.openai.com/codex/cli/).
