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
Temporary desktop profiles keep local drafts and attachments across windows
until you forget the server or start the application again. Browser profiles
with a token keep credentials, drafts and files in memory for the current tab.
Other profiles use local app storage. Forget removes that profile's data. There is no import
from Flutter. Use a disposable profile for review.

`bun run workspace:build` also emits `apps/web/dist` for a separate review
broker's `COSYNCING_WEB_DIR`. The app uses that broker's origin. Use a separate
browser profile to avoid mixing caches with an existing installation.

Ctrl/Cmd+P switches sessions. Add Shift to open the command palette. Ctrl/Cmd+F
finds messages in the current session. Add Shift to filter the sidebar.
Alt+N looks for a pending decision on connected servers. Save layout stores
the open tabs, pane sizes and desktop window placement. Restore it by name
in the palette. Drag a tab to reorder it. Use [ and ] outside the composer
to switch tabs. Ctrl/Cmd+K focuses the composer. Ctrl/Cmd or Shift selects
multiple tabs. Choose the active session title to see its status, related
sessions, actions and transcript visibility. Open Overview → All servers
to search connected rosters. Secure browsers with Web Locks allow one
editor per session within a browser profile.

Search conversations covers up to ten recently viewed histories in this
window on the selected server. Choose sessions or clear that history in the
search dialog. Changes shows the diffs available in the current history
window. Diagnostics exports only the counters shown. Frame percentiles cover
the last 600 visible frames. A full desktop performance comparison is pending.
Ctrl/Cmd+5 shows transfers. Desktop workspace files stream into Downloads,
keeping existing copies intact. Use Show in folder to find a saved file.
Each window remembers its last 100 transfer entries for the profile.
Clearing an entry leaves the file in Downloads. F1 opens keyboard help.
Browser downloads and in-memory attachments are bounded to 64 MiB. Voice in
Settings selects an installed voice and speed. Compatible secure browsers
can dictate on device or ask permission to use a recognition service. On
desktop the message field accepts OS dictation. Keep using Flutter for
signed installation and app updates, advanced routing and larger browser transfers.
This preview cannot replace the production clients yet. The release
installers do not package it.
