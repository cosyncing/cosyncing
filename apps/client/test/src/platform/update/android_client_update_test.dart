import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:broker_crypto/broker_crypto.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/platform/update/android_client_update.dart';
import 'package:cosyncing_client/src/platform/update/android_update_platform_contract.dart';
import 'package:cosyncing_client/src/platform/update/stable_release_manifest.dart';
import 'package:dio/dio.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

import '../../../support/feature/fake_file_downloads.dart';

void main() {
  const digest =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  Map<String, Object?> manifest({
    String version = '1.2.0',
    int versionCode = 12,
    String signer = digest,
  }) => {
    'schemaVersion': 1,
    'product': 'cosyncing',
    'channel': 'stable',
    'version': version,
    'androidApp': <String, Object?>{
      'name': 'cosyncing-client-$version-android.apk',
      'applicationId': 'com.cosyncing.client',
      'versionCode': versionCode,
      'size': 1024,
      'sha256': digest,
      'url':
          'https://github.com/cosyncing/cosyncing/releases/download/'
          'broker-v$version/cosyncing-client-$version-android.apk',
      'signerSha256': signer,
    },
  };

  test('accepts the exact promoted GitHub APK identity', () {
    final candidate = parseAndroidUpdateCandidate(manifest());
    expect(candidate?.version, '1.2.0');
    expect(candidate?.versionCode, 12);
    expect(candidate?.signerSha256, digest);
    // The mirror's copy first, then the exact URL the signed manifest names.
    expect(candidate?.downloadUrls.map((url) => '$url'), [
      'https://dl.cosyncing.com/broker-v1.2.0/'
          'cosyncing-client-1.2.0-android.apk',
      'https://github.com/cosyncing/cosyncing/releases/download/'
          'broker-v1.2.0/cosyncing-client-1.2.0-android.apk',
    ]);
  });

  group('release sources', () {
    const mirrorManifest =
        'https://dl.cosyncing.com/latest/release-manifest.json';
    const gitHubManifest =
        'https://github.com/cosyncing/cosyncing/releases/latest/download/'
        'release-manifest.json';
    const mirrorApk =
        'https://dl.cosyncing.com/broker-v1.2.0/'
        'cosyncing-client-1.2.0-android.apk';
    const gitHubApk =
        'https://github.com/cosyncing/cosyncing/releases/download/'
        'broker-v1.2.0/cosyncing-client-1.2.0-android.apk';

    late Directory downloads;
    late PathProviderPlatform previousPaths;
    setUp(() {
      downloads = Directory.systemTemp.createTempSync('android-update-');
      previousPaths = PathProviderPlatform.instance;
      PathProviderPlatform.instance = DownloadTemporaryPaths(downloads.path);
    });
    tearDown(() {
      PathProviderPlatform.instance = previousPaths;
      downloads.deleteSync(recursive: true);
    });

    /// Both hosts serving the same signed release, and the device that asks.
    Future<
      ({
        _ReleaseHosts hosts,
        ProviderContainer container,
        _FakeAndroidPlatform platform,
      })
    >
    publish() async {
      final keys = await PairingCrypto.generateIdentityKeyPair();
      final apk = Uint8List.fromList(List.generate(1024, (i) => i % 251));
      final apkDigest = (await sha256StreamDigest(Stream.value(apk))).digest;
      final value = manifest();
      (value['androidApp']! as Map<String, Object?>)['sha256'] = apkDigest
          .substring('sha256:'.length);
      final manifestBytes = utf8.encode(jsonEncode(value));
      final signature = base64UrlDecodeNoPadding(
        await PairingCrypto.signIdentityMessage(
          privateKey: keys.privateKey,
          message: manifestBytes,
        ),
      );
      final hosts = _ReleaseHosts();
      for (final url in [mirrorManifest, gitHubManifest]) {
        hosts.files[url] = manifestBytes;
        hosts.files['$url.sig'] = signature;
      }
      hosts.files[mirrorApk] = apk;
      hosts.files[gitHubApk] = apk;
      final platform = _FakeAndroidPlatform(versionCode: 11, signer: digest);
      final container = ProviderContainer(
        overrides: [
          androidUpdatePlatformProvider.overrideWithValue(platform),
          androidClientVersionProvider.overrideWithValue('1.1.0'),
          stableReleasePublicKeyProvider.overrideWithValue(keys.publicKey),
          stableReleaseDioProvider.overrideWithValue(
            Dio()..httpClientAdapter = hosts,
          ),
          androidUpdateNoticeLocalizationsProvider.overrideWithValue(
            lookupAppLocalizations(const Locale('en')),
          ),
          sessionNotificationLifecycleMonitorProvider.overrideWithValue(
            _ResumedLifecycle(),
          ),
        ],
      );
      addTearDown(container.dispose);
      return (hosts: hosts, container: container, platform: platform);
    }

    // What the mirror does wrong, and every request the device then makes,
    // in order. The device always installs a verified copy.
    final faults = <String, (void Function(_ReleaseHosts), List<String>)>{
      'a healthy mirror serves everything; GitHub is never asked': (
        (_) {},
        [mirrorManifest, '$mirrorManifest.sig', mirrorApk],
      ),
      'an unreachable mirror falls back to GitHub for both': (
        (hosts) => hosts.down.add('dl.cosyncing.com'),
        [
          mirrorManifest,
          gitHubManifest,
          '$gitHubManifest.sig',
          mirrorApk,
          gitHubApk,
        ],
      ),
      'a manifest the release key did not sign is passed over': (
        (hosts) => hosts.files['$mirrorManifest.sig'] = Uint8List(64),
        [
          mirrorManifest,
          '$mirrorManifest.sig',
          gitHubManifest,
          '$gitHubManifest.sig',
          mirrorApk,
        ],
      ),
      'a missing mirror APK falls back to GitHub': (
        (hosts) => hosts.files.remove(mirrorApk),
        [mirrorManifest, '$mirrorManifest.sig', mirrorApk, gitHubApk],
      ),
      'an altered mirror APK is discarded for GitHub': (
        (hosts) => hosts.files[mirrorApk] = Uint8List(1024),
        [mirrorManifest, '$mirrorManifest.sig', mirrorApk, gitHubApk],
      ),
    };
    for (final MapEntry(key: name, value: (fault, requests))
        in faults.entries) {
      test(name, () async {
        final (:hosts, :container, :platform) = await publish();
        fault(hosts);

        final offered = await container.read(
          androidClientUpdateControllerProvider.future,
        );
        expect(offered.status, AndroidClientUpdateStatus.available);
        await container
            .read(androidClientUpdateControllerProvider.notifier)
            .downloadAndInstall();

        expect(
          container
              .read(androidClientUpdateControllerProvider)
              .valueOrNull
              ?.status,
          AndroidClientUpdateStatus.installerLaunched,
        );
        expect(platform.installCalls, 1);
        expect(hosts.requested, requests);
      });
    }

    test('no reachable source fails the check, to be retried', () async {
      final (:hosts, :container, platform: _) = await publish();
      hosts.down.addAll(['dl.cosyncing.com', 'github.com']);

      final state = await container.read(
        androidClientUpdateControllerProvider.future,
      );
      expect(state.status, AndroidClientUpdateStatus.failed);
      expect(state.detailCode, 'check-failed');
      expect(hosts.requested, [mirrorManifest, gitHubManifest]);
    });
  });

  test('authenticates manifest bytes before parsing them', () async {
    final keys = await PairingCrypto.generateIdentityKeyPair();
    final bytes = utf8.encode(jsonEncode(manifest()));
    final signature = await PairingCrypto.signIdentityMessage(
      privateKey: keys.privateKey,
      message: bytes,
    );
    final signatureBytes = base64UrlDecodeNoPadding(signature);

    expect(
      await verifyAndroidReleaseManifestSignature(
        manifestBytes: bytes,
        signatureBytes: signatureBytes,
        publicKey: keys.publicKey,
      ),
      isTrue,
    );
    expect(
      await verifyAndroidReleaseManifestSignature(
        manifestBytes: [...bytes, 0],
        signatureBytes: signatureBytes,
        publicKey: keys.publicKey,
      ),
      isFalse,
    );
  });

  test('rejects a release URL outside the exact broker tag', () {
    final value = manifest();
    final app = value['androidApp']! as Map<String, Object?>;
    app['url'] = 'https://example.com/cosyncing.apk';
    expect(parseAndroidUpdateCandidate(value), isNull);
  });

  test(
    'reports an available update only when name and code both advance',
    () async {
      final container = ProviderContainer(
        overrides: [
          androidUpdatePlatformProvider.overrideWithValue(
            _FakeAndroidPlatform(versionCode: 11, signer: digest),
          ),
          androidClientVersionProvider.overrideWithValue('1.1.0'),
          androidManifestFetcherProvider.overrideWithValue(
            () async => manifest(),
          ),
        ],
      );
      addTearDown(container.dispose);

      final state = await container.read(
        androidClientUpdateControllerProvider.future,
      );
      expect(state.status, AndroidClientUpdateStatus.available);
      expect(state.candidate?.version, '1.2.0');
    },
  );

  test(
    'fails closed when semantic version and Android code disagree',
    () async {
      final container = ProviderContainer(
        overrides: [
          androidUpdatePlatformProvider.overrideWithValue(
            _FakeAndroidPlatform(versionCode: 12, signer: digest),
          ),
          androidClientVersionProvider.overrideWithValue('1.1.0'),
          androidManifestFetcherProvider.overrideWithValue(
            () async => manifest(versionCode: 11),
          ),
        ],
      );
      addTearDown(container.dispose);

      final state = await container.read(
        androidClientUpdateControllerProvider.future,
      );
      expect(state.status, AndroidClientUpdateStatus.failed);
      expect(state.detailCode, 'release-version-incoherent');
    },
  );
}

/// The release hosts at the HTTP boundary: the files each URL serves, and the
/// hosts the device cannot reach.
final class _ReleaseHosts implements HttpClientAdapter {
  final files = <String, Uint8List>{};
  final down = <String>{};
  final requested = <String>[];

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requested.add('${options.uri}');
    if (down.contains(options.uri.host)) {
      throw DioException.connectionError(
        requestOptions: options,
        reason: 'unreachable',
      );
    }
    final bytes = files['${options.uri}'];
    if (bytes == null) return ResponseBody.fromString('', 404);
    return ResponseBody.fromBytes(
      bytes,
      200,
      headers: {
        Headers.contentLengthHeader: ['${bytes.length}'],
      },
    );
  }

  @override
  void close({bool force = false}) {}
}

final class _ResumedLifecycle implements BrokerAppLifecycleMonitor {
  @override
  BrokerAppLifecycleState get currentState => BrokerAppLifecycleState.resumed;

  @override
  Stream<BrokerAppLifecycleState> get stateChanges => const Stream.empty();

  @override
  void dispose() {}
}

final class _FakeAndroidPlatform implements AndroidUpdatePlatform {
  _FakeAndroidPlatform({
    required this.versionCode,
    required this.signer,
  });

  final int versionCode;
  final String signer;
  int identityCalls = 0;
  int installCalls = 0;
  final starts = <AndroidUpdateDownloadNotice>[];
  final percents = <int>[];
  final stops = <AndroidUpdateReadyNotice?>[];

  @override
  bool get supported => true;

  @override
  Future<AndroidInstalledAppIdentity> installedIdentity() async {
    identityCalls += 1;
    return AndroidInstalledAppIdentity(
      applicationId: 'com.cosyncing.client',
      versionCode: versionCode,
      signerSha256: signer,
    );
  }

  @override
  Future<AndroidInstallLaunchResult> installApk({
    required String path,
    required String applicationId,
    required String version,
    required int versionCode,
    required String signerSha256,
  }) async {
    installCalls += 1;
    return AndroidInstallLaunchResult.launched;
  }

  @override
  Future<bool> startDownloadService(AndroidUpdateDownloadNotice notice) async {
    starts.add(notice);
    return true;
  }

  @override
  Future<void> showDownloadProgress(int percent) async => percents.add(percent);

  @override
  Future<void> stopDownloadService({AndroidUpdateReadyNotice? ready}) async =>
      stops.add(ready);
}
