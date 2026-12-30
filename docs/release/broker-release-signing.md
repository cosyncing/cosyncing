# Broker release and signing

The signed GitHub release distributes the broker as JavaScript with a separate
web sidecar. The short installer URLs on `cosyncing.com` serve copies of the
accepted stable release's scripts.

1. After matching desktop and Android clients have been released and physically accepted,
   a new `broker-vX.Y.Z` tag on accepted public `main` starts verification and
   packaging in parallel.
2. The JavaScript job builds `cosyncing-app.js` with `bun build --target=bun`,
   without `--compile`, stamped `distribution=bootstrap-js`. It executes that
   exact bundle through Bun to collect version, source, schema and contract
   evidence. The web job builds the matching web sidecar and evidence. Both jobs
   stage workflow artifacts with read-only repository access and no protected
   environment. JavaScript packaging reads the committed public key and key ID.
3. After the contract gate and both package jobs succeed, protected candidate
   assembly downloads exactly those four staging files. It parses the
   broker payload as JavaScript, verifies its evidence, and executes that bundle
   through an explicitly resolved Bun to verify broker/web browser parity in an
   isolated fixture with managed agent runtimes disabled.
4. Assembly takes the broker contract from verified JavaScript evidence and
   cross-checks web evidence. It imports the three desktop client archives from
   the already stable `client-vX.Y.Z` release at the **same source commit**.
5. Assembly signs the manifest, provenance and checksum list; the candidate job
   replaces staging inputs with the exact final set, downloads and verifies that
   set, then publishes a prerelease. Nothing containing a compiled native broker
   or a bundled Bun archive is an allowed publication input or output.
6. The protected promotion workflow checks the expected tag version and source
   commit, trusted public keys, signatures, digests, provenance and exact asset
   set. Dispatch it from `main`: it checks out `github.workflow_sha` and runs
   that workflow revision's policy and dependencies. The candidate tag supplies
   version/commit data only; its verifier and package scripts are never executed.
   It promotes accepted bytes without rebuilding or replacing assets, including
   when the candidate is older than the workflow revision.
7. Refresh the four website installer copies after stable promotion, using the
   procedure below. Verify the short URLs after the website deploys.

The `broker-release-candidate` environment stores signing material and the key
identifier. Only candidate assembly uses that environment and its approval; it
requires the protected key ID to match `docs/release/release-key-id.txt` and the
protected public key to match the committed key. `broker-production` stores
only trusted public keys. Secrets never
enter PR jobs. Private keys use restrictive permissions in runner temporary
storage and are never cached or uploaded. The PR gate may still compile native
brokers for ephemeral testing; it does not upload them.

The broker contract gate can reuse the successful client release check at the
same frozen public commit. It verifies the producing tag workflow, run and
attempt, immutable artifact identity, clean source, complete task coverage and
pinned runtime profile before accepting the report. Missing, expired, oversized
or different-Bun evidence runs a fresh complete check; a failed producer, wrong identity or inconsistent
report stops the gate. The broker retains either executed evidence or the source
report and reuse receipt, including flaky-task diagnostics, for 30 days.

Staging packages last 30 days. The protected signing job acquires a fresh pinned
browser, with no shared Actions browser cache restored into that job.
The setup probe requires Linux font coverage as well as browser rendering;
missing fonts install fontconfig plus Playwright's baseline FreeFont,
WenQuanYi and emoji packages without restoring the shared browser cache. Missing
libraries use Playwright dependency setup.

A manual branch dispatch is a no-publish rehearsal. After the client rehearsal
passes at the same commit, run `gh workflow run broker-release.yml --repo
cosyncing/cosyncing --ref <review-branch> -f client_run_id=<client-run-id>`.
The gate validates and reuses that specific rehearsal report. Omitting the input
exercises the fresh-check fallback. Read-only jobs then validate package handoff
and broker/web parity; production signing and every release write are skipped.
The rehearsal retains a cold-browser rendering image and system-font coverage
for Latin, Chinese, Japanese, Korean, Arabic and emoji. Inspect these alongside
the normal web scenarios before accepting a browser-setup change.

## Website installer publication

The generated installers are version-specific: they embed the version, release
download base, public keys, and artifact digests. Do not copy templates, replace
their download base with `latest`, or hand-edit rendered scripts.

After each stable broker promotion, in the
[website repository](https://github.com/cosyncing/cosyncing.github.io):

1. Run `python3 scripts/sync-installers.py` from its root. It downloads all four
   scripts from GitHub's current stable broker release and records their source
   in `installers.json`. It downloads all four before replacing any local copy.
2. Review the four scripts and `installers.json`, commit them together, and push
   through the website's publication procedure. Signing private keys are never
   needed; the scripts already contain their intended public trust anchors.
3. After GitHub Pages deploys, confirm all four `https://cosyncing.com/<name>`
   URLs return script text matching the promoted release assets. An HTML page,
   stale version, or missing endpoint means website publication is incomplete.

The website refresh is a separate step from broker promotion. Until it deploys,
the short URLs still install the previous mirrored version. GitHub's
`releases/latest/download/<name>` URLs remain the direct fallback. To restore
an earlier accepted website mirror, restore all four scripts and their
`installers.json` from the same reviewed website commit.

## Final asset inventory

The release contains 29 files for the new `<version>`.

- `cosyncing-app.js` and `cosyncing-web-app.tar.gz`, each with
  `.intoto.jsonl` provenance and its `.intoto.jsonl.sig` Ed25519 signature;
- `cosyncing-client-<version>-linux-x64.tar.gz`,
  `cosyncing-client-<version>-macos-arm64-unsigned.zip`,
  `cosyncing-client-<version>-windows-x64-unsigned.zip` and
  `cosyncing-client-<version>-android.apk`
- `install.sh`, `install-server.sh`, `install.ps1`, `install-server.ps1`;
- `release-manifest.json` and `SHA256SUMS`, each with `.sig`, `.p256.sig`
  and `.p256.der.sig` signatures;
- `release-key.pem`, `release-key-p256.pem`;
- `software-inventory.json`, `software-bom.spdx.json`, `LICENSE`, `NOTICE`,
  `THIRD_PARTY_NOTICES.txt`.

Staging evidence is not a final asset. No `cosyncing-linux-*` or
`cosyncing-darwin-*` broker, platform broker archive, or Bun runtime archive is
published. The exact-set checks include hidden files, directories and symlinks.
The JavaScript payload check requires UTF-8 JavaScript with the Bun interpreter
line and parses its syntax; renaming a native executable to `.js` cannot pass.
Electron client binaries remain allowed inside their expected desktop archives.

The software inventory and SPDX 2.3 SBOM enumerate the broker JavaScript
dependency closure and identify the distributed web/client archives. They do
not enumerate client dependencies. The Flutter web sidecar retains
`app/assets/NOTICES`, and each desktop archive carries the
[Electron, Chromium and application notices](../legal/third-party-licenses.md#desktop-downloads).
Generated broker notices contain each bundled JavaScript dependency's
licence. Bun is recorded as an **external runtime requirement**, not a bundled
component. Installers reuse a suitable Bun or fetch the pinned upstream archive
directly; users do not need to preinstall Bun. cosyncing does not mirror that
archive into its release.

The signed manifest carries the same pinned table as `jsApp.bunRuntime`: the
Bun version and, for each installer host, the upstream asset name, SHA-256
digest and size. That version can be newer than `jsApp.minimumBunVersion`: the
installers place it, while hosts already above the minimum keep their Bun. An
installed broker's `cosy update` reads the table when a release raises
`jsApp.minimumBunVersion` above the host's Bun, because the updater is always
the older build and its own compiled pins describe the runtime it was built
with. Readers that predate the field ignore it.

## Manifest and installed-version compatibility

`schemaVersion: 1` and the Ed25519 signing payload encoding stay unchanged.
The parser now accepts `artifacts: []` only with valid `jsApp`, `contract` and
`webApp` metadata. Empty releases, malformed metadata, untrusted keys and invalid
signatures fail closed. Native-target verification remains available for legacy
manifests and tests; no fake native descriptor represents JavaScript.

This is an extension to the manifest's accepted shapes, **not backward
compatibility with every schema-1 reader**. Published 0.5.2 bootstrap-js brokers
reject an empty native list before selecting `jsApp`. Those installations must
rerun the new release's installer, followed by `setup` if using the server
installer, to acquire the updated parser. Native installations with schema-1
receipts are refused by both installers. Native-to-JavaScript migration remains
unsupported pending an accepted state-preserving procedure; rerunning the
installer is not that procedure. Do not delete state or edit receipts by hand.
See [installer migration](../installation/script-install.md#migrating-older-installer-owned-brokers).

New `bootstrap-js` builds retain the signed self-update path, recorded runtime,
installation receipt, versioned web sidecar and health-checked rollback. The
client uses authenticated `GET` and `POST /api/broker/update` for that path.
Legacy `bun-js` installations remain package-manager owned until the operator
confirms [installer migration](../installation/script-install.md#npm-installations);
they cannot consume this channel before that takeover.

No broker/client wire fields or compatibility rules change, so no wire contract
revision or client minimum revision changes with this packaging work. Matching
release clients still need new builds at the new release commit. Previously
published 0.5.2 clients cannot be relabelled as same-commit candidates.

## Native distribution boundary

Keep `COSYNCING_BINARY_RELEASE_LEGAL_APPROVED` **unset**. The JavaScript workflow
has no native publication path, even if that variable is set. Any future channel
carrying an embedded-runtime broker requires the dated approval and protected
legal gate specified in
[Compiled broker distribution readiness](../legal/binary-distribution-readiness.md),
as well as a reviewed packaging/workflow change. This is an engineering packaging
control, not legal clearance for compiled Bun applications.

## Signing and acceptance

Each release is signed by a key **pair**, not a key: Ed25519 for the manifest a
broker verifies, and ECDSA P-256 beside it for installers whose crypto library
cannot load an Ed25519 SPKI — stock macOS LibreSSL, and Windows PowerShell. The
P-256 signature is published in two encodings of the same signature: raw `r||s`
for .NET, and a DER SEQUENCE for `openssl dgst -verify`.

The manifest carries one `keyId` for the pair. **Rotate both keys together, under
one new identifier.** Replacing only one leaves a release whose manifest claims an
identity that half its signatures no longer belong to, and the failure appears on
whichever hosts use the key that did not move — macOS and Windows for P-256, every
Linux host and every self-update for Ed25519. Installers pin both public keys, so
a rotated pair reaches operators only through a reviewed release, exactly as a
single key does.

If a signing key may be compromised, stop candidate creation and stable
promotion, remove affected drafts, revoke the key identifier from the trusted
key set, rotate protected environment secrets, and publish a security advisory.
Existing releases signed only by the revoked key must not be offered by the
stable channel. Introduce a new key through a reviewed client/broker release;
never replace a trusted key silently or accept an unprotected rotation manifest.

Broad private-network and specialized-device evidence is optional and never a
promotion prerequisite. A full app-triggered upgrade/unhealthy-rollback run
against a published candidate remains a maintainer acceptance lane until a
credential-free GitHub-hosted fixture can reproduce that topology.
