# cosyncing client downloads

The desktop app can set up a server on this computer or connect to one
you already run. Use `cosy pair` on an existing server to get a pairing link.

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
- **Linux x64** requires a graphical desktop with GTK 3, NSS and ALSA.
  Extract `cosyncing-client-*-linux-x64.tar.gz` and run `./cosyncing` in
  the extracted folder. Keep the whole folder together. An unlocked Secret
  Service keyring lets the app remember sign-ins. On Ubuntu, see the
  [sandbox instructions](https://github.com/cosyncing/cosyncing/blob/main/docs/installation/script-install.md#linux-sandbox).
- **macOS on Apple Silicon** can open either download. Open
  `cosyncing-client-*-macos-arm64-unsigned.dmg` and drag Cosyncing to
  Applications, or extract `cosyncing-client-*-macos-arm64-unsigned.zip`
  and move `Cosyncing.app` there. The app is not Developer ID signed or
  notarized. If Gatekeeper blocks it, use **System Settings → Privacy &
  Security → Open Anyway** only if you trust the download.
- **Windows x64** requires Windows 11. Run
  `cosyncing-client-*-windows-x64-unsigned-Setup.exe` for Start menu and
  desktop shortcuts. Clear the server checkbox to connect only to other
  computers. For a portable copy, extract all of
  `cosyncing-client-*-windows-x64-unsigned.zip` and run `cosyncing.exe`.
  Both downloads are intentionally unsigned. If SmartScreen warns you,
  choose **More info → Run anyway** only if you trust the download.

If the one-line installer installed the app with the server, quit the app
and run `cosy update`. Windows Setup will direct you to that command.

iOS is not distributed in this release. TestFlight and App Store distribution
require an active Apple Developer Program membership. The iOS source and
simulator build remain covered by CI.

`SHA256SUMS` detects download corruption or replacement; it does not establish
a trusted publisher identity for the unsigned macOS and Windows builds.
