import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/broker_profiles/data/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/usage/model/combined_usage.dart';
import 'package:cosyncing_client/src/features/usage/model/usage_period.dart';

String? _canonicalZone(String? zone) => switch (zone) {
  'UTC' || 'Etc/UTC' || 'GMT' || 'Etc/GMT' => 'UTC',
  _ => zone,
};

/// How often to ask again. The broker caches a window for this long.
const serverReportRefresh = Duration(minutes: 5);

/// How long a reading counts. The extra minute lets a replacement arrive, and
/// covers a small clock difference with a broker that does not say when it
/// answered.
const serverReportLifetime = Duration(minutes: 6);

/// Reason displayed beside the server's reading.
enum UsageParticipation {
  /// No answer yet.
  loading,

  /// Included in all headline totals.
  included,

  /// Connection could not be established.
  unreachable,

  /// No usable reading was returned.
  unavailable,

  /// The broker needs a newer Tokdash.
  unsupported,

  /// At least one tool failed.
  partial,

  /// Report is outside the freshness budget.
  expired,

  /// The report covers another date.
  differentDay,

  /// Another access context already contributed this machine's usage.
  duplicate,
}

/// A server row and its independent, inspectable reading.
///
/// `sameDay` is whether its day is known to start and end with the device's.
typedef ServerUsageRow = ({
  BrokerProfile profile,
  UsageReport? report,
  UsageParticipation status,
  int? cachedAt,
  bool sameDay,
});

/// Hours that can be stacked, and the servers left out of them.
///
/// `zone` names the hours when they are not the device's own.
typedef ServerUsageHours = ({
  List<({ServerUsageRow row, List<double> hours})> series,
  List<ServerUsageRow> others,
  String? zone,
});

/// Sum over one common reporting set. A null result means no participants.
typedef ServerUsageTotals = ({
  double tokens,
  double cost,
  int requests,
  double? agentMs,
});

/// One comparison for a single date, in stable server order.
final class MultiServerUsage {
  /// Classifies each source before adding unrounded readings.
  ///
  /// Each server contributes its own day of that date. Requiring the same
  /// instants would leave out every server in another time zone.
  factory MultiServerUsage({
    required List<BrokerProfile> profiles,
    required ServerReads<UsageReportResponse> reads,
    required UsageWindow window,
    required String? zone,
    required DateTime now,
  }) {
    final rows = <ServerUsageRow>[];
    final counted = <String>{};
    final logical = <String>{};
    var tokens = 0.0;
    var cost = 0.0;
    var requests = 0;
    double? agentMs = 0;
    for (final profile in profiles) {
      final source = RosterSource.ofProfile(profile);
      final read = reads[source];
      final report = read?.value?.report;
      final cachedAt = read?.value?.cachedAt;
      final age = cachedAt == null
          ? null
          : Duration(milliseconds: now.millisecondsSinceEpoch - cachedAt);
      // Group only verified public keys. Each principal still needs its own
      // authenticated read. Never infer common ownership from display names.
      final identity = profile.sourceIdentity?.split(':');
      final machine =
          identity != null &&
              identity.length >= 3 &&
              identity.first == 'server' &&
              identity[1].isNotEmpty
          ? 'verified:${identity[1]}'
          : 'profile:${source.storageKey}';
      logical.add(machine);
      final UsageParticipation status;
      if (read == null) {
        status = UsageParticipation.loading;
      } else if (!read.reached) {
        status = UsageParticipation.unreachable;
      } else if (report == null) {
        status = UsageParticipation.unavailable;
      } else if (report.needsTokdashUpgrade) {
        status = UsageParticipation.unsupported;
      } else if (!report.range.recognized ||
          report.range.from != window.from ||
          report.range.to != window.to) {
        status = UsageParticipation.differentDay;
      } else if (age == null ||
          age >= serverReportLifetime ||
          age < const Duration(minutes: -1)) {
        status = UsageParticipation.expired;
      } else if (report.isPartial) {
        status = UsageParticipation.partial;
      } else if (report.coverage?.isEmpty ?? true) {
        status = UsageParticipation.unavailable;
      } else if (counted.contains(machine) ||
          rows.any(
            (row) =>
                row.status == UsageParticipation.included &&
                isSameUsageSource(row.report!, report, oneDay: true),
          )) {
        status = UsageParticipation.duplicate;
      } else {
        status = UsageParticipation.included;
        counted.add(machine);
        tokens += report.totals.tokens;
        cost += report.totals.cost;
        requests += report.totals.requests;
        final ms = report.activeTime?.activeMsSum;
        agentMs = agentMs == null || ms == null ? null : agentMs + ms;
      }
      rows.add((
        profile: profile,
        report: report,
        status: status,
        cachedAt: cachedAt,
        sameDay: report != null && _sameDay(report, window, zone),
      ));
    }
    return MultiServerUsage._(
      rows,
      logical.length,
      counted.isEmpty
          ? null
          : (tokens: tokens, cost: cost, requests: requests, agentMs: agentMs),
    );
  }

  const MultiServerUsage._(this.rows, this.serverCount, this.totals);

  /// Whether the report covers the same day as this device. Instants settle
  /// it. The zone name is a fallback for older brokers.
  static bool _sameDay(UsageReport report, UsageWindow window, String? zone) {
    final start = report.dayStart;
    final end = report.dayEnd;
    if (start != null && end != null) {
      final day = DateTime.parse(window.from);
      return start == day.millisecondsSinceEpoch &&
          end ==
              DateTime(day.year, day.month, day.day + 1).millisecondsSinceEpoch;
    }
    return zone != null &&
        zone.isNotEmpty &&
        _canonicalZone(report.timezone) == _canonicalZone(zone);
  }

  /// All saved access contexts, including excluded reports.
  final List<ServerUsageRow> rows;

  /// Number of distinct servers requested.
  final int serverCount;

  /// Headline values, or null until at least one complete reading arrives.
  final ServerUsageTotals? totals;

  /// Contributors in the same order used for the chart.
  Iterable<ServerUsageRow> get included =>
      rows.where((row) => row.status == UsageParticipation.included);

  /// Whether one time zone describes every contributor's day.
  bool get aligned => included.every((row) => row.sameDay);

  /// The hours of the servers that share one day.
  ///
  /// Only the same hours can be stacked, so a server in another time zone
  /// stays out of them and is named instead. When no server shares the
  /// device's day but they all share another one, that day is drawn.
  ServerUsageHours get hourly {
    final rows = included.toList();
    var day = rows.where((row) => row.sameDay).toList();
    String? zone;
    if (day.isEmpty && rows.isNotEmpty) {
      final zones = {
        for (final row in rows) _canonicalZone(row.report?.timezone),
      };
      if (zones.length == 1 && zones.single != null) {
        day = rows;
        zone = rows.first.report?.timezone;
      }
    }
    final series = <({ServerUsageRow row, List<double> hours})>[];
    for (final row in day) {
      if (_hoursOf(row.report) case final hours?) {
        series.add((row: row, hours: hours));
      }
    }
    return (
      series: series,
      others: [
        for (final row in rows)
          if (row.report!.totals.tokens > 0 &&
              !series.any((entry) => identical(entry.row, row)))
            row,
      ],
      zone: zone,
    );
  }

  /// All 24 hours, or null: a missing hour is unknown, never zero.
  static List<double>? _hoursOf(UsageReport? report) {
    final buckets = report?.hourly?.buckets;
    if (buckets == null || buckets.length != 24) return null;
    final hours = {for (final bucket in buckets) bucket.hour: bucket.tokens};
    if (hours.length != 24 ||
        hours.keys.any((h) => h < 0 || h >= 24) ||
        hours.values.any((value) => value < 0 || !value.isFinite)) {
      return null;
    }
    return List.generate(24, (i) => hours[i]!);
  }
}
