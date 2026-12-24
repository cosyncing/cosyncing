import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/components/adaptive_picker.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/errors/localized_user_facing_error.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_inbox_controller.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox_presentation.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_notification_type.dart';
import 'package:cosyncing_client/src/features/attention/view/attention_destination.dart';
import 'package:cosyncing_client/src/features/attention/view/attention_event_copy.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/relative_time.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_frame.dart';
import 'package:cosyncing_client/src/features/usage/view/usage_agent_logo.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Durable, multi-broker Attention inbox.
///
/// See `docs/architecture/client-ui.md`.
class AttentionPage extends ConsumerStatefulWidget {
  /// Creates the Attention destination.
  const AttentionPage({this.showSessionsBack = false, super.key});

  /// Shows contextual navigation back to the wide Sessions workspace.
  final bool showSessionsBack;

  @override
  ConsumerState<AttentionPage> createState() => _AttentionPageState();
}

enum _PendingFilter { all, input, completion, urgent }

enum _ActivityAction { read, clear, refresh }

class _AttentionPageState extends ConsumerState<AttentionPage> {
  bool _clearing = false;
  bool _reading = false;
  bool _unreadOnly = false;
  _PendingFilter _pendingFilter = _PendingFilter.all;
  final GlobalKey<State<StatefulWidget>> _activityKey = GlobalKey();
  final _activityFocus = FocusNode();
  final Set<String> _hiddenSnapshots = {};

  /// How often the "2m ago" labels are checked against the app clock.
  static const _clockInterval = Duration(seconds: 30);
  Timer? _clock;
  bool _tickerEnabled = false;

  /// The relative-time labels the last build showed, by timestamp, so a tick
  /// rebuilds only when one of them would read differently.
  final Map<int, String> _relativeTimeLabels = <int, String>{};

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // Offstage (another destination in front) the labels are left as they
    // are; the rebuild that brings the page back reads them afresh.
    final enabled = TickerMode.valuesOf(context).enabled;
    if (_tickerEnabled == enabled) return;
    _tickerEnabled = enabled;
    _clock?.cancel();
    _clock = enabled ? Timer.periodic(_clockInterval, (_) => _tick()) : null;
  }

  @override
  void dispose() {
    _clock?.cancel();
    _activityFocus.dispose();
    super.dispose();
  }

  void _tick() {
    if (!mounted) return;
    final l10n = AppLocalizations.of(context);
    final now = ref.read(appClockProvider)();
    final changed = _relativeTimeLabels.entries.any(
      (entry) =>
          relativeTimeLabel(context, l10n, entry.key, now: now) != entry.value,
    );
    if (changed) setState(() {});
  }

  String _relativeTimeFor(int epochMs) {
    final label = relativeTimeLabel(
      context,
      AppLocalizations.of(context),
      epochMs,
      now: ref.read(appClockProvider)(),
    );
    _relativeTimeLabels[epochMs] = label;
    return label;
  }

  static const double _maxContentWidth = 960;

  static String _snapshotKey(AttentionInboxEntry entry) =>
      '${RosterSource.ofProfile(entry.profile).storageKey}/${entry.event.id}/${entry.event.revision}';

  /// Keeps each card's state with its event as rows above it are dismissed.
  static Key _cardKey(AttentionInboxEntry entry) =>
      ValueKey(('attention-card', _snapshotKey(entry)));

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    _relativeTimeLabels.clear();
    final inbox = ref.watch(attentionInboxProvider);
    ref.watch(attentionInboxSeenRuntimeProvider);
    return Scaffold(
      appBar: AppBar(
        leading: widget.showSessionsBack
            ? IconButton(
                key: const Key('attention-back-to-sessions'),
                tooltip: l10n.attentionPageBackToSessions,
                onPressed: () => context.go(sessionsRoute),
                icon: const Icon(Icons.arrow_back),
              )
            : WorkspaceFrameScope.leadingButton(context),
        title: SelectionArea(child: Text(l10n.attentionPageTitle)),
        actions: [
          IconButton(
            tooltip: l10n.settingsCategoryNotificationsTitle,
            onPressed: () => context.push(notificationSettingsRoute),
            icon: const Icon(Icons.settings_outlined),
          ),
          IconButton(
            key: const Key('attention-refresh'),
            tooltip: l10n.attentionPageRefresh,
            onPressed: () => ref.invalidate(attentionInboxProvider),
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: inbox.when(
        // A read, a dismissal or a server change reloads the inbox. Showing
        // the spinner for that reload unmounted every row, so a row's Review
        // or Reply, which reads its event first, lost its context and opened
        // nothing; the rows stay while the reload runs.
        skipLoadingOnReload: true,
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => _AttentionError(
          message: localizedFailureMessage(
            l10n,
            error,
            lead: l10n.attentionInboxLoadFailed,
          ),
          onRetry: () => ref.invalidate(attentionInboxProvider),
        ),
        data: (sections) => _buildInbox(_visible(sections)),
      ),
    );
  }

  /// The inbox without the rows a Clear hides while its Undo is offered.
  AttentionInboxSections _visible(AttentionInboxSections sections) {
    if (_hiddenSnapshots.isEmpty) return sections;
    bool shown(AttentionInboxEntry entry) =>
        !_hiddenSnapshots.contains(_snapshotKey(entry));
    return AttentionInboxSections(
      actionRequired: sections.actionRequired.where(shown).toList(),
      maintenance: sections.maintenance.where(shown).toList(),
      resolved: sections.resolved.where(shown).toList(),
    );
  }

  Widget _buildInbox(AttentionInboxSections sections) {
    final l10n = AppLocalizations.of(context);
    final t = context.tokens;
    final all = sections.all;
    if (all.isEmpty) return const _EmptyAttentionInbox();
    final groups = AttentionInboxPresentation(sections);
    final activity = _unreadOnly
        ? groups.activity
              .where((entry) => entry.isUnread)
              .toList(growable: false)
        : groups.activity;
    final activityUnread = groups.activity
        .where((entry) => entry.isUnread)
        .length;
    final showInput =
        _pendingFilter == _PendingFilter.all ||
        _pendingFilter == _PendingFilter.input;
    final showCompletion =
        _pendingFilter == _PendingFilter.all ||
        _pendingFilter == _PendingFilter.completion;
    final showUrgent =
        _pendingFilter == _PendingFilter.all ||
        _pendingFilter == _PendingFilter.urgent;
    // One name per bucket, shared with the Overview's counts: waiting for you,
    // unread completions, and problems (failed runs and security or server
    // alerts, never requests).
    final pendingLabels = {
      _PendingFilter.all: l10n.inboxEnhancementAllPending,
      _PendingFilter.input: l10n.inboxEnhancementInput,
      _PendingFilter.completion: l10n.inboxEnhancementCompletions,
      _PendingFilter.urgent: l10n.attentionPageProblems,
    };
    final pendingCounts = {
      _PendingFilter.all: groups.pendingCount,
      _PendingFilter.input: groups.requests.length,
      _PendingFilter.completion: groups.completions.length,
      _PendingFilter.urgent: groups.urgent.length,
    };
    final width = MediaQuery.sizeOf(context).width;
    final gutter = width < 600 ? 12.0 : 24.0;
    // Only the rows on screen are built: a long history holds thousands of
    // events, and building every card at once froze the page.
    return RefreshIndicator(
      onRefresh: () async {
        ref.invalidate(attentionInboxProvider);
        await ref.read(attentionInboxProvider.future);
      },
      child: LayoutBuilder(
        builder: (context, constraints) {
          final side = constraints.maxWidth - 2 * gutter > _maxContentWidth
              ? (constraints.maxWidth - _maxContentWidth) / 2
              : gutter;
          Widget padded(Widget sliver, {double top = 0, double bottom = 0}) =>
              SliverPadding(
                padding: EdgeInsets.fromLTRB(side, top, side, bottom),
                sliver: sliver,
              );
          final wide = constraints.maxWidth >= kMediumWindowMinWidth;
          // One surface per group, its rows parted by hairlines.
          Widget rows(
            List<AttentionInboxEntry> entries,
            Color accent, {
            bool activity = false,
          }) => DecoratedSliver(
            decoration: BoxDecoration(
              color: t.surface,
              borderRadius: BorderRadius.circular(t.radiusMd),
              border: Border.all(color: t.separator),
            ),
            sliver: SliverList.separated(
              itemCount: entries.length,
              separatorBuilder: (_, _) =>
                  Divider(height: 1, indent: 44, color: t.separator),
              itemBuilder: (_, index) => _AttentionEventCard(
                key: _cardKey(entries[index]),
                entry: entries[index],
                accent: accent,
                relativeTimeFor: _relativeTimeFor,
                activity: activity,
                wide: wide,
              ),
            ),
          );
          List<Widget> section(
            String title,
            List<AttentionInboxEntry> entries,
            Color accent,
          ) => [
            padded(
              SliverToBoxAdapter(
                child: _AttentionSectionHeader(
                  title: title,
                  count: entries.length,
                  accent: accent,
                ),
              ),
            ),
            padded(rows(entries, accent), bottom: 24),
          ];
          return SelectionArea(
            child: CustomScrollView(
              key: const Key('attention-inbox-list'),
              physics: const AlwaysScrollableScrollPhysics(),
              slivers: [
                padded(
                  top: 16,
                  SliverToBoxAdapter(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            // The selected filter carries its own count, so it
                            // is the heading too.
                            Expanded(
                              child: Align(
                                alignment: AlignmentDirectional.centerStart,
                                child: ConstrainedBox(
                                  constraints: const BoxConstraints(
                                    maxWidth: 240,
                                  ),
                                  child: AdaptivePicker<_PendingFilter>(
                                    key: const Key('attention-pending-filter'),
                                    value: _pendingFilter,
                                    onChanged: (value) {
                                      setState(() => _pendingFilter = value);
                                    },
                                    options: [
                                      for (final entry in pendingLabels.entries)
                                        PickerOption(
                                          value: entry.key,
                                          label: l10n
                                              .inboxEnhancementPendingHeader(
                                                entry.value,
                                                pendingCounts[entry.key]!,
                                              ),
                                        ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                            IconButton(
                              key: const Key('attention-jump-activity'),
                              tooltip: l10n.inboxEnhancementJumpActivity,
                              onPressed: () {
                                final target = _activityKey.currentContext;
                                if (target != null) {
                                  Scrollable.ensureVisible(target);
                                  _activityFocus.requestFocus();
                                }
                              },
                              icon: const Icon(Icons.south, size: 18),
                            ),
                            TextButton(
                              key: const Key('attention-clear-inbox'),
                              onPressed: _clearing
                                  ? null
                                  : () => _clear(
                                      all,
                                      cleared: l10n.attentionPageAllCleared,
                                    ),
                              child: Text(l10n.attentionPageClearAll),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        if (groups.pendingCount == 0)
                          Text(
                            l10n.inboxEnhancementNoPending,
                            style: Theme.of(context).textTheme.bodyMedium
                                ?.copyWith(color: t.textSecondary),
                          ),
                      ],
                    ),
                  ),
                ),
                if (showInput && groups.requests.isNotEmpty)
                  ...section(
                    l10n.inboxEnhancementInput,
                    groups.requests,
                    t.statusNeedsInput,
                  ),
                if (showCompletion && groups.completions.isNotEmpty)
                  ...section(
                    l10n.inboxEnhancementCompletions,
                    groups.completions,
                    t.statusError,
                  ),
                if (showUrgent && groups.urgent.isNotEmpty)
                  ...section(
                    l10n.attentionPageProblems,
                    groups.urgent,
                    t.statusError,
                  ),
                padded(
                  SliverToBoxAdapter(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Focus(
                                key: _activityKey,
                                focusNode: _activityFocus,
                                child: Semantics(
                                  header: true,
                                  child: SectionHeader(
                                    l10n.inboxEnhancementRecentActivity(
                                      activityUnread,
                                    ),
                                    color: t.textPrimary,
                                    padding: EdgeInsets.zero,
                                  ),
                                ),
                              ),
                            ),
                            Checkbox(
                              key: const Key('attention-unread-filter'),
                              value: _unreadOnly,
                              onChanged: (value) =>
                                  setState(() => _unreadOnly = value ?? false),
                            ),
                            GestureDetector(
                              onTap: () =>
                                  setState(() => _unreadOnly = !_unreadOnly),
                              child: Text(
                                l10n.inboxEnhancementUnread,
                                style: Theme.of(context).textTheme.labelMedium,
                              ),
                            ),
                            PopupMenuButton<_ActivityAction>(
                              key: const Key('attention-activity-actions'),
                              tooltip: l10n.inboxEnhancementActivityActions,
                              onSelected: (action) {
                                switch (action) {
                                  case _ActivityAction.read:
                                    _markRead(activity);
                                  case _ActivityAction.clear:
                                    _clear(
                                      activity,
                                      cleared:
                                          l10n.inboxEnhancementActivityCleared,
                                    );
                                  case _ActivityAction.refresh:
                                    ref.invalidate(attentionInboxProvider);
                                }
                              },
                              itemBuilder: (_) => [
                                PopupMenuItem(
                                  value: _ActivityAction.read,
                                  enabled:
                                      !_reading &&
                                      activity.any((entry) => entry.isUnread),
                                  child: Text(
                                    l10n.inboxEnhancementMarkAllRead,
                                  ),
                                ),
                                PopupMenuItem(
                                  key: const Key('attention-clear-all'),
                                  value: _ActivityAction.clear,
                                  enabled: !_clearing && activity.isNotEmpty,
                                  child: Text(
                                    l10n.inboxEnhancementClearActivity,
                                  ),
                                ),
                                PopupMenuItem(
                                  value: _ActivityAction.refresh,
                                  child: Text(l10n.attentionPageRefresh),
                                ),
                              ],
                              icon: const Icon(Icons.more_horiz),
                            ),
                          ],
                        ),
                        const SizedBox(height: 4),
                        if (activity.isEmpty)
                          Padding(
                            padding: const EdgeInsets.symmetric(
                              vertical: 16,
                            ),
                            child: Text(
                              l10n.inboxEnhancementNoActivity,
                              style: Theme.of(context).textTheme.bodyMedium
                                  ?.copyWith(color: t.textSecondary),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                if (activity.isNotEmpty)
                  padded(rows(activity, t.accent, activity: true), bottom: 32),
              ],
            ),
          );
        },
      ),
    );
  }

  Future<void> _markRead(List<AttentionInboxEntry> snapshot) async {
    if (_reading) return;
    setState(() => _reading = true);
    final actions = ref.read(attentionInboxActionsProvider);
    var pendingSync = false;
    for (final entry in snapshot.where((entry) => entry.isUnread)) {
      try {
        await actions.acknowledge(entry);
      } on Object {
        pendingSync = true;
      }
    }
    if (!mounted) return;
    setState(() => _reading = false);
    if (pendingSync) {
      _showMessage(
        AppLocalizations.of(context).attentionSavedLocallySyncPending,
      );
    }
  }

  /// Hides [snapshot] at once and dismisses it for good when Undo expires.
  Future<void> _clear(
    List<AttentionInboxEntry> snapshot, {
    required String cleared,
  }) async {
    if (_clearing || snapshot.isEmpty) return;
    final l10n = AppLocalizations.of(context);
    final actions = ref.read(attentionInboxActionsProvider);
    final keys = snapshot.map(_snapshotKey).toSet();
    setState(() {
      _clearing = true;
      _hiddenSnapshots.addAll(keys);
    });
    // Delay durable dismissal until Undo expires. The existing broker API has
    // no undismiss operation; reversing a completed sync would be dishonest.
    var undone = false;
    final notice = ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(cleared),
        duration: const Duration(seconds: 5),
        persist: MediaQuery.accessibleNavigationOf(context),
        showCloseIcon: true,
        action: SnackBarAction(
          label: l10n.inboxEnhancementUndo,
          onPressed: () {
            undone = true;
          },
        ),
      ),
    );
    await notice.closed;
    if (undone) {
      if (mounted) {
        setState(() {
          _hiddenSnapshots.removeAll(keys);
          _clearing = false;
        });
      }
      return;
    }
    try {
      final result = await actions.clearAll(
        AttentionInboxSections(
          actionRequired: const [],
          maintenance: const [],
          resolved: snapshot,
        ),
      );
      if (mounted && result.hasPendingSync) {
        _showMessage(
          AppLocalizations.of(context).attentionSavedLocallySyncPending,
        );
      }
    } on Object {
      if (mounted) {
        _showMessage(AppLocalizations.of(context).attentionPageClearFailed);
      }
    } finally {
      if (mounted) {
        setState(() {
          _hiddenSnapshots.removeAll(keys);
          _clearing = false;
        });
      }
    }
  }

  void _showMessage(String message) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }
}

class _AttentionSectionHeader extends StatelessWidget {
  const _AttentionSectionHeader({
    required this.title,
    required this.count,
    required this.accent,
  });
  final String title;
  final int count;
  final Color accent;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Row(
      children: [
        StatusDot(color: accent, size: 8),
        const SizedBox(width: 8),
        Flexible(
          child: SectionHeader(
            title,
            padding: EdgeInsets.zero,
            color: context.tokens.textPrimary,
          ),
        ),
        const SizedBox(width: 8),
        Text(
          '$count',
          style: Theme.of(context).textTheme.labelMedium?.copyWith(
            color: context.tokens.textSecondary,
          ),
        ),
      ],
    ),
  );
}

class _AttentionEventCard extends ConsumerWidget {
  const _AttentionEventCard({
    required this.entry,
    required this.accent,
    required this.relativeTimeFor,
    required this.wide,
    this.activity = false,
    super.key,
  });

  final AttentionInboxEntry entry;
  final Color accent;
  final bool activity;

  /// Whether the actions fit beside the text instead of under it.
  final bool wide;

  /// "2m ago" for a timestamp, on the app clock; the page refreshes it.
  final String Function(int epochMs) relativeTimeFor;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final event = entry.event;
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final secondary = theme.textTheme.labelMedium?.copyWith(
      color: tokens.textSecondary,
    );
    final sessionStatus = _sessionStatus(event, l10n);
    final summary = event.summary?.trim() ?? '';
    // A request's or an outcome's summary says what its status line does.
    final showSummary =
        summary.isNotEmpty && (sessionStatus == null || event.isSyncDegraded);
    final time = Text(relativeTimeFor(event.updatedAt), style: secondary);
    final destination = _destination;
    final open = destination == null
        ? null
        : () => _open(context, ref, destination);
    final actions = [
      if (open != null)
        TextButton(
          key: Key('attention-open-${event.id}'),
          style: const ButtonStyle(
            minimumSize: WidgetStatePropertyAll(Size(0, 40)),
            padding: WidgetStatePropertyAll(
              EdgeInsets.symmetric(horizontal: 8),
            ),
          ),
          onPressed: open,
          child: Text(
            event.isQuestionRequired || event.isPermissionRequired
                ? l10n.inboxEnhancementReply
                : event.isRunFinished || event.isGoalFinished
                ? l10n.inboxEnhancementReview
                : l10n.foregroundAttentionOpen,
          ),
        ),
      if (!wide) const Spacer(),
      if (activity && entry.isUnread)
        IconButton(
          key: Key('attention-mark-read-${event.id}'),
          tooltip: l10n.inboxEnhancementMarkRead,
          onPressed: () => _markRead(context, ref),
          icon: const Icon(Icons.done, size: 18),
        ),
      IconButton(
        key: Key('attention-dismiss-${event.id}'),
        tooltip: l10n.attentionPageDismiss,
        onPressed: () => _dismiss(context, ref),
        icon: const Icon(Icons.close, size: 18),
      ),
    ];
    final text = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Text(
                sessionStatus == null
                    ? _eventTitle(event, l10n)
                    : _sessionTitle(event, l10n),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: tokens.textPrimary,
                  // Read history recedes; anything else still wants a look.
                  fontWeight: activity && !entry.isUnread
                      ? FontWeight.w400
                      : FontWeight.w600,
                ),
              ),
            ),
            if (!wide) ...[const SizedBox(width: 8), time],
          ],
        ),
        const SizedBox(height: 4),
        Text(
          [?sessionStatus, _metadata(context, ref)].join(' · '),
          style: secondary,
        ),
        if (showSummary) ...[
          const SizedBox(height: 4),
          Text(
            summary,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.bodySmall?.copyWith(
              color: tokens.textSecondary,
            ),
          ),
        ],
      ],
    );
    return Material(
      key: Key('attention-event-${event.id}'),
      type: MaterialType.transparency,
      child: InkWell(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
        onTap: open,
        child: Padding(
          padding: EdgeInsetsDirectional.fromSTEB(12, 12, 4, wide ? 12 : 0),
          child: Row(
            crossAxisAlignment: wide
                ? CrossAxisAlignment.center
                : CrossAxisAlignment.start,
            children: [
              if (event.agent case final agent?)
                UsageAgentLogo(tool: agent, size: 20)
              else
                Icon(Icons.notifications_outlined, color: accent, size: 20),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Padding(
                      padding: EdgeInsetsDirectional.only(end: wide ? 0 : 8),
                      // Selection takes the row's taps over its text; this
                      // gives a plain tap back.
                      child: SelectableTapRegion(onTap: open, child: text),
                    ),
                    if (!wide)
                      // The button's own padding is outside the text edge.
                      Transform.translate(
                        offset: const Offset(-8, 0),
                        child: Row(children: actions),
                      ),
                  ],
                ),
              ),
              if (wide) ...[
                const SizedBox(width: 16),
                time,
                const SizedBox(width: 8),
                ...actions,
              ],
            ],
          ),
        ),
      ),
    );
  }

  String? get _destination {
    final action = entry.event.action;
    return attentionDestination(
      actionKind: action.kind,
      tool: action.tool,
      sessionId: action.sessionId,
    );
  }

  String _metadata(BuildContext context, WidgetRef ref) {
    final event = entry.event;
    final parts = <String>[];
    String? parentTitle;
    // Reuse an already-owned roster; opening the inbox must not start another
    // roster client merely to decorate notifications from other servers.
    final container = ProviderScope.containerOf(context, listen: false);
    if (container.exists(sessionListControllerProvider)) {
      final roster = ref.watch(sessionListControllerProvider);
      if (roster.source == RosterSource.ofProfile(entry.profile)) {
        final tool = event.action.tool ?? event.agent;
        final id = event.action.sessionId ?? event.sessionId;
        final session = roster.sessions
            .where((row) => row.tool == tool && row.id == id)
            .firstOrNull;
        if (session != null) {
          if (session.projectName?.trim().isNotEmpty ?? false) {
            parts.add(session.projectName!.trim());
          }
          final parent = SessionRosterLineage.build(
            roster.sessions,
          ).parentFor(session);
          if (parent != null) {
            parentTitle = knownSessionTitle([
              parent.title,
            ], sessionId: parent.id);
          }
        } else {
          final rows = roster.cachedRoster?.snapshot.rows;
          final cached = rows
              ?.where((row) => row.tool == tool && row.sessionId == id)
              .firstOrNull;
          if (cached != null) {
            if (cached.projectName?.trim().isNotEmpty ?? false) {
              parts.add(cached.projectName!.trim());
            }
            final parentId = cached.parentThreadId;
            if (parentId != null) {
              final parent = rows
                  ?.where(
                    (row) =>
                        row.tool == tool &&
                        row.machine == cached.machine &&
                        (row.nativeId == parentId || row.sessionId == parentId),
                  )
                  .firstOrNull;
              if (parent != null) {
                parentTitle = knownSessionTitle([
                  parent.title,
                ], sessionId: parent.sessionId);
              }
            }
          }
        }
      }
    }
    if (event.agent?.trim().isNotEmpty ?? false) {
      parts.add(
        attentionToolDisplayName(event.agent, AppLocalizations.of(context)),
      );
    }
    parts.add(entry.profile.displayName);
    if (parentTitle != null) {
      parts.add(
        AppLocalizations.of(context).inboxEnhancementSubagentOf(parentTitle),
      );
    }
    return parts.join(' · ');
  }

  /// Opens [destination] on the event's own server, then marks it read.
  ///
  /// Everything is looked up first and nothing waits for the read: reading a
  /// completion moves it out of its section, which unmounts this row, and an
  /// open that checked the row after that went nowhere.
  Future<void> _open(
    BuildContext context,
    WidgetRef ref,
    String destination,
  ) async {
    final messenger = ScaffoldMessenger.maybeOf(context);
    final router = GoRouter.of(context);
    final actions = ref.read(attentionInboxActionsProvider);
    final servers = ref.read(brokerProfileManagerControllerProvider);
    final switchFailed = AppLocalizations.of(
      context,
    ).brokerProfileActivateFailed;
    try {
      await servers.setActiveProfile(
        entry.profile.id,
        expectedProfile: entry.profile,
      );
    } on BrokerProfileManagerException {
      // The same notice the server switcher shows. Nothing is opened: the
      // event's session lives on a server this device could not switch to.
      if (messenger != null && messenger.mounted) {
        messenger.showSnackBar(SnackBar(content: Text(switchFailed)));
      }
      return;
    }
    router.go(destination);
    if (!entry.isUnread) return;
    try {
      await actions.acknowledge(entry);
    } on Object {
      // Read here already; the mutation drain retries the post.
    }
  }

  Future<void> _markRead(BuildContext context, WidgetRef ref) async {
    final warn = _syncWarning(context);
    try {
      await ref.read(attentionInboxActionsProvider).acknowledge(entry);
    } on Object {
      warn();
    }
  }

  Future<void> _dismiss(BuildContext context, WidgetRef ref) async {
    // Resolved before the await: a dismissed row leaves the inbox at once, so
    // by the time the server's failure returns this row's context is gone.
    final warn = _syncWarning(context);
    try {
      await ref.read(attentionInboxActionsProvider).dismiss(entry);
    } on Object catch (_) {
      warn();
    }
  }

  /// The "saved here, syncs later" notice, bound to the page's messenger
  /// rather than to this row, which may be gone when it is needed.
  VoidCallback _syncWarning(BuildContext context) {
    final messenger = ScaffoldMessenger.maybeOf(context);
    final message = AppLocalizations.of(
      context,
    ).attentionSavedLocallySyncPending;
    return () {
      if (messenger == null || !messenger.mounted) return;
      messenger.showSnackBar(SnackBar(content: Text(message)));
    };
  }

  /// What happened in the session, or null when the event is not about one.
  static String? _sessionStatus(AttentionEvent event, AppLocalizations l10n) {
    final sessionId = event.action.sessionId ?? event.sessionId;
    if (sessionId == null || sessionId.trim().isEmpty) return null;
    if (event.isSyncDegraded) return l10n.foregroundAttentionSyncDegraded;
    if (!event.isPermissionRequired &&
        !event.isQuestionRequired &&
        !event.isGoalFinished &&
        !event.isRunFinished &&
        !event.isRunFailed) {
      return null;
    }
    final type = attentionNotificationTypeOf(event);
    return type == null ? null : attentionNotificationTitle(type, l10n);
  }

  static String _sessionTitle(AttentionEvent event, AppLocalizations l10n) {
    final title = event.sessionTitle?.trim() ?? '';
    return title.isEmpty ? l10n.foregroundAttentionUntitledSession : title;
  }

  static String _eventTitle(AttentionEvent event, AppLocalizations l10n) {
    final title = event.title.trim();
    if (title.isNotEmpty) return title;
    return switch (event.kind) {
      'scheduled-send' => l10n.attentionPageScheduledSent,
      'scheduled-send-failed' => l10n.attentionPageScheduledFailed,
      _ => l10n.attentionPageFallbackTitle,
    };
  }
}

class _EmptyAttentionInbox extends StatelessWidget {
  const _EmptyAttentionInbox();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                Icons.notifications_none_rounded,
                size: 52,
                color: tokens.accent,
              ),
              const SizedBox(height: 16),
              SelectionArea(
                child: Column(
                  children: [
                    Text(
                      l10n.attentionPageEmptyTitle,
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.titleLarge,
                    ),
                    const SizedBox(height: 8),
                    Text(
                      l10n.attentionPageEmptyBody,
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                        color: tokens.textSecondary,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _AttentionError extends StatelessWidget {
  const _AttentionError({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.error_outline, size: 40),
            const SizedBox(height: 12),
            SelectableText(message, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            FilledButton(onPressed: onRetry, child: Text(l10n.retry)),
          ],
        ),
      ),
    );
  }
}
