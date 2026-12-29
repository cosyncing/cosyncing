# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

Update the app for the Claude Code transcript fixes. Update the broker as
well to open larger Codex sessions. If you installed the desktop app and
server together, run `cosy update`. For the web app, update the server and
reload the page.

The broker contract stays at revision 35, the minimum client revision stays
at 17, and the bundled Bun runtime stays at 1.4.3.

## What's changed since 0.16.5

- **Claude Code keeps turns in order.** When you retry, the previous error
  stays above that turn’s finish time. A queued prompt that starts the next
  turn appears after the previous turn ends, even if updates arrive out of order.
- **Open longer Codex sessions.** The broker can page through up to 1 GiB
  of history and 200,000 rows when the index fits in memory. Reopening an
  unchanged session skips a scan. The first page can appear while the
  current goal loads. Use **Load messages** to fill a gap in the transcript.
- **More room for messages.** The desktop session bar is shorter, and bold
  text marks the active server scope.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.16.6/docs/CHANGELOG.md#0166--2026-12-29).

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
