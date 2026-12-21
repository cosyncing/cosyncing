import 'dart:async';

import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_background_download.dart';
import 'package:flutter/services.dart';

/// Adapts the persistent HarmonyOS request agent to the shared transfer ledger.
final class HarmonyDownloads implements SessionFileBackgroundDownloader {
  static const _channel = MethodChannel('com.cosyncing.client/downloads');
  final _events = StreamController<BackgroundDownloadRecord>.broadcast();

  /// Some HarmonyOS devices lack the system file transfer agent.
  static Future<bool> isAvailable() async {
    try {
      return await _channel.invokeMethod<bool>('isAvailable') ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  bool get isSupported => true;

  @override
  Future<void> ensureStarted() async {
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'update' && !_events.isClosed) {
        _events.add(_decode(call.arguments as Map<Object?, Object?>));
      }
    });
  }

  /// Releases the Dart listener without canceling persistent native tasks.
  void dispose() {
    _channel.setMethodCallHandler(null);
    unawaited(_events.close());
  }

  @override
  Future<bool> enqueue(BackgroundSessionDownloadRequest request) async =>
      await _channel.invokeMethod<bool>('enqueue', {
        'id': request.taskId,
        'url': request.url,
        'headers': request.headers,
        'name': request.stagingFileName,
      }) ??
      false;

  @override
  Future<List<BackgroundDownloadRecord>> loadRecords() async {
    final records = await _channel.invokeListMethod<Object?>('list');
    return [
      for (final record in records ?? const <Object?>[])
        _decode(record! as Map<Object?, Object?>),
    ];
  }

  @override
  Future<BackgroundDownloadRecord?> recordFor(String taskId) async {
    final record = await _channel.invokeMapMethod<Object?, Object?>(
      'read',
      {'id': taskId},
    );
    return record == null ? null : _decode(record);
  }

  @override
  Future<void> cancel(String taskId) =>
      _channel.invokeMethod<void>('cancel', {'id': taskId});

  @override
  Future<void> forget(String taskId) =>
      _channel.invokeMethod<void>('forget', {'id': taskId});

  @override
  Stream<BackgroundDownloadRecord> updates() => _events.stream;

  BackgroundDownloadRecord _decode(Map<Object?, Object?> data) =>
      BackgroundDownloadRecord(
        taskId: data['id']! as String,
        status: BackgroundDownloadTaskStatus.values.byName(
          data['status']! as String,
        ),
        bytesTransferred: (data['bytes'] as num?)?.toInt(),
        totalBytes: (data['total'] as num?)?.toInt(),
        filePath: data['file'] as String?,
        mimeType: data['mime'] as String?,
      );
}
