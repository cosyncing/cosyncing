# Changelog

This file records notable product and contributor-facing changes. Internal
implementation logs and physical evidence are maintained separately and are
not copied here.

The signed JavaScript broker and downloadable clients are separate release
channels. They can share a product version, but each channel retains its own
publication and acceptance controls. Artifact-specific notes and downloads are
available from [GitHub Releases](https://github.com/cosyncing/cosyncing/releases).

## Unreleased

### Changed

- The desktop app keeps a session connected for a minute after you switch away. Coming
  back shows it at once, with its message box. A session that takes longer to load keeps
  the box too: you can start writing, and sending waits until the session is current.
- The phone app opens sessions with fewer trips to the server, which counts most when the
  server is reached through a relay. It no longer asks for the server's version first,
  and a session starts on the connection that the session list already holds open. With
  270 ms per trip, the connection is up after 0.6 seconds instead of 1.7 to 1.9, and
  after 1.1 instead of 2.0 when nothing was open.
- The desktop app opens sessions faster when the server is far away. It keeps
  connections open between requests and starts a session on one of them, and it
  renews the check of a server with several addresses before that runs out. With 270 ms
  per trip, the connection is up after 0.6 seconds instead of 1.1 to 1.7, or 3.2 when
  that check was due.
- Finished background agents and commands show when they ended, next to how long they
  ran, and the day as well when that was not today. Point at the time, or hold it on the
  phone, for the start and the end in full. The desktop app adds the day under replies
  too. Claude workflows and the subagents of Codex, OpenCode, Kimi and dsh need the new
  server for this; their cards that you had cleared come back once.
- Session lists say "3h ago" instead of "3h", which looked like a run time.

### Fixed

- In the desktop app a message could stand twice: once as it should, and once more at the
  end as **Sending…**. That happened when the connection was lost, or the session was
  left, before the message itself came back.
- Files sent to a Claude session that runs in a terminal were lost without a word, and a
  file sent without text stood in the app as an empty queued message. They now reach
  Claude as in every other session. A message that could not be handed over is no longer
  reported as sent.
- A message you send to a synced Claude session while it works now stands in the
  conversation as your own message, where Claude took it in. It was a small row among
  the tool steps, easy to miss. This needs the new server.
- Files sent with a message show as small chips with their names, also while the message
  waits. The phone app showed the text that lists their paths, or an empty bubble for a
  message with only files. The desktop app showed that text for Claude and Codex.
- **Updates** kept showing the error of an old attempt after the update had been made
  some other way, for example with `cosy update`, and offered no new one until you
  cancelled it. The attempt now ends by itself once the server or app runs that
  version, and is forgotten once it runs a newer one.
- In the phone app, the one-time card that offers notifications no longer stands on
  black, and it makes way while you type instead of leaving a gap under the message
  box.
- Filtering the session list in the desktop app no longer opens the subagents of every
  session. As without a filter, a list opens for subagents at work, or when you type the
  name of one. **Last active** offers the last 24 hours in place of today and yesterday.

## 0.19.0 — 2027-01-02

### Changed

- On a phone, every small menu is now a sheet from the bottom with symbols and rows
  for a thumb: the session's **⋯**, a held tab, session or project, the message box,
  a server's addresses and the rest. A session's sheet also changes the view, shows
  how full the context is, renames and pins, and its details are one tap further.
  Menus in wide windows and under a mouse stay where the pointer is.
- On a phone, the list of open files shows each file with its folder, a pin and a
  cross. **Close all** leaves pinned files open. The **⋯** behind the tabs is gone:
  what it offered is in the sheet of a tab and of the session.
- In the phone and browser apps, agents and commands in the background, goals and
  task lists no longer take a bar above the conversation. They are small buttons right
  above the message box, one for each kind and only while there is something, as in
  the desktop app. A tap lists them with their figures and times; an agent's own
  session is one tap further. What waits for your answer is shown in full.
- The two bars above a session take less room on a phone, and the lower one slides
  away while you read down. A small pull the other way brings it back.
- On an Android phone, **Settings › Appearance › Full screen** hides the clock, the
  battery and the phone's buttons; swipe from an edge to see them. Beside a camera
  hole stands the bar of the session, so that strip is not lost. Off at first.
- The files of a session are a plain list: a tap opens one, holding it offers
  Download and Open with, and the magnifying glass finds a name in the folder. On a
  phone an open file has one bar instead of three. What kind of file it is, how large
  it is and where it lies stand in its ⋯ menu.
- The last old drop-down lists (connection mode, proxy and address forms, joining two
  servers, storage pages) look like the ones in Settings, every sheet has the same
  frame, and page titles and their bars are smaller.

### Fixed

- With many Codex sessions on a computer, opening any session could take many seconds
  or time out. While a Codex terminal was open, the server worked out every Codex
  session again every 2.5 seconds, although nothing had changed, and answered nobody
  meanwhile: with 5,400 sessions for more than a second each time. An unchanged
  terminal no longer causes that, and the work itself reads far less and lets other
  requests through.
- Opening a session again in the middle of a long turn could show things in the wrong
  order. A message of yours could stand below the agent's later work, when the
  connection had dropped before it was confirmed in the conversation. Texts the agent
  had written earlier in the same turn could also come a second time behind its newest
  steps. Both now keep their place; what lies further back loads as you scroll up.
- On a Mac, the desktop app asks for your login password one last time after the
  update to this version. Later updates keep your sign-ins without a question, and a
  new installation never asks. Going back to 0.18.0 or earlier means signing in again.
- On Windows, a desktop app that ended abruptly within seconds of its very first
  sign-in could not read that sign-in any more. The first sign-in now waits until its
  key is on disk, which takes up to ten seconds, once.
- The phone and browser apps said "Can't reach" about a server that had been out of
  reach for a moment only, for instance while a phone's network was still waking up,
  and kept saying so until you tapped **Retry**. They now ask again by themselves, and
  a network change during the check no longer counts as a failure.
- Session counts follow the filters. The number below the server's name in the phone
  and browser apps counts the sessions in the list instead of everything the server
  knows, subagents included. In the filter menus, also on the desktop, the number
  of a state counts the chosen agents only, and the other way round.

## 0.18.0 — 2027-01-01

### Added

- Two sessions at once in the phone and browser apps: side by side on a tablet, an
  unfolded phone or a computer, one above the other on a phone. Hold or right-click
  a tab or a session in the list and choose **Open beside** or **Open below**, or pull
  a tab to an edge. Each side has its own tabs, the line between them can be moved,
  and both are back after a restart. While an open keyboard leaves room for one only,
  you see the one you write in.
- In the phone and browser apps, more kinds of file have code colors, among them
  Haskell, Elixir, Julia, Zig, Nix, Solidity, Verilog, shaders, CMake, batch files,
  LaTeX and templates.
- The session filters of the phone and browser apps take several states and
  several agents at once and say how many sessions each has. Besides the last days
  they offer the last hour, yesterday, and dates of your own. They stay on when a
  session opens from the phone's drawer.
- **Changes** in a session's menu, in the phone and browser apps, lists all files the
  conversation changed with their added and removed lines. Open them one by one or
  all together, for the whole conversation or one of your messages, and go from a
  change to its place in the chat. With enough room, old and new lines stand side
  by side, also in patch files.
- The file viewer of the phone and browser apps shows CSV and TSV files as a table
  you can sort by a tap on a column, JSON as a tree that opens and closes, and
  Jupyter notebooks with their text, code and outputs. **Source** still shows the
  file as it is.
- Formulas written in LaTeX are drawn in messages and Markdown files of the phone and
  browser apps: `$…$`, `$$…$$` and blocks marked `math`. Copying one gives its
  source. Prices with a dollar sign stay text.
- With Ctrl or Cmd held, a click in the browser app opens an address or file name in
  any text of a conversation, also in command output.
- The file viewer of the phone and browser apps has a search. Lines you select there
  can be quoted in your message together with the file's name and their numbers, and
  copied lines keep their line breaks.
- Settings in the phone and browser apps has a search. It finds a setting by its
  name or explanation and opens its page at that place.
- Files anywhere on the server's computer open from a conversation by their path, in
  all apps, also through links. Folders and the search stay in the project. The
  server's own folder with its keys stays closed. Devices with file access can then
  read what the server's account can read; `features.httpFilesOutsideWorkspace: false`
  in `~/.cosyncing/config.json` turns this off.
- The directory of a new session is chosen from a list, in all apps: your projects
  first, then the folders of the server's computer, one after the other. The field
  shows the whole path and says when a folder does not exist. With a keyboard, Tab
  completes a name.
- The phone app keeps whole conversations on the device, so they can be read to the
  beginning without a connection, also those you never opened there: open tabs,
  pinned sessions and those of the last seven days. It fetches them on Wi-Fi while
  the phone charges, and never over mobile data. Settings → Storage chooses when, how
  much room they may take, and clears them. Files and pictures are not kept.
- The search of the phone app's session list also looks into these conversations, of
  one server or all, and opens one at the message it found. It works without a
  connection.
- Usage overview in the phone and browser apps can add up all your servers, with
  agents, models, projects, days and share cards for every period. It names servers
  that gave no report. Two that read the same usage, such as Windows and its WSL,
  count once, also in Overview.

### Changed

- A new look for the phone and browser apps, close to the desktop app's. The chat,
  files and pages lie as sheets with round corners on a grey plane that holds the
  sessions and tabs. Sessions show when they were last active at the right. Steps of
  an agent are small grey lines, and only a failure is red. The header of a session
  says its state in words and has buttons for search, changes and files. The message
  box has an edge and buttons of its own for attaching, sending later and commands.
- On a phone, open files no longer take a line of their own. The files button counts
  them and opens their list.
- In the phone and browser apps, the state of a session is a small mark on the
  agent's logo, so titles get the whole row: a dot while it works, a dot of another
  color for a finished answer you have not read, and a question mark when it needs
  you. Settings → Display has eight colors for each, or none.
- In the phone and browser apps, long lines in a file change continue below
  instead of running off the side. **Wrap lines** beside Copy puts them back on one
  line, and the app remembers the choice. It works for patches in the file viewer
  too.
- While a session opens, the phone and browser apps say which server they are
  waiting for, and after a few seconds that it is slow to answer.
- On a phone, hold a tab briefly and move it to change the order. Hold it longer
  for its menu, also to rename the session. Long titles leave room for the next tab.
- The filters of the desktop app no longer offer the last 30 days. Choose dates for
  a time further back.

### Fixed

- In the desktop app, the scroll bar of a conversation moves evenly while you
  scroll. Folded steps made it leap, and long answers made it crawl.
- In the desktop app, the arrow of a session closes its list of subagents while
  they work too, also under Pinned.
- In the desktop app, a message you sent just before leaving the session no longer
  waits in the message box as if it was unsent. If it did not arrive, it stays there.
- In the phone and browser apps, the bar beside a conversation moves evenly while you
  scroll and keeps its length. Long answers made it crawl, short steps made it leap.
- In the phone and browser apps, a new text size or width of a conversation keeps the
  message you are reading in place. Far up in a long one it could jump to another.
- In the phone and browser apps, a fast drag with the mouse up into a message also
  selects and copies the paragraphs and lists it jumped over.
- In the phone and browser apps, the hourly chart on Overview no longer disappears
  when one server is in another time zone. That server is named below the chart
  with its total.
- The hours below the chart "When you work" in Usage overview stand under their bars.
- In the phone and browser apps, paths such as `src/*.ts` keep their asterisks in messages.

## 0.17.0 — 2026-12-31

### Added

- **A new desktop app for Windows, Mac and Linux.** It replaces the previous
  desktop app in the downloads, in the one-line installers and with `cosy update`.
  On Windows and Linux your servers, sign-ins, settings and drafts come over at the
  first start. On a Mac choose **Continue from the previous app**, because macOS
  asks before it hands over a sign-in. The phone and browser apps stay as they are.
- Work in tabs and in up to four panes side by side. Drag a session or tab to the
  edge of a pane, or move it to a window of its own on another monitor. Your
  windows, panes and drafts are back after a restart.
- Conversations are saved whole in the background, so opening one, scrolling back
  and searching do not wait for the server. Use ↑ and ↓ beside a conversation, or
  Alt+Up and Alt+Down, to go from one of your messages to the next.
- Read files beside the conversation: a file tree, tabs, code colors, search,
  Markdown with pictures and formulas, tables, JSON, notebooks and PDFs. File names
  and web addresses in a conversation are links. Review changes side by side.
- The state of a session is a dot on its agent's logo: blue while it works, orange
  when it is ready to review, red with a question mark when it needs you. Choose the
  colors, or none, in Settings.
- Background agents, commands, goals and task lists stay on one line above the
  message box. Click one to follow its output, or to stop or clear it.
- Overview and usage show all your servers together: today by the hour, usage by
  agent, model and project, limits and what needs you. Usage that two servers read
  from the same place counts once.
- Pin projects and sessions above the list. Pins are kept on the server, so the
  desktop, phone and browser apps show the same ones.
- Windows has a Setup program as well. It can also set up a server on the computer.
- **Settings › Updates** shows whether this app is current and how to update it.
  The app also tells you once when a new version is out.
- In the phone and browser apps, Overview's **All servers** shows usage limits
  across saved servers. Shared accounts appear once, with the latest reading.

### Changed

- Downloads and one-line installers for Windows, Mac and Linux contain the new
  desktop app. File names stay the same, and the previous app's data stays on your
  computer.
- The phone and browser apps start reading saved messages while connecting, reuse
  HTTP connections across sessions on the same route, and batch saves during
  streaming replies. The phone app compresses large saved conversations in the
  background when this saves space.
- Paged conversations in the phone and browser apps lay out the newest rows first.
  Fast scrolling loads history earlier, and a slow page of collapsed steps can load
  the next page when there is still no room to scroll.
- In the phone and browser apps, typing a message no longer redraws the
  conversation. Sessions you are not looking at no longer lay out new messages
  until you return to them.
- Long turns of tool calls do less work for each step there and save in batches.
  A code block that is still being written colors only its new lines.

### Fixed

- The one-line installer for Mac and Linux works where OpenSSL 1.1 comes first,
  as on Ubuntu 20.04, Debian 11 or with an older Homebrew. It refused the release
  there with "release manifest signature verification failed".
- The message box no longer goes back to an older draft, or to a prompt
  that was already sent, after returning to a session, closing its tab,
  updating the app or switching between browser tabs. A draft from another
  device no longer replaces words typed after it, and **Keep what I typed**
  keeps the text as it is when you choose it.
- In a synced Claude Code session, a message sent while Claude is working
  now moves from **Queued** to the place where Claude read it, and is still
  there after a reload. Repeating the same message no longer mixes up which
  one is still waiting. This needs the updated server.
- Scrolling back in the phone and browser apps is steadier:
  - One loading indicator, in the place where messages are loading. Before the
    server has sent its history, scrolling waits for it.
  - A gap in a conversation fills next to you in the direction you scroll.
    Scrolling away from a gap no longer loads it.
  - Pages of collapsed steps keep loading until there is a screen of messages to
    read, so scrolling up no longer stops after each page.
  - Earlier messages stay on screen when a new message arrives at the end of a
    conversation with collapsed steps.
  - When the server sends the same history again, the conversation stays where
    you are reading and your scroll gesture continues.
- If you saved the same server under both its local address and its Tailscale
  Serve address, the app now joins them into one entry automatically. This needs
  the updated server.
- Usage and quota now follow Tokdash when its port changes. Windows and WSL
  can each show their own figures without a manual port setting. This needs the
  updated server.

## 0.16.6 — 2026-12-29

### Changed

- Long Codex sessions can page through up to 1 GiB of combined history
  and 200,000 indexed rows when the index fits in memory. Repeated command
  details now load from disk as you scroll.
- Reopening an unchanged Codex session skips a transcript scan. Long
  conversations with queued messages do less work to identify senders.
  The first page can appear while current goal information is still loading.
- Live updates keep visible transcript pages within the existing memory
  allowance. Use **Load messages** to fill a gap without scrolling again.
- The desktop session bar and Overview button now match the 32 dp file
  tab bar, giving conversations 20 dp more vertical space.
- **This server** and **All servers** use bold text for the active scope.
  Inputs, chips, menus and panels use fewer outlines.

### Fixed

- Retrying a Claude Code prompt keeps the previous error above its finish
  time. A queued prompt that starts the next turn follows the previous
  turn’s work, even when its delivery and the failure arrive out of order.

## 0.16.5 — 2026-12-28

### Changed

- The workspace uses fewer dividers and removes the line above session tabs.
  Overview keeps its icon and tooltip, leaving more room for session names.
- The right panel now has a **Close all** button with **Undo**. It closes
  only the current session’s side tabs, including Files and Status.

### Fixed

- A mouse wheel now scrolls overflowing right-panel tabs in both directions.

## 0.16.4 — 2026-12-28

### Fixed

- A message one Codex session sends to another with `codex queue` shows as
  "Message from" and the sender's name. Before, it looked like your own message.
- A rewound Codex conversation stays connected in an app that still holds the
  address of one of its later files. Before, the server ended that connection
  within seconds, and the transcript stopped updating.
- The Electron preview keeps slow history downloads connected while data
  arrives. Desktop and browser sidebars refresh the last seven days, reuse
  unchanged lists and render rows as you scroll. Search or choose **Show
  older sessions** to reach earlier sessions. **All servers** shows recent
  matches while older results load and reuses them across searches. Open
  tabs keep their titles after a reload.
- The Electron preview reconnects silent session streams on single, fixed
  and automatic addresses. A slow session refresh no longer interrupts
  healthy conversations or downloads.
- The desktop and mobile apps notice when a session's connection has died
  without closing, for example after sleep or a VPN restart, and reconnect.
  They check when you return to the app and about every 20 seconds.
  Before, the transcript stopped updating until you restarted the app.
- `cosy update` on Windows waits for a force-quit desktop app to finish closing.
  Before, it could update the server, report that the app's running state could
  not be determined, and leave the app on the old version.
- Settings › Updates no longer offers a separate download for the desktop app the
  installer placed with a server. It names `cosy update`, which updates that app.
  A server that is newer than the desktop app installed with it now says so.

## 0.16.3 — 2026-12-27

Version 0.16.2 was released for the apps only. This version brings its Claude Code
fix to the server. The apps have no other changes.

### Fixed

- The desktop preview switches away from silent addresses in automatic mode
  and keeps the working address on recheck. Open sessions keep reconnecting,
  preserve draft settings and focus, and resume Drive when the broker offers
  it. Enter adds a line on desktop. Use Ctrl+Enter or ⌘+Enter to send.

## 0.16.2 — 2026-12-27

Version 0.16.1 was tagged but not released. Its changes are in this version.

### Added

- The desktop preview supports verified alternate server addresses, automatic
  recovery, per-address proxy tunnels, Windows voice input and a reversible
  import of Flutter appearance preferences. The shared workspace adds typing
  and history timings and more translations in all five interface languages.

- An experimental React workspace for source contributors runs in a browser
  or Electron. It includes a command palette, conversation search, a turn
  diff view, desktop pairing, usage reports, saved layouts and separate
  session windows. Desktop downloads and the browser app served by
  installed brokers still use Flutter.

### Fixed

- Messages Claude Code queues for itself, such as the one that continues a task
  after a usage limit resets or a scheduled wakeup, no longer stay at the end of
  the conversation marked Queued. They settle where Claude took them and start
  their own run.
- With "Show background sessions" off, a Codex Guardian review or other
  subagent no longer appears in the session list when its parent session is
  older than the list's time range. Search still finds it.
- The desktop preview no longer drops a session as offline with "Invalid server
  event" when the server sends more than one large message.

## 0.16.0 — 2026-12-27

### Added

- Press Ctrl/Cmd+F or choose Find in session from Chat's ⋮ menu to search
  your messages and agent replies. If nothing matches locally, search looks
  through older messages automatically. Use ↑ and ↓ to select a match,
  Enter to jump and Esc to close. Ctrl/Cmd+Shift+F searches the session list.
- Select text in a conversation and choose Quote to put it in the message box as
  a quote, with the caret under it for your reply. It works for messages and for
  expanded tool output.

### Changed

- What an agent does between two messages takes far less room. Two or more
  finished calls in a row are one line, such as "Ran 2 commands, read 1 file",
  which opens to show each of them. A failed call is never folded away.
- Tool calls read in plain words. A command shows the agent's description of it,
  file reads, edits, searches and web pages say what they were about, and other
  tools show their main argument. "completed", "exit 0" and repeated folders are
  gone; failures and long run times stay. Opening a call lists what was asked,
  and shows a list of results as a table.
- Errors, delivered files, notices, thinking, and answered approvals and
  questions use the same row as tool calls instead of boxes of their own. An
  answered request shows the outcome and opens to its card. Tap a delivered file
  to open it.
- A Codex script that only runs other tools has no row of its own when those
  tools have one. It needs both the broker and the app from this release.
- A message one Codex session sends to another reads as one. The receiving
  session shows "Message from" and the sender's name, like messages between
  Claude sessions, instead of a tool result with the raw envelope. The sending
  session's tool row says "Message to" and the recipient's name.
- A message an agent sends to another session or subagent has the message icon in
  the sending session too, for Codex and Claude Code. It needs both the broker
  and the app from this release; otherwise the row keeps the tool icon.
- A message Claude Code sends says who it went to: "Message to" and the name of
  the session or subagent. It said "SendMessage".
- Files and code blocks are easier to read. Keys and values have different colors
  in JSON, YAML, TOML, INI, `.env` and CSS. HTML and Markdown source is colored,
  including the scripts, styles and code blocks inside it. Functions, types,
  attributes, variables and command options have colors of their own, each
  language has its own keywords, and strings that span lines keep their color.
  JSONL, SCSS, PowerShell, PHP, Lua and other files that were plain text are
  colored too.
- JSON written on one line opens with one value per line. **Source** shows the
  file as it is, and Copy and Download still give the original.
- Text copied or quoted from a conversation is Markdown again, so links keep their
  address, and headings, lists, tables, bold text and code keep their marks. It
  had only the words on screen. Code copied by itself stays plain, ready to run.
  Rendered Markdown files copy the same way.

### Fixed

- A message Claude Code takes while working stays in the same turn, where
  Claude received it. Reopening the conversation no longer loses the message
  or brings back its queued badge.

- A Codex conversation that was rewound, for example by editing an earlier
  message in the terminal, is one session again. It showed up several times under
  the same name: the older entries could not be opened, and the newest was
  missing everything before the rewind. A session that is open while its
  conversation is rewound now reloads.
- A Codex session that is working or waiting for you stays in the session list
  when its last activity is older than the period the list covers.
- Notices at the bottom of the window, such as "Tabs closed", follow the light or
  dark theme. They were white in dark mode and black in light mode, and the text
  of their buttons, such as Undo, was the same color as the notice.
- Copying text across several paragraphs, list items or messages keeps the line
  breaks between them. They ran together.

## 0.15.1 — 2026-12-26

### Added

- Codex now discovers existing sessions in additional account homes such as
  `~/.codex2` and `~/.codex-work` and connects to each account's own daemon.
  New sessions still use the primary account.

## 0.15.0 — 2026-12-25

### Added

- Choose a Codex session's speed, such as Fast, under the reasoning effort or
  when starting a session. The speeds and what they cost come from Codex, and a
  mark on the model button shows when a faster one is on. The choice applies to
  that session only and does not change your Codex settings.
- Choose Fast for a Claude session in the same places, on the models where Claude
  Code offers fast mode. It costs more, and a Claude subscription pays for it
  with usage credits. If Claude turns it off, for example because usage credits
  are off, the session says why and continues at standard speed.
- Swipe a session or a project to the right in the session list to hide it, with
  Undo. Where the list is a sidebar, swiping left works too. Hiding a project
  hides the sessions it lists now, so a new session there brings it back. The
  project menu has the same action.

### Fixed

- The model picker marks the model a Claude session is running, and the model
  button shows its effort. Before, the current Opus, Sonnet, Haiku or Fable was
  often unmarked. The picker also opens at the selected model in a long list.
- An update that was interrupted no longer undoes a newer version installed
  after it. Before, the next `cosy update` could put the old version back, and
  on Windows it could leave the server stopped with the installer refusing to
  run. Setup now clears the interrupted update, `cosy update` checks that the
  previous version can be restored before it changes anything, and the installer
  can repair a computer left in that state.
- On a phone, the notice after hiding or renaming a session appears inside the
  session drawer. Before, the drawer covered it, and Undo with it.

## 0.14.0 — 2026-12-25

### Added

- Notifications for days that pass 200M, 500M or 1B tokens, while quota warnings
  are on. They have their own switch in notification settings.
- Answer an agent's question from the keyboard: 1–9 picks an option, Tab moves
  between the controls and Enter sends the answer. While you type your own
  answer, Ctrl+Enter or ⌘Enter sends it.

### Changed

- A working session shows three moving dots and one that needs input a question
  mark, in the session list, on tabs, in Overview and in the session header.
  Tabs and collapsed projects now show when a session is working. The dots do
  not move in the web client or with reduced motion.
- Session and project names that do not fit scroll to their end while the mouse
  is over them, or when touched and held. Choices in a question show in full.
- **This server / All servers** fills only the selected side.
- Replies use color to separate headings, list markers and links from the text.
  Links are blue, with a file or arrow icon instead of an underline, and a
  file link no longer repeats its path after the name.
- The Notifications page is more compact: each row shows the session, what
  happened and its actions on one surface, without repeating itself.
- A low quota notification names the limit, how much is left and when it resets,
  and alerts again at 10%.

### Fixed

- Task lists in replies show checkboxes instead of `[ ]` and `[x]`. Nested list
  items are indented, and a wrapped line stays with its item.
- Links and file paths in replies were drawn larger than the text around them
  at every text size but Standard.
- Chinese, Japanese and Korean text uses one font family at every weight. On
  Windows a single Chinese heading could mix several fonts. Code uses a
  monospace font on Windows, macOS and iOS.
- Installing again, or pairing a device again, no longer adds another copy of a
  server you already saved. Copies from earlier installs are joined the next
  time the app starts or you open Settings → Servers, keeping the name, icon,
  drafts and open sessions.
- An address belongs to one saved server. If a different server now answers
  there, the address moves to the one you pair with.
- One server saved at several addresses becomes one entry with all of them. A
  new address joins the server you already have, even while its old address
  cannot be reached.
- Pairing with `cosy pair --broker-url` now also lists that address among the
  server's advertised addresses, so the app can verify the server there. Before,
  you had to add it by hand. An address paired before this update is listed the
  next time you pair with it.
- A newly paired server is named after its address instead of a random
  `broker_…` label.
- Token counts in a server's details, the hourly chart and the Usage report's
  details and tooltips were printed digit by digit, such as 1,234,567,890. They
  now read 1.2B, as elsewhere.
- Review on an unread completion, and a tap on a row's text, now open the
  session. Opening a quota or health notice switches to its server first.
- The same low limit no longer alternates between two notifications, and a short
  Tokdash outage no longer raises it again.
- A request or warning that opens again is listed as open instead of history.
- Two Claude Code record types no longer raise "sync is degraded".
- Session titles leave out the note added for attached files.
- Options and the answer field on a question card could be drawn over the
  Dismiss and Submit buttons after picking an option.
- "Tabs closed. Sessions keep running." and other notices with a button stayed
  at the bottom of the screen until dismissed. They now go away by themselves
  and have a close button; with accessible navigation on, they still wait for
  you. Closing several tabs or files in a row shows only the latest notice.

### Removed

- Ctrl/Cmd+K no longer searches sessions. With a session open it already went to
  the message box. Use `/` or Ctrl/Cmd+F (Ctrl+Alt+F or Cmd+Option+F on the web).
- The theme picker. The app now has one theme, Flat White Minimalist, in light
  and dark. **Appearance mode** still chooses System, Light or Dark, and a
  theme saved by an earlier version is ignored.

## 0.13.1 — 2026-12-22

### Added

- Usage overview can link the Server's owner to that machine's Tokdash 2026
  recap. Set `COSYNCING_TOKDASH_WEB_URL` on the Server to show the button.

### Changed

- Settings → Servers shows one line per saved server. Open a server to use it,
  change its name or icon, manage its addresses, update it or delete it.
- Search and filters now work the same for **This server** and **All servers**:
  status, agent, activity and hidden sessions. Both use the same activity
  window.
- **All servers** leaves out servers that can't be reached. A server still
  finding its sessions shows a loading icon instead of "Partial".
- The server name no longer takes a line above the session transcript. The
  sidebar still names the server in use.
- Overview's **This server** / **All servers** switch is now a compact control
  at the top of the page, beside the server name. **All servers** leaves out
  servers that can't be reached.
- Entering a server address from Add server no longer repeats the QR code and
  link form.

### Fixed

- Files attached to an unsent prompt stay in the composer when you close and
  reopen the session or switch servers. Restarting the app still clears them.
- The selected server scope and the check beside the active server were nearly
  invisible in light themes.
- Overview totals for **All servers** no longer leave out servers in another
  time zone, which could leave only dashes. Each server counts its own calendar
  day.
- The broker keeps the start and end of a usage day when Tokdash answers from
  its cache.

## 0.13.0 — 2026-12-22

### Changed

- The Claude Code model picker shows each model's version, such as Opus 5.6, and
  lists the older models your Claude Code still offers. New models appear once
  Claude Code offers them, without a cosyncing update.
- Overview compares today’s usage across saved servers. Open a row for
  exact figures and an agent breakdown. Coverage shows which reports count.
  Session activity and quota still belong to the selected server.
- The sidebar can group recent sessions by server. Choosing a remote session
  checks its destination before switching. Return to the previous server for
  up to five minutes while the app stays in the foreground.
- Choose one of 16 icons for each server in the switcher or Settings → Servers.
  Choices stay on this device.
- Add server explains when to pair with a one-time QR code or link and
  when to enter an address and owner token. Servers no longer shows a
  permanent credentials form or Sign out. The app still prompts for access
  when a server requires it.
- Entering another verified address for the same server and account reuses
  the saved server. Automatic mode compares response times and switches
  when a faster address consistently wins. Servers shows the active address
  and its latency for these connections.
- Updates separates this app from saved servers and offers one review for
  selected updates. One refresh checks the app and every server. Servers
  with an update come first, with Select all. History shows when each
  update finished and whether it was cancelled. Existing and new standard
  pairings can install server updates just like an owner token. There is no
  separate approval step. To remove a device’s access, revoke its pairing. An
  older server that refuses a paired update explains the one-time
  `cosy update` step.
- Back returns from a file opened in Files to the Files list, closes a
  session tool, then returns from chat to Overview. A mouse's Back and
  Forward buttons follow these steps in the desktop app.
- Source view wraps long lines by default. A file opened at a specific
  line starts unwrapped so that line lands exactly. Wrap switches either
  way.
- Every open file has a Download button on every platform, including files
  too large to preview. On a phone, Copy, Download, and Open with share one
  menu next to Source/Rendered.
- HTML files up to 8 MiB now render in full, even when larger than the
  1 MiB preview limit. Pages with inline screenshots render in the app or
  open in your browser where in-app rendering is unavailable, instead of
  showing only truncated source.

### Fixed

- Agent replies that link files as `[label](</absolute/path#section>)`,
  with an optional title, now show clickable file links. Image references
  `![alt](path)` link to the image instead of showing a stray `!`.
- Text files with extremely long lines no longer make the file viewer
  lag. A line longer than 1,000 characters continues on the next rows under
  one line number. Large Markdown documents render progressively as you
  scroll.
- On Windows the server lists processes and listening ports through the
  Windows API instead of starting PowerShell. Each check used to block the
  server for 2–5 seconds. On a slower PC the server took over 40 seconds to
  answer after starting, and `cosy update` rolled back a healthy update.
- `cosy update`, its rollback and recovery, and setup now wait for a server
  that has opened its port but is still starting. They wait up to 120 seconds
  instead of failing at 30, and show "is listening and still starting".
  A failure now says whether the server never opened its port, opened it
  but did not answer, or stopped listening.

## 0.12.1 — 2026-12-19

### Fixed

- In WSL, a terminal `opencode` routed to a Windows OpenCode server now gives
  that server the folder in its Windows form, as sessions started from the app
  already did. The server used to open `/home/me` as `C:\home\me`.
- Setup no longer refuses to run when the opencode terminal routing script
  was edited by hand or is not safe to touch. It leaves the script alone, says
  so, and does the rest of the setup. Moving the script aside and running setup
  again installs the packaged one.
- In a Claude Code session started or continued from cosyncing, a skill the
  agent loads no longer shows its instructions as a message you sent. Claude
  Code adds the skill's text to the conversation itself; the session now shows
  only the skill tool call, as it already did when the session was reopened.
- The Codex model picker now lists models OpenAI has released since Codex last
  refreshed its model list. When that list is over an hour old or comes from
  an older Codex release, the picker asks Codex to refresh it, usually adding
  about a second the first time it opens. You no longer need to start a session
  first to make new models appear. With a merged base catalog
  (`model_catalog_json` in `config.toml`), the Default group now lists that
  catalog's OpenAI models, so regenerating the catalog after a Codex update
  brings in that release's new models.
- A session you started from cosyncing on one device now opens in Drive on
  your other devices too, even after it has sat idle with nobody driving it.
  It used to read "Observing" on every device except the one that started it,
  until that device opened the session again. Handing the session to a
  terminal still stops this on all devices, and Stop driving on a device keeps
  that device in Observe.

## 0.12.0 — 2026-12-16

### Added

- A subagent's permission and question requests now also appear on its parent
  session with OpenCode 2, as they already did with OpenCode 1. The parent shows
  as needing input until you answer them there.
- The installed cosyncing skill now shows agents on Windows how to send you a
  file through `COSYNCING_SESSION_OUTBOX` from PowerShell and Git Bash. These
  recipes have not yet been run on a Windows computer.
- An Antigravity conversation read back from the CLI's transcript now shows
  the tokens of each model call, and one opened read-only is named after the
  model its latest reply recorded, when the CLI's model list includes it.
- On Windows, cosyncing's own downloads now use the system proxy when none of
  `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` is set: `cosy update`, the update
  check, updates from the app and the desktop updater. Hosts in the proxy's
  exception list or in `NO_PROXY` still go direct, and a proxy setup script
  (PAC) is not followed. The agents the broker starts are not affected.

### Changed

- `cosy update` now speaks the language you chose in setup for everything it
  prints: its opening question, each step as it starts, the result, and the
  closing broker and setup notices. Until now only the question about a running
  desktop client was in Chinese. A result that quotes an error detail it cannot
  translate is printed in English as a whole. `cosy update --json` is
  unchanged.

### Fixed

- A Claude Code subagent that its session resumes with `SendMessage` now shows
  as running in the session's activity band, and as Working in the session
  list, until that round reports back. Before, its first report marked it
  finished for good, so later rounds read Done while the agent worked. Each
  round is now its own card, timed from when it was resumed, so clearing one
  round's result no longer hides the next.
- A Claude Code background subagent or workflow that is still running stays in
  the activity band when its session's turn ends. Before, it dropped out until
  it next wrote to its transcript, which can take minutes during a long tool
  call.
- On Reasonix 1.25.2, a custom command or an MCP prompt sent from the app no
  longer stops Drive, as a skill command already did not.
- On Antigravity CLI 1.5.27, a turn that ends because the CLI could not reach
  the model ("There was a network issue connecting to the server") now shows
  as failed, with the CLI's message, instead of as a finished turn.
- `/goal <objective>` in a Kimi Code session now sets the goal. Before, the
  objective ran as one prompt and Kimi recorded no goal, so it did not keep
  working toward it. Setting a goal on a session that already has one now
  says to clear the current goal first.
- A Kilo Code session listed by Kilo's server, and a forked copy, now show
  their model. A model Kilo stored with its `default` variant now matches its
  entry in the model list, so the picker and the model's context window find
  it.
- A large file sent to a DeepSeek Harness 0.2 host over a slow link no longer
  fails after 30 seconds. An upload now waits by its size, up to 15 minutes.
- A driven Grok Build session no longer sends an image to a Grok that did not
  say it takes images. The prompt is refused before it is sent, with that
  reason, and the session stays driven; files are sent as before.
- An update download now stops only after 60 seconds without data, or after
  15 minutes in all, including updates started from the app. Before, each
  download had 30 seconds in total, so a large file on a slow link failed
  however steadily it arrived.
- A failed update download now names each host it tried and what happened
  there: no data for 60 seconds, a connection error with its code, an HTTP
  status, or a copy that did not match the signed release. When an attempt
  failed on the network, it says how to use a proxy. Before, it printed only
  that the release was unavailable or failed verification. Detail codes are
  unchanged.

## 0.11.0 — 2026-12-11

### Added

- Antigravity sessions on CLI 1.5.27 and later are driven through the CLI's
  ACP server (`agy acp`). You can attach images and files, answer the CLI's
  approvals from the app, stop a running turn, see a failed turn as failed and
  follow the context meter. A prompt sent during a turn waits for it, and an
  attachment shows as a file card on its prompt when the conversation is
  replayed. A session created from the app is created by the CLI at once. On
  older CLI versions Drive is unchanged, and an attachment is refused with a
  message asking you to update the CLI.
- A Claude Code session you drive from the app or sync through the cosyncing
  mod, and a Codex thread cosyncing creates or opens in Drive, can now send you
  a file. cosyncing gives that session a delivery folder of its own through
  `COSYNCING_SESSION_OUTBOX`, the installed cosyncing skill tells the agent to
  copy a finished file there, and the file appears on that session only. Two
  sessions in one folder never see each other's files. A Drive session's folder
  is removed when its app connection closes; a mod-synced terminal's folder
  lasts as long as the session, and a file waits there until the app opens the
  session. Other terminal sessions cosyncing did not start still leave files in
  the workspace.
- OpenCode subagent sessions are now listed under the session that started
  them, in Observe only, as OpenCode's own terminal treats them: they cannot be
  driven, forked or synced to a terminal. Subagents updated in the last 7 days
  are listed, at most 32 per parent, while their parent is listed. With
  OpenCode 1, a subagent's permission and question requests also appear on its
  parent session, which shows as needing input until you answer them there.
- OpenCode sessions now have a context meter. The window comes from OpenCode's
  own model catalog and the context in use from the latest model step's tokens.
  A model whose limit OpenCode does not know shows no meter.
- Kilo Code sessions now show Kilo's tool calls: commands with their output
  and exit code, file writes and edits with diffs, reads, searches, web fetches
  and the to-do list. A driven Kilo Code session offers Default approvals and
  Auto-approve as its permission mode, takes attached files, can be forked and
  exported, and has a context meter. With Kilo Code 7.5.16 or newer it can be
  handed to Kilo's terminal with `kilo --session <id>`.
- A driven Grok Build session takes images and files with a prompt and shows
  Grok's questions as cards you answer in the app. Sessions created in the app
  can be renamed in Grok itself and forked, Grok's to-do list and named
  subagent cards appear, and each Grok model carries its context window.
- An open Reasonix session can switch model, takes attached files (as Reasonix
  `@` references to the workspace inbox) and shows Reasonix's questions as cards
  you answer in the app. Finished sub-agent runs appear as read-only child
  sessions, and Reasonix 2.61.0 sessions also offer the Read only and Don't ask
  approval modes.
- In a driven Kimi Code session the mode picker offers Plan beside Kimi's three
  approval modes. Plan turns on Kimi's plan mode, choosing an approval mode
  turns it off, and plan mode ending when you approve the agent's plan shows in
  the picker. Kimi Code models carry the context window Kimi's model catalog
  states for them.
- A DeepSeek Harness 0.2 session takes any file with a prompt, not only images.
  cosyncing uploads it to the host unchanged, up to 64 MiB, and it shows as a
  card under your message. The legacy 0.1.0-rc.6 contract still takes images
  only. DeepSeek Harness 0.2 sessions can also be forked at their latest
  completed turn.
- Cline sessions created in the app take images and files, show Cline's
  questions as cards you answer in the app, and can switch to another model of
  the same provider between turns. These need Cline 3.0.75 or newer; an older
  Cline refuses them with that reason. Each Cline model shows its context window
  from Cline's catalog, and sessions written by Cline 3.0.76 are read in
  Observe.
- Updates remembers an Android update when the app closes: after the system
  installer is closed without installing, the app is swiped away during the
  download, or the new version installs, the screen says what happened, and
  Update tries again.
- A desktop app downloaded as a ZIP or tar archive can enable in-app updates
  for that copy from Updates. Once enabled, and once a release supports your
  platform, the app downloads and verifies the new version, closes, replaces
  itself and reopens. If the new version does not report that it started, the
  previous one comes back when the release allows it; otherwise both copies are
  kept for recovery.
- The desktop app now tells apart a copy installed together with the server by
  the one-line installer (updated with the server) from one you downloaded
  yourself.
- On macOS, a downloaded copy of the app can enable in-app updates too, once a
  release supports it. If macOS stops the app from replacing itself, Updates
  says where to allow it (System Settings › Privacy & Security › App
  Management).
- When an in-app desktop update finds another copy of the app still running
  from the same install, perhaps only in the notification area, Updates now
  asks before the app closes. **Continue remaining updates** checks again,
  **Force quit the other copy** ends that copy (never the app you are using),
  and **Cancel** stops. Like the other in-app desktop updates, this applies
  once a release supports your platform.
- `cosy doctor` now says how the desktop app on this computer is updated: with
  the server by `cosy update`, or from its own Updates screen for a copy you
  downloaded and enabled for in-app updates. `cosy update` says the same when
  it leaves such a copy alone.

### Changed

- Kimi Code's approval modes are labeled and grouped as Kimi describes them:
  Always ask (`manual`), Ask when needed (`yolo`) and Never ask (`auto`).
  `yolo` and `auto` were grouped the wrong way round.
- An OpenCode 1 subagent session that the shared server listed was offered for
  Drive. It is now Observe-only, and its requests are answered from its parent
  session.
- The macOS app no longer runs in the App Sandbox. On its first start it moves
  your saved servers, settings, drafts and history out of the sandbox
  container into `~/Library/Application Support/com.cosyncing.client`, keeps
  the container as it was, and carries over an installer pairing offer that
  was still waiting. Paired credentials stay in your login keychain; macOS may
  ask once to allow access to them.
- When `cosy update` or the Windows all-in-one installer (`install.ps1`) finds
  the desktop client running, it now asks what to do instead of stopping.
  **Retry** checks again after you quit the app. **Force quit the desktop
  client** ends it and continues. Closing the app's window is not enough,
  because the app keeps running in the notification area. The question is in
  English or Simplified Chinese, following the language chosen at setup. Runs
  with `--yes` or `--json`, and installer runs without a console, still stop
  with the same message as before.
- The Android and desktop apps now check for updates at the download mirror
  `dl.cosyncing.com` first and fall back to GitHub, and Android downloads its
  update from the mirror the same way. Updates now reach people whose network
  blocks or slows GitHub's download servers. Every copy is checked against the
  same release signature and digests, so the mirror cannot change what gets
  installed. Apps on 0.10.1 or earlier still fetch their next update from
  GitHub.
- `cosy update`, a server update started from the app, and in-app desktop
  updates now also download from the mirror first and fall back to GitHub,
  with the same signature and digest checks. A mirror that has not caught up
  with a new release can delay finding it, but never stops an update.

### Fixed

- A Claude Code message sent while a turn is running no longer stays marked
  queued after Claude reads it. Claude Code can hand a waiting message to the
  agent in the middle of a turn, between tool calls, and cosyncing did not
  recognize that delivery. The message now loses its queued mark and shows as
  part of the running turn. This applies to messages sent from the app in Take
  over and to messages typed in the terminal. A Take over session also no
  longer stays open for a message it has already delivered.
- An HTML page that saves its state in `localStorage`, such as ticked
  checkboxes and review comments, keeps it when you close and reopen the file,
  switch to Source and back, or reload the app. Rendered previews used to
  refuse that storage silently, so the page started empty each time. Each
  document has its own storage on the device, which is removed with its broker
  profile; other unsaved page state still resets.
- On a server running in WSL, a new session in a folder that a Windows program
  reported as `\\wsl.localhost\<distro>\…` (for example, sessions from a
  Windows OpenCode) now starts in that folder's Linux path. Before, every agent
  failed to start there, and OpenCode showed a `FileSystem.realPath` error. Any
  other Windows path is refused with a message instead of being joined to your
  home folder. When the OpenCode server that a WSL server reaches runs on
  Windows, new sessions are now sent the folder path Windows can open.
- A DeepSeek Harness subagent session listed under its parent now opens,
  read-only. It is read through its parent and cannot be prompted or forked from
  cosyncing.
- On Reasonix 1.25.2, a slash command sent from the app no longer stops Drive.
- The Kilo Code model list and Drive work again with Kilo Code 7.8, whose model
  catalog is larger than 8 MB.
- On Android, the status bar's clock and icons now match the app's light or
  dark appearance. In light mode they were white on a light background on
  screens without a top bar, such as the session list and open sessions. On
  Windows, the title bar now also follows a light or dark mode chosen in the
  app, not only the system setting.
- In-app desktop updates on Windows tolerate the brief file lock right after
  the app closes, find the system `tar.exe`, and compare install paths that
  Windows spells two ways.
- A server update started from the app on macOS keeps the server's own tool
  search path and removes its finished updater jobs.
- On macOS, `cosy update` now refreshes the desktop update helper that older,
  sandboxed builds of the app use, so the helper no longer keeps an old copy
  of the server or stops working after the server's Bun runtime changes. Once
  the installed app is a build without the sandbox, `cosy update` and the
  installer remove that helper.
- Home now counts a session as Running while one of its subagents is still
  working after the session's own turn has ended, such as a Claude Code
  background agent. The session list already showed it as Working. Subagents
  still do not appear on Home themselves, and their questions and approvals
  still belong to the session that started them.

## 0.10.1 — 2026-12-05

### Fixed

- Selecting text in a message or a rendered Markdown file now highlights inline
  code, including file names shown as links. Their grey background used to hide
  the selection. In the Files view, inline code on the grey page now shows a
  slightly darker background instead of blending into it.
- On phones, searching a long list of choices, such as the model list when
  starting a new session, no longer closes the list as soon as the keyboard
  opens. The list now moves above the keyboard and stays next to its field.
- Sessions started by cosyncing now use the HTTP(S) proxy set in the shell
  where `cosy setup` or `cosy repair` last ran, while traffic between cosyncing
  and its agents stays direct. If your shell already sets a proxy, run
  `cosy repair` once after updating.

## 0.10.0 — 2026-12-04

### Added

- Kimi Code 2.7 and newer: a shell command the agent runs in the background,
  and each member of an agent swarm, gets an activity row. The row shows it
  running until it finishes, and then its outcome.
- Kimi Code 2.7 and newer: a plan review shows the plan on its approval card,
  with any alternative approaches the agent offered.
- Kimi Code 2.7 and newer: a message sent while a turn runs reaches the agent
  after the current tool call instead of after the turn.
- OpenCode 2.3 and newer: background subagents and shell commands get a
  background activity row while their session is idle, and the row leaves when
  the job finishes or is lost. OpenCode 2.4 reports job changes as they happen;
  on 2.3 the job list is read after each turn and every two seconds while a job
  runs.
- Kilo Code: the mode picker of a driven session lists Kilo's agents (Code,
  Ask, Debug, Plan and any your Kilo configuration adds). The agent you choose
  runs from your next prompt.
- Pi and omp: the thinking picker offers the levels the agent lists for each
  model, including `max`, and omp 19.1.0's `auto`.

### Changed

- Development and CI use Flutter 3.44.9, the latest 3.44 stable patch, and CI
  test jobs run on Bun 1.4.5. The broker's minimum Bun and the Bun runtime the
  installers place stay at 1.4.3, and releases are still built and verified on
  it.
- Codex side chats (`/side` in Codex 0.172 and newer) are listed under the
  session they were opened from instead of as separate sessions. You can still
  Drive them and sync them with your terminal.
- Cline: New Session no longer needs `COSYNCING_CLINE_PROVIDER` and
  `COSYNCING_CLINE_MODEL` with Cline 3.0.75 or newer. The model picker lists the
  providers configured in the managed Cline profile, each with the models Cline
  lists for it. When both variables are set they still decide, which is how to
  name an OpenAI-compatible endpoint's model. `cosy doctor` no longer warns
  about the variables once the managed profile has provider settings.
- OpenCode 2: a session archived in OpenCode leaves the session list at the
  next refresh and is read-only while it stays open. Restoring it in OpenCode
  brings it back.
- Pi and omp: turn token and cost totals include cache warms and omp's own
  model usage.
- omp 19.1.0: a prompt sent while a turn runs is accepted as soon as omp
  queues it.
- Claude Code: a transcript export leaves out the records that name the
  account and organization a session runs under, and Claude's per-request
  journals. Where other records repeat the account e-mail address or an
  organization id, the value is replaced. A line that is not a complete record,
  such as the last line of a session still being written, is left out.
- Claude Code true sync: the context meter divides by the window Claude Code
  reports for the session, read after each turn, so a session on the 200k
  window (`CLAUDE_CODE_DISABLE_1M_CONTEXT`) no longer shows against 1M. Only
  the window and the count leave the terminal.
- Session list speed: slow agents no longer hold up the rest of the list.
  - Claude Code: the session list is faster to build. A first read of about
    3,000 sessions takes about a third less time, and later refreshes about
    half. A configuration whose `claude agents --json` does not answer costs
    one bounded wait after the broker starts instead of delaying every
    refresh.
  - OpenCode: the installed version is read in the background, once per
    binary, so a slow or hung `opencode --version` no longer pauses the
    broker. A check that fails or hangs is stopped after 3 seconds and tried
    again a minute later.
  - OpenCode 1: the session list stops reading as soon as the refresh stops
    waiting for it, and shows finished rows while the rest are still being
    read. It asks the OpenCode server only about folders with a session
    updated in the last 7 days; other sessions are listed from OpenCode's
    storage. Listing from storage is faster, most of all on older installs
    without a database.
  - Kilo Code: a health check or folder listing that timed out is skipped
    for 15 seconds, and sessions from Kilo's storage are still listed
    meanwhile.
  - DeepSeek Harness: `dsh --version` is read in the background and reused
    until the executable changes. A dsh port that accepts connections but
    never answers is given up after 3 seconds; the list keeps the sessions it
    last read, and later refreshes skip the port for 30 seconds.
  - Grok: the version check is cached for the session list until the binary
    changes. Creating, resuming and starting a Grok session still check it.
  - Codex: an app-server socket that does not answer is not dialled again on
    every refresh.
  - Kimi Code: the server is checked once per refresh instead of twice, and a
    server that stops answering no longer costs every refresh the full
    request timeout.
  - Cline: a managed Hub that stops answering its health check no longer
    holds the list; its sessions are listed without Drive. After a Hub
    restart, stale Resume records are retired without opening a connection
    per session.

### Fixed

- Codex: driving a session whose model provider was removed from Codex's
  configuration, or that a managed requirements policy no longer allows, now
  leaves it read-only with Codex's own explanation, instead of failing as a
  restore error.
- Codex 0.171 and newer: while you Drive a session on a custom provider, the
  model picker asks Codex for the models of that session's own provider. A
  prompt sent while driving carries Codex's send time, and file edits and web
  searches show how long they took, as they do after reopening the session.
- Kimi Code 2.7 and newer: a failed turn shows the reason Kimi gives, also when
  the session is opened later. Model, effort and context details update as soon
  as Kimi reports a change instead of on the next poll.
- Cline: a subagent's answer and token usage no longer join the parent
  session's answer and token count while a turn streams; its card appears when
  the subagent starts and shows its own usage. Subagents of sessions created in
  the app are listed under their parent.
- Cline: prompts from a CLI run that approves every tool show without the
  `<user_input mode="yolo">` wrapper.
- Reasonix: the task list the model keeps with `todo_write` shows as the
  session's task panel, live and after a reload. While the app drives the
  session, the panel also follows steps Reasonix marks done. Live tool results
  show the tool's output instead of only "completed".
- Grok: resuming a session on a custom model whose `[model.<key>]` key differs
  from its `model` id keeps Drive; before, Resume was refused. The title Grok
  generates after the first prompt replaces the session title while the app
  drives it, unless you named the session when you created it.
- Claude Code's experimental Code Mode: a session stays Working until the model
  answers, instead of turning idle when a script calls its first tool. Each
  script is a card, titled with the model's description of it when the model
  gave one, and each tool call the script makes has its own card.
- Claude Code: Take over shows Claude Code's reason when it ends a turn without
  a reply, such as refusing to resume a session started in Code Mode, and says
  when Claude Code could not save part of the transcript because the disk was
  full.
- Pi and omp: checking whether they can start sessions no longer pauses the
  broker while their launcher or interpreter answers a version check. The
  answer is reused for up to five minutes while the executable is unchanged,
  and a check that fails or times out is retried at most every 30 seconds.
- Claude Code: a session in which Claude read an image file no longer stays
  without a title.

## 0.9.0 — 2026-11-27

### Added

- OpenCode 2.2.0 and newer 2.x: sessions run by the user's shared OpenCode
  service are listed, live and drivable from the app, with approvals and forms,
  native commands, files, undo and redo, compaction and transcript export.
  cosyncing joins the existing service and never starts, stops or migrates it.
  Turns that OpenCode 2.3 starts by itself, when a background subagent or a shell
  command that outlasted its timeout finishes, show their answer and summary like
  any other turn. OpenCode 1 remains supported.
- Kilo Code questions from Kilo's question tool appear as question cards,
  including one already waiting when you open the session. Answering or
  dismissing from the app continues the Kilo turn. Before, the turn waited with no
  card and the session stayed Working.
- omp 19.1.0 is supported alongside omp 17.4.2. omp 19.1.0 needs Bun 1.4.4 or
  newer; `cosy doctor` suggests the omp version the installed Bun can run. A
  session written by a newer omp than the one cosyncing runs stays readable but
  is not resumed, forked or renamed through omp.
- Forms from omp 19.1.0 extensions appear as question cards: choices, multiple
  choices, and typed answers. Answers are checked against the form's own rules
  before they are sent, and a refused answer leaves the card open; a pattern too
  costly to check is left to omp. A form omp withdraws, for example at its
  timeout, closes its card.
- Sessions can be forked on omp 19.1.0. Forking a whole session copies all of it;
  forking at a message keeps that message in the copy. Clone stays unavailable
  for omp.

### Changed

- The broker accepts up to eight inline images per prompt, each up to 1 MiB, for
  API clients. The first-party app uses staged attachments and never sends inline
  images.
- Reasonix: 2.61.0, the final release, is supported alongside 1.25.2. Drive,
  Create and Resume work on exactly these two versions; every other version opens
  sessions in Observe mode only, and `cosy doctor` recommends
  `npm install -g reasonix@2.61.0`. A 1.25.2 session continued from the app on
  2.61.0 keeps its id. On 2.61.0 a driven session shows its context-window use, a
  turn that fails at the model provider no longer ends Drive, and continuation
  instructions Reasonix writes itself are shown as context, not as your messages.
  The installed version is checked about once an hour, and again right after
  `reasonix` is reinstalled.
- DeepSeek Harness: cosyncing supports `dsh` 0.2.0-rc.2, 0.2.2-rc.5 and
  0.1.0-rc.6, and refuses every other version instead of accepting every 0.2 or
  0.1 build. Later 0.2 builds changed messages that live updates and image
  previews depend on. 0.2.2-rc.5 is supported because cosyncing now reads both
  forms; other builds were accepted with those features silently missing. With an
  unsupported version installed, cosyncing does not start or use a `dsh web` host
  on this machine, opening or creating a session reports the supported versions,
  and `cosy doctor` gives the install command for 0.2.0-rc.2.
- Kimi Code 2.7.0 and newer are supported over the Kimi Agent Protocol,
  alongside 0.35.0 to below 2.0.0. cosyncing picks the protocol from the running
  server's metadata. Kimi Code 2.0.0 to 2.6.x stay unsupported: a running server
  of those versions shows Kimi Code as unavailable, new sessions are refused with
  a reason, and `cosy doctor` names the version it found and the supported
  ranges. When the installed Kimi Code is unsupported, the service starts
  `kimi web` from it once and not again until the installed `kimi` changes. On
  2.7, cosyncing uses the `kimi web` server and ignores Kimi Desktop's, and a
  driven session that another Kimi program holds switches to observe.
- While omp 19.1.0 waits for background work it started, a session driven from
  the app shows Working with "Waiting for background work…" instead of going idle
  early, and Stop ends the wait. In a session running in an omp terminal,
  background work that ends without a follow-up run leaves the session Working
  until its next run.
- Pi is verified against Pi 1.6.0. The minimum version stays 0.78.1.
- Grok Build 1.0.92 is now a measured version, including Stop and file-write
  permissions.
- Cline 3.0.75 and the Cline Hub it ships (core 0.2.1) are now measured versions,
  and `cosy doctor` lists them. With Hub core 0.2.1, cosyncing also checks the
  Hub's own id, so a record left by an earlier Hub on the same port is no longer
  taken for the running one. The minimum versions are unchanged.
- Claude Code: the model picker follows Claude Code 2.1.330. Opus, Sonnet and
  Haiku offer extra high, max and ultracode, and preselect medium. Sonnet 4.6,
  Opus 4.6 and Haiku 4.5 sessions still drop an effort level their model does not
  accept.
- Antigravity is verified against agy 1.5.16 and 1.5.18. The mode picker offers
  Auto on agy versions that have it.
- The first all-history session list after a broker start is about twice as fast
  for large Claude Code histories: transcript records that cannot change a session
  title are no longer parsed.

### Fixed

- Grok Build 1.0.92: resuming a session or switching its model or mode no longer
  makes it read-only at random. Grok rewrites its session summary right after
  reopening a session, and a check that landed in that moment found no session.
- Grok Build: the broker log no longer gets a line for each of Grok's own progress
  notices while a session is created or a turn runs.
- Grok Build 1.0.92: opening a session no longer adds an unmapped-update context
  entry for Grok's empty background-task list.
- DeepSeek Harness: when cosyncing starts or restarts a `dsh web` host it
  manages, it now waits briefly for the host's launch URL before it reports the
  host as started. Before, a host with a stored session cookie could be reported
  ready before its URL was read. It also drops a host's launch token when it
  stops or restarts that host, or sees the host exit. The 30-day session cookie of
  a host cosyncing manages is renewed with the current launch, so it no longer
  expires and asks for `cosyncing dsh connect`. A host you start yourself still
  needs `cosyncing dsh connect` when its cookie expires.
- Cline: sessions the Cline 3.0.75 CLI writes, and their subagents, now appear in
  the session list with their transcripts. Before, they were missing.
- OpenCode 2 is recognized from its `opencode v2.x.y` version banner. Before, the
  broker read it as an unknown version and kept its OpenCode 1 behavior, so it
  could start its managed OpenCode server with the OpenCode 2 binary. Now the
  broker's idle OpenCode 1 server is retired and the OpenCode 2 service is used
  instead.
- With OpenCode 1.19.1 or newer, which discontinued session sharing, `/share` and
  `/unshare` are no longer offered and are refused before they reach OpenCode.
- When OpenCode is not installed, `cosy doctor` names both the OpenCode 2 install
  (`npm install --global @opencode/cli`) and the installs that stay on OpenCode 1
  (`curl -fsSL https://opencode.ai/install | bash` or
  `npm install --global opencode-ai`), because the opencode.ai website and
  Homebrew now install OpenCode 2.
- Codex: after the computer slept or its clock changed, cosyncing could no longer
  confirm it manages the Codex daemon, so Restart failed and a pending Codex
  update was retried every minute without ever applying. cosyncing now identifies
  the daemon by the process identity Codex records, where Codex provides one. When
  the daemon still cannot be verified, the restart is refused with the reason and
  how to restart Codex yourself.
- Codex: **Restart** works again for a Codex daemon that runs with saved feature
  overrides (`codex app-server daemon start --enable <feature>`, Codex 0.169 and
  newer), and the restarted daemon keeps those overrides. Before, cosyncing could
  not confirm it managed such a daemon and refused to restart it.
- Automatic managed-runtime restarts pause after three identical failures instead
  of retrying every minute. They resume when the runtime or its configuration
  changes, and **Restart** still tries immediately.
- `cosy doctor` says when a Codex daemon PID receipt exists but names no running
  daemon, instead of reporting that no daemon is recorded.
- The context meter for Claude Code sessions on Fable 5.2 or Mythos 5.2 shows a 1M
  limit; it showed 200k until the context passed 200k. The Fable model picker
  preselects Medium effort, Claude Code's default for Fable 5.2.
- Answering or dismissing a Claude Code question from the app no longer sends back
  the idle-timeout field that Claude Code 2.1.321 and later refuse in an answer.
- When omp is a version cosyncing does not support, its terminal bridge shows which
  omp version is unsupported and stops, instead of retrying every five seconds
  with "disconnected: HTTP 409". A synced omp terminal no longer floods the broker
  with requests while the broker cannot use its omp installation.
- `cosy update` refreshes the Pi and omp terminal bridges that cosyncing installed,
  using the bridge shipped with the new version. Open Pi and omp terminals keep the
  previous bridge until they are restarted or `/reload` is run. If a bridge cannot
  be refreshed, the update still completes and lists it under "Setup recommended".
  Updating from a version without this change refreshes bridges from the next
  update on.
- A Pi or omp bridge that the broker installed on its own is recorded as
  cosyncing's, so later updates refresh it and uninstall removes it, instead of
  reporting it as an unrecognized extension. `cosyncing setup` also records an
  unrecorded Pi bridge that matches the current version, as it already did for omp.
- Kilo Code: if Kilo v2 (`kilo2`) is installed, `cosy doctor` and New Session say
  Kilo v2 is not supported yet instead of reporting an old or missing Kilo.
- Kilo Code: a background subagent that finishes, or a scheduled wakeup that
  fires, no longer ends the app's Drive of the session. Kilo posts these reports
  as a message and starts a turn by itself, and cosyncing read that message as a
  prompt from another client. They now show as a context block. A prompt typed
  in another Kilo client still ends Drive. The same check no longer ends Drive
  when Kilo repeats the turn's own prompt just after the turn, which could happen
  to a Drive that attached in that moment.
- Kilo Code: while Kilo cannot reach the model provider and waits to retry, the
  session shows as working instead of idle.
- Antigravity sessions show their model again after agy renames the model saved in
  its settings. When agy cannot list its models, for example after its saved
  sign-in expires, the broker retries less and less often instead of every few
  minutes, the model picker no longer waits on it, and creating a session from the
  app says agy needs you to sign in again. `cosy doctor` reports whether agy
  restored its sign-in and notes when a proxy in your shell is not available to
  the service. A repeated model-name miss is logged once instead of on every scan.
- When Cline's New Session is unavailable only because `COSYNCING_CLINE_PROVIDER`
  and `COSYNCING_CLINE_MODEL` are not set for the service, `cosy doctor` names the
  missing variables and says to rerun `cosyncing setup` from a shell that sets
  both, instead of suggesting a restart. The broker checks the installed Cline
  version about once an hour instead of on almost every session-list refresh; a
  reinstalled or replaced Cline is still checked on the next refresh.
- Grok Build sign-in checks start far fewer background Grok processes: a
  successful check is reused for 10 minutes and a failed one for 1 minute, so
  Create still appears within about a minute of `grok login`. The checking process
  is asked to exit instead of being killed, and Grok's own status notices no
  longer add broker log lines.
- `cosy status` no longer reports "broker unavailable" while the broker is busy.
  When the session list, agent list or update feed takes longer than the status
  read allows, for example during the first full session scan after a restart, the
  line says the broker is busy and to run `cosy status` again shortly. A broker
  that refuses the connection is still reported as unavailable.
- Version, model-list and readiness checks that run Claude Code, Kimi Code or agy
  turn off that agent's self-update, so a check can no longer update the
  installed agent. The managed `kimi web` host also starts with Kimi's self-update
  turned off.
- Claude Code: in Take over, the context meter divides by the window Claude Code
  reports, including for a model cosyncing does not list and when the 1M window is
  turned off. After a turn with several model calls it shows Claude Code's own
  count instead of the sum of every call, and stopping a turn keeps its reading
  instead of showing 0. On transcripts from Claude Code 2.1.323 or newer, a model
  Claude Code does not list reads as a 1M window, as Claude Code itself assumes.
- Claude Code: Stop in Take over ends only the turn again. Recent Claude Code
  versions also stopped the session's background agents and workflows on Stop;
  from Claude Code 2.1.330 they keep running. Background commands were not
  affected.
- Claude Code: a transcript record type cosyncing does not know raises its
  attention event again for sessions attached from stored history. The record
  types Claude Code 2.1.330 writes are recognized and skipped.
- Antigravity: a session driven from the app with no mode chosen, or with Default
  chosen, now runs in Default instead of Auto. agy 1.5.7 and later start in Auto
  when no mode is named, and agy 1.5.16 no longer accepts `--mode default`.
  cosyncing now names the mode on every launch, using agy's session-only settings
  for Default and Auto on agy 1.5.7 and later. On agy 1.5.16 and later, which no
  longer reports the model when a turn starts, a session shows the model you
  switched to.

## 0.8.5 — 2026-10-26

### Added

- Transcript navigation includes an up arrow that steps through earlier user
  messages, including prompts outside the loaded history window. Searches are
  bounded and can be canceled or continued; the down arrow returns to live updates.

### Fixed

- Session titles prefer native names and stable first-prompt previews across
  lists, tabs, and detail views. Pi path prompts retain their text, Claude
  follow-up prompts no longer rename unnamed conversations, and Codex index-only
  renames remain visible after malformed index rows. Unnamed Codex creates remain
  durable without assigning a title on current Codex. For older runtimes that
  need naming to persist, its native picker temporarily shows “Untitled session”
  until the first prompt replaces that provisional name once. Cosyncing shows its
  localized unnamed label during that interval. Large histories retain current
  titles, late name clears, and activity times after restart. Accepted renames
  survive cached roster refreshes, and unnamed tabs saved by older clients show
  localized labels while offline. Persisted Codex creates remain available when
  setting their name fails. Continuously growing histories finish their initial
  title scan, pending clears keep the displayed name, and terminal renames remain
  visible after app renames.

- Updated Pi/OMP terminals prevent app actions from starting another RPC writer
  on their session file. Ownership checks are scoped per session; inconclusive
  checks refuse the action while preserving an existing Drive connection.
- Completion notifications preserve full session identities and run keys for
  long native session paths, keeping outcomes associated with the correct session.
- Pi and OMP terminal bridges reconnect with large session histories and deliver
  large tool results without losing activity or completion updates. Rejected
  connections now show an actionable terminal status and broker diagnostic.
- Pi and OMP sessions retain their running state, original turn identity and
  runtime when the bridge rejoins during a long tool call. Session switches
  move the bridge to the new session without mixing their events.
  Restart or `/reload` open Pi/OMP terminals after upgrading to load the updated
  bridge extension.
- A network change no longer rebuilds every open session on a server with one
  address. Stalled requests retry at once, sessions reconnect from where they
  left off, and live roster updates resume after a connection is replaced. A
  server that stops answering shows as offline until its address responds.
- Recent roster windows share broker discovery and cached snapshots, reducing
  repeated scans when devices use different activity ranges. Older clients and
  wider windows keep their last settled rows while a scan refreshes them.
- Home keeps quota readings for a minute after you leave it, keeps them visible
  during refresh, and reserves their space while a new reading loads. Web quota
  gauges stay static to avoid repeated screen repaints.
- Transcript navigation buttons preserve the composer's focus and draft.
  Hidden scroll controls no longer remain in keyboard focus traversal.
- Installer-owned Windows servers can apply updates from Settings → Updates.
  The independent updater survives the service restart, preserves a running
  desktop app, and removes stale updater tasks before the next update or uninstall.
  Older servers need one terminal upgrade to a release containing this support.
- In-app server updates report failures and completed rollbacks right away on
  Windows and Linux, while retaining the installer result if job recording fails.
- Background commands and agents started in an app-driven Claude Code session
  keep running when every client disconnects, when you press Stop, and when you
  change the model, permission mode or effort. Previously the broker ended the
  Claude process in each case, which stopped its background tasks. A change
  Claude can only apply by restarting is refused while background tasks run.
- An app-driven Claude Code session that had a prompt queued behind a running
  turn is closed normally once every client disconnects. Previously it stayed
  loaded, and its Claude process kept running, until the broker restarted.
- Quota cards pack into independent columns, avoiding gaps beneath providers
  with fewer quota details. Borderless themed surfaces keep each provider
  distinct in Overview and Settings.

### Changed

- The session menu uses the same single-click Hide tool calls checkbox on
  narrow and wide screens.

## 0.8.3 — 2026-10-25

### Fixed

- Loaded Codex custom-profile sessions keep their live model when the app
  attaches, instead of resetting to the base configuration's default model.

## 0.8.2 — 2026-10-24

### Fixed

- New Codex sessions keep the selected custom-profile model on attach and the
  first prompt, including when no reasoning effort was explicitly selected.
- Android downloads open the system Save as screen, and cached files offer
  Save and Share. Downloads that finish while the app is in the background
  remain available to save later. The chosen saved filename survives restarts.
- Android workspace downloads keep reporting progress after switching servers
  or reconnecting, instead of staying at 0 bytes.
- Artifact Technical details show the underlying save or preview error.
- Completion notifications, inbox entries, Overview counts and session dots keep
  arriving after the device changes network or a session connection drops.
  Previously the notification feed stopped until the app restarted while
  Settings still showed it as connected.
- Open sessions reconnect after a network change even when a notification or
  other background request asks for the new connection at the same moment.
- File-close notices dismiss automatically and include a close button. With
  accessible navigation enabled, Undo remains available until dismissed.
- Windows serves the web client and its version document correctly, allowing
  signed updates to pass web verification instead of repeatedly rolling back.
- Failed broker updates report the failing step and underlying health or service
  error, retain details after rollback, and expose them in `cosy doctor`. When
  the broker was running, rollback and interrupted-update recovery confirm it
  answers before reporting success.
- Update startup checks use a bounded 30-second readiness window, so Windows
  service startup is not mistaken for failure after three seconds of connection
  refusals. Transient web response-body failures also retry within that window,
  including timeouts after HTTP 200 headers arrive.
- Update child commands drain their output while running and cancel completed
  deadlines, preventing large diagnostic reports from blocking an update or
  keeping a finished command alive until its timeout.
- Windows desktop-running checks use native process and executable-path queries,
  preventing slow shell probes from skipping a safe desktop update.
- Windows service commands load their PowerShell module directly, avoiding
  repeated module-discovery delays during setup and updates on fresh profiles.
- Windows process and listener probes load their system modules directly so
  cold module discovery does not consume the probe budget and delay session discovery.
- Windows scheduled tasks explicitly retain user ownership when setup runs
  elevated, and security checks recognize Windows' equivalent account SID aliases.

- Finished sessions move into the correct recent order within their project
  as soon as their completion reaches the app, without a roster refresh.
- Claude Code skills launched in the background appear as subagents in the
  session roster and activity bar, including their completion state.
- OpenCode sessions recover answers completed while their event stream was
  reconnecting, without requiring the session to be reopened.
- Upgrading the installed OpenCode command to OpenCode 2 no longer restarts
  a broker-owned V1 server with the new binary or triggers its data import.
  Running turns finish before the V1 server retires. V1 sessions stay readable
  until OpenCode 2 imports them. Private Resume and export are disabled for
  OpenCode 2.

### Changed

- Quotas show each limit as a liquid circle, with two providers per row on
  phones and larger screens. Window labels, remaining percentages and reset
  times stay visible; waves pause for reduced motion and inactive views.

## 0.8.1 — 2026-10-22

### Fixed

- The web client served through an HTTPS reverse proxy, such as Tailscale
  serve, opens sessions again. 0.8.0 refused its requests because the page's
  HTTPS origin differed from the plain HTTP address the broker saw. Trusted
  browser origins now only grant cross-origin access; they no longer block
  other requests.
- Native clients open sessions again on an HTTPS address without an explicit
  port, such as `https://host.example`. 0.8.0 rejected the session socket's
  implied port 443 as a different destination and kept reconnecting.

## 0.8.0 — 2026-10-21

### Added

- Saved servers can keep several approved addresses under one server identity,
  with Automatic or Fixed selection, readiness checks, and device-local HTTP
  or SOCKS5 proxy profiles on native clients. Browser clients use browser-managed
  networking and explain unsupported proxy bindings.
- Storage separates device cache and downloaded copies from owner-authorized
  server cleanup. File review uses measured snapshots; accepted server cleanup
  jobs retain their identity across reconnects and restarts. Removed server
  artifacts keep a non-actionable entry in the conversation.
- Status and error details support contextual gestures, keyboard access, and
  copying a bounded, sanitized snapshot.
- Select multiple session and file tabs with Ctrl/Command or Shift, then close
  the group with the workspace close shortcut or selection action. Undo restores
  the closed tabs and their order; sessions keep running.
- Workspace Overview can show quota providers chosen on this device, with their
  remaining limits and reset times.

### Changed

- New-session agent choices show their logos without a search field.
- Narrow session navigation uses Chat and Files icons. The mobile session menu
  has one Hide tool calls checkbox reflecting the global default or the saved
  session override.
- Updates opens from General settings, shows text while checking, and names app
  and server actions. Confirmation sheets show versions and installation effects
  before downloading or applying updates.

- HTML previews run self-contained scripts by default, retaining visible state
  across ordinary updates and releasing execution when hidden or backgrounded.
  Source/Rendered controls remain; reopening resets document state. Remote
  resource dependencies remain blocked, and incomplete HTML stays in Source.

- The broker now requires Bun 1.4.3. This fixes eager buffering of downloads
  when a receiver pauses, keeping active files protected from cleanup with
  bounded memory. Installer-owned runtimes update through `cosy update`;
  an explicit `COSYNCING_BUN_BIN` override must be upgraded separately.
- General settings use standard row typography and omit redundant section
  headings. Diagnostic details preserve the visible status and recovery action.
- Usage overview opens on Day, includes cost beside tokens and share in every
  ranking, and removes the integrations catalog and CSV export.
- Send shows its keyboard shortcut in the tooltip. Background activity and
  Session Status use quieter surfaces; roster filters no longer show a count,
  and session actions remain available through context menus without overflow
  buttons on each row.

### Fixed

- Settings choice controls highlight only the selected value, leaving labels
  and descriptions clear. Dropdowns match the button width and omit repeated
  headings. Fixed settings choices such as themes no longer show a search field.
- Typing an answer to an inline question on a phone keeps the main prompt
  composer out of the answer area while preserving its draft.
- Hide and unhide sessions respond immediately while the broker saves the
  change. Undo also responds while saving; failed changes restore the current
  broker state and show an error.
- Subagent sessions, including Codex Guardian reviews, no longer raise
  notifications or count as running or waiting work on Home. Their activity
  remains available in the session roster and transcript.

- Session hidden and unhidden notices dismiss automatically and include a close
  button. Undo stays available until dismissed when a screen reader is active.
- Android QR pairing preserves ML Kit initialization classes in optimized
  release builds, fixing a scanner error after camera permission is granted.
- Approval cards show the outcome without naming the client that resolved them.
  New Codex sessions apply the app's permission default before their first prompt,
  including in untrusted folders. Existing sessions with an untrusted command
  policy show Ask permission even when an automatic reviewer is configured.
- Cline and Grok catch up after replacing a failed filesystem watcher, so log appends
  written during replacement no longer leave session updates stuck.
- Codex's structured terminal question replies now settle the corresponding
  cards after reconnecting. Earlier questions without a live answer channel
  offer an explicit follow-up reply when this client can control the session.

## 0.7.2 — 2026-10-19

### Added

- Settings → Updates checks this app and saved servers without changing the
  active connection. Review named components, exact versions and interruptions
  before installation; prepared work and server jobs can be recovered after an
  app restart or lost response. Owners can review and revoke device update
  permissions. Updating a server never replaces the desktop app on that host.
- Installer-owned desktop updates have a local helper that stages the signed
  app, saves drafts, waits for full exit, replaces it and verifies the reopened
  build. Internal installation requires a helper-capable installation and a
  platform enabled by the signed release; other installations retain Download.
  The macOS all-in-one installer installs an independent helper so the app can
  retain its sandbox.

- `cosy update` ends by checking the installed broker, including when the
  release is already current. A service that was stopped is started and
  checked until it answers; a disabled service is left alone. Anything setup
  installed that the new version finds out of date, such as an agent skill or
  a Pi/omp bridge, is listed with the command that refreshes it. The update
  prints a line as each long step starts, and `--json` carries the results as
  `brokerCheck` and `setupCheck`. The check first runs on the update after the
  one that installs this release, because the version already installed runs
  the update.

### Changed

- `cosy status` and the end of `cosy update` use colour: green for ready and
  running, red for stopped, failed or unreachable, yellow for warnings. Output
  stays plain when piped, under `NO_COLOR`, and on a dumb terminal.
- Messages from other Claude sessions and subagent reports now show as a
  collapsible 'Message from …' row instead of a queued user message. They remain
  visible in Final-only mode. Peer-woken turns have their own footer and send
  completion and error notifications.

- Overview shows Time, Tokens, Cost and Messages in a two-column mobile grid.
- Compact sessions retain open and pinned files in a slim chat/file strip;
  file links and browser selections share the same reader. Supported documents
  open rendered by default and remember explicit reader choices.
- Selection controls use anchored popups on phones and desktop, with quieter
  settings rows and borderless dark surfaces.
- Display settings provide a default tool-call visibility with persistent
  per-session overrides, separate from assistant-message filtering.
- Narrow session navigation uses tighter spacing around the menu, Overview
  and session tabs while retaining usable touch targets.

### Fixed

- Continuing a desktop update reconciles interrupted helper jobs before retrying.
  If installation fails after exit but before replacement, the unchanged app
  reopens only when its integrity and stopped state can be confirmed.
- Servers requiring manual updates show the available version and installer
  guidance after a successful update check.
- Refused-send details scroll within the narrow chat reading area, keeping the
  draft and Send button accessible in short phone windows.

## 0.7.1 — 2026-10-19

### Added

- Hide and unhide chats from the roster or Status, with Undo. Visibility syncs
  across devices on the same broker and includes a session's subagents. Open
  tabs, agent activity, notifications and approval alerts keep working.
- A compact roster filter panel includes Show hidden and custom activity
  windows such as the last two or three days.
- Settings → General → Storage now houses device-wide session cache cleanup.

### Changed

- Status removes Duplicate and Copy transcript and simplifies the session-cache
  cleanup row. Per-message copy, Fork and transcript export remain available.

### Fixed

- On phones, the composer stays just above the keyboard instead of leaving a
  keyboard-sized blank gap. Tapping Send keeps the editor focused, and long
  drafts use the available height without crowding out the conversation.
- Session activity cards show compact summaries with scripts in expandable
  details, shared dismissal and clear-finished controls in Status and chat.
  Session information opens in a centered dialog with more room for its title;
  the session menu no longer offers Expand all tools.

## 0.7.0 — 2026-10-18

### Added

- Files panels preview PNG, JPEG, WebP and GIF images with zoom, PDFs with page
  navigation, and supported videos with playback controls. Preview ceilings are
  32 MiB for images, 128 MiB for PDFs and 2 GiB for streamed videos, independent
  of text-preview limits. PDF and video decoders load only when their pane is
  visible; closing, hiding or backgrounding a preview releases it.
- Native clients offer **Open with** for workspace and delivered files,
  including Word and PowerPoint documents. Android and iOS hand the cached file
  to an installed compatible application. Linux and Windows video playback uses
  this action; codec availability depends on the platform.
- Broker update APIs for reviewing and staging a pinned release, tracking update
  recovery, and granting or revoking a paired device's update permission.
  `cosy update --components broker` updates only the broker. The in-app update
  screen and automatic desktop client replacement are still in development.

### Changed

- npm distribution ends at 0.6.6; use the shell or PowerShell installer for
  installation and migration.
- The minimum Bun version rises from 1.3.8 to 1.3.14. On an installer-owned
  server, `cosy update` installs Bun 1.3.14 itself before it switches to this
  release. A Bun chosen with `COSYNCING_BUN_BIN` needs upgrading first. A
  server on 0.6.5 or earlier with an older Bun refuses this update without
  changing anything; update it by re-running the installer instead.
- Large session-stream frames and JSON responses use negotiated compression
  to reduce mobile data transfer.
- Home reuses the session roster for active counts instead of downloading
  every session again when the roster changes.
- The session roster avoids repeated expiry scans and refreshes recent and
  active sessions on a shared, bounded 15-second cadence while the app follows
  the roster.
- A question card that asks several questions now numbers them. Each header
  starts with its number, in bold and aligned with its question, so it is clear
  where one question ends and the next begins.

### Fixed

- File cards stay beside the messages that created them after reconnects and
  history refreshes. Old cached files no longer reappear among recent messages;
  their cards return when the matching earlier history is loaded. File cards
  anchored to tool-only pages remain reachable with tool calls hidden, even
  after those pages are released to save memory.
- With tool calls hidden, scrolling back through a long session keeps loading
  earlier messages. Before, a page could stay stuck on "Loading earlier
  messages…", get fetched again and again, or show notices that messages were
  released with little or nothing between them. While tool calls are hidden,
  the client no longer keeps their output in memory. When you show them again,
  the message you are reading stays in place while its tool calls load, and
  the rest load as you scroll. What is on screen is never dropped to make room
  for the next page. When that page cannot be loaded yet, it waits until you
  scroll on, and this is not treated as an error. A stretch of nothing but tool
  calls that was released to save memory shows no notice while tool calls are
  hidden, and loads again once you show them.
- The notification setup banner reserves space above the bottom edge, keeping
  phone playback and composer controls accessible, with readable actions in
  both light and dark themes.
- Long-pressing or right-clicking a session tab or roster row opens the rename
  dialog directly, removing the offset one-item menu.
- Composer attachments show readable file sizes, matching file lists and
  previews, including their screen-reader labels.
- Subagents started by a Claude Code or Kimi Code session that is already open
  (in the app, through the Claude mod, or watched for notifications) stay nested
  under that session in the session list. Before, they briefly showed as
  separate top-level sessions each time the parent session updated.
- The context meter for a Claude Code session on a model with a native 1M
  window (Opus 5.5, Opus 5, Opus 4.7 and 4.8, Sonnet 5 and 5.5, Haiku 5.5,
  Fable and Mythos) shows a 1M limit. Claude Code 2.1.300 and later no longer
  marks these sessions as 1M, so the meter showed 200k until the context passed
  200k.
- A question Claude asks in a session driven from the app becomes answerable
  only once Claude is waiting for the answer. Previously, an answer given
  before then never reached Claude, and the turn stayed blocked on the
  question while the card had already closed. An answer or dismissal for a
  question that is no longer open, for example from a second device, is
  refused instead of being sent to Claude.
- An observed Kilo Code session keeps showing new messages when a file-change
  notification is missed; it catches up within about two seconds instead of
  stopping until the next change.
- Windows service log following detects rotated files using their full file IDs
  and keeps the read position attached to the file that was actually read.

## 0.6.6 — 2026-10-17

### Security

- The broker now opens, forks or renames only sessions that the agent's own
  session store or server lists. A crafted session id can no longer read files
  outside the agent's session folder, follow a link out of it, or reach other
  paths on the agent's server. Such ids are rejected as not found, and the
  session list no longer shows them. This covers Codex, Claude Code, OpenCode,
  Kilo Code, Kimi Code, Pi and OMP.

### Added

- Stop for a Grok session driven from the app. Stop cancels the running turn
  through Grok's agent protocol, the turn ends as stopped, and the session
  stays driven. If Grok does not end the turn within 10 seconds, the session
  becomes read-only and says why. Stop has been checked against a stand-in for
  Grok only; a real Grok turn has not been stopped from the app yet.

### Fixed

- Find generated files, including Chinese filenames, beside source files
  already used by the session before searching the whole workspace.
- Downloads preserve Unicode filenames, and browser transfers show progress as
  chunks arrive.
- File lists, previews, and transfers show readable KB/MB/GB sizes. Delivered
  file cards no longer display encoded artifact identifiers or content hashes.
- A question Claude asks in a true-synced terminal reaches the app at once and
  stays answerable from either side until one answers, also when no device was
  watching when Claude asked and in a tab opened afterwards. In auto mode the
  app no longer fills with a read-only card for every tool call nobody was
  watching, or for every call after a plan approval: when the mode cannot be
  read, a note appears only once Claude's own permission dialog opens.
- Long Claude sessions remain pageable beyond the former 32 MiB / 50,000-row
  history cache limit. A persisted disk index reuses unchanged history and
  reads appended records incrementally; large text/tool outputs retain their
  complete body as a file beside a bounded preview. History errors distinguish
  server limits from device decoding limits.
- Kilo Observe keeps delivering live appends when another client reads or
  indexes its history.
- Reasonix Observe catches writes made while its file watcher is being
  replaced.
- A named pipe in an agent's session folder could freeze the server. Session
  lists and history reads now skip anything that is not a regular file, and
  opening such a session reports it as not found.
- An approval for a request the agent never made, or one already answered on
  another device, is now refused instead of being reported as delivered. So is
  a command the session does not offer, such as Stop on an agent that cannot be
  interrupted. Nothing reaches the agent in either case.
- A paired device holding a role the broker does not know, for example after a
  downgrade, no longer disconnects every other paired device. Only that device
  is refused, broker health reports it as degraded, and the broker keeps its
  record unchanged when it saves paired devices again. Damaged device records
  and device details a newer broker added are kept the same way. A
  paired-device file from a newer broker version is never rewritten: pairing
  and removing devices are refused until a broker that reads it runs. An
  unreadable paired-device file no longer stops the broker from starting, and
  pairing keeps a copy of it instead of overwriting it.
- A transcript export is now deleted when the broker restarts, however the
  previous broker process ended. Before, only a normal shutdown deleted it, so
  after a crash, a kill or a forced stop on Windows the redacted copy stayed on
  disk and downloadable until it expired. An export still running when the
  broker stopped no longer leaves the unredacted transcript in the system
  temporary folder: exports now run in the broker's own state folder, which the
  next start empties. A transcript over the export size limit is now reported
  as too large instead of as a failed export.
- A scheduled new OpenCode session now runs its first prompt on the model
  chosen when it was scheduled. Before, the prompt ran on OpenCode's default
  model while the schedule and the session showed the chosen one.
- An OpenCode session created from the app on a chosen model now runs its first
  prompt on that model even when cosyncing restarted before the prompt was
  sent. Before, the prompt ran on OpenCode's default model while the session
  showed the chosen one.
- An OpenCode session opened in Observe is now read-only in that view. Before,
  a view opened to watch a session on OpenCode's shared server still sent
  prompts, Stop and approvals.
- A failed OpenCode turn now shows its error once. Before, the same error
  appeared twice in an open session.
- Stop on an OpenCode prompt that runs without OpenCode's shared server now
  ends the turn as interrupted. Before, the stopped turn was reported as
  failed.
- An OpenCode session whose last turns were undone no longer shows as Working
  in the session list when OpenCode's shared server is not running. Before, the
  undone turn still counted as the session's latest activity.
- Drive on a session whose earlier Drive connection had ended, for example
  after the agent's server was lost, now opens a new connection. Before, the
  app rejoined the ended connection and the session stayed read-only.
- A phone whose notification is held back, for example while several alerts
  arrive within its 30-second window, no longer delays alerts to your other
  phones and browsers. Each device now waits only for its own earlier alerts.
- A Codex session you are watching now stops showing Working when the terminal
  running it exits mid-turn, even when Codex's shared app server never had the
  session open. Before, it stayed Working for as long as the session was open
  in the app.
- Take over and Drive work again for a Codex session after Codex's shared app
  server crashed and left its control socket behind. Before, they failed with
  "ownership could not be verified" until the socket was removed by hand. On
  macOS this applies when the socket's target is gone, for example after a
  restart; a leftover socket file there still blocks Take over. A shared app
  server that is still running but not answering also still blocks it.
- Restart Codex no longer fails with "could not confirm it manages the Codex
  daemon" when the old app server exits but has not yet been cleaned up by the
  system. Before, the restart could stop there and leave Codex's shared app
  server stopped.
- Reopening a Codex session you were driving now restores Drive when terminal
  sync is off and Codex's shared app server is not running, and on Windows.
  Before, every automatic restore there stopped with "presence could not be
  verified". A Codex terminal running the session still keeps the app in
  Observe. On Windows that check runs only when Drive is restored, and it finds
  a terminal started with the session's id, such as `codex resume <id>`.
- With the system text size at twice the default, the session list, its drawer
  on phones and the overview beside it now fit their width. Before, the
  activity window label and the overview's links ran off the edge. A background
  agent from an agent that reports no start time, such as OpenCode, now keeps
  its place in the activity band when you reopen the session, as it did while
  you watched.
- A prompt the agent refuses just as you start typing the next one is now
  offered back in the Recover kept version notice. Before, it was lost when the
  new text was saved.
- The notice that the agent didn't receive every file now stays until you send
  again or change the files, instead of disappearing a moment after it
  appeared.
- The Scheduled sends page, left open before you switched server, now lists the
  new server's schedules instead of none.
- Tapping Retry after an earlier page of a session's history failed to load no
  longer raises an error in the transcript when the page arrives.
- Marking a notification read, dismissing it, or clearing the inbox now reaches
  the server at once. Before, the server heard of it only at its next sync up
  to two minutes later, so your other devices kept showing it until then.
- After you press Detach, the session header reads Detached instead of
  Reconnecting…, and the Session control card comes back into view with an
  Attach button. Before, the card scrolled out of sight and only the composer
  offered a way back.
- When the server stops accepting this device's token while the app is open,
  for example after the token is rotated, the app now shows the sign-in screen
  at the next refused request, as it does at launch. Before, the session list
  kept being refused until the app was restarted. Saving the new token brings
  the session list and open sessions back.
- A `cosyncing://pair?brokerUrl=…` pairing link pasted or scanned on the
  Pairing page now adds and selects its server, with its token when the link
  carries one. Before, it was refused as an invalid QR code.
- Connecting to a server, and the sign-in check of a saved one, now give up
  after 10 seconds when the server takes the connection but never answers. The
  screen says the server didn't answer and offers Retry. Before, it kept
  checking forever. A server switch that this device cannot save now shows
  "Couldn't switch" instead of failing silently.
- Changing a saved server's address keeps that server's open session tabs.
  Before, they were dropped and the app showed the overview.
- Switching to another saved server, or changing the address of the one in use,
  now loads its session list at once. Before, the list could stay on
  Connecting… for up to 15 seconds.
- The age shown on a notification, such as "5m ago", now keeps up while the
  Notifications page stays open. Before, it stayed at the age it had when the
  page was drawn.
- Review and Reply on a notification in the inbox now open its session,
  switching to the server it came from. Before, the inbox redrew itself as the
  notification was marked read and nothing opened. When this device cannot
  switch to that server, the inbox now says "Couldn't switch servers" instead
  of doing nothing, and Mark read on a server that is down says the read will
  sync once the server is reachable.
- Stop on a Cline session now stops the turn and keeps Drive: the stopped
  prompt is answered and the next prompt goes through. Before, Stop waited 5
  seconds, reported "Stop failed closed" and left the session read-only.
- A prompt sent to a Cline session while a turn is running now shows as queued
  on every device at once, and leaves the queue as soon as Cline starts it.
  Before, it appeared only when its turn started and stayed marked queued until
  the turn ended.
- An open Cline session now updates when Cline replaces its transcript file,
  and shows the new history when earlier messages were rewritten. A Cline
  session driven from the app becomes read-only as soon as its transcript is
  rewritten or replaced outside the app. Before, an open view could keep the
  old messages, and Drive noticed only at the next prompt.
- Creating a Kilo Code session while Kilo is not installed, or is older than
  7.4.23, now says creation is temporarily unavailable and points to `cosyncing
  doctor`, as other agents do. Before, it failed with a generic server error.
- A failed Kilo Code turn now shows its error once. Before, the same error
  appeared twice in an open session.
- Stop and approvals on a Kilo Code session driven from the app are no longer
  refused while Kilo is writing the turn or reading its database. When the
  session's history cannot be read at that moment, the action is refused and
  the session stays drivable. Before, the session could become read-only.
- A Kilo Code session that was open when Kilo's background server crashed can
  be driven again once cosyncing restarts the server, if nothing else changed
  the session meanwhile. An open view shows Drive as unavailable while the
  server is down and resumes by itself. Before, the session became read-only
  for good.
- A Kilo Code session driven from the app becomes read-only in every open view
  as soon as its stored history is rewritten outside the app, or another Kilo
  writes a prompt into it. Before, a rewritten prompt went unnoticed and the
  next prompt was still sent, and another writer was noticed only at the next
  action.
- The session list no longer offers Drive for a Kilo Code session that another
  Kilo added messages to since the app last drove it, for example while
  cosyncing was stopped. Before, the list offered Drive and opening the session
  then refused it.
- Renaming a Kilo Code session no longer offers Drive when another Kilo added
  messages to it since the app last drove it. Before, the renamed session was
  listed as drivable until the list refreshed.
- A Kilo Code turn that fails without Kilo reporting it finished now counts as
  over. Before, a crash of Kilo's server after such a turn made a session
  driven from the app read-only for good.
- A pending approval on a Kilo Code session driven from the app is no longer
  sent again each time the connection to Kilo's server reopens.
- A Pi or OMP session that a terminal connects to the app through the bridge
  now appears in the session list as soon as it connects. Before, it appeared
  only after its first activity, or after another device loaded the whole list.
- A prompt that a reconnecting Pi or OMP terminal brings back into a session
  that showed no messages yet now appears in the open session. Before, it
  appeared only after the session was opened again.
- Creating a Pi or OMP session is now refused when Pi or OMP answers with a
  session that is already stored, and nothing is written into that session.
  Before, the app treated the existing session as one it had created and wrote
  the new session's model and name into its file.
- A prompt sent while driving a Pi session now keeps one row in every view of
  it. Before, a second tab watching the session, or the session opened again,
  showed it under a different identity than the row the sender saw, so the
  prompt could appear twice.
- Driving a Pi or OMP session from the app now ends in every open view as soon
  as another program adds a prompt to its session file, rewrites it or replaces
  it, and the next prompt is refused. Before, nothing noticed, and the next
  prompt was still sent to Pi or OMP.
- `cosyncing doctor` and setup now agree with the app about OMP. An OMP newer
  than the verified version is reported as unverified rather than supported,
  and an OMP launcher with no package information beside it passes when it
  reports the verified version. Before, doctor called a newer OMP supported
  while the app refused to drive it, and failed such a launcher even though the
  app drove it.
- A Pi or OMP session that was branched now shows only the branch Pi or OMP
  continues from. Before, the prompts and answers of abandoned branches showed
  too.
- A tool result that arrives while a Pi or OMP session is open now shows the
  command or file it belongs to, as it does after the session is opened again.
- A Pi or OMP session whose file holds a malformed assistant entry now opens,
  without the malformed parts. Before, opening it failed. The summary of a turn
  that began with an empty prompt also no longer points at a message that is
  not shown.
- An answer to a Pi or OMP question or permission that was already answered, or
  never asked, is now refused. Before, the app reported it as delivered. A Pi
  or OMP dialog that ends with its turn, or with Stop, now closes in every open
  view. Before, its card stayed open.
- A prompt sent on the model and thinking level a Pi or OMP session already
  uses no longer adds a model change to the session.
- Creating a Codex session is now refused when Codex answers with a session
  that is already stored, and nothing is written into that session. Before, the
  app treated the existing session as one it had created and applied the new
  session's name and settings to it.
- Forking a Codex session is now refused when Codex answers with a session that
  is already stored, and that session is not renamed. Before, the app opened
  the existing session as the fork and gave it the fork's name.
- In a Codex session you are watching, a prompt added to a turn that was
  already running when you opened the session no longer replaces that turn's
  first prompt, a command's result shows the command it belongs to, and a
  subagent's report is titled with the subagent's name and role, as they show
  after the session is opened again. The turn's summary now also names its
  prompt, answer and run time as it does then.
- An answer to a Codex question, or a dismissal of it, is now refused when the
  question was already answered or dismissed, or never asked. Before, the app
  reported it as delivered although nothing reached Codex.
- When the shared Codex daemon crashes and leaves its control socket behind,
  the sessions it held are no longer shown as driven there, and no session
  offers the terminal join command for it. Before, the last sessions it held
  stayed driven and the join command stayed offered until the daemon started
  again. Uninstall also no longer plans to stop a crashed daemon.
- A prompt sent while driving a Grok session now leaves the queue on the
  sending device when Grok finishes the turn quickly. Before, a turn that ended
  before cosyncing first read Grok's log left the prompt marked queued until
  the session was opened again.
- An open Grok session now reloads its history as soon as its log file is
  replaced, and a Grok session driven from the app becomes read-only at once
  when its log is replaced outside the app. Before, an open view kept the old
  messages, and Drive noticed only at the next prompt.
- An open Grok session whose log is rewritten outside the app now reloads once,
  with one notice. Before, it reloaded twice and showed the notice twice.
- An open Reasonix session now reloads its history as soon as its transcript
  file is replaced, and a Reasonix session driven from the app becomes
  read-only at once when its transcript is replaced outside the app. Before, an
  open view kept the old messages, and Drive noticed only at the next prompt.
- A prompt sent to a Reasonix session with the approval mode Reasonix already
  uses keeps the session drivable. Before, when Reasonix had never stored a
  mode for the session, the session became read-only once the turn finished.
- cosyncing no longer reads a Kimi Code session's messages while no app has it
  open. Before, it went on polling for up to 15 seconds after the last app
  closed the session, and for as long as a turn was running, and each poll made
  Kimi load the session beside any terminal using it.
- A Kimi Code session that opens read-only when the app asked to drive it,
  because cosyncing cannot prove nothing else is driving it, now says so.
  Before, it opened read-only with no reason given.
- A subagent conversation of an Antigravity session is no longer offered Drive,
  and Drive on it is refused before anything starts. Before, the session list
  offered Drive for it, as for any conversation.
- Creating an Antigravity session while `agy` is not installed now says
  creation is temporarily unavailable and points to `cosyncing doctor`, as
  other agents do. Before, it failed with a generic server error.
- A prompt sent while driving an Antigravity session no longer shows as an
  empty message and now leaves the queue when Antigravity starts it. Before,
  when Antigravity announced the prompt before writing it to its transcript, an
  empty message appeared and the prompt stayed marked queued.
- A prompt sent while driving an Antigravity session now keeps one row in every
  view of it. Before, a second tab watching the session, or the session opened
  again, showed it under a different identity than the row the sender saw, so
  the prompt could appear twice.
- An Antigravity turn now ends with its outcome, whether it finished or failed,
  in an open session and when the session is opened again, so the turn's
  summary and its finished or failed alert appear for Antigravity too. Before,
  no Antigravity turn reported how it ended.
- An open Antigravity session now reloads its history, once, as soon as its
  transcript is rewritten or replaced outside the app, and an Antigravity
  session driven from the app becomes read-only at once when that happens.
  Before, an open view kept the old messages, and Drive went on writing to a
  history it no longer matched.
- The permission mode an Antigravity session was last driven with from the app
  is still selected after cosyncing restarts. Before, the session came back
  showing no mode.
- Grok, Reasonix and Antigravity sessions now stay in the session list, and
  open read-only, while the agent is not installed or cosyncing cannot find it.
  Before, they disappeared until the agent was back. For these agents and for
  Codex, Cline, Kilo Code, Pi and OMP, such a session offers no Drive or Take
  over, its Status says the agent is not installed, and a Drive request is
  refused before anything starts. A session already being driven keeps running.
- A session watched in Observe while another device or the terminal drives it
  now stays read-only in that view. Before, the next session-list refresh
  showed the watching view as driving, and a device that opened the session
  afterwards could be connected to the watching view instead of the driving
  one, so its prompts failed. An open session also no longer receives the same
  session update again each time the list refreshes without a change.
- When an agent cannot resume a session for Drive or Take over, the app now
  names that agent. Before, it said Codex for every agent, though Grok,
  Reasonix, Cline and Antigravity refuse the same way.
- When Take over is refused because another writer may still control the
  session, the app now names the session's agent. Before, it named Codex
  Desktop for every agent, though Claude Code and Kimi Code refuse the same
  way.
- When Drive cannot be restored for a session that offers no Take over, for
  example one whose agent is not installed, its Status now says the session
  stays in Observe. Before, it said you could still choose Take over, which
  that session did not offer.
- F5 and Ctrl+R (⌘R on macOS) refresh the session list again, as the keyboard
  shortcuts page says. They had stopped doing anything.
- Dismissing a notification whose server cannot be reached now says the
  dismissal is saved on this device and will sync once the server is reachable,
  as Mark read already did. Before, the row disappeared and nothing said the
  server had not heard of it yet.
- On Windows, restoring Drive for a Codex session no longer starts a PowerShell
  process to check whether a Codex terminal is running that session. The broker
  now reads the process list directly, which takes about 20 ms instead of about
  2 seconds.

### Changed

- A long session stays smoother while a reply streams in or other sessions
  change. Each streamed chunk rebuilt every message on screen, with their
  buttons and links, and a status change of any other session in the list
  rebuilt the open session's page and transcript too. Now only the message that
  changed is rebuilt, and the open session ignores other sessions. In a
  300-message session a streamed chunk rebuilds less than half as much as
  before.
- New installs use Bun 1.3.14: the one-command installers place it unless the
  host already has Bun 1.3.14 or newer, including when they are re-run over an
  older Bun. Bun 1.3.8 could occasionally stall while starting. The minimum
  stays 1.3.8, so servers already running 1.3.8 keep working and update as
  before.
- When a later release needs a newer Bun, `cosy update` on an installer-owned
  server now installs that release's pinned Bun itself. It verifies the download,
  places it next to the current runtime, and moves the service and the `cosy`
  commands to it together with the new broker. If the new broker fails its
  health check, both the broker and the runtime are rolled back. A Bun chosen
  with `COSYNCING_BUN_BIN` is never replaced: the update stops and names the Bun
  version to install. npm installations still upgrade Bun themselves.
- The installers now place Bun in `~/.cosyncing/runtime/bun-<version>` instead
  of `~/.bun`. Re-running an installer therefore no longer replaces a Bun that
  the running broker is using; on Windows this used to fail. An existing Bun in
  `~/.bun` at 1.3.14 or newer is still used.
- When a newer release needs a newer Bun that the server cannot install
  itself, the client's settings page now says **Needs newer Bun** and explains
  what to do: upgrade Bun or re-run the installer, then run `cosy update`. It
  used to show "Not checked".
- `cosyncing uninstall` without `--purge-data` now removes the Bun runtimes
  that the installers and `cosy update` placed in `~/.cosyncing/runtime`. A Bun
  that `COSYNCING_BUN_BIN` points to and any Bun outside that directory are
  kept. On Windows the Bun running the uninstall is kept too, and the uninstall
  names its folder so you can delete it afterwards, also with `--purge-data`.
- For contributors: `bun run check` runs the tests as feature suites (`policy`,
  `broker`, `adapters`, `packaging`, `client`, `web`, `windows`) in parallel,
  and the same command runs in CI. A failed test file is retried once; a pass
  on retry is reported as flaky instead of failing the run. Pass suite names to
  run a subset, or `--only` to run one feature. The verification graph and its
  completeness anchor are removed. See `docs/development/testing.md`.
- For contributors: an e2e test broker now exits with the test process that
  started it, even one killed with SIGKILL, and `bun run check` fails a task
  that leaves a harness process running. Interrupting the run stops its tasks.

## 0.6.5 — 2026-10-13

### Added

- Open workspace file links and inline-code filenames directly from reports,
  including tables. Selected text now offers “Find file in workspace”; Ctrl/Cmd-click
  uses the same lookup, with a chooser for ambiguous filenames and clear partial
  search results.
- Open delivered Markdown, HTML, source code, and other supported text files
  beside the conversation, with Download still available.
- On wide landscape screens, Status and Files open as session-scoped tabs in
  the right panel. The Files explorer stays available beside opened previews;
  portrait and smaller layouts retain the main session view.
- Right-click or long-press a session tab or roster row to rename the session.
- The activity band dismisses one card at a time from the expanded list, and
  “Clear finished” dismisses every finished card at once. Finished cards fold
  away behind their count while work is still running.

### Changed

- The activity band shows how many items are running, paused, failed, and done
  instead of a bare “+N”, and running work always fronts it. Running items list
  oldest first and finished ones newest first, for every agent harness.
- Workspace dividers can use the available window width without the previous
  720 px file-panel and 480 px roster caps.
- Session token counts use compact k, M, and B units, and the transcript filter
  is now named “Hide tool calls.”

### Fixed

- Restart Codex works again with Codex 0.161 and newer, and on a fresh Codex
  install. `cosy doctor` checks daemon ownership and names launch flags that
  prevent a safe restart.
- A terminal can join a Codex session the app is running without interrupting
  it. Restarting Codex marks unfinished app turns interrupted and reconnects on
  the next prompt. `cosy doctor` explains missing reviewer overrides for
  non-OpenAI auto-review configurations.
- A Codex session started from a terminal with `--remote` shows Synced even when
  the terminal and the shared daemon run in different folders. cosyncing starts
  and restarts the shared daemon from your home folder, and the Sync command for
  a session with no turns yet includes its provider.
- Reopened Codex sessions keep each reply under its own prompt after a stopped
  turn, and history shows each command's exit status.
- A Claude session synced through the mod shows Working when you open it
  mid-turn.
- A Claude session whose background agents are still running reads Working in
  the roster again, including when its subagents are collapsed or the session
  is open in the app. The agents' own rows say which ones are still working. The
  session's last turn keeps its "Ran for … · Finished at …" footer. The app no
  longer offers Stop or queues new prompts behind a turn that has already
  ended. Taking the session over waits until the agents have reported back.
- `cosy update` now serves the new web app and installs the Claude mod you asked
  for if it is missing. Installer web pins left behind by earlier updates move
  to the new app, and obsolete folders are pruned. A mod removed inside Claude
  returns while setup records yes; a switched-off mod stays off.
- `cosy update` updates the desktop client recorded by the signed installer,
  asks you to quit it first, and preserves the previous client if replacement
  fails. It recognizes eligible older clients at the installer's exact
  destination and can update the client even when the broker is current.
  Missing or invalid client ownership skips the client while the broker
  updates. On Windows and macOS, a client installed by 0.6.4 or earlier needs
  the new all-in-one installer once.
- On Windows, pairing a device keeps its durable files owner-only and no longer
  leaves a file that blocks `cosy update`. `cosy repair` plans and fixes
  permission-only drift; doctor and update name the file, the problem, and the
  next command when they stop.
- Windows hosts on 0.6.4 or earlier may need a one-time recovery before updating:
  the installed broker blocks the update, and its `cosy repair` cannot fix
  inherited permissions. Close the desktop client (including its icon in the
  notification area) and rerun the one-line installer. If
  `transport-peers.json` inherits full-control permissions only for your account,
  SYSTEM, and Administrators, you can instead run
  `icacls "%USERPROFILE%\.cosyncing\transport-peers.json" /inheritance:d` in
  Command Prompt, then run `cosy update`.
- Hiding tool calls keeps delivered files visible, with their Open and Download
  actions available alongside the report.
- An agent card with nothing more to show no longer expands onto a placeholder
  claiming its progress “remains live”, which also appeared on finished agents.
- Delivered filenames remain readable in narrow conversations and phone layouts.
- Resizing a portrait Status or Files view keeps that view open instead of
  replacing it with a previously opened file.

## 0.6.4 — 2026-10-10

### Added

- Driving a Claude Code session from your phone: on Linux and macOS hosts,
  Cosyncing can install a Claude Code mod during setup that lets the app send
  prompts, stop a turn, and answer permission and question prompts from the
  app while you keep using the same terminal session. Setup asks first, and
  the mod is only installed for Claude Code 2.1.288 or newer. An approval
  card leads with the command or path and opens to the whole call, and it waits
  for as long as Claude's own dialog would: whichever side answers first wins.
  The app shows an approval card when the session is in `default`,
  `accept edits` or plan mode and you are watching it; the mode newer Claude
  versions label "manual" is recorded as `default` and gets a card too. Claude's
  plan is shown in the app for reading and approved in the terminal, where the
  choice of how Claude carries on is made. Questions asked with Claude's picker
  reach the app in auto mode too, and the app answers each kind the picker
  asks: one or several choices, typed text, and a number within Claude's range,
  with labels that contain commas or quotes reaching Claude exactly as if
  picked in the terminal. In auto mode Claude's classifier decides tool
  calls and the app shows nothing for them, and in `dontAsk` mode nothing is
  asked. In `bypassPermissions` mode, or a mode Cosyncing cannot read, Claude's
  own dialog keeps answering and the app shows a read-only note naming the mode.
  Prompts, steering and stop sync in every mode. See
  [Claude true sync](supported_agents/claude-true-sync.md).
- `cosyncing setup --install-claude-mod` installs the Claude Code mod in the
  same run, also after an earlier decline or a removal inside Claude, and
  works with `--yes`; `--no-install-claude-mod` declines it and removes an
  installed copy. A plain `--yes` keeps the choice you made before. Setup and
  `cosy update` never fail because of the mod: when Claude's own plugin
  command refuses, times out or answers with something unreadable, they
  finish, leave the mod as it was, print the commands that complete the step,
  and `cosy doctor` repeats them until a later run succeeds.
- The Claude Code mod reaches a broker whose state directory was moved with
  `COSYNCING_HOME` from any terminal, including one that does not export it,
  because setup writes the broker's socket path into the mod it installs.
  `COSYNCING_CLAUDE_DISABLE=1` in a terminal's environment turns the mod off
  for that session: it does not register, hold or draw anything, and the app
  mirrors the session read-only.
- When an agent records a session detail this version of Cosyncing does not
  recognize, you now get one inbox note naming it instead of the detail
  silently missing from the transcript. It is reported once per session for
  each kind of detail, and does not return to your unread count after you
  have read it.

- DeepSeek Harness hosts on the 0.2 contract can be signed in to.
  `cosyncing dsh connect` takes the one-time URL that `dsh web` printed for a
  host you started yourself, exchanges it, and keeps the session cookie the host
  issues; `dsh status` shows what is held, and `dsh disconnect` forgets it. The
  URL is accepted from a hidden prompt or stdin only, never as an argument, so a
  host credential cannot land in shell history or the process list. The cookie
  lives in an owner-only file scoped to that address and that host's profile, and
  outlives a broker restart, so signing in is a one-time act for a host you keep.
  A host cosyncing starts for itself signs itself in from its own launch output.
  `cosyncing doctor` reports the same enrollment the running broker sees, and
  names the fix for each state it finds instead of recommending a re-enrollment
  for an unrelated problem.
- The DeepSeek Harness adapter now speaks the 0.2 contract as well as 0.1:
  roster, session open and history, live output, creation and rename, prompts,
  interruptions, and reconnect. The contract is chosen by what the host answers,
  not by a version string, with recorded targets `0.1.0-rc.6` and `0.2.0-rc.2`.
  The support page distinguishes captured contracts and provider-backed adapter
  outcomes from outstanding browser and platform acceptance.

### Changed

- DSH reconnects remove abandoned partial assistant output even when the durable
  history cursor is unchanged. Continued questions become answerable again when
  a turn ends before its claimed reply is admitted; queued later replies and
  durable answers retain their protection against duplicate submission.
- Model pickers and slash-command catalogs refresh independently, so an optional
  command lookup cannot delay an available model picker or its retry schedule.
- DeepSeek Harness `0.2.0-rc.2` now consumes captured assistant streams and
  timed/continued questions, retains pending decisions through follow-only
  recovery, and resumes already attached sessions after re-enrollment. A fresh
  carrier resets exhausted transient follow retries while terminal session
  refusals remain withdrawn. Native preset catalog refreshes also resist late
  replies that would restore obsolete or removed choices, and a fresh
  authenticated handshake reloads presets after credential renewal.
  Prompts and commands waiting on catalog reads also stop across enrollment
  withdrawal, carrier replacement or connection close; a fresh user action
  remains available after recovery.
  Fresh prompt identities remain distinct across broker restarts, so a surviving
  native session cannot mistake a new queued or steering prompt for an old one.
  Authenticated service faults follow owned-host
  recovery instead of being misclassified as enrollment faults.
  Forwarded native agent errors retain their original failure details.
- Model and reasoning selections submitted with a native DSH rc.2 command now
  apply to the next prompt, matching the native client. Compaction retains the
  host's own summarization-model policy and does not forward the selected effort.
- Non-image DSH attachment refusals now identify cosyncing's adapter limitation;
  the rc.2 host has its own file upload surface.
- DSH current-model and workspace information now reaches cold and attached
  sessions. Native queue cancellation and archive changes converge without
  treating an inactive agent as a deleted durable session. Malformed roster
  responses cannot falsely prove removal or healthy service readiness. Image-only echoes,
  bounded durable image previews, and rc.2 tool-result content are preserved.
  The local `/steer` command sends text to a running rc.2 turn's next step. Native
  settings and plugin changes automatically refresh attached model, permission
  and command choices without reconnecting. Empty catalogs retract stale choices;
  a failed read preserves the last successful value for that surface.
  Cold discovery refreshes durable metadata beyond stale roster hints without
  activating an agent. Initial history waits for the authenticated event handshake,
  and native compaction removes shadowed messages while retaining its checkpoint. Provider-backed adapter turns supplement the scripted
  captures; visible browser, shared-client, and remaining platform acceptance
  are tracked separately.
- DSH tabs release live transport while offstage or hidden and explicitly
  reattach after a fresh foreground roster read, retaining their cached
  transcript and unsent draft. Foreground attachment fences a superseded queued
  background attach and waits for an in-progress transport close.
  Visible windows retain their subscriptions across input focus changes.
  Restored foreground pages also wait for the initial authoritative live-only
  attach instruction, avoiding a refused implicit join while the roster loads.
  The last foreground client's departure also releases the broker subscription
  after its reconnect grace, allowing pending decisions to return to the native
  host instead of retaining an invisible attention lease.
- Native DSH commands apply the selected permission preset before executing;
  a refused preset prevents the requested command. Managed startup keeps launch
  output flowing through enrollment while retaining fresh ownership proof.
- Enrollment takes effect without restarting the broker. `cosyncing dsh connect`
  and `cosyncing dsh disconnect` are read by a running broker the next time it
  needs the credential, so signing a host in connects it and disconnecting it
  withdraws the access rather than leaving a warm connection streaming on an
  authorization nobody holds any more. A replaced credential re-handshakes; a
  withdrawn one does not reconnect, even when its managed-launch token remains
  in memory. A refused enrollment waits for a usable replacement rather than
  silently exchanging that token.
- A DeepSeek Harness host that cosyncing cannot sign in to is left running.
  Missing, expired and refused credentials, an address the host will not answer,
  and an unreadable credential store are reported as their own diagnosis with
  the command that fixes them, instead of being read as a crashed host and
  answered by stopping a process that was working.
- `cosyncing dsh connect`, `dsh status` and `dsh disconnect` honour
  `COSYNCING_DSH_BASE_URL`. They previously targeted the default address even
  when the broker was configured for another one, which made them operate on the
  wrong host.
- Permission presets on a 0.2 host are read from the host's preset catalog.
  The per-session state carries only the preset in force, so the picker was
  empty and selecting the preset a session was already running was refused.
- A DeepSeek Harness session that a host stops following reports that instead of
  waiting out a timeout, and a stream the host keeps refusing is retried on a
  bounded backoff rather than reopened as fast as the process can spin.
- Reopening a DeepSeek Harness session keeps an approval or question that was
  still open on it, and an interaction no client is left to show is handed back
  to the host rather than answered on the user's behalf.
- Reading a DeepSeek Harness session's history twice returns the current
  transcript. A repeated read previously returned the snapshot taken when the
  session was first opened, so a compacted session kept showing its old
  conversation.
- A DeepSeek Harness host that has no workspace registered is no longer told it
  cannot create a session. A 0.2 host with an empty workspace registry creates
  sessions anyway, so the registry no longer answers the creation question;
  naming a directory the host has not registered is still refused.

- An Android update keeps downloading after you leave the app, with its
  progress in a notification. If it finishes while you are away, a
  notification says it is ready, and Android's installer opens when you come
  back to Cosyncing.

### Fixed

- A question card that had been answered, in the terminal or another app, still
  said "Awaiting answer" above the line saying it was settled. A settled card
  now says only that it is settled; a question still open in the terminal keeps
  the hint.
- A settled question card from Claude said the question was settled but not
  how it was answered, even on the device that sent the answer. It now shows
  the options picked, checked, and any typed answer as text, whether the
  answer came from the app or the terminal, and keeps showing it after a
  reload.
- A settled question card from Claude did not say who answered it, and read
  "Settled in your terminal or another app" even on the device that sent the
  answer. It now says "Answered in the app", "You answered it in your
  terminal" or that cosyncing stopped waiting, as an approval card does, and
  keeps saying it after a reload. A question closed with nothing picked, by
  Escape in the terminal or Stop or Dismiss in the app, says it was closed
  without an answer.
- The mode and model shown for a Claude session you are watching kept the
  values from when you opened it. A turn answered by another model now
  updates the model while the session runs. A mode changed in the terminal
  shows from the next prompt sent in it, because Claude records the mode with
  each prompt and not when you press Shift+Tab. After a plan is approved, the
  mode may not show until the next prompt, because Claude may not record which
  mode the approval chose. A subagent's model or mode is not shown as the
  session's.
- Opening the app at an address it has no page for, such as an old or
  mistyped link, showed an English-only error with a Home button that led
  nowhere. It now shows a page in your language with one button to Sessions,
  and the bare address opens Sessions.

- A DeepSeek Harness host started by cosyncing is now reachable. The managed
  start read the child's output once, before waiting for the host to come up, so
  a 0.2 host that printed its sign-in URL a moment later was never signed in to,
  and a healthy host was reported as having failed to start in time.

- Progress bars drew full from the start, so the Android update download,
  the context bar in a session's details and the artifact preview's loading
  bar never showed how far they had got. The bar now fills over a visible
  track.
- Picking another server from the switcher at the bottom of the sidebar did
  nothing: the menu closed and the client stayed on the server it was on. It
  now switches, and says so when a server can no longer be selected.
- A Codex session whose model no longer matches its profile no longer offers a
  terminal-sync command that would silently relabel it. Rollouts record the
  provider but never the profile name, so when the recorded model stops
  resolving to a profile the command now selects the provider by name when the
  daemon can resolve it from `config.toml`; when the provider lives only inside
  the profile's own file the app explains why no terminal can join it instead
  of offering a command the daemon refuses. Driving the session from
  Cosyncing still works in both cases.

## 0.6.3 — 2026-10-01

### Changed

- Reading a notification on one device now marks it read on your other
  devices too; security alerts stay unread on each device until read there.
  Notifications also clear themselves 24 hours after they last changed, along
  with their system notifications, so the inbox holds about a day of history.
- Settings drop their remaining cards, outlines and tinted boxes for plain
  rows under bold section headings, in one reading-width column. Choices
  that were chips, segmented buttons or radio lists are now a single select
  beside their label, moving under it on phones.
- The server row at the bottom of the sidebar opens a switcher listing every
  saved server, with Add server and Manage servers, instead of jumping to
  Settings. Settings → Servers lists saved servers as quiet rows with their
  address; the created and last-used dates are gone.
- Agents & Quota shows runtimes as single rows with a text Restart action and
  sets quota providers two to a row on wide screens. Every five-hour window,
  whatever the provider calls it ("Session", "Rolling (5h)", "5-hour window"),
  reads "5-hour", and scoped windows read "Sparks 5-hour". Each window shows
  what remains and when it resets; the per-provider "Updated … ago" line is
  gone, and a bar stays neutral until the window runs low.
- Agents & Quota shows the reset credits Codex and Claude Code hold, under
  their windows: how many are available and when the soonest expires, in amber
  in its last two days. The broker now forwards Tokdash's reset-credit block
  (Codex credits, and Claude Code limit resets from Tokdash 2.6.3); an older
  broker or Tokdash simply shows none.
- Settings → Display is one page, from the broadest choice to the finest:
  Appearance (mode, theme, text size, density, language), Conversation
  (message text, spacing, reading width, tool display), Session visibility
  and the indicator legend. Appearance and Tool display no longer need a
  separate page.

### Fixed

- Back on Android no longer closes the app from Settings, Notifications or
  Connection. It returns to the page they were opened from, through Settings
  first when you are on one of its pages. On phones and other narrow windows
  these screens now fill the window with a Close button in place of the menu
  button.
- On Android 14 and later, dismissing the "Staying connected for notifications"
  notification brought it back every time Cosyncing returned to the front. It
  now stays dismissed while the background connection keeps running.
- Notifications that need a response, unread completions, and problems can now
  be dismissed from their row, and Clear all at the top of Notifications clears
  every notification at once, with Undo. Before, only Recent activity could be
  cleared, so stale requests and alerts piled up, and a long history made the
  page freeze because every notification was drawn at once. It now draws only
  the rows on screen.

## 0.6.2 — 2026-09-30

### Fixed

- A broker holding a long notification history no longer stops responding for
  up to half a minute about once a minute. While it was unresponsive, sessions
  showed Reconnecting or failed to load, and every client, request and live
  stream waited. The notification scheduler now skips notifications it has
  already delivered without copying its whole store, combines back-to-back
  runs, and lets other work run while it checks. On a store of about 1,700
  notifications, one check fell from about 14 seconds to about 0.1 seconds.
- Turning on notifications in a new browser no longer makes the broker spend
  about a minute recording, and writing gigabytes to disk for, every retained
  notification the browser would never show. A browser is only alerted to
  what happens after it registers, so the broker now keeps no delivery record
  for anything earlier. Native apps still receive an alert already under way
  when they register.

## 0.6.1 — 2026-09-30

### Changed

- Agents & Quota now shows only quota windows; token usage is in the Usage
  overview. The Usage overview's day view no longer shows a day streak, a peak
  day or a weekday chart, which a single day cannot fill. The report, its
  project leaderboard and share section, and the workspace overview drop their
  footnotes on project attribution, export file counts, day boundaries, the
  agent-time estimate and source counts; the agent-time rule stays on its
  tooltip. Muse Code and Devin CLI rows show their vendors' marks, and MiMo
  shows its two-line favicon instead of a squeezed wordmark.
- Pending work has one name per kind on both the overview and Notifications:
  "Waiting for you" (questions and approvals), "Unread completions", and
  "Problems" (failed runs and security or server alerts, formerly "Action
  required", which read like a second name for requests). The "Needs
  attention" grouping is gone: the overview opens on Waiting for you, and the
  Notifications heading names the selected filter and its count.
- On Android, a new app release is offered once in a dialog with Later, instead
  of a banner that stayed over every screen and could not be dismissed. Closing
  it, including with Back, keeps the update in Settings → General, whose entry
  still carries the update dot.

### Fixed

- On phones and other narrow screens, reopening the sidebar after opening a
  session from it now keeps the projects and subagent groups you had open,
  instead of collapsing every project again.
- A session that finishes more than once is listed once in Notifications and
  in the overview's Unread completions: its newest outcome replaces the earlier
  ones, as it already did in the system notification center.

## 0.6.0 — 2026-09-29

### Changed

- The Flutter workspace now keeps session tabs visible, including a single
  open session, and offers an overview plus Close all with Undo. Closing a tab
  leaves its session running. The sidebar stays beside Notifications and
  Settings too; phones and other narrow screens open the same sidebar as a
  drawer from the menu button instead of a bottom navigation bar.
- The sidebar roster starts with every project collapsed and marks a project
  that needs input or has finished work with a single dot. A project's path
  appears on hover; long-press or right-click opens its menu (new session,
  rename). Compact rows use original harness logos and preserve subagent
  hierarchy with independent parent status and descendant attention cues.
- Conversations use a compact context header and composer with directly
  accessible model, permissions, microphone, context usage, Send and Stop.
  Display settings independently persist conversation text size, spacing and
  reading width. Status indicators are static. Flat White Minimalist is the
  new default palette; the new Quiet Workspace palette and bundled Lato
  typography support light and dark appearances, and previously selected
  palettes remain available.
- Notifications show requests and unread completions above recent activity,
  with independent filters. Activity read/clear actions preserve pending
  requests, and clearing offers Undo before synchronizing its exact event
  snapshot. Opening a session continues to read its completion notifications.
- Settings retain category-to-detail navigation on phones and show a category
  rail on wide screens. Agents & Quota uses branded provider identities;
  Usage overview adds a day range, period-aware charts, ranking details,
  the complete sortable agent table on phones and period-scoped CSV export.
- Notifications are now configurable per type, in three families: Sessions
  (permission requests, questions, finished and failed turns, finished goals,
  failed scheduled messages), Security (security alerts, new devices), and
  Server (server problems, runtime updates, usage running low). On Android each
  type is its own notification channel in system settings; on other platforms
  Settings has a switch, a sound option, and an "event type only" option per
  type. Runtime updates and usage are off by default. The Server no longer
  raises "Session sync degraded", which fired on every ordinary session exit;
  ones left by an earlier version are resolved when the Server starts.
- A notification's title is its event type and its body is the truncated
  session title. A newer turn outcome replaces the session's previous
  notification instead of stacking.
- Each notification is now sent once. An unanswered permission request or
  question used to alert again after 15 minutes, 1 hour and 7 hours, then every
  6 hours for as long as it stayed open, and a pending runtime update or server
  problem every day, so a few forgotten requests could alert every few minutes
  between them. An open request stays in the inbox until it is answered, and a
  server problem that gets worse still alerts. This needs a Server from this
  release.
- Opening a session, or tapping its notification, marks its finished and failed
  turns read and clears their notifications. A permission request or question
  answered anywhere, including in the agent's terminal, clears its
  notification.
- Reading or dismissing a notification's event on one device now clears that
  notification on your other devices, and a Claude session continuing on its
  own after a background task no longer notifies "Turn finished". Both need a
  Server and clients from this release.
- In a browser, notifications now arrive with every Cosyncing tab closed. The
  web app registers with the Server that serves it, which sends each
  notification through the browser's push service, end-to-end encrypted to the
  browser and carrying only what the notification shows. It needs a Server from
  this release, and follows the same per-type choices; other paired Servers
  still notify only while a tab is open.
- A first-run card offers system notifications once a Server is paired, and
  turning them on asks for OS permission in the same tap. Settings shows the
  permission state with guidance when it is refused, sends a test notification,
  and reports what the operating system did with the last one. A permission
  request or question the system refused to show before notifications were
  allowed is shown once they are; finished turns stay in the inbox.
- On macOS and Windows, closing the window now keeps Cosyncing running so
  notifications still arrive: in the Dock on macOS (quit with Command-Q) and in
  the notification area on Windows (quit from its icon's menu). Starting
  Cosyncing again on Windows shows the copy already running instead of opening
  a second one. Settings → Notifications has a switch to quit on close instead.
- On Android, Settings → Notifications has a "Stay connected in the
  background" switch, off by default. While it and notifications are on,
  Cosyncing keeps running after you leave it or swipe it away, so notifications
  arrive without a push service. Android shows a silent notification while it
  runs, and it uses more battery.
- A fling now loads the earlier or unloaded messages it reaches, as a drag
  does, instead of stopping at the edge of what is loaded.
- While newer messages load below you, the loading row says "Loading newer
  messages…", in all five languages.
- Earlier and newer messages now load ahead of you according to how fast you
  scroll and how quickly the Server has been answering, from one to three
  screens before you reach them. They used to load after every short scroll,
  up to five pages ahead, and kept loading while you held still. Nothing more
  loads once you stop. A fling loads at most two pages beyond where you last
  scrolled yourself. After loading in one direction, turning around waits for
  half a screen before loading in the other. A page that timed out or could
  not be sent is asked for again after 0.5, 1, 2 and 4 seconds while you are
  still near it. A page the Server refuses, including for a resource limit,
  waits for you to retry it. In a Linux profile build, a fling through a long
  session asked for up to 20 pages at once and now asks for at most one.

### Fixed

- The macOS shell installers no longer stop with an `unbound variable` error
  after placing the broker in a UTF-8 locale, regardless of the selected
  language. The all-in-one installer can continue to install the desktop
  client and offer setup and pairing.
- Installing a second Server on Windows next to one already running in WSL stopped
  with "port 7734 is already owned", because Windows republishes the WSL broker's port
  on its own loopback and setup read that as a competing broker it must not displace.
  Setup now asks the operating system who owns the listener: proven to be the WSL relay,
  it is treated as a broker in another environment, so the Windows install is offered the
  next port and the WSL broker keeps running. A broker setup cannot place still has to be
  stopped explicitly.
- Switching themes in the Flutter client applies in one step, rather than
  through a fade that re-rendered every screen for each of its frames,
  including hidden session tabs. Settings → Usage overview appears at once,
  adds its lower sections over the next few frames, and no longer lays out its
  share previews again on every rebuild.
- Finished and failed turns of Cline, Grok, Reasonix and Kimi sessions sent
  from Cosyncing now notify. These integrations reported a turn only when it
  ended, which the Server never counts as a turn it saw run, so they never
  raised "Turn finished".
- A session named in Cosyncing, when it was created or renamed where the agent
  has no rename of its own, now notifies under that name instead of the
  agent's own title.
- A Kilo turn that called tools notified "Turn finished" after every tool-calling
  step while the agent kept working. Only the step that ends the turn notifies now.
- After a Server token was pasted on the connect screen or in Settings, notifications
  stayed silent until the page was reloaded or the app restarted: the notification feed
  kept using the Server entry from before the token, so every request it made was refused.
- A device asking a Server with a token the Server refused (a browser tab opened before
  the token was saved in another tab, or a device whose token was revoked) asked again
  every minute for as long as it ran, and the Server raised "Repeated broker
  authentication failures" every hour. It now asks again only when the app returns to
  the foreground, and a token saved in another tab is picked up then.
- Android release builds shipped without the notification icon, so every
  notification failed to post. The icon is now kept, and the Android build
  fails if it is missing.
- Quiet notification types on macOS now show a banner instead of arriving
  silently in Notification Center.
- Windows notifications now leave Action Center once they are read or
  answered, and a newer one replaces the previous one instead of stacking.
  Toasts left by an earlier client are cleared once on the first start.
  Windows toasts show the Cosyncing logo, clicking one brings the window to
  the front, and clicking one after Cosyncing has quit starts it and opens
  that event. Settings reports "Denied" when notifications are turned off for
  Cosyncing in Windows settings, instead of claiming they were shown.
- Browser notifications now work under the app's `/cosy/` address. Clicking one
  focuses the Cosyncing tab and opens its event, or opens Cosyncing on that
  event when no tab is open. Notifications clear when their event is read or
  answered. A tab restored in the background now gets system notifications
  instead of in-app banners nobody sees, and several open tabs no longer
  notify twice for one event. A page served without HTTPS says so instead of
  reporting "Denied".
- Notifications now work on a device whose system language is not one
  Cosyncing ships (English, Chinese, Japanese, Korean, or Spanish) when no
  language is chosen in Settings. The notification service failed to start
  there, so nothing was notified and the notification inbox stopped updating.
  It now uses the first shipped language in the system's list, or English, as
  the rest of the app already did.
- Every Codex goal now notifies when it finishes. Previously only the first
  goal in a session did, because Codex gives each goal in a thread the same
  key. A Codex turn that runs again after it finished also notifies again.
- Scrolling up through a long session no longer loses your place. The session
  view kept only the newest 100 transcript rows, so once the 101st new row
  arrived the row you were reading could leave memory and earlier history was
  replaced with a "reconnect to recover" marker. It now holds up to 500 rows
  and about 4 MiB of decoded content. When it must drop rows, it first drops
  whole pages far from where you are reading and leaves a "Load earlier" marker
  that restores exactly those rows. The row you are reading is kept. Rows no
  reload can return, such as approval cards the agent never saves, stay beside
  that marker and return to their place when the page reloads. Only when the
  window is full of them do they give way, and a notice then says that rows
  that were never saved were released and cannot be restored. An approval or
  question card still waiting for an answer does not give way to the budget: the
  window keeps the newest such cards, up to 16 and a quarter of its decoded
  budget (always at least the newest one), so you can still answer them. A card
  answered or withdrawn while this device was disconnected, which the Server no
  longer sends after the reconnect, shows "No longer waiting for an answer." with
  its controls off and no longer counts toward those 16, until the agent sends it
  again or its answer arrives. Rows that
  arrived live since the last history frame have no reload boundary until the
  broker names one (see the next entry). With an older broker, up to 400 of them
  are kept, and only beyond that do the oldest still need a reconnect. A single
  row with an extremely long body shows a flagged, readable prefix instead of
  crowding out the rest of the transcript.
- With a current broker, ordinary use no longer leaves gaps that need a
  reconnect: long live output while you read far back, repeated reconnects,
  and scrolling back and forth through a long session. The client asks the
  broker to name reload boundaries for rows it received live after 50 rows,
  about 1 MiB, or the end of a turn, so those rows can be dropped and reloaded
  like any other page (broker contract revision 28). It asks once per boundary,
  and when an answer names none for them (the agent has not saved them yet), it
  waits for as many rows again before asking. A live update to a row held
  further back, such as a tool call becoming its result or a plan being updated,
  changes that row where it is instead of adding a copy, and a saved row with no
  key, such as an error card, is shown once. A reconnect that cannot replay
  everything saved while the socket was down keeps the pages you have already
  read. The rows in between load as you scroll toward them from either side.
  Scrolling down toward dropped rows now loads them too, starting with the rows
  next to the ones you are reading. Jumping to the latest rows is still the
  explicit control. Rows that were never saved, such as approval cards or a
  prompt not yet written to history, keep their place through all of this,
  after the saved row they followed, including one shown right after an error
  card. An approval's answer stays below its request after a queued prompt is
  taken. A resync that replaces the transcript drops the approval cards it does
  not restate, and says so. The client uses this only where the broker offers it.
  Older brokers keep the previous behaviour. A Cline session driven through its
  Hub also keeps it once it has streamed a row its saved history keys
  differently: a reply from another client, text after a tool the model runs
  itself, or output after Drive was demoted. A refused history read no longer
  shows a "send failed" error or clears a retry notice. A position the broker
  no longer has, for example after the session was rewound, stops only the
  range it bounds, which says it cannot load and offers no Retry; every other
  range still loads.
- When the broker no longer has the position the transcript would reconnect
  from (the session was rewound or rewritten), the client attaches again at
  once instead of leaving the newest rows without reload boundaries until the
  next reconnect. It does this at most once per connection and at most once
  every two minutes.
- A boundary refresh the broker never answers no longer stops the client asking
  for boundaries for later live rows: after 30 seconds it asks again once more
  rows arrive or the turn ends, and still accepts the late answer if it comes.
- An error card or another saved row without a key is no longer shown twice
  after the broker resyncs the session while you are reading further back.
- Reattach and resync now send the same size of history frame as "Load
  earlier" asks for: at most 100 rows. A resync used to send 500. Attach and
  resync frames also carry at most 2 MiB of decoded content, measured on the
  frame each connection actually receives. "Load earlier" pages are bounded by
  row count only. When the broker cannot index a session's history, it still
  sends the newest rows, up to 4 MiB. A history frame now names the boundary
  after its newest row whenever the broker can page back from it (broker
  contract revision 28). The client can then drop rows from that frame and
  reload them later without a reconnect. Boundaries count only transcript rows.
  The state an agent restates at the end of every read (a queued prompt, an open
  approval, an unfinished run's summary, a token reading) stays out of them
  until a transcript row follows it, and is sent after the frame instead, so an
  idle session keeps its boundaries after a prompt. Rows dropped from a frame
  without the boundary need a reconnect to recover, as before: that includes
  frames from older brokers and the unindexed fallback. The same revision adds a
  `history-refresh` request, which the broker answers with the rows saved since
  the client's reconnect cursor and the boundaries after them, and forward
  paging through a `history-page` with `direction: "newer"`. A history frame
  advertises both with `newerHistory: true`. While a turn runs, every attach,
  reconnect, resync and refresh frame, and every forward page that reaches the
  newest rows, stops before the newest reply and the tool calls before it,
  which the agent may still rewrite, and sends those rows after the frame.
  OpenCode and Kilo reserve each tool's result position as soon as it starts,
  so parallel tools finishing out of order keep every history boundary valid,
  even after hundreds of later rows. Completed tool outputs stay within the
  frame's size limit. Unfinished result positions are hidden and reloaded after
  reconnect to recover completions missed while offline. A
  forward page that would come back empty without reaching the end is refused
  as a changed source, which the client retries after a pause. A run's
  summary counts by its identity, so an OpenCode or Kilo turn of several steps,
  which rewrites each step's summary when the turn ends, keeps every boundary
  named during it. Refreshes of an unchanged history share one read, and forward
  paging works while the agent is still writing the session. An OpenCode
  session saves many writes under one revision, so a history the broker read
  earlier could be missing rows it had since received live: a refresh then came
  back empty, and a boundary another client had been given was refused as gone.
  The broker now reads the session again in those cases. Older clients never
  send either request and are unaffected.
- A finished OpenCode or Kilo tool call no longer stays on screen as running
  after its page reloads: saved history now keeps the call beside its result,
  as the live view shows it.
- Pi, OMP and Cline (Hub) sessions no longer show streamed replies, reasoning or
  sent prompts twice after reconnecting, and refreshing their history is no
  longer refused: live rows now carry the same identity as the saved
  transcript.
- Commands, file edits, image views, MCP calls and web searches that Codex runs
  inside a code-mode step, and shell commands you run yourself in a Codex
  session, now stay in the session history after a reload or reconnect, shown
  as they appeared live, instead of disappearing once the live view is gone.
  After upgrading, a reopened code-mode Codex session reloads its history once.
- Watching a Kilo Code session no longer reloads its whole history on every
  read once a turn has written anything, and paging and refresh keep working
  for it. A Kilo Code session driven from the app is no longer switched to
  watch-only when a step finishes during a turn.
- Reconnecting to an Antigravity session no longer reloads its whole history
  after every new step. Finished background tasks now appear where they
  finished, and a prompt still waiting to be delivered shows as queued.
- Reasonix tool calls no longer disappear from a session's history after a
  reload; each call shows next to its result, as it did live.
- Codex reasoning now appears in session history and when you reconnect, in
  both older and newer Codex rollout formats. It is shown once per reasoning
  step, and no longer disappears or is flagged as never saved once the live view
  is gone. After upgrading, a reopened Codex session reloads its history once.
- A client that reopens a large cached transcript now reattaches with a fresh
  history frame rather than resuming onto rows whose boundaries it no longer
  holds. A cached transcript that was trimmed to fit the local cache no longer
  offers a "Load earlier" cursor that would have skipped the trimmed rows.
- Reading back through a long session no longer moves what you are reading.
  The message on screen stays where it is when earlier or newer messages load
  above or below it, when distant messages are unloaded to keep memory
  bounded, when a message above it grows (a tool result arriving, a tool
  opened), while a reply streams in at the end, and when the window is resized
  or the text size changes.
- Loading history no longer interrupts scrolling: a drag keeps following your
  finger and a fling keeps its speed while a page of messages arrives.
- Selecting text by dragging against the top of the transcript while earlier
  messages load now selects and copies every message in between. The
  selection could lose its start or leave messages out of the copy.
- Following a reply as it streams in no longer drops most frames. Every
  chunk rebuilt the reply from scratch and laid out all of its text again,
  and a thinking row you had opened while it streamed closed on the next
  chunk. The reply now keeps its row and only its growing end is laid out
  again. Formatted text and highlighted code are kept for messages that come
  back into view, within a fixed memory budget. In a Linux profile build,
  frames drawn within 16.7 ms rose from 15% to 99.6% while following a
  streaming reply, and from 81% to 99.3% while reading far back during one.
  In a web profile build without a GPU, the median frame while following a
  reply fell from 60 ms to 20 ms.
- Selecting text while a message with a link was being updated, for example
  while a reply streamed in, no longer fails with an error.

## 0.5.13 — 2026-09-23

### Fixed

- Codex daemon restart recognizes the native `--managed-daemon` launch marker
  while retaining support for older launch formats and all process-ownership
  checks.
- A Take over refusal now distinguishes an unverifiable Codex daemon owner from
  a confirmed competing writer, instead of showing the same Codex Desktop
  warning for both cases.
- `cosyncing doctor` reads a Codex control socket that the runtime publishes as
  a symlink, and proves the live listener by the socket it resolves to. A
  healthy daemon no longer reports an unsafe file type, while an alias that
  dangles or reaches a non-socket still fails.

## 0.5.12 — 2026-09-22

### Added

- Codex background command cards in driven and shared-runtime sessions show
  running work, available output tails, and exact exit results. Commands can
  finish after their turn ends; known results can be recovered after a client
  reconnects to the same runtime. Availability follows native capabilities,
  with no new Codex version minimum. See the [capability limits](protocol/adapter-support.md#codex-background-commands).

### Changed

- The interactive signed-release upgrade confirmation now selects Yes by
  default, so pressing Enter starts the download, verification, switch, and
  health check. Other destructive confirmations continue to default to No.
- Only the most recent background commands carry an output preview. Every
  running command still shows a card with its status and elapsed time; a session
  holding many long-lived jobs at once no longer sends a preview for each of
  them on every history load.
- Managed DeepSeek Harness 0.2 launches include `--no-open`, preventing browser
  tabs during automatic startup and retries. Automatic launch is disabled for
  0.1.x until a browser-suppression flag is verified; existing user-started 0.1
  hosts retain their integration. The new 0.2 transport and isolated contract
  capture tooling are foundations for the migration; session synchronization
  and Drive against 0.2 hosts remain unfinished.

### Fixed

- Codex sessions remain attachable when the native runtime exposes its control
  socket through a symlink. Background reconnects track the resolved runtime
  without weakening process-stop ownership checks.

- Codex command results remain available after reconnect until dismissed.
  Reconnecting also clears stale running command cards after the broker's
  bounded recovery ledger is evicted or restarted. This surface uses client
  contract revision 26; older clients retain their existing Codex functionality.

- A Claude subagent now keeps its Working badge while it is busy but quiet. A subagent's
  session writes nothing for the whole duration of a single long step -- a test suite, a
  build, a long thinking pass -- and the roster read that silence as Idle after two minutes,
  so a subagent reviewing a change set could look finished while it was still reading it,
  even though its parent session correctly showed Working because of that same subagent. It
  now stays Working while its own unfinished step is still open, bounded, so a subagent that
  stops reporting stops claiming to work on its own. The card for that subagent inside the
  parent session already allowed the long step; the roster row no longer disagrees with it.
- A finished background command card stops inventing a duration. A command that
  reported how long it took showed that figure and held it; a command that
  reported none showed a clock that started the moment the card was drawn and
  ran upwards for as long as the card stayed on screen. It now shows no duration
  at all rather than a made-up one, and a running command still counts.
- A background command is no longer marked finished by text that only looks like
  a completion. A pasted transcript line naming a running command could report
  it as successfully finished, because naming it was treated as evidence that it
  had ended. A completion now has to agree with the launch it reports on, and a
  truncated or partial one is ignored.
- Progress output that redraws one line renders as the line a terminal would
  show, instead of every frame it ever overwrote joined into one line long
  enough to fill the command's whole output preview on its own. A download bar,
  a compiler, and a test runner that repaints no longer push each other out of
  view.
- The web UI now shows a background command's result. It rendered a running
  command as a generic background agent and removed the card the moment the
  command stopped, so the exit code and the output tail -- the facts the card
  exists to deliver -- never appeared, and a failed job looked the same as one
  that never started. A finished command now stays until it is dismissed, and a
  card the server withdraws is removed on its own.
- A running subagent is no longer reported finished by a completion notice that
  appeared in another command's output. A background job whose own output quoted
  a completion notice -- a log tailer, or a search over past sessions -- ended an
  unrelated subagent's card. Only a notice the agent itself raised counts.
- A background command started from a driven session can now be withdrawn when
  it goes silent. Driven sessions record no launch time of their own, and the
  rule that retires a command with no remaining sign of life treated a missing
  launch time as no evidence at all, so such a card could sit at Running for the
  rest of the session however long ago the work stopped.
- Dismissing a running background command now also clears the badge that points
  at it from the Status, Files and Terminal views. The badge counted commands
  the band had already been told to hide, so it could not be cleared until the
  command itself ended.
- A background command that finished without writing any output now says so,
  instead of reporting that its progress remains live until the server reports
  completion -- beside the Done pill and measured duration of the completion it
  had already reported.
- A background command's output preview reads only the file the command itself
  writes, and only inside the directory the tool owns for it. A launch that
  pointed its output somewhere else -- including through a link, including at a
  file that had not been created yet -- no longer has that file's contents sent
  to everyone watching the session.

## 0.5.11 — 2026-09-21

### Added

- Two commands for operators and scripts ask the two questions that were being
  conflated. `cosy status --json --readiness` answers only "is this broker
  answering on its own loopback port", and waits a bounded time for the answer;
  `cosy pair --status <pairing-id> [--timeout <seconds>]` asks the broker what
  became of one pairing offer and creates nothing, reporting `accepted`,
  `pending`, `expired`, `not-found`, or `unverifiable`.
- Shell commands an agent runs in the background now appear as a live card in
  the session, alongside goals, plans and subagent activity. The card shows the
  command, how long it has been running and the latest lines of its output, and
  reports how it ended -- including a non-zero exit code, and including a
  failure the session never mentioned. Until now the transcript recorded the
  launch with an empty result and never updated it, so a job that ran for forty
  minutes looked the same as one that never started. The card stays after the
  agent goes idle, because the command does too, and it stays after it finishes
  until dismissed. A command that leaves no sign of life for long enough is
  withdrawn rather than left claiming to run, and a job that finishes after
  several shorter ones still delivers its result. Live completion bursts retain
  every result, and output previews retain the tail of long lines. Available
  for Claude Code in both observed and driven sessions. Broker contract revision
  25; older clients show the card without the output preview.
- The usage report keeps finished windows on disk for up to 24 hours, avoiding
  repeat scans after a restart. Stored reports are checked against the reporting
  runtime and baseline pricing identity before use, with a five-minute identity
  memo. Historical windows are refreshed upstream when rebuilt.
- The shareable usage image can now be shared from Android, alongside desktop
  and the web UI.

### Changed

- Usage rankings show the top five agents, models, and projects, on the usage
  overview, under Settings → Agents, and in the shareable image. Settings →
  Agents shows each agent's logo, matching the overview.
- By agent now lists every tool the machine reported. The table used to lead
  with the coding-agent classification and fold the rest behind an expander,
  which hid a reader's own agent whenever the upstream report did not count it
  as one.
- Cost figures no longer carry the "API list prices — not your bill" note. The
  qualification is explained in [Usage reports](usage-reports.md) rather than
  repeated on every surface.

### Fixed

- The one-line installer's pairing handoff no longer depends on one lucky
  sample. It used to probe the full `status --json` report, which also reads the
  session roster; on a broker in daily use that read opens a whole-roster sweep,
  so the readiness check added to the very load that made the broker look
  unready, and a single multi-second stall could skip the handoff of an install
  that had just succeeded. The client then sat on "Connect this device" while the
  terminal reported a finished install. Readiness is now its own roster-free
  command that waits, `pair` waits out a busy identity read instead of reporting
  the broker absent, an unanswered offer request is named rather than retried as
  though no offer had been created, and after launching the client the installer
  asks the broker whether that specific offer was accepted instead of guessing
  from an offer file the client deletes before it authenticates. It now says
  `the broker accepted peer <device>`, `not paired yet`, or `acceptance could not
  be confirmed`, and leaves the same bounded record in
  `$COSYNCING_HOME/logs/pairing-handoff.log` without the pairing payload. The
  first of those is the broker's own record and not a claim about the client,
  which saves its credential afterwards in its own process. A reply that could
  not be used, and an offer this machine had nowhere to write, are each recorded
  as that failure instead of as an offer created. An offer whose confirmation
  went silent is reported as unverified rather than as still waiting. An endpoint
  that answers as cosyncing without accepting this installation's credential is
  reported as a credential fault on that endpoint rather than as a foreign
  service, and without a claim about whose broker answered: a second installation
  behind a port relay says exactly the same thing, so the guidance points at the
  listener that owns the port instead of at `setup`.
- An expanded live-state card now shows its real state. The card in the session
  band reported "Running" with a running icon whatever the underlying work was
  doing, and its elapsed time kept climbing after the work had finished, so a
  failed subagent read as one still in progress.
- Usage-report caching retries failed identity reads, warms memory after verified
  disk hits, and preserves the original report timestamp. Scans whose runtime or
  pricing identity changes are not saved to disk. Incomplete or malformed stored
  reports are rebuilt, and historical corrections no longer remain hidden by an
  indefinitely cached window.

## 0.5.10 — 2026-09-19

### Fixed

- Installer pairing now keeps an exclusive, recoverable claim while a newly
  started broker becomes responsive. Native clients retry transient startup
  failures instead of losing the one-use offer and falling through to manual
  authentication.
- Settings → Agents no longer reports "Activity check unavailable" for a managed runtime
  that is up to date. The server measures session activity only before applying a pending
  change, so a current runtime has no activity to report.
- The per-runtime restart is now offered on any server-managed runtime when nothing is
  pending, as Force restart. A wedged Codex daemon — one whose terminal will not start, or
  whose new sessions fail — reports no pending change, which is exactly when the control
  used to disappear.

## 0.5.9 — 2026-09-18

### Added

- Native clients now check the signed stable release channel independently of
  broker connectivity and show their installed version under Settings →
  General. Android can install the verified APK in-app; Linux, macOS, and
  Windows open the matching download in the browser. Available updates add an
  attention dot to Settings and General. The web UI remains self-updating and
  does not show native-client controls.

### Changed

- Installation guidance now identifies Windows 11 x64 as the supported Windows host and warns
  Windows 10 users not to disable Microsoft Defender to force an installation it may classify as
  a Trojan.

### Fixed

- Linux desktop clients verify that the system keyring can persist credentials
  before consuming an installer's one-use pairing offer. WSLg startup retries
  briefly while Secret Service becomes ready and shows a recoverable setup
  error instead of falling through to an unexplained unauthenticated state.

- Codex sessions no longer remain Working after the daemon reports Idle when the matching completed
  turn is available only through paged history or the durable rollout.

## 0.5.8 — 2026-09-17

### Added

- The sideloaded Android client checks the stable GitHub release channel at
  startup. When a newer accepted APK exists, it can download the exact signed
  artifact and open Android's installer; Android still requires the user to
  approve the installation and, when needed, allow Cosyncing as an install
  source. Other client update paths are unchanged.

### Fixed

- Session roster rows again show compact model names for harnesses that report
  a model identity without a separate display label. Full technical model IDs
  remain confined to tooltips.
- Standalone installers accept applications replaced by a verified in-app
  upgrade, and future bootstrap JavaScript upgrades keep both ownership
  receipts synchronized across success, rollback, and recovery.

## 0.5.7 — 2026-09-17

### Fixed

- Linux and macOS shell installers register `cosyncing` and `cosy` in Bash/Zsh
  startup files, using the selected Bun runtime and printing an activation
  command for the current terminal. Existing startup content is preserved.
- Agent CLI readiness probes no longer block unrelated broker requests while
  native processes start. Version and write-authority checks remain enforced.
- Large Claude Observe histories yield while reading and mapping records, and
  recently opened histories reuse parsed records when the transcript grows.
- Returning to a session refreshes the roster without waiting for agent
  creation-readiness checks.
- Archived Codex sessions skip irrelevant filesystem presence lookups, and
  replayed resolved requests avoid copying the attention store for no-op updates.

## 0.5.6 — 2026-09-15

### Added

- Codex non-blocking questions (`request_user_input_async`, Codex 0.154+) now
  render as the shared question card while Codex keeps working. The session
  keeps its working/idle status instead of switching to Needs input; answering
  sends the reply as a follow-up user message Codex consumes at its next input
  boundary, and dismissing the card matches the terminal's unrecorded skip.
  Blocking questions (Plan mode `request_user_input`) are unchanged, including
  on older Codex versions. The broker/client contract gains an optional
  `blocking` flag on `question-request` (revision 24); older clients ignore it
  and render the same card.

### Changed

- The all-in-one shell and PowerShell installers ask for language before
  installation and carry the choice into setup without a second language
  prompt.
- Interactive setup offers another broker port when a different process
  occupies the configured port, suggesting the next available port and
  retaining the choice in configuration, service setup, and pairing URLs.

### Fixed

- Codex completion notices retain their opening event when the start response
  arrives before the start notification.
- Desktop installers complete automatic pairing when the local broker is ready
  but an agent-list or service-status check fails. Client handoff results now
  distinguish failed pairing from a saved credential.

## 0.5.4 — 2026-09-14

### Added

- Added provisional Cline support. Captured default-profile parent and subagent
  sessions remain read-only snapshots. Cline 3.0.61 or newer can also run
  app-created sessions through an isolated broker-owned Hub with Create/Resume,
  queued prompt reconciliation, Stop, per-tool approvals, create-time
  model/mode, shared cross-client Drive, live output/usage, and native rename.
  A replacement Hub epoch revokes Drive because native same-id reactivation
  retains unsafe stale pid/status metadata.

- Added provisional Grok Build 1.0.13-or-newer full sync: bounded Observe plus
  authenticated ACP Create/Resume, queued prompts, permissions, commands,
  model/effort/mode controls, cancel, context display, and shared cross-client
  Drive. Builds below the 1.0.13 floor remain Observe-only; newer ones drive.

- Added provisional Kilo Code 7.4.23-or-newer full sync. SQLite Observe remains
  process-free; an authenticated broker-owned host on dedicated port 4097 adds
  Create/Drive, prompt/cancel, per-tool approvals, model selection, native
  rename, live status, run summaries, tokens, cost, and read-only native child
  rows. Native tool display remains unsupported.

- Added provisional Reasonix 1.25.2 support: bounded local-store discovery and
  Observe, durable create/load through a lazy broker-owned ACP child, queued
  prompt reconciliation, answer/reasoning streaming, per-tool approvals, and a
  single cross-client Drive that fails read-only on detectable foreign
  transcript writes. Native per-write identity remains unmeasured.

- The client can create sessions with the new adapters, project their model and
  mode controls, retain composer drafts across navigation and reconnects, and
  keep an incomplete roster usable while slower discovery lanes finish.

### Changed

- Session-roster discovery yields between adapters and stops at a whole-sweep
  deadline. Large local stores no longer make broker health, paired clients, or
  live sessions wait behind a multi-adapter discovery cohort; unfinished lanes
  remain explicitly unconfirmed and use bounded carry.

- Short installer URLs at `cosyncing.com/install.sh` and
  `cosyncing.com/install.ps1`, plus their `install-server` variants. The website
  mirrors the accepted stable release's scripts; install instructions now use
  these URLs across all five README and website languages.

### Fixed

- Codex sessions driven through a private app-server hand control back before
  terminal sync. Restart now verifies that the previous daemon exits, shares
  concurrent restart attempts, preserves known version evidence for an
  unreachable daemon, and never force-stops one during an automatic update.

- `cosy status` preserves the runtime name and pending configuration details
  returned by managed-update checks instead of reducing them to aggregate
  counts.

- The Usage report uses its injected report clock consistently, so a skewed or
  differently-zoned device does not present a finished period as still active.

## 0.5.3 — 2026-09-12

### Added

- The first signed broker release, and with it the installer one-liner the
  installation docs have always named. `install.sh`, `install.ps1` and their
  `install-server` variants are published beside the release and reachable at
  `releases/latest/download/<name>`; until now that URL resolved to nothing,
  because no broker release had ever been published.

### Changed

- A release carries the broker as JavaScript. The signed asset set is
  `cosyncing-app.js`, the web sidecar, the four installers and the matching
  desktop clients — no compiled broker executable and no bundled runtime
  archive. You do not need Bun beforehand: an installer reuses a suitable
  runtime if the host has one and otherwise downloads the pinned upstream
  release, and the broker then runs under that separate Bun installation.
- An npm installation keeps package-manager ownership and updates through npm,
  unchanged. Only an installer-placed broker follows the signed release channel.
- Signed broker promotion stays bound to the trusted workflow revision when it
  verifies an older candidate.

### Fixed

- Shell setup commands print the Bun runtime that will actually run them,
  including when the installer downloaded Bun outside `PATH`.

## 0.5.2 — 2026-09-12

### Added

- One command installs the broker and the desktop client. `install.sh` and
  `install.ps1` now place the GUI client beside the broker, run `setup`, hand the
  client a pairing offer, and launch it. The client artifacts ship inside the
  signed broker release, so `SHA256SUMS` and the digests baked into the installer
  cover them exactly as they cover the broker's own files. A host with no client —
  Linux arm64, or a Linux box with no display server — says so and finishes as a
  server install. `setup` reads from the terminal rather than from the `curl | sh`
  pipe, so its plan-and-confirm still asks; a run with no terminal prints the
  command and stops instead of consenting for you.
- The broker-only installers keep their behaviour under new names,
  `install-server.sh` and `install-server.ps1`. All four are rendered from the two
  templates in one step, so a server installer cannot drift from the all-in-one it
  is a mode of.
- On its first launch after an all-in-one install, the client reads the pairing
  offer the installer left in `$COSYNCING_HOME/client-pairing.json`, imports it,
  and deletes it. The offer is one-use and expires in five minutes, exactly as
  `pair` issues it. An absent, malformed, or expired file is ignored.
- Added `install.ps1`, a PowerShell installer for the Windows x64 broker, published
  beside `install.sh` by the same release step. It verifies the release with the
  ECDSA P-256 signature the manifest is already signed with, places the JavaScript
  application and the web client under `%COSYNCING_HOME%\bin`, installs a
  digest-pinned Bun when the host has none new enough, writes a `cosy.cmd` shim, and
  prints the `setup` command. It refuses an elevated install, and refuses Windows
  ARM64 and an x64 process emulated on ARM64. Both installers are now documented in
  [installing with cosyncing's own installer](installation/script-install.md).
- Added omp (oh-my-pi) session discovery, Drive/resume, live bridge sync, model and
  command controls, New Session, setup/repair ownership, and client roster identity.
  OMP 17.4.2 or newer is required; older clients do not receive OMP roster rows.
- Windows x64 is a supported broker host. The npm package now declares `win32`,
  and setup, doctor, and broker startup all accept the platform natively rather
  than directing you to WSL. WSL remains supported as a Linux host.
- Added a Usage report under Settings: totals for today, this week, this month,
  this year, and all time, read from the host's Tokdash, with an activity
  heatmap, top projects, a working-hours profile, and export cards. The broker
  serves it read-only at `/api/tokdash/report`; project names are shown to the
  owner only. This raises the broker contract to revision 20, which a client
  needs before it can show the report. It does not move the minimum accepted
  client revision, which stays at 17, so a 0.5.0 or 0.5.1 client keeps working
  against this broker and simply does not offer the report until you update it.
- Artifact downloads resume. The broker answers `Range` on artifact downloads,
  so any client that speaks it — `curl -C -`, a download manager — can resume
  one. The app pulls an artifact in 512 KiB chunks instead of buffering the whole
  file, retries a failed chunk from where it stopped, and resumes at the same
  offset when its download ticket has to be refreshed mid-transfer. It also
  continues across attempts: cancel a download and retry it, or kill the app
  and reopen it, and the next attempt asks for the byte the last one reached
  rather than starting over. Each chunk is validated against the representation
  the download started on, so a file that changed underneath restarts cleanly
  rather than splicing two versions.
- A file the agent sent you now carries a "Sent to you" badge in the transcript.
  Files you attached, and files the broker surfaced because the agent wrote them
  into the workspace, are not badged — the badge means the agent chose to hand
  you that file. It survives a restart.

### Changed

- The broker collects session inboxes. A file you attach to a prompt is staged
  in `<workspace>/.cosyncing/inbox` so the agent can read it; until now nothing
  ever removed it, so a workspace accumulated every screenshot you had ever
  pasted. The broker now sweeps hourly: an attachment older than 14 days is
  removed, and an inbox over 256 MB or 200 files is trimmed oldest-first back to
  the cap, never below the newest 8 files. This reaches the inboxes that filled
  up before this release, not only new ones: a workspace with a live session is
  collected whether or not you have attached anything to it since upgrading. A
  file a staged upload still points at is never touched, and neither is an inbox
  reached through a symlink. `COSYNCING_INBOX_RETENTION_MS`,
  `COSYNCING_INBOX_MAX_BYTES`, and `COSYNCING_INBOX_MAX_FILES` override the three
  defaults; `COSYNCING_INBOX_RETENTION_MS=0` turns the sweep off.
- Claude Code and Kimi Code surface a deliverable the agent writes inside the
  session workspace as a file artifact, the way OpenCode already did. The rule
  is unchanged — the write must succeed, must be a deliverable rather than
  source churn, and must land inside the session's own directory — but the
  broker matched the tool name case-sensitively against `write`, and both agents
  report it as `Write`, so neither ever qualified.
- Prompt image attachments are bounded. A prompt carries at most 8 images within
  a 1.5 MB encoded budget, each at most 1 MB decoded, each needing a MIME type
  and canonical raw base64 — the same limits already applied to file
  attachments. An image over the line is refused with `ATTACHMENT_LIMIT_EXCEEDED`
  or `ATTACHMENT_INVALID` before its bytes are decoded, rather than being
  forwarded to the agent unchecked. An adapter without native file input refuses
  images outright instead of silently dropping them.
- Setup no longer reverses a permission repair. Tightening durable-state
  permissions is a monotonic action: it is applied once and is not undone if a
  later step fails, on every platform. Rollback still restores the file contents
  it found. Reversing a security repair would mean widening access again from a
  record written before the repair, which setup will not do.

### Fixed

- Scheduled messages work on a paired device. Reading the queue needs `observe`
  and changing it needs `drive`, instead of the owner credential no paired client
  holds. A scheduled send is a prompt with a clock on it, and `drive` already
  delivers that prompt immediately, so deferring it grants no new authority.
  Every paired device previously showed a permanent "server refused this device"
  error in each session, and re-pairing could not clear it.
- Surfacing a workspace file into a session needs the `files` role rather than the
  owner credential. The path is resolved against the session's own directory and
  checked for containment, so the route was held to a stricter bar than the
  boundary it enforces, and stricter than the uploads route beside it.
- Codex New Session requests JSONL history explicitly, so current Codex CLI
  versions persist empty sessions for discovery and resume before the first
  prompt.
- Broker startup respects the Windows default of disabled Codex terminal sync,
  including when setup persisted an enabled preference. The sync endpoint also
  rejects attempts to enable it on Windows. Explicit startup environment overrides
  still take precedence.
- The shell installers are `sh` scripts and say so. Their shebang read
  `#!/usr/bin/env bash` while the documented one-liner pipes them into `sh`, which
  on Debian and Ubuntu is dash. In the all-in-one, the probe for a terminal ran
  `:` with a redirection that fails when there is none — and a redirection error
  on a POSIX special built-in exits the shell, so dash killed the installer with
  status 2 and no message, after the broker was installed and before the line
  explaining that `setup` had been skipped. Every headless run on those
  distributions hit it. macOS never did, because there `sh` is bash.
- A client promotion no longer breaks every installed broker's update check.
  GitHub keeps one `latest` release per repository, and every broker compiles
  `releases/latest/download/release-manifest.json` in as its update channel, so
  promoting a client release with `--latest` moved the pointer to a release with
  no manifest. Client promotion no longer claims it; the broker release is the
  only release that may hold it.
- `cosyncing upgrade` works on Windows. The Scheduled Task does not run
  `%COSYNCING_HOME%\bin\cosyncing`; it runs a versioned copy under
  `%COSYNCING_HOME%\service\windows\versions\`, and only `setup` ever wrote
  one. So the swap replaced a file the service does not run, the restarted broker
  came back on the version it already had, and the post-switch health check
  rolled every upgrade back. `upgrade` now writes the new version root — the same
  writer `setup` uses, so it carries the new application, web client and service
  environment together — and points the service at it before the restart. If the
  candidate then fails its health check, the pointer goes back before the service
  is restarted, so the rollback restores the previous build rather than starting
  the new one. An interrupted upgrade is undone the same way from its durable
  journal. Installer plus `setup` remains a valid way to update; it is no longer
  the only one. The fix lives in the upgrader, so a host still on 0.5.1 rolls
  back once more; update that host once with the installer and `upgrade` works
  from there.
- A rolled-back upgrade no longer leaves files nothing owns. The rollback copy of
  the binary and the candidate's web client used to survive under
  `<home>/bin` with no receipt naming either, so `uninstall` reported a clean
  removal while both stayed on disk. Both are removed with the rollback, on the
  journal recovery path as well. A rollback copy an *earlier* upgrade left is
  untouched — that one is still measured by a receipt that is true.
- The web client an upgrade installs is owner-only on Windows. Its staging
  directory was created with a POSIX file mode, which Windows ignores, so the
  unpacked tree inherited its parent's access instead of carrying the protected
  descriptor every other directory cosyncing creates has. On Linux and macOS the
  same tree is now 0700/0600 rather than whatever the archive and your umask
  produced.

### Notes

- Windows ARM64 is not qualified yet and is refused, including an x64 process
  running under ARM64 emulation — which reports itself as x64, so the broker asks
  Windows what the underlying machine is rather than trusting the process. npm
  itself may still allow the package to be acquired there, because `os` and `cpu`
  are independent lists and no combination of them can exclude Windows ARM64
  without also excluding the supported Linux and macOS ARM64 hosts. The refusal
  happens before setup changes anything.

## 0.5.1 — 2026-08-29

### Fixed

- Full transcript resyncs now preserve newer live output and telemetry without
  duplicating raced streamed or keyless rows, and capped resets retain a valid
  cursor for loading earlier history.
- Transcript windows no longer label a locally evicted head as the start of
  the session.
- Focused text fields no longer lose bare shortcut characters such as digits,
  brackets, or AltGr input when the matching shortcut is intentionally
  suppressed.
- Claude sessions now keep truthful working and Drive state while background
  agents report back, render notification-led continuations as distinct turns,
  and close interrupted or failed live runs without leaving stale telemetry.
- The Claude composer context meter now reports current 200K or 1M usage across
  history refreshes and model-window changes.

## 0.5.0 — 2026-08-27

This release raises the minimum client contract revision to 17, so a 0.4.1 or
older client cannot drive a 0.5.0 broker — the pairing negotiates read-only and
session controls stay disabled. Update the client on every device. The web
client ships inside the broker package and always matches it.

### Added

- The client now offers Japanese, Korean, and Spanish UI locales, with matching
  localized READMEs and social banners. Typed connection, session, and schedule
  errors render in the active locale and update after a language change.
- Gated native-Windows broker foundations now cover command invocation,
  owner-only state, process ownership, Task Scheduler service management, and
  native qualification harnesses. Windows broker hosting remains disabled
  until the remaining adapter, CI, packaging, and enablement gates pass.
- Pairing offers accept an optional, one-time client-reachable broker URL and
  emit provider-neutral version 3 payloads while clients retain legacy QR support.
- Connectivity guides and copyable operator-owned proxy and tunnel examples are
  available under `docs/connectivity/` and `examples/connectivity/`.
- Setup and the READMEs now link directly to the connectivity guides and suggest
  a copyable agent-assisted handoff for Tailscale Serve, EasyTier, and other
  operator-owned routes. The Tailscale guide documents `--bg` reboot behavior.
- Keyboard shortcuts drive the session workspace. Native builds use Ctrl/Cmd
  chords and reset text size with Ctrl/Cmd+0. The web client uses bare keys
  where the browser owns the chord — 1 through 8 select an open session, 9
  jumps to the last, `[` and `]` cycle — and moves close and new session to
  Ctrl/Cmd+Alt+W and Ctrl/Cmd+Alt+N. A shortcuts help page renders from the
  same registry the bindings come from, and hides the chords a browser takes
  for itself.
- File paths in tool cards are clickable. A mention opens the session's Files
  tab on that file, at its line when the mention names one, and absolute and
  `~` paths resolve on the broker. Where the host's filesystem access is
  closed, mentions stay plain text and the Files surface says so once.
- Claude subagent sessions appear in the roster as observe-only child rows
  under the session that spawned them.
- Approval cards advertise only the decisions the agent accepts. Codex command
  requests can offer its persistent matching-command rule as a distinct third
  choice, while session-scoped harnesses retain “Allow for session.” Full
  command and reason text can be expanded and selected.
- Server owners can enable authenticated workspace browsing from Settings
  after confirming the remote file-access risk. The broker persists the gate
  and restarts; paired devices can inspect it but cannot change it.
- Antigravity (`agy`) is a shipped agent. Conversations are discovered from the
  CLI's own store and replayed read-only; `?mode=resume` drives one through a
  broker-owned `agy` child that starts on the first prompt rather than on
  attach. Two clients can share one Drive — the second is offered the join,
  receives the same connection, and sees prompts the transcript has not
  recorded yet — and a write from a terminal releases the session to it and
  says so. New sessions can be created from the app with directory and model
  choice; the pending roster row resolves to the CLI's own record on the first
  prompt. Model selection reads the CLI's live catalog: reasoning-effort
  variants collapse into one model with selectable low, medium, and high
  efforts, shown in the roster and the composer. Checkpoint summaries and
  stripped user-row metadata replay as decodable context events, and an
  attached session reports its control state. Doctor diagnoses it. Seven gated
  suites cover the store, the mapper, observe, drive, replay identity,
  registration, and the cross-client join.
- Kimi subagent sessions appear in the roster as observe-only child rows under
  the session that spawned them, replaying the child's own journal. A detached
  child that is still writing its journal shows as working — the child's own
  turn lifecycle decides — and an active child keeps its parent marked
  working.

### Changed

- Subagent subtrees in the session roster default to closed. The parent keeps
  its linked-session count chip, opening one is a saved per-parent choice, a
  search still reveals a matching child under its parent, and a working child
  still rolls its status up to the parent row. The cached startup pane folds
  the same children.
- New sessions open as soon as creation succeeds and the protected Drive attach
  starts. Slow agent bootstrap continues in Session Detail instead of holding
  the full-page creation spinner.

- Paired-device credentials now resolve to explicit principals with observe,
  drive, and file roles. Every broker route has an exhaustive, default-deny
  peer policy. Device administration, durable schedules, agent-only file
  surfacing, broker/runtime changes, restarts, and updates require the owner
  credential.
- Artifact references expire after ten minutes, require the active principal
  they were issued to, and can be refreshed through an authenticated ticket
  endpoint. Only passive images and plain text remain inline; HTML, SVG, XML,
  PDF, and other formats download as sandboxed octet-stream attachments.
- Contract revision 17 requires a revision 17 client because older clients do
  not attach credentials to artifact downloads. Revision 17 clients retain the
  revision 16 broker fallback for client-first rollout.
- Contract revision 18 adds the owner-controlled workspace-browsing setting.
  Revision 18 clients retain the revision 17 broker overlap.
- The revision-17 broker invalidates every revision-16 paired credential,
  cancels active legacy schedules whose creator cannot be proven, and drops
  ownerless legacy wake registrations. Re-pair devices and let clients recreate
  wake registrations after upgrade; review canceled schedules before recreating
  any required automation. Legacy terminal schedules cannot be run or quota-
  recovered in place; recreate reviewed work as an owner-authorized schedule.
- The first revision-17 startup advances broker-instance state to schema 2
  before migrating authorization stores. This one-way fence prevents a restored
  revision-16 broker from loading legacy credentials, schedules, or wake
  destinations after a failed migration; it is a fail-closed authorization
  boundary, not an automatic service rollback. Once crossed, recovery requires
  revision 17 or later.
- The broker now has a strict loopback-only listener and configuration schema 2;
  remote connectivity is no longer configured, diagnosed, repaired, or removed
  by cosyncing.
- Upgrades preserve legacy Tailscale Serve routes while relinquishing their old
  setup intent and install receipts.
- Client releases containing the version 3 pairing parser must be promoted
  before the npm broker release begins emitting version 3 offers.
- Machine-roster peers running contract revision 16 require an explicit
  broker-token or paired peer-token credential. `cosy doctor` warns about
  URL-only `COSYNCING_MACHINE_PEERS` entries before the peer upgrade.
- The revision-16 client declares revision 15 as its minimum broker contract,
  matching the single-revision compatibility overlap it actually implements.
- The session roster groups rows into three bands: needs input, working, and
  settled. Working rows hold a stable creation-anchored order instead of
  reordering on every activity tick, and the cached roster pane matches.
- A permission card offering only approve and reject labels the approve
  button "Allow"; "Allow once" appears only when a session-scoped option is
  also on screen.

### Fixed

- Kimi and DeepSeek Harness roster rows show their model before the session is
  opened: kimi rows read their own journal head, and DeepSeek Harness rows use
  a bounded per-session model read cached by row freshness.
- Claude child rows show their model before the session is opened. Web tabs
  with open sessions request browser close confirmation for Ctrl/Cmd+W and
  other accidental unloads.
- Codex model choices preserve profile boundaries, show the built-in provider
  as Default, load complete per-profile catalogs, and keep a created session's
  exact provider, model, and profile selected. Catalog snapshots also avoid
  redundant app-server launches during session creation. Silent provider-model
  fallback is rejected, and terminal sync commands include the owning profile.
- The Codex "Restart now" action verifies that the managed daemon actually
  changed generation and runs the installed version. If Codex acknowledges a
  restart without replacing the old daemon, the broker uses a verified
  stop/start cycle instead of reporting false success. A legacy directly
  launched daemon is identified separately and migrated only through the
  confirmed setup plan; restart failures keep the last valid Settings status
  visible and show the broker's reason.
- Model-scoped quota rows name their model, distinguishing Sparks and Fable
  weekly limits from the shared Codex and Claude windows.
- Pi `ask_user` prompts appear in both the native terminal and Cosyncing; the
  first answer closes the other surface, and the terminal remains usable when
  the broker is unavailable. New Pi sessions also expose the model's native
  thinking levels and apply the selected level during creation.
- Pi fork and clone now follow Pi's actual RPC contract and refuse a result
  unless it identifies a distinct child session. Windows npm launchers are
  classified through the shared invocation boundary and their installed
  package metadata instead of being mistaken for native executables.
- Managed OpenCode servers now record and re-prove the process that owns the
  listener behind command wrappers, and shutdown waits for the owned listener
  to release its port instead of leaving an orphaned server.
- Peer revocation is persisted before it reaches memory, invalidates unused
  WebSocket tickets, closes active peer sockets, and clears peer upload,
  push-registration, mailbox, and replay state before reporting success.
- Legacy terminal schedule history survives repeated schema-2 loads without
  becoming executable or invalidating new owner schedules. Trailing coalesced
  wakes revalidate their registration at the provider boundary after revocation.
- Artifact and referenced-diff downloads refresh an expired same-origin ticket
  once while preserving authentication and byte ceilings; cross-origin legacy
  references are never authenticated or refreshed.
- Push registrations are scoped to their owner or exact peer generation, peer
  IDs retain monotonic authentication generations across re-pairing, and
  malformed or empty stored role sets fail closed. Peer registrations require
  stable device IDs and enforce per-peer, global, and write-rate limits.
- Remote Tokdash reads use only the locally configured upstream and no longer
  accept a caller-selected loopback URL.
- Transport envelopes reject unknown recipients and enforce bounded field
  grammar, mailbox count, global and per-principal envelope counts, and byte
  budgets.
- App-triggered broker updates no longer accept caller-supplied manifest URLs;
  custom signed-channel testing remains a local operator CLI action.
- Setup now accepts the supported schema-1 broker configuration during an npm
  upgrade, leaving it unchanged until a later confirmed `cosy repair` performs
  the backed-up schema-2 migration. Malformed and unknown schemas still block.
- All HTTP and WebSocket clients are treated as remote, so neither a direct
  browser nor a proxy inherits same-machine privileges from loopback. Packaged
  installs can explicitly enable authenticated workspace browsing and
  transcript export through schema-2 `features` configuration.
- Session rosters and other data-bearing API reads now require a broker or
  paired-device credential; public health remains minimal.
- WebSocket URLs contain a short-lived, one-use authorization ticket instead
  of a broker or paired-device credential when connected to a current broker;
  the client retains a revision-gated fallback during the client-first rollout.
- A client connected to a revision-15 broker now re-probes authentication on
  reconnect, so it can cross a live revision-16 upgrade without an app restart.
- Stale revision-15 clients can still load the roster from a revision-16 broker,
  but cannot open sessions until updated because query credentials are retired.
- Before the revision-17 authorization fence is crossed, candidate startup
  leaves configuration schema 1 intact so a pre-migration failure can still
  restore the compatible broker safely.
- Artifact persistence uses a durable installation identity rather than a
  public URL. It retains and resolves legacy advertised-URL records without
  deleting the keys required by the earlier compatible rollback window.
- Version 3 pairing acceptance proves ownership of the identity key committed
  in the QR before the client stores the endpoint or credential.
- Public pairing acceptance now rejects oversized or malformed bodies, weak
  credentials, invalid key algorithms, unsafe device IDs, and endpoint-ID
  collisions without consuming the one-use offer.
- API method routing no longer lets unauthenticated `OPTIONS` requests execute
  roster handlers, and unexpected request failures return content-free responses.
- Artifact URL signing now rejects weak or unsafe secret state, explicit file
  delivery rejects symlinked workspace paths, and the web shell cannot be framed.
- Artifact caches relocated through a symlinked parent remain durable across
  broker restarts; proactive artifact surfacing intentionally rejects symlinked workspace paths.
- Codex approvals offer "approve for this session" and send the session-scoped
  decision on Codex 0.149. The option was gated on a decision list 0.149 never
  sends, so the test failed closed and every real request offered approve and
  reject alone.
- An approval card ignores an advertised option it cannot answer instead of
  rendering a button that does nothing, and a read-only card renders no answer
  buttons at all.
- Codex sessions on a model provider that exists only in a non-default profile
  can be driven: the provider configuration is injected on resume and start. A
  cold-restored session of that kind is no longer labeled openai.
- A Claude session with a recent unnotified background task keeps its roster
  row working. The fallback existed but was unreachable behind live-turn
  evidence, so those rows read idle.
- Closing a session tab from the wide layout, by button or Ctrl/Cmd+W, flushes
  the staged draft before the tab goes; the barrier now lives in the close
  itself, matching the compact path.

## 0.4.1 — 2026-08-21

### Added

- Kimi sessions support file and image attachments: images go inline as
  vision input, other files upload through the kimi server's own file API.
- Kimi sessions expose slash commands: `/goal` (set, status, pause, resume,
  clear) and the server's skills as prompt commands.
- Kimi sessions can be renamed; the rename lands in kimi's own session
  metadata.
- Kimi driving sessions show a copyable "Resume in terminal" command
  (`kimi -S <id>`), and observed Claude sessions now show the `claude --resume`
  command the adapter already published.
- DeepSeek Harness sessions can select a model at creation time, from the
  host's global model catalog.
- DeepSeek Harness foreground subagent and workflow tool runs show live
  activity bars, matching the existing codex and OpenCode display. Background
  spawns stay linked through the roster as before.
- Kimi `Agent` tool runs show live subagent activity bars: foreground spawns
  are bracketed by the call/result pair, and detached spawns settle through
  the task-completion path.
- Images attached to kimi prompts echo back as real image rows in history
  instead of a generic `kimi.image` event card.

### Changed

- Claude take-over no longer forks the session. Driving a terminal-owned
  Claude session now resumes it in place: a takeover against a terminal that is
  mid-turn is refused with an explanation, and if the terminal writes later,
  cosyncing stops driving and reverts to observe instead of forking — two
  writers on one transcript would silently split its history. The pre-drive
  fork warning is replaced by a terminal-attached notice, and the fork-specific
  confirmation dialog is retired.
- Every client now sees when a Claude session is being driven, not just the
  client that took it over: drive ownership is tracked by the adapter and
  published on the roster row.
- The `willFork` flag is gone from the session control contract. Nothing forks
  any more, so it had no state left to report; the terminal-attached warning
  travels in the drive `reason` text instead.
- A takeable-but-demoted session now reads "Observing" instead of
  "Unavailable", matching the takeover wording already used elsewhere.

### Fixed

- Kimi Drive no longer falsely reports "another program wrote to this session"
  when the server appends its own harness rows (injections, skill activations,
  scheduled jobs) or when a prompt echo's correlation id is lost.
- Kimi skill and plugin activations no longer render as a giant user message:
  the transcript shows the `/name args` action and the loaded body as a
  collapsible context block.
- Kimi todo lists render in the shared task panel instead of dumping the raw
  tool arguments, and background-task completions are attributed to the
  originating tool call as its result card (or surface as a plain notice when
  the call cannot be found) instead of appearing as messages the operator
  never sent.
- The model and permission mode chosen at kimi session creation are now
  reflected in the composer immediately, seeded at attach instead of waiting
  for the first status poll.
- Untitled kimi sessions show a readable `directory · id` fallback title
  instead of the raw session id, and the session list suppresses placeholder
  titles the same way the header already did.
- Kimi and DeepSeek Harness turns now show the "Ran for … · Finished at …"
  footer; kimi subagent activity frames can no longer close the main turn's
  summary or flip its run state.
- A prompt sent while a turn was running (steering) no longer drags itself and
  every later prompt to the bottom of the transcript: once the prompt's echo
  is known, its canonical position wins over the send-time anchor, and
  delivered position holders retire once their anchor leaves the loaded
  window.
- On Windows, switching a virtual desktop with Ctrl+Win+Arrow no longer latches
  the Ctrl modifier, so the next plain mouse-wheel scroll is not misread as
  Ctrl+scroll text zoom; the latched-key release also covers the composer's
  send chord and the attachment paste chord.
- The expanded task/plan list in session detail is taller, its rows use the
  transcript's body type scale, and a finished list no longer archives itself
  three seconds after it appears: it stays until you archive it.
- A prompt sent to a driven Claude session while a turn is running now survives
  a page reload: the adapter publishes the pending row itself and clears its
  "queued" badge in place once the transcript delivers it. If Claude cannot be
  launched, the send fails instead of leaving the session stuck on Running.
- A reloaded page that can no longer prove it was driving a Claude session
  (cleared browser storage, an expired take-over lease, a different device)
  used to land on the read-only view — an "Observing" header and a vanished
  queued prompt — while the broker's own Claude drive kept running. The broker
  now offers that page its existing Claude drive to join, as it already does
  for Kimi and dsh, and the queued prompt comes back with it.
- Claude session rows show the model for every family the adapter knows,
  including Fable. Kimi rows show the server's own model names (for example
  `K2.7 Coding`, `K3-256k`) instead of a raw alias or a guessed version, and
  the client no longer turns a provider-qualified id into a display name.
- Images sent with a prompt render inside your own message bubble on Kimi and
  Claude sessions instead of as a downloadable artifact card.
- Two cosyncing clients can share one Kimi Drive session: the second client
  joins the existing driver instead of sitting on a read-only view.
- DeepSeek Harness: subagent sessions nest under their parent in the session
  list, a background subagent's completion report renders as a tool card rather
  than a message, and the model and permission mode chosen at creation reach
  the composer at attach instead of after the first prompt.
- A send on an idle session no longer shows a "queued" badge just because a
  subagent activity bar is still visible.

## 0.4.0 — 2026-08-18

### Added

- Kimi Code is supported as a provisional source integration: discovery and
  read-only observe for every session on the local `kimi web` server, plus
  Drive — prompts, approvals, model selection — for the sessions cosyncing
  created, explicit takeover for the ones it did not, and handing Drive back to
  the terminal when you are done with it.
- A provisional DeepSeek Harness source adapter connects to a `dsh web` host for
  session discovery, history, and shared foreground control, with model and
  reasoning-effort selection, permission presets, the host's own commands, and
  image attachments. General file attachments are not supported, because the
  host accepts image content only. Control is foreground and live: cosyncing
  holds no background subscription to a dsh session.
- Both are registered by default and served to any client able to decode them —
  neither needs a rollout flag. cosyncing does not install either host, but an
  installed service starts, supervises, and stops one it owns, so neither agent
  needs a terminal left open. A host you started yourself is never stopped,
  replaced, or reconfigured, and setup names every host it will manage before
  you agree to it.

### Changed

- Stopping the broker service now signals only the broker. Processes that merely
  shared its service group are left running, and the agent hosts cosyncing owns
  stop through an ownership-checked release instead.
- The broker declares which controls a session can grant instead of leaving the
  client to infer them (contract revision 15). A client offers terminal handoff
  only where the session actually supports it, a session whose attach mode the
  client cannot decode attaches read-only rather than arming Drive on a guess,
  and the broker enforces that read-only posture on the connection instead of
  trusting the client to honor it.

### Fixed

- Codex 0.147 completed user-message records now appear in transcripts without
  duplicating legacy user-message records.
- Kimi Drive no longer demotes a session when the server's own activity frame
  crosses the first healthy walk after a stream reconnect; activity observed
  since an unattributed row was held now accounts for it, and repeated reads
  inside one interval no longer count as repeated intervals of silence.

## 0.3.0 — 2026-08-14

### Changed

- Codex and Pi clients can join the broker's current Drive owner from another
  client without starting a second native Resume.
- Session ownership is tracked independently from each connection's mutation
  authority. Owner revisions reject stale joins and concurrent handoffs.
- Setup, repair, doctor, and uninstall now share one receipt-based Pi bridge
  ownership decision. A stale bridge updates automatically only when its
  receipt and current contents prove that cosyncing owns it; user edits and
  unsafe targets remain protected.
- The source tree is organized by broker domain, adapter package, and client
  capability, with provider-neutral adapter and session boundaries.

## 0.2.0 — 2026-08-12

### Added

- A unified Servers screen combines saved servers, direct connection, pairing,
  health, and recovery actions.
- File artifacts are isolated by server and native session and provide a
  bounded, authenticated download action.

### Changed

- Session tabs retain recent pages for faster switching. Roster status,
  activity time, transcript messages, and Observe/Drive controls are clearer.

### Fixed

- Refused Codex takeovers remain read-only and explain why control was denied.
- Accepted Codex renames propagate across the roster, header, tabs, refresh,
  and restart.
- Windows speech ownership and responsive-layout transitions no longer trigger
  the native crash found during initial client acceptance.
- OpenCode startup, Pi chronology and runtime readiness, large Codex sessions,
  and broker setup and recovery received reliability corrections.

## 0.1.0 — 2026-08-10

### Added

- Initial public self-hosted broker and packaged web client, distributed as a
  JavaScript npm package that runs with Bun.
- Session discovery, transcripts, prompts, and agent-specific Observe/Drive
  control for Codex, Claude Code, OpenCode, and Pi.
- Device pairing and private-network access for browser and installed clients.
- Initial Android, Linux, Apple Silicon macOS, and Windows Flutter client
  downloads.
