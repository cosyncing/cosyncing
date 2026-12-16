# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.12.0 changes only the Server. The app is the same as 0.11.0 apart from its
version number, so updating it is optional. Update the Server with
`cosy update`; the web client ships with the Server and always matches it.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3. A 0.11.0 client drives a 0.12.0 Server
unchanged. For desktops placed by the all-in-one installer, `cosy update`
updates the app too.

## What's changed in 0.12.0

- Updates no longer fail after 30 seconds on a slow link. A download now stops
  only after 60 seconds without data, or after 15 minutes in all, including
  updates started from the app. A failed download names each host it tried and
  what happened there, and says how to use a proxy when the network failed.
- On Windows, cosyncing's own downloads use the system proxy when no proxy
  variable is set: `cosy update`, the update check, updates from the app and
  the desktop updater.
- `cosy update` prints everything in the language you chose in setup.
- A Claude Code subagent that its session resumes with `SendMessage` now shows
  as running in the session's activity band until that round reports back, and
  a running background subagent or workflow stays in the band when the turn
  ends.
- Agent fixes:
  - With OpenCode 2, a subagent's permission and question requests appear on
    its parent session.
  - `/goal <objective>` in a Kimi Code session sets the goal.
  - Kilo Code sessions listed by Kilo's server, and their forks, show their
    model.
  - A large file sent to a DeepSeek Harness 0.2 host over a slow link no
    longer fails after 30 seconds.
  - A driven Grok Build session refuses an image when that Grok does not take
    images, instead of sending it.
  - On Reasonix 1.25.2, a custom command or MCP prompt no longer stops Drive.
  - Antigravity shows each model call's tokens, and a turn that could not
    reach the model shows as failed.

For the full list, see the [0.12.0 changelog](../CHANGELOG.md#0120--2026-12-16).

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
