import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_inbox_controller.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/add_server_sheet.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_pane.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_status_mark.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_status_registry.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_quota.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_server_usage.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_usage_figures.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/server_scope_selector.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_server_switcher.dart';
import 'package:cosyncing_client/src/features/usage/data/usage_report_api.dart';
import 'package:cosyncing_client/src/features/usage/model/usage_format.dart';
import 'package:cosyncing_client/src/features/usage/model/usage_period.dart';
import 'package:cosyncing_client/src/features/usage/view/usage_report_page.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show OverflowBoxFit;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Running and waiting use the source-qualified roster before sidebar filters.
/// Every broker window includes old active sessions; the delta feed supplies
/// freshness even when no session is attached. Overview adds no roster request.
final AutoDisposeProvider<ListSessionsResponse?>
workspaceOverviewRosterProvider = Provider.autoDispose<ListSessionsResponse?>((
  ref,
) {
  final source = RosterSource.of(ref.watch(activeBrokerProfileProvider));
  final state = ref.watch(
    sessionListControllerProvider.select(
      (state) => (
        source: state.source,
        sessions: state.sessions,
        revision: state.revision,
        rosterComplete: state.rosterComplete,
        status: state.status,
        cached: state.cachedRoster != null,
        machine: state.machine,
      ),
    ),
  );
  if (source == null ||
      state.source != source ||
      state.cached ||
      state.status == SessionListStatus.error ||
      state.status == SessionListStatus.loading) {
    return null;
  }
  final statuses = ref.watch(sessionStatusRegistryProvider);
  return ListSessionsResponse(
    sessions: statuses.source == source
        ? statuses.apply(state.sessions)
        : state.sessions,
    machine: state.machine,
    revision: state.revision,
    complete: state.rosterComplete,
  );
});

/// Composite roster keys of Overview rows that own a working subagent.
///
/// Subagents never appear on Overview themselves; the session that spawned
/// them owns their work. A background subagent keeps working after its
/// parent's own turn has ended, so the parent's canonical status reads idle
/// while the child row carries the work. The roster shows that parent as
/// Working through its lineage rollup. Overview has to agree, so it lifts
/// such a parent to Running too.
///
/// Only `working` lifts. A subagent's request belongs to its parent agent and
/// never becomes Home input (see the attention policy). An orphan subagent,
/// whose parent the roster does not hold, stays off Overview.
///
/// Derived once per roster, not on every queue-filter change.
final AutoDisposeProvider<Set<String>> workspaceOverviewSubagentOwnersProvider =
    Provider.autoDispose<Set<String>>((ref) {
      final sessions = ref.watch(workspaceOverviewRosterProvider)?.sessions;
      if (sessions == null ||
          !sessions.any(
            (session) =>
                session.origin == SessionOrigin.subagent &&
                session.status == SessionStatus.working,
          )) {
        return const <String>{};
      }
      final lineage = SessionRosterLineage.build(sessions);
      final owners = <String>{};
      for (final session in sessions) {
        if (session.origin != SessionOrigin.subagent ||
            session.status != SessionStatus.working) {
          continue;
        }
        // The lineage has already cut cycles, so every walk ends at a root.
        var key = lineage.parentKeyOf(sessionCompositeRosterKey(session));
        while (key != null) {
          final ancestor = lineage.sessionForKey(key);
          if (ancestor == null) break;
          if (ancestor.origin != SessionOrigin.subagent) {
            owners.add(key);
            break;
          }
          key = lineage.parentKeyOf(key);
        }
      }
      return owners;
    });

/// Status Overview counts, filters and shows for a non-subagent [session].
///
/// Its canonical status, except that an idle session in [subagentOwners]
/// reads working. See [workspaceOverviewSubagentOwnersProvider].
SessionStatus _overviewStatus(
  SessionInfo session,
  Set<String> subagentOwners,
) =>
    session.status == SessionStatus.idle &&
        subagentOwners.contains(sessionCompositeRosterKey(session))
    ? SessionStatus.working
    : session.status;

/// Unread completion cues use the durable inbox scoped to the exact broker.
final workspaceUnreadCompletionKeysProvider =
    NotifierProvider<WorkspaceUnreadCompletionKeys, Set<String>>(
      WorkspaceUnreadCompletionKeys.new,
    );

/// The source-qualified `tool/id` keys with an unread completion.
///
/// Compared by value: every inbox refresh recomputes the set, and an unchanged
/// set must not rebuild the workspace, its tabs and the roster.
class WorkspaceUnreadCompletionKeys extends Notifier<Set<String>> {
  @override
  Set<String> build() {
    final source = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final inbox = ref.watch(attentionInboxProvider);
    if (source == null || inbox.isLoading || inbox.hasError) return const {};
    return {
      for (final entry in inbox.valueOrNull?.all ?? <AttentionInboxEntry>[])
        if (RosterSource.ofProfile(entry.profile) == source &&
            entry.isUnread &&
            (entry.event.isRunFinished || entry.event.isGoalFinished) &&
            entry.event.dismissedAt == null &&
            entry.event.agent != null &&
            entry.event.sessionId != null)
          '${entry.event.agent}/${entry.event.sessionId}',
    };
  }

  @override
  bool updateShouldNotify(Set<String> previous, Set<String> next) =>
      !setEquals(previous, next);
}

// No union filter: one that meant waiting plus unread here, and waiting,
// unread and failures on Notifications, read as a fourth category.
enum _OverviewFilter { working, input, completions }

/// Workspace landing page. Unknown data is never represented by a zero.
class WorkspaceOverview extends ConsumerStatefulWidget {
  /// Creates the source-scoped landing page.
  const WorkspaceOverview({required this.onOpen, super.key});

  /// Opens a live session or a cached completion identity.
  final ValueChanged<SessionRef> onOpen;

  @override
  ConsumerState<WorkspaceOverview> createState() => _WorkspaceOverviewState();
}

class _WorkspaceOverviewState extends ConsumerState<WorkspaceOverview> {
  _OverviewFilter _filter = _OverviewFilter.input;
  bool _allServers = true;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final profile = ref.watch(activeBrokerProfileProvider);
    final response = ref.watch(workspaceOverviewRosterProvider);
    final rosterLoading = ref.watch(
      sessionListControllerProvider.select(
        (state) => state.status == SessionListStatus.loading,
      ),
    );
    // Subagents report to their parent. Roster visibility preferences can
    // expose their rows, but Home tracks sessions that need the user's
    // attention. A working subagent keeps its idle parent Running.
    final subagentOwners = ref.watch(workspaceOverviewSubagentOwnersProvider);
    SessionStatus statusOf(SessionInfo session) =>
        _overviewStatus(session, subagentOwners);
    final sessions = response?.sessions
        .where((session) => session.origin != SessionOrigin.subagent)
        .toList();
    final inbox = ref.watch(attentionInboxProvider);
    final completions = inbox.isLoading || inbox.hasError
        ? null
        : inbox.valueOrNull?.all
              .where(
                (entry) =>
                    RosterSource.ofProfile(entry.profile) ==
                        RosterSource.of(profile) &&
                    entry.isUnread &&
                    (entry.event.isRunFinished || entry.event.isGoalFinished) &&
                    entry.event.dismissedAt == null,
              )
              .toList();
    final knownRunning = sessions
        ?.where((session) => statusOf(session) == SessionStatus.working)
        .length;
    final knownWaiting = sessions
        ?.where((session) => statusOf(session) == SessionStatus.needsInput)
        .length;
    // A partial inventory can prove a positive count, but not an empty one.
    final running = response?.complete == false && knownRunning == 0
        ? null
        : knownRunning;
    final waiting = response?.complete == false && knownWaiting == 0
        ? null
        : knownWaiting;
    final rows =
        sessions
            ?.where(
              (session) => switch (_filter) {
                _OverviewFilter.working =>
                  statusOf(session) == SessionStatus.working,
                _OverviewFilter.input =>
                  statusOf(session) == SessionStatus.needsInput,
                _OverviewFilter.completions => false,
              },
            )
            .toList() ??
        <SessionInfo>[];
    final showCompletions = _filter == _OverviewFilter.completions;
    final narrow = MediaQuery.sizeOf(context).width < 600;
    final theme = Theme.of(context);
    final multiple = ref.watch(savedServersProvider).length > 1;
    Widget machineButton(VoidCallback onTap) => TextButton(
      key: const Key('workspace-overview-machine'),
      // Its icon lines up with the page text on a phone.
      style: narrow
          ? TextButton.styleFrom(padding: const EdgeInsets.only(right: 8))
          : null,
      onPressed: onTap,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          ServerIcon(profile, size: 16),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              profile?.displayName ?? l10n.workspaceNoMachine,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (multiple) ...[
            const SizedBox(width: 4),
            const StrokeIcon(StrokeGlyph.chevronDown, size: 16),
          ],
        ],
      ),
    );
    void manage() => context.go(brokerDevicesSettingsRoute);
    final machine = multiple
        ? WorkspaceServerSwitcher(
            activeSubtitle: null,
            onAddServer: () => showAddServerChoices(context),
            onManageServers: manage,
            minMenuWidth: 240,
            builder: (_, toggle) => machineButton(toggle),
          )
        : machineButton(manage);
    final scope = ServerScopeSelector(
      all: _allServers,
      compact: true,
      onChanged: (all) => setState(() => _allServers = all),
    );
    final filterLabels = {
      _OverviewFilter.working: l10n.workspaceRunning,
      _OverviewFilter.input: l10n.workspaceWaiting,
      _OverviewFilter.completions: l10n.workspaceUnreadCompletions,
    };
    final queueCount =
        rows.length + (showCompletions ? completions?.length ?? 0 : 0);
    return SingleChildScrollView(
      key: const Key('workspace-overview'),
      padding: EdgeInsets.fromLTRB(
        narrow ? 16 : 48,
        narrow ? 24 : 44,
        narrow ? 16 : 48,
        24,
      ),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 1020),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          MaterialLocalizations.of(context)
                              .formatFullDate(ref.watch(usageNowProvider)())
                              .toUpperCase(),
                          style: theme.textTheme.labelMedium?.copyWith(
                            color: tokens.textTertiary,
                            letterSpacing: 0.84,
                          ),
                        ),
                        const SizedBox(height: 12),
                        Text(
                          l10n.workspaceOverviewHeading,
                          style: theme.textTheme.displaySmall?.copyWith(
                            fontSize: narrow ? 30 : 36,
                            fontWeight: FontWeight.w400,
                            letterSpacing: -1.1,
                            height: 1.2,
                            color: tokens.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 8),
                        Text(
                          l10n.workspaceOverviewIntro,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: tokens.textSecondary,
                          ),
                        ),
                      ],
                    ),
                  ),
                  if (!narrow) ...[
                    const SizedBox(width: 16),
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 240),
                          child: machine,
                        ),
                        if (multiple) ...[
                          const SizedBox(height: 8),
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 320),
                            child: scope,
                          ),
                        ],
                      ],
                    ),
                  ],
                ],
              ),
              if (narrow) ...[
                const SizedBox(height: 8),
                if (multiple)
                  Wrap(
                    alignment: WrapAlignment.spaceBetween,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 8,
                    children: [
                      ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 160),
                        child: machine,
                      ),
                      scope,
                    ],
                  )
                else
                  machine,
              ],
              SizedBox(height: narrow && multiple ? 24 : 40),
              if (multiple) ...[
                OverviewServerUsage(all: _allServers),
                const SizedBox(height: 32),
                _Heading(
                  l10n.serverSessionsOn(
                    profile?.displayName ?? l10n.workspaceNoMachine,
                  ),
                ),
                const SizedBox(height: 16),
              ],
              // The counts' hover fill reaches past the column so their text
              // stays aligned with the heading above.
              LayoutBuilder(
                builder: (context, constraints) => OverflowBox(
                  fit: OverflowBoxFit.deferToChild,
                  minWidth: constraints.maxWidth + 24,
                  maxWidth: constraints.maxWidth + 24,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(
                        child: _Count(
                          key: const Key('workspace-overview-count-running'),
                          label: l10n.workspaceRunning,
                          detail: l10n.workspaceRunningDetail,
                          value: running,
                          mark: const SessionStatusMark(
                            SessionStatus.working,
                            animate: false,
                            size: 14,
                          ),
                          selected: _filter == _OverviewFilter.working,
                          onTap: () =>
                              setState(() => _filter = _OverviewFilter.working),
                        ),
                      ),
                      SizedBox(width: narrow ? 4 : 16),
                      Expanded(
                        child: _Count(
                          key: const Key('workspace-overview-count-waiting'),
                          label: l10n.workspaceWaiting,
                          detail: l10n.workspaceWaitingDetail,
                          value: waiting,
                          mark: const SessionStatusMark(
                            SessionStatus.needsInput,
                            size: 14,
                          ),
                          selected: _filter == _OverviewFilter.input,
                          onTap: () =>
                              setState(() => _filter = _OverviewFilter.input),
                        ),
                      ),
                      SizedBox(width: narrow ? 4 : 16),
                      Expanded(
                        child: _Count(
                          key: const Key(
                            'workspace-overview-count-completions',
                          ),
                          label: l10n.workspaceUnreadCompletions,
                          detail: l10n.workspaceCompletionsDetail,
                          value: completions?.length,
                          mark: StatusDot(color: tokens.statusError, size: 8),
                          selected: _filter == _OverviewFilter.completions,
                          onTap: () => setState(
                            () => _filter = _OverviewFilter.completions,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              if (response == null)
                _Note(
                  text: rosterLoading
                      ? l10n.workspaceLoading
                      : l10n.workspaceStateUnavailable,
                ),
              if (response == null && !rosterLoading)
                Align(
                  alignment: Alignment.centerLeft,
                  child: _QuietLink(
                    label: l10n.retry,
                    onTap: () {
                      ref
                        ..invalidate(workspaceOverviewRosterProvider)
                        ..invalidate(
                          usageReportProvider((
                            period: UsagePeriod.today,
                            offset: 0,
                          )),
                        )
                        ..read(sessionListControllerProvider.notifier).load();
                    },
                  ),
                ),
              if (response?.complete == false)
                _Note(text: l10n.workspacePartialRoster),
              const SizedBox(height: 32),
              if (!multiple) ...[
                const _TodayUsage(),
                const SizedBox(height: 32),
              ],
              OverviewQuota(all: multiple && _allServers),
              const SizedBox(height: 36),
              Row(
                children: [
                  Expanded(
                    child: Row(
                      children: [
                        Flexible(child: _Heading(filterLabels[_filter]!)),
                        if (sessions != null) ...[
                          const SizedBox(width: 8),
                          Text(
                            queueCount.toString(),
                            key: const Key('workspace-overview-queue-count'),
                            style: theme.textTheme.labelMedium?.copyWith(
                              color: tokens.textTertiary,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  _QueueFilter(
                    value: _filter,
                    labels: filterLabels,
                    onChanged: (value) => setState(() => _filter = value),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              for (final session in rows)
                _QueueRow(
                  tool: session.tool,
                  title:
                      knownSessionTitle([
                        session.title,
                      ], sessionId: session.id) ??
                      l10n.sessionDetailTitleUntitled,
                  context: [
                    if (session.cwd case final cwd? when cwd.isNotEmpty)
                      _lastPathSegment(cwd),
                    sessionToolLabel(l10n, session.tool),
                  ].join(' · '),
                  trailing: SessionStatusMark(
                    statusOf(session),
                    showLabel: true,
                  ),
                  onTap: () => widget.onOpen(SessionRef.fromSession(session)),
                ),
              if (showCompletions)
                for (final entry in completions ?? <AttentionInboxEntry>[])
                  _QueueRow(
                    tool: entry.event.agent ?? '',
                    title: entry.event.sessionTitle ?? entry.event.title,
                    context: entry.event.summary ?? '',
                    trailing: StatusDot(color: tokens.statusError, size: 8),
                    onTap:
                        entry.event.agent == null ||
                            entry.event.sessionId == null
                        ? () => context.go(attentionRoute)
                        : () => widget.onOpen(
                            SessionRef.cachedIdentity(
                              tool: entry.event.agent!,
                              id: entry.event.sessionId!,
                              title:
                                  entry.event.sessionTitle ?? entry.event.title,
                            ),
                          ),
                  ),
              if (sessions != null &&
                  (response?.complete ?? true) &&
                  rows.isEmpty &&
                  (!showCompletions ||
                      (completions != null && completions.isEmpty)))
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 36),
                  child: Text(
                    l10n.workspaceNothingHere,
                    textAlign: TextAlign.center,
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ),
              const SizedBox(height: 32),
              _BesideLink(
                gap: 16,
                lead: Text(
                  l10n.workspaceCompletionReadNote,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: tokens.textTertiary,
                  ),
                ),
                link: _QuietLink(
                  glyph: StrokeGlyph.bell,
                  label: l10n.notificationsTitle,
                  onTap: () => context.go(attentionRoute),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _lastPathSegment(String path) {
  final parts = path.split(RegExp(r'[\\/]')).where((part) => part.isNotEmpty);
  return parts.isEmpty ? path : parts.last;
}

/// A section title in the demo's heading weight: ink, not the accent tint.
class _Heading extends StatelessWidget {
  const _Heading(this.text);

  final String text;

  @override
  Widget build(BuildContext context) => Text(
    text,
    maxLines: 1,
    overflow: TextOverflow.ellipsis,
    style: Theme.of(context).textTheme.titleMedium?.copyWith(
      fontSize: 17,
      fontWeight: FontWeight.w700,
      letterSpacing: -0.2,
      color: context.tokens.textPrimary,
    ),
  );
}

/// [lead] filling a row beside a [link] that takes at most half its width,
/// so a large text size shortens the link instead of overflowing the row.
class _BesideLink extends StatelessWidget {
  const _BesideLink({required this.lead, required this.link, this.gap = 0});

  final Widget lead;
  final Widget link;
  final double gap;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => Row(
      children: [
        Expanded(child: lead),
        if (gap > 0) SizedBox(width: gap),
        ConstrainedBox(
          constraints: BoxConstraints(maxWidth: constraints.maxWidth / 2),
          child: link,
        ),
      ],
    ),
  );
}

/// A borderless secondary action: muted text, optional line icon, a hover
/// fill. The overview's links are this, never an accent-coloured button.
class _QuietLink extends StatelessWidget {
  const _QuietLink({
    required this.label,
    required this.onTap,
    this.glyph,
    this.trailingGlyph,
    super.key,
  });

  final String label;
  final VoidCallback onTap;
  final StrokeGlyph? glyph;
  final StrokeGlyph? trailingGlyph;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final radius = BorderRadius.circular(tokens.radiusMd);
    final leading = glyph;
    final trailing = trailingGlyph;
    return Material(
      color: Colors.transparent,
      borderRadius: radius,
      child: InkWell(
        borderRadius: radius,
        hoverColor: tokens.surface2,
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (leading != null) ...[
                StrokeIcon(leading, size: 14, color: tokens.textSecondary),
                const SizedBox(width: 8),
              ],
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.labelMedium?.copyWith(
                    color: tokens.textSecondary,
                  ),
                ),
              ),
              if (trailing != null) ...[
                const SizedBox(width: 4),
                StrokeIcon(trailing, size: 12, color: tokens.textTertiary),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// The queue's filter: a quiet trigger naming the current choice, and a menu.
class _QueueFilter extends StatelessWidget {
  const _QueueFilter({
    required this.value,
    required this.labels,
    required this.onChanged,
  });

  final _OverviewFilter value;
  final Map<_OverviewFilter, String> labels;
  final ValueChanged<_OverviewFilter> onChanged;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    return MenuAnchor(
      menuChildren: [
        for (final entry in labels.entries)
          MenuItemButton(
            key: Key('workspace-overview-filter-${entry.key.name}'),
            leadingIcon: SizedBox.square(
              dimension: 16,
              child: entry.key == value
                  ? Icon(Icons.check, size: 16, color: tokens.accent)
                  : null,
            ),
            onPressed: () => onChanged(entry.key),
            child: Text(entry.value),
          ),
      ],
      builder: (context, controller, child) => ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 200),
        child: _QuietLink(
          key: const Key('workspace-overview-filter'),
          label: labels[value]!,
          trailingGlyph: StrokeGlyph.chevronDown,
          onTap: () =>
              controller.isOpen ? controller.close() : controller.open(),
        ),
      ),
    );
  }
}

/// One queue row: harness mark, title over its context, state, and an arrow.
class _QueueRow extends StatelessWidget {
  const _QueueRow({
    required this.tool,
    required this.title,
    required this.context,
    required this.trailing,
    required this.onTap,
  });

  final String tool;
  final String title;
  final String context;
  final Widget trailing;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final radius = BorderRadius.circular(tokens.radiusMd);
    final line = this.context;
    return Semantics(
      button: true,
      child: Material(
        color: Colors.transparent,
        borderRadius: radius,
        child: InkWell(
          borderRadius: radius,
          hoverColor: tokens.surface2,
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Row(
              children: [
                Container(
                  width: 32,
                  height: 32,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: tokens.surface2,
                    borderRadius: BorderRadius.circular(tokens.radiusMd),
                  ),
                  // The context line already names the agent.
                  child: ExcludeSemantics(
                    child: SessionHarnessLogo(tool: tool, size: 16),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      MarqueeText(
                        title,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: tokens.textPrimary,
                        ),
                      ),
                      if (line.isNotEmpty) ...[
                        const SizedBox(height: 4),
                        Text(
                          line,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: tokens.textTertiary,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                trailing,
                const SizedBox(width: 16),
                StrokeIcon(
                  StrokeGlyph.arrowRight,
                  size: 16,
                  color: tokens.textTertiary,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Count extends StatelessWidget {
  const _Count({
    required this.label,
    required this.detail,
    required this.value,
    required this.mark,
    required this.selected,
    required this.onTap,
    super.key,
  });
  final String label;
  final String detail;
  final int? value;

  /// The glyph rows of this kind carry, as a legend.
  final Widget mark;
  final bool selected;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final narrow = MediaQuery.sizeOf(context).width < 600;
    final radius = BorderRadius.circular(tokens.radiusLg);
    return Semantics(
      selected: selected,
      button: true,
      child: Material(
        color: selected ? tokens.surface2 : Colors.transparent,
        borderRadius: radius,
        child: InkWell(
          onTap: onTap,
          borderRadius: radius,
          hoverColor: tokens.surface2,
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    // The label beside it says the same.
                    ExcludeSemantics(child: mark),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        label,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          fontSize: 13,
                          color: tokens.textSecondary,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  value?.toString() ?? '—',
                  style: theme.textTheme.displayMedium?.copyWith(
                    fontSize: narrow ? 40 : 48,
                    fontWeight: FontWeight.w400,
                    letterSpacing: -2,
                    height: 1.35,
                    color: tokens.textPrimary,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
                Text(
                  detail,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: tokens.textTertiary,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _TodayUsage extends ConsumerWidget {
  const _TodayUsage();
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final locale = Localizations.localeOf(context).toLanguageTag();
    final reading = ref.watch(
      usageReportProvider((period: UsagePeriod.today, offset: 0)),
    );
    final report = reading.isLoading || reading.hasError
        ? null
        : reading.valueOrNull?.report;
    final available =
        report != null &&
        !report.needsTokdashUpgrade &&
        report.range.recognized &&
        !(report.coverage?.isEmpty ?? false);
    final active = available ? report.activeTime : null;
    final tokenValue = available
        ? formatCompactCount(report.totals.tokens, locale: locale)
        : '—';
    final runtimeValue = active?.activeMsSum == null
        ? '—'
        : formatUsageAgentTime(active!.activeMsSum!, locale: locale);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _BesideLink(
          lead: _Heading(l10n.workspaceToday),
          link: _QuietLink(
            key: const Key('workspace-overview-usage-details'),
            label: l10n.workspaceUsageDetails,
            trailingGlyph: StrokeGlyph.arrowRight,
            onTap: () => context.go('$usageReportRoute?period=today'),
          ),
        ),
        const SizedBox(height: 24),
        OverviewUsageFigures([
          (l10n.workspaceTimeShort, runtimeValue),
          (l10n.usageTokensLabel, tokenValue),
          (
            l10n.workspaceCostUsd,
            available
                ? formatUsageCost(
                    report.totals.cost,
                    locale: locale,
                    compact: true,
                  )
                : '—',
          ),
          (
            l10n.usageStatMessages,
            available
                ? formatCompactCount(report.totals.requests, locale: locale)
                : '—',
          ),
        ]),
        if (!available)
          _Note(
            text: reading.isLoading
                ? l10n.workspaceLoading
                : (report?.needsTokdashUpgrade ?? false)
                ? usageTokdashUpgradeText(l10n, report!.runtime)
                : l10n.usageUnavailable,
          ),
        if (available && active == null)
          _Note(text: l10n.workspaceRuntimeUnavailable),
        if (available && report.isPartial)
          _Note(
            text: l10n.workspacePartialUsage(report.sourceErrors.join(', ')),
          ),
      ],
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({required this.text});
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 8),
    child: Text(
      text,
      style: Theme.of(
        context,
      ).textTheme.bodySmall?.copyWith(color: context.tokens.textTertiary),
    ),
  );
}
