# cosyncing client downloads

The desktop app can set up a server on this computer or connect to one
you already run. Use `cosy pair` on an existing server to get a pairing link.

## Update your client with this release

- **Android:** open Settings → Updates in the app, or download the new file below.
- **Desktop app installed together with a server:** quit it and run `cosy update`.
- **Desktop app you downloaded yourself:** download the new one below. If you come from
  0.16.6 or older, the desktop app is a new one since 0.17.0. On Windows and Linux it takes
  over your servers, sign-ins, settings and drafts at its first start. On a Mac,
  choose **Continue from the previous app**.

Update the server too: sessions open without long waits only with the new server, and
messages keep their place only with both. The broker contract stays at revision 37, so
0.18.0 and this version work together in both directions. With a version before 0.17.0,
update the app and the server. The minimum client revision stays at 17 and the bundled
Bun runtime at 1.4.3.

On a Mac, macOS asks for your login password one last time when the updated desktop app
starts, before its window opens. Choose **Always Allow** to keep the sign-ins you
saved. If you choose **Deny**, the app opens without them and asks again at its next
start. Later updates keep them without a question, and a new installation never asks.

## What's changed since 0.18.0

- **Sessions open without long waits.** With many Codex sessions on a computer, the
  server could stand still every few seconds, and opening any session took long or
  timed out.
- **Messages keep their place** when you open a session again in the middle of a long
  turn.
- **More room on a phone.** The bars above a session are lower, and one slides away
  while you read down. On Android, **Settings → Appearance → Full screen** hides the
  system's bars.
- **Menus on a phone are sheets from the bottom**, with rows for a thumb.
- **Files are a plain list** in the phone and browser apps, and on a phone an open file
  has one bar instead of three.
- **Agents and commands in the background** are small buttons above the message box,
  as in the desktop app.
- **"Can't reach" goes away by itself** once the server answers again, and the session
  counts follow the filters.
- **On Windows**, the desktop app keeps its very first sign-in even if it ends abruptly
  right after it.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.19.0/docs/CHANGELOG.md#0190--2027-01-02).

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
