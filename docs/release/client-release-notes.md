# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.14.0 changes both the app and the Server. Update the app on each device, and
update the Server with `cosy update`. The web client ships with the Server and
always matches it. For desktops placed by the all-in-one installer,
`cosy update` updates the app too.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3, so a 0.13 app or Server works with either
side of 0.14.0.

If you paired with `cosy pair --broker-url` before this update, pair with that
address once more after updating both sides. The app can then recognize it as
the same server.

## What's changed in 0.14.0

- **One entry per server.** Installing again or pairing a device again no longer
  adds another copy of a server you already saved. Existing copies are joined,
  keeping the name, icon, drafts and open sessions.
- **Status at a glance.** Working sessions show moving dots and sessions that
  need you show a question mark, in the session list, on tabs and in Overview.
  Long session and project names scroll while you point at or hold them.
- **Easier-to-read replies.** Task lists show checkboxes, nested lists are
  indented, links match the text size, and Chinese, Japanese and Korean text
  uses one font.
- **Clearer notifications.** The page is more compact and opens the session or
  page a row is about. Low quota notices say which limit and when it resets.
  You can be told when a day passes 200M, 500M or 1B tokens.
- **Answer from the keyboard.** On a question, 1–9 picks an option and Enter
  sends the answer.
- **Notices close by themselves.** Notices with a button, such as "Tabs closed",
  no longer stay at the bottom of the screen.
- **Readable token counts.** Server details and the Usage report show 1.2B
  instead of every digit.
- **One theme.** The theme picker is gone. The app uses Flat White Minimalist,
  and you still choose System, Light or Dark.
- **Ctrl/Cmd+K** no longer searches sessions. Use `/` or Ctrl/Cmd+F
  (Ctrl+Alt+F or Cmd+Option+F on the web).

For the full list, see the [0.14.0 changelog](../CHANGELOG.md#0140--2026-12-25).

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
