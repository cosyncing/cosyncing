# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.11.0 brings new agent features to the app's existing screens, and changes
how updates are fetched. Update the app, and update the Server with
`cosy update`. The web client ships with the Server and always matches it.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3. A 0.10.1 client drives a 0.11.0 Server
unchanged. Standalone desktop apps still offer **Download**. For desktops
placed by the all-in-one installer, `cosy update` updates the app too; if the
app is still running, it now asks whether to retry after you quit it or to
force quit it.

On macOS, the app no longer runs in the App Sandbox. On its first start it
moves your saved servers, settings, drafts and history out of the sandbox
container and keeps the container as it was. Paired credentials stay in your
login keychain; macOS may ask once to allow access to them.

## What's changed in 0.11.0

- Agents can do more from the app:
  - Kimi Code offers Plan mode.
  - DeepSeek Harness 0.2 takes any file and can fork a session.
  - Kilo Code shows its tool calls, offers approval modes, takes files, and
    can fork, export and hand off to its terminal.
  - Cline, Grok Build and Reasonix take attachments and show their questions
    as cards. Reasonix can also switch model in an open session.
  - Antigravity on agy 1.5.27 and newer takes images and files, asks for
    approvals in the app and can be stopped.
- OpenCode subagent sessions are listed under the session that started them.
  More agents now show a context meter, because the model list carries each
  model's context window.
- A Claude Code session you drive from the app or sync through the cosyncing
  mod, and a Codex thread cosyncing creates or opens, can now send you a file
  that appears on that session only.
- A Claude Code message sent during a turn no longer stays marked queued after
  Claude reads it mid-turn.
- Updates check the download mirror `dl.cosyncing.com` first and fall back to
  GitHub, with the same signature and digest checks. The Android Updates
  screen remembers an update across app restarts and says what happened.
- An HTML file preview keeps what the page saved in `localStorage` across close
  and reopen.
- Home counts a session with a working subagent as Running. On a WSL server,
  a new session in a `\\wsl.localhost` folder starts in its Linux path.
- On Android, the status bar matches the app's light or dark theme. On
  Windows, the title bar follows the theme chosen in the app.

For the full list, see the [0.11.0 changelog](../CHANGELOG.md#0110--2026-12-11).

## Downloads

- **Android:** `cosyncing-client-*-android.apk` is signed with cosyncing's
  long-lived Android release key. Sideloading requires permission to install
  apps from the browser or file manager you use. Keep the same signing key for
  every update; Android refuses an update signed by a different key.
- **Linux x64:** extract `cosyncing-client-*-linux-x64.tar.gz`, keep the bundle
  together, and run `cosyncing`. GTK 3, WebKitGTK 4.1, libsoup 3, and libsecret
  must be available on the host.
- **macOS Apple Silicon:** the DMG is intentionally not Developer ID signed or
  notarized. Drag Cosyncing to Applications, then Control-click it and choose
  **Open** on first launch. Only continue if you trust this repository and the
  published checksum.
- **Windows x64:** extract the complete ZIP before running `cosyncing.exe`.
  The build is intentionally unsigned and may show a Microsoft Defender
  SmartScreen warning. Choose **More info → Run anyway** only if you trust this
  repository and the published checksum.

iOS is not distributed in this release. TestFlight and App Store distribution
require an active Apple Developer Program membership. The iOS source and
simulator build remain covered by CI.

`SHA256SUMS` detects download corruption or replacement; it does not establish
a trusted publisher identity for the unsigned macOS and Windows builds.
