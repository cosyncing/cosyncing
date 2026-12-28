# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

Update the app on each device and run `cosy update` on the Server. The web
client ships with the Server. If you used the all-in-one installer,
`cosy update` also updates the desktop app. Update both sides: the Codex
fixes are in the Server and the connection fix is in the app.

On Windows, close the desktop app before you run `cosy update`. The update to
0.16.4 still uses the installed version's check for a running app. If the app
stays on the old version, run `cosy update` again.

The broker contract stays at revision 35, the minimum client revision stays
at 17, and the bundled Bun runtime stays at 1.4.3.

## What's changed since 0.16.3

- **Sessions keep updating after sleep or a network change.** A connection
  could die without closing, for example after sleep or a VPN restart. The
  transcript then stopped until you restarted the app. The desktop and mobile
  apps now check when you return and about every 20 seconds, and reconnect.
- **Messages between Codex sessions name their sender.** A message sent with
  `codex queue` looked like your own. It now shows as "Message from" and the
  name of the session that sent it.
- **Rewound Codex conversations stay connected.** An app that still held the
  address of one of the conversation's later files lost its connection within
  seconds.
- **Updates for the installer's desktop app.** `cosy update` on Windows waits
  for a force-quit app to finish closing. **Settings › Updates** names
  `cosy update` for that app and no longer offers a separate download.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.16.4/docs/CHANGELOG.md#0164--2026-12-28).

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
