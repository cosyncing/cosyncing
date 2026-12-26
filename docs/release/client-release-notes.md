# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.15.1 changes both the app and the Server. Update the app on each device, and
update the Server with `cosy update`. The web client ships with the Server and
always matches it. For desktops placed by the all-in-one installer,
`cosy update` updates the app too. Choosing a session's speed needs both.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3, so a 0.13 or 0.14 app or Server works with
either side of 0.15.1.

## What's changed in 0.15.1

- **See sessions from multiple Codex accounts.** Update the Server to discover
  existing sessions under homes such as `~/.codex2` and `~/.codex-work`. Each
  account uses its own running daemon for terminal sync. New sessions use the
  primary account. Set `CODEX_HOME` on the Server to limit discovery to one home.

## Also included since 0.14.0

- **Choose a session's speed.** Codex and Claude sessions can run faster on the
  models that offer it, for example Fast. The choice is under the reasoning
  effort and in New session, and a mark on the model button shows when a faster
  speed is on. Faster speeds cost more. With a Claude subscription, Fast is paid
  for with usage credits.
- **Swipe to hide.** Swipe a session or a whole project to the right in the
  session list to hide it, with Undo. Where the list is a sidebar, swiping left
  works too. A new session in a hidden project brings the project back.
- **Undo in reach on phones.** The notice after hiding or renaming a session now
  appears inside the session drawer instead of behind it.
- **The current model is marked.** The model picker marks the model a Claude
  session is running and opens at it, and the model button shows its effort.
- **Safer Server updates.** An update that was interrupted no longer undoes a
  newer version installed after it, and the installer can repair a computer left
  in that state.

For the full list, see the [0.15.1 changelog](../CHANGELOG.md#0151--2026-12-26).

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
