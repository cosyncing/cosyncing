# Desktop workspace preview

The Electron and browser entries share the React workspace, session state and
TypeScript broker client. The preview has its own profile. Existing downloads,
automatic updates and the default browser site continue to use Flutter.

With the pinned Bun and Node 22.14 or newer installed, run these from the root.

```sh
bun install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
bun run desktop:start
```

Connect to a trusted server by address with the appropriate owner or paired
credential. On desktop, Remember requires an available OS secret store for
credentials. The browser keeps credentials in memory. Use the existing Flutter
client for pairing and for workflows the preview does not support yet. There
is no import from Flutter. Use a disposable profile for review.

`bun run workspace:build` also emits `apps/web/dist` for a separate review
broker's `COSYNCING_WEB_DIR`. The app uses that broker's origin. Use a separate
browser profile to avoid mixing caches with an existing installation.

Ctrl/Cmd+P switches sessions. Add Shift to open the command palette. Ctrl/Cmd+F
finds messages in the current session. Add Shift to filter the sidebar.
Alt+N moves to the next session waiting for input. Save layout stores the
open tabs and pane sizes. Restore it by name in the palette.

Search conversations covers up to ten recently viewed histories in this
window on the selected server. Changes shows the diffs available in the
current history window. Diagnostics exports only the counters shown.
This preview cannot replace the production clients yet. The release
installers do not package it.
