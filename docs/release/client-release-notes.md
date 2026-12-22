# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.13.1 follows up on the several-servers release. Most of it is in the app, so
update the app on each device. Update the Server with `cosy update` as well:
the web client ships with it, and it has one usage fix of its own. For desktops
placed by the all-in-one installer, `cosy update` updates the app too.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3, so a 0.13.0 app or Server works with
either side of 0.13.1.

## What's changed in 0.13.1

- **Overview totals across time zones.** All servers no longer leaves out a
  server in another time zone, which could leave only dashes. Each server
  counts its own calendar day.
- **Unsent files stay.** Files attached to an unsent prompt are still in the
  composer when you close and reopen the session or switch servers. Restarting
  the app still clears them.
- **Simpler server list.** Settings → Servers shows one line per server. Open a
  server to use it, rename it, manage its addresses, update it or delete it.
- **All servers** leaves out servers that can't be reached, in the sidebar and
  in Overview. Search and filters there now match **This server**.
- **More room.** The server name no longer takes a line above the transcript,
  and Overview's server switch is a compact control at the top of the page.
- **Tokdash recap.** The Server's owner can open that machine's 2026 recap from
  Usage overview once `COSYNCING_TOKDASH_WEB_URL` is set on the Server.

For the full list, see the [0.13.1 changelog](../CHANGELOG.md#0131--2026-12-22).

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
