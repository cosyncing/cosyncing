/// Browser storage keeps the JSON list without a synchronous compression pass.
bool isCompressedTranscript(String stored) => false;

/// Keeps the original list.
String compressTranscript(String json, int bytes) => json;

/// Reads the original list.
String expandTranscript(String stored, int limit) => stored;
