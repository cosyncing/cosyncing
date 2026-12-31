import 'dart:async';

import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:drift/drift.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

enum _SessionCacheAdmissionKind { transcript, roster }

/// Scoped token captured when controller work first becomes pending.
final class SessionCacheWriteAdmission {
  SessionCacheWriteAdmission._({
    required this._kind,
    this._brokerSourceKey,
    this._tool,
    this._sessionId,
  });

  final _SessionCacheAdmissionKind _kind;
  final String? _brokerSourceKey;
  final String? _tool;
  final String? _sessionId;
  bool _valid = true;
}

/// Orders rebuildable-cache writes and explicit cache deletion.
///
/// Controllers capture a scoped admission when an event enters their
/// coalescing queue, before a repository call exists. A clear synchronously
/// invalidates matching unclaimed admissions, then drains repository writes
/// already admitted through [write] before deleting. Later events receive new
/// tokens and may rebuild the cache after deletion.
final class SessionCacheWriteFence {
  Future<void> _tail = Future<void>.value();
  Future<void>? _lastClear;
  final Set<SessionCacheWriteAdmission> _activeAdmissions = {};
  final Set<String> _deletingProfiles = {};
  int _generation = 0;

  /// Changes whenever a cache write or clear enters the serialized boundary.
  int get generation => _generation;

  /// New reads wait for deletions already requested, without queuing behind
  /// ordinary writes or serializing their decompression with other sessions.
  Future<void>? get lastClear => _lastClear;

  /// Inspects a settled cache without invalidating pending controller events.
  Future<T> inspect<T>(Future<T> Function() operation) => _enqueue(operation);

  /// Admits pending work for one exact broker-scoped transcript.
  SessionCacheWriteAdmission admitTranscript({
    required String brokerSourceKey,
    required String tool,
    required String sessionId,
  }) {
    final admission = SessionCacheWriteAdmission._(
      kind: _SessionCacheAdmissionKind.transcript,
      brokerSourceKey: brokerSourceKey,
      tool: tool,
      sessionId: sessionId,
    );
    if (_deletingProfiles.isNotEmpty &&
        _deletingProfiles.any(
          (id) => RosterSource.storageKeyBelongsToProfile(brokerSourceKey, id),
        )) {
      admission._valid = false;
    }
    _activeAdmissions.add(admission);
    return admission;
  }

  /// Admits pending work for the broker roster cache.
  SessionCacheWriteAdmission admitRoster() {
    final admission = SessionCacheWriteAdmission._(
      kind: _SessionCacheAdmissionKind.roster,
    );
    _activeAdmissions.add(admission);
    return admission;
  }

  /// Claims [admission] immediately before writing or publishing a cache read.
  ///
  /// The claim and the repository's synchronous FIFO admission happen in one
  /// event-loop turn. False means a clear invalidated the work and no durable
  /// operation may run (or be acknowledged) for it.
  bool claim(SessionCacheWriteAdmission admission) {
    final wasActive = _activeAdmissions.remove(admission);
    return wasActive && admission._valid;
  }

  /// Releases superseded or abandoned controller work without writing it.
  void release(SessionCacheWriteAdmission? admission) {
    if (admission == null) return;
    _activeAdmissions.remove(admission);
  }

  /// Stops pending transcript reads and saves for the duration of a profile
  /// deletion. The profile mutation gate serializes deletes of the same id.
  Future<void> deleteProfile({
    required String profileId,
    required Future<void> Function() operation,
  }) async {
    _generation++;
    _deletingProfiles.add(profileId);
    try {
      for (final admission in _activeAdmissions) {
        final key = admission._brokerSourceKey;
        if (key != null &&
            RosterSource.storageKeyBelongsToProfile(key, profileId)) {
          admission._valid = false;
        }
      }
      // Wait outside the Drift transaction. A pending encode can still need
      // its own transaction before it releases the queue.
      await _tail;
      await operation();
    } finally {
      _deletingProfiles.remove(profileId);
    }
  }

  /// Runs one transcript or roster persistence operation in admission order.
  Future<T> write<T>(Future<T> Function() operation) {
    _generation++;
    return _enqueue(operation);
  }

  /// Invalidates one exact transcript, drains older writes, then deletes it.
  Future<T> clearTranscript<T>({
    required String brokerSourceKey,
    required String tool,
    required String sessionId,
    required Future<T> Function() operation,
  }) {
    _generation++;
    for (final admission in _activeAdmissions) {
      if (admission._kind == _SessionCacheAdmissionKind.transcript &&
          admission._brokerSourceKey == brokerSourceKey &&
          admission._tool == tool &&
          admission._sessionId == sessionId) {
        admission._valid = false;
      }
    }
    return _enqueueClear(operation);
  }

  /// Invalidates all transcript/roster work, drains writes, then deletes all.
  Future<T> clearAll<T>(Future<T> Function() operation) {
    _generation++;
    for (final admission in _activeAdmissions) {
      admission._valid = false;
    }
    return _enqueueClear(operation);
  }

  Future<T> _enqueueClear<T>(Future<T> Function() operation) {
    final result = _enqueue(operation);
    // The queue tail settles even if deletion fails.
    _lastClear = _tail;
    return result;
  }

  Future<T> _enqueue<T>(Future<T> Function() operation) {
    final admittedAfter = _tail;
    final release = Completer<void>();
    _tail = release.future;
    return () async {
      try {
        await admittedAfter;
        return await operation();
      } finally {
        release.complete();
      }
    }();
  }
}

/// App-scoped admission fence shared by both session-cache repositories.
final sessionCacheWriteFenceProvider = Provider<SessionCacheWriteFence>(
  (ref) => SessionCacheWriteFence(),
);

/// Counts removed rebuildable local cache rows.
final class SessionCacheClearReport {
  /// Creates a report.
  const SessionCacheClearReport({
    required this.transcripts,
    required this.rosters,
  });

  /// Deleted bounded transcript snapshots.
  final int transcripts;

  /// Deleted bounded roster identity snapshots.
  final int rosters;
}

/// A finite in-process cache confirmation; new durable writes invalidate it.
final class SessionCacheClearPlan {
  /// Captures counts and logical bytes after previously admitted writes settle.
  const SessionCacheClearPlan(
    this.generation,
    this.snapshots,
    this.logicalBytes,
    this.expires,
  );

  /// Admission generation, never a filesystem version or checksum.
  final int generation;

  /// Transcript and roster snapshots included in this confirmation.
  final int snapshots;

  /// Logical stored JSON bytes; clearing need not shrink the database file.
  final int logicalBytes;

  /// The confirmation must be reviewed again after this instant.
  final DateTime expires;
}

/// Explicit deletion boundary for rebuildable session caches.
///
/// Drafts, outbox rows, open-session membership, Drive provenance, settings,
/// transfer ledgers, and attention state are authoritative local state and are
/// intentionally outside this service. Artifact bytes are broker-owned for the
/// current-session action and cleared through its existing authenticated API.
final class SessionCacheManagement {
  /// Creates cache management over the app database.
  SessionCacheManagement(
    this.database, {
    this.archive,
    SessionCacheWriteFence? writeFence,
  }) : writeFence = writeFence ?? SessionCacheWriteFence();

  /// Local app database.
  final AppDatabase database;

  /// Whole conversations, which are cleared with the rest.
  final ConversationArchive? archive;

  /// Shared cache-write admission boundary.
  final SessionCacheWriteFence writeFence;

  /// Measures the finite cache that the next confirmation can clear.
  Future<SessionCacheClearPlan> previewClear() => writeFence.inspect(() async {
    final generation = writeFence.generation;
    final row = await database.customSelect('''
      SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM (
        SELECT length(cast(messages_json AS BLOB)) AS bytes
          FROM session_transcript_rows
        UNION ALL SELECT length(cast(rows_json AS BLOB))
          FROM roster_snapshot_rows)''').getSingle();
    final saved = await archive?.measure() ?? (count: 0, bytes: 0);
    return SessionCacheClearPlan(
      generation,
      row.read<int>('n') + saved.count,
      row.read<int>('bytes') + saved.bytes,
      DateTime.now().add(const Duration(minutes: 5)),
    );
  });

  /// Refuses to widen a confirmation after another cache write was admitted.
  Future<SessionCacheClearReport> clearReviewed(SessionCacheClearPlan plan) {
    if (plan.generation != writeFence.generation ||
        !DateTime.now().isBefore(plan.expires)) {
      return Future.error(StateError('Cache changed; review it again'));
    }
    return clearAll();
  }

  /// Removes one exact broker-source/tool/session transcript snapshot.
  Future<int> clearCurrentSession({
    required String brokerSourceKey,
    required SessionDetailKey sessionKey,
  }) => writeFence.clearTranscript(
    brokerSourceKey: brokerSourceKey,
    tool: sessionKey.tool,
    sessionId: sessionKey.sessionId,
    operation: () async {
      await archive?.remove(brokerSourceKey, sessionKey);
      return (database.delete(database.sessionTranscriptRows)..where(
            (row) =>
                row.brokerProfileId.equals(brokerSourceKey) &
                row.tool.equals(sessionKey.tool) &
                row.sessionId.equals(sessionKey.sessionId),
          ))
          .go();
    },
  );

  /// Removes every rebuildable transcript and roster snapshot atomically.
  Future<SessionCacheClearReport> clearAll() => writeFence.clearAll(() async {
    await archive?.clear();
    return database.transaction(() async {
      final transcripts = await database
          .delete(database.sessionTranscriptRows)
          .go();
      final rosters = await database.delete(database.rosterSnapshotRows).go();
      return SessionCacheClearReport(
        transcripts: transcripts,
        rosters: rosters,
      );
    });
  });
}

/// App-wide rebuildable session-cache manager.
final sessionCacheManagementProvider = Provider<SessionCacheManagement>((ref) {
  return SessionCacheManagement(
    ref.watch(appDatabaseProvider),
    archive: ref.watch(conversationArchiveProvider),
    writeFence: ref.watch(sessionCacheWriteFenceProvider),
  );
});
