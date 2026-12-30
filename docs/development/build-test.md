# Public build and test instructions

Use Flutter 3.44.9 from `.fvmrc`, Dart supplied by that SDK, and Bun 1.4.5 from
`package.json`. No sibling checkout, private service, or locally preinstalled
agent CLI is required for deterministic gates.

During implementation, select the affected feature or suite. For the final
implementation candidate, run the complete check once:

```bash
bun run check
```

See [Tests and CI](testing.md) for functional coverage rules, runtime targets,
selection, sharding, and flake handling. Documentation-only edits use its
lightweight validation path. Individual tools below remain available for
diagnosis; do not run them all again after the shared runner has already
covered them:

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run client:format
bun run typecheck
bun run ci:audit-workflows
bun run ci:check-boundaries
bun run contract:check
bun run client:analyze
bun run client:test
```

The four reusable Dart packages have independent analysis and test gates. Run
these commands from each directory under `packages/dart/`: `broker_contract`,
`broker_client`, `broker_client_flutter`, and `broker_crypto`.

```bash
flutter pub get
flutter analyze
flutter test
```

## Electron desktop packages

Use Node 22.14.0 and the pinned Bun on Linux x64, Windows x64 or Apple
Silicon macOS. After `bun install --frozen-lockfile`, run from the root:

```bash
node apps/desktop/node_modules/electron/install.js
bun run workspace:build
bun run scripts/desktop/package.ts
bun run scripts/desktop/check-package.ts
```

On Linux run the last command under `xvfb-run -a`. On Windows use a clean
disposable account because the check runs Setup and its uninstaller.
See the [desktop build instructions](../../apps/desktop/README.md) for
prerequisites and package details.

## Flutter builds

CI retains Flutter desktop smoke builds alongside Android, iOS and web:

```bash
bun run scripts/client/run-client-command.ts flutter build web --release
bun run scripts/client/run-client-command.ts flutter build linux --debug
bun run scripts/client/run-client-command.ts flutter build apk --debug
bun run scripts/client/run-client-command.ts flutter build macos --debug
bun run scripts/client/run-client-command.ts flutter build ios --simulator --debug
bun run scripts/client/run-client-command.ts flutter build windows --debug
```

Run only commands supported by the current host. GitHub-hosted jobs provide the
authoritative cross-platform result. Tests may create ignored files under
`output/`; they are ephemeral and must not be committed.

Flutter Linux builds also require the standard GTK, WebKitGTK 4.1, and libsoup
3 development packages installed by `ci.yml`.
