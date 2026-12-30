import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_cache.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:cosyncing_client/src/platform/storage/transcript_compression_stub.dart'
    if (dart.library.io) 'package:cosyncing_client/src/platform/storage/transcript_compression_io.dart';
import 'package:drift/drift.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Maximum reduced messages persisted in one transcript snapshot.
///
/// A capped snapshot must never silently pretend completeness: when messages
/// are dropped, the persisted [SessionTranscriptSnapshot.truncation] carries
/// the honest `shown`/`total`, and the snapshot is marked
/// [SessionTranscriptSnapshot.headReleased]. The broker's older cursor names
/// the boundary before the DROPPED rows, so paging from it would skip them;
/// hydration presents the range as needing a reconnect instead.
const int maxPersistedTranscriptMessages = 500;

/// Maximum transcript rows retained per broker profile.
///
/// The transcript cache is profile-scoped everywhere else (load/hydrate all
/// filter by broker profile), so eviction stays per-profile to preserve that
/// isolation: opening sessions under one broker never evicts another broker's
/// offline transcripts. On upsert, rows beyond this cap with the oldest
/// `updatedAt` are deleted in the same transaction, and the row just written is
/// never evicted.
const int maxRetainedTranscriptSessions = 100;

/// Maximum serialized bytes before compression in one transcript snapshot.
///
/// Count caps alone let one unusually large message dominate the cache. When
/// the encoded snapshot would exceed this budget, the oldest messages are
/// dropped with the same honest truncation metadata the count cap uses.
///
/// This is a HARD limit: a single message larger than the budget is omitted
/// entirely rather than retained as a guaranteed overflow. The stored snapshot
/// then honestly reports `shown: 0` against the real total and is marked
/// [SessionTranscriptSnapshot.headReleased] — the agent transcript remains
/// authoritative for anything the cache cannot hold.
const int maxPersistedTranscriptBytesPerSession = 4 * 1024 * 1024;

/// Maximum stored transcript bytes retained per broker profile.
///
/// Enforced inside the upsert transaction after the session-count eviction:
/// least-recently updated rows are deleted until the profile total fits. The
/// row just written is never evicted, so this is only a true bound while one
/// row cannot exceed it on its own — which
/// [maxPersistedTranscriptSnapshotBytes] guarantees.
const int maxRetainedTranscriptBytesPerProfile = 64 * 1024 * 1024;

/// Byte budget actually applied to one snapshot.
///
/// Taking the smaller of the two caps is what makes BOTH hard. The profile
/// eviction never deletes the row it just wrote, so if a single snapshot could
/// exceed the profile cap that cap would be unenforceable by construction. The
/// per-session budget is therefore clamped to the profile budget, and the
/// profile total is then bounded by evicting other sessions alone.
const int maxPersistedTranscriptSnapshotBytes =
    maxPersistedTranscriptBytesPerSession < maxRetainedTranscriptBytesPerProfile
    ? maxPersistedTranscriptBytesPerSession
    : maxRetainedTranscriptBytesPerProfile;

// Offload large native cache operations. Keep small tails on the fast path
// without paying an isolate startup on each live update.
const int _largeSnapshotBytes = 64 * 1024;
// The decoded estimate includes UTF-16 strings and per-object overhead.
// Hundreds of short messages can still encode to a small JSON list.
const int _largeDecodedBytes = 2 * _largeSnapshotBytes;

typedef _EncodedTail = ({String messagesJson, int shown, int bytes});

/// One transactionally committed transcript/checkpoint snapshot.
@immutable
final class SessionTranscriptSnapshot {
  /// Creates a durable transcript snapshot.
  const SessionTranscriptSnapshot({
    required this.brokerProfileId,
    required this.sessionKey,
    required this.messages,
    required this.hasEarlier,
    required this.updatedAt,
    this.estimatedBytes,
    this.cursor,
    this.olderCursor,
    this.headReleased = false,
    this.gap,
    this.truncation,
  });

  /// Broker scope key (`RosterSource.storageKey`) of the broker that reported
  /// this transcript. Scoped to profile AND endpoint: a cached transcript is
  /// one broker's content, and an endpoint edit must leave it unreadable
  /// rather than display it as the new machine's session.
  final String brokerProfileId;

  /// Tool/session identity within [brokerProfileId].
  final SessionDetailKey sessionKey;

  /// Canonical reduced transcript and state messages.
  final List<AgentMessage> messages;

  /// The live window already accounts for decoded bytes on every append.
  /// Used only to schedule encoding. The byte cap uses the real JSON size.
  final int? estimatedBytes;

  /// Latest opaque reconnect cursor represented by [messages].
  final String? cursor;

  /// Opaque cursor for the next retained older page.
  final String? olderCursor;

  /// Whether [olderCursor] addresses another page.
  final bool hasEarlier;

  /// Earlier rows exist that no stored cursor reaches: the rows before
  /// [messages] were released locally (by the window or by this store's own
  /// caps). Stored as a row with earlier history but no older cursor.
  final bool headReleased;

  /// Honest broker cursor-gap metadata.
  final HistoryGap? gap;

  /// Honest broker tail-window metadata.
  final HistoryTruncation? truncation;

  /// Time at which the local transaction committed.
  final DateTime updatedAt;
}

/// Persistence boundary for session transcripts and reconnect checkpoints.
abstract interface class SessionTranscriptRepository {
  /// Loads the last committed snapshot for one profile-scoped session.
  Future<SessionTranscriptSnapshot?> load({
    required String brokerProfileId,
    required SessionDetailKey sessionKey,
  });

  /// Atomically replaces the snapshot and its represented cursor.
  Future<void> upsert(SessionTranscriptSnapshot snapshot);
}

/// Drift-backed transcript/checkpoint repository.
final class DriftSessionTranscriptRepository
    implements SessionTranscriptRepository {
  /// Creates a repository backed by [database].
  DriftSessionTranscriptRepository(
    this.database, {
    SessionCacheWriteFence? writeFence,
  }) : writeFence = writeFence ?? SessionCacheWriteFence();

  /// App-local durable database.
  final AppDatabase database;

  /// Shared cache-write admission boundary.
  final SessionCacheWriteFence writeFence;

  @override
  Future<SessionTranscriptSnapshot?> load({
    required String brokerProfileId,
    required SessionDetailKey sessionKey,
  }) async {
    final row =
        await (database.select(database.sessionTranscriptRows)..where(
              (candidate) =>
                  candidate.brokerProfileId.equals(brokerProfileId) &
                  candidate.tool.equals(sessionKey.tool) &
                  candidate.sessionId.equals(sessionKey.sessionId),
            ))
            .getSingleOrNull();
    if (row == null) return null;

    final stored = row.messagesJson;
    final messages =
        !kIsWeb &&
            (isCompressedTranscript(stored) ||
                stored.length >= _largeSnapshotBytes)
        ? await compute(_decodeMessages, stored)
        : _decodeMessages(stored);

    return SessionTranscriptSnapshot(
      brokerProfileId: brokerProfileId,
      sessionKey: sessionKey,
      messages: messages,
      cursor: row.cursor,
      olderCursor: row.olderCursor,
      hasEarlier: row.hasEarlier && row.olderCursor != null,
      headReleased: row.hasEarlier && row.olderCursor == null,
      gap: _decodeOptionalMap(row.gapJson, HistoryGap.fromJson),
      truncation: _decodeOptionalMap(
        row.truncationJson,
        HistoryTruncation.fromJson,
      ),
      updatedAt: row.updatedAt,
    );
  }

  static List<AgentMessage> _decodeMessages(String stored) {
    final decoded = jsonDecode(
      expandTranscript(stored, maxPersistedTranscriptSnapshotBytes),
    );
    if (decoded is! List<Object?> ||
        decoded.length > maxPersistedTranscriptMessages) {
      throw const FormatException('Expected a bounded transcript list.');
    }
    return List<AgentMessage>.unmodifiable(
      decoded.map((value) {
        if (value is! Map<String, dynamic>) {
          throw const FormatException('Expected a transcript message object.');
        }
        return AgentMessage.fromJson(value);
      }),
    );
  }

  @override
  Future<void> upsert(SessionTranscriptSnapshot snapshot) =>
      // Enter synchronously so a concurrent clear cannot overtake the encode.
      writeFence.write(() => _save(snapshot));

  Future<void> _save(SessionTranscriptSnapshot snapshot) async {
    final bounded = _boundForPersistence(snapshot);
    final messages = bounded.messages;
    final _EncodedTail encoded;
    if (!kIsWeb &&
        (bounded.estimatedBytes ?? _estimateBytes(messages)) >=
            _largeDecodedBytes) {
      encoded = await compute(_encodeAndCompress, messages);
    } else {
      final json = _encodeWithByteBudget(messages);
      // Short CJK and escape-heavy strings can cross the UTF-8 threshold
      // despite a small decoded estimate. Keep zlib off the UI isolate too.
      encoded = !kIsWeb && json.bytes >= _largeSnapshotBytes
          ? await compute(_compress, json)
          : json;
    }
    final truncation = encoded.shown < bounded.messages.length
        ? HistoryTruncation(
            shown: encoded.shown,
            total: _maxInt(
              bounded.truncation?.total ?? 0,
              snapshot.messages.length,
            ),
          )
        : bounded.truncation;
    // The reconnect cursor says "resume after everything this row represents".
    // That claim is only true when the row represents the WHOLE snapshot. Any
    // local truncation — the count cap dropping older messages, the byte budget
    // dropping older ones, or the newest message itself being omitted — leaves
    // messages that are in no local row, and the cursor would tell the next
    // attach there is nothing to send. `hasEarlier`/`olderCursor` describe the
    // BROKER's boundary, not ours, so they cannot page those back either: when
    // the broker never truncated there is no older cursor at all.
    //
    // The store cannot mint a broker cursor for its own retained boundary, so
    // it drops the claim instead. With no cursor, bootstrap asks for
    // authoritative tail history and the broker's own reply re-establishes both
    // the messages and honest paging state. The cost is one full tail fetch on
    // reopen for a truncated session; the alternative is silently missing
    // messages.
    //
    // The same truncation also voids the older cursor: it names the boundary
    // before the dropped rows, so paging from it would skip exactly them. A
    // truncated snapshot is stored as released at its head (earlier history,
    // no cursor), and hydration shows that range as needing a reconnect.
    final locallyTruncated = encoded.shown < snapshot.messages.length;
    final headReleased = locallyTruncated || snapshot.headReleased;
    final companion = SessionTranscriptRowsCompanion.insert(
      brokerProfileId: bounded.brokerProfileId,
      tool: bounded.sessionKey.tool,
      sessionId: bounded.sessionKey.sessionId,
      messagesJson: encoded.messagesJson,
      cursor: Value(locallyTruncated ? null : bounded.cursor),
      olderCursor: Value(headReleased ? null : bounded.olderCursor),
      hasEarlier: Value(
        headReleased || (bounded.hasEarlier && bounded.olderCursor != null),
      ),
      gapJson: Value(
        bounded.gap == null ? null : jsonEncode(bounded.gap!.toJson()),
      ),
      truncationJson: Value(
        truncation == null ? null : jsonEncode(truncation.toJson()),
      ),
      updatedAt: bounded.updatedAt,
    );
    await database.transaction(() async {
      await database
          .into(database.sessionTranscriptRows)
          .insertOnConflictUpdate(companion);
      await _evictBeyondSessionCap(bounded);
      await _evictBeyondByteCap(bounded);
    });
  }

  static int _estimateBytes(List<AgentMessage> messages) {
    var estimate = 0;
    for (final message in messages) {
      estimate += estimatedAgentMessageDecodedBytes(message);
      if (estimate >= _largeDecodedBytes) break;
    }
    return estimate;
  }

  static _EncodedTail _encodeAndCompress(List<AgentMessage> messages) =>
      _compress(_encodeWithByteBudget(messages));

  static _EncodedTail _compress(_EncodedTail json) {
    if (json.bytes < _largeSnapshotBytes) return json;
    return (
      messagesJson: compressTranscript(json.messagesJson, json.bytes),
      shown: json.shown,
      bytes: json.bytes,
    );
  }

  /// Encodes [messages] as the stored JSON list, dropping the oldest entries
  /// until the serialized form fits [maxPersistedTranscriptSnapshotBytes].
  ///
  /// The budget is a hard ceiling, so a newest message that alone exceeds it is
  /// omitted and the result is an empty list. Retaining it "so the snapshot is
  /// never empty" would make the advertised cap a suggestion and let one
  /// pathological message set the cache size. The returned `shown` count
  /// reports how many entries survived, so the caller keeps truncation metadata
  /// honest and the broker cursor still fetches what the cache dropped.
  static _EncodedTail _encodeWithByteBudget(
    List<AgentMessage> messages,
  ) {
    final retained = <String>[];
    // Accumulate newest-first: serialized length is '[' + entries + commas +
    // ']', so each entry after the first also costs its separator.
    var bytes = 2;
    for (final message in messages.reversed) {
      final encoded = jsonEncode(message.raw);
      final next = bytes + utf8Length(encoded) + (retained.isEmpty ? 0 : 1);
      if (next > maxPersistedTranscriptSnapshotBytes) break;
      bytes = next;
      retained.add(encoded);
    }
    final json = '[${retained.reversed.join(',')}]';
    return (messagesJson: json, shown: retained.length, bytes: bytes);
  }

  /// Deletes the least-recently updated rows for this snapshot's profile until
  /// the profile's serialized transcript bytes fit
  /// [maxRetainedTranscriptBytesPerProfile], keeping the just-written row.
  ///
  /// Excluding the just-written row is only sound because
  /// [maxPersistedTranscriptSnapshotBytes] bounds one row at or below the
  /// profile budget: evicting every OTHER row therefore always suffices, so the
  /// profile cap is a real limit rather than "the cap plus one snapshot".
  ///
  /// Runs inside the upsert transaction and is bounded by the session-count
  /// cap: each iteration deletes exactly one row via the
  /// `idx_session_transcript_profile_updated` index, and the loop can never
  /// exceed [maxRetainedTranscriptSessions] deletions.
  ///
  /// The total is asked for on every save, so it must not read the stored
  /// transcripts to add them up: `octet_length` takes each row's size from its
  /// record header. A total kept in memory instead would miss what another
  /// browser tab saves to the same database.
  Future<void> _evictBeyondByteCap(SessionTranscriptSnapshot snapshot) async {
    for (var guard = 0; guard < maxRetainedTranscriptSessions; guard++) {
      final total = await database
          .customSelect(
            'SELECT COALESCE(SUM(octet_length(messages_json)), 0) '
            'AS total_bytes FROM session_transcript_rows '
            'WHERE broker_profile_id = ?',
            variables: [Variable.withString(snapshot.brokerProfileId)],
          )
          .getSingle();
      if (total.read<int>('total_bytes') <=
          maxRetainedTranscriptBytesPerProfile) {
        return;
      }
      final deleted = await database.customUpdate(
        'DELETE FROM session_transcript_rows '
        'WHERE broker_profile_id = ? '
        'AND NOT (tool = ? AND session_id = ?) '
        'AND rowid IN ('
        ' SELECT rowid FROM session_transcript_rows '
        ' WHERE broker_profile_id = ? '
        '   AND NOT (tool = ? AND session_id = ?) '
        ' ORDER BY updated_at ASC, tool ASC, session_id ASC LIMIT 1)',
        variables: [
          Variable.withString(snapshot.brokerProfileId),
          Variable.withString(snapshot.sessionKey.tool),
          Variable.withString(snapshot.sessionKey.sessionId),
          Variable.withString(snapshot.brokerProfileId),
          Variable.withString(snapshot.sessionKey.tool),
          Variable.withString(snapshot.sessionKey.sessionId),
        ],
        updateKind: UpdateKind.delete,
      );
      if (deleted == 0) return; // only the just-written row remains
    }
  }

  /// Caps a snapshot to [maxPersistedTranscriptMessages] most-recent messages.
  ///
  /// Dropping the oldest messages would silently under-represent the session,
  /// so a capped snapshot records an honest [HistoryTruncation], and [upsert]
  /// stores it as released at its head.
  SessionTranscriptSnapshot _boundForPersistence(
    SessionTranscriptSnapshot snapshot,
  ) {
    final total = snapshot.messages.length;
    if (total <= maxPersistedTranscriptMessages) return snapshot;
    final retained = List<AgentMessage>.unmodifiable(
      snapshot.messages.sublist(total - maxPersistedTranscriptMessages),
    );
    final brokerTotal = snapshot.truncation?.total ?? 0;
    return SessionTranscriptSnapshot(
      brokerProfileId: snapshot.brokerProfileId,
      sessionKey: snapshot.sessionKey,
      messages: retained,
      cursor: snapshot.cursor,
      olderCursor: snapshot.olderCursor,
      hasEarlier: snapshot.hasEarlier,
      headReleased: snapshot.headReleased,
      gap: snapshot.gap,
      truncation: HistoryTruncation(
        shown: maxPersistedTranscriptMessages,
        total: brokerTotal > total ? brokerTotal : total,
      ),
      updatedAt: snapshot.updatedAt,
    );
  }

  /// Deletes the oldest-`updatedAt` rows for this snapshot's profile beyond
  /// [maxRetainedTranscriptSessions], keeping the just-written row.
  ///
  /// Runs inside the upsert transaction. The just-written `(tool, sessionId)`
  /// is excluded from both the delete set and the retained set, so at most the
  /// cap rows survive (the written row plus the newest `cap - 1` others) and
  /// the written row is never evicted, even under equal timestamps.
  Future<void> _evictBeyondSessionCap(
    SessionTranscriptSnapshot snapshot,
  ) async {
    await database.customStatement(
      '''
      DELETE FROM session_transcript_rows
      WHERE broker_profile_id = ?
        AND NOT (tool = ? AND session_id = ?)
        AND (tool, session_id) NOT IN (
          SELECT tool, session_id FROM session_transcript_rows
          WHERE broker_profile_id = ?
            AND NOT (tool = ? AND session_id = ?)
          ORDER BY updated_at DESC, tool DESC, session_id DESC
          LIMIT ?
        )
      ''',
      <Object?>[
        snapshot.brokerProfileId,
        snapshot.sessionKey.tool,
        snapshot.sessionKey.sessionId,
        snapshot.brokerProfileId,
        snapshot.sessionKey.tool,
        snapshot.sessionKey.sessionId,
        maxRetainedTranscriptSessions - 1,
      ],
    );
  }
}

T? _decodeOptionalMap<T>(
  String? encoded,
  T Function(Map<String, dynamic>) decode,
) {
  if (encoded == null) return null;
  final value = jsonDecode(encoded);
  if (value is! Map<Object?, Object?>) {
    throw const FormatException('Transcript metadata must be a JSON object.');
  }
  return decode(Map<String, dynamic>.from(value));
}

/// UTF-8 byte length of one already-encoded JSON fragment.
int utf8Length(String value) => utf8.encode(value).length;

int _maxInt(int a, int b) => a > b ? a : b;

/// Profile-scoped durable transcript repository.
final sessionTranscriptRepositoryProvider =
    Provider<SessionTranscriptRepository>(
      (ref) => DriftSessionTranscriptRepository(
        ref.watch(appDatabaseProvider),
        writeFence: ref.watch(sessionCacheWriteFenceProvider),
      ),
    );
