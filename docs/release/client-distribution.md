# Client distribution

Client releases are separate from the npm broker package and signed JavaScript
broker releases. A `client-vX.Y.Z` tag stages five GitHub downloads from the
reviewed tag:

- a project-key-signed Android APK;
- a Linux x64 tarball;
- an unsigned Apple Silicon macOS DMG;
- an unsigned Apple Silicon macOS ZIP; and
- an unsigned Windows x64 portable ZIP.

The macOS DMG and ZIP hold the same app. The DMG is the browser download and
hits Gatekeeper's Finder gate; the ZIP is what the all-in-one installer places,
because `ditto -x -k` unpacks it into `~/Applications` with no mount, no prompt
and no `sudo`.

iOS distribution is deferred. TestFlight and App Store distribution require an
active Apple Developer Program membership; simulator compilation remains part
of public CI.

## HarmonyOS NEXT

The same client tag also builds a separate unsigned ARM64 AppGallery bundle
from the tagged client sources. The protected `client-release-candidate`
environment needs a current `DEVECO_COMMAND_LINE_TOOLS_URL` for Huawei's Linux
x64 Command Line Tools 26.0.0 archive. Refresh it before tagging if the
download URL expires. Release jobs reject the PR-only SDK mirror and build
from source without reusing PR artifacts.
The workflow requires the package and its Flutter, SQLite and PDFium libraries
before staging the GitHub candidate. A missing SDK or failed package blocks
the whole tag build. Manual rehearsals exercise the isolated Flutter client
without access to the protected SDK.

The `client-store-<run>-<attempt>-harmonyos` artifact is retained for 30 days.
The release owner must separately sign the matching build, verify upgrade
and data continuity on devices, then submit it in AppGallery Connect. Record
the store version and approval against the client tag. GitHub promotion
does not deliver an AppGallery update. See the [device acceptance
checklist](../development/harmonyos.md#device-acceptance).

## The desktop clients also ship inside the broker release

The all-in-one installers (`install.sh`, `install.ps1`) place a desktop client
beside the broker, so the broker release carries the three desktop artifacts —
Linux x64, macOS arm64 ZIP, Windows x64 ZIP — copied from the matching
`client-vX.Y.Z` release rather than rebuilt. They are the same bytes a user
downloading by hand would get.

They are covered by the broker release's signed `SHA256SUMS`, and each
installer carries their digests baked in. They are deliberately **not** in the
release manifest's broker `artifacts` array: that array describes what a
running broker can replace itself with, and a GUI client is not a broker
upgrade.

This makes a broker release depend on the matching client release already
existing, which is the client-first order below stated as a build step rather
than as a habit. The accepted Android APK is also copied unchanged into the
broker release and described by the signed `androidApp` manifest field. Shell
and PowerShell installers ignore it; Android clients use it as their stable
update channel and hand it to Android's system installer after explicit user
action.

Android and desktop clients check the signed stable manifest at startup and again after a
sufficiently long background interval, without requiring a broker connection.
They authenticate the exact manifest bytes with the release key pinned in the
application and in `docs/release/release-public-key.txt`. Linux, macOS, and
Windows use its accepted semantic version to offer the exact platform download
in the browser. A desktop app replaces itself only through the in-app update
below, on a host a release supports, after the user confirms; it never does so
silently.

Android and desktop clients read that manifest, Android downloads its APK, and an in-app
desktop update downloads its archive from the download mirror
`https://dl.cosyncing.com` first and from the GitHub release second. The broker
uses the same order for the official release URLs: `cosy update`, the server
update the app starts, and the installed desktop helper read the release
manifest, the broker artifact, the web app and the desktop archive from the
mirror first. The mirror holds a byte-identical copy of each promoted broker
release under `broker-v<version>/`, plus `latest/release-manifest.json` and its
`.sig`. It is only a transport: every reader verifies the same signature and
digests whichever source answered, and any failure there, including a bad
signature or digest, moves to the next source. The broker also moves on when
the mirror still serves a release older than the running build, or not the
release a reviewed update pinned, so a mirror that has not caught up can delay
discovering a new release but never refuses an update. A release the mirror
does not hold, such as an unpromoted candidate, is read from GitHub.
`release-mirror.yml` writes the mirror after promotion. It verifies the
released assets again, uploads them, moves the `latest/` pointer only when that
release is GitHub's latest, and reads every copy back through the public
address. A failed mirror run can be dispatched again for the same tag.

Android additionally requires both semantic version and `versionCode` to
advance, verifies the downloaded size and digest, then asks Android to confirm
the package ID, version name, version code, and long-lived signing certificate
before requesting install-source permission or opening the installer. Broker
assembly independently repeats those APK identity checks before signing the
manifest. Candidate publication also refuses a `versionCode` that does not
exceed the previous stable APK. The web UI keeps its existing automatic
same-origin handoff and does not show native-client update controls.

## In-app desktop updates

Each running desktop app works out who owns it before it offers anything:

- **The installer's copy.** `client-receipt` in the broker's state home names
  this executable and its digest. The installed broker bundle is its helper
  (its `client-update` command): it stages the reviewed release beside the
  app while the app keeps running, and after the app quits it swaps the
  folders, reopens the app and keeps the update only once the new build
  reports that it started. This copy is also updated by `cosy update`.
- **A copy the user downloaded.** Nothing is replaced until the user enables
  in-app updates for that copy on the Updates screen, which records an
  enrollment receipt in the app's own support directory. The app then downloads
  and verifies the release itself and hands the swap to a script it ships.
  Copies in protected or packaged locations, a translocated macOS app and one
  on a mounted disk image are refused with guidance instead.
- **Anything else** keeps the download link.

Both paths pin the release the user reviewed and verify the archive against the
signed manifest's size and digest. They restore the previous version when the
new one does not start and the release allows it; otherwise both copies are kept
for recovery. Release assembly allows it while the app's saved-data version is
the one earlier apps already use. After a release that raises that version, the
previous app could not open the newer data, so it is not reopened.

For the installer's copy, a new version that is still running is never closed to
go back. The update also stops before the app closes when another copy of the
same install is running, and the user can retry, force quit that copy, or
cancel.

A release offers an in-app update only to hosts it advertises: `updater.desktop`
for the installer's copy and `standaloneUpdater.hosts` for a downloaded copy.
Release assembly writes a host there only once it is listed in
`QUALIFIED_DESKTOP_UPDATER_HOSTS` or `QUALIFIED_STANDALONE_CLIENT_HOSTS`, after
acceptance on real hardware for that host. Both lists are empty today, so a
downloaded copy keeps the download link and the installer's copy is sent to
`cosy update`. The installer's copy is never offered the download, which would
add a second app beside it.

The macOS app no longer runs in the App Sandbox. Older sandboxed builds reach
the helper through a launchd agent that earlier installers set up; `cosy
update` keeps that agent in step with the broker while the installed app is
sandboxed and removes it once the installed app is not.

## Who owns the `latest` pointer

GitHub keeps exactly one `latest` release per repository. Installer-owned brokers
use `releases/latest/download/release-manifest.json` as their update channel
(read from the mirror's `latest/` copy first);
npm-owned brokers use their package manager. **Only the broker release may hold that pointer.** A client promotion
that claims it moves `latest` to a release with no manifest, and every installed
broker's update check then 404s.

`client-release-promote.yml` therefore promotes with `--latest=false`, and
`test-client-release-policy.ts` fails the build if that ever changes. The same
pointer is what makes
`releases/latest/download/install.sh` a stable installer URL.

## Release controls

`.github/workflows/client-release.yml` requires the tag version to equal both
the root package version and the base version in `apps/client/pubspec.yaml`. The
tagged commit must already be on `main`. The existing feature suites run in
isolated jobs, including all three Flutter test shards and native Android JVM
scenarios. A contract gate combines their reports and validates exact coverage,
clean source, commands and toolchain identity for that commit.

All five platform builds run alongside verification and produce workflow
artifacts after source validation. Android signing keeps its protected environment
and approval. No build job can write GitHub releases. Draft creation and asset
attachment wait for verification and every required build to succeed.

The signed Android artifact produced before verification expires after one day.
Once the gate and all builds pass, a read-only handoff retains the complete
verified archive set for 30 days. Long publication-approval waits use that
verified set. Desktop staging and verification evidence also last 30 days.

```mermaid
flowchart LR
  source[Validate tag and source] --> suites[Isolated verification suites]
  source --> desktop[Linux macOS Windows builds]
  source --> android[Protected Android build]
  suites --> gate[Validate complete coverage]
  gate --> verified[Retain verified inputs for 30 days]
  desktop --> verified
  android --> verified
  verified --> draft[Prepare candidate draft]
  draft --> publish[Attach verify and publish prerelease]
```

The workflow builds each platform on its native hosted runner, creates or resets
only the matching draft after the gates pass, attaches the five final assets, generates
`SHA256SUMS`, downloads and verifies the remote set, and publishes a GitHub
prerelease for physical acceptance. It never builds or ships the native broker.

Manual `workflow_dispatch` runs are no-publish rehearsals on a public branch.
They exercise suite aggregation, native builds and the verified artifact handoff.
The Android rehearsal uses debug signing without production keys. Rehearsal
artifacts have a distinct name prefix; production signing, draft writes and
publication run only for a version-tag push. A rehearsal report cannot be
reused by a production broker gate.

Before merging workflow changes, dispatch the existing workflow at the reviewed
branch, for example `gh workflow run client-release.yml --repo cosyncing/cosyncing
--ref <review-branch>`. Retain the successful run ID for the broker rehearsal.

After physical acceptance, `.github/workflows/client-release-promote.yml`
requires the exact tag plus typed `PROMOTE` confirmation. It verifies the same
six remote assets and promotes them stable — without the `latest` pointer, and
without rebuilding or replacing anything.

## Client-first rollout order

The npm broker and client releases use separate publication channels, and no
workflow gates npm publication on client acceptance. The signed GitHub broker
workflow additionally requires matching stable same-commit desktop clients. A release is client-first whenever a client that is
already published cannot fully drive the new broker. Before publishing the npm
broker for such a release:

1. publish and physically accept the matching client release;
2. promote that client release stable;
3. confirm every supported client download carries the new behavior; and
4. only then publish the npm broker release.

Do not reverse these steps. Holding this order is a manual responsibility; the
release workflows do not enforce it.

The order is mandatory whenever a release raises the broker's minimum client
contract revision. Past that floor an older client does not merely miss new
features — the pairing negotiates read-only and session controls stay disabled,
so a user whose broker updates first cannot drive their sessions until they
install a new client. A minimum-revision bump is therefore always at least a
minor version, and its release notes say so. The web client is exempt in both
directions because it ships inside the broker package and always matches it;
the ordering protects native desktop and mobile installs.

Release 0.5.0 raised the minimum client contract revision to 17. A 0.4.1 or
older client is read-only against a 0.5.0 broker.

### Pairing payload version 3

Pairing payload version 3 was the first change published under this rule. A
v1/v2 client cannot parse a v3 pairing offer. The updated client remains able
to pair with v1/v2 brokers during the rollout.
While connected to a revision-15 broker, that client also retains the old
WebSocket query credential path. It selects the fallback only after an
authenticated health response identifies revision 15; current brokers always
use one-use tickets. The revision-16 broker raises its minimum client revision
to 16 and rejects long-lived query credentials.

## Protected configuration

The `client-release-candidate` environment holds:

- `COSYNCING_ANDROID_KEYSTORE_B64`
- `COSYNCING_ANDROID_KEYSTORE_PASSWORD`
- `COSYNCING_ANDROID_KEY_ALIAS`
- `COSYNCING_ANDROID_KEY_PASSWORD`

The keystore must be backed up outside GitHub. Losing it prevents Android from
accepting future updates over the installed app. The workflow materializes it
only in runner temporary storage and fails closed rather than falling back to
Flutter's debug certificate. The final APK signer must also match the reviewed,
non-secret certificate fingerprint in
`docs/release/android-signing-certificate.sha256`; replacing the environment
secret with a different release key therefore fails publication.

The `client-production` environment guards manual stable promotion and contains
no signing key.

## Unsigned desktop policy

The macOS and Windows filenames, release notes, and user instructions state
that those builds are unsigned. macOS Gatekeeper and Windows SmartScreen may
warn or block first launch. Checksums provide file integrity, not publisher
authentication. A later signing/notarization lane must publish a new version;
it must not silently replace existing assets.

The signed GitHub broker release copies the three desktop installer archives from
the already stable matching client release. Its candidate job requires the same
product version and source commit; it does not rebuild clients or reuse an older
release's identity. The broker candidate must then pass physical acceptance and
be promoted after client acceptance. Only broker promotion sets GitHub's latest
pointer; client promotion preserves it with `--latest=false`.
