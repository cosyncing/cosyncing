# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.12.1 is a bug-fix release. One of its fixes needs the new app as well as the
new Server: a session you started on one device now opens in Drive on your
other devices. The others are in the Server. Update the app on each device,
and update the Server with `cosy update`. The web client ships with the Server
and always matches it.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3. A 0.12.0 client drives a 0.12.1 Server
unchanged, but it still shows such a session as Observing. For desktops placed
by the all-in-one installer, `cosy update` updates the app too.

## What's changed in 0.12.1

- A session you started from cosyncing on one device now opens in Drive on
  your other devices too, even after it has sat idle with nobody driving it.
  It used to read "Observing" on every device except the one that started it.
  Handing the session to a terminal still stops this on all devices, and Stop
  driving on a device keeps that device in Observe.
- The Codex model picker lists models OpenAI has released since Codex last
  refreshed its model list. You no longer need to start a session first to
  make new models appear.
- In a Claude Code session started or continued from cosyncing, a skill the
  agent loads no longer shows its instructions as a message you sent.
- In WSL, a terminal `opencode` routed to a Windows OpenCode server opens the
  right folder. Setup no longer refuses to run when that routing script was
  edited by hand; it leaves the script alone and says so.

For the full list, see the [0.12.1 changelog](../CHANGELOG.md#0121--2026-12-19).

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
