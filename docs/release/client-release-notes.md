# cosyncing client downloads

The desktop app can set up a server on this computer or connect to one
you already run. Use `cosy pair` on an existing server to get a pairing link.

## Update your client with this release

The desktop app is new. If you installed the previous desktop app together
with a server, quit it and run `cosy update`. If you downloaded it yourself,
download the new one below. On Windows and Linux the new app takes over your
servers, sign-ins, settings and drafts at its first start. On a Mac, choose
**Continue from the previous app**. The previous app's data stays on your computer.

Update the server too, for shared pins, Claude Code's queued messages and usage
that follows Tokdash. The broker contract moves to revision 36. The minimum client
revision stays at 17 and the bundled Bun runtime at 1.4.3.

## What's changed since 0.16.6

- **A new desktop app for Windows, Mac and Linux.** Tabs, up to four panes side by
  side, and windows of their own for a second monitor.
- **Conversations are ready when you open them.** They are saved whole in the
  background, so scrolling back and searching do not wait for the server.
- **Files beside the conversation.** Code, Markdown, tables, notebooks and PDFs
  open next to it, and changes can be reviewed side by side.
- **All your servers in one view.** Sessions, usage, limits and what needs you.
- **Pins on every device.** Pin projects and sessions above the list.
- **Drafts stay as you left them**, also in the phone and browser apps.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.17.0/docs/CHANGELOG.md#0170--2026-12-31).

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
