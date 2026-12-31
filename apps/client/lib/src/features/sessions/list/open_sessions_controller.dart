import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_controller.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_split.dart';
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
  const OpenSessionsState({
    this.refs = const [],
    this.activeKey,
    this.split,
  });

  /// The ordered open sessions (the tab strip, left to right).
  final List<SessionRef> refs;

  /// The [SessionRef.key] of the active tab, or null when none is open.
  final String? activeKey;

  /// How the tabs are shared between two places, or null while there is one.
  /// [activeKey] belongs to the place in use.
  final OpenSessionsSplit? split;

  /// Whether no session is open.
  bool get isEmpty => refs.isEmpty;

  /// The tabs of one place, left to right.
  List<SessionRef> side({required bool second}) {
    final split = this.split;
    if (split == null) return second ? const [] : refs;
    return [
      for (final ref in refs)
        if (split.second.contains(ref.key) == second) ref,
    ];
  }

  /// The tabs of the place in use.
  List<SessionRef> get inUse => side(second: split?.inSecond ?? false);

  /// The tab chosen in one place, whether or not Overview covers it.
  String? tabOf({required bool second}) {
    final split = this.split;
    if (split == null) return second ? null : activeKey;
    if (second != split.inSecond) return split.other;
    final key = activeKey;
    return key != null && split.second.contains(key) == second ? key : null;
  }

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
    this.split,
  });

  /// Profile, endpoint, and incarnation of the owning broker.
  final String? sourceKey;

  /// Closed entries in their original strip order.
  final OpenSessionsState snapshot;

  /// Original strip order, used to insert only restored tabs beside survivors.
  final List<String> order;

  /// How the tabs were shared between two places.
  final OpenSessionsSplit? split;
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

  /// Selects Overview without closing any tabs. Beside a session that Overview
  /// already accompanies, that one is chosen instead of a second.
  void showOverview() {
    _navigationRevision++;
    final split = _current.split;
    if (split != null && split.other == null && !_overview) {
      useSide(second: !split.inSecond);
      return;
    }
    _overview = true;
  }

  bool get _overview => ref.read(workspaceOverviewVisibleProvider);

  set _overview(bool visible) =>
      ref.read(workspaceOverviewVisibleProvider.notifier).state = visible;

  /// Makes one place the one in use, with what it shows.
  void useSide({required bool second}) {
    final current = _current;
    final split = current.split;
    if (split == null || split.inSecond == second) return;
    final left = _overview ? null : current.activeKey;
    final shown = split.other;
    _publish(
      OpenSessionsState(
        refs: current.refs,
        activeKey:
            shown ??
            current.side(second: second).firstOrNull?.key ??
            current.activeKey,
        split: OpenSessionsSplit(
          second: split.second,
          inSecond: second,
          other: left,
          share: split.share,
        ),
      ),
    );
    _overview = shown == null;
  }

  /// Shows [entry] beside what is on screen: in the other place, or in a new
  /// one after the first, or [before] it.
  void openBeside(SessionRef entry, {bool before = false}) {
    final current = _current;
    final split = current.split;
    final open = current.refs.any((ref) => ref.key == entry.key);
    if (_sourceKey == null) return this.open(entry);
    if (split != null) {
      final other = !split.inSecond;
      if (open && split.second.contains(entry.key) == other) {
        return activate(entry.key);
      }
      return _place(entry, second: other);
    }
    _navigationRevision++;
    final shown = _overview ? null : current.activeKey;
    final rest = shown == entry.key
        ? _neighbor(current.refs, entry.key, {entry.key})
        : shown;
    _publish(
      OpenSessionsState(
        refs: [
          for (final ref in current.refs) ref.key == entry.key ? entry : ref,
          if (!open) entry,
        ],
        activeKey: entry.key,
        split: OpenSessionsSplit(
          second: before
              ? {
                  for (final ref in current.refs)
                    if (ref.key != entry.key) ref.key,
                }
              : {entry.key},
          inSecond: !before,
          other: rest,
        ),
      ),
      opened: [entry],
    );
    _overview = false;
    _reveal(entry.key);
  }

  /// Moves the open tab [key] to the other place and shows it there. A place
  /// that loses its last tab this way leaves the whole room to the other.
  void moveAcross(String key) {
    final current = _current;
    final split = current.split;
    final entry = current.refs.where((ref) => ref.key == key).firstOrNull;
    if (split == null || entry == null) return;
    _place(entry, second: !split.second.contains(key));
  }

  void _place(SessionRef entry, {required bool second}) {
    _navigationRevision++;
    final current = _current;
    final split = current.split!;
    final key = entry.key;
    final open = current.refs.any((ref) => ref.key == key);
    final shown = _overview ? null : current.activeKey;
    var rest = second == split.inSecond ? split.other : shown;
    var one = false;
    if (open && rest == key) {
      rest = _neighbor(current.side(second: !second), key, {key});
      one = rest == null;
    }
    _publish(
      OpenSessionsState(
        refs: [
          for (final ref in current.refs)
            if (ref.key != key) ref,
          entry,
        ],
        activeKey: key,
        split: one
            ? null
            : OpenSessionsSplit(
                second: second
                    ? {...split.second, key}
                    : ({...split.second}..remove(key)),
                inSecond: second,
                other: rest,
                share: split.share,
              ),
      ),
      opened: [entry],
      ordered: true,
    );
    _overview = false;
    _reveal(key);
  }

  /// Gives one place the whole room. The tabs of the second follow the first's.
  void oneSide() {
    final current = _current;
    final split = current.split;
    if (split == null) return;
    _navigationRevision++;
    final shown = _overview ? split.other : current.activeKey;
    _publish(
      OpenSessionsState(
        refs: [
          ...current.side(second: false),
          ...current.side(second: true),
        ],
        activeKey: shown ?? current.activeKey,
      ),
      ordered: true,
    );
    if (shown != null) _overview = false;
  }

  /// Moves the line between the two places.
  void setShare(double share) {
    final current = _current;
    final split = current.split;
    if (split == null) return;
    _publish(
      OpenSessionsState(
        refs: current.refs,
        activeKey: current.activeKey,
        split: OpenSessionsSplit(
          second: split.second,
          inSecond: split.inSecond,
          other: split.other,
          share: share.clamp(.1, .9),
        ),
      ),
    );
  }

  /// The split once the tab [key] is chosen: the place that holds it is in
  /// use, and a new tab comes to the place in use.
  OpenSessionsSplit? _entering(
    OpenSessionsState from,
    String key, {
    required bool overview,
  }) {
    final split = from.split;
    if (split == null) return null;
    final open = from.refs.any((ref) => ref.key == key);
    final second = open ? split.second.contains(key) : split.inSecond;
    return OpenSessionsSplit(
      second: second ? {...split.second, key} : split.second,
      inSecond: second,
      other: second == split.inSecond
          ? split.other
          : (overview ? null : from.activeKey),
      share: split.share,
    );
  }

  /// The tab that takes over from [key]: the next that stays, else the nearest
  /// before it.
  static String? _neighbor(
    List<SessionRef> tabs,
    String key,
    Set<String> closing,
  ) {
    final index = tabs.indexWhere((ref) => ref.key == key);
    return [
      ...tabs.skip(index + 1),
      ...tabs.take(index < 0 ? 0 : index).toList().reversed,
    ].where((ref) => !closing.contains(ref.key)).firstOrNull?.key;
  }

  /// [from] without the tabs in [closing], and whether Overview is in use then.
  /// A place that loses its last tab leaves the whole room to the other.
  (OpenSessionsState, bool) _without(
    OpenSessionsState from,
    Set<String> closing, {
    required bool overview,
  }) {
    final refs = [
      for (final ref in from.refs)
        if (!closing.contains(ref.key)) ref,
    ];
    String? follow(List<SessionRef> tabs, String? key) =>
        key == null || !closing.contains(key)
        ? key
        : _neighbor(tabs, key, closing);
    final split = from.split;
    if (split == null) {
      return (
        OpenSessionsState(
          refs: refs,
          activeKey: follow(from.refs, from.activeKey) ?? refs.firstOrNull?.key,
        ),
        overview,
      );
    }
    final shown = overview ? null : from.activeKey;
    final stays = follow(from.inUse, shown);
    final other = follow(from.side(second: !split.inSecond), split.other);
    final lost = shown != null && stays == null;
    if (lost || (split.other != null && other == null)) {
      final key = stays ?? (lost ? other : null);
      return (
        OpenSessionsState(
          refs: refs,
          activeKey: key ?? refs.firstOrNull?.key,
        ),
        key == null && refs.isNotEmpty,
      );
    }
    return (
      OpenSessionsState(
        refs: refs,
        activeKey: stays ?? follow(from.refs, from.activeKey),
        split: OpenSessionsSplit(
          second: split.second.difference(closing),
          inSecond: split.inSecond,
          other: other,
          share: split.share,
        ),
      ),
      overview,
    );
  }

  /// Shows [next] and saves what changed. [opened] are tabs that are new or
  /// have newer words; [ordered] says that the tabs changed their order.
  void _publish(
    OpenSessionsState next, {
    List<SessionRef> opened = const [],
    bool ordered = false,
  }) {
    if (_store is! LosslessOpenSessionsStore) return _commitLegacy(next);
    _setLocal(next);
    for (final entry in opened) {
      _runLosslessOperation((store, key) => store.openMember(key, entry));
    }
    if (ordered) {
      _runLosslessOperation(
        (store, sourceKey) => store.reorderMembers(sourceKey, [
          for (final ref in next.refs) ref.key,
        ]),
      );
    }
    _saveActiveHint(next.activeKey);
  }

  void _reveal(String key) {
    final sourceKey = _sourceKey;
    if (sourceKey == null) return;
    ref
        .read(sessionRosterRevealRequestProvider.notifier)
        .state = SessionRosterRevealRequest(
      sourceKey: sourceKey,
      sessionKey: key,
    );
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
    final saved = store is SplitOpenSessionsStore
        ? await (store as SplitOpenSessionsStore).loadSplit(sourceKey)
        : null;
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
    final activeKey = snapshot.activeKey ?? snapshot.refs.firstOrNull?.key;
    final restored = OpenSessionsState(
      refs: snapshot.refs,
      activeKey: activeKey,
      split: _settledSplit(snapshot.refs, activeKey, saved),
    );
    return _replayDeferredOpens(restored, sourceKey);
  }

  /// [saved] as far as [refs] allow it, with [activeKey] in use. A start never
  /// begins in Overview: where that was in use, the other place is used now.
  static OpenSessionsSplit? _settledSplit(
    List<SessionRef> refs,
    String? activeKey,
    OpenSessionsSplit? saved,
  ) {
    if (saved == null || activeKey == null) return null;
    final second = {
      for (final ref in refs)
        if (saved.second.contains(ref.key)) ref.key,
    };
    final inSecond = second.contains(activeKey);
    var other = inSecond == saved.inSecond ? saved.other : null;
    if (other != null) {
      final tabs = [
        for (final ref in refs)
          if (second.contains(ref.key) != inSecond) ref.key,
      ];
      if (tabs.isEmpty) return null;
      if (!tabs.contains(other)) other = tabs.first;
    }
    return OpenSessionsSplit(
      second: second,
      inSecond: inSecond,
      other: other,
      share: saved.share,
    );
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
    var next = restored;
    for (final entry in pending) {
      final refs = [...next.refs];
      final index = refs.indexWhere((ref) => ref.key == entry.key);
      if (index >= 0) {
        refs[index] = entry;
      } else {
        refs.add(entry);
      }
      next = OpenSessionsState(
        refs: refs,
        activeKey: entry.key,
        split: _entering(next, entry.key, overview: false),
      );
    }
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
    final split = next.split;
    final changed = split != _current.split;
    state = AsyncData(next);
    if (!changed) return;
    _runLosslessOperation((store, sourceKey) async {
      if (store is SplitOpenSessionsStore) {
        await (store as SplitOpenSessionsStore).saveSplit(sourceKey, split);
      }
    });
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
    // Tabs another window closed leave their place here too. An emission from
    // before this window's own writes says nothing about them yet.
    var split = _current.split;
    if (split != null && _writes == 0) {
      final kept = {for (final ref in refs) ref.key};
      final (settled, overview) = _without(_current, {
        for (final ref in _current.refs)
          if (!kept.contains(ref.key)) ref.key,
      }, overview: _overview);
      split = settled.split;
      activeKey = settled.activeKey ?? activeKey;
      if (overview != _overview) _overview = overview;
    }
    // Assigned directly rather than through [_setLocal]: an emission observes
    // a choice, it never makes one, and recording it as pending would let a
    // stale fallback outlive the write it was standing in for.
    state = AsyncData(
      OpenSessionsState(refs: refs, activeKey: activeKey, split: split),
    );
  }

  /// This window's own writes that have not landed yet.
  int _writes = 0;

  void _runLosslessOperation(
    Future<void> Function(LosslessOpenSessionsStore store, String sourceKey)
    operation,
  ) {
    final store = _store;
    final sourceKey = _sourceKey;
    if (store is! LosslessOpenSessionsStore || sourceKey == null) return;
    final generation = _membershipGeneration;
    _writes++;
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
        })
        .whenComplete(() => _writes--);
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
    final split = _entering(_current, entry.key, overview: _overview);
    _overview = false;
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
    _publish(
      OpenSessionsState(refs: refs, activeKey: entry.key, split: split),
      opened: [entry],
    );
    _reveal(entry.key);
  }

  /// Activates an already-open session by [key]; a no-op if it is not open.
  void activate(String key) {
    _navigationRevision++;
    final current = _current;
    final split = _entering(current, key, overview: _overview);
    _overview = false;
    if (current.activeKey == key && split == current.split) {
      return;
    }
    if (!current.refs.any((ref) => ref.key == key)) {
      return;
    }
    _publish(
      OpenSessionsState(refs: current.refs, activeKey: key, split: split),
    );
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
    if (!current.refs.any((ref) => ref.key == key)) return;
    final (next, overview) = _without(current, {key}, overview: _overview);
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) => store.closeMember(sourceKey, key),
      );
      _saveActiveHint(next.activeKey);
    } else {
      _commitLegacy(next);
    }
    if (overview != _overview) _overview = overview;
  }

  /// Closes a fixed set, flushing each staged draft first. New tabs opened
  /// during that barrier and other broker sources are untouched.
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
    final (next, overview) = _without(
      _current,
      closingKeys,
      overview: _overview,
    );
    if (_store case final LosslessOpenSessionsStore _) {
      _setLocal(next);
      _runLosslessOperation(
        (store, sourceKey) =>
            store.closeOtherMembers(sourceKey, closingKeys.toList()),
      );
      _saveActiveHint(next.activeKey);
    } else {
      _commitLegacy(next);
    }
    if (overview != _overview) _overview = overview;
    return ClosedSessionTabs(
      sourceKey,
      snapshot,
      order: original.refs.map((entry) => entry.key).toList(),
      split: original.split,
    );
  }

  /// Merges back only the closed tabs, retaining any newer open metadata.
  void restoreClosedTabs(ClosedSessionTabs closed) {
    if (closed.sourceKey == null || closed.sourceKey != _sourceKey) return;
    final current = _current;
    final kept = {for (final ref in current.refs) ref.key};
    final back = [
      for (final entry in closed.snapshot.refs)
        if (!kept.contains(entry.key))
          SessionRef.cachedIdentity(
            tool: entry.tool,
            id: entry.id,
            title: entry.title,
          ),
    ];
    final activeKey = closed.snapshot.activeKey ?? current.activeKey;
    if (back.isEmpty) {
      if (activeKey != null) activate(activeKey);
      return;
    }
    _navigationRevision++;
    final refs = [...current.refs];
    for (final entry in back.reversed) {
      final after = closed.order.skip(closed.order.indexOf(entry.key) + 1);
      final at = refs.indexWhere(
        (ref) =>
            ref.key ==
            after.where((key) => refs.any((ref) => ref.key == key)).firstOrNull,
      );
      refs.insert(at < 0 ? refs.length : at, entry);
    }
    _publish(
      OpenSessionsState(
        refs: refs,
        activeKey: activeKey,
        split: _splitWith(closed.split, current, refs, activeKey),
      ),
      opened: back,
      ordered: true,
    );
    if (activeKey != null) _overview = false;
    _reveal(back.last.key);
  }

  /// The split [was] once its tabs are back in [refs]. Tabs that stayed keep
  /// the place they have in [current].
  OpenSessionsSplit? _splitWith(
    OpenSessionsSplit? was,
    OpenSessionsState current,
    List<SessionRef> refs,
    String? activeKey,
  ) {
    final now = current.split;
    if (was == null || activeKey == null) return now;
    final kept = {for (final ref in current.refs) ref.key};
    final second = {
      for (final ref in refs)
        if ((now != null && kept.contains(ref.key) ? now : was).second.contains(
          ref.key,
        ))
          ref.key,
    };
    return _settledSplit(
      refs,
      activeKey,
      OpenSessionsSplit(
        second: second,
        inSecond: (now ?? was).inSecond,
        other: (now ?? was).other,
        share: (now ?? was).share,
      ),
    );
  }

  /// Moves the tab at [oldIndex] to [newIndex], both counted in its own place
  /// ([second] or first) while there are two.
  ///
  /// `onReorderItem` semantics: `newIndex` is the destination index in the
  /// resulting list, already adjusted for the removal.
  void reorder(int oldIndex, int newIndex, {bool second = false}) {
    final current = _current;
    final tabs = [...current.side(second: second)];
    if (oldIndex < 0 || oldIndex >= tabs.length) {
      return;
    }
    final moved = tabs.removeAt(oldIndex);
    final to = newIndex.clamp(0, tabs.length);
    final refs = [...current.refs]..remove(moved);
    final at = to < tabs.length
        ? refs.indexOf(tabs[to])
        : tabs.isEmpty
        ? refs.length
        : refs.indexOf(tabs.last) + 1;
    refs.insert(at, moved);
    final next = OpenSessionsState(
      refs: refs,
      activeKey: current.activeKey,
      split: current.split,
    );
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
    final next = OpenSessionsState(
      refs: refs,
      activeKey: current.activeKey,
      split: current.split,
    );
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
    final next = OpenSessionsState(
      refs: refs,
      activeKey: current.activeKey,
      split: current.split,
    );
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
