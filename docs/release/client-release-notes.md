# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.13.0 changes both the app and the Server. Update the app on each device, and
update the Server with `cosy update`. The web client ships with the Server and
always matches it. For desktops placed by the all-in-one installer,
`cosy update` updates the app too.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3, so a 0.12 app and a 0.13.0 Server work
together. A paired device can install Server updates once that Server runs
0.13.0; an older Server explains the one-time `cosy update` step.

## What's changed in 0.13.0

- **Several servers in one app.** Overview compares today's usage across your
  saved servers, and the sidebar can group recent sessions by server. Give each
  server one of 16 icons.
- **Simpler server setup and updates.** Add server guides you between a
  one-time QR code or link and an address with an owner token. Updates lists
  this app and every saved server, and installs the ones you select after one
  review.
- **Claude Code models.** The picker shows each model's version, such as
  Opus 5.6, and lists the older models your Claude Code still offers. New
  models appear once Claude Code offers them.
- **Files.** Every open file has a Download button, long source lines wrap, and
  HTML files up to 8 MiB render in full. File links that agents write in
  angle brackets or with a section anchor are now clickable.
- **Back** follows the way you came: from a file to the Files list, then to the
  chat, then to Overview.
- **Windows Servers** no longer pause for seconds while listing processes, and
  `cosy update` waits for a Server that is slow to start instead of rolling
  back a healthy update.

For the full list, see the [0.13.0 changelog](../CHANGELOG.md#0130--2026-12-22).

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
