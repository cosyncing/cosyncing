/// Adds up the usage reports of several servers.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'package:broker_contract/broker_contract.dart';

/// Whether [a] and [b] are readings of the same Tokdash, as on Windows and in
/// the WSL of one computer.
///
/// What has ended is then the same in every hour or day. Only the last one can
/// differ, because each server keeps its report for some minutes. [oneDay]
/// says that both cover a single day.
bool isSameUsageSource(
  UsageReport a,
  UsageReport b, {
  required bool oneDay,
}) {
  List<(int, double, int)> hours(UsageReport report) => [
    for (final bucket in report.hourly?.buckets ?? const <Never>[])
      if (bucket.tokens > 0 || bucket.requests > 0)
        (bucket.hour, bucket.tokens, bucket.requests),
  ]..sort((x, y) => x.$1.compareTo(y.$1));
  // In a longer period every hour adds up its days, also the one still
  // running, so the days are the better witness.
  List<(int, double, int)> days(UsageReport report) => [
    for (final day in report.daily ?? const <Never>[])
      if (day.tokens > 0 || day.requests > 0)
        (
          DateTime.tryParse(day.date)?.millisecondsSinceEpoch ?? 0,
          day.tokens,
          day.requests,
        ),
  ]..sort((x, y) => x.$1.compareTo(y.$1));
  for (final read in [if (!oneDay) days, hours]) {
    final (x, y) = (read(a), read(b));
    final last = x.isEmpty || y.isEmpty
        ? 0
        : (x.last.$1 < y.last.$1 ? x.last.$1 : y.last.$1);
    final ended = [
      for (final rows in [x, y])
        [
          for (final row in rows)
            if (row.$1 < last) row,
        ].join(),
    ];
    if (ended.any((rows) => rows.isNotEmpty)) return ended.first == ended.last;
  }
  return a.totals.tokens > 0 &&
      a.totals.tokens == b.totals.tokens &&
      a.totals.requests == b.totals.requests;
}

/// One reading, and the names of all servers that gave it.
typedef UsageReading = ({List<String> names, UsageReport report});

/// [readings] with each source once. Of two readings of one source the later
/// one, which has more in it, stays.
List<UsageReading> distinctUsage(
  Iterable<UsageReading> readings, {
  required bool oneDay,
}) {
  final sources = <UsageReading>[];
  for (final reading in readings) {
    final known = sources.indexWhere(
      (source) =>
          isSameUsageSource(source.report, reading.report, oneDay: oneDay),
    );
    if (known == -1) {
      sources.add(reading);
      continue;
    }
    final source = sources[known];
    sources[known] = (
      names: [...source.names, ...reading.names],
      report: reading.report.totals.tokens > source.report.totals.tokens
          ? reading.report
          : source.report,
    );
  }
  return sources;
}

/// Several reports of one period as one. Each server counts its own hours and
/// days.
///
/// What cannot be added is left out: streaks, the cache rate, and the time in
/// which any agent worked.
UsageReport combineUsage(List<UsageReport> reports) {
  if (reports.length == 1) return reports.single;
  final totals = UsageReportTotals(
    tokens: _sum(reports.map((r) => r.totals.tokens))!,
    cost: _sum(reports.map((r) => r.totals.cost))!,
    requests: _sum(reports.map((r) => r.totals.requests))!,
    tokensIn: _sum(reports.map((r) => r.totals.tokensIn)),
    tokensOut: _sum(reports.map((r) => r.totals.tokensOut)),
    tokensCache: _sum(reports.map((r) => r.totals.tokensCache)),
  );
  final models = [
    for (final report in reports)
      // The ranking by tokens can hold the split that the one by cost lacks.
      ...{
        for (final model in report.topModelsByCost) model.name: model,
        for (final model in report.topModelsByTokens) model.name: model,
      }.values,
  ];
  final merged = [
    for (final rows in _byKey(models, (model) => model.name))
      UsageReportModel(
        name: rows.first.name,
        tokens: _sum(rows.map((r) => r.tokens))!,
        cost: _sum(rows.map((r) => r.cost))!,
        tokensIn: _sum(rows.map((r) => r.tokensIn)),
        tokensOut: _sum(rows.map((r) => r.tokensOut)),
        tokensCache: _sum(rows.map((r) => r.tokensCache)),
        requests: _sum(rows.map((r) => r.requests)),
      ),
  ];
  final daily = _daily(reports);
  final zones = {for (final report in reports) report.timezone};
  final withheld = reports.every((r) => r.projectsWithheld);
  return UsageReport(
    range: reports.first.range,
    runtime: reports.first.runtime,
    timezone: zones.length == 1 ? zones.single : null,
    totals: totals,
    comparison: _comparison(reports, totals),
    activeTime: _activeTime(reports),
    tools: [
      for (final rows in _byKey(
        reports.expand((r) => r.tools),
        (tool) => tool.tool,
      ))
        UsageReportTool(
          tool: rows.first.tool,
          label: rows.map((r) => r.label).nonNulls.firstOrNull,
          coding: rows.any((r) => r.coding),
          tokens: _sum(rows.map((r) => r.tokens))!,
          cost: _sum(rows.map((r) => r.cost))!,
          tokensIn: _sum(rows.map((r) => r.tokensIn)),
          tokensOut: _sum(rows.map((r) => r.tokensOut)),
          tokensCache: _sum(rows.map((r) => r.tokensCache)),
          requests: _sum(rows.map((r) => r.requests)),
          sessions: _sum(rows.map((r) => r.sessions)),
          activeMs: _sum(rows.map((r) => r.activeMs)),
        ),
    ]..sort((a, b) => b.tokens.compareTo(a.tokens)),
    topModelsByTokens: [...merged]
      ..sort((a, b) => b.tokens.compareTo(a.tokens)),
    topModelsByCost: [...merged]..sort((a, b) => b.cost.compareTo(a.cost)),
    hourly: _hourly(reports),
    weekday: _weekday(reports),
    daily: daily,
    firsts: _firsts(daily),
    streaks: daily == null
        ? null
        : UsageReportStreaks(
            activeDays: daily.where((day) => day.tokens > 0).length,
            totalDays: reports
                .map((r) => r.streaks?.totalDays ?? r.range.days)
                .nonNulls
                .fold<int?>(null, (a, b) => a == null || b > a ? b : a),
          ),
    projects: _projects(reports),
    projectsUnavailable: withheld ? reports.first.projectsUnavailable : null,
    insightsUnavailable: reports.every((r) => r.insightsUnavailable != null)
        ? reports.first.insightsUnavailable
        : null,
    coverage: UsageReportCoverage(
      storedSources: [
        for (final report in reports) ...?report.coverage?.storedSources,
      ],
      liveSources: [
        for (final report in reports) ...?report.coverage?.liveSources,
      ],
      sourceCount: _sum(reports.map((r) => r.coverage?.sourceCount)) ?? 0,
    ),
    sourceErrors: {
      for (final report in reports) ...report.sourceErrors,
    }.toList(),
  );
}

/// The sum of the known [values], or null when none is known.
T? _sum<T extends num>(Iterable<T?> values) => values.nonNulls.fold<T?>(
  null,
  (sum, value) => sum == null ? value : (sum + value) as T,
);

/// [rows] in groups of the same [key], in the order they first appear.
Iterable<List<T>> _byKey<T>(Iterable<T> rows, Object Function(T row) key) {
  final groups = <Object, List<T>>{};
  for (final row in rows) {
    (groups[key(row)] ??= []).add(row);
  }
  return groups.values;
}

/// The change against the period before, where every server knows that one.
UsageReportComparison _comparison(
  List<UsageReport> reports,
  UsageReportTotals totals,
) {
  ({double? before, double? change}) against(
    num now,
    double? Function(UsageReportComparison comparison) read,
  ) {
    final known = [
      for (final report in reports)
        report.comparison == null ? null : read(report.comparison!),
    ];
    final before = known.contains(null) ? null : _sum(known);
    return (
      before: before,
      change: before == null || before == 0
          ? null
          : (now - before) / before * 100,
    );
  }

  final tokens = against(totals.tokens, (c) => c.tokensPrev);
  final cost = against(totals.cost, (c) => c.costPrev);
  final requests = against(totals.requests, (c) => c.requestsPrev);
  return UsageReportComparison(
    tokensPrev: tokens.before,
    costPrev: cost.before,
    requestsPrev: requests.before,
    tokensPct: tokens.change,
    costPct: cost.change,
    requestsPct: requests.change,
  );
}

UsageReportActiveTime? _activeTime(List<UsageReport> reports) {
  final times = reports.map((r) => r.activeTime).nonNulls.toList();
  if (times.isEmpty) return null;
  final caps = {for (final time in times) time.gapCapMs};
  return UsageReportActiveTime(
    estimated: times.any((time) => time.estimated),
    activeMsSum: _sum(times.map((time) => time.activeMsSum ?? time.activeMs)),
    gapCapMs: caps.length == 1 ? caps.single : null,
    method: times.first.method,
    sessions: _sum(times.map((time) => time.sessions)),
  );
}

UsageReportHourly? _hourly(List<UsageReport> reports) {
  final parts = reports.map((r) => r.hourly).nonNulls.toList();
  if (parts.isEmpty) return null;
  final buckets = [
    for (final rows in _byKey(parts.expand((p) => p.buckets), (b) => b.hour))
      UsageReportHourBucket(
        hour: rows.first.hour,
        tokens: _sum(rows.map((r) => r.tokens))!,
        cost: _sum(rows.map((r) => r.cost))!,
        requests: _sum(rows.map((r) => r.requests))!,
      ),
  ]..sort((a, b) => a.hour.compareTo(b.hour));
  final night = parts.first.nightHours;
  final all = _sum(buckets.map((b) => b.tokens)) ?? 0;
  return UsageReportHourly(
    buckets: buckets,
    nightHours: night,
    peakHour: _most(buckets, (b) => b.tokens)?.hour,
    nightShare: all == 0 || night.isEmpty
        ? null
        : (_sum(
                    buckets
                        .where((b) => night.contains(b.hour))
                        .map((b) => b.tokens),
                  ) ??
                  0) /
              all,
  );
}

UsageReportWeekday? _weekday(List<UsageReport> reports) {
  final parts = reports.map((r) => r.weekday).nonNulls.toList();
  if (parts.isEmpty) return null;
  final buckets = [
    for (final rows in _byKey(
      parts.expand((p) => p.buckets),
      (b) => b.weekday,
    ))
      UsageReportWeekdayBucket(
        weekday: rows.first.weekday,
        name: rows.first.name,
        tokens: _sum(rows.map((r) => r.tokens))!,
        cost: _sum(rows.map((r) => r.cost))!,
        requests: _sum(rows.map((r) => r.requests))!,
      ),
  ]..sort((a, b) => a.weekday.compareTo(b.weekday));
  return UsageReportWeekday(
    buckets: buckets,
    peakWeekday: _most(buckets, (b) => b.tokens)?.weekday,
  );
}

List<UsageReportDay>? _daily(List<UsageReport> reports) {
  final parts = reports.map((r) => r.daily).nonNulls.toList();
  if (parts.isEmpty) return null;
  final days = [
    for (final rows in _byKey(parts.expand((days) => days), (d) => d.date))
      (
        date: rows.first.date,
        tokens: _sum(rows.map((r) => r.tokens))!,
        cost: _sum(rows.map((r) => r.cost))!,
        requests: _sum(rows.map((r) => r.requests))!,
      ),
  ]..sort((a, b) => a.date.compareTo(b.date));
  // Each server ranks its own days. These are ranked anew, in quarters of the
  // active ones; equal days share the upper rank.
  final active = [
    for (final day in days)
      if (day.tokens > 0) day.tokens,
  ]..sort();
  final ranks = {
    for (final (index, tokens) in active.indexed)
      tokens: (4 * (index + 1) / active.length).ceil(),
  };
  return [
    for (final day in days)
      UsageReportDay(
        date: day.date,
        tokens: day.tokens,
        cost: day.cost,
        requests: day.requests,
        intensity: ranks[day.tokens] ?? 0,
      ),
  ];
}

UsageReportFirsts? _firsts(List<UsageReportDay>? daily) {
  final active = [
    for (final day in daily ?? const <UsageReportDay>[])
      if (day.tokens > 0) day,
  ];
  if (active.isEmpty) return null;
  final busiest = _most(active, (day) => day.tokens)!;
  return UsageReportFirsts(
    firstActiveDay: active.first.date,
    lastActiveDay: active.last.date,
    busiestDay: busiest.date,
    busiestDayTokens: busiest.tokens,
  );
}

UsageReportProjects? _projects(List<UsageReport> reports) {
  final parts = reports.map((r) => r.projects).nonNulls.toList();
  if (parts.isEmpty) return null;
  return UsageReportProjects(
    rows: [
      for (final rows in _byKey(parts.expand((p) => p.rows), (r) => r.project))
        UsageReportProjectRow(
          project: rows.first.project,
          tokens: _sum(rows.map((r) => r.tokens))!,
          cost: _sum(rows.map((r) => r.cost))!,
          requests: _sum(rows.map((r) => r.requests))!,
        ),
    ]..sort((a, b) => b.tokens.compareTo(a.tokens)),
    namesIncluded: parts.every((p) => p.namesIncluded),
    unattributedTokens: _sum(parts.map((p) => p.unattributedTokens)),
  );
}

/// The first of [rows] with the highest [value] above zero.
T? _most<T>(Iterable<T> rows, double Function(T row) value) {
  T? most;
  for (final row in rows) {
    if (value(row) > (most == null ? 0 : value(most))) most = row;
  }
  return most;
}
