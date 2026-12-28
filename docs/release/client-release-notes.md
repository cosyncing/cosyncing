# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

Update the desktop app to use the new workspace controls. If you installed
the desktop app and server together, run `cosy update`. For the web app,
update the server and reload the page.

The broker contract stays at revision 35, the minimum client revision stays
at 17, and the bundled Bun runtime stays at 1.4.3.

## What's changed since 0.16.4

- **More room for session names.** Overview keeps its icon and tooltip.
  The line above the session tabs is gone, along with extra dividers
  throughout the workspace.
- **Scroll through side tabs.** When the tabs in the right panel overflow,
  turn the mouse wheel over the tab row to scroll left or right.
- **Close all side tabs at once.** Use **Close all** in the right panel to
  close Files, Status and open previews for the current session. **Undo**
  restores the tabs in their original order.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.16.5/docs/CHANGELOG.md#0165--2026-12-28).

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
