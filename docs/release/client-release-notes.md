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

Update the server too, for choosing the directory of a new session from a list and
for files outside the project. The broker contract moves to revision 37. Version
0.17.0 works together with this one in both directions; with an older version, update
the app and the server. The minimum client revision stays at 17 and the bundled Bun
runtime at 1.4.3.

On a Mac, macOS asks for your login password when the updated desktop app starts for
the first time, before its window opens. The app is not signed with an Apple
certificate, so macOS takes each version for a new program. Choose **Always Allow** to
let it read the sign-ins it saved. If you choose **Deny**, the app opens without them
and asks again at its next start.

## What's changed since 0.17.0

- **A new look for the phone and browser apps**, close to the desktop app's.
- **Two sessions at once** in the phone and browser apps: side by side on a tablet or
  an unfolded phone, one above the other on a phone.
- **Conversations on your phone without a connection.** The phone app keeps them whole
  and can search them all. Settings → Storage chooses when and how much.
- **All changes of a conversation in one list**, in the phone and browser apps.
- **Tables, JSON, notebooks and formulas** are drawn in the phone and browser apps, and
  the file viewer has a search.
- **The state of a session on its agent's logo**, filters that take several states and
  agents, and a search in Settings.
- **Usage of all servers together**, by agent, model and project. The hourly chart on
  Overview stays when a server is in another time zone.
- **In all apps:** choose the directory of a new session from a list, and open files
  anywhere on the server's computer by their path.

Devices with file access can read what the server's account can read, also outside
your projects. `features.httpFilesOutsideWorkspace: false` in
`~/.cosyncing/config.json` turns this off.

See the [full changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.18.0/docs/CHANGELOG.md#0180--2027-01-01).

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
