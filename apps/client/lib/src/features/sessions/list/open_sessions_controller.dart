import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_controller.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_reveal_request.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The opened-sessions working set: an ordered tab list plus the active tab.
@immutable
class OpenSessionsState {
  /// Creates an opened-sessions state.
  const OpenSessionsState({this.refs = const [], this.activeKey});

  /// The ordered open sessions (the tab strip, left to right).
  final List<SessionRef> refs;

  /// The [SessionRef.key] of the active tab, or null when none is open.
  final String? activeKey;

  /// Whether no session is open.
  bool get isEmpty => refs.isEmpty;

  /// The number of open sessions.
  int get length => refs.length;

  /// The active [SessionRef], or null if none matches [activeKey].
  SessionRef? get active {
    for (final ref in refs) {
      if (ref.key == activeKey) {
        return ref;
      }
    }
    return null;
  }
}

/// Durable, per-broker-profile opened-sessions working set (VS Code-style open
/// editors). Persists across restarts and width changes.
///
/// See `docs/architecture/client-ui.md`.
final openSessionsControllerProvider =
    AsyncNotifierProvider<OpenSessionsController, OpenSessionsState>(
      OpenSessionsController.new,
    );

/// Whether the explicit overview destination is in front of the working set.
/// This is navigation state, never session or notification state.
final workspaceOverviewVisibleProvider = StateProvider<bool>((ref) {
  ref.watch(activeBrokerProfileProvider.select(RosterSource.of));
  return false;
});

/// Source-qualified undo snapshot; never reopens tabs on another machine.
final class ClosedSessionTabs {
  /// Captures closed tabs and their exact source.
  const ClosedSessionTabs(
    this.sourceKey,
    this.snapshot, {
    this.order = const [],
  });

  /// Profile, endpoint, and incarnation of the owning broker.
  final String? sourceKey;

  /// Closed entries in their original strip order.
  final OpenSessionsState snapshot;

  /// Original strip order, used to insert only restored tabs beside survivors.
  final List<String> order;
}

/// Owns the opened-sessions working set for the active broker profile.
///
/// Rebuilds (and reloads) when the active profile changes; every mutation
/// persists asynchronously. Closing a tab removes it from the working set,
/// never from the broker.
class OpenSessionsController extends AsyncNotifier<OpenSessionsState> {
  int _navigationRevision = 0;

  /// Changing tabs during a pending cross-server jump cancels that jump.
  /// Restoring a saved working set is not a new navigation request.
  int get navigationRevision => _navigationRevision;

  /// Selects Overview without closing any tabs.
  void showOverview() {
    _navigationRevision++;
    ref.read(workspaceOverviewVisibleProvider.notifier).state = true;
  }

  /// Opens asked for before this controller had a broker source.
  ///
  /// A cold start resolves the URL before the active profile is loaded, so a
  /// deep link's `open` lands on the sourceless build — whose state is thrown
  /// away, unpersisted, the moment the profile arrives. Holding the request
  /// here and replaying it into the first build that has a source is what
  /// makes a bookmarked session URL open its session instead of the empty
  /// workspace.
  ///
  /// Bounded: a profile may never arrive (no broker configured), and this must
  /// not grow with every navigation while that is true.
  final List<SessionRef> _deferredOpens = [];

  /// How many deferred opens are kept. The last one wins the active tab, so
  /// dropping the oldest costs nothing a reader would notice.
  static const int _deferredOpenBudget = 8;

  /// An active tab this controller chose and has not yet seen confirmed by a
  /// membership emission.
  ///
  /// The stream reports who is open and deliberately never carries active-tab
  /// state, so an emission that predates the controller's own write must not
  /// be allowed to answer a question it was never asked. Cleared by the first
  /// emission that contains the member, which is the write's own.
  String? _pendingActiveKey;

  String? _sourceKey;
  String? _legacyProfileId;
  StreamSubscription<List<SessionRef>>? _membershipSubscription;
  Future<void> _operationTail = Future<void>.value();
  int _membershipGeneration = 0;

  OpenSessionsStore get _store => ref.read(openSessionsStoreProvider);

  /// Makes every mounted composer's exact value durable before a full app exit.
  Future<void> flushDraftsForUpdate() async {
    final source = _sourceKey;
    for (final session in List<SessionRef>.of(_current.refs)) {
      final provider = sessionDetailControllerProvider(
        SessionDetailKey(tool: session.tool, sessionId: session.id),
      );
      if (!ref.exists(provider)) continue;
      final flush = ref.read(provider.notifier).flushStagedLocalDraft();
      if (flush != null && !(await flush).isDurable) {
        throw StateError('update-draft-not-saved');
      }
      if (_sourceKey != source) throw StateError('update-source-changed');
    }
    await _operationTail;
  }

  @override
  Future<OpenSessionsState> build() async {
    final profile = ref.watch(activeBrokerProfileProvider);
    final source = RosterSource.of(profile);
    _sourceKey = source?.storageKey;
    _legacyProfileId = profile?.id;
    final sourceKey = _sourceKey;
    if (sourceKey == null) {
      return const OpenSessionsState();
    }
    final generation = ++_membershipGeneration;
    await _membershipSubscription?.cancel();
    final store = _store;
    final snapshot = store is LosslessOpenSessionsStore
        ? await store.loadLossless(sourceKey, legacyProfileId: _legacyProfileId)
        : await store.load(_legacyProfileId!);
    if (generation != _membershipGeneration) {
      return const OpenSessionsState();
    }
    if (store is LosslessOpenSessionsStore) {
      _membershipSubscription = store
          .watchMembership(sourceKey)
          .listen((refs) => _acceptObservedMembership(generation, refs));
      ref.onDispose(() {
        _membershipGeneration++;
        unawaited(_membershipSubscription?.cancel());
      });
    }
    // A restore is authoritative and has nothing in flight behind it.
    _pendingActiveKey = null;
    final restored = OpenSessionsState(
      refs: snapshot.refs,
      activeKey:
          snapshot.activeKey ??
          (snapshot.refs.isEmpty ? null : snapshot.refs.first.key),
    );
    return _replayDeferredOpens(restored, sourceKey);
  }

  /// Folds anything opened before a source existed into [restored].
  ///
  /// Runs inside `build`, so it cannot assign `state` — it returns the state
  /// build will publish and persists through the store directly.
  OpenSessionsState _replayDeferredOpens(
    OpenSessionsState restored,
    String sourceKey,
  ) {
    if (_deferredOpens.isEmpty) return restored;
    final pending = List<SessionRef>.of(_deferredOpens);
    _deferredOpens.clear();
    final refs = [...restored.refs];
    for (final entry in pending) {
      final index = refs.indexWhere((ref) => ref.key == entry.key);
      if (index >= 0) {
        refs[index] = entry;
      } else {
        refs.add(entry);
      }
    }
    final next = OpenSessionsState(refs: refs, activeKey: pending.last.key);
    _pendingActiveKey = next.activeKey;
    final store = _store;
    if (store is LosslessOpenSessionsStore) {
      for (final entry in pending) {
        _runLosslessOperation(
          (store, sourceKey) => store.openMember(sourceKey, entry),
        );
      }
      _saveActiveHint(next.activeKey);
    } else if (_legacyProfileId case final profileId?) {
      unawaited(
        _store.save(
          profileId,
          OpenSessionsSnapshot(refs: next.refs, activeKey: next.activeKey),
        ),
      );
    }
    return next;
  }

  OpenSessionsState get _current =>
      state.valueOrNull ?? const OpenSessionsState();

  void _commitLegacy(OpenSessionsState next) {
    _pendingActiveKey = next.activeKey;
    state = AsyncData(next);
    final profileId = _legacyProfileId;
    if (profileId != null) {
      unawaited(
        _store.save(
          profileId,
          OpenSessionsSnapshot(refs: next.refs, activeKey: next.activeKey),
        ),
      );
    }
  }

  void _setLocal(OpenSessionsState next) {
    _pendingActiveKey = next.activeKey;
    state = AsyncData(next);
  }

  void _acceptObservedMembership(int generation, List<SessionRef> refs) {
    if (generation != _membershipGeneration || _sourceKey == null) return;
    final pending = _pendingActiveKey;
    var activeKey = _current.activeKey;
    if (pending != null && refs.any((ref) => ref.key == pending)) {
      // Confirmed: this emission has caught up with the controller's write.
      _pendingActiveKey = null;
      activeKey = pending;
    } else if (pending != null) {
      // Not yet. A deep link writes its member and its active choice together,
      // and the watch can emit twice around that write: once before the member
      // exists — which used to null the choice out — and once after, which had
      // nothing left to restore it. The result was a tab in the strip beside
      // an empty workspace, permanently.
      activeKey = pending;
    } else if (activeKey == null || !refs.any((ref) => ref.key == activeKey)) {
      // Nothing in flight, so the emission is the truth: the active tab is
      // gone (another window closed it) and a neighbour takes over. Never a
      // non-empty working set with no active tab — that renders as "select a
      // session" with the sessions already sitting in the strip.
      activeKey = refs.isEmpty ? null : refs.first.key;
    }
    // Assigned directly rather than through [_setLocal]: an emission observes
    // a choice, it never makes one, and recording it as pending would let a
    // stale fallback outlive the write it was standing in for.
    state = AsyncData(OpenSessionsState(refs: refs, activeKey: activeKey));
  }

  void _runLosslessOperation(
    Future<void> Function(LosslessOpenSessionsStore store, String sourceKey)
    operation,
  ) {
    final store = _store;
    final sourceKey = _sourceKey;
    if (store is! LosslessOpenSessionsStore || sourceKey == null) return;
    final generation = _membershipGeneration;
    _operationTail = _operationTail
        .then((_) async {
          if (generation != _membershipGeneration || _sourceKey != sourceKey) {
            return;
          }
          await operation(store, sourceKey);
        })
        .catchError((Object _) {
          // Working-set persistence cannot make navigation unusable. The
          // Drift watch or the next operation re-establishes durable truth.
        });
  }

  void _saveActiveHint(String? activeKey) {
    final store = _store;
    final sourceKey = _sourceKey;
    if (store is LosslessOpenSessionsStore && sourceKey != null) {
      _runLosslessOperation(
        (store, sourceKey) => store.saveActiveHint(sourceKey, activeKey),
      );
    }
  }

  /// Opens [entry]: adds it if absent (else replaces it in place) and makes it
  /// the active tab.
  ///
  /// The existing ref is REPLACED, not merged. A merge cannot express "the
  /// status is no longer known": `copyWith(status: null)` keeps the old value,
  /// so reopening a session from cached identity would silently retain a
  /// needs-input claim persisted before the last restart and present it as
  /// current. [entry] carries the whole reference — identity, title and
  /// whatever status the caller actually has — so replacing it is what makes an
  /// unknown status expressible.
  void open(SessionRef entry) {
    _navigationRevision++;
    ref.read(workspaceOverviewVisibleProvider.notifier).state = false;
    if (_sourceKey == null) {
      _deferredOpens
        ..removeWhere((ref) => ref.key == entry.key)
        ..add(entry);
      while (_deferredOpens.length > _deferredOpenBudget) {
        _deferredOpens.removeAt(0);
      }
      return;
    }
    final current = _current;
    final refs = [...current.refs];
    final index = refs.indexWhere((ref) => ref.key == entry.key);
    if (index >= 0) {
      refs[index] = entry;
    } else {
      refs.add(entry);
    }
    final next = OpenSessionsState(refs: refs, activeKey: entry.key);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) => store.openMember(sourceKey, entry),
      );
      _saveActiveHint(entry.key);
    } else {
      _commitLegacy(next);
    }
    ref
        .read(sessionRosterRevealRequestProvider.notifier)
        .state = SessionRosterRevealRequest(
      sourceKey: _sourceKey!,
      sessionKey: entry.key,
    );
  }

  /// Activates an already-open session by [key]; a no-op if it is not open.
  void activate(String key) {
    _navigationRevision++;
    ref.read(workspaceOverviewVisibleProvider.notifier).state = false;
    final current = _current;
    if (current.activeKey == key) {
      return;
    }
    if (!current.refs.any((ref) => ref.key == key)) {
      return;
    }
    final next = OpenSessionsState(refs: current.refs, activeKey: key);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _saveActiveHint(key);
    } else {
      _commitLegacy(next);
    }
  }

  /// Closes [key] from the working set (not the broker). If it was active,
  /// activates a neighbor.
  ///
  /// The draft-durability barrier lives HERE rather than in each caller.
  /// Closing a tab drops the resident lease `OpenSessionSyncSupervisor` holds
  /// on that session's detail controller, which auto-disposes it — and a value
  /// typed inside the 300 ms persistence debounce has not crossed Drift yet.
  /// Every close path (the compact page, the wide tab strip's button, the wide
  /// Ctrl/Cmd+W chord) therefore gets the flush by construction; a future close
  /// button cannot forget it.
  ///
  /// The returned future completes once the working set has been mutated. A
  /// session with nothing staged never awaits at all, so the tab still leaves
  /// the strip synchronously in that case.
  Future<void> close(String key) {
    _navigationRevision++;
    final barrier = _draftDurabilityBarrier(key);
    if (barrier == null) {
      _closeNow(key);
      return Future<void>.value();
    }
    return barrier.then((_) => _closeNow(key));
  }

  /// Makes the closing session's composer value durable before the tab goes.
  ///
  /// Null when there is nothing to wait for: [key] is not open, its detail
  /// controller was never created (or has already auto-disposed), or no
  /// composer ever staged a value for it.
  ///
  /// The flush is best effort by design. A failed one still closes the tab:
  /// this notifier has no surface to report a refused write on, the DR1b
  /// keepalive record already holds the text synchronously, and a tab that
  /// silently refuses to close would be the worse failure. The compact page
  /// keeps its own barrier for exactly that reason — it CAN report, so it
  /// still aborts and shows the message. Its flush and this one coalesce:
  /// `flushLocalDraft` of an unchanged value performs no write and no relay,
  /// and draft mutations are serialized, never nested, so the second call
  /// cannot deadlock behind the first.
  Future<void>? _draftDurabilityBarrier(String key) {
    SessionRef? closing;
    for (final entry in _current.refs) {
      if (entry.key == key) {
        closing = entry;
        break;
      }
    }
    if (closing == null) return null;
    final provider = sessionDetailControllerProvider(
      SessionDetailKey(tool: closing.tool, sessionId: closing.id),
    );
    // Never `read` a detail controller into existence here: creating one to
    // close a session would build an attach-capable controller for a session
    // the user is walking away from.
    if (!ref.exists(provider)) return null;
    return ref.read(provider.notifier).flushStagedLocalDraft();
  }

  void _closeNow(String key) {
    final current = _current;
    final index = current.refs.indexWhere((ref) => ref.key == key);
    if (index < 0) {
      return;
    }
    final refs = [...current.refs]..removeAt(index);
    var nextActive = current.activeKey;
    if (current.activeKey == key) {
      if (refs.isEmpty) {
        nextActive = null;
      } else {
        final neighbor = index <= refs.length - 1 ? index : refs.length - 1;
        nextActive = refs[neighbor].key;
      }
    }
    final next = OpenSessionsState(refs: refs, activeKey: nextActive);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) => store.closeMember(sourceKey, key),
      );
      _saveActiveHint(nextActive);
    } else {
      _commitLegacy(next);
    }
  }

  /// Closes a snapshot of the working set, flushing each staged draft first.
  /// New tabs opened during the barrier and other broker sources are untouched.
  Future<ClosedSessionTabs?> closeAll() =>
      closeSelected(_current.refs.map((entry) => entry.key));

  /// Closes a fixed set, with the same draft/source fences as Close all.
  Future<ClosedSessionTabs?> closeSelected(Iterable<String> keys) async {
    _navigationRevision++;
    if (state.isLoading || state.hasError) return null;
    final requested = keys.toSet();
    final original = _current;
    final snapshot = OpenSessionsState(
      refs: original.refs
          .where((entry) => requested.contains(entry.key))
          .toList(),
      activeKey: requested.contains(original.activeKey)
          ? original.activeKey
          : null,
    );
    final sourceKey = _sourceKey;
    final generation = _membershipGeneration;
    if (snapshot.refs.isEmpty) return null;
    final barriers = <Future<void>>[];
    for (final entry in snapshot.refs) {
      final barrier = _draftDurabilityBarrier(entry.key);
      if (barrier != null) barriers.add(barrier);
    }
    await Future.wait(barriers);
    if (sourceKey != _sourceKey || generation != _membershipGeneration) {
      return null;
    }
    final closingKeys = snapshot.refs.map((entry) => entry.key).toSet();
    final kept = _current.refs
        .where((entry) => !closingKeys.contains(entry.key))
        .toList();
    final oldIndex = original.refs.indexWhere(
      (entry) => entry.key == original.activeKey,
    );
    final neighbors = [
      ...original.refs.skip(oldIndex < 0 ? 0 : oldIndex + 1),
      ...original.refs.take(oldIndex < 0 ? 0 : oldIndex).toList().reversed,
    ];
    final activeKey = kept.any((entry) => entry.key == _current.activeKey)
        ? _current.activeKey
        : neighbors
                  .where(
                    (entry) =>
                        kept.any((candidate) => candidate.key == entry.key),
                  )
                  .firstOrNull
                  ?.key ??
              kept.firstOrNull?.key;
    final next = OpenSessionsState(refs: kept, activeKey: activeKey);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) =>
            store.closeOtherMembers(sourceKey, closingKeys.toList()),
      );
      _saveActiveHint(activeKey);
    } else {
      _commitLegacy(next);
    }
    return ClosedSessionTabs(
      sourceKey,
      snapshot,
      order: original.refs.map((entry) => entry.key).toList(),
    );
  }

  /// Merges back only the closed tabs, retaining any newer open metadata.
  void restoreClosedTabs(ClosedSessionTabs closed) {
    if (closed.sourceKey == null || closed.sourceKey != _sourceKey) return;
    final previousActive = _current.activeKey;
    final existing = _current.refs.map((entry) => entry.key).toSet();
    for (final entry in closed.snapshot.refs) {
      if (!existing.contains(entry.key)) {
        open(
          SessionRef.cachedIdentity(
            tool: entry.tool,
            id: entry.id,
            title: entry.title,
          ),
        );
      }
    }
    for (final entry in closed.snapshot.refs.reversed) {
      if (existing.contains(entry.key)) {
        continue;
      }
      final ordinal = closed.order.indexOf(entry.key);
      if (ordinal < 0) continue;
      final order = _current.refs.map((entry) => entry.key).toList();
      final following = closed.order
          .skip(ordinal + 1)
          .where(order.contains)
          .firstOrNull;
      if (following == null) continue;
      final from = order.indexOf(entry.key);
      final to = order.indexOf(following);
      if (from >= 0 && from != to) reorder(from, from < to ? to - 1 : to);
    }
    final activeKey = closed.snapshot.activeKey ?? previousActive;
    if (activeKey != null) activate(activeKey);
  }

  /// Moves the tab at [oldIndex] to [newIndex].
  ///
  /// `onReorderItem` semantics: `newIndex` is the destination index in the
  /// resulting list, already adjusted for the removal. This replaced the older
  /// `onReorder` convention, where the caller had to subtract one for a
  /// rightward move — that callback is deprecated, and this method had no
  /// production caller to keep compatible with.
  void reorder(int oldIndex, int newIndex) {
    final current = _current;
    if (oldIndex < 0 || oldIndex >= current.refs.length) {
      return;
    }
    final refs = [...current.refs];
    final moved = refs.removeAt(oldIndex);
    refs.insert(newIndex.clamp(0, refs.length), moved);
    final next = OpenSessionsState(refs: refs, activeKey: current.activeKey);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) =>
            store.reorderMembers(sourceKey, [for (final ref in refs) ref.key]),
      );
    } else {
      _commitLegacy(next);
    }
  }

  /// Refreshes the title/status of open tabs from a fresh roster, without adding
  /// or removing tabs, so the strip stays live as sessions change.
  void refreshMetadata(List<SessionInfo> sessions) {
    final current = _current;
    if (current.refs.isEmpty) {
      return;
    }
    final byKey = <String, SessionInfo>{
      for (final session in sessions) '${session.tool}/${session.id}': session,
    };
    var changed = false;
    final refs = <SessionRef>[];
    for (final ref in current.refs) {
      final session = byKey[ref.key];
      if (session == null) {
        refs.add(ref);
        continue;
      }
      final updated = (session.titlePending ?? false)
          ? SessionRef(
              tool: session.tool,
              id: session.id,
              title: ref.title,
              status: session.status,
            )
          : SessionRef.fromSession(session);
      if (updated != ref) {
        changed = true;
      }
      refs.add(updated);
    }
    if (!changed) {
      return;
    }
    final next = OpenSessionsState(refs: refs, activeKey: current.activeKey);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) => store.refreshMemberMetadata(sourceKey, refs),
      );
    } else {
      _commitLegacy(next);
    }
  }

  /// Applies an accepted native title without disturbing live tab status.
  void renameSessionTitle(String tool, String id, String title) {
    final current = _current;
    final key = '$tool/$id';
    final index = current.refs.indexWhere((ref) => ref.key == key);
    if (index < 0) return;
    final existing = current.refs[index];
    final acceptedTitle = title;
    if (existing.title == acceptedTitle) return;
    final refs = [...current.refs];
    refs[index] = SessionRef(
      tool: existing.tool,
      id: existing.id,
      title: acceptedTitle,
      status: existing.status,
    );
    final next = OpenSessionsState(refs: refs, activeKey: current.activeKey);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) => store.refreshMemberMetadata(sourceKey, refs),
      );
    } else {
      _commitLegacy(next);
    }
  }
}
