import 'dart:async';

import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_credential.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_identity.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The sole previous destination and its monotonic expiry.
typedef QuickReturn = ({BrokerProfile profile, Duration until});

/// Holds only bounded identity rows. No status, transcript, drive or terminal
/// ownership follows a switch.
final quickReturnProvider =
    NotifierProvider<QuickReturnController, QuickReturn?>(
      QuickReturnController.new,
    );

/// Manages a single foreground return slot independently of durable tab state.
class QuickReturnController extends Notifier<QuickReturn?>
    with WidgetsBindingObserver {
  ProviderSubscription<AsyncValue<List<BrokerProfile>>>? _profiles;
  Timer? _timer;
  BrokerClient? _client;
  SessionRosterSnapshot? _snapshot;
  String? _window;
  int _generation = 0;

  RosterSource? _returning;

  /// Destination that consumed the last unexpired slot, if any.
  RosterSource? get returning => _returning;

  @override
  QuickReturn? build() {
    final binding = WidgetsBinding.instance..addObserver(this);
    final failures = ref.read(brokerUnauthorizedSignalProvider).reports.listen((
      source,
    ) {
      final profile = state?.profile;
      if (profile != null &&
          source == BrokerUnauthorizedSource.ofProfile(profile)) {
        clear();
      }
    });
    ref.onDispose(() {
      binding.removeObserver(this);
      unawaited(failures.cancel());
      _retire();
    });
    return null;
  }

  @override
  void didHaveMemoryPressure() => clear();

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.hidden ||
        state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      clear();
    }
  }

  void _retire() {
    _generation++;
    _profiles?.close();
    _profiles = null;
    _timer?.cancel();
    _timer = null;
    _client?.abortReadsAndClose();
    _client = null;
    _returning = null;
    _snapshot = null;
    _window = null;
  }

  /// Releases the previous source immediately.
  void clear() {
    _retire();
    state = null;
  }

  /// Atomically consumes the old slot and remembers only the departing server.
  SessionRosterSnapshot? switchSource({
    required BrokerProfile? previous,
    required BrokerProfile? next,
    required SessionListState roster,
    required String window,
  }) {
    final now = ref.read(appMonotonicClockProvider)();
    final slot = state;
    final returning =
        slot != null &&
        now < slot.until &&
        RosterSource.of(next) == RosterSource.ofProfile(slot.profile) &&
        slot.profile.credentialKey == next?.credentialKey;
    final snapshot = returning && window == _window ? _snapshot : null;
    _retire();
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    if (previous == null ||
        next == null ||
        previous.id == next.id ||
        previous.incarnationId == null ||
        next.incarnationId == null ||
        !ref.exists(brokerProfileListProvider) ||
        lifecycle != null && lifecycle != AppLifecycleState.resumed ||
        roster.source != RosterSource.ofProfile(previous)) {
      state = null;
      return null;
    }
    final saved = ref.read(brokerProfileListProvider).valueOrNull;
    if (saved == null ||
        !saved.any(
          (p) =>
              RosterSource.ofProfile(p) == roster.source &&
              p.credentialKey == previous.credentialKey,
        )) {
      state = null;
      return snapshot;
    }
    const lifetime = Duration(minutes: 5);
    _returning = returning ? RosterSource.of(next) : null;
    _window = window;
    state = (profile: previous, until: now + lifetime);
    _profiles = ref.listen(brokerProfileListProvider, (_, next) {
      final profile = state?.profile;
      if (profile == null || next.isLoading) return;
      if (next.hasError ||
          !next.requireValue.any(
            (p) =>
                RosterSource.ofProfile(p) == RosterSource.ofProfile(profile) &&
                p.credentialKey == profile.credentialKey,
          )) {
        clear();
      }
    });
    _timer = Timer(lifetime, clear);
    if (roster.cachedRoster == null &&
        roster.rosterComplete &&
        (roster.status == SessionListStatus.loaded ||
            roster.status == SessionListStatus.refreshing)) {
      _remember(previous, roster.sessions);
    }
    unawaited(
      _follow(
        _generation,
        previous,
        _snapshot == null ? 0 : roster.revision,
        window,
      ),
    );
    return snapshot;
  }

  void _remember(BrokerProfile profile, List<SessionInfo> sessions) {
    final payload = boundRosterSnapshotPayload(sessions);
    _snapshot = SessionRosterSnapshot(
      brokerProfileId: profile.id,
      rows: payload.rows,
      capturedAt: ref.read(appClockProvider)(),
      omittedRowCount: payload.omittedRowCount,
      newestSessionUpdatedAt: payload.newestSessionUpdatedAt,
    );
  }

  /// A failed return can mean another window retired this profile.
  Future<void> recheck() async {
    final slot = state;
    if (slot != null) await _ownsSlot(_generation, slot.profile);
  }

  Future<bool> _ownsSlot(int generation, BrokerProfile profile) async {
    if (generation != _generation) return false;
    try {
      final current = await ref
          .read(brokerProfileRepositoryProvider)
          .getById(profile.id);
      if (generation != _generation) return false;
      if (current != null &&
          RosterSource.ofProfile(current) == RosterSource.ofProfile(profile) &&
          current.credentialKey == profile.credentialKey) {
        if (ref.read(appMonotonicClockProvider)() < state!.until) return true;
      } else {
        ref.invalidate(brokerProfileListProvider);
      }
    } on Object {
      // If the local store can't confirm the owner, stop following it.
    }
    if (generation == _generation) clear();
    return false;
  }

  // Wait on a revision, never hold a second live session supervisor. Refresh
  // identities only when changed. Older brokers fall back to local restoration.
  Future<void> _follow(
    int generation,
    BrokerProfile profile,
    int initialRevision,
    String window,
  ) async {
    BrokerClient? owned;
    try {
      if (!await _ownsSlot(generation, profile) || initialRevision <= 0) return;
      final client = await ref.read(brokerClientFactoryProvider)(profile);
      if (generation != _generation) {
        client.abortReadsAndClose();
        return;
      }
      owned = _client = client;
      var revision = initialRevision;
      final clock = ref.read(appMonotonicClockProvider);
      while (await _ownsSlot(generation, profile)) {
        final before = clock();
        final batch = await client.waitForSessionRosterDeltas(
          after: revision,
          window: window,
        );
        if (!await _ownsSlot(generation, profile)) return;
        if (batch.resetRequired || batch.revision != revision) {
          final response = (await client.listSessionsConditional(
            window: window,
          )).response;
          if (!await _ownsSlot(generation, profile) ||
              response == null ||
              !response.complete) {
            return;
          }
          _remember(profile, response.sessions);
          revision = response.revision ?? 0;
          if (revision <= 0) return;
        }
        // Never spin on an endpoint returning immediate empty responses.
        if (clock() - before < const Duration(seconds: 1)) return;
      }
    } on BrokerException catch (error) {
      if (generation == _generation &&
          (error.statusCode == 401 || error.statusCode == 403)) {
        clear();
      }
    } on BrokerCredentialUnavailableException {
      if (generation == _generation) clear();
    } on Object {
      // The local snapshot remains usable after a transient network failure.
    } finally {
      if (generation == _generation && owned != null) {
        _client = null;
        owned.abortReadsAndClose();
      }
    }
  }
}
