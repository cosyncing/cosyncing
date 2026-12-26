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

Enter a trusted server address with an owner or paired credential. On desktop
you can also select **Use a one-time pairing link** and paste a direct v3 link
from the broker. Check the address independently before pairing. The native
host verifies the response against the identity in the offer. An owner can
create a link or revoke access in **Settings → Paired devices**.

On desktop, Remember requires an available OS secret store for credentials.
The browser keeps credentials in memory. Drafts, attachments and preferences
use local app storage. Forget removes that profile's data. There is no import
from Flutter. Use a disposable profile for review.

`bun run workspace:build` also emits `apps/web/dist` for a separate review
broker's `COSYNCING_WEB_DIR`. The app uses that broker's origin. Use a separate
browser profile to avoid mixing caches with an existing installation.

Ctrl/Cmd+P switches sessions. Add Shift to open the command palette. Ctrl/Cmd+F
finds messages in the current session. Add Shift to filter the sidebar.
Alt+N looks for a pending decision on connected servers. Save layout stores
the open tabs, pane sizes and desktop window placement. Restore it by name
in the palette. Drag a tab to reorder it. Use [ and ] outside the composer
to switch tabs. Ctrl/Cmd+K focuses the composer.

Search conversations covers up to ten recently viewed histories in this
window on the selected server. Choose sessions or clear that history in the
search dialog. Changes shows the diffs available in the current history
window. Diagnostics exports only the counters shown. Frame percentiles cover
the last 600 visible frames. A full desktop performance comparison is pending.
File downloads are bounded to 64 MiB. Keep using Flutter for signed installation
and updates, advanced routing, larger transfers and voice input.
This preview cannot replace the production clients yet. The release
installers do not package it.
