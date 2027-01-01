import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/nav_badge_label.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/components/cosyncing_brand_mark.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_search.dart';
import 'package:cosyncing_client/src/features/sessions/list/new_session_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_tab_strip.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_freshness.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_pane.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_roster_disclosure.dart';
import 'package:cosyncing_client/src/features/sessions/list/sessions_empty_state.dart';
import 'package:cosyncing_client/src/features/sessions/roster/roster_freshness_slot.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_reveal_request.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_window_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/all_server_roster.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/server_scope_selector.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_overview.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_server_switcher.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_split_layout.dart';
import 'package:cosyncing_client/src/features/settings/controller/session_visibility_controller.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Which top-level destination the sidebar marks as current.
enum WorkspaceDestination {
  /// A session tab, or nothing the sidebar names.
  none,

  /// The Sessions Overview.
  overview,

  /// The Notifications inbox.
  notifications,

  /// Settings.
  settings,
}

/// The workspace sidebar: brand header, primary destinations, the session
/// roster, and one server-and-settings footer row.
///
/// Metrics follow the approved workspace demo on the 4pt grid. The header row
/// is exactly as tall as the session tab strip beside it so the two read as
/// one band.
class WorkspaceSidebar extends ConsumerStatefulWidget {
  /// Creates the sidebar.
  const WorkspaceSidebar({
    required this.width,
    required this.destination,
    required this.drawer,
    required this.unreadCount,
    required this.settingsAttention,
    required this.canCreateSession,
    required this.searchFocusNode,
    required this.onCollapse,
    required this.onNewSession,
    required this.onOverview,
    required this.onNotifications,
    required this.onSettings,
    required this.onAddServer,
    required this.onManageServers,
    required this.onOpenSession,
    required this.onOpenBeside,
    required this.onRefresh,
    super.key,
  });

  /// Below this width the brand mark drops out of the header.
  static const double compactWidth = 208;

  /// The sidebar's current width.
  final double width;

  /// The destination to mark as current.
  final WorkspaceDestination destination;

  /// Whether the sidebar is shown as a modal drawer.
  final bool drawer;

  /// Unread notification count.
  final int unreadCount;

  /// Whether Settings carries an available client update.
  final bool settingsAttention;

  /// Whether New session can start now.
  final bool canCreateSession;

  /// The roster search field's focus node, owned by the frame.
  final FocusNode searchFocusNode;

  /// Hides the sidebar (collapses it, or closes the drawer).
  final VoidCallback onCollapse;

  /// Starts New session, optionally inside a project.
  final void Function({SessionProjectGroup? project}) onNewSession;

  /// Shows the Overview.
  final VoidCallback onOverview;

  /// Opens Notifications.
  final VoidCallback onNotifications;

  /// Opens Settings.
  final VoidCallback onSettings;

  /// Starts adding a server from the footer's switcher.
  final VoidCallback onAddServer;

  /// Opens the server settings from the footer's switcher.
  final VoidCallback onManageServers;

  /// Opens a roster session.
  final ValueChanged<SessionRef> onOpenSession;

  /// Opens a roster session beside the one on screen.
  final ValueChanged<SessionRef> onOpenBeside;

  /// The freshness slot's explicit refresh.
  final Future<void> Function() onRefresh;

  @override
  ConsumerState<WorkspaceSidebar> createState() => _WorkspaceSidebarState();
}

class _WorkspaceSidebarState extends ConsumerState<WorkspaceSidebar> {
  // The roster is the sidebar's one expensive child. A new destination, unread
  // count or width rebuilds the sidebar without changing the roster, so the
  // roster widget is reused until its own inputs change. Its callbacks forward
  // to the current widget, so a reused roster never calls a stale one.
  _SidebarRoster? _roster;
  Object? _rosterInputs;

  void _newSession({SessionProjectGroup? project}) =>
      widget.onNewSession(project: project);

  void _openSession(SessionRef session) => widget.onOpenSession(session);

  void _openBeside(SessionRef session) => widget.onOpenBeside(session);

  Future<void> _refresh() => widget.onRefresh();

  _SidebarRoster _rosterFor(SessionListState listState) {
    final inputs = (
      listState,
      widget.searchFocusNode,
      widget.canCreateSession,
      widget.drawer,
    );
    if (_roster == null || inputs != _rosterInputs) {
      _roster = _SidebarRoster(
        listState: listState,
        searchFocusNode: widget.searchFocusNode,
        canCreateSession: widget.canCreateSession,
        drawer: widget.drawer,
        onNewSession: _newSession,
        onOpenSession: _openSession,
        onOpenBeside: _openBeside,
        onRefresh: _refresh,
      );
      _rosterInputs = inputs;
    }
    return _roster!;
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final listState = ref.watch(sessionListControllerProvider);
    final multiple = ref.watch(savedServersProvider).length > 1;
    final all = multiple && ref.watch(allServerRosterSelectedProvider);
    final roster = all
        ? AllServerRoster(
            searchFocusNode: widget.searchFocusNode,
            onOpenSession: _openSession,
            onNewProject: (project) => _newSession(project: project),
            onRefresh: _refresh,
          )
        : _rosterFor(listState);
    final content = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            height: widget.drawer
                ? OpenSessionsTabStrip.compactHeight
                : OpenSessionsTabStrip.height,
            child: Row(
              children: [
                const SizedBox(width: 8),
                if (widget.width >= WorkspaceSidebar.compactWidth) ...[
                  const CosyncingBrandMark(),
                  const SizedBox(width: 8),
                ],
                Expanded(
                  child: Text(
                    'cosyncing',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleLarge?.copyWith(
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.8,
                      color: tokens.textPrimary,
                    ),
                  ),
                ),
                // R0b: the same slot, in the same top-right position, that
                // Compact renders — so a rotation or resize never moves it
                // and never leaves two indicators describing one transition.
                RosterFreshnessSlot(
                  presentation: RosterFreshnessPresentation.fromListState(
                    listState,
                  ),
                  onRefresh: widget.onRefresh,
                ),
                _SidebarIconButton(
                  key: const Key('workspace-roster-collapse'),
                  tooltip: l10n.workspaceHideSidebar,
                  glyph: StrokeGlyph.panel,
                  onPressed: widget.onCollapse,
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          _SidebarNavRow(
            key: const Key('sessions-workspace-global-new'),
            glyph: StrokeGlyph.compose,
            label: l10n.newSessionTitle,
            onTap: widget.canCreateSession ? widget.onNewSession : null,
          ),
          _SidebarNavRow(
            key: const Key('sessions-workspace-overview'),
            glyph: StrokeGlyph.overview,
            label: l10n.workspaceOverview,
            selected: widget.destination == WorkspaceDestination.overview,
            onTap: widget.onOverview,
          ),
          _SidebarNavRow(
            key: const Key('sessions-workspace-attention'),
            glyph: StrokeGlyph.bell,
            label: l10n.notificationsTitle,
            selected: widget.destination == WorkspaceDestination.notifications,
            trailing: widget.unreadCount > 0
                ? navBadgeLabel(widget.unreadCount)
                : null,
            onTap: widget.onNotifications,
          ),
          const SizedBox(height: 10),
          if (multiple) ...[
            ServerScopeSelector(
              all: all,
              onChanged: (value) =>
                  ref.read(allServerRosterSelectedProvider.notifier).state =
                      value,
            ),
            const SizedBox(height: 8),
          ],
          Expanded(
            child: widget.drawer ? _DrawerNotices(child: roster) : roster,
          ),
          if (multiple) const WorkspaceQuickReturn(),
          _SidebarFooter(
            settingsAttention: widget.settingsAttention,
            selected: widget.destination == WorkspaceDestination.settings,
            onAddServer: widget.onAddServer,
            onManageServers: widget.onManageServers,
            onSettings: widget.onSettings,
          ),
        ],
      ),
    );
    return Material(
      color: tokens.sidebar,
      child: !multiple
          ? content
          : LayoutBuilder(
              builder: (context, constraints) {
                // Short drawers need space for roster search
                // and rows between the scope selector and the return shortcut.
                final minimum =
                    480 + MediaQuery.textScalerOf(context).scale(64);
                if (constraints.maxHeight >= minimum) return content;
                return SingleChildScrollView(
                  primary: false,
                  child: SizedBox(height: minimum, child: content),
                );
              },
            ),
    );
  }
}

/// Shows the notices of the roster in the drawer at its foot: the drawer
/// covers the window's own, Undo included.
class _DrawerNotices extends StatelessWidget {
  const _DrawerNotices({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final frame = Scaffold.maybeOf(context);
    return ScaffoldMessenger(
      child: Scaffold(
        backgroundColor: context.tokens.sidebar,
        primary: false,
        resizeToAvoidBottomInset: false,
        // A Scaffold answers Escape for its own drawer, and this one has none.
        body: Actions(
          actions: {
            DismissIntent: CallbackAction<DismissIntent>(
              onInvoke: (_) => frame?.closeDrawer(),
            ),
          },
          child: child,
        ),
      ),
    );
  }
}

/// The roster region: search, filters and the project list.
class _SidebarRoster extends ConsumerWidget {
  const _SidebarRoster({
    required this.listState,
    required this.searchFocusNode,
    required this.canCreateSession,
    required this.drawer,
    required this.onNewSession,
    required this.onOpenSession,
    required this.onOpenBeside,
    required this.onRefresh,
  });

  final SessionListState listState;
  final FocusNode searchFocusNode;
  final bool canCreateSession;

  /// Whether it sits in the drawer.
  final bool drawer;
  final void Function({SessionProjectGroup? project}) onNewSession;
  final ValueChanged<SessionRef> onOpenSession;
  final ValueChanged<SessionRef> onOpenBeside;
  final Future<void> Function() onRefresh;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final hasActiveBrokerClient = ref
        .watch(brokerClientProvider)
        .maybeWhen(data: (client) => client != null, orElse: () => false);
    final source = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final creationAvailability = ref
        .watch(sessionCreationReadyProvider)
        .availabilityFor(source);
    // Null while the stored preference rehydrates — never the shipped default.
    // Substituting it here named a window the reader had already changed.
    final queryWindow = ref.watch(sessionRosterWindowProvider).valueOrNull;
    // A narrowing window owns the sentence. "No sessions on this server yet"
    // is a claim about the server, and the roster asked about seven days — so
    // on a machine whose newest session is three weeks old that sentence was
    // simply false, and it pointed at New Session instead of at the filter
    // that was hiding everything.
    final emptyWindowMessage = sessionsEmptyWindowBody(l10n, queryWindow);
    final emptyRosterMessage =
        emptyWindowMessage ??
        switch (creationAvailability) {
          SessionCreationAvailability.checking =>
            l10n.sessionsWorkspaceEmptyCreationChecking,
          SessionCreationAvailability.available => l10n.sessionsWorkspaceEmpty,
          SessionCreationAvailability.unavailable =>
            l10n.sessionsWorkspaceEmptyCreationUnavailable,
          SessionCreationAvailability.failed =>
            l10n.sessionsWorkspaceEmptyCreationCheckFailed,
        };
    final onShowAllSessions = emptyWindowMessage == null
        ? null
        : () => unawaited(
            ref
                .read(sessionRosterWindowProvider.notifier)
                .setWindow(SessionRosterQueryWindow.any),
          );
    final activeKey = ref.watch(
      openSessionsControllerProvider.select(
        (open) => open.valueOrNull?.activeKey,
      ),
    );
    final revealRequest = ref.watch(sessionRosterRevealRequestProvider);
    return SessionListPane(
      leftSwipeHides: !drawer,
      // Outlives the pane: on a phone this pane sits in a drawer that is
      // disposed each time it closes, and opening a session closes it.
      disclosure: ref.watch(
        sessionRosterDisclosureProvider(source?.storageKey ?? ''),
      ),
      unreadCompletionKeys: ref.watch(workspaceUnreadCompletionKeysProvider),
      searchFocusNode: searchFocusNode,
      // The activity control displays its default while loading. The
      // explanatory copy waits for the actual query window.
      queryWindow: queryWindow ?? SessionRosterQueryWindow.last7Days,
      onQueryWindowChanged: (window) => unawaited(
        ref.read(sessionRosterWindowProvider.notifier).setWindow(window),
      ),
      sessions: ref.watch(rosterSessionsProvider),
      status: listState.status,
      rosterComplete: listState.rosterComplete,
      error: listState.error,
      cachedRoster: listState.cachedRoster,
      activeKey: activeKey,
      revealRequest:
          revealRequest?.sourceKey == source?.storageKey &&
              revealRequest?.sessionKey == activeKey
          ? revealRequest
          : null,
      onOpen: (session) => onOpenSession(SessionRef.fromSession(session)),
      rowMenu: (session) => [
        (
          key: const Key('session-menu-beside'),
          label: openBesideLabel(
            l10n,
            ref.read(workspaceSplitRoomProvider).way,
          ),
          act: () => onOpenBeside(SessionRef.fromSession(session)),
        ),
      ],
      onOpenSaved: (found, messageKey) =>
          openSavedMatch(ref, found, messageKey, onOpenSession),
      // A cached row opens on its exact identity, with the tab's status left
      // explicitly UNKNOWN — the snapshot stores no activity, so there is
      // nothing truthful to put there. `refreshMetadata` fills it in as soon
      // as the authoritative roster lands.
      onOpenCached: (identity) => onOpenSession(
        SessionRef.cachedIdentity(
          tool: identity.tool,
          id: identity.sessionId,
          title: identity.title,
        ),
      ),
      onNewProject: canCreateSession
          ? (project) => onNewSession(project: project)
          : null,
      onRenameProject: (project) =>
          unawaited(renameProjectAliasFromList(context, ref, project)),
      onRetry: onRefresh,
      emptyState: _RosterMessage(
        icon: Icons.inbox_outlined,
        message: !hasActiveBrokerClient
            ? l10n.sessionsEmptyBody
            : emptyRosterMessage,
        // Offered only when a window is what emptied the roster, and only
        // against a live server: with no client there is nothing to widen the
        // query against.
        actionLabel: hasActiveBrokerClient && onShowAllSessions != null
            ? l10n.sessionsEmptyWindowAction
            : null,
        onAction: hasActiveBrokerClient ? onShowAllSessions : null,
      ),
    );
  }
}

/// One primary destination row.
class _SidebarNavRow extends StatelessWidget {
  const _SidebarNavRow({
    required this.glyph,
    required this.label,
    required this.onTap,
    this.selected = false,
    this.trailing,
    super.key,
  });

  final StrokeGlyph glyph;
  final String label;
  final VoidCallback? onTap;
  final bool selected;
  final String? trailing;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final enabled = onTap != null;
    final color = enabled ? tokens.textPrimary : tokens.textTertiary;
    final radius = BorderRadius.circular(tokens.radiusMd);
    final badge = trailing;
    return Semantics(
      button: true,
      selected: selected,
      enabled: enabled,
      child: Material(
        color: selected ? tokens.surfaceHover : Colors.transparent,
        borderRadius: radius,
        child: InkWell(
          borderRadius: radius,
          hoverColor: tokens.sidebarFill,
          onTap: onTap,
          child: SizedBox(
            height: sidebarRowExtent(context),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: Row(
                children: [
                  StrokeIcon(glyph, color: color),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: color,
                        fontWeight: selected ? FontWeight.w600 : null,
                      ),
                    ),
                  ),
                  if (badge != null)
                    Text(
                      badge,
                      style: theme.textTheme.labelMedium?.copyWith(
                        color: tokens.textSecondary,
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// How many conversations the roster lists under its filters. Not the broker's
/// own number, which has every subagent and hidden session in it.
final _listedSessionsProvider = Provider<int>((ref) {
  final window =
      ref.watch(sessionRosterWindowProvider).valueOrNull ??
      SessionRosterQueryWindow.last7Days;
  return countRosterSessions(
    ref.watch(rosterSessionsProvider),
    preferences:
        ref.watch(sessionVisibilityControllerProvider).valueOrNull ??
        const SessionVisibilityPreferences(),
    filters: ref
        .watch(rosterFiltersProvider)
        .copyWith(
          query: '',
          activity: rosterActivityWindow(window),
          customDays: window.days,
        ),
    now: ref.read(appClockProvider)(),
  ).kept;
});

/// The footer: the server this client is showing, and Settings, on one row.
/// The server row opens the switcher above it.
class _SidebarFooter extends ConsumerWidget {
  const _SidebarFooter({
    required this.settingsAttention,
    required this.selected,
    required this.onAddServer,
    required this.onManageServers,
    required this.onSettings,
  });

  final bool settingsAttention;
  final bool selected;
  final VoidCallback onAddServer;
  final VoidCallback onManageServers;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final profile = ref.watch(activeBrokerProfileProvider);
    final status = ref.watch(
      sessionListControllerProvider.select((state) => state.status),
    );
    final subtitle = profile == null
        ? null
        : switch (status) {
            SessionListStatus.loaded => l10n.workspaceServerSessionCount(
              ref.watch(_listedSessionsProvider),
            ),
            SessionListStatus.error => l10n.sessionControlUnavailable,
            _ => l10n.connectionConnecting,
          };
    final radius = BorderRadius.circular(tokens.radiusMd);
    return Padding(
      padding: const EdgeInsets.only(top: 4, bottom: 12),
      child: Row(
        children: [
          Expanded(
            child: WorkspaceServerSwitcher(
              activeSubtitle: subtitle,
              onAddServer: onAddServer,
              onManageServers: onManageServers,
              builder: (context, toggle) => Material(
                color: Colors.transparent,
                borderRadius: radius,
                child: InkWell(
                  key: const Key('workspace-server-row'),
                  borderRadius: radius,
                  hoverColor: tokens.sidebarFill,
                  onTap: toggle,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: 44),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 4,
                      ),
                      child: LayoutBuilder(
                        builder: (context, row) => Row(
                          children: [
                            ServerIcon(
                              profile,
                              color: tokens.textPrimary,
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    profile?.displayName ??
                                        l10n.workspaceNoMachine,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: theme.textTheme.labelMedium
                                        ?.copyWith(
                                          color: tokens.textPrimary,
                                          fontWeight: FontWeight.w700,
                                        ),
                                  ),
                                  if (subtitle != null)
                                    Text(
                                      subtitle,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: theme.textTheme.labelSmall
                                          ?.copyWith(
                                            color: tokens.textTertiary,
                                          ),
                                    ),
                                  if (profile != null)
                                    WorkspaceRouteSubtitle(profile: profile),
                                ],
                              ),
                            ),
                            // Points the way the switcher opens, when the
                            // row is wide enough to name the server as well.
                            if (row.maxWidth >= 96) ...[
                              const SizedBox(width: 8),
                              StrokeIcon(
                                StrokeGlyph.chevronDown,
                                size: 14,
                                quarterTurns: 2,
                                color: tokens.textTertiary,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(width: 4),
          _SidebarIconButton(
            key: const Key('sessions-workspace-settings'),
            tooltip: l10n.settingsTitle,
            glyph: StrokeGlyph.settings,
            selected: selected,
            badge: settingsAttention,
            semanticLabel: settingsAttention
                ? l10n.settingsClientUpdateAvailableSemantics
                : null,
            onPressed: onSettings,
          ),
        ],
      ),
    );
  }
}

/// A 32dp line-icon button for sidebar chrome.
class _SidebarIconButton extends StatelessWidget {
  const _SidebarIconButton({
    required this.tooltip,
    required this.glyph,
    required this.onPressed,
    this.selected = false,
    this.badge = false,
    this.semanticLabel,
    super.key,
  });

  final String tooltip;
  final StrokeGlyph glyph;
  final VoidCallback? onPressed;
  final bool selected;
  final bool badge;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    return IconButton(
      tooltip: tooltip,
      onPressed: onPressed,
      style: IconButton.styleFrom(
        padding: EdgeInsets.zero,
        visualDensity: VisualDensity.standard,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        minimumSize: const Size.square(32),
        maximumSize: const Size.square(32),
        backgroundColor: selected ? tokens.surfaceHover : null,
        hoverColor: tokens.sidebarFill,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(tokens.radiusMd),
        ),
      ),
      icon: Semantics(
        label: semanticLabel,
        child: Badge(
          isLabelVisible: badge,
          child: StrokeIcon(
            glyph,
            color: selected ? tokens.textPrimary : tokens.textSecondary,
          ),
        ),
      ),
    );
  }
}

/// A centered icon + message for the roster's empty state.
class _RosterMessage extends StatelessWidget {
  const _RosterMessage({
    required this.icon,
    required this.message,
    this.actionLabel,
    this.onAction,
  });

  final IconData icon;
  final String message;

  /// Optional way out of the state the message describes. Rendered only when
  /// both this and [onAction] are present.
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final label = actionLabel;
    final action = onAction;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 40, color: tokens.textTertiary),
            const SizedBox(height: 12),
            SelectableText(
              message,
              textAlign: TextAlign.center,
              style: Theme.of(
                context,
              ).textTheme.bodyMedium?.copyWith(color: tokens.textSecondary),
            ),
            if (label != null && action != null) ...[
              const SizedBox(height: 12),
              FilledButton.tonalIcon(
                key: const Key('workspace-empty-show-all'),
                onPressed: action,
                icon: const Icon(Icons.history),
                label: Text(label),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
