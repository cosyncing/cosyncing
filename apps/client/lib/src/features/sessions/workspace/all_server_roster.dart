import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/data/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_pane.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_window_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/session_navigation.dart';
import 'package:cosyncing_client/src/features/settings/controller/session_visibility_controller.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Deliberately independent of Overview. Retained across drawer dismissals.
final allServerRosterSelectedProvider = StateProvider<bool>((_) => false);

final _query = StateProvider<String>((_) => '');
final _filter = StateProvider<SessionStatus?>((_) => null);

final AutoDisposeProvider<bool> _useLiveRoster = Provider.autoDispose<bool>(
  (ref) =>
      ref.watch(sessionRosterWindowProvider).valueOrNull ==
      SessionRosterQueryWindow.last7Days,
);

final AutoDisposeStreamProvider<ServerReads<ListSessionsResponse>> _recent =
    StreamProvider.autoDispose<ServerReads<ListSessionsResponse>>((
      ref,
    ) {
      if (!watchServerReadVisibility(ref)) return const Stream.empty();
      final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
      final live = ref.watch(_useLiveRoster);
      final profiles = ref
          .watch(savedServersProvider)
          .where((p) => !live || RosterSource.ofProfile(p) != active)
          .toList();
      return readServers<ListSessionsResponse>(
        ref,
        profiles,
        (client) async =>
            (await client.listSessionsConditional(window: '7d')).response,
      );
    });

/// A read-only seven-day roster. Only opening a row activates its source.
class AllServerRoster extends ConsumerStatefulWidget {
  /// Creates the opt-in grouped roster.
  const AllServerRoster({
    required this.searchFocusNode,
    required this.onOpenSession,
    required this.onRefresh,
    super.key,
  });

  /// Shares the frame's search shortcut.
  final FocusNode searchFocusNode;

  /// Runs after the destination working set has hydrated.
  final ValueChanged<SessionRef> onOpenSession;

  /// Refreshes the active source's ordinary roster.
  final Future<void> Function() onRefresh;

  @override
  ConsumerState<AllServerRoster> createState() => _AllServerRosterState();
}

class _AllServerRosterState extends ConsumerState<AllServerRoster> {
  late final _search = TextEditingController(text: ref.read(_query));
  final _collapsed = <RosterSource>{};
  final _limits = <RosterSource, int>{};
  bool _pending = false;
  bool _stale = false;
  Timer? _expiry;

  void _arm() {
    _expiry?.cancel();
    if (_stale) setState(() => _stale = false);
    _expiry = Timer(const Duration(minutes: 5), () {
      if (mounted) setState(() => _stale = true);
    });
  }

  void _reload() {
    ref.invalidate(_recent);
  }

  @override
  void dispose() {
    _search.dispose();
    _expiry?.cancel();
    super.dispose();
  }

  Future<void> _open(BrokerProfile profile, SessionInfo session) async {
    if (_pending) return;
    final wanted = captureWorkspaceNavigation(context, ref);
    final destination = RosterSource.ofProfile(profile);
    final entry = SessionRef.fromSession(session);
    setState(() => _pending = true);
    try {
      final ok = await ref
          .read(brokerProfileManagerControllerProvider)
          .switchToAvailable(
            profile,
            session: (tool: entry.tool, id: entry.id),
            stillWanted: wanted,
          );
      if (!wanted()) return;
      if (ok) {
        await ref.read(openSessionsControllerProvider.future);
        if (!wanted() ||
            RosterSource.of(ref.read(activeBrokerProfileProvider)) !=
                destination) {
          return;
        }
        widget.onOpenSession(entry);
        return;
      }
    } on Object {
      // A store failure cannot open a tab against a different owner.
    } finally {
      if (mounted) setState(() => _pending = false);
    }
    if (!mounted || !wanted()) return;
    final l = AppLocalizations.of(context);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(l.brokerProfileActivateFailed),
        action: SnackBarAction(
          label: l.retry,
          onPressed: () {
            if (mounted) unawaited(_open(profile, session));
          },
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final tokens = context.tokens;
    final theme = Theme.of(context).textTheme;
    final status = ref.watch(_filter);
    final query = ref.watch(_query).trim().toLowerCase();
    final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final state = ref.watch(sessionListControllerProvider);
    final live = ref.watch(_useLiveRoster);
    // A switch, a window change or a new saved server can start a fresh
    // batch without remounting this sidebar.
    ref.listen(_recent, (_, next) {
      if (!next.isLoading && next.hasValue && next.requireValue.isEmpty) _arm();
    });
    final snapshots = ref.watch(_recent);
    final results = snapshots.isLoading || snapshots.hasError
        ? null
        : snapshots.valueOrNull;
    final preferences =
        ref.watch(sessionVisibilityControllerProvider).valueOrNull ??
        const SessionVisibilityPreferences();
    final groups = <Widget>[];

    for (final profile in ref.watch(savedServersProvider)) {
      final source = RosterSource.ofProfile(profile);
      final current = active == source;
      final shared = current && live;
      final reading = results?[source];
      final pending = shared
          ? state.source != source || state.status == SessionListStatus.loading
          : reading == null && !snapshots.hasError;
      final unavailable = shared
          ? state.cachedRoster != null ||
                state.status == SessionListStatus.error
          : reading?.value == null;
      final complete = shared
          ? state.rosterComplete
          : reading?.value?.complete ?? false;
      final sessions = pending || unavailable
          ? const <SessionInfo>[]
          : shared
          ? ref.watch(rosterSessionsProvider)
          : reading!.value!.sessions;
      final name = profile.displayName.toLowerCase();
      final term = query
          .split(RegExp(r'\s+'))
          .where((word) => !name.contains(word))
          .join(' ');
      final projection = SessionRosterProjection.build(
        sessions: sessions,
        preferences: preferences,
        filters: SessionRosterFilters(query: term, status: status),
        ungroupedLabel: l.sessionRosterOtherSessions,
      );
      int updated(SessionRosterRow row) =>
          row.session.updatedAt ?? row.session.createdAt ?? 0;
      final rows = [...projection.visibleRows]
        ..sort((a, b) => updated(b).compareTo(updated(a)));
      final projects = {
        for (final group in projection.groups)
          for (final row in group.rows) row.key: group.label,
      };
      final needs = projection.groups.fold<int>(
        0,
        (n, group) => n + group.needsInputCount,
      );
      final searching = query.isNotEmpty || status != null;
      if (searching && rows.isEmpty && !pending && !unavailable && complete) {
        continue;
      }
      final collapsed = !searching && _collapsed.contains(source);
      final initial = searching ? 20 : 2;
      final limit = _limits[source] ?? initial;
      final more = (rows.length - limit).clamp(0, 20);
      final note = pending
          ? l.workspaceLoading
          : unavailable
          ? l.sessionControlUnavailable
          : !complete
          ? l.serverPartial
          : !shared && _stale
          ? l.serverRosterStale
          : rows.isEmpty
          ? l.sessionRosterFilteredEmpty
          : null;
      groups.add(
        Column(
          key: ValueKey(source),
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              expanded: !collapsed,
              button: true,
              child: InkWell(
                key: Key('server-group-${profile.id}'),
                onTap: searching
                    ? null
                    : () => setState(() {
                        if (!_collapsed.add(source)) _collapsed.remove(source);
                      }),
                borderRadius: BorderRadius.circular(tokens.radiusMd),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    vertical: 12,
                    horizontal: 4,
                  ),
                  child: Row(
                    children: [
                      ServerIcon(profile, size: 16),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          profile.displayName,
                          style: theme.labelLarge,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (current)
                        Icon(
                          Icons.check,
                          size: 16,
                          semanticLabel: l.brokerProfileActive,
                          color: tokens.accentInk,
                        ),
                      if (needs > 0)
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 4),
                          child: Text(
                            needs.toString(),
                            semanticsLabel:
                                '${l.sessionRosterStatusNeedsInput} $needs',
                            style: theme.labelMedium?.copyWith(
                              color: tokens.statusNeedsInput,
                            ),
                          ),
                        ),
                      if (!searching)
                        StrokeIcon(
                          StrokeGlyph.chevronDown,
                          size: 16,
                          quarterTurns: collapsed ? 3 : 0,
                        ),
                    ],
                  ),
                ),
              ),
            ),
            if (note != null)
              Text(
                note,
                style: theme.bodySmall?.copyWith(color: tokens.textSecondary),
              ),
            if (!collapsed) ...[
              for (final row in rows.take(limit))
                _SessionRow(
                  key: ValueKey((source, row.key)),
                  row: row,
                  project: projects[row.key] ?? l.sessionRosterOtherSessions,
                  onTap: () => _open(profile, row.session),
                ),
              if (rows.length > initial)
                TextButton(
                  onPressed: () => setState(() {
                    if (more == 0) {
                      _limits.remove(source);
                    } else {
                      _limits[source] = limit + more;
                    }
                  }),
                  child: Text(
                    more == 0 ? l.serverShowLess : l.serverShowMore(more),
                  ),
                ),
            ],
          ],
        ),
      );
    }
    return ListView(
      primary: false,
      children: [
        Row(
          children: [
            Expanded(
              child: TextField(
                key: const Key('server-roster-search'),
                controller: _search,
                focusNode: widget.searchFocusNode,
                onChanged: (value) {
                  _limits.clear();
                  ref.read(_query.notifier).state = value;
                },
                style: theme.bodySmall,
                decoration: InputDecoration(
                  hintText: l.serverRosterSearch,
                  isDense: true,
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 12,
                  ),
                ),
              ),
            ),
            PopupMenuButton<SessionStatus?>(
              tooltip: l.sessionRosterFilterStatus,
              icon: Icon(
                Icons.filter_list,
                size: 18,
                color: status == null ? tokens.textSecondary : tokens.accentInk,
              ),
              itemBuilder: (context) => [
                for (final value in <SessionStatus?>[
                  null,
                  ...SessionStatus.values,
                ])
                  CheckedPopupMenuItem<SessionStatus?>(
                    checked: status == value,
                    value: value,
                    onTap: () {
                      _limits.clear();
                      ref.read(_filter.notifier).state = value;
                    },
                    child: Text(switch (value) {
                      null => l.sessionRosterAllStatuses,
                      SessionStatus.working => l.sessionRosterStatusWorking,
                      SessionStatus.needsInput =>
                        l.sessionRosterStatusNeedsInput,
                      SessionStatus.idle => l.sessionRosterStatusIdle,
                    }),
                  ),
              ],
            ),
          ],
        ),
        Row(
          children: [
            Expanded(
              child: Text(
                l.sessionRosterActivityLast7Days,
                style: theme.labelSmall,
              ),
            ),
            IconButton(
              tooltip: l.refresh,
              icon: const StrokeIcon(StrokeGlyph.refresh, size: 16),
              onPressed: () {
                _reload();
                if (live) unawaited(widget.onRefresh());
              },
            ),
          ],
        ),
        if (_pending) const LinearProgressIndicator(minHeight: 2),
        if (groups.isEmpty)
          Text(l.sessionRosterFilteredEmpty, style: theme.bodySmall),
        ...groups,
      ],
    );
  }
}

class _SessionRow extends StatelessWidget {
  const _SessionRow({
    required this.row,
    required this.project,
    required this.onTap,
    super.key,
  });
  final SessionRosterRow row;
  final String project;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final session = row.session;
    final theme = Theme.of(context).textTheme;
    final tokens = context.tokens;
    final title =
        knownSessionTitle([session.title], sessionId: session.id) ??
        AppLocalizations.of(context).sessionDetailTitleUntitled;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(tokens.radiusMd),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
        child: Row(
          children: [
            SessionHarnessLogo(tool: session.tool),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: theme.bodySmall,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 4),
                  Wrap(
                    spacing: 4,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(
                        project,
                        style: theme.labelSmall?.copyWith(
                          color: tokens.textSecondary,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (row.effectiveStatus != SessionStatus.idle)
                        sessionStatusPill(
                          context,
                          row.effectiveStatus,
                          dense: true,
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
