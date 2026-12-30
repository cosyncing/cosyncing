import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/attachments/session_attachment_clipboard_types.dart';
import 'package:cosyncing_client/src/features/sessions/attachments/session_attachment_intake.dart';
import 'package:cosyncing_client/src/platform/harmonyos/harmonyos.dart';
import 'package:flutter/services.dart';

/// Read only after the active composer has claimed a paste or drop gesture.
Future<SessionAttachmentClipboardRead> readHarmonyAttachments({
  List<String>? droppedUris,
}) async {
  final Object? snapshot;
  try {
    snapshot = await harmonyServices
        .invokeMethod<Object>(
          droppedUris == null ? 'readPaste' : 'readDrop',
          {
            'uris': ?droppedUris,
            'count': promptAttachmentMaxFiles,
            'bytes': promptAttachmentMaxPromptBytes,
            'decoded': sessionAttachmentMaxDecodedImageBytes,
          },
        )
        .timeout(sessionAttachmentIntakeTimeout);
  } on PlatformException {
    throw const SessionAttachmentIntakeException('unavailable');
  }
  if (snapshot is String && droppedUris == null) {
    return SessionAttachmentClipboardText(snapshot);
  }
  if (snapshot is Uint8List &&
      snapshot.length <= promptAttachmentMaxFileBytes) {
    return SessionAttachmentClipboardFiles([
      MemorySessionAttachmentIntakeItem(bytes: snapshot),
    ]);
  }
  if (snapshot is! List<Object?> ||
      snapshot.isEmpty ||
      snapshot.length > promptAttachmentMaxFiles) {
    throw const SessionAttachmentIntakeException('selection-size');
  }
  var remaining = promptAttachmentMaxPromptBytes;
  final items = <SessionAttachmentIntakeItem>[];
  for (final item in snapshot) {
    final entry = item! as Map<Object?, Object?>;
    final bytes = entry['bytes']! as Uint8List;
    remaining -= bytes.length;
    if (remaining < 0 || bytes.length > promptAttachmentMaxFileBytes) {
      throw const SessionAttachmentIntakeException('file-size');
    }
    items.add(
      MemorySessionAttachmentIntakeItem(
        bytes: bytes,
        name: entry['name']! as String,
        mimeType: null,
      ),
    );
  }
  return SessionAttachmentClipboardFiles(items);
}
