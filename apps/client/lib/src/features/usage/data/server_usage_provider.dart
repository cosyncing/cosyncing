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

/// The named time zone and today's readings from a single refresh.
typedef ServerUsageSnapshot = ({MultiServerUsage usage, String? zone});

/// One visible Overview, refreshed at midnight and at the earliest expiry.
/// All results from an older generation are discarded together.
final AutoDisposeStreamProviderFamily<ServerUsageSnapshot, bool>
serverUsageProvider = StreamProvider.autoDispose
    .family<ServerUsageSnapshot, bool>((ref, all) {
      if (!watchServerReadVisibility(ref)) return const Stream.empty();
      final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
      final profiles = ref
          .watch(savedServersProvider)
          .where((p) => all || RosterSource.ofProfile(p) == active)
          .toList();
      final clock = ref.watch(usageNowProvider);
      final now = clock();
      final window = resolveUsageWindow(UsagePeriod.today, now);
      final resolveZone = ref.watch(deviceTimeZoneResolverProvider);
      final zone = _deviceZone(resolveZone);
      final reads = readServers<UsageReportResponse>(
        ref,
        profiles,
        (client) => client.getTokdashReport(
          from: window.from,
          to: window.to,
        ),
        // The broker allows a full minute for a cold Tokdash scan.
        timeout: const Duration(seconds: 65),
      );
      var disposed = false;
      final midnight = DateTime(now.year, now.month, now.day + 1);
      var deadline = now.add(serverReportLifetime);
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
        final usage = MultiServerUsage(
          profiles: profiles,
          reads: results,
          window: window,
          zone: local,
          now: at,
        );
        for (final row in usage.included) {
          final expires = DateTime.fromMillisecondsSinceEpoch(
            row.cachedAt!,
          ).add(serverReportLifetime);
          if (expires.isBefore(deadline)) deadline = expires;
        }
        if (!disposed) arm();
        return (usage: usage, zone: local);
      });
    });
