# Client UI architecture

The Flutter client renders typed broker state and dispatches user intents. It
does not parse raw REST or WebSocket payloads and does not branch on agent or
tool names. Wire types belong in `packages/dart/broker_contract`; transport and
reconnection belong in `packages/dart/broker_client`; feature controllers own
lifecycle and persistence; screens render state.

## Adaptive shell

The same workspace serves phone, tablet, desktop, and web layouts. Every
top-level destination — Sessions, Notifications, Settings, and the Connection
recovery page — renders inside one shared frame, so the sidebar is the one way
between them at every width and there is no bottom navigation bar. Wider
surfaces keep the sidebar beside the page, resizable. At widths up to 900
logical pixels it becomes a modal drawer, opened from the session strip.
Notifications, Settings, and Connection open over Sessions there: they fill the
window, and their app bar leads with Close instead of the drawer button. Session
tabs remain visible even with one open session.
Layout depends on window size and platform capability, not hard-coded device
names.

## Session detail

Session Detail composes transcript, actions, connection state, artifacts,
files, terminal, and transfer surfaces from typed session state. Compatibility
may make a session read-only. In that state, Observe remains available while
mutating controls stay disabled with an explanation.

## Transcript rendering

History uses bounded client windows with backward and forward cursors. The
[Claude history index](history-paging.md) keeps large native transcripts
pageable without requiring the broker or client to retain the complete session.

**Find in session** in Chat's ⋮ menu searches the Markdown source of displayed
prompts and replies. Ctrl/Cmd+F opens it for the active chat. On the web,
Ctrl+Alt+F or Cmd+Option+F also works when the browser takes Find. Search
matches literal text regardless of case. After 180 ms the client searches
loaded messages locally and shows one preview per matching message, newest
first. Use ↑ and ↓ to select a match, Enter to jump and Esc to close.
Tool output and file contents are excluded.

If there are no local matches after 500 ms without edits, the client searches
one batch of older messages automatically. Cancel stops the scan and leaves
the query in place. **Search older messages** also works when there are local
matches. Each batch uses the same backward reader as Previous user message.
It stops at a matching page, the start of history, 20 requests or 30 seconds.
Continue resumes at the last boundary. The query stays on the device. Only
the matching page joins the bounded window, so results from a page that
leaves the window leave the list too. A keyword miss never tells Previous
user message to skip a range.

Markdown is rendered by an in-repo parser rather than a package, so the subset
and its escaping rules stay reviewable alongside the renderers that depend on
them. Two rules exist because breaking them corrupts ordinary prose:

Backslash handling follows CommonMark — only ASCII punctuation is escapable, and
a backslash before anything else is a literal character. Consuming it
unconditionally turns `C:\Data\config` into `C:Dataconfig` and `\d+` into `d+`.
Text the parser does not recognize must survive byte for byte. Formulas follow the
desktop's rules, which keep prices as text; one that is not closed or cannot be
read stays as written. `transcript_formula.dart` draws them with the package's
glyphs and lays their source, unseen, behind them, since that is what selecting and
copying read. A browser would load every font of the app before its first frame, so
the web build lists these apart (`FormulaFonts.json`) and they load with the first
formula. Inline scanning is also length-bounded, because unbounded rescans of pathological input are
quadratic.

Lists carry a depth per item. Nesting is read from two columns past the parent's
marker, because agents indent children of `1.` by two spaces as often as three.
Links sit in widget spans, which Flutter already scales, so their own text must
not apply the text scale again. They carry an icon instead of an underline: each
fallback font places its own underline, which breaks up a mixed-script link.

Web links allow only `http` and `https` and use the external URL launcher.
Explicit local Markdown targets and path-like inline code (including table cells)
use the session's workspace file resolver. Local `file:` URLs are decoded as broker
host paths; they never open files on the viewing device. Other URI schemes remain
plain text. Workspace links follow the same browsing capability gate as tool paths.

Resolution first stats the exact path, then checks matching structured paths from
that session's tool history and delivered-file metadata. If neither resolves, an
on-demand broker filename search looks for an exact basename or path suffix. One
complete match opens directly; ambiguous or partial results show a chooser. The
selected-text menu's **Find file in workspace** action and Ctrl/Cmd-click of a
selection, or of a file name in any text, use this same flow; an address opens in the
browser (`transcript_place.dart`). Ordinary prose is not automatically scanned.

An absolute or `~` path outside the workspace opens the same way. The broker answers
with the file's absolute path, and only then is a path absolute; the client then
asks for no folder around it. `features.httpFilesOutsideWorkspace` in the broker's
health says whether the broker does this.

The read-only search API shares the existing file permissions and workspace gate.
It rejects traversal, skips symlinks and common dependency/cache directories, and
bounds entries, depth, elapsed time and matches. The UI reports partial results
instead of assuming they are complete. Files open beside the transcript on wide
landscape screens and in the same session shell on smaller screens. Legacy file
URLs resolve into that shell. There the files button in the session's header counts the open
documents and opens a list of them, which also orders, pins and closes them; Back
in the header returns to the chat. Pins and explicit reader modes are
stored per broker source and session; source/rendered scroll positions remain
local to the running app. Supported documents default to Rendered; source-line
links select Source.

Markdown, HTML, CSV/TSV, JSON, JSON lines and notebooks have a Rendered face. The
last three come from `_structured` in `file_viewer_pane.dart`, because the file's
content decides: JSON that is cut off or not valid stays text. The faces show what
the file holds and run nothing. Cell and JSON values are shown as they are written,
never through a decoded number. Search always works on Source, unwrapped, where a
line has a known place. A quote from a file goes through
`sessionQuoteTargetsProvider`, since the viewer is outside the part of the page
that holds the message.

The session and file tab strips are 40 dp high, 46 dp on narrow windows, and lie on
the sidebar's plane; the open tab stands out from it. Compact session tabs retain
40 dp touch targets. Two or more take at most 42% of the width each, so a long title
leaves room for the next tab. Both strips scroll sideways with a mouse wheel. A mouse drags a tab
at once. A finger lifts it after 0.3 seconds, and moving it then changes the order;
0.9 seconds without moving open the menu of a session's tab. The right
panel’s **Close all** applies to the current session’s files, artifacts,
Files, Status and Changes tabs. A single **Undo** restores the tabs, their order,
pins and reader modes.

### Changes

**Changes** in the session menu lists every file the loaded messages changed,
once per file, with its added and removed lines; one turn can be chosen alone.
An open file keeps its name at the top while its lines scroll. On a phone it is
a view of its own, on wide screens a tab beside the chat. It reads the messages
the client already holds and asks the server only for a body the broker stored
separately, when that file is opened. While tool calls are hidden the client
keeps no bodies, so the view offers to show them. **Show in chat** leads to the
step, or to the prompt it answered where steps are hidden.

From 900 dp, with wrapping on, this view and rendered patch files set removed
lines beside the added ones that follow them (`pairDiffLines`). A change inside
the chat stays one column.

### Rows between messages

Everything between a prompt and a reply is drawn as one kind of row: an icon for
its kind, a title in plain words, one clipped gray line under it, and at the end
only a fact worth a glance (Running, Failed, lines changed, or a duration of
three seconds or more). Tapping a row opens the rest below it. Tool calls,
thinking, delivered files, errors, notices, events and settled requests all use
it. Prompts and replies are text to read, and a request still waiting for an
answer keeps its card, because it has controls.

The title says what was done, not which tool did it:

- A command shows the agent's own description of it over the command. Without a
  description the command is the title, without a leading `cd`.
- File reads, edits, searches and web pages are worded by the app in the reader's
  language, from the typed semantic or the call's arguments.
- Any other tool shows its name and main argument over the server it belongs to.
  An opened call lists what was asked, and draws the answer by its shape: a list
  of records as a table, JSON in color, long text formatted.
- A tool call of the display class `script` (Codex `exec`) only runs other calls,
  which sit between its call and its result. Its row is left out when one of them
  has a row, unless the script failed.

Two or more finished calls in a row fold into one line that counts them and names
their kinds, such as "3 steps · Commands · Files", with the thinking between them. Opening the line
puts the same rows under it. A failed or stopped call, a message to another
session and the call still running at the end of a turn always keep their own
row. Folding is display policy over a turn whose history pages were already
joined, so a page boundary never splits a line. A closed line on screen counts
as showing all of its messages: the history window keeps their pages, as it does
for any row the reader can see.

A settled request is a row that says how it ended, and opens to its card. A
delivered file opens from its row, with Download beside it.

## Saved conversations

The app's database holds the last messages of a conversation, which opening it
shows first. On phones whole conversations are in a second database,
`cosyncing_conversations`, in the platform's cache folder: they can be read
again from the server, so they stay out of device backups and the system may
remove them. A change of their shape starts that database anew. Browsers have
no such database. Most would hold all of it in memory, and the app does not
load there without its server.

`ConversationSavingHost` saves one conversation at a time while the app is in
front: the one on screen, then open tabs, pinned sessions and those of the last
seven days. Subagents and one-off runs are left out unless they are open or
pinned. It opens a read-only connection and rests between pages for as long as
the last one took. It needs Wi-Fi or a cable, and for all but the conversation
on screen also power, unless the setting says otherwise.

A saved page is kept under the server's positions at both of its ends (see
[history paging](history-paging.md)). A position is bound to the content before
it, so the saved pages stay right while messages are added, and a rewritten
history refuses the position: the conversation is then read again. New messages
are asked for from the newer end, older ones from the older end, so an
interrupted save goes on where it stopped. The newest page is read again while
it is short or a tool in it was still running. Tool results over 256 KiB are
shortened. The server needs contract revision 28.

With a connection, older messages come from the server. Without one they come
from the saved pages, also when the list on screen begins in the middle of one.
Pages belong to one server at one address. They go with the server, with
**Clear all local session cache**, or, when the room is full, with the
conversations opened longest ago.

The search of the session list also looks through the prompts and replies of the
saved conversations, those used last first, and says how many it looked through.
A hit opens its conversation, which first settles on what it shows. Connected,
the server is then asked for the page with that message, so a message that is
gone since is not shown. Without a connection the saved page is used. Either
joins the transcript as a page of its own, with a gap to the loaded messages.

## Interactive HTML previews

Complete self-contained HTML opens in Rendered by default; remembered Source
choices and source-line links still win. Inline scripts, event handlers, canvas,
embedded data assets and bundled libraries work without a new control or prompt.
Truncated reads remain in Source with the existing truncation notice. CDN assets,
network APIs, relative workspace resources, storage other than `localStorage`
and dynamic evaluation are outside this contract.

Each revision is prepared once into a trusted HTML envelope. Its CSP precedes
all artifact bytes, which are attribute-escaped into a sandboxed `srcdoc` child.
The child inherits policy before parsing, and its own CSP can only restrict it
further. The containing document's `frame-src 'none'` blocks child navigation;
the child's subresource policy alone would not do this. `allow-scripts` is the
only sandbox grant: no same-origin access, forms, popups, downloads, app storage,
broker credentials or privileged JavaScript channel. XHTML inputs use HTML
parsing, including external wrappers saved with an `.html` suffix. The older
restrictive policy remains separate and is not relaxed globally.

The opaque-origin child cannot use the browser's `localStorage`, so embedded
panes give each document a host-backed one. A shim, placed after any doctype
so standards mode is kept and before any artifact byte, is seeded with the
document's saved snapshot and posts each change to the trusted wrapper. The
wrapper relays only its own child's tagged messages: on web to the app window,
which accepts them only from the frame it created; natively through one
JavaScript channel whose only effect is replacing that document's snapshot.
The host chooses the document key (broker scope plus the file or artifact pane
identity); the page supplies only data, bounded by a 512 Ki code-unit quota
that throws `QuotaExceededError` like a browser. Snapshots are kept on the
device in the settings table, 64 documents per broker scope, least recently
written first out, and are purged with their broker profile. External browser
handoffs keep their browser's own behavior.

One platform view per visible pane owns the wrapper. Transcript updates,
resizing within the same layout, theme changes and focus changes retain the
visible document; a content revision replaces it. TickerMode, route visibility,
browser visibility and app background lifecycle destroy inactive documents.
Selected-file hosts already dispose unselected files; retained session hosts
supply TickerMode. Crossing compact/wide hosts can recreate the document. Closing,
switching to Source, switching sessions/brokers or reopening resets HTML state
the page did not save in `localStorage`; no arbitrary JavaScript persistence or
hidden renderer pool is provided.
Generation guards prevent late native setup or cleanup from changing a successor.

Web removes its owned iframe subtree without removing Flutter's container.
Android, iOS and macOS reuse `webview_flutter`, remove the sandbox child through
the trusted outer document, disable scripts and blank the retiring controller.
Native navigation delegates reject top-level navigation; subframe enforcement
remains the wrapper policy (Android does not forward every subframe callback).
Linux and Windows retain Source plus explicit browser opening; cached HTML
handoffs use the same bounded, isolated wrapper and fail closed if preparation
fails. External tabs
belong to the browser and are outside the app's lifecycle control. Physical
native measurements are required for native CPU, memory or battery claims.

This policy restricts document/resource requests, not every browser networking
API. Chromium 151 still permits WebRTC setup from an opaque sandbox and ignores
the proposed CSP `webrtc` directive. Do not describe the preview as a universal
network firewall; a strict no-network security guarantee remains unresolved on
that engine. No permissive network source grants are added for compatibility.

## Session telemetry

Token counts and context-usage metadata stream once per turn but are only ever
read as a current value. They coalesce into a latest-value projection and never
render as transcript rows — one row per turn buries the conversation under
telemetry. The retained PoC statusline established the same rule.

Percent semantics are a trap worth stating explicitly, because getting them
wrong once inflated readings by 100x. A reported `percent` may arrive as a 0-1
fraction or a 0-100 value, so it needs a heuristic. A `ratio` is always 0-1. A
percentage computed from used and max is *already* a percentage. Applying the
fraction heuristic to either of the latter two double-counts.

## Workspace layout

The sidebar/page split is user-draggable, persisted, clamped to a sane range,
and snap-collapses below a threshold rather than degrading into an unusable
sliver. The sidebar starts open on first use and restores the saved choice.
Its header row is as tall as the session strip beside it, so the two read as
one plane. The chat, a file and every other page lie on it as sheets
(`WorkspaceSheet`). The server this client shows and Settings share the footer row.

The sessions stand in one place or in two (`OpenSessionsSplit`, `_SessionPlaces`).
Each place has its own tabs and shows a session or the overview; a session is a tab
of one place only. `splitWayFor` decides how two stand: side by side from 800
logical pixels, or in a wide or low window from 648, else one above the other. Each
gets at least 320 by 280. Where that does not fit, the place used last is shown, and a button
shows the other. An open keyboard takes room but never turns the two around. The
place used last takes keystrokes, shortcuts, Back and sessions from the list;
`activeKey` is its session. Both sessions count as visible, so notifications,
completed answers, attaching and saving treat them alike. All pages stay in one
`RetainedSessionPages` over both places, which keeps drafts, scroll position and
connection when a session moves. Files open over the chat of their session while
two are shown. A place whose last tab closes leaves its room to the other. The
split is kept per server in the settings table, beside the open tabs.

A collapsed desktop sidebar keeps a narrow icon rail with Notifications and
Settings. The overview remains reachable from the session strip. Closing the
last tab returns to the overview; closing all tabs offers source-scoped Undo.
These actions only change the working set and never stop or delete sessions.
Drafts cross the existing durability barrier before a tab closes. System Back
dismisses a sheet or drawer first. A document opened from Files returns to the
Files list. Status, Files, Changes, Terminal, Debug and other document
previews return to chat. An expanded side pane collapses before chat returns to Overview. The
session tab and draft remain open. On Windows, macOS and Linux, mouse Back
uses the same navigation path, and Forward restores a view left by mouse Back
while the server, session and destination still match. Android already turns
a mouse's Back button into system Back. Browsers own their history.
From Notifications, Settings, or Connection,
Back and Close return to the destination each was opened from, stepping out of
a Settings page to Settings first, and to Sessions when there is no such
destination, as after a deep link. Only Sessions hands Back to the platform.

The overview reads current counts from the complete roster, independent of the
sidebar's activity-window filter. Unread completion notifications use the
existing inbox read semantics; they are not a separate persistent review queue.
The same source-qualified run/goal completion events add a red trailing tab cue
and supplement the roster's existing local completion marker.
Daily tokens and estimated activity come from the source-bound usage service,
with unavailable and partial disclosures; the usage report, not the overview,
explains how activity is estimated. They never use session lifetime tokens or
context-window occupancy as today's usage. For all servers the client adds up
their reports (`combined_usage.dart`). Each server counts its own hours and days.
Readings that agree in every ended hour or day come from one Tokdash and count
once. What cannot be added, such as streaks and the cache rate, is left out, and
the page names the servers without a report.

Roster rows, session tabs and the overview's queue use original harness artwork
with the session's own status in its corner: a dot while it works, a question
mark when it needs input, and a dot of another color for finished work to
review. A running or waiting session shows that state even when an earlier answer
is unread. Idle rows carry no marker. A project shows the most urgent state of
its sessions on its folder. People choose the three colors, or none, under
Settings → Display. A child request changes its parent's disclosure treatment,
not its execution status. Cached identity never claims live activity. No status
moves: on the web every frame of a perpetual animation repaints on the main
thread.

A session or project name that does not fit scrolls to its end while the mouse
is over it, or when it is touched and held. The choices of a question wrap
instead, because touching one selects it.

The directory of a new session is chosen from a list below its field: the pinned
projects and those of the listed sessions first, then the folders of the server's
computer from `GET /api/folders`. The apps ask once for each folder and narrow the
names themselves. An older server has no such route, so only the projects appear.

Projects start collapsed. A project's folder shows a question mark while any
session in it needs input, the working dot while it is collapsed and one works,
and otherwise the dot for finished work to review, so the signal survives
collapsing it. A project's path is
its hover tooltip rather than a line of its own. Long-press or right-click (or
the context-menu key) opens its menu to rename it or start a session in it; on
a pointer device the `+` also appears on hover. Search opens every matching
project. Status, agent, and activity-time filters live in one menu beside the
search field, with several states and agents at once and the number of
conversations each would keep. They last until cleared, also when the drawer
that holds the roster closes. Only the rolling windows are saved: the last hour,
yesterday and own dates are a look at the roster, which asks the server for more
only while they need it. Ctrl/Cmd+Shift+F opens and focuses roster search. The `/` key
also works outside text fields. Ctrl/Cmd+K focuses the open session's composer.

## View scale

On web, Ctrl +/- and Ctrl+wheel must behave as browser-native zoom. Flutter
otherwise consumes the wheel event and the page never zooms, which reads as a
broken control rather than a deliberate one; a capture-phase listener in the web
entry point yields those events back to the browser. Iconography scales with the
application's UI scale — icons that stay fixed while text grows dominate the
layout at large scales and waste the space the scale control was used to reclaim.

## Routing

Route construction is centralized and treats tool and session identifiers as
opaque path segments. Every segment is encoded through URI construction before
it enters `go_router`; callers must not concatenate ids into route strings.
Deep links and programmatic navigation use the same helper so `/`, `#`, `?`,
`%`, spaces, and non-ASCII identifiers cannot change route structure.

## Broker connection gate

A broker may require a credential. The client classifies the active broker as
connected, unreachable, or unauthorized. These three stay distinct because each
needs different handling: conflating an unreachable broker with a rejected
credential teaches users to re-enter a secret that was never the problem.

Classification comes from an authenticated probe. `/api/health` is served
without authentication and therefore cannot observe a rejection, so the gate
probes `/api/broker/health`, which sits in the broker's default-deny set. Only
an HTTP 401 means unauthorized; any other failure, including a refused
connection carrying no status code, is unreachable. An absent credential is not
itself a failure, because a broker with no token configured answers
authenticated routes anonymously and is correctly reported as connected.

An unauthorized result blocks the application. The barrier is installed in the
router builder so it covers every route without the router knowing about it,
and it names whether no credential is stored or a stored one was refused.
Unresolved probes and unreachable brokers deliberately fall through instead of
blocking: blocking on an unresolved probe would flash a barrier over every cold
start, and blocking on transport failure would let one dropped connection
replace the whole interface.

Pairing is the preferred recovery, because a paired peer credential is
per-device and individually revocable while the shared broker token is a
master secret that can only be rotated. Raw-token entry remains available as
a bootstrap path. Credential fields are wrapped in an autofill group so a
password manager can offer to store the secret. Support for this on Flutter
web is partial and unverified. The token form appears only when authentication
is required. Removing a saved server removes its local access. A server owner
can also revoke a paired device.

### Multiple addresses for one server

A broker signs only for its advertised origins: its local URL, each origin an
owner named in a pairing offer that a device accepted, and those listed under
**Servers → server name → Advertised addresses and browser origins**.
Advertising an address does not configure a tunnel or grant browser access.
Use **Add server → Enter a server address** for the second address. The
client checks an origin-bound proof before sending saved credentials. For
an address-only connection with no trusted identity yet, keep that server
selected and compare the identity shown for both addresses before accepting.
The new address must pass authenticated HTTP and WebSocket checks for the
same account or paired device.

`SavedServerGrouping` keeps one saved server per server. It runs at launch,
after pairing, when Servers comes on screen, and when a server's page closes.
Profiles that share a direct address are joined; when a different server now
signs there, the older profile gives the address up. Profiles pinned to one
identity key at different addresses are joined when one of them signs for that
key now and each other one does too or was verified for it earlier. A profile
fixed to one address needs that address to sign now, because the fixed choice
goes on applying after the join.
The surviving access is one the server just accepted: the owner token, else the
newest pairing. If a better access cannot be judged, nothing changes until a
later run. Local data moves with the profile, conflicting drafts stay
recoverable, and undelivered sends from the absorbed profile wait for review. A
credential reaches only an address already trusted for it or one that just
proved its pinned key. Proxied addresses use the reviewed merge action in
address settings.

Automatic mode accepts the first ready connection and compares median
application response times. A challenger needs two wins by at least 10 ms
and 25%, from rounds at least 15 seconds apart, with a 30-second cooldown
between speed-based switches. An explicit Test all counts at once. A failed
connection can use the fastest recently verified alternate immediately.
Fixed mode and per-address proxies continue to apply.

## Design system

Feature code uses semantic tokens from `apps/client/lib/src/design` and shared components.
The app ships one theme, with a light and a dark palette in `app_palette.dart`.
Platform adapters stay outside the design layer.

Lato is the only bundled text font. `app_fonts.dart` names the CJK and monospace
families of each platform; without a name, the platform picks one per glyph.
The web renderer cannot use system fonts, so none of those names apply there.

Appearance mode is System (the default), Light or Dark. The platform's own
chrome follows the resolved mode, including a forced one: the app root sets the
status bar icon brightness (Android, iOS), and on Windows it asks the runner to
draw the title bar dark or light (`setDarkFrame` on the window channel). The
Android navigation bar, the macOS title bar and the browser's address-bar tint
still follow the system setting.

## Interaction rules

- Use capabilities and typed message families to choose controls and renderers.
- Keep permission, question, stop, retry, upload, and artifact actions in the
  controller layer.
- Preserve keyboard, pointer, touch, and screen-reader operation.
- Store credentials only through platform secure storage.
- Keep generated previews, traces, screenshots, and build output untracked.

Changes to wire behavior must follow [contract synchronization](../protocol/contract-sync.md).
Adapter support claims and evidence live in the [adapter support matrix](../protocol/adapter-support.md).

## Selection and transcript preferences

Text selected in the transcript, including expanded tool output, can be quoted:
**Quote** in the selection menu adds it to the end of the draft as a Markdown
quote and puts the caret under it. It only drafts, so it works while observing.
Copied and quoted text keeps the line breaks between paragraphs, list items and
messages.

Copied and quoted text is the Markdown behind what is selected, so a link keeps
its address. A block, list item or table selected whole is copied as it was
written. A partly selected one is written again from its runs: its marks stay in
pairs, and a table keeps its columns. A selection inside one place is only its
words: part of a link's label, inline code, the code of one block, or the text of
one heading or list item. If the drawn text and the selection Flutter reports do
not match, the drawn text is copied. Read aloud and "Find file in workspace" use
the drawn text. The file view of rendered Markdown copies the same way. The code
is in `renderers/transcript_markdown_copy.dart` and the selection delegates in
`transcript/session_quote.dart`.

The shared adaptive picker anchors its popup to the triggering control on all
screen sizes. Settings use a quiet label/value row on phones, and a value
button on desktop. Popup width follows the trigger; a bounded list scrolls,
flipping above when needed. Popups have no decorative perimeter border.
The popup follows its control when the page moves, and the on-screen keyboard
never closes it: the keyboard only ends the visible area, so search raises the
keyboard and the popup sits above it. A window resize or text scale change
still closes it.
The new-session agent picker shows harness logos and omits search.

Display settings separate tool-call visibility, tool detail expansion and
assistant-message filtering. A device default controls visibility unless a
session explicitly selects Show or Hide. Use default removes that override.
On phones, the session menu exposes one Hide tool calls checkbox showing the
effective value; changing it saves a session override. Wider layouts retain
the explicit default/show/hide selector. The global reset restores inheritance.
Overrides include broker-source identity and survive closing tabs and cache
cleanup. Reset session overrides offers Undo. Required input, delivered files,
errors and notices remain available when routine tool calls are hidden.

Compact session navigation uses Chat and Files icons at phone widths, with
accessible labels and tooltips. Open documents stay between those controls.
While an inline question editor owns the software keyboard, the main composer
is hidden without discarding its draft; normal prompt entry retains keyboard
avoidance.

An open question takes the keyboard when no editor or control holds it. Digits
1–9 pick an option instead of switching sessions, Enter sends a complete
answer, and Tab reaches each control. It never takes focus from the composer.
In a typed answer, digits and Enter are text and Ctrl/Cmd+Enter sends.

Updates is reached through General settings. Availability checks show status
text, while real downloads and installations retain their progress indicators.
App and server actions name their scope and open a confirmation sheet with
versions and interruption details. Current servers have plain status rows.
One refresh in the app bar checks this app and every saved server. Servers
with an update are listed first. One eligible server has a direct review
button. Multiple eligible servers share a selection, Select all and a single
review placed directly under them. An interrupted operation stays above the
controls and the last completed operation follows the list. Each server's
history names the release, when it finished and whether it succeeded, failed,
was cancelled or needs attention.

Standard device pairings and owner tokens can both review and install
server updates. This includes existing pairings. The broker checks the
device’s drive role and pairing generation through installer handoff.
Revoking a pairing stops pending installs. A new pairing with the same
device ID cannot take over a previous review. Read-only access, installer
support, signed releases and interruption checks still apply.

An older broker refuses a paired update during review, and Updates says so.
Run `cosy update` on the server once. After that upgrade the same pairing can
perform later updates. A device that started an update on an older broker can
still follow its job after the new build restarts. That review can be read,
but it cannot be applied or cancelled. Other refusals say that the device has no
permission, or that its pairing changed after the review.
