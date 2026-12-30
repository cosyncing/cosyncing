import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

// Old snapshots are JSON lists. A versioned prefix keeps them readable
// without a migration, and cannot be mistaken for an agent message.
const _prefix = 'z1:';

/// Whether [stored] is a compressed native snapshot.
bool isCompressedTranscript(String stored) => stored.startsWith(_prefix);

/// Keeps the smaller representation, including the cost of SQLite TEXT.
String compressTranscript(String json, int bytes) {
  final compressed = ZLibEncoder(level: 1).convert(utf8.encode(json));
  if (_prefix.length + (compressed.length + 2) ~/ 3 * 4 >= bytes) {
    return json;
  }
  return '$_prefix${base64Encode(compressed)}';
}

/// Expands a saved snapshot, stopping as soon as the byte budget is crossed.
String expandTranscript(String stored, int limit) {
  if (!isCompressedTranscript(stored)) return stored;
  if (stored.length > limit) {
    throw const FormatException('Oversized transcript cache entry.');
  }
  final output = _BoundedOutput(limit);
  ZLibDecoder().startChunkedConversion(output)
    ..add(base64Decode(stored.substring(_prefix.length)))
    ..close();
  return utf8.decode(output.bytes.takeBytes());
}

final class _BoundedOutput implements Sink<List<int>> {
  _BoundedOutput(this.limit);

  final int limit;
  final bytes = BytesBuilder(copy: false);

  @override
  void add(List<int> data) {
    if (bytes.length + data.length > limit) {
      throw const FormatException('Oversized expanded transcript.');
    }
    bytes.add(data);
  }

  @override
  void close() {}
}
