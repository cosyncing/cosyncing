# Desktop workspace preview

The Electron and browser entries share the React workspace, session state and
TypeScript broker client. The preview has its own profile. Existing downloads,
automatic updates and the default browser site continue to use Flutter.

With the pinned Bun and Node 22.14 or newer installed, run these from the root.
On Windows x64 the build also uses the system .NET Framework compiler and
System.Speech. Install the .NET Framework 4.8 Developer Pack if the speech
reference assembly is missing.

```sh
bun install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
bun run desktop:start
```

Enter a trusted server address with an owner or paired credential. On desktop
you can also select **Use a one-time pairing link** and paste a direct v3 link
from the broker. Check the address independently before pairing. The native
host verifies the response against the identity in the offer. An owner can
create a link or revoke access in **Settings → Paired devices**.

On desktop, Remember requires an available OS secret store for credentials.
Temporary desktop profiles keep local drafts and attachments across windows
until you forget the server or start the application again. Browser profiles
with a token keep credentials, drafts and files in memory for the current tab.
Other profiles use local app storage. Forget removes that profile's data.
Use a disposable profile for review.

## Unsigned installers

After installing dependencies and Electron as above, run both commands
from the repository root on Windows x64 or Apple Silicon macOS.

```sh
bun run workspace:build
bun run scripts/desktop/package.ts
```

The build uses the root package version. Look in `output/desktop` for
`cosyncing-<version>-windows-x64-unsigned-Setup.exe` or
`cosyncing-<version>-macos-arm64-unsigned.dmg`. CI keeps these preview
builds for five days. They have no publisher signature or automatic updates.

- On Windows, SmartScreen may say “Windows protected your PC” and list an
  unknown publisher. Setup installs for the current user and adds shortcuts
  to the desktop and Start menu. Uninstall leaves the server in place and
  keeps the preview profile unless you select the option to delete it.
- On macOS, drag the app to Applications. Gatekeeper may block the first
  launch and say Apple cannot verify that the app is free of malware.
  The app has only the local ad hoc signature required on Apple Silicon.

Only open a build if you trust its source.

**Set up this computer** on the first screen, or in **Settings → Servers**,
installs a server here and connects the app to it. It runs the
[server-only installer](../../docs/installation/script-install.md), then
`cosy setup --yes --accept-managed-runtime-ownership`, and pairs. The terms are
shown above the button: the server runs in the background from then on and may
start, restart and stop the agent runtimes it manages. The Windows installer asks
the same question on its own page and passes the answer to the app. Silent
installs and upgrades never set up a server.

Cancel stops a download or the placing of files, and **Retry** continues with the
step that did not finish. The setup step itself is not interrupted.

## Connections and migration

For a signed-in profile open **Servers → Connection routes**. Verify the
original server and compare its public key with the owner's copy before
adding an address. The owner must advertise each address on the server.
Additional destinations require HTTPS except for direct loopback connections
from an HTTP profile. You can set a separate HTTP CONNECT proxy for an HTTPS
address. Only use proxies you trust. Proxy credentials require HTTPS or a
local proxy and share the profile's OS storage policy.

Choose **Use only this address** or **Automatic recovery**. Automatic mode
starts with the original address and rechecks the working address first.
If it stops responding, the app tries the other addresses before returning to it.
The host verifies the signed identity before presenting the credential. It
checks HTTP and WebSocket access for the same account. Identity mismatches
and denied access stop recovery. Changes reconnect open sessions. Check the
history before retrying an interrupted action. The app never resends it.

The desktop checks each open stream periodically and after wake or network
changes. Incoming data keeps the stream alive while a large history loads.
A silent stream reconnects even when the server still answers new requests.
Fixed profiles stay on the selected address. Automatic recovery
checks server health separately before dropping a route after a timeout.

The sidebar refreshes the last seven days every 15 seconds and reuses an
unchanged list. Filter sessions, type in Quick switch or choose **Show older
sessions** to include older history. **Last 7 days** returns to the recent list.
Manual refresh and full-history searches allow up to 90 seconds for discovery.

Open sessions keep retrying with up to 30 seconds between attempts. You can
keep drafting while offline. Press **Ctrl+Enter** (**⌘+Enter** on macOS) to
send once Drive is available again. **Enter** inserts a new line.

Choose **Continue from the previous app** at startup or in **Settings → General**
to review and import servers, settings and drafts. The desktop app reads a
private copy while Flutter stays open. Existing choices stay in place.
Sign-ins depend on access to the system credential store. **Choose the file**
lets you select a database manually and leaves sign-ins behind.
The installer can pair the app automatically. When a server already runs on
the same computer, the first screen and **Settings → Servers** offer to connect
to it without an address or a token.

`bun run workspace:build` also emits `apps/web/dist` for a separate review
broker's `COSYNCING_WEB_DIR`. The app uses that broker's origin. Use a separate
browser profile to avoid mixing caches with an existing installation.

Ctrl/Cmd+P switches sessions. Add Shift to open the command palette. Ctrl/Cmd+F
finds messages in the current session. Add Shift to filter the sidebar.
Alt+N looks for a pending decision on connected servers. Open tabs retain
their titles across reloads, including sessions older than seven days.
Save layout stores the tabs, pane sizes and desktop window placement. Restore it by name
in the palette. Drag a tab to reorder it. Use [ and ] outside the composer
to switch tabs. Ctrl/Cmd+K focuses the composer. Ctrl/Cmd or Shift selects
multiple tabs. Choose the active session title to see its status, related
sessions, actions and transcript visibility. Open Overview → All servers
to search connected rosters. Recent matches appear while older sessions
load. Searches reuse each server's results until you leave the page or
refresh that server. The sidebar and All servers share the background and
IDE visibility settings. Sessions that need input stay visible under both
settings. Use ↑ and ↓ to move between rows, Home and End to jump to the
first and last match, and Enter to open a session.
Secure browsers with Web Locks allow one
editor per session within a browser profile.

Search conversations covers up to ten recently viewed histories in this
window on the selected server. Choose sessions or clear that history in the
search dialog. Changes shows the diffs available in the current history
window. Diagnostics exports only the counters shown. Frame percentiles cover
the last 600 visible frames while the panel is open. Input percentiles cover
the latest 200 composer edits in the window, from the input event until the
next animation frame callback. First history measures attachment to receipt
of the first history frame. A full desktop performance comparison is pending.
Ctrl/Cmd+5 shows transfers. Desktop workspace files stream into Downloads,
keeping existing copies intact. Use Show in folder to find a saved file.
Each window remembers its last 100 transfer entries for the profile.
Clearing an entry leaves the file in Downloads. F1 opens keyboard help.
Browser downloads and in-memory attachments are bounded to 64 MiB. Voice in
Settings selects an installed voice and speed. Compatible secure browsers
can dictate on device or ask permission to use a recognition service. On
Windows, choose **Settings → Voice → Check dictation language** to verify
local support without opening the microphone. The microphone button uses
a local helper and installed System.Speech recognition for the selected
language. Speak one phrase and
pause to add it to the draft. Cancel or leave the window to discard it.
Recognition ends after 25 seconds at most. Where unavailable, use your OS
dictation shortcut in the message field. Keep using Flutter for signed
installation, app updates and larger browser transfers.
This preview cannot replace the production clients yet. The release
installers do not package it.

## Reviewing the workspace

Use **Overview** to inspect recent sessions, work in progress, decisions and
unread completions. A running subagent keeps its parent in the working list.
The sidebar filters apply to the currently loaded window. Expand **Today’s
activity** to request a usage report. Open **Settings** with Ctrl+, (⌘+, on
macOS). Display sets the default transcript mode. A session can override it
from its status panel. General manages saved layouts and local search history.

Consecutive completed tool calls fold into a summary. Expand it to inspect
a command, file preview, change or structured response. Failed commands
stay visible. Open **Raw data** inside a step for the original arguments
and output. Hover over a compact token count to see the exact number.

The existing desktop journey walks an isolated workspace with synthetic
agents. It opens a draft, visits session tools, navigation and settings,
and returns in a narrow dark window. On a pull request, download the
**check-windows** or **check-web** artifact from the CI run and open the
numbered PNGs in its **desktop** directory. Each shows an Electron window.
The macOS lane exercises the same controls without archiving images. The
journey checks behavior and layout, while visual judgments require reviewing
the images. Avoid capturing personal sessions or generated pairing offers.
