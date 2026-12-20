import 'dart:convert';

import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/controller/broker_route_coordinator.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_routes.dart';

/// The first key of an address-only connection needs the same review as
/// testing its original address in Servers. Pairing has already pinned a key.
typedef ApproveServerIdentity =
    Future<bool> Function(Uri original, Uri proposed, String publicKey);

/// A verified proposal. Publication rechecks the profile and rebases `routes`
/// from `base`, the record the proofs were checked against, onto the current
/// record (see [rebaseAddressMatch]).
typedef AddressMatch = ({
  BrokerProfile profile,
  BrokerRouteServer base,
  BrokerRouteServer routes,
  bool added,
});

/// The verified proposal on [latest], or null when [latest] changed in a way
/// a route commit cannot. A commit (first connection, failover, a faster
/// address) only records the working address and advances the generation, and
/// it may land while the new address is being proved. Any other change
/// (identity, account, credential, mode or the address list) abandons the
/// proposal: its proofs were made against the match's `base` record only.
BrokerRouteServer? rebaseAddressMatch(
  AddressMatch match,
  BrokerRouteServer latest,
) {
  String settled(BrokerRouteServer server) => jsonEncode(
    server
        .copyWith(
          lastSuccessfulRouteId: latest.lastSuccessfulRouteId,
          generation: 0,
        )
        .toJson(),
  );
  if (settled(match.base) != settled(latest)) return null;
  return match.routes.copyWith(
    lastSuccessfulRouteId: latest.lastSuccessfulRouteId,
    generation: latest.generation,
  );
}

/// Find an existing route, or safely extend one saved server. Only the typed
/// destination and, for first trust, the selected server are contacted.
Future<AddressMatch?> matchBrokerAddress({
  required Uri origin,
  required List<BrokerProfile> profiles,
  required Map<String, BrokerRouteServer> servers,
  required String? activeId,
  required BrokerRouteCoordinator coordinator,
  required bool Function() current,
  ApproveServerIdentity? approve,
}) async {
  final saved = profiles
      .where(
        (p) =>
            p.incarnationId != null &&
            servers[p.id]?.incarnation == p.incarnationId,
      )
      .toList();
  if (saved.isEmpty) return null;
  BrokerProfile? uniqueOrSelected(List<BrokerProfile> matches) =>
      matches.where((p) => p.id == activeId).firstOrNull ??
      (matches.length == 1 ? matches.single : null);

  final known = saved
      .where(
        (p) => servers[p.id]!.addresses.any(
          (a) => a.origin.origin == origin.origin,
        ),
      )
      .toList();
  if (known.isNotEmpty) {
    final profile = uniqueOrSelected(known);
    if (profile == null) return null;
    final server = servers[profile.id]!;
    if (server.sourceIdentity == null ||
        !server.addresses.any(
          (a) =>
              a.origin.origin == origin.origin &&
              a.verifiedIdentity == server.identityPublicKey,
        )) {
      return null;
    }
    return (profile: profile, base: server, routes: server, added: false);
  }

  final selected = saved.where((p) => p.id == activeId).firstOrNull;
  final reviewOriginal =
      approve != null &&
      selected != null &&
      servers[selected.id]!.identityPublicKey == null;
  if (!reviewOriginal &&
      !saved.any((p) => servers[p.id]!.identityPublicKey != null)) {
    return null;
  }
  final key = await coordinator.identify(origin);
  if (!current()) return null;
  final matching = saved
      .where((p) => servers[p.id]!.identityPublicKey == key)
      .toList();
  final profile = matching.isEmpty && reviewOriginal
      ? selected
      : uniqueOrSelected(matching);
  if (profile == null) return null;
  final server = servers[profile.id]!;
  final original = server.addresses
      .where(
        (a) =>
            a.legacyTrusted &&
            a.enabled &&
            a.origin.origin == profile.baseUri.origin,
      )
      .firstOrNull;
  if (server.identityPublicKey == null) {
    if (approve == null ||
        original == null ||
        original.proxyId != null ||
        await coordinator.identify(original.origin) != key ||
        !current() ||
        !await approve(original.origin, origin, key) ||
        !current()) {
      return null;
    }
  }
  // An unbound original must prove which principal owns the local data.
  // Never infer that two different pairings can share a session source.
  var principal = server.principalId;
  if (principal == null) {
    if (original == null) return null;
    final proof = await coordinator.testAddress(
      profile,
      original,
      approvedIdentity: key,
    );
    if (!current() || proof.identityPublicKey != key) return null;
    principal = proof.principalId;
  }
  final address = BrokerAddress(
    id: newConnectionId(),
    origin: origin,
    label: origin.host,
    order: server.addresses.length,
  );
  final ready = await coordinator.testAddress(
    profile,
    address,
    approvedIdentity: key,
  );
  if (!current() ||
      ready.identityPublicKey != key ||
      ready.principalId != principal) {
    return null;
  }
  final routes = server.copyWith(
    identityPublicKey: key,
    principalId: principal,
    credentialReference: profile.credentialKey,
    addresses: [
      for (final existing in server.addresses)
        if (server.principalId == null && existing.id == original?.id)
          existing.copyWith(verifiedIdentity: key)
        else
          existing,
      address.copyWith(verifiedIdentity: key),
    ],
  );
  return (profile: profile, base: server, routes: routes, added: true);
}
