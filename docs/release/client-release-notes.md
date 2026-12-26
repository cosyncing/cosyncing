# cosyncing client downloads

These are broker-independent Flutter clients. Install and run the broker first,
then use `cosy pair` to authorize the client.

## Update your client with this release

Update the app on each device and run `cosy update` on the Server. The web
client ships with the Server. If you used the all-in-one installer,
`cosy update` also updates the desktop app. Update both sides to see the new
message icons and the shorter summaries of Codex scripts.

The broker contract stays at revision 35, the minimum client revision stays
at 17, and the bundled Bun runtime stays at 1.4.3.

## What's changed in 0.16.0

- **Find a message in a conversation.** Press Ctrl/Cmd+F or open Chat’s ⋮
  menu and choose **Find in session**. Use ↑ and ↓ to select a match,
  Enter to jump and Esc to close. If the browser takes the shortcut, try
  Ctrl+Alt+F or Cmd+Option+F. Ctrl/Cmd+Shift+F searches the session list.
- **Look further back.** If the loaded messages have no matches, Find
  automatically checks older history. You can cancel, continue, or choose
  **Search older messages** even when there are local matches.
- **Quote and copy text.** Select part of a conversation and choose **Quote**
  to add it to your draft. Copied and quoted text keeps Markdown links,
  formatting and line breaks. Code copied on its own stays plain.
- **Read long conversations more easily.** Finished tool calls collapse
  into a summary you can expand. Failures stay visible. Messages between
  sessions show who sent or received them.
- **Read code and data files.** More languages have syntax highlighting.
  Single-line JSON opens with indentation. Choose **Source** to see the
  original, which is also what Copy and Download give you.
- **Pick up where you left off.** Rewound Codex conversations keep their
  history in one session. Messages delivered while Claude Code is working
  stay in the right turn when you reopen the conversation.

See the [full 0.16.0 changelog](https://github.com/cosyncing/cosyncing/blob/client-v0.16.0/docs/CHANGELOG.md#0160--2026-12-27).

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
