import 'dart:async';
import 'dart:math';

import 'package:broker_client/broker_client.dart';
import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_feed_runtime.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_saver.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_saving_settings.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_connection.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:cosyncing_client/src/platform/connection/unmetered_power.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Conversations changed within this time are saved without being opened.
const Duration recentConversations = Duration(days: 7);

const Duration _startDelay = Duration(seconds: 2);
const Duration _betweenVisits = Duration(minutes: 1);
const Duration _afterFailure = Duration(minutes: 10);

typedef _Candidate = ({SessionInfo session, SessionDetailKey key, bool shown});

/// Saves conversations one after another while the app is in front.
///
/// The one on screen comes first, then open tabs, pinned sessions and those
/// of the last days, newest first. The server rests between two of them, for
/// longer when it was slow to answer.
class ConversationSavingHost extends ConsumerStatefulWidget {
  /// Creates the host around the sessions.
  const ConversationSavingHost({required this.child, super.key});

  /// The sessions.
  final Widget child;

  @override
  ConsumerState<ConversationSavingHost> createState() =>
      _ConversationSavingHostState();
}

class _ConversationSavingHostState
    extends ConsumerState<ConversationSavingHost> {
  StreamSubscription<BrokerAppLifecycleState>? _lifecycle;
  Timer? _timer;
  bool _running = false;
  bool _broken = false;
  RosterSource? _source;
  Set<String> _scopes = const {};

  // The change each session was last visited for, and when that was.
  final Map<SessionDetailKey, ({int change, DateTime at})> _visits = {};
  DateTime? _restUntil;

  @override
  void initState() {
    super.initState();
    _lifecycle = ref
        .read(sessionNotificationLifecycleMonitorProvider)
        .stateChanges
        .listen((_) => _schedule(_startDelay));
  }

  @override
  void dispose() {
    unawaited(_lifecycle?.cancel());
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final when = ref.watch(
      conversationSavingSettingsProvider.select((s) => s.valueOrNull?.when),
    );
    final saving =
        when != null &&
        when != ConversationSaving.nothing &&
        ref.watch(conversationArchiveProvider) != null;
    if (saving) {
      ref.listen(unmeteredPowerProvider, (_, _) => _schedule(_startDelay));
    }
    ref
      ..listen(sessionListControllerProvider, (_, _) => _schedule(_startDelay))
      ..listen(openSessionsControllerProvider, (_, _) => _schedule(_startDelay))
      ..listen(sessionPinsProvider, (_, _) => _schedule(_startDelay))
      ..listen(
        visibleAttentionSessionsProvider,
        (_, _) => _schedule(_startDelay),
      );
    if (saving) _schedule(_startDelay);
    return widget.child;
  }

  void _stop(Object error) {
    // Without its database there is nothing to do until the next start.
    debugPrint('Saved conversations are unavailable: $error');
    _broken = true;
    _timer?.cancel();
  }

  void _schedule(Duration delay) {
    if (_broken || _running || !mounted) return;
    if (_timer?.isActive ?? false) return;
    if (!_allowed) return;
    _timer = Timer(delay, () => unawaited(_run()));
  }

  ConversationSavingSettings? get _settings =>
      ref.read(conversationSavingSettingsProvider).valueOrNull;

  /// Whether anything may be saved now. Mobile data is never used for it.
  bool get _allowed {
    if (!mounted) return false;
    final when = _settings?.when;
    if (when == null || when == ConversationSaving.nothing) return false;
    final lifecycle = ref
        .read(sessionNotificationLifecycleMonitorProvider)
        .currentState;
    if (lifecycle != BrokerAppLifecycleState.resumed &&
        lifecycle != BrokerAppLifecycleState.inactive) {
      return false;
    }
    return ref.read(unmeteredPowerProvider).valueOrNull?.wifi ?? false;
  }

  /// Whether conversations nobody is looking at may be saved now.
  bool get _backgroundAllowed => switch (_settings?.when) {
    ConversationSaving.wifi => true,
    ConversationSaving.charging =>
      ref.read(unmeteredPowerProvider).valueOrNull?.charging ?? false,
    ConversationSaving.opened || ConversationSaving.nothing || null => false,
  };

  Set<SessionDetailKey> _shown(RosterSource source) => {
    for (final claim in ref.read(visibleAttentionSessionsProvider))
      if (claim.source == source && claim.isStillVisible())
        SessionDetailKey(tool: claim.tool, sessionId: claim.sessionId),
  };

  Iterable<_Candidate> _candidates(RosterSource source, DateTime now) sync* {
    final roster = ref.read(sessionListControllerProvider);
    if (roster.source != source ||
        roster.cachedRoster != null ||
        roster.status == SessionListStatus.error) {
      return;
    }
    final sessions = {
      for (final session in roster.sessions)
        SessionDetailKey(tool: session.tool, sessionId: session.id): session,
    };
    final shown = _shown(source);
    final open =
        ref.read(openSessionsControllerProvider).valueOrNull?.refs ?? const [];
    final pins = ref.read(sessionPinsProvider)?.items ?? const <RosterPin>[];
    final cutoff = now.subtract(recentConversations).millisecondsSinceEpoch;
    final recent =
        roster.sessions
            .where(
              (session) =>
                  _changed(session) >= cutoff &&
                  session.origin != SessionOrigin.subagent &&
                  session.origin != SessionOrigin.exec,
            )
            .toList()
          ..sort((a, b) => _changed(b).compareTo(_changed(a)));
    for (final key in {
      ...shown,
      if (_backgroundAllowed) ...[
        for (final ref in open)
          SessionDetailKey(tool: ref.tool, sessionId: ref.id),
        for (final pin in pins)
          if (pin.tool case final tool?)
            SessionDetailKey(tool: tool, sessionId: pin.value),
        for (final session in recent)
          SessionDetailKey(tool: session.tool, sessionId: session.id),
      ],
    }) {
      if (sessions[key] case final session?) {
        yield (session: session, key: key, shown: shown.contains(key));
      }
    }
  }

  static int _changed(SessionInfo session) =>
      session.updatedAt ?? session.createdAt ?? 0;

  Future<void> _run() async {
    if (_running || !_allowed) return;
    _running = true;
    Duration? next;
    try {
      next = await _saveNext();
    } on Object catch (error) {
      _stop(error);
    } finally {
      _running = false;
    }
    if (next != null) _schedule(next);
  }

  /// Saves the first conversation that needs it. Returns when to look again,
  /// or null to wait for a change.
  Future<Duration?> _saveNext() async {
    final source = RosterSource.of(ref.read(activeBrokerProfileProvider));
    if (source == null) return null;
    if (_source != source) {
      _source = source;
      _visits.clear();
      _restUntil = null;
    }
    final archive = ref.read(conversationArchiveProvider);
    if (archive == null) return null;
    await _forgetRemovedServers(archive);
    if (!mounted) return null;
    final now = ref.read(appClockProvider)();
    if (_restUntil case final until? when now.isBefore(until)) {
      return until.difference(now);
    }
    Duration? soonest;
    for (final candidate in _candidates(source, now)) {
      final change = _changed(candidate.session);
      if (_visits[candidate.key] case final visit?) {
        if (visit.change == change) continue;
        // A working session changes all the time. Once a minute is enough.
        final wait = _betweenVisits - now.difference(visit.at);
        if (wait > Duration.zero) {
          if (soonest == null || wait < soonest) soonest = wait;
          continue;
        }
      }
      return _save(archive, source, candidate, change, now);
    }
    return soonest;
  }

  /// Drops what was saved from servers, or addresses of them, that are no
  /// longer in the list.
  Future<void> _forgetRemovedServers(ConversationArchive archive) async {
    final list = ref.read(brokerProfileListProvider);
    final profiles = list.isLoading ? null : list.valueOrNull;
    if (profiles == null || profiles.isEmpty) return;
    final scopes = {
      for (final profile in profiles)
        RosterSource.ofProfile(profile).storageKey,
    };
    if (setEquals(scopes, _scopes)) return;
    await archive.keepScopes(scopes);
    _scopes = scopes;
  }

  Future<Duration?> _save(
    ConversationArchive archive,
    RosterSource source,
    _Candidate candidate,
    int change,
    DateTime now,
  ) async {
    final (:session, :key, :shown) = candidate;
    final limit = _settings!.limit;
    final client = await ref
        .read(brokerClientProvider.future)
        .then<BrokerClient?>((client) => client, onError: (Object _) => null);
    if (client == null || !mounted) return null;
    _visits[key] = (change: change, at: now);
    if (!shown && await archive.tooOldFor(limit, change)) return Duration.zero;
    if (!mounted) return null;
    final connect = ref.read(sessionDetailConnectionFactoryProvider);

    bool wanted() {
      if (!_allowed ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        return false;
      }
      final visible = _shown(source);
      if (visible.contains(key)) return true;
      // One on screen that was not visited yet goes first.
      return !shown && _backgroundAllowed && visible.every(_visits.containsKey);
    }

    final (outcome, began) = await ConversationSaver(archive).save(
      scope: source.storageKey,
      key: key,
      title: session.title,
      changedAt: change,
      usedAt: shown ? now.millisecondsSinceEpoch : change,
      largest: limit ~/ 2,
      connect: () => connect(
        resolver: client.resolver,
        tool: key.tool,
        sessionId: key.sessionId,
      ),
      wanted: wanted,
    );
    if (!mounted) return null;
    if (outcome == SavingOutcome.interrupted) _visits.remove(key);
    if (outcome == SavingOutcome.failed) {
      // Others go on meanwhile. An old server fails for all of them.
      _visits[key] = (change: -1, at: now.add(_afterFailure));
    }
    if (began == Duration.zero) return Duration.zero;
    await archive.fit(limit, scope: source.storageKey, keep: _shown(source));
    if (!mounted) return null;
    final rest = Duration(
      milliseconds: max(1000, 4 * began.inMilliseconds),
    );
    _restUntil = ref.read(appClockProvider)().add(rest);
    return rest;
  }
}
