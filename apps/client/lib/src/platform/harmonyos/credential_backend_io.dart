import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:cosyncing_client/src/platform/harmonyos/harmonyos.dart';
import 'package:cryptography/cryptography.dart';
import 'package:path_provider/path_provider.dart';

/// Keeps the upstream mobile and desktop credential providers unchanged.
SecureBrokerCredentialBackend createDeviceCredentialBackend() => isHarmonyDevice
    ? HarmonyCredentialBackend(
        directory: getApplicationSupportDirectory,
        loadKey: _loadKey,
      )
    : FlutterSecureStorageBrokerCredentialBackend();

Future<SecretKey> _loadKey({required bool create}) async {
  final random = Random.secure();
  final bytes = await harmonyServices.invokeMethod<Uint8List>('credentialKey', {
    if (create)
      'candidate': Uint8List.fromList(
        List<int>.generate(32, (_) => random.nextInt(256)),
      ),
  });
  if (bytes == null || bytes.length != 32) {
    throw StateError('The device credential key is unavailable.');
  }
  return SecretKey(bytes);
}

/// Asset Store holds only a random device key. The encrypted file supports
/// pairing records larger than the OS limit for an individual asset.
final class HarmonyCredentialBackend implements SecureBrokerCredentialBackend {
  /// Dependencies can be substituted for storage failure and restart tests.
  HarmonyCredentialBackend({required this.directory, required this.loadKey});

  /// The app's private support directory.
  final Future<Directory> Function() directory;

  /// Only a new file can request creation of a device key.
  final Future<SecretKey> Function({required bool create}) loadKey;

  final _cipher = AesGcm.with256bits();
  static final Uint8List _aad = utf8.encode(
    'com.cosyncing.client/credentials/v1',
  );
  Future<void> _pending = Future<void>.value();

  Future<T> _run<T>(Future<T> Function() action) {
    final result = _pending.then((_) => action());
    _pending = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  Future<String?> _access(
    String name, {
    String? value,
    bool remove = false,
  }) async {
    final root = await directory();
    final file = File('${root.path}/credentials.v1');
    final exists = file.existsSync();
    if (!exists && value == null) return null;
    final key = await loadKey(create: !exists);
    final records = <String, String>{};
    if (exists) {
      final box = SecretBox.fromConcatenation(
        await file.readAsBytes(),
        nonceLength: _cipher.nonceLength,
        macLength: _cipher.macAlgorithm.macLength,
      );
      final plaintext = await _cipher.decrypt(box, secretKey: key, aad: _aad);
      final parsed = jsonDecode(utf8.decode(plaintext)) as Map<String, dynamic>;
      records.addAll(parsed.cast<String, String>());
    }
    if (remove) {
      if (records.remove(name) == null) return null;
    } else if (value != null) {
      records[name] = value;
    } else {
      return records[name];
    }
    final box = await _cipher.encrypt(
      utf8.encode(jsonEncode(records)),
      secretKey: key,
      aad: _aad,
    );
    final temp = File('${file.path}.tmp');
    await temp.writeAsBytes(box.concatenation(), flush: true);
    await temp.rename(file.path);
    return null;
  }

  @override
  Future<String?> read(String key) => _run(() => _access(key));

  @override
  Future<void> write(String key, String value) => _run<void>(() async {
    await _access(key, value: value);
  });

  @override
  Future<void> delete(String key) => _run<void>(() async {
    await _access(key, remove: true);
  });
}
