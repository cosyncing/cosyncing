import 'dart:async';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_usage_figures.dart';
import 'package:cosyncing_client/src/features/usage/data/server_usage_provider.dart';
import 'package:cosyncing_client/src/features/usage/data/usage_report_api.dart';
import 'package:cosyncing_client/src/features/usage/model/multi_server_usage.dart';
import 'package:cosyncing_client/src/features/usage/model/usage_format.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Today's activity across saved servers. Inspecting a reading is read-only.
class OverviewServerUsage extends ConsumerWidget {
  /// Creates the multi-server activity section.
  const OverviewServerUsage({required this.all, super.key});

  /// Whether every saved server counts, or only the one in use.
  final bool all;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!TickerMode.valuesOf(context).enabled) {
      return const SizedBox.shrink();
    }
    final l = AppLocalizations.of(context);
    final locale = Localizations.localeOf(context).toLanguageTag();
    final theme = Theme.of(context).textTheme;
    final tokens = context.tokens;
    final reading = ref.watch(serverUsageProvider(all));
    final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final latest = reading.hasError ? null : reading.valueOrNull;
    // Keep the last figures through a refresh, but never under the name of a
    // server just switched to.
    final data =
        !all &&
            (latest?.usage.rows.any(
                  (row) => RosterSource.ofProfile(row.profile) != active,
                ) ??
                false)
        ? null
        : latest;
    final usage = data?.usage;
    final totals = usage?.totals;
    final agentMs = totals?.agentMs;
    final profiles = ref.watch(savedServersProvider);
    final palette = [
      tokens.toolOpencode,
      tokens.statusWorking,
      tokens.toolOmp,
      tokens.toolCodex,
      tokens.toolClaude,
      tokens.toolPi,
    ];
    Color colorFor(BrokerProfile profile) =>
        palette[profiles.indexWhere((p) => p.id == profile.id) %
            palette.length];
    final caption = theme.bodySmall?.copyWith(color: tokens.textSecondary);
    // A server that has not answered may be offline: listing it would make it
    // appear and then vanish. The coverage line says that some are missing.
    final shown = [
      for (final row in usage?.rows ?? const <ServerUsageRow>[])
        if (!all ||
            (row.status != UsageParticipation.unreachable &&
                row.status != UsageParticipation.loading))
          row,
    ];
    final included = usage?.included.toList() ?? const <ServerUsageRow>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    l.workspaceToday,
                    style: theme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    usage == null
                        ? (reading.hasError
                              ? l.usageUnavailable
                              : l.workspaceLoading)
                        : [
                            l.serverReporting(
                              usage.included.length,
                              usage.serverCount,
                            ),
                            // One server's figures use its own day. Rows name
                            // their zones when no single one covers them all.
                            if (all) ...[
                              if (usage.aligned) ?data?.zone,
                            ] else
                              ?usage.rows.firstOrNull?.report?.timezone,
                            if (reading.isLoading || (data?.pending ?? false))
                              l.workspaceLoading,
                          ].join(' · '),
                    key: const Key('server-usage-coverage'),
                    style: caption,
                  ),
                ],
              ),
            ),
            IconButton(
              key: const Key('server-usage-refresh'),
              tooltip: l.refresh,
              icon: const StrokeIcon(StrokeGlyph.refresh),
              onPressed: () => ref.invalidate(serverUsageProvider(all)),
            ),
          ],
        ),
        const SizedBox(height: 8),
        OverviewUsageFigures([
          (
            l.usageTokensLabel,
            totals == null
                ? '—'
                : formatCompactCount(totals.tokens, locale: locale),
          ),
          (
            l.workspaceTimeShort,
            agentMs == null
                ? '—'
                : formatUsageAgentTime(agentMs, locale: locale),
          ),
          (
            l.workspaceCostUsd,
            totals == null
                ? '—'
                : formatUsageCost(totals.cost, locale: locale, compact: true),
          ),
          (
            l.usageStatMessages,
            totals == null
                ? '—'
                : formatCompactCount(totals.requests, locale: locale),
          ),
        ]),
        if (totals != null && totals.agentMs == null)
          Text(l.workspaceRuntimeUnavailable, style: caption),
        const SizedBox(height: 16),
        if (usage != null) ...[
          if (all && totals != null && totals.tokens > 0)
            _TokenChart(usage: usage, colorFor: colorFor),
          for (final row in shown)
            _UsageRow(
              key: Key('server-usage-${row.profile.id}'),
              row: row,
              all: all,
              color: colorFor(row.profile),
              total: totals?.tokens,
              active: active == RosterSource.ofProfile(row.profile),
            ),
          if (all &&
              usage.rows.every(
                (row) => row.status == UsageParticipation.unreachable,
              ))
            Text(l.serverRosterNoneReachable, style: caption),
          if (totals == null &&
              !usage.rows.any(
                (row) => row.status == UsageParticipation.loading,
              ))
            TextButton(
              onPressed: () => ref.invalidate(serverUsageProvider(all)),
              child: Text(l.retry),
            ),
          if (all &&
              included.length > 1 &&
              included.any((row) => row.profile.sourceIdentity == null))
            Text(l.serverUsageOverlap, style: caption),
        ],
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton(
            key: const Key('workspace-overview-usage-details'),
            onPressed: () => context.go(
              '$usageReportRoute?period=today${all ? '&servers=all' : ''}',
            ),
            child: Text(l.workspaceUsageDetails),
          ),
        ),
      ],
    );
  }
}

// Age the captions without making extra report requests.
final AutoDisposeProvider<DateTime> _minute = Provider.autoDispose((ref) {
  final timer = Timer(const Duration(minutes: 1), ref.invalidateSelf);
  ref.onDispose(timer.cancel);
  return ref.watch(usageNowProvider)();
});

String _status(WidgetRef ref, AppLocalizations l, ServerUsageRow row) {
  final now = ref.watch(_minute).millisecondsSinceEpoch;
  final age = Duration(milliseconds: now - (row.cachedAt ?? now)).inMinutes;
  return switch (row.status) {
    UsageParticipation.included =>
      age >= serverReportLifetime.inMinutes
          ? l.serverUsageExpired
          : age <= 0
          ? l.sessionRosterJustNow
          : l.sessionRosterMinutesAgo(age),
    UsageParticipation.loading => l.workspaceLoading,
    UsageParticipation.unreachable => l.serverUnreachable,
    UsageParticipation.unavailable => l.usageUnavailable,
    UsageParticipation.unsupported =>
      l.settingsBrokerStatusRuntimeUpgradeRequired,
    UsageParticipation.partial => l.serverPartial,
    UsageParticipation.expired => l.serverUsageExpired,
    UsageParticipation.differentDay => [
      l.serverUsageWindow,
      ?row.report?.timezone,
    ].join(' · '),
    UsageParticipation.duplicate => l.serverUsageDuplicate,
  };
}

class _UsageRow extends ConsumerWidget {
  const _UsageRow({
    required this.row,
    required this.all,
    required this.color,
    required this.total,
    required this.active,
    super.key,
  });

  final ServerUsageRow row;
  final bool all;
  final Color color;
  final double? total;
  final bool active;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final locale = Localizations.localeOf(context).toLanguageTag();
    final theme = Theme.of(context).textTheme;
    final tokens = context.tokens;
    final status = _status(ref, l, row);
    final report = row.status == UsageParticipation.included
        ? row.report
        : null;
    final ms = report?.activeTime?.activeMsSum;
    final caption = theme.labelSmall?.copyWith(color: tokens.textSecondary);
    return Material(
      color: Colors.transparent,
      child: InkWell(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
        onTap: () => showDialog<void>(
          context: context,
          builder: (_) =>
              _UsageDetails(profile: row.profile, all: all, color: color),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: LayoutBuilder(
            builder: (context, constraints) {
              final wide = constraints.maxWidth >= 720;
              Widget value(String label, String figure) => Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Text(figure, style: theme.bodyMedium),
                    Text(label, style: caption),
                  ],
                ),
              );
              return Row(
                children: [
                  ServerIcon(
                    row.profile,
                    color: report == null ? tokens.textTertiary : color,
                    size: 20,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    flex: wide ? 2 : 1,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          row.profile.displayName,
                          style: theme.titleSmall,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        Text(
                          [
                            if (active) l.brokerProfileActive,
                            status,
                            if (all && report != null && !row.sameDay)
                              ?report.timezone,
                          ].join(' · '),
                          style: caption,
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Text(
                        report == null
                            ? '—'
                            : formatCompactCount(
                                report.totals.tokens,
                                locale: locale,
                              ),
                        style: theme.titleSmall,
                      ),
                      if (report != null && (total ?? 0) > 0)
                        Text(
                          formatUsageShare(
                            report.totals.tokens / total!,
                            locale: locale,
                          ),
                          style: caption,
                        ),
                    ],
                  ),
                  if (wide) ...[
                    value(
                      l.workspaceTimeShort,
                      ms == null
                          ? '—'
                          : formatUsageAgentTime(ms, locale: locale),
                    ),
                    value(
                      l.workspaceCostUsd,
                      report == null
                          ? '—'
                          : formatUsageCost(report.totals.cost, locale: locale),
                    ),
                    value(
                      l.usageStatMessages,
                      report == null
                          ? '—'
                          : formatCompactCount(
                              report.totals.requests,
                              locale: locale,
                            ),
                    ),
                  ],
                  const SizedBox(width: 8),
                  StrokeIcon(
                    StrokeGlyph.chevronDown,
                    quarterTurns: 3,
                    size: 16,
                    color: tokens.textTertiary,
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class _UsageDetails extends ConsumerStatefulWidget {
  const _UsageDetails({
    required this.profile,
    required this.all,
    required this.color,
  });
  final BrokerProfile profile;
  final bool all;
  final Color color;

  @override
  ConsumerState<_UsageDetails> createState() => _UsageDetailsState();
}

class _UsageDetailsState extends ConsumerState<_UsageDetails> {
  bool _pending = false;
  bool _failed = false;

  Future<void> _switch() async {
    setState(() {
      _pending = true;
      _failed = false;
    });
    final route = ModalRoute.of(context);
    final ok = await ref
        .read(brokerProfileManagerControllerProvider)
        .switchToAvailable(
          widget.profile,
          stillWanted: () => mounted && (route?.isCurrent ?? false),
        );
    if (!mounted || !(route?.isCurrent ?? false)) return;
    if (ok) {
      Navigator.pop(context);
    } else {
      setState(() {
        _pending = false;
        _failed = true;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final source = RosterSource.ofProfile(widget.profile);
    final reading = ref.watch(serverUsageProvider(widget.all));
    final row = reading.hasError
        ? null
        : reading.valueOrNull?.usage.rows
              .where(
                (r) => RosterSource.ofProfile(r.profile) == source,
              )
              .firstOrNull;
    final profile = row?.profile ?? widget.profile;
    final l = AppLocalizations.of(context);
    final locale = Localizations.localeOf(context).toLanguageTag();
    final active =
        RosterSource.of(ref.watch(activeBrokerProfileProvider)) == source;
    final saved = ref
        .watch(savedServersProvider)
        .any((p) => RosterSource.ofProfile(p) == source);
    final report =
        saved &&
            row != null &&
            const {
              UsageParticipation.included,
              UsageParticipation.partial,
              UsageParticipation.differentDay,
              UsageParticipation.duplicate,
            }.contains(row.status)
        ? row.report
        : null;
    final ms = report?.activeTime?.activeMsSum;
    final theme = Theme.of(context).textTheme;
    Widget line(String label, String value, {String? tool}) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          if (tool != null) ...[
            SessionHarnessLogo(tool: tool),
            const SizedBox(width: 8),
          ],
          Expanded(child: Text(label, style: theme.bodyMedium)),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              value,
              textAlign: TextAlign.end,
              style: theme.titleSmall,
            ),
          ),
        ],
      ),
    );
    return AlertDialog(
      insetPadding: const EdgeInsets.all(16),
      scrollable: true,
      title: Row(
        children: [
          ServerIcon(profile, color: widget.color, size: 20),
          const SizedBox(width: 12),
          Expanded(child: Text(profile.displayName)),
        ],
      ),
      content: SizedBox(
        width: 400,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (_failed)
              Text(
                l.brokerProfileActivateFailed,
                style: theme.bodySmall?.copyWith(
                  color: context.tokens.statusError,
                ),
              ),
            Text(
              !saved || reading.hasError
                  ? l.usageUnavailable
                  : row == null
                  ? l.workspaceLoading
                  : _status(ref, l, row),
              style: theme.bodySmall,
            ),
            if (report != null && report.range.recognized) ...[
              Text(
                [
                  report.range.from,
                  if (report.range.to != report.range.from) report.range.to,
                  ?report.timezone,
                ].join(' · '),
                style: theme.bodySmall,
              ),
              if (report.isPartial)
                Text(l.workspacePartialUsage(report.sourceErrors.join(', '))),
              const SizedBox(height: 24),
              line(
                l.usageTokensLabel,
                formatCompactCount(report.totals.tokens, locale: locale),
              ),
              line(
                l.workspaceTimeShort,
                ms == null ? '—' : formatUsageAgentTime(ms, locale: locale),
              ),
              line(
                l.workspaceCostUsd,
                formatUsageCost(report.totals.cost, locale: locale),
              ),
              line(
                l.usageStatMessages,
                formatUsageCount(report.totals.requests, locale: locale),
              ),
              if (report.tools.isNotEmpty) ...[
                const SizedBox(height: 24),
                Text(l.usageByAgent, style: theme.titleSmall),
                for (final tool in report.tools)
                  line(
                    tool.label ?? tool.tool,
                    '${formatCompactCount(tool.tokens, locale: locale)} · '
                    '${formatUsageCost(tool.cost, locale: locale)}',
                    tool: tool.tool,
                  ),
              ],
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(l.close),
        ),
        if (saved && !active)
          FilledButton(
            key: const Key('server-usage-switch'),
            onPressed: _pending ? null : _switch,
            child: Text(
              _pending
                  ? l.connectionConnecting
                  : l.serverSwitchTo(profile.displayName),
            ),
          ),
      ],
    );
  }
}

class _TokenChart extends StatefulWidget {
  const _TokenChart({required this.usage, required this.colorFor});
  final MultiServerUsage usage;
  final Color Function(BrokerProfile) colorFor;

  @override
  State<_TokenChart> createState() => _TokenChartState();
}

class _TokenChartState extends State<_TokenChart> {
  bool? _expanded;
  int? _hour;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final locale = Localizations.localeOf(context).toLanguageTag();
    final usage = widget.usage;
    final hourly = usage.hourly;
    final series = hourly.series;
    final rows = usage.included.toList();
    final theme = Theme.of(context).textTheme;
    final tokens = context.tokens;
    final style = theme.labelSmall?.copyWith(color: tokens.textSecondary);
    return LayoutBuilder(
      builder: (context, constraints) {
        final expanded = _expanded ?? constraints.maxWidth >= 600;
        final range = List.generate(24, (i) => i);
        final sums = [
          for (final hour in range)
            series.fold<double>(0, (total, s) => total + s.hours[hour]),
        ];
        final peak = sums.reduce(math.max);
        final selected = _hour ?? sums.indexOf(peak);
        String time(int hour) => '${hour.toString().padLeft(2, '0')}:00';
        String count(double value) => formatCompactCount(value, locale: locale);
        void inspect(double x) => setState(
          () => _hour = (x / constraints.maxWidth * 24).floor().clamp(0, 23),
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ClipRRect(
              borderRadius: BorderRadius.circular(tokens.radiusMd),
              child: SizedBox(
                height: 8,
                child: Row(
                  children: [
                    for (final row in rows)
                      if (row.report!.totals.tokens > 0)
                        Expanded(
                          flex: math.max(
                            1,
                            (row.report!.totals.tokens /
                                    usage.totals!.tokens *
                                    10000)
                                .round(),
                          ),
                          child: ColoredBox(
                            color: widget.colorFor(row.profile),
                            child: const SizedBox.expand(),
                          ),
                        ),
                  ],
                ),
              ),
            ),
            if (peak > 0) ...[
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  onPressed: () => setState(() => _expanded = !expanded),
                  icon: StrokeIcon(
                    StrokeGlyph.chevronDown,
                    size: 16,
                    quarterTurns: expanded ? 2 : 0,
                  ),
                  label: Text(
                    [l.serverUsageHours, ?hourly.zone].join(' · '),
                  ),
                ),
              ),
              if (expanded) ...[
                GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTapUp: (details) => inspect(details.localPosition.dx),
                  onHorizontalDragUpdate: (details) =>
                      inspect(details.localPosition.dx),
                  child: SizedBox(
                    height: 112,
                    child: Row(
                      textDirection: TextDirection.ltr,
                      children: [
                        for (final hour in range)
                          Expanded(
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 2,
                              ),
                              child: ColoredBox(
                                color: selected == hour
                                    ? tokens.accentSurface
                                    : tokens.surface2,
                                child: Column(
                                  mainAxisAlignment: MainAxisAlignment.end,
                                  children: [
                                    for (final s in series)
                                      Container(
                                        height: 108 * s.hours[hour] / peak,
                                        color: widget.colorFor(s.row.profile),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    for (final hour in [0, 6, 12, 18, 23])
                      Text(time(hour), style: style),
                  ],
                ),
                Row(
                  children: [
                    IconButton(
                      tooltip: l.serverPreviousHour,
                      icon: const StrokeIcon(
                        StrokeGlyph.chevronDown,
                        quarterTurns: 1,
                      ),
                      onPressed: () =>
                          setState(() => _hour = (selected + 23) % 24),
                    ),
                    Expanded(
                      child: Text(
                        l.serverHourTokens(
                          time(selected),
                          count(sums[selected]),
                        ),
                        textAlign: TextAlign.center,
                        style: theme.labelLarge,
                      ),
                    ),
                    IconButton(
                      tooltip: l.serverNextHour,
                      icon: const StrokeIcon(
                        StrokeGlyph.chevronDown,
                        quarterTurns: 3,
                      ),
                      onPressed: () =>
                          setState(() => _hour = (selected + 1) % 24),
                    ),
                  ],
                ),
                Wrap(
                  spacing: 16,
                  runSpacing: 4,
                  alignment: WrapAlignment.center,
                  children: [
                    for (final s in series)
                      Text(
                        [
                          s.row.profile.displayName,
                          count(s.hours[selected]),
                        ].join(' · '),
                        style: style,
                      ),
                  ],
                ),
                if (hourly.others.isNotEmpty) ...[
                  const SizedBox(height: 4),
                  Text(
                    l.serverUsageHoursOthers(
                      [
                        for (final row in hourly.others)
                          [
                            row.profile.displayName,
                            count(row.report!.totals.tokens),
                            if (!row.sameDay) ?row.report!.timezone,
                          ].join(' · '),
                      ].join(', '),
                    ),
                    key: const Key('server-usage-hours-others'),
                    textAlign: TextAlign.center,
                    style: style,
                  ),
                ],
                const SizedBox(height: 12),
              ],
            ],
          ],
        );
      },
    );
  }
}
