import 'dart:async';

import 'package:cosyncing_client/src/features/broker_profiles/model/broker_credential.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/controller/broker_gate_controller.dart';
import 'package:cosyncing_client/src/features/connection/controller/broker_route_coordinator.dart';
import 'package:cosyncing_client/src/features/connection/data/active_broker_profile_store.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_route_store.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_source_migration.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_gate_state.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_route_context.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_routes.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/updates/controller/updates_controller.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Keeps one saved server per server.
final savedServerGroupingProvider = Provider<SavedServerGrouping>(
  SavedServerGrouping.new,
);

/// Groups what earlier installs and pairings left behind, once per launch.
final savedServerGroupingRuntimeProvider = Provider<void>((ref) {
  unawaited(ref.read(savedServerGroupingProvider).run());
});

typedef _Saved = ({BrokerProfile profile, BrokerRouteServer server});

enum _Access {
  /// The server accepts this credential.
  accepted,

  /// The server refuses it, or it belongs to a server no longer there.
  refused,

  /// No answer, or not safe to ask. Nothing may be decided from this.
  unknown,
}

/// Joins saved servers that are one server.
///
/// Pairing a device again issues a new credential, not a new server, and the
/// installer pairs on every run. Two rules hold:
///
/// - a direct address belongs to one saved server;
/// - saved servers pinned to one identity key become one, with all their
///   addresses, once each has signed for that key and one of them does so now.
///
/// Local data moves with the profile (see `BrokerProfileMerge`). Access does
/// not mix: one credential survives, and only after the server accepted it.
/// Whatever cannot be decided now is left as it was for the next run.
final class SavedServerGrouping {
  /// Creates the grouping over the app's providers.
  SavedServerGrouping(this._ref);

  final Ref _ref;
  Future<void> _tail = Future<void>.value();

  BrokerRouteCoordinator get _coordinator =>
      _ref.read(brokerRouteCoordinatorProvider);

  BrokerRouteStore get _routes => _ref.read(brokerRouteStoreProvider);

  /// Groups the saved servers. Never throws, and runs one at a time.
  ///
  /// Completes when no address is saved twice. Joining different addresses
  /// goes on after that, because it may wait for a server that is away.
  ///
  /// [paired] is the server this device just paired with. Its broker signed
  /// for its key a moment ago. Only then are the other saved servers without a
  /// key asked, without a credential, whether they are the same one.
  Future<void> run({BrokerProfile? paired}) {
    final sameAddress = _tail
        .then((_) => _joinSameAddress(paired))
        .catchError((Object _) {});
    _tail = sameAddress
        .then((_) => _joinSameServer(everyServer: paired != null))
        .catchError((Object _) {});
    return sameAddress;
  }

  Future<List<_Saved>> _load() async {
    final profiles = [
      for (final profile
          in await _ref.read(brokerProfileRepositoryProvider).getAll())
        if (profile.incarnationId != null) profile,
    ];
    if (profiles.length < 2) return const [];
    final saved = <_Saved>[];
    for (final profile in profiles) {
      try {
        saved.add((profile: profile, server: await _routes.ensure(profile)));
      } on Object {
        // One unreadable server must not keep the others apart.
      }
    }
    return saved;
  }

  static Iterable<BrokerAddress> _direct(_Saved saved) => saved.server.addresses
      .where((address) => address.enabled && address.proxyId == null);

  static bool _holds(_Saved saved, String origin) =>
      _direct(saved).any((address) => address.origin.origin == origin);

  /// Where [saved] may show which server it is. A server that was never
  /// verified has only its original address. A fixed choice goes on applying
  /// after a join, so no other address can stand in for it.
  static Set<String> _places(_Saved saved) {
    final server = saved.server;
    return {
      for (final address in _direct(saved))
        if ((server.principalId != null ||
                address.origin.origin == server.legacyOrigin.origin) &&
            (server.mode == BrokerRouteMode.automatic ||
                address.id == server.fixedRouteId))
          address.origin.origin,
    };
  }

  /// Whether an address [saved] can choose by itself signed for [key] before.
  static bool _verifiedBefore(_Saved saved, String key) =>
      saved.server.principalId != null &&
      saved.server.mode == BrokerRouteMode.automatic &&
      _direct(saved).any((address) => address.verifiedIdentity == key);

  /// Owner access first, then the newest pairing ([paired] when it is one of
  /// them, as saved times are whole seconds), then none.
  static List<_Saved> _byAccess(List<_Saved> group, BrokerProfile? paired) {
    int rank(_Saved saved) {
      final key = saved.profile.credentialKey;
      if (key == null) return 2;
      return brokerCredentialKindForKey(key) == BrokerCredentialKind.peerToken
          ? 1
          : 0;
    }

    return [...group]..sort((a, b) {
      final byRank = rank(a).compareTo(rank(b));
      if (byRank != 0) return byRank;
      if (a.profile.id == paired?.id) return -1;
      if (b.profile.id == paired?.id) return 1;
      final byAge = b.profile.createdAt.compareTo(a.profile.createdAt);
      return byAge != 0 ? byAge : a.profile.id.compareTo(b.profile.id);
    });
  }

  Future<String?> _identify(String origin) async {
    try {
      return await _coordinator.identify(Uri.parse(origin));
    } on Object {
      // Older servers, and addresses a server does not advertise, prove
      // nothing. That is not evidence of a different server.
      return null;
    }
  }

  /// Asks whether [saved]'s own credential works at [origin], where [key] just
  /// signed (null when nothing did).
  Future<_Access> _access(_Saved saved, String origin, String? key) async {
    final server = saved.server;
    final pinned = server.identityPublicKey;
    if (pinned != null && key != null && pinned != key) return _Access.refused;
    // A server that was never verified already sends its credential to its one
    // original address. Anything else needs a fresh proof of its pinned key.
    final trusted =
        server.principalId == null && server.legacyOrigin.origin == origin;
    if (!trusted && (key == null || pinned != key)) return _Access.unknown;
    final credentialKey = saved.profile.credentialKey;
    String? credential;
    if (credentialKey != null) {
      try {
        credential = await _ref
            .read(credentialStoreProvider)
            .readBrokerToken(credentialKey);
      } on Object {
        return _Access.unknown;
      }
      if (credential == null || credential.trim().isEmpty) {
        return _Access.refused;
      }
    }
    final answer = await _ref
        .read(brokerAuthProbeProvider)
        .probe(
          baseUrl: Uri.parse(origin),
          credential: credential,
          credentialKind: credentialKey == null
              ? BrokerCredentialKind.sharedToken
              : brokerCredentialKindForKey(credentialKey),
        );
    return switch (answer.status) {
      BrokerGateStatus.connected => _Access.accepted,
      BrokerGateStatus.unauthorized => _Access.refused,
      _ => _Access.unknown,
    };
  }

  /// The best access the server accepts. Null when a better one could not be
  /// judged, so it is never given up on a guess. When all are refused there is
  /// nothing to lose, and the first stands for the server.
  Future<_Saved?> _survivor(
    List<_Saved> group,
    Future<_Access> Function(_Saved) access, {
    BrokerProfile? paired,
  }) async {
    final ordered = _byAccess(group, paired);
    for (final saved in ordered) {
      switch (await access(saved)) {
        case _Access.accepted:
          return saved;
        case _Access.unknown:
          return null;
        case _Access.refused:
      }
    }
    return ordered.first;
  }

  Future<void> _joinSameAddress(BrokerProfile? paired) async {
    // The active server is part of the decision, so let startup restore it.
    if (_ref.exists(activeBrokerProfileHydrationProvider)) {
      await _ref.read(activeBrokerProfileHydrationProvider.future);
    }
    final seen = <String>{};
    for (;;) {
      final saved = await _load();
      final origin = saved
          .expand(_direct)
          .map((address) => address.origin.origin)
          .where(
            (origin) =>
                !seen.contains(origin) &&
                saved.where((s) => _holds(s, origin)).length > 1,
          )
          .firstOrNull;
      if (origin == null) return;
      seen.add(origin);
      try {
        await _joinAt(
          origin,
          [
            for (final s in saved)
              if (_holds(s, origin)) s,
          ],
          paired,
        );
      } on Object {
        // Changed underneath or not storable now. Other addresses go on.
      }
    }
  }

  Future<void> _joinAt(
    String origin,
    List<_Saved> group,
    BrokerProfile? paired,
  ) async {
    final pins = {for (final s in group) s.server.identityPublicKey};
    final just = group.where((s) => s.profile.id == paired?.id).firstOrNull;
    final key =
        just?.server.identityPublicKey ??
        (pins.length > 1 || group.any((s) => s.server.principalId != null)
            ? await _identify(origin)
            : null);
    bool replaced(_Saved s) =>
        key != null &&
        s.server.identityPublicKey != null &&
        s.server.identityPublicKey != key;
    final present = [
      for (final s in group)
        if (!replaced(s)) s,
    ];
    final survivor = await _survivor(
      present.isEmpty ? group : present,
      (s) => _access(s, origin, key),
      paired: paired,
    );
    if (survivor == null) return;
    final pinned = survivor.server.identityPublicKey;
    final joined = <_Saved>[];
    final superseded = <_Saved>[];
    for (final other in group) {
      if (other == survivor) continue;
      final otherPin = other.server.identityPublicKey;
      if (replaced(other)) {
        superseded.add(other);
      } else if (otherPin == null || pinned == null || otherPin == pinned) {
        joined.add(other);
      } else if (await _access(other, origin, key) == _Access.refused) {
        superseded.add(other);
      }
    }
    // The survivor may use further verified addresses, or a key it did not
    // have, only once its own access is verified against that key.
    final needed = joined.any(
      (s) =>
          s.server.principalId != null &&
          s.server.addresses.any(
            (a) =>
                a.enabled && (a.proxyId != null || a.origin.origin != origin),
          ),
    );
    final useful = pinned == null && key != null && pins.contains(key);
    await _commit(
      survivor: survivor,
      joined: joined,
      superseded: superseded,
      origin: origin,
      verifyAs: survivor.server.principalId == null && (needed || useful)
          ? key ?? pinned
          : null,
      mustVerify: needed && survivor.server.principalId == null,
      provenOrigins: {if (key != null) origin},
    );
  }

  Future<void> _joinSameServer({required bool everyServer}) async {
    final saved = await _load();
    final groups = <String, List<_Saved>>{};
    for (final s in saved) {
      if (s.server.identityPublicKey case final key?) {
        (groups[key] ??= []).add(s);
      }
    }
    if (groups.isEmpty) return;
    final proofs = <String, Future<String?>>{};
    Future<String?> proof(String origin) =>
        proofs[origin] ??= _identify(origin);
    final activeId = _ref.read(activeBrokerProfileProvider)?.id;
    await Future.wait([
      for (final s in saved)
        if (s.server.identityPublicKey == null &&
            (everyServer || s.profile.id == activeId) &&
            _holds(s, s.server.legacyOrigin.origin))
          proof(s.server.legacyOrigin.origin).then((key) {
            groups[key]?.add(s);
          }),
    ]);
    for (final MapEntry(:key, value: group) in groups.entries) {
      if (group.length < 2) continue;
      final at = <String, String>{};
      await Future.wait([
        for (final s in group)
          () async {
            for (final origin in _places(s)) {
              if (await proof(origin) == key) {
                at[s.profile.id] = origin;
                return;
              }
            }
          }(),
      ]);
      if (at.isEmpty) continue;
      // An address verified earlier counts while it is away: a new address is
      // often added because the old one does not work here. One that never
      // signed for the key would stop working once it had to, so its server
      // stays separate.
      final same = [
        for (final s in group)
          if (at.containsKey(s.profile.id) || _verifiedBefore(s, key)) s,
      ];
      if (same.length < 2) continue;
      String proven(_Saved s) => at[s.profile.id] ?? at.values.first;
      try {
        final survivor = await _survivor(
          same,
          (s) => _access(s, proven(s), key),
        );
        if (survivor == null) continue;
        final unverified = survivor.server.principalId == null;
        await _commit(
          survivor: survivor,
          joined: [
            for (final s in same)
              if (s != survivor) s,
          ],
          superseded: const [],
          origin: proven(survivor),
          verifyAs: unverified ? key : null,
          mustVerify: unverified,
          provenOrigins: at.values.toSet(),
        );
      } on Object {
        // Changed underneath or not storable now. Other servers go on.
      }
    }
  }

  /// Publishes one decision under the profile mutation gate.
  Future<void> _commit({
    required _Saved survivor,
    required List<_Saved> joined,
    required List<_Saved> superseded,
    required String origin,
    required String? verifyAs,
    required bool mustVerify,
    required Set<String> provenOrigins,
  }) async {
    // Another server took this address, but not this server's other ones.
    final released = [
      for (final s in superseded)
        if (s.server.sourceIdentity != null &&
            s.server.addresses.any(
              (a) => a.proxyId != null || a.origin.origin != origin,
            ))
          s,
    ];
    final absorbed = [
      ...joined,
      for (final s in superseded)
        if (!released.contains(s)) s,
    ];
    final group = [survivor, ...absorbed, ...released];
    if (group.length < 2) return;
    // The address view edits exactly these records.
    if (group.any((s) => _coordinator.isVisible(s.profile))) return;
    if (mustVerify && verifyAs == null) return;
    BrokerRouteServer? proof;
    if (verifyAs != null) {
      try {
        proof = await _verify(survivor, origin, verifyAs);
      } on Object {
        if (mustVerify) rethrow;
      }
    }
    final verified = proof;
    bool isActive(_Saved s) =>
        s.profile.id == _ref.read(activeBrokerProfileProvider)?.id;
    if (group.any(isActive)) {
      await _ref
          .read(openSessionsControllerProvider.notifier)
          .flushDraftsForUpdate();
    }
    await _ref.read(brokerProfileMutationGateProvider).runExclusive(() async {
      final repository = _ref.read(brokerProfileRepositoryProvider);
      for (final s in group) {
        final current = await repository.getById(s.profile.id);
        if (current?.incarnationId != s.profile.incarnationId ||
            current?.credentialKey != s.profile.credentialKey ||
            current?.baseUri != s.profile.baseUri ||
            current?.sourceIdentity != s.profile.sourceIdentity) {
          throw const BrokerRouteException('CONFIGURATION_CHANGED');
        }
      }
      final touchesActive = group.any(isActive);
      try {
        for (final s in group) {
          _coordinator.retireProfile(s.profile);
        }
        // Named first: once a row is gone, so is the name chosen for it.
        var kept = await repository.save(
          survivor.profile.copyWith(displayName: _name(survivor, absorbed)),
        );
        if (verified != null) {
          final latest = await _routes.read(kept.id, kept.incarnationId!);
          kept = await BrokerSourceMigration(
            _ref.read(appDatabaseProvider),
            _routes,
            _ref.read(credentialStoreProvider),
          ).bind(kept, verified.copyWith(generation: latest?.generation));
        }
        for (final other in released) {
          await _routes.releaseAddress(other.profile, origin);
        }
        for (final other in absorbed) {
          final gone = other.profile;
          await _ref
              .read(brokerProfileMergeProvider)
              .merge(
                survivor: kept,
                removed: gone,
                survivorRoutes: (await _routes.read(
                  kept.id,
                  kept.incarnationId!,
                ))!,
                removedRoutes: (await _routes.read(
                  gone.id,
                  gone.incarnationId!,
                ))!,
                chosenRouteByOrigin: const {},
                sameServer: true,
                keepAddresses: joined.contains(other),
                provenOrigins: provenOrigins,
              );
        }
      } finally {
        await _publish(touchesActive: touchesActive);
      }
    });
  }

  /// Shows what is stored now, whether or not the whole group was joined.
  Future<void> _publish({required bool touchesActive}) async {
    if (touchesActive) {
      final id = await _ref
          .read(activeBrokerProfileStoreProvider)
          .getActiveProfileId();
      final stored = id == null
          ? null
          : await _ref.read(brokerProfileRepositoryProvider).getById(id);
      if (stored != null) {
        _ref.read(activeBrokerProfileProvider.notifier).state = stored;
      }
      _ref.invalidate(brokerClientProvider);
    }
    _ref
      ..invalidate(brokerProfileListProvider)
      ..invalidate(updatesControllerProvider);
  }

  /// Learns the account behind [saved]'s own credential at its own address,
  /// which must sign for [key].
  Future<BrokerRouteServer> _verify(
    _Saved saved,
    String origin,
    String key,
  ) async {
    final address = _direct(
      saved,
    ).firstWhere((address) => address.origin.origin == origin);
    final proof = await _coordinator.testAddress(
      saved.profile,
      address,
      approvedIdentity: key,
    );
    return saved.server.copyWith(
      identityPublicKey: proof.identityPublicKey,
      principalId: proof.principalId,
      credentialReference: saved.profile.credentialKey,
      addresses: [
        for (final existing in saved.server.addresses)
          existing.id == address.id
              ? existing.copyWith(verifiedIdentity: proof.identityPublicKey)
              : existing,
      ],
    );
  }

  /// Older pairings were named after a label the server draws at random.
  static final _generated = RegExp(r'^broker_[A-Za-z0-9_-]{12,}$');

  static String _name(_Saved survivor, List<_Saved> others) {
    bool chosen(_Saved s) =>
        !_generated.hasMatch(s.profile.displayName) &&
        s.profile.displayName != s.profile.baseUri.host;
    if (chosen(survivor)) return survivor.profile.displayName;
    DateTime used(_Saved s) => s.profile.lastUsedAt ?? s.profile.createdAt;
    final named = others.where(chosen).toList()
      ..sort((a, b) => used(b).compareTo(used(a)));
    return named.firstOrNull?.profile.displayName ??
        survivor.profile.baseUri.host;
  }
}
