// Shared signed stable-release metadata for native client update checks.
// ignore_for_file: public_member_api_docs

import 'dart:convert';
import 'dart:typed_data';

import 'package:broker_crypto/broker_crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

const stableReleasePublicKey =
    'MCowBQYDK2VwAyEA212_jMFGHeMA4GFANcquhrjxzNOA37XXpUbYj4lusI8';
const int _maxManifestBytes = 256 * 1024;
const int _ed25519SignatureBytes = 64;

/// One place the stable release is published.
///
/// Every source serves the same signed bytes, so a source is only a
/// transport: the manifest signature and the digests it names decide what is
/// installed, wherever the bytes came from. A source that is down, slow or
/// wrong costs a fallback, never a bad install.
final class StableReleaseSource {
  const StableReleaseSource({
    required this.manifestUrl,
    required this.assetBase,
  });

  /// The latest stable release's manifest; its signature is beside it.
  final String manifestUrl;

  /// The directory holding every release's assets, ending in `/`.
  final String assetBase;

  String get signatureUrl => '$manifestUrl.sig';

  /// Where this source keeps asset [name] of release [version].
  Uri assetUri(String version, String name) =>
      Uri.parse('${assetBase}broker-v$version/$name');
}

/// The project's download mirror: a byte-identical copy of each promoted
/// release, for networks where GitHub's download hosts are slow or blocked.
const stableReleaseMirror = StableReleaseSource(
  manifestUrl: 'https://dl.cosyncing.com/latest/release-manifest.json',
  assetBase: 'https://dl.cosyncing.com/',
);

/// The GitHub release itself, where every release is published first.
const stableReleaseGitHub = StableReleaseSource(
  manifestUrl:
      'https://github.com/cosyncing/cosyncing/releases/latest/download/'
      'release-manifest.json',
  assetBase: 'https://github.com/cosyncing/cosyncing/releases/download/',
);

/// The order sources are tried in: the mirror first, then GitHub.
const List<StableReleaseSource> stableReleaseSources = [
  stableReleaseMirror,
  stableReleaseGitHub,
];

typedef StableReleaseManifestFetcher = Future<Map<String, Object?>> Function();

final stableReleaseSourcesProvider = Provider<List<StableReleaseSource>>(
  (_) => stableReleaseSources,
);

final stableReleasePublicKeyProvider = Provider<String>(
  (_) => stableReleasePublicKey,
);

// A source that never answers must not hold the next one back for long.
final stableReleaseDioProvider = Provider<Dio>(
  (_) => Dio(BaseOptions(connectTimeout: const Duration(seconds: 10))),
);

final stableReleaseManifestFetcherProvider =
    Provider<StableReleaseManifestFetcher>((ref) {
      return () async {
        final dio = ref.read(stableReleaseDioProvider);
        final publicKey = ref.read(stableReleasePublicKeyProvider);
        Object failure = StateError('no stable release source');
        var trace = StackTrace.current;
        for (final source in ref.read(stableReleaseSourcesProvider)) {
          try {
            return await _fetchVerifiedManifest(dio, source, publicKey);
          } on Object catch (error, stack) {
            failure = error;
            trace = stack;
          }
        }
        Error.throwWithStackTrace(failure, trace);
      };
    });

Future<Map<String, Object?>> _fetchVerifiedManifest(
  Dio dio,
  StableReleaseSource source,
  String publicKey,
) async {
  final bytes = await _boundedGet(
    dio,
    source.manifestUrl,
    maxBytes: _maxManifestBytes,
    accept: 'application/json',
  );
  final signature = await _boundedGet(
    dio,
    source.signatureUrl,
    maxBytes: _ed25519SignatureBytes,
    accept: 'application/octet-stream',
  );
  if (!await verifyStableReleaseManifestSignature(
    manifestBytes: bytes,
    signatureBytes: signature,
    publicKey: publicKey,
  )) {
    throw const FormatException('release manifest signature is invalid');
  }
  return decodeStableReleaseManifest(bytes);
}

Future<List<int>> _boundedGet(
  Dio dio,
  String url, {
  required int maxBytes,
  required String accept,
}) async {
  final response = await dio.get<ResponseBody>(
    url,
    options: Options(
      responseType: ResponseType.stream,
      receiveTimeout: const Duration(seconds: 20),
      sendTimeout: const Duration(seconds: 20),
      headers: {'Accept': accept},
    ),
  );
  final body = response.data;
  if (body == null) {
    throw const FormatException('release metadata size is invalid');
  }
  final bytes = BytesBuilder(copy: false);
  await for (final chunk in body.stream) {
    if (bytes.length + chunk.length > maxBytes) {
      throw const FormatException('release metadata size is invalid');
    }
    bytes.add(chunk);
  }
  final value = bytes.takeBytes();
  if (value.isEmpty) {
    throw const FormatException('release metadata size is invalid');
  }
  return value;
}

Future<bool> verifyStableReleaseManifestSignature({
  required List<int> manifestBytes,
  required List<int> signatureBytes,
  String publicKey = stableReleasePublicKey,
}) async {
  if (manifestBytes.isEmpty ||
      manifestBytes.length > _maxManifestBytes ||
      signatureBytes.length != _ed25519SignatureBytes) {
    return false;
  }
  return PairingCrypto.verifyIdentitySignature(
    publicKey: publicKey,
    message: manifestBytes,
    signature: base64UrlNoPadding(signatureBytes),
  );
}

Map<String, Object?> decodeStableReleaseManifest(List<int> bytes) {
  final value = jsonDecode(utf8.decode(bytes));
  if (value is! Map<String, Object?>) {
    throw const FormatException('release manifest is not an object');
  }
  return value;
}

final stableReleaseVersionPattern = RegExp(r'^\d+\.\d+\.\d+$');

int? compareStableReleaseVersions(String candidate, String current) {
  if (!stableReleaseVersionPattern.hasMatch(candidate) ||
      !stableReleaseVersionPattern.hasMatch(current)) {
    return null;
  }
  final left = candidate.split('.').map(int.parse).toList(growable: false);
  final right = current.split('.').map(int.parse).toList(growable: false);
  for (var index = 0; index < 3; index += 1) {
    if (left[index] != right[index]) return left[index].compareTo(right[index]);
  }
  return 0;
}
