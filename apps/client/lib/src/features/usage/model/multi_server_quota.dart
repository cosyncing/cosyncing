import 'dart:math' as math;

import 'package:broker_contract/broker_contract.dart';

/// One server's snapshot and the providers chosen on that server.
typedef ServerQuota = ({
  String name,
  TokdashQuotaData data,
  List<String> selected,
});

/// The newest reading of an account and the servers that share it.
typedef QuotaCard = ({
  String id,
  TokdashQuotaProvider provider,
  List<TokdashQuotaBucket> buckets,
  List<String> servers,
});

typedef _Reading = ({
  String server,
  String id,
  String account,
  TokdashQuotaProvider provider,
  List<TokdashQuotaBucket> buckets,
  num updated,
});

bool _sameAccount(_Reading a, _Reading b) {
  if (a.id != b.id || a.provider.provider != b.provider.provider) return false;
  if (a.account.trim().isNotEmpty &&
      a.account.trim() != 'default' &&
      a.account == b.account) {
    return true;
  }
  var matched = false;
  for (final left in a.buckets) {
    final reset = left.resetsAt;
    if (left.bucket.isEmpty || reset == null || reset <= 0) continue;
    for (final right in b.buckets) {
      final other = right.resetsAt;
      if (left.bucket != right.bucket || other == null || other <= 0) continue;
      if ((reset - other).abs() > Duration.millisecondsPerMinute) return false;
      matched = true;
    }
  }
  return matched;
}

Iterable<_Reading> _readings(ServerQuota server) sync* {
  for (final id in server.selected) {
    final provider =
        server.data.providers[id] ?? TokdashQuotaProvider.empty(provider: id);
    final accounts = <String, List<TokdashQuotaBucket>>{};
    for (final bucket in provider.buckets) {
      (accounts[bucket.account] ??= []).add(bucket);
    }
    // A chosen provider with no windows still has a status to show.
    if (accounts.isEmpty) accounts[''] = [];
    for (final account in accounts.entries) {
      final captured = account.value.fold<num>(
        0,
        (latest, bucket) => math.max(latest, bucket.capturedAt),
      );
      yield (
        server: server.name,
        id: id,
        account: account.key,
        provider: provider,
        buckets: account.value,
        // A provider that fails keeps old numbers and a recent attempt. The
        // newest reading is the one captured last.
        updated: captured > 0
            ? captured
            : provider.updatedAt ?? server.data.timestamp,
      );
    }
  }
}

/// Compare raw windows before display pooling. A chain of close reset times
/// need not agree end to end, so each reading must match the whole group.
List<QuotaCard> mergeServerQuotas(Iterable<ServerQuota> servers) {
  final groups = <List<_Reading>>[];
  for (final reading in servers.expand(_readings)) {
    final group = groups
        .where((group) => group.every((other) => _sameAccount(other, reading)))
        .firstOrNull;
    if (group == null) {
      groups.add([reading]);
    } else {
      group.add(reading);
    }
  }
  final cards = groups.map((group) {
    final newest = group.reduce((a, b) => b.updated > a.updated ? b : a);
    return (
      id: newest.id,
      provider: newest.provider,
      buckets: newest.buckets,
      servers: [for (final reading in group) reading.server],
    );
  }).toList();
  // Accounts of one provider follow each other, in order of first appearance.
  return [
    for (final id in {for (final card in cards) card.id})
      ...cards.where((card) => card.id == id),
  ];
}
