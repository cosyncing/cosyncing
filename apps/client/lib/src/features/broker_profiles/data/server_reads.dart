import 'dart:async';

import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// A completed read. A response error differs from a host we couldn't reach.
typedef ServerRead<T> = ({T? value, bool reached});

/// Each consumer owns one refresh generation. Entries are absent until done.
typedef ServerReads<T> = Map<RosterSource, ServerRead<T>>;

/// Reads a bounded batch without changing the active connection. Every client
/// belongs to just one read and is released on timeout, refresh or disposal.
Stream<ServerReads<T>> readServers<T extends Object>(
  Ref ref,
  List<BrokerProfile> profiles,
  Future<T?> Function(BrokerClient) fetch, {
  Duration timeout = const Duration(seconds: 12),
}) {
  final create = ref.watch(brokerClientFactoryProvider);
  final store = ref.watch(brokerProfileRepositoryProvider);
  final clients = <BrokerClient>{};
  final results = <RosterSource, ServerRead<T>>{};
  final updates = StreamController<ServerReads<T>>();
  var stopped = false;
  var next = 0;
  ref.onDispose(() {
    stopped = true;
    for (final client in clients) {
      client.abortReadsAndClose();
    }
    clients.clear();
    unawaited(updates.close());
  });

  Future<void> worker() async {
    while (!stopped && next < profiles.length) {
      final profile = profiles[next++];
      final source = RosterSource.ofProfile(profile);
      BrokerClient? owned;
      var finished = false;
      Future<T?> run() async {
        // A queued request may outlive deletion or replacement in another
        // window. Check the owner before obtaining credentials.
        final saved = await store.getById(profile.id);
        bool sameOwner(BrokerProfile? current) =>
            current != null &&
            RosterSource.ofProfile(current) == source &&
            current.credentialKey == profile.credentialKey;
        if (stopped || finished) return null;
        if (saved == null || !sameOwner(saved)) {
          ref.invalidate(brokerProfileListProvider);
          return null;
        }
        final client = await create(saved);
        if (stopped || finished) {
          client.abortReadsAndClose();
          return null;
        }
        owned = client;
        clients.add(client);
        final value = await fetch(client);
        if (stopped || finished) return null;
        final current = await store.getById(profile.id);
        if (stopped || finished) return null;
        if (!sameOwner(current)) {
          ref.invalidate(brokerProfileListProvider);
          return null;
        }
        return value;
      }

      try {
        final value = await run().timeout(timeout);
        results[source] = (value: value, reached: true);
      } on BrokerException catch (error) {
        results[source] = (value: null, reached: error.statusCode != null);
      } on Object {
        results[source] = (value: null, reached: false);
      } finally {
        finished = true;
        final client = owned;
        if (client != null && clients.remove(client)) {
          client.abortReadsAndClose();
        }
      }
      if (!stopped) updates.add(Map.unmodifiable(results));
    }
  }

  updates.add(<RosterSource, ServerRead<T>>{});
  for (var i = 0; i < 3 && i < profiles.length; i++) {
    unawaited(worker());
  }
  return updates.stream;
}

/// Checks a read-only shortcut against the saved server and its recent
/// sessions. Always release the operation client, including on timeout.
Future<bool> verifyServerTarget(
  Ref ref,
  BrokerProfile target, {
  required bool Function() current,
  required ({String tool, String id})? session,
}) async {
  final repository = ref.read(brokerProfileRepositoryProvider);
  final factory = ref.read(brokerClientFactoryProvider);
  final destination = RosterSource.ofProfile(target);
  BrokerClient? owned;
  var finished = false;
  Future<bool> verify() async {
    final saved = await repository.getById(target.id);
    if (finished ||
        !current() ||
        saved == null ||
        RosterSource.ofProfile(saved) != destination ||
        saved.credentialKey != target.credentialKey) {
      return false;
    }
    final client = await factory(saved);
    if (finished) {
      client.abortReadsAndClose();
      return false;
    }
    owned = client;
    if (!current()) return false;
    final response = (await client.listSessionsConditional(
      window: '7d',
    )).response;
    return response != null &&
        (session == null ||
            response.sessions.any(
              (row) =>
                  row.tool == session.tool &&
                  row.id == session.id &&
                  !(row.appHidden ?? false),
            ));
  }

  try {
    return await verify().timeout(const Duration(seconds: 12));
  } finally {
    finished = true;
    owned?.abortReadsAndClose();
  }
}
