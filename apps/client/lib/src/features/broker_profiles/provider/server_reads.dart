import 'dart:async';

import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Release this batch on suspension, even when Flutter stops rendering frames.
/// A watch that survives suspension starts a fresh batch on resume.
bool watchServerReadVisibility(Ref ref) {
  bool visible(AppLifecycleState? state) =>
      state == null ||
      state == AppLifecycleState.resumed ||
      state == AppLifecycleState.inactive;
  final current = visible(WidgetsBinding.instance.lifecycleState);
  final listener = AppLifecycleListener(
    onStateChange: (state) {
      if (visible(state) != current) ref.invalidateSelf();
    },
  );
  ref.onDispose(listener.dispose);
  return current;
}

/// Stable order for comparison, independent of most-recent activation.
final savedServersProvider = Provider<List<BrokerProfile>>((ref) {
  final list = ref.watch(brokerProfileListProvider);
  if (list.isLoading || list.hasError) return const [];
  return [...list.requireValue]..sort((a, b) {
    final byDate = a.createdAt.compareTo(b.createdAt);
    return byDate == 0 ? a.id.compareTo(b.id) : byDate;
  });
});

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
