# Client distribution

A `client-vX.Y.Z` release has six downloads. Android uses Flutter. The three
desktop builds use Electron and include their own runtime.

| Platform | Files after the `cosyncing-client-X.Y.Z-` prefix | Contents |
| --- | --- | --- |
| Linux x64 | `linux-x64.tar.gz` | One folder with the `cosyncing` launcher and `app/cosyncing` |
| macOS arm64 | `macos-arm64-unsigned.dmg`, `macos-arm64-unsigned.zip` | The same `Cosyncing.app` in both, alone in the ZIP |
| Windows x64 | `windows-x64-unsigned.zip`, `windows-x64-unsigned-Setup.exe` | One portable folder with `cosyncing.exe`, or a per-user installer |
| Android | `android.apk` | APK signed with the project's release key |

The DMG and Setup are only in the client release. Setup adds shortcuts and
offers to install a local server. If the one-line installer has already
recorded the app, Setup directs the user to `cosy update` and exits.

iOS distribution is deferred. TestFlight and App Store distribution require an
active Apple Developer Program membership; simulator compilation remains part
of public CI.

## Desktop archives in the broker release

The all-in-one installers (`install.sh`, `install.ps1`) place a desktop client
beside the broker, so the broker release carries the three desktop artifacts —
Linux x64, macOS arm64 ZIP, Windows x64 ZIP — copied from the matching
`client-vX.Y.Z` release rather than rebuilt. They are the same bytes a user
downloading by hand would get.

Keep the names, archive roots and executable paths compatible with installed
0.16.x updaters. The packed limit is 256 MiB and the expanded limit is 768 MiB.
Only the Mac bundle may contain links, all internal. Its executable is
`Contents/MacOS/Cosyncing`. The Linux installer looks for the launcher's
absolute path in the running process command line.

The broker release covers these archives in its signed `SHA256SUMS` and
the `desktopClients` table in its signed manifest. Each installer also
contains the archive digests. The manifest reserves the `artifacts` array
for broker upgrades.

This makes a broker release depend on the matching client release already
existing, which is the client-first order below stated as a build step rather
than as a habit. The accepted Android APK is also copied unchanged into the
broker release and described by the signed `androidApp` manifest field. Shell
and PowerShell installers ignore it; Android clients use it as their stable
update channel and hand it to Android's system installer after explicit user
action.

Android and the desktop app check the signed stable manifest for new
versions. They verify the manifest using the release key pinned in the
app and in `docs/release/release-public-key.txt`.

The broker tries the download mirror `https://dl.cosyncing.com` first and
GitHub second for the release manifest, broker, web app and desktop archive.
The mirror holds a byte-identical copy of each promoted broker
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

**Settings → Updates** shows the installed version and any newer release.
For the app placed by the all-in-one installer, quit the app and run
`cosy update`. For a separate copy, use **Download** and replace it manually.

Keep both `QUALIFIED_DESKTOP_UPDATER_HOSTS` (installer-owned copies) and
`QUALIFIED_STANDALONE_CLIENT_HOSTS` (separate downloads) empty. The helper
currently treats Electron's additional processes as other running copies.
It must distinguish one app's processes from separate instances, and the
newly started app must confirm startup with `client-update ack` before the
helper can commit the replacement. Verify the full update and recovery on
each host before advertising it in `updater.desktop` or `standaloneUpdater.hosts`.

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

All four platform builds run alongside verification and produce workflow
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
only the matching draft after the gates pass, attaches the six final assets, generates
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
seven remote assets (including `SHA256SUMS`) and promotes the accepted release
without rebuilding, replacing files or moving the `latest` pointer.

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
