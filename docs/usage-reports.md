# Usage reports

Usage reports summarize the local history read by Tokdash. They include tools
that are not managed by cosyncing; project attribution may cover fewer sources
than the period totals. Project names are available only to the broker owner.

The broker follows [Tokdash's local API port](installation/prerequisites.md#optional-tokdash-quota-tracking)
for both reports and quota. Set `COSYNCING_TOKDASH_URL` to override that
address. The dashboard link below is configured separately.

## Open your Tokdash recap

Set `COSYNCING_TOKDASH_WEB_URL` in the broker environment to the browser
address of that machine's Tokdash dashboard, for example
`https://workstation.example/tokdash/`. Restart the broker and open
**Settings → Usage overview → Tokdash · 2026 Recap** as the owner. For
desktop testing on the same host, use the port your dashboard listens on.
On a phone use an HTTPS address reachable from the phone.

The button opens the serving machine’s 2026 recap over its dashboard in
your browser. Sign in to Tokdash there if prompted. Use a Tokdash build
with recap support. Older builds open the dashboard only. Leave the
variable unset to hide the button. The broker keeps reading reports over
the existing loopback connection. No sign-in tokens or usage data are
added to the URL.

## Compare servers in Overview

With two or more saved servers, **All servers** shows today’s tokens, agent
time, cost and messages. **This server** narrows the comparison. The switch
is at the top of the page. Servers that can't be reached are not listed.
Open a server row for exact values and a breakdown by agent. Only the
separate switch button changes your workspace. Quota, running sessions,
requests for input and unread completions stay with the named server.

The reporting count includes a server with measured zero usage. An
unreachable server, an incomplete reading, an unsupported runtime or a
report at least six minutes old contributes nothing to the totals. A dash
means the value is unknown. A partial report can still show its subtotal.
When any contributing report lacks agent time, the combined time is hidden.
Agent time adds up across concurrent work.

Each server counts its own calendar day for this device's date, so servers
in other time zones add up too. Their rows name the time zone. A server
that has not reached that date yet has nothing to add. During a refresh, the
last readings stay until each server answers. The hourly chart requires all
24 buckets from each contributor, and days that start at the same moment.
Tap a bar or use the arrow buttons to inspect an hour.

Multiple verified access profiles for the same machine count once, using
the first eligible reading in saved order. Distinct servers with mirrored
logs can still double-count work. Refresh requests fresh readings from the
servers, which may answer from their usage caches.

## Find a session on another server

The sidebar starts on **This server**. Select **All servers** to search
by server, project or session, and filter by status, agent or activity.
Servers that can't be reached are left out. Each server starts with two recent sessions. Expand the list to see more.
Other servers are read on demand. Refresh to check for changes. Opening
a remote session checks the server and session before switching.

**Return to** keeps one previous server available for up to five minutes
while the app is in the foreground. This retains a bounded roster and may
listen for roster changes. It ends on another switch, suspension, memory
pressure or loss of access. Tabs and drafts remain saved separately.

Open **Server icons** in the switcher, or open a server in **Settings →
Servers**, choose **Name and icon** and tap the icon. Both work even when a
server is offline.
**Use default** resets just that server. Removing a server clears its icon.

## What cost means

Cost is the API list-price equivalent calculated by Tokdash from its usage
records and effective pricing table. It is an estimate, not billed spend or a
subscription charge. Provider discounts, subscriptions, credits, and billing
adjustments can make your actual bill different. This meaning also applies to
costs included in exported images. Cost is excluded from exports by default.

## When a report refreshes

Reports stay in memory for up to five minutes. Complete windows ending before
the broker's local today can also stay on disk for up to 24 hours, across broker
restarts. The API address, runtime version and baseline pricing table must
still match. The broker remembers a successful check for up to five minutes.
Loading a report from disk preserves its original timestamp and 24-hour
deadline.

The next read after that deadline rebuilds the report and asks Tokdash to
refresh its usage, activity, and insights response caches. This allows imported,
restored, or corrected history to appear even when the runtime and pricing
versions have not changed. An unavailable upstream cannot revalidate an expired
report; the request can fail or return the available partial data instead.

Before and after a fresh scan, the broker checks the live runtime and pricing
identity. Changed identities, pricing overrides, failed identity reads, and
incomplete reports prevent persistence. These checks are conservative; Tokdash
currently does not provide a transactional identity attached to every response.
A pricing or runtime change may still take up to five minutes to appear in a
cached report. Previously stored cache files are rebuilt once after this upgrade.

## Sharing images

Desktop exports write PNG files to a selected folder; web exports download them.
Android uses the system share sheet. The machine overview omits project names;
the project-detail image includes them. Review the selected image before sharing.

Android share-sheet tests cover handoff and cancellation using a mocked platform
boundary. Device acceptance must also confirm that a receiving app can open both
light and dark PNGs, that exporting all four images works, and that cancellation
returns without a success message. A passing build or widget test alone does not
establish those device behaviors.
