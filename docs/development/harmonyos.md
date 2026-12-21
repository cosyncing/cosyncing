# HarmonyOS NEXT client

The ARM64 phone and tablet target uses the same `apps/client/lib` entry,
Riverpod state, localizations, broker protocol and Drift migrations as the
other Flutter clients. It has a native Stage application in `apps/client/ohos`.
The initial compatibility target is HarmonyOS 5.0.5, API 17. Treat it as
provisional until verified on a signed build.

## Working on a feature

Make shared feature changes once under `apps/client/lib` or `packages/dart`.
Keep platform decisions at the service or input boundary. A change to a
mobile feature needs a HarmonyOS path and corresponding behavior in the
existing feature tests. For a new plugin, inspect its OHOS implementation
and add a pinned source to `scripts/client/harmonyos.ts` where necessary.
The host job selects feature scenarios named with `HarmonyOS ` or `(ohos)`.
Include the CPF target in shared platform loops with
`TargetPlatform.values.where(isHarmonyPlatform)` to exercise the same scenario.
Exercise the feature on a signed phone and tablet before claiming parity.

Use Bun from the repository root on Linux. The build script checks out
[Flutter OHOS](https://gitcode.com/CPF-Flutter/flutter_flutter) at
`3.47.9+ohos-1.0.0-beta` with Dart 3.13.7. The OHOS PDFium plugin needs
Flutter 3.47 or newer. The normal client retains the SDK pinned by `.fvmrc`.
An existing checkout of that exact CPF revision can be selected with
`HARMONY_FLUTTER_ROOT`.

| Command | Result |
| --- | --- |
| `bun run client:build:harmonyos prepare` | Stage the app, resolve the OHOS dependency lock and generate localizations. |
| `bun run client:build:harmonyos prepare --update-lock` | Refresh `apps/client/ohos/pubspec.lock` after dependency changes. Review and include it with the change. |
| `bun run client:build:harmonyos check` | Analyze staged Dart sources and exercise credentials, keyboard, sending and updates on the host. Required for non-documentation PRs. |
| `bun run client:build:harmonyos project` | Prepare the full project for DevEco Studio and signed device tests. |
| `bun run client:build:harmonyos hap` | Build an unsigned release HAP for signing and device installation. |
| `bun run client:build:harmonyos app` | Build an unsigned release APP for the store signing process. |

The last three commands require [Huawei's tools](https://developer.huawei.com/consumer/cn/download/command-line-tools-for-hmos).
Use a current SDK with the Push Kit token update API available at compile
time. Set `DEVECO_SDK_HOME` to the SDK root containing `default/openharmony`.
Put Node, ohpm, hvigorw and hdc on PATH and configure the repositories per
[Huawei's command line instructions](https://developer.huawei.com/consumer/cn/doc/harmonyOS-guides/ide-hmos-command-line-building-app/).
The script prints the staged client directory under `output/harmonyos`.
Open its `ohos` directory in DevEco Studio. Keep signing material outside the
tracked project. Use the same AppGallery identity for every upgrade.

The build copies current source and resources into a fresh staging directory.
The OHOS notification adapter is substituted there because upstream Flutter
lacks the OHOS notification types. The Flutter version comes from the shared
pubspec. The device version code is 1,000,000 plus the shared build number.
Unsigned outputs are in `output/harmonyos/dist`. See [client distribution](../release/client-distribution.md#harmonyos-next).
AppGallery handles updates. The app checks at launch, on resume after 15
minutes and on manual refresh. Only the user's update action opens the
system dialog.

## Remote wake

The deployment model is open pending device tests. Normal builds request
no token and register no Push Kit receiver. The broker contract is unchanged.
For a signed development project with [Push Kit](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/push-get-token)
provisioned, stage `bun run client:build:harmonyos project --push-probe`.
Pass `--dart-define=COSYNCING_HARMONY_PUSH_PROBE=true` when running the
device smoke test to request a token explicitly. Only a success flag crosses
the platform channel. No token is sent to a broker or logged by the probe.

Before enabling delivery, validate consent, rotation, revocation, deduplication
and content-free notifications. Keep publisher credentials off the device.

[Huawei background messages](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/push-background)
can be delayed until the app returns to the foreground. Test a suspended
and a terminated app separately. A timely closed-app alert still needs an
approved visible notification flow and delivery evidence.

## Device acceptance

Use a disposable broker and test application profile. Keep the same signing
identity across upgrade tests. Record results for each OS and device size.

1. Run `integration_test/app_smoke_test.dart` with the CPF SDK and device.
   The HarmonyOS case reopens a temporary database with the production schema
   and round-trips a long credential through the real Asset Store.
2. Pair by QR and by text. Test expired links, locked storage, offline starts,
   revocation and cleanup. Switch servers and proxies, verify saved identities,
   replay drafts and the outbox, then repeat after killing the process.
3. Use the live broker flow and exercise every agent, Observe, Drive,
   permissions, questions, control transfers, terminal, history, usage,
   schedules, server settings and updates. Test touch, keyboard, back,
   split windows, IME composition, text scaling and screen readers.
4. Pick, drop and paste files, text and screenshots. Test denials and size
   limits. Inspect HTML isolation, PDF, image, audio and video playback.
   Save and share files and reports. Background, cancel and resume a transfer.
   Verify recovery and ensure required-proxy traffic never goes direct.
5. Test microphone consent, dictation, speech output, device time zones and
   notification grants, grouping, sound settings, taps, clearing and opt-out.
   Confirm restricted clipboard permission eligibility with the publisher.
   Record foreground, suspended and terminated behavior separately.
6. Install the next signed version over the previous one. Verify migrations,
   file ownership, pairing and AppGallery update detection. Exercise failed
   updates and a recovery build with a higher version code.

Record signed device evidence before declaring feature parity.
