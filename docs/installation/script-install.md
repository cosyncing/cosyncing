# Installing with cosyncing's own installer

Install cosyncing with one command on Linux, Apple Silicon macOS, or Windows x64.
The installers check the release signature and acquire Bun when needed; Node.js
and npm are not required.

Each release publishes four installers, rendered from two templates in one step:

| Installer | What it does |
| --- | --- |
| `install.sh`, `install.ps1` | everything: broker, desktop client, `setup`, and a pairing |
| `install-server.sh`, `install-server.ps1` | the broker's files only, then stop |

An `install-server.*` run places the JavaScript application bundle and the web client sidecar into
`$COSYNCING_HOME/bin`, bootstraps a pinned Bun if the host has none new enough, writes an ownership
receipt, and registers the commands for future terminals. It starts no service.
That keeps installing the files and starting the service as two separate decisions.

## What a release carries

The release carries JavaScript and the web sidecar, plus matching Electron desktop
clients. It carries no compiled native broker and no Bun runtime archive. You do
not need to preinstall Bun: both installers reuse a suitable runtime or download
the pinned runtime directly from upstream. The broker still runs under that
separate Bun installation.

0.5.3 is the first release published this way, and the first broker release of
any kind. Before it the one-liner below had no release to resolve against.

## The Bun runtime

The installers place the release's pinned Bun (1.4.3) inside the state home,
one directory per Bun version:

| Host | Path |
| --- | --- |
| Linux, macOS | `$COSYNCING_HOME/runtime/bun-<version>/bun` |
| Windows | `%COSYNCING_HOME%\runtime\bun-<version>\bun.exe` |

The archive comes from Bun's own GitHub release and must match the size and
SHA-256 digest pinned in the installer before it is unpacked. The directory is
owner-only.

A Bun that is already at the pinned version or newer is reused instead: one on
`PATH`, or one in `$BUN_INSTALL/bin` (default `~/.bun/bin`), which is where
earlier installers placed Bun. An older Bun there is left alone, and the pinned
one is placed beside it. A Bun named by `COSYNCING_BUN_BIN` only has to meet the
release's minimum (1.4.3), and so does any Bun found when
`COSYNCING_SKIP_BUN_INSTALL=1` forbids installing one. Nothing is written to
`$BUN_INSTALL` any more, so re-running an installer never replaces a Bun that a
running broker is using.

### When a release needs a newer Bun

`cosy update` installs the new release's pinned Bun itself. It downloads the
archive the signed release manifest names for this host, checks its size and
SHA-256 digest before unpacking it, and places it next to the runtime in use,
in the layout above. In the same transaction as the new broker files, it then
moves the service definition (the systemd unit, the launchd agent or the
Scheduled Task), the `cosy` and `cosyncing` launchers, and the installer
receipt to the new runtime. If the new broker fails its health check, the
update restores the previous broker and the previous runtime together.

The previous runtime stays on disk for that rollback. Older runtimes under
`runtime/` are removed after a successful update. A Bun outside `runtime/`,
such as one in `~/.bun`, is never removed.

`cosy update` changes nothing, and reports `release-runtime-upgrade-required`
with the Bun version it needs, in two cases:

- **The Bun was chosen with `COSYNCING_BUN_BIN`.** `cosy update` does not
  replace a runtime you selected. Upgrade that Bun, or unset
  `COSYNCING_BUN_BIN` so the update can install the pinned one. Then run
  `cosy update` again.
- **The release has no pinned Bun build for this host.** Install a new-enough
  Bun from <https://bun.sh>. Then re-run the installer, or run `cosy setup`, so
  the service uses it.

The broker's update check reports the same state in place of "update
available", and the client's settings page shows it as **Needs newer Bun**.

### Uninstalling

`cosyncing uninstall` without `--purge-data` removes the runtimes the installer
and `cosy update` placed under `runtime/`, then the directory itself if nothing
else is in it. It leaves these in place:

- the runtime `COSYNCING_BUN_BIN` points into;
- anything in `runtime/` that cosyncing did not place;
- any Bun outside `runtime/`, such as one in `~/.bun`;
- on Windows, the runtime running the uninstall, because Windows cannot delete a
  running program. The uninstall names that folder so you can delete it after
  the command exits.

With `--purge-data`, the whole state home is removed, including runtimes that
`COSYNCING_BUN_BIN` points into. On Windows the runtime running the uninstall is
still left in place and named, so the purge completes instead of failing
partway.

## The one-liner

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

The website serves unchanged copies of the accepted stable release's installers.
Each script pins its release version, download URLs, public keys and artifact
digests; the website copies are refreshed after every stable broker promotion.
They do not discover a newer release by themselves.

For a broker-only install, use `https://cosyncing.com/install-server.sh` or
`https://cosyncing.com/install-server.ps1`. These place files without running setup:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install-server.sh | sh
```

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install-server.ps1 | iex"
```

GitHub also serves the originals at
`https://github.com/cosyncing/cosyncing/releases/latest/download/<name>`.
Broker promotion advances that pointer; client promotion preserves it.
For a particular version, replace `<base>` below with
`https://github.com/cosyncing/cosyncing/releases/download/broker-v<version>`.
Installer-owned brokers use the signed update channel.

## What the all-in-one does

With a terminal attached, the installer first asks for English or Simplified Chinese.
It passes the selection to `setup`, which continues in that language without asking again.
Set `COSYNCING_SETUP_LANG=en` or `COSYNCING_SETUP_LANG=zh-Hans` to skip the language prompt;
this does not accept any installation or setup confirmation. Without a terminal, the
installer keeps its existing behavior of printing the command to finish setup later.

If another process occupies the configured broker port, interactive setup suggests the
next available port, such as 7735 when 7734 is busy. Press Enter to accept it or enter
another port from 1024 to 65535. Setup checks it again before applying the plan, then
saves it for the broker, integrations, and pairing URLs. An identified second cosyncing
broker must be stopped explicitly because its managed agent runtimes can also conflict.
An unanswered health check also stays blocked until setup can identify the listener.
Non-interactive `setup --yes` keeps reporting the conflict without changing the port.

A broker that Windows republishes from WSL is the exception. A cosyncing broker running in
WSL answers `127.0.0.1:7734` on the Windows side, and setup can prove the listener is the WSL
relay rather than a process on this machine. The two share no managed agent runtime, so
interactive setup offers the next port and leaves the WSL broker running; where setup cannot
ask, it reports that finding by name instead of telling you to stop a broker it does not own.

After the broker's files are in place — the same work `install-server.*` does, verified the same way —
it continues:

1. **Places the desktop client.** Per-user, never elevated: `$COSYNCING_HOME/client` plus a
   `~/.local/share/applications` entry on Linux, `~/Applications/Cosyncing.app` on macOS, and
   `%LOCALAPPDATA%\cosyncing\client` on Windows. The client is verified against the signed checksum list
   and a digest baked into the installer, exactly as the broker's own artifacts are.
   The installer records the placed path, version and archive digest in an owner-only
   `client-receipt`, so future updates can identify this installation.
2. **Runs `setup`.** With input read from the terminal rather than from the `curl | sh` pipe, so the
   plan-and-confirm prompt still asks and you still answer it. It never passes `--yes` or
   `--accept-managed-runtime-ownership` for you. With no terminal attached — CI, a container, a remote
   command — it prints the `setup` command and stops.
3. **Hands the client a pairing.** It asks `status --json --readiness` whether this broker is answering on
   its own loopback port, and waits a bounded time for the answer. It does not read the session roster to
   decide: that read opens a whole-roster sweep on a broker in use, which makes a busy broker harder to see
   rather than easier. Once the listener is ready it asks for one offer with `pair --json` and writes it to
   `$COSYNCING_HOME/client-pairing.json`, owner-only. The client reads that file once on its next launch,
   imports it, and deletes it. The offer is one-use and expires in five minutes, so a file left behind by a
   client that never started is a dead offer. An offer is created once and only once: a request whose answer
   was lost is reported rather than repeated, because a second offer would leave two identities for one
   device. If that happens, no handoff file is written; wait five minutes for any unused offer to expire
   before creating another. Pairing needs only the local listener, so an unrelated agent-list or
   service-status failure does not skip it; `pair` still verifies the broker and the owner credential.
4. **Launches the client, then asks the broker whether the pairing took.** The offer file cannot answer
   that, because the client deletes it before it authenticates, so a vanished file says no more about a
   paired client than about one that never started. The installer reads the offer back with
   `pair --status <id>` and prints one of `Desktop client: the broker accepted peer <device>`,
   `not paired yet`, or `acceptance could not be confirmed`. The first of those is what the broker
   recorded, which is not the same fact as the client having stored the credential that record made
   possible: the client saves it afterwards, in its own process, so check the window shows connected.
   Every handoff step also leaves one bounded line in
   `$COSYNCING_HOME/logs/pairing-handoff.log`, naming no credential, so the question stays answerable
   after the terminal has closed. One line per step, and only after that step's own work is on disk: an
   offer whose reply could not be used is recorded as that failure rather than as an offer created.

Two hosts get no client and are told so, and the install still succeeds as a server install: Linux
arm64, for which no client is built, and a Linux machine with neither `DISPLAY` nor `WAYLAND_DISPLAY`
set, where a GUI is a package nothing can start.

### Updating the installer-owned desktop client

Open **Settings → Updates** to see your desktop version and check for a
newer release. If you installed the app separately, choose **Download** and
replace that copy. If the one-line installer placed it with the server, use
`cosy update`. Windows Setup also points you to that command if it finds
the one-line installer's `client-receipt`.

A paired device can also update a server through the server's own installer,
from **Settings → Updates** in the phone and browser apps. Revoke the pairing to
remove the device's access.

`cosy update` updates the desktop client recorded by the all-in-one installer.
Quit that client first, including its notification-area icon if its window is
closed. A running recorded client stops the update before installation files
change. The updater verifies the signed desktop archive, then replaces the
client after the broker switch and health check. If replacement fails, it
preserves or restores the previous client and keeps the healthy broker updated;
the summary reports the separate desktop result. Open the client again after
a successful update to connect.

A missing client, invalid ownership record or unknown running state skips the
client while the broker update proceeds. The summary explains the reason and
remedy. For an unknown running state, close the client and run `cosy update`
again. Ownership problems require the signed all-in-one installer.

If the broker is already current but its recorded client is older, the command
updates only the client. An updater running older broker code cannot perform
this step; after upgrading to a broker that supports it, a second `cosy update`
can reconcile a recorded older client.

Installers predating `client-receipt` did not record the desktop installation.
The updater can recognize an older client only at `$COSYNCING_HOME/client`,
`%LOCALAPPDATA%\cosyncing\client` or `~/Applications/Cosyncing.app`: it must be
owned by you, have no links in the destination path, contain its executable,
and have readable Flutter `version.json` identifying `cosyncing_client` and an
older version. A Mac bundle must also identify `com.cosyncing.client`. The new
receipt is written only after a verified replacement succeeds; newer clients
are never downgraded.

The public 0.6.4 Linux archive has this version metadata. The 0.6.4 Windows and
Mac archives do not, so run the new signed all-in-one installer once with those
clients closed to register them. Unrecognized clients and applications outside
the exact destinations, including a macOS app in `/Applications`, stay unchanged.

On a Mac, macOS asks for your login password one last time when the desktop app
starts after an update from 0.17 or 0.18, before its window opens. Those versions
saved sign-ins for one version of the app only. **Allow** is enough: the app then
saves them so that later versions can read them, and macOS does not ask again.
After **Deny** the app opens without them, keeps them, and asks again at its next
start. A new installation never asks.

The key for these sign-ins is in your login keychain, as **cosyncing desktop
sign-ins**. Other programs you run under the same account can read it, as they
can on Windows and Linux.

### Linux sandbox

Ubuntu 23.10 and later can restrict user namespaces through AppArmor.
When the system blocks them and there is no root-owned setuid sandbox
helper or cosyncing profile, the launcher disables Chromium's sandbox.
To keep it on with AppArmor, create `/etc/apparmor.d/cosyncing` with
the absolute path to the **binary** inside the installed folder.
For the default installation, run these commands as the user who installed
the app. Adjust the path if you installed it elsewhere.

```bash
sudo tee /etc/apparmor.d/cosyncing >/dev/null <<EOF
abi <abi/4.0>,
include <tunables/global>

profile cosyncing "$HOME/.cosyncing/client/app/cosyncing" flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/cosyncing
```

Restart the app. A profile cannot override a system-wide ban on user
namespaces. If your administrator disabled them, ask them about enabling
the sandbox before adding the profile.

### If the Linux desktop client opens without authentication

Read the installer's `Pairing handoff:` line, and the `Desktop client:` line after it. The log at
`$COSYNCING_HOME/logs/pairing-handoff.log` holds the same three steps -- readiness, offer, acceptance --
each with its exit code and the CLI's own detail code. A running desktop app skips the startup
handoff; quit it before rerunning the installer. Foreground setup does not start a
broker, so start it before pairing. A fresh handoff expires after five minutes.

The desktop client also needs an unlocked Secret Service keyring, such as GNOME
Keyring, to save credentials. WSLg provides a display but may lack a desktop login
session that starts and unlocks a keyring. After resolving the reported issue, run
`cosy pair` and paste the new link in the client's pairing form. Keep the pairing
link and credentials out of support logs.

## Linux and macOS

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Supported hosts are Linux x64, Linux arm64, and Apple Silicon macOS. Intel macOS is refused by name.

Both shell installers register `cosyncing` and its short name `cosy` for Bash/Zsh.
They write a generated `$COSYNCING_HOME/shell-path.sh` (default
`~/.cosyncing/shell-path.sh`) and append a guarded source line to `.profile`,
`.bashrc`, and an existing `.bash_profile` or `.bash_login`. For Zsh, they also
register `.zprofile` and `.zshrc` when Zsh is the login shell or those files
already exist, respecting an exported `ZDOTDIR`.

The generated environment puts `$COSYNCING_HOME/shell-bin` first on `PATH`.
The two small command launchers there use the selected Bun runtime and the
installed application by absolute path, defaulting `COSYNCING_HOME` for that
command without changing your shell's environment or an explicit state override. This also works
when Bun is outside `PATH` or has a custom filename, or when `COSYNCING_HOME`
and `BUN_INSTALL` contain spaces. Repeated
installation does not duplicate the source line. Existing startup content is
preserved; symlinked, read-only, foreign-owned, or group/world-writable startup
files are skipped with a message and a source line to add manually.

A `curl ... | sh` child cannot change the terminal that launched it. Open a new
terminal, or copy the activation command printed by the installer. For a default
installation it is:

```bash
. "$HOME/.cosyncing/shell-path.sh"
cosyncing version --json
cosy status
```

For other shells, add the printed `shell-bin` directory to `PATH` using that
shell's syntax.
Removing this shell registration means removing the `# cosyncing commands`
source lines, generated `shell-path.sh`, and generated `shell-bin` launchers;
it does not stop the broker.
The installed service keeps using its recorded absolute runtime and application
paths, independently of interactive-shell registration.

The installer verifies the signed release manifest and checksum list before it downloads anything
else, then checks each artifact against a digest baked into the script itself. It verifies Ed25519
where the local `openssl` can, and ECDSA P-256 where it cannot — stock macOS ships LibreSSL, which
cannot load an Ed25519 key at all, and OpenSSL 1.1 has no option to verify with one. A signature that *fails* is always fatal. Only a host whose
`openssl` can verify neither algorithm degrades to the embedded digests, and it says so in its output.

## Windows x64

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

Run it in an ordinary PowerShell window, as the user who will own the broker. An elevated install is
**refused**: the qualified service is a per-user Scheduled Task registered by its owner, and running
elevated makes Windows stamp `BUILTIN\Administrators` as the owner of every file created, which
cosyncing's own security inspection then reports as somebody else's state.

Use the command as written, `powershell -c "…"`, rather than pasting `irm … | iex` into a window you
are already working in. The script runs in the process it is given: pasted into your own session, a
refusal exits *that* window before you can read it, and a successful run leaves strict mode switched
on in it. Under `powershell -c` both effects are confined to a child process that then goes away.

Windows ARM64 is not a qualified broker host yet and is refused — including an x64 PowerShell running
under ARM64 emulation, which reports itself as x64, so the installer asks Windows what the underlying
machine is.

Requirements beyond a supported host: Windows PowerShell 5.1 or newer (what `powershell` invokes on
every Windows box) and `tar.exe`, which has shipped in `System32` since Windows 10 1803. Bun is
installed for you if the host has none new enough; see
[prerequisites](prerequisites.md#required-on-the-broker-host-bun) to install it yourself first.

### Why not `-ExecutionPolicy Bypass`

Execution policy governs script *files*; it does not gate a command passed to `-Command`, nor a string
run through `Invoke-Expression`, so the one-liner never needs `-ExecutionPolicy Bypass`. The flag only
invites trouble: `powershell -ExecutionPolicy Bypass -c "irm … | iex"` is the exact shape Microsoft
Defender's machine-learning model scores as a fileless download-and-run loader, and on a host that has
not yet built reputation for the download URL it is killed outright (`Trojan:Win32/Commando.A!ml`).
The command line is what gets flagged, never the file, so signing the script cannot help. Dropping the
flag and adding `-NoProfile` clears it, and matches what the Claude Code, bun, and Antigravity CLIs
publish. The strictest environments can skip the one-liner and install from npm instead.

Script signing is not the integrity guarantee here and could not be: the script arrives and runs as
text, not as a signed file. The guarantee is the release signature. `install.ps1` carries the
release's ECDSA P-256 public key, verifies the signed manifest and the signed checksum list against it
through Windows CNG, and then requires the manifest, the checksum list, and a digest baked into the
script itself to agree about each artifact by name. Any disagreement, and any signature failure, is
fatal — there is no degraded path on Windows.

The same reasoning applies to `curl | sh`. In both cases the script arrives over TLS, and what it does
after that is verified against a key it carried rather than one fetched alongside the thing being
verified.

### What it places

| Path | What it is |
| --- | --- |
| `%USERPROFILE%\.cosyncing\bin\cosyncing` | the JavaScript application bundle |
| `%USERPROFILE%\.cosyncing\bin\cosyncing-web-<version>` | the web client the broker serves |
| `%USERPROFILE%\.cosyncing\bin\cosy.cmd` | a shim for typing `cosy` by hand |
| `%USERPROFILE%\.cosyncing\bootstrap-receipt` | what was installed, and which runtime runs it |
| `%USERPROFILE%\.cosyncing\runtime\bun-<version>\bun.exe` | only if the installer had to install Bun; see [the Bun runtime](#the-bun-runtime) |
| `%LOCALAPPDATA%\cosyncing\client` | the desktop client, `install.ps1` only |
| `%USERPROFILE%\.cosyncing\client-pairing.json` | the one-use pairing the client reads once, `install.ps1` only |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\cosyncing.lnk` | the Start Menu entry that opens the client, `install.ps1` only |

`COSYNCING_HOME` relocates all of it and must be an absolute path. `BUN_INSTALL` names the Bun
prefix searched for an existing `bin\bun.exe`; the installer never writes there. `COSYNCING_BUN_BIN`
names a Bun to use instead of searching. `COSYNCING_SKIP_BUN_INSTALL=1`
forbids installing a runtime, and the installer then refuses rather than placing a bundle the host
cannot execute.

Every directory the installer creates is created owner-only, with the same access-control policy the
product enforces and inspects, so `cosyncing doctor` reads them as safe rather than as drifted state.

### Then run setup

`install.ps1` runs `setup` for you when it has a console to ask on. `install-server.ps1` never does, and
neither does an `install.ps1` whose input is redirected; `PATH` is not changed, so it prints the
absolute command to run next:

```powershell
& "$env:USERPROFILE\.cosyncing\runtime\bun-1.4.3\bun.exe" "$env:USERPROFILE\.cosyncing\bin\cosyncing" setup
```

The first path is the Bun the installer selected, so it differs when an existing Bun was reused.

`setup` registers the per-user Scheduled Task, copies the application into its own versioned service
root, and prints the broker URL. After that, `cosy.cmd` is the shorthand:

```powershell
& "$env:USERPROFILE\.cosyncing\bin\cosy.cmd" doctor
& "$env:USERPROFILE\.cosyncing\bin\cosy.cmd" status
& "$env:USERPROFILE\.cosyncing\bin\cosy.cmd" pair
```

## Updating

Re-run the installer for the new release, then re-run `setup` so cosyncing copies the new application
into its managed service and reconciles the installation. An install placed this way is owned by
cosyncing rather than by a package manager, so npm's update path does not apply to it.

Installer-owned Windows servers registered as a per-user Scheduled Task can
also apply server updates from Settings → Updates. The desktop app stays open
while the selected server updates. A paired device needs that server's update
permission.

An older server that reports **Update this server manually** needs one terminal
`cosy update --components broker` to a release containing Windows in-app update
support. Reconnect and check Updates again after that upgrade.

`cosyncing upgrade` is the other way, on Windows as everywhere else. It downloads the next signed
release, verifies it, switches the application and health-checks the result, restoring the previous
build if that check fails. When the release needs a newer Bun, it installs that runtime and moves the
Scheduled Task to it in the same step; see [the Bun runtime](#when-a-release-needs-a-newer-bun).

Windows takes one extra step inside that sequence, because the Scheduled Task does not run
`%COSYNCING_HOME%\bin\cosyncing` — it runs a versioned copy under
`%COSYNCING_HOME%\service\windows\versions\`. `upgrade` writes the new version root and points the
service at it before restarting, so the broker the health check talks to is the build the swap
installed. A candidate that fails the check is rolled back pointer and all, so the restored service is
the previous build; an interrupted upgrade is undone the same way on the next run. If a newer version
was installed since, that version is kept instead. When the previous build can no longer be restored,
`upgrade` changes nothing and asks for `cosy setup`; rerunning the installer repairs it too.

That step did not exist in 0.5.1, so every upgrade from it rolls itself back and this page used to name
installer-plus-`setup` as the only Windows update path. Nothing is broken when it does — the previous
build is restored and the broker keeps serving — but from a 0.5.1 install, update once with the
installer and `upgrade` works from there.

### When a download fails

A download stops only after 60 seconds without data, or after 15 minutes in
all. `cosy update` then names each host it tried (the download mirror, then
GitHub) and what happened there.

On Windows, when none of `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` is set,
cosyncing's own downloads use the system proxy, except for hosts in its
exception list or in `NO_PROXY`. A proxy setup script (PAC) is not followed:
set `HTTPS_PROXY` in the shell that runs `cosy update` instead.

### When an update rolls back

The updater reports the failed step, the failing broker or web endpoint, and
the HTTP status, observed version, or service error. If the broker was running
before the update, a completed rollback confirms that the previous broker
answers its health check. If recovery cannot confirm that, the command preserves
the journal and previous binary for the next `cosy update` attempt.

The last broker update failure also remains in
`%COSYNCING_HOME%\logs\last-upgrade-failure.json` on Windows
(`$COSYNCING_HOME/logs/last-upgrade-failure.json` on Linux and macOS).
`cosy doctor` reports that saved cause and the recovery outcome. A later
successful update clears the record.

The update command runs the updater already installed on the host. An older
updater still uses its old startup timeout and error messages when it downloads
a candidate containing these fixes. If it repeatedly reports only a generic
rollback message, use the fixed release's signed installer followed by `setup`
to acquire the new updater. The website installer follows the accepted stable
release, so it includes the fix only after that release is promoted.

## Verifying by hand

Every installer does this for you; these are the same files if you would rather check first.

```bash
curl --proto '=https' --tlsv1.2 -fsSLO <base>/release-manifest.json
curl --proto '=https' --tlsv1.2 -fsSLO <base>/release-manifest.json.sig
curl --proto '=https' --tlsv1.2 -fsSLO <base>/release-key.pem
openssl pkeyutl -verify -pubin -inkey release-key.pem -rawin \
  -in release-manifest.json -sigfile release-manifest.json.sig
```

Each release is signed by a key **pair** under one key id: Ed25519 for the manifest a running broker
verifies, and ECDSA P-256 beside it for installers whose crypto library cannot load an Ed25519 key.
The P-256 signature is published in two encodings of the same signature — raw `r||s` for .NET, and a
DER `SEQUENCE` for `openssl dgst -verify`. See
[broker release and signing](../release/broker-release-signing.md).

## Migrating older installer-owned brokers

### Older bootstrap-js installations (receipt schema 2)

Published 0.5.2's bootstrap-js updater rejects a manifest with an empty native
artifact list, even when `jsApp` and the web metadata are valid. A native-free
release therefore cannot be installed by that build's self-updater.

After the new release is published and accepted, rerun its version-specific
`install.sh` or `install.ps1`. For a broker-only host, use `install-server.sh` or
`install-server.ps1`, then run the printed `setup` command to reconcile the
installed service. Use a maintenance window for a running installation; keep the
existing state home and credentials, and let the installer/setup manage receipts.
Do not delete state or manually copy a bundle over the installed service.

This acquires the new parser. Subsequent `bootstrap-js` updates can consume the
native-free signed channel with the existing runtime and health-checked rollback.
The manifest still says schema 1, but older parsers do not accept its new empty-
native-list shape. This has no effect on the broker/client wire contract.

### Compiled native installations (receipt schema 1)

Native-to-JavaScript migration is **unsupported pending physical acceptance**.
Both installers refuse schema-1 receipts: rerunning them over the native
installation does not migrate it. Its service invokes an executable directly
and must be removed before installing a JavaScript broker with a separate runtime.

Do not delete state, edit the receipt to schema 2, or copy JavaScript over the
native executable. A supported procedure still needs to prove a backup and
restore of the state home, removal of only the old service and owned installation
files, fresh installation and setup against the preserved state, and recovery
if setup fails. Until that procedure is accepted, keep the existing installation
and arrange a maintainer-assisted migration in a maintenance window.

### npm installations

For an existing npm-owned (`bun-js`) installation, run the all-in-one installer
above in a terminal and confirm the takeover. It preserves the state home,
including settings, credentials and paired devices, and runs setup for the new
broker. Only after setup succeeds does it offer to remove the old global npm
package; if setup fails, keep that package and rerun the printed setup command.
The broker-only installer leaves setup and npm cleanup to you.

After successful setup, use `cosy update` for future updates. If your shell still
selects the old npm command, open a new shell and check `type -a cosy cosyncing`
(or `Get-Command cosy, cosyncing -All` in PowerShell); remove the old package
with `npm uninstall --global cosyncing` once the migrated service is healthy.
Do not delete the state home or edit ownership receipts to switch channels.
