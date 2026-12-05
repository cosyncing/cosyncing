# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.10.1 is a bug-fix release. Two of its fixes are in the Android and desktop
apps: a text selection over inline code is visible again, and on phones the
model search no longer closes when the keyboard opens. The third is in the
Server: sessions it starts now use your shell's proxy. Update the app, and
update the Server with `cosy update`. The web client ships with the Server and
always matches it.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3. A 0.10.0 client drives a 0.10.1 Server
unchanged. Standalone desktop apps offer **Download**. For desktops placed by
the all-in-one installer, quit the app before updating it with `cosy update`.

## What's changed in 0.10.1

- Selecting text in a message or a rendered Markdown file now highlights inline
  code, including file names shown as links. In the Files view, inline code
  shows a slightly darker background instead of blending into the page.
- On phones, searching a long list of choices, such as the model list when
  starting a new session, no longer closes the list as soon as the keyboard
  opens. The list moves above the keyboard and stays next to its field.
- Sessions started by cosyncing now use the HTTP(S) proxy set in the shell where
  `cosy setup` or `cosy repair` last ran, while traffic between cosyncing and
  its agents stays direct. If your shell already sets a proxy, run
  `cosy repair` once after updating.

For the full list, see the [0.10.1 changelog](../CHANGELOG.md#0101--2026-12-05).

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
