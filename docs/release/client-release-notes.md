# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

Update the app on each device and run `cosy update` on the Server. The web
client ships with the Server. If you used the all-in-one installer,
`cosy update` also updates the desktop app. Update both sides: the Claude
Code fix is in the Server and the session list fix is in the app.

The first time you open an older Claude Code session after the update, it can
take a little longer while the Server rebuilds its saved history.

The broker contract stays at revision 35, the minimum client revision stays
at 17, and the bundled Bun runtime stays at 1.4.3.

## What's changed since 0.16.0

Version 0.16.2 was released for the apps only. Version 0.16.3 adds the Server
update. If you have the 0.16.2 app, nothing else changes in it.

- **No more stuck Queued messages in Claude Code.** Claude Code queues some
  messages for itself, such as the one that continues a task after a usage
  limit resets, or a scheduled wakeup. They stayed at the end of the
  conversation marked Queued. They now appear where Claude took them.
- **Background sessions stay hidden.** With **Show background sessions** off,
  a Codex Guardian review or other subagent no longer appears in the session
  list when its parent session is older than the list's time range. Search
  still finds it.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.16.3/docs/CHANGELOG.md#0163--2026-12-27).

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
