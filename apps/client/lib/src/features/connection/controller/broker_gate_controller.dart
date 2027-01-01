import 'dart:async';
import 'dart:math';

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_credential.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/controller/broker_route_coordinator.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_http_transport.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_auth_probe.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_gate_state.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_route_context.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Provides the [BrokerAuthProbe] singleton.
///
/// Override this in tests to inject a fake implementation.
final brokerAuthProbeProvider = Provider<BrokerAuthProbe>(
  (ref) => RealBrokerAuthProbe(
    transport: ref.watch(brokerHttpTransportProvider),
  ),
);

/// Evaluates whether the app may talk to the active broker.
///
/// Resolves the active profile and its stored credential, then delegates the
/// reachable/authorized decision to [BrokerAuthProbe]. Re-runs whenever the
/// active profile changes so saving a token or pairing a device immediately
/// re-opens the gate.
///
/// Nobody has to ask again for a server that was only out of reach for a
/// moment, as it is for a phone whose network is still waking up: while the
/// verdict is "can't reach", the gate repeats its question by itself.
///
/// See `docs/architecture/client-ui.md`.
class BrokerGateController extends AsyncNotifier<BrokerGateState> {
  int _generation = 0;

  /// When a refused request last made the gate probe again.
  ///
  /// Cleared by every verdict the user or a server change asked for (build,
  /// [refresh]). While it is recent, further 401s are ignored: a burst of
  /// refused calls costs one probe, and a route that refuses while the probe
  /// still succeeds (a tokenless loopback server asked for a stream ticket)
  /// costs one probe per [unauthorizedReprobeCooldown] instead of turning the
  /// roster's retries into a probe loop.
  DateTime? _lastReprobeAt;

  /// Shortest gap between two re-probes started by refused requests.
  static const Duration unauthorizedReprobeCooldown = Duration(minutes: 5);

  /// How often one check starts over because the network changed under it.
  static const int _networkRestarts = 3;

  Timer? _recheck;
  int _rechecks = 0;
  bool _foreground = true;

  @override
  Future<BrokerGateState> build() {
    final profile = ref.watch(activeBrokerProfileProvider);
    _generation += 1;
    _lastReprobeAt = null;
    final subscription = ref
        .read(brokerUnauthorizedSignalProvider)
        .reports
        .listen((source) => unawaited(_onUnauthorized(source)));
    final lifecycle = ref.watch(sessionNotificationLifecycleMonitorProvider);
    _foreground = lifecycle.currentState == BrokerAppLifecycleState.resumed;
    final visibility = lifecycle.stateChanges.listen((next) {
      _foreground = next == BrokerAppLifecycleState.resumed;
      _recheck?.cancel();
      if (_foreground) _recheckSoon();
    });
    ref
      ..onDispose(subscription.cancel)
      ..onDispose(visibility.cancel)
      ..onDispose(() => _recheck?.cancel());
    _rechecks = 0;
    if (profile?.incarnationId != null) {
      // The routes know first that the network changed or that an address
      // answers again.
      (int, bool) reach(BrokerRouteCoordinator routes) => (
        routes.networkGeneration,
        routes.status(profile!)?.phase == BrokerRoutePhase.connected,
      );
      ref.listen(brokerRouteCoordinatorProvider.select(reach), (before, now) {
        if (now.$2 || before?.$1 != now.$1) _recheckSoon();
      });
    }
    final generation = _generation;
    return _evaluate(profile).then((verdict) {
      if (generation == _generation) _follow(verdict);
      return verdict;
    });
  }

  /// Repeats the question after a "can't reach", less and less often.
  void _follow(BrokerGateState? verdict) {
    _recheck?.cancel();
    if (verdict?.status != BrokerGateStatus.unreachable) {
      _rechecks = 0;
      return;
    }
    if (!_foreground) return;
    _recheck = Timer(
      Duration(seconds: min(30, 2 << min(_rechecks++, 4))),
      () => unawaited(_askAgain()),
    );
  }

  /// Something changed that may have brought the server back.
  void _recheckSoon() {
    if (state.valueOrNull?.status != BrokerGateStatus.unreachable) return;
    _rechecks = 0;
    unawaited(_askAgain());
  }

  /// The card stays as it is until the answer is there.
  Future<void> _askAgain() async {
    _recheck?.cancel();
    if (state.isLoading || !_foreground) return;
    final profile = ref.read(activeBrokerProfileProvider);
    final source = _BrokerGateSource.of(profile);
    final generation = ++_generation;
    final result = await AsyncValue.guard(() => _evaluate(profile));
    if (!_canPublish(source, generation)) return;
    _publish(result, recovered: result.valueOrNull?.isConnected ?? false);
  }

  void _publish(AsyncValue<BrokerGateState> result, {required bool recovered}) {
    state = result;
    _follow(result.valueOrNull);
    // A successful recovery on the same selected server must also rebuild the
    // authenticated client. Capability readers such as Sessions readiness
    // depend on that provider and therefore retry without a profile switch.
    if (recovered) ref.invalidate(brokerClientProvider);
  }

  /// A network change ends every connection of the check it overtakes. That
  /// says nothing about the server, so the check starts over.
  Future<BrokerGateState> _evaluate(BrokerProfile? profile) async {
    if (profile?.incarnationId == null) return _evaluateOnce(profile);
    for (var restarts = 0; ; restarts++) {
      final network = ref
          .read(brokerRouteCoordinatorProvider)
          .networkGeneration;
      final verdict = await _evaluateOnce(profile);
      if (verdict.status != BrokerGateStatus.unreachable ||
          restarts == _networkRestarts ||
          _BrokerGateSource.of(ref.read(activeBrokerProfileProvider)) !=
              _BrokerGateSource.of(profile) ||
          network ==
              ref.read(brokerRouteCoordinatorProvider).networkGeneration) {
        return verdict;
      }
    }
  }

  /// A request the app sent with the active server's credential came back
  /// 401: ask the gate's own question again, once, so a credential that
  /// stopped working while the app runs shows the same sign-in gate a launch
  /// would. Nothing changes while the probe runs; only its verdict is
  /// published.
  Future<void> _onUnauthorized(BrokerUnauthorizedSource reported) async {
    final profile = ref.read(activeBrokerProfileProvider);
    if (profile == null ||
        reported != BrokerUnauthorizedSource.ofProfile(profile) ||
        !(state.valueOrNull?.isConnected ?? false)) {
      return;
    }
    final now = ref.read(appClockProvider)();
    final last = _lastReprobeAt;
    if (last != null && now.difference(last) < unauthorizedReprobeCooldown) {
      return;
    }
    _lastReprobeAt = now;
    final source = _BrokerGateSource.of(profile);
    final generation = ++_generation;
    final result = await AsyncValue.guard(() => _evaluate(profile));
    if (!_canPublish(source, generation)) return;
    if (result.valueOrNull?.isConnected ?? false) return;
    _publish(result, recovered: false);
  }

  Future<BrokerGateState> _evaluateOnce(BrokerProfile? profile) async {
    if (profile == null) {
      return const BrokerGateState.unselected();
    }

    final credentialKey = profile.credentialKey;
    String? credential;
    if (credentialKey != null) {
      try {
        credential = await ref
            .read(credentialStoreProvider)
            .readBrokerToken(credentialKey);
      } on Object {
        // Secure storage could not return the secret. Continue with no
        // credential rather than failing closed: the probe then reports the
        // broker's own verdict, which is what the user must act on.
        credential = null;
      }
    }

    var probe = ref.read(brokerAuthProbeProvider);
    var origin = profile.baseUri;
    if (probe is RealBrokerAuthProbe && profile.incarnationId != null) {
      try {
        final route = await ref
            .read(brokerRouteCoordinatorProvider)
            .resolve(profile, alternates: true);
        origin = route.context.origin;
        probe = RealBrokerAuthProbe.forRoute(route);
      } on Object catch (error) {
        final result =
            error is BrokerRouteException &&
                error.code == 'AUTHORIZATION_REVOKED'
            ? BrokerGateState.unauthorized(
                credentialIssue: credential == null
                    ? BrokerGateCredentialIssue.missing
                    : BrokerGateCredentialIssue.rejected,
                detail: error.toString(),
                brokerUrl: origin,
              )
            : BrokerGateState.unreachable(
                detail: error.toString(),
                brokerUrl: origin,
              );
        return result.bindProfile(
          id: profile.id,
          displayName: profile.displayName,
          baseUri: profile.baseUri,
        );
      }
    }
    final result = await probe.probe(
      baseUrl: origin,
      credential: credential,
      credentialKind: credentialKey == null
          ? BrokerCredentialKind.sharedToken
          : brokerCredentialKindForKey(credentialKey),
    );
    return result.bindProfile(
      id: profile.id,
      displayName: profile.displayName,
      baseUri: profile.baseUri,
    );
  }

  /// Re-runs the gate probe, surfacing progress as [AsyncValue.loading].
  Future<void> refresh() async {
    final previous = state.valueOrNull;
    final profile = ref.read(activeBrokerProfileProvider);
    final source = _BrokerGateSource.of(profile);
    final generation = ++_generation;
    _lastReprobeAt = null;
    _recheck?.cancel();
    _rechecks = 0;
    state = const AsyncValue<BrokerGateState>.loading();
    final result = await AsyncValue.guard(() => _evaluate(profile));
    if (!_canPublish(source, generation)) return;
    _publish(
      result,
      recovered:
          !(previous?.isConnected ?? false) &&
          (result.valueOrNull?.isConnected ?? false),
    );
  }

  bool _canPublish(_BrokerGateSource? source, int generation) =>
      generation == _generation &&
      source == _BrokerGateSource.of(ref.read(activeBrokerProfileProvider));
}

@immutable
final class _BrokerGateSource {
  const _BrokerGateSource({
    required this.profileId,
    required this.endpoint,
    required this.incarnationId,
  });

  factory _BrokerGateSource.ofProfile(BrokerProfile profile) =>
      _BrokerGateSource(
        profileId: profile.id,
        endpoint: profile.baseUri.toString(),
        incarnationId: profile.incarnationId,
      );

  static _BrokerGateSource? of(BrokerProfile? profile) =>
      profile == null ? null : _BrokerGateSource.ofProfile(profile);

  final String profileId;
  final String endpoint;
  final String? incarnationId;

  @override
  bool operator ==(Object other) =>
      other is _BrokerGateSource &&
      other.profileId == profileId &&
      other.endpoint == endpoint &&
      other.incarnationId == incarnationId;

  @override
  int get hashCode => Object.hash(profileId, endpoint, incarnationId);
}

/// Provider for the [BrokerGateController].
final AsyncNotifierProvider<BrokerGateController, BrokerGateState>
brokerGateControllerProvider =
    AsyncNotifierProvider<BrokerGateController, BrokerGateState>(
      BrokerGateController.new,
    );
