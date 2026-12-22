import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/broker_profiles/data/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/schedules/platform/device_time_zone.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/usage/data/usage_report_api.dart';
import 'package:cosyncing_client/src/features/usage/model/multi_server_usage.dart';
import 'package:cosyncing_client/src/features/usage/model/usage_period.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

Future<String?> _deviceZone(DeviceTimeZoneResolver resolve) async {
  try {
    return await resolve().timeout(const Duration(seconds: 3));
  } on Object {
    return null;
  }
}

/// The named time zone and today's readings. It is pending while servers
/// have yet to answer the latest refresh.
typedef ServerUsageSnapshot = ({
  MultiServerUsage usage,
  String? zone,
  bool pending,
});

/// Restates the broker's build time on this device's clock, so neither side's
/// clock setting affects the age of a reading.
UsageReportResponse _onDeviceClock(UsageReportResponse response, DateTime at) {
  final cached = response.cachedAt;
  final served = response.servedAt;
  if (cached == null || served == null || served < cached) return response;
  return UsageReportResponse(
    ok: response.ok,
    baseUrl: response.baseUrl,
    cachedAt: at.millisecondsSinceEpoch - (served - cached),
    servedAt: at.millisecondsSinceEpoch,
    servedFromCache: response.servedFromCache,
    data: response.data,
    error: response.error,
  );
}

class _HeldReads {
  String? day;
  ServerReads<UsageReportResponse> reads = const {};
}

/// Readings that stand in while a refresh waits for the same servers.
final AutoDisposeProviderFamily<_HeldReads, bool> _heldReads = Provider
    .autoDispose
    .family<_HeldReads, bool>((ref, all) => _HeldReads());

/// One visible Overview, refreshed at midnight and as readings age.
/// A server keeps its last reading for the day until it answers again.
final AutoDisposeStreamProviderFamily<ServerUsageSnapshot, bool>
serverUsageProvider = StreamProvider.autoDispose
    .family<ServerUsageSnapshot, bool>((ref, all) {
      if (!watchServerReadVisibility(ref)) return const Stream.empty();
      final held = ref.watch(_heldReads(all));
      // Comparing every server does not depend on which one is selected.
      final active = all
          ? null
          : RosterSource.of(ref.watch(activeBrokerProfileProvider));
      final profiles = ref
          .watch(savedServersProvider)
          .where((p) => all || RosterSource.ofProfile(p) == active)
          .toList();
      final clock = ref.watch(usageNowProvider);
      final now = clock();
      final window = resolveUsageWindow(UsagePeriod.today, now);
      final previous = held.day == window.from
          ? held.reads
          : const <RosterSource, ServerRead<UsageReportResponse>>{};
      held
        ..day = window.from
        ..reads = previous;
      final resolveZone = ref.watch(deviceTimeZoneResolverProvider);
      final zone = _deviceZone(resolveZone);
      final reads = readServers<UsageReportResponse>(
        ref,
        profiles,
        (client) async => _onDeviceClock(
          await client.getTokdashReport(from: window.from, to: window.to),
          clock(),
        ),
        // The broker allows a full minute for a cold Tokdash scan.
        timeout: const Duration(seconds: 65),
      );
      var disposed = false;
      final midnight = DateTime(now.year, now.month, now.day + 1);
      var deadline = now.add(serverReportRefresh);
      if (midnight.isBefore(deadline)) deadline = midnight;
      Timer? refresh;
      void arm() {
        refresh?.cancel();
        refresh = Timer(deadline.difference(clock()), ref.invalidateSelf);
      }

      arm();
      ref.onDispose(() {
        disposed = true;
        refresh?.cancel();
      });
      return reads.asyncMap((results) async {
        final local = await zone;
        final at = clock();
        final reads = {
          for (final entry in previous.entries)
            if (entry.value.value != null) entry.key: entry.value,
          ...results,
        };
        if (!disposed) held.reads = reads;
        final usage = MultiServerUsage(
          profiles: profiles,
          reads: reads,
          window: window,
          zone: local,
          now: at,
          combined: all,
        );
        for (final row in usage.included) {
          // A reading still waiting for its replacement sets no deadline.
          if (!results.containsKey(RosterSource.ofProfile(row.profile))) {
            continue;
          }
          final built = DateTime.fromMillisecondsSinceEpoch(row.cachedAt!);
          var expires = built.add(serverReportRefresh);
          // An older broker on a slower clock repeats its cached reading.
          if (!expires.isAfter(at)) expires = built.add(serverReportLifetime);
          if (expires.isBefore(deadline)) deadline = expires;
        }
        if (!disposed) arm();
        return (
          usage: usage,
          zone: local,
          pending: profiles.any(
            (p) => !results.containsKey(RosterSource.ofProfile(p)),
          ),
        );
      });
    });
