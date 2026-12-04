# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

0.10.0 is a Server release. It brings new features of the supported agents to
the app's existing screens and makes the session list stop waiting on slow
agents. The Android and desktop apps have no changes of their own beyond being
built with Flutter 3.44.9; update the Server with `cosy update`. The web client
ships with the Server and always matches it.

The broker contract revision stays at 35, the minimum accepted client revision
stays at 17, and Bun stays at 1.4.3. A 0.9.0 client drives a 0.10.0 Server
unchanged. Standalone desktop apps offer **Download**. For desktops placed by
the all-in-one installer, quit the app before updating it with `cosy update`.

## What's changed in 0.10.0

- Codex: `/side` chats are listed under the session they came from, and a
  session whose model provider was removed is left read-only with Codex's own
  explanation.
- Kimi Code 2.7 and newer: background commands and swarm members get activity
  rows, plan reviews show the plan on the approval card, and a message sent
  during a turn reaches the agent after the current tool call.
- Cline: New Session works without the provider and model variables on 3.0.75
  and newer, and a subagent's answer and usage stay on its own card.
- OpenCode 2: background subagents and shell commands get background rows, and
  a session archived in OpenCode leaves the list.
- Kilo Code: the mode picker lists Kilo's agents.
- Pi and omp: the thinking picker offers the levels the agent lists, including
  `max` and omp's `auto`, and turn totals include cache warms.
- Reasonix plans show in the task panel; Grok keeps Drive on custom models and
  follows the titles it generates.
- Claude Code: transcript exports leave out account records, the context meter
  of a session on the 200k window no longer shows against 1M, experimental
  Code Mode sessions stay Working until the model answers, and a session in
  which Claude read an image no longer stays without a title.
- The session list no longer waits on a slow or unresponsive agent: version
  checks run in the background, and an agent server that stops answering no
  longer delays every refresh. The first full Claude Code list is about a
  third faster.

For the full list, see the [0.10.0 changelog](../CHANGELOG.md#0100--2026-12-04).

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
