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
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_search.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_pane.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pin_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_window_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/session_navigation.dart';
import 'package:cosyncing_client/src/features/settings/controller/session_visibility_controller.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Deliberately independent of Overview. Retained across drawer dismissals.
final allServerRosterSelectedProvider = StateProvider<bool>((_) => false);

typedef _Reading = ({
  ListSessionsResponse roster,
  List<RosterPin> pins,
  String window,
});

/// Every other server's sessions. The one in use keeps its own live roster.
final AutoDisposeStreamProvider<ServerReads<_Reading>> _others =
    StreamProvider.autoDispose<ServerReads<_Reading>>((
      ref,
    ) {
      if (!watchServerReadVisibility(ref)) return const Stream.empty();
      final window = ref.watch(sessionRosterWindowProvider).valueOrNull;
      if (window == null) return const Stream.empty();
      final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
      final profiles = ref
          .watch(savedServersProvider)
          .where((p) => RosterSource.ofProfile(p) != active)
          .toList();
      final db = ref.watch(appDatabaseProvider);
      return readServers<_Reading>(
        ref,
        profiles,
        (client, source) async {
          final local =
              await DevicePins(db, source).read() ?? const <RosterPin>[];
          final query = local.any((pin) => pin.tool != null)
              ? 'all'
              : window.queryValue;
          final roster = (await client.listSessionsConditional(
            window: query,
          )).response;
          if (roster == null) return null;
          // Other servers are read-only here. Migrate on activation.
          final pins = <RosterPin>{};
          try {
            if ((await client.getBrokerHealth()).supportsPins) {
              pins.addAll((await client.getPins()).items);
            }
          } on Object {
            // A peer without Drive can still read the roster.
          }
          return (
            roster: roster,
            pins: {...pins, ...local}.toList(),
            window: query,
          );
        },
        unfinished: (response) => !response.roster.complete,
      );
    });

/// A read-only roster of every server that answers. Only opening a row
/// activates its source.
class AllServerRoster extends ConsumerStatefulWidget {
  /// Creates the opt-in grouped roster.
  const AllServerRoster({
    required this.searchFocusNode,
    required this.onOpenSession,
    required this.onNewProject,
    required this.onRefresh,
    super.key,
  });

  /// Shares the frame's search shortcut.
  final FocusNode searchFocusNode;

  /// Runs after the destination working set has hydrated.
  final ValueChanged<SessionRef> onOpenSession;

  /// Opens the project on its owning server.
  final ValueChanged<SessionProjectGroup> onNewProject;

  /// Refreshes the active source's ordinary roster.
  final Future<void> Function() onRefresh;

  @override
  ConsumerState<AllServerRoster> createState() => _AllServerRosterState();
}

class _AllServerRosterState extends ConsumerState<AllServerRoster> {
  late final _search = TextEditingController(
    text: ref.read(rosterFiltersProvider).query,
  );
  final _collapsed = <RosterSource>{};
  final _expanded = <(RosterSource, RosterPin)>{};
  final _collapsedSearch = <(RosterSource, RosterPin)>{};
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
    ref.invalidate(_others);
  }

  @override
  void dispose() {
    _search.dispose();
    _expiry?.cancel();
    super.dispose();
  }

  Future<void> _open(
    BrokerProfile profile,
    String window, {
    SessionInfo? session,
    SessionProjectGroup? project,
  }) => _openOn(
    profile,
    window,
    session: session == null ? null : SessionRef.fromSession(session),
    open: () => session == null
        ? widget.onNewProject(project!)
        : widget.onOpenSession(SessionRef.fromSession(session)),
  );

  /// Opens a conversation saved on this device, also while its server does
  /// not answer.
  Future<void> _openSaved(SavedMatches found, String messageKey) async {
    final profile = ref
        .read(savedServersProvider)
        .where((p) => RosterSource.ofProfile(p).storageKey == found.scope)
        .firstOrNull;
    if (profile == null) return;
    await _openOn(
      profile,
      SessionRosterQueryWindow.any.queryValue,
      saved: true,
      session: SessionRef.cachedIdentity(
        tool: found.session.tool,
        id: found.session.sessionId,
        title: found.title,
      ),
      open: () => openSavedMatch(ref, found, messageKey, widget.onOpenSession),
    );
  }

  Future<void> _openOn(
    BrokerProfile profile,
    String window, {
    required SessionRef? session,
    required VoidCallback open,
    bool saved = false,
  }) async {
    if (_pending) return;
    final wanted = captureWorkspaceNavigation(context, ref);
    final destination = RosterSource.ofProfile(profile);
    setState(() => _pending = true);
    try {
      final servers = ref.read(brokerProfileManagerControllerProvider);
      var ok = await servers.switchToAvailable(
        profile,
        session: session == null ? null : (tool: session.tool, id: session.id),
        window: window,
        stillWanted: wanted,
      );
      if (!wanted()) return;
      if (!ok && saved) {
        await servers.setActiveProfile(profile.id, expectedProfile: profile);
        if (!wanted()) return;
        ok = true;
      }
      if (ok) {
        await ref.read(openSessionsControllerProvider.future);
        if (!wanted() ||
            RosterSource.of(ref.read(activeBrokerProfileProvider)) !=
                destination) {
          return;
        }
        open();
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
        persist: MediaQuery.accessibleNavigationOf(context),
        showCloseIcon: true,
        action: SnackBarAction(
          label: l.retry,
          onPressed: () {
            if (mounted) {
              unawaited(
                _openOn(
                  profile,
                  window,
                  session: session,
                  open: open,
                  saved: saved,
                ),
              );
            }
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
    final window =
        ref.watch(sessionRosterWindowProvider).valueOrNull ??
        SessionRosterQueryWindow.last7Days;
    final filters = ref
        .watch(rosterFiltersProvider)
        .copyWith(
          activity: rosterActivityWindow(window),
          customDays: window.days,
        );
    final query = filters.query.trim().toLowerCase();
    final now = ref.read(appClockProvider)();
    final active = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final state = ref.watch(sessionListControllerProvider);
    // A switch, a window change or a new saved server can start a fresh
    // batch without remounting this sidebar.
    ref.listen(_others, (_, next) {
      if (!next.isLoading && next.hasValue && next.requireValue.isEmpty) _arm();
    });
    final snapshots = ref.watch(_others);
    final results = snapshots.isLoading || snapshots.hasError
        ? null
        : snapshots.valueOrNull;
    final preferences =
        ref.watch(sessionVisibilityControllerProvider).valueOrNull ??
        const SessionVisibilityPreferences();
    final groups = <Widget>[];
    final counted = <(List<SessionInfo>, String)>[];
    var loading = false;
    var unreadable = 0;

    for (final profile in ref.watch(savedServersProvider)) {
      final source = RosterSource.ofProfile(profile);
      final current = active == source;
      final reading = results?[source];
      final pending = current
          ? state.source != source || state.status == SessionListStatus.loading
          : reading == null && !snapshots.hasError;
      final unavailable = current
          ? state.cachedRoster != null ||
                state.status == SessionListStatus.error
          : reading?.value == null;
      if (pending) {
        loading = true;
        continue;
      }
      if (unavailable) {
        unreadable++;
        continue;
      }
      final complete = current
          ? state.rosterComplete
          : reading?.value?.roster.complete ?? false;
      final sessions = current
          ? ref.watch(rosterSessionsProvider)
          : reading!.value!.roster.sessions;
      final name = profile.displayName.toLowerCase();
      final term = query
          .split(RegExp(r'\s+'))
          .where((word) => !name.contains(word))
          .join(' ');
      counted.add((sessions, term));
      final wireWindow = reading?.value?.window ?? window.queryValue;
      final pins = current
          ? ref.watch(sessionPinsProvider)?.items
          : reading?.value?.pins;
      final projection = SessionRosterProjection.build(
        pins: pins ?? const [],
        complete: complete,
        sessions: sessions,
        preferences: preferences,
        filters: filters.copyWith(query: term),
        now: now,
        ungroupedLabel: l.sessionRosterOtherSessions,
      );
      int updated(SessionRosterRow row) =>
          row.session.updatedAt ?? row.session.createdAt ?? 0;
      final rows = [for (final group in projection.groups) ...group.rows]
        ..sort((a, b) => updated(b).compareTo(updated(a)));
      final projects = {
        for (final group in projection.groups)
          for (final row in group.rows) row.key: group.label,
      };
      final needs =
          [
            ...projection.groups,
            ...projection.pinned.values.whereType<SessionProjectGroup>(),
          ].fold<int>(
            0,
            (n, group) => n + group.needsInputCount,
          );
      final searching = filters.isSearching;
      if (searching && rows.isEmpty && projection.pinned.isEmpty && complete) {
        continue;
      }
      final collapsed = !searching && _collapsed.contains(source);
      final initial = searching ? 20 : 2;
      final limit = _limits[source] ?? initial;
      final more = (rows.length - limit).clamp(0, 20);
      final note = !current && _stale
          ? l.serverRosterStale
          : rows.isEmpty && projection.pinned.isEmpty && complete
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
                          color: tokens.accent,
                        ),
                      if (!complete)
                        const Padding(
                          padding: EdgeInsets.symmetric(horizontal: 4),
                          child: _FindingSessions(),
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
              if (projection.pinned.isNotEmpty)
                ...serverPinEntries(
                  context,
                  projection,
                  expanded: (pin) => term.isEmpty
                      ? _expanded.contains((source, pin))
                      : !_collapsedSearch.contains((source, pin)),
                  toggle: (pin) => setState(() {
                    final target = term.isEmpty ? _expanded : _collapsedSearch;
                    if (!target.add((source, pin))) {
                      target.remove((source, pin));
                    }
                  }),
                  onNew: (project) =>
                      unawaited(_open(profile, wireWindow, project: project)),
                  sessionRow: (row, label) => _SessionRow(
                    key: ValueKey((source, row.key)),
                    row: row,
                    project: label,
                    onTap: () =>
                        _open(profile, wireWindow, session: row.session),
                  ),
                ),
              for (final row in rows.take(limit))
                _SessionRow(
                  key: ValueKey((source, row.key)),
                  row: row,
                  project: projects[row.key] ?? l.sessionRosterOtherSessions,
                  onTap: () => _open(profile, wireWindow, session: row.session),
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
    final servers = {
      for (final profile in ref.watch(savedServersProvider))
        RosterSource.ofProfile(profile).storageKey: profile.displayName,
    };
    return ListView(
      primary: false,
      children: [
        RosterSearchBar(
          fieldKey: const Key('server-roster-search'),
          hintText: l.serverRosterSearch,
          filters: filters,
          counts: (filters) {
            final statuses = <SessionStatus, int>{};
            final tools = <String, int>{};
            var kept = 0;
            for (final (sessions, term) in counted) {
              final part = countRosterSessions(
                sessions,
                preferences: preferences,
                filters: filters.copyWith(query: term),
                now: now,
              );
              kept += part.kept;
              for (final MapEntry(:key, :value) in part.statuses.entries) {
                statuses[key] = (statuses[key] ?? 0) + value;
              }
              for (final MapEntry(:key, :value) in part.tools.entries) {
                tools[key] = (tools[key] ?? 0) + value;
              }
            }
            return (kept: kept, statuses: statuses, tools: tools);
          },
          searchController: _search,
          searchFocusNode: widget.searchFocusNode,
          onChanged: (next) {
            _limits.clear();
            _collapsedSearch.clear();
            ref.read(rosterFiltersProvider.notifier).state = next;
            final windows = ref.read(sessionRosterWindowProvider.notifier);
            final wanted = rosterQueryWindow(next.activity, next.customDays);
            if (next.span case final span?) {
              if (span != filters.span) windows.reach(span, now);
            } else if (wanted != window || filters.span != null) {
              unawaited(windows.setWindow(wanted));
            }
          },
        ),
        Row(
          children: [
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                rosterTimeLabel(context, filters),
                key: const Key('server-roster-window'),
                style: theme.labelSmall,
              ),
            ),
            IconButton(
              key: const Key('server-roster-refresh'),
              tooltip: l.refresh,
              icon: const StrokeIcon(StrokeGlyph.refresh, size: 16),
              onPressed: () {
                _reload();
                unawaited(widget.onRefresh());
              },
            ),
          ],
        ),
        if (_pending) const LinearProgressIndicator(minHeight: 2),
        ...groups,
        if (loading)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Text(
              l.workspaceLoading,
              key: const Key('server-roster-loading'),
              style: theme.bodySmall?.copyWith(color: tokens.textSecondary),
            ),
          )
        else if (groups.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Text(
              unreadable > 0 && !filters.isSearching
                  ? l.serverRosterNoneReachable
                  : l.sessionRosterFilteredEmpty,
              style: theme.bodySmall?.copyWith(color: tokens.textSecondary),
            ),
          ),
        SavedConversationMatches(
          query: filters.query,
          scopes: servers.keys.toSet(),
          serverName: (scope) => servers[scope] ?? '',
          onOpen: (found, messageKey) =>
              unawaited(_openSaved(found, messageKey)),
        ),
      ],
    );
  }
}

/// Turns while a server is still finding its sessions.
///
/// A server whose agent never answers stays incomplete, so the spinner gives
/// way to a still mark that keeps the same explanation.
class _FindingSessions extends StatefulWidget {
  const _FindingSessions();

  @override
  State<_FindingSessions> createState() => _FindingSessionsState();
}

class _FindingSessionsState extends State<_FindingSessions> {
  late final Timer _limit;
  bool _turning = true;

  @override
  void initState() {
    super.initState();
    _limit = Timer(const Duration(seconds: 30), () {
      if (mounted) setState(() => _turning = false);
    });
  }

  @override
  void dispose() {
    _limit.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final color = context.tokens.textSecondary;
    return Tooltip(
      message: AppLocalizations.of(context).serverRosterPartial,
      child: SizedBox.square(
        key: const Key('server-roster-finding'),
        dimension: 16,
        child: _turning
            ? CircularProgressIndicator(strokeWidth: 2, color: color)
            : Icon(Icons.info_outline, size: 16, color: color),
      ),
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
            SessionHarnessLogo(
              tool: session.tool,
              size: 16,
              status: row.effectiveStatus,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  MarqueeText(title, style: theme.bodySmall),
                  const SizedBox(height: 4),
                  Text(
                    project,
                    style: theme.labelSmall?.copyWith(
                      color: tokens.textSecondary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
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
