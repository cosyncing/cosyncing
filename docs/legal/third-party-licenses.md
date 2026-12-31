# Third-party license inventory

First-party source is Apache-2.0. Runtime and development dependencies retain
their own licenses as declared in `bun.lock`, `pubspec.lock`, and upstream
packages. Signed JavaScript broker releases generate `software-inventory.json`
and an SPDX SBOM for the broker dependency closure, including the reviewed
`@clack/prompts` dependency closure. They identify web and desktop archives
separately. The web sidecar retains its Flutter notices in `app/assets/NOTICES`.
Candidate assembly emits `THIRD_PARTY_NOTICES.txt` from the exact licence file
of every external JavaScript package. These assets are covered by signed
checksums. Bun is an external requirement installed directly from upstream or
reused on the host; no runtime archive or embedded-runtime broker is distributed
in that release. Its notices therefore omit Bun's licence section.

The optional compiled-notice generator retains the exact pinned Bun 1.4.3
licence for ephemeral native tests and any future approved native distribution.
It does not make that blocked distribution eligible for publication.

The retired npm package has its own notice file. It contains one
JavaScript application bundle and no runtime, so its `THIRD_PARTY_NOTICES.txt`
carries the licence text of every bundled external package and omits Bun's —
Bun is not distributed in it. See
[npm JavaScript distribution readiness](npm-javascript-distribution-readiness.md).

This inventory is not a determination that compiled-binary redistribution
obligations are satisfied. Bun states that its runtime statically links LGPL-2
JavaScriptCore/WebKit and identifies a relinking obligation. Compiled native
broker distribution is fail-closed until the conditions in
[Compiled broker distribution readiness](binary-distribution-readiness.md) are
met and explicitly approved.

The project was informed by the MIT-licensed Happy Coder project, credited in
NOTICE. No third-party research PDFs, papers, screenshots, archived
plugins, or predecessor `thirdparty/` trees are distributed from this public
lineage. The one adapted package is listed under
[Copied or adapted material](#copied-or-adapted-material). `apps/poc-ui/` is
first-party retained test tooling, not a vendored application.

If copied or adapted third-party material is added later, its source, version,
license, modification status, and required notice must be recorded here before
merge.

## Desktop downloads

Each desktop download includes the Apache-2.0 `LICENSE.txt`, `NOTICE`,
the release notes as `README.md`, and `THIRD-PARTY-LICENSES.txt`. Electron
45.8.2 and its Chromium runtime ship with `LICENSE.electron.txt` and
`LICENSES.chromium.html` beside the binary on Windows and under `app/`
on Linux. The Mac app keeps all these files in `Contents/Resources`.

The desktop build records the external packages resolved by Bun for the
renderer, worker, main process and preload. Packaging collects their licence
texts plus undici (loaded separately), Lato (SIL Open Font License), and the
reader resources below. The published remark-math and rehype-katex packages
give the MIT attribution in their READMEs. The reader notices supply the
full MIT terms shared with KaTeX. A missing package licence stops packaging.

## Desktop and browser file readers

Both builds include `reader-licenses.txt` with the notices for these packages
and the PDF fonts, character maps and image decoders.

| Package | Version | License | Bundled resources |
| --- | --- | --- | --- |
| pdfjs-dist | 6.5.438 | Apache-2.0 | Worker, standard fonts, character maps, JavaScript JBIG2 and OpenJPEG decoders |
| katex | 0.16.47 | MIT | Stylesheet with WOFF2 sources only and the WOFF2 fonts |
| remark-math | 6.0.0 | MIT | Markdown math parser |
| rehype-katex | 7.0.1 | MIT | Formula renderer |

## Flutter client

The packages in `apps/client/pubspec.lock` keep their own licences, which Flutter
collects into the `NOTICES` of every build. Among them is `flutter_math_fork` 0.7.4
(Apache-2.0), which draws formulas and bundles the KaTeX fonts (MIT). Flutter only
collects a package's main licence, so `apps/client/assets/licenses/KaTeX.txt` adds
the one of the fonts.

## Copied or adapted material

| Path | Source | Version | License | Modified |
| --- | --- | --- | --- | --- |
| `packages/dart/flutter_local_notifications_windows/` | [`flutter_local_notifications_windows`](https://github.com/MaikuB/flutter_local_notifications/tree/master/flutter_local_notifications_windows) (pub.dev) | 3.1.1, forked as `3.1.1+cosyncing.1` | BSD-3-Clause, Copyright 2024 Michael Bui | Yes |

The Flutter Windows build uses this fork through `dependency_overrides`. The fork
keeps upstream's `LICENSE` unchanged, and marks every change `cosyncing:` in
the source. Its `README-fork.md` lists the changes, the upstream files it left
out, and how to update it. Flutter bundles the package's `LICENSE` into the
client's licence notices, so the BSD notice ships with the compiled plugin.
