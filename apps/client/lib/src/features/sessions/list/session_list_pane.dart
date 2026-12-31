import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/components/adaptive_picker.dart';
import 'package:cosyncing_client/src/design/state_mark_colors.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/errors/localized_user_facing_error.dart';
import 'package:cosyncing_client/src/errors/user_facing_error.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_search.dart';
import 'package:cosyncing_client/src/features/sessions/list/relative_time.dart';
import 'package:cosyncing_client/src/features/sessions/list/roster_swipe.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pin_actions.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_rename_region.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_roster_disclosure.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_status_mark.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_visibility_action.dart';
import 'package:cosyncing_client/src/features/sessions/roster/cached_roster_pane.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_identity.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_reveal_request.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_window_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/session_visibility_controller.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_participants.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart' show DateFormat;

part 'server_pin_entries.dart';
part 'session_roster_filter_panel.dart';

/// Runs the shared display-only project-alias flow from either roster layout.
Future<void> renameProjectAliasFromList(
  BuildContext context,
  WidgetRef ref,
  SessionProjectGroup project,
) async {
  final cwd = project.cwd;
  if (cwd == null || cwd.isEmpty) return;
  final l10n = AppLocalizations.of(context);
  // The alias exists only in this modal until the broker accepts it. An open
  // rename therefore defers a web-update handoff even before the user types;
  // closing it releases the hold and announces readiness.
  final next = await WebHandoffParticipants.instance.holdOpen(
    () => showDialog<String>(
      context: context,
      builder: (context) => _ProjectRenameDialog(initialName: project.label),
    ),
  );
  if (!context.mounted || next == null) return;
  final renamed = await ref
      .read(sessionListControllerProvider.notifier)
      .renameProject(cwd: cwd, name: next);
  if (!context.mounted) return;
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(
      content: Text(
        renamed
            ? next.trim().isEmpty
                  ? l10n.sessionProjectNameReset
                  : l10n.sessionProjectRenamed
            : l10n.sessionProjectRenameFailed,
      ),
    ),
  );
}

/// Display-alias editor for one project.
///
/// Save stays disabled only while the trimmed value equals the trimmed initial
/// label, so a no-op rename cannot submit. Trimmed-empty input is a valid
/// reset to the directory name — the helper copy discloses it — and submits
/// normally.
class _ProjectRenameDialog extends StatefulWidget {
  const _ProjectRenameDialog({required this.initialName});

  /// The current display label the dialog opens with.
  final String initialName;

  @override
  State<_ProjectRenameDialog> createState() => _ProjectRenameDialogState();
}

class _ProjectRenameDialogState extends State<_ProjectRenameDialog> {
  late final TextEditingController _controller = TextEditingController(
    text: widget.initialName,
  );

  bool get _changed => _controller.text.trim() != widget.initialName.trim();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.sessionProjectRename),
      content: TextFormField(
        key: const Key('project-rename-input'),
        controller: _controller,
        autofocus: true,
        decoration: InputDecoration(
          labelText: l10n.sessionProjectName,
          helperText: l10n.sessionProjectRenameHelp,
          helperMaxLines: 2,
        ),
        onChanged: (_) => setState(() {}),
        onFieldSubmitted: (value) {
          if (_changed) Navigator.of(context).pop(value);
        },
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.cancel),
        ),
        FilledButton(
          key: const Key('project-rename-confirm'),
          onPressed: _changed
              ? () => Navigator.of(context).pop(_controller.text)
              : null,
          child: Text(l10n.save),
        ),
      ],
    );
  }
}

/// The broker session roster as an embeddable, project-grouped pane.
///
/// Origin filtering and parent linkage use only exported [SessionInfo] fields.
/// Governing doc: `docs/architecture/client-ui.md`.
class SessionListPane extends ConsumerStatefulWidget {
  /// Creates a session list pane.
  const SessionListPane({
    required this.sessions,
    required this.activeKey,
    required this.onOpen,
    this.status = SessionListStatus.loaded,
    this.rosterComplete = true,
    this.visibilityPreferences,
    this.onNewProject,
    this.onRenameProject,
    this.onRefresh,
    this.onRetry,
    this.error,
    this.emptyState,
    this.cachedRoster,
    this.onOpenCached,
    this.onOpenSaved,
    this.queryWindow = SessionRosterQueryWindow.any,
    this.onQueryWindowChanged,
    this.searchFocusNode,
    this.now,
    this.unreadCompletionKeys = const <String>{},
    this.revealRequest,
    this.disclosure,
    this.leftSwipeHides = true,
    super.key,
  });

  /// Whether a left swipe hides a row like a right one does. False in the
  /// drawer, where a left swipe closes it.
  final bool leftSwipeHides;

  /// The full authoritative broker roster.
  final List<SessionInfo> sessions;

  /// Durable unread completions, source-qualified by the owner. Empty means
  /// every completion is read, including acknowledgements on another client.
  /// Loading/error states of the feed pass its current set (or empty).
  final Set<String> unreadCompletionKeys;

  /// Current roster fetch lifecycle.
  final SessionListStatus status;

  /// Missing pins can only be identified after a complete roster.
  final bool rosterComplete;

  /// Bounded last-known identity rows to stand in while [sessions] is empty and
  /// authoritative hydration is pending or unreachable (N3).
  ///
  /// Never merged into [sessions]: cached identity has no status, and the two
  /// are rendered by different widgets so a cached row cannot borrow the
  /// authoritative row's activity surfaces.
  final CachedRosterPresentation? cachedRoster;

  /// Opens one cached row by its exact identity.
  final ValueChanged<SessionRosterIdentity>? onOpenCached;

  /// Opens a conversation saved on this device at the message a search found.
  final void Function(SavedMatches found, String messageKey)? onOpenSaved;

  /// Active `tool/id` key, if any.
  final String? activeKey;

  /// Latest explicit open, qualified to this pane's broker by its owner.
  /// A fresh request reveals the same active child again; a retained request
  /// lets subsequent deliberate collapses survive ordinary rebuilds.
  final SessionRosterRevealRequest? revealRequest;

  /// Opens one session row.
  final ValueChanged<SessionInfo> onOpen;

  /// Where the saved project and child-subtree choices live. An owner whose
  /// pane is rebuilt while the workspace lives on — the phone drawer — passes
  /// one that outlives the pane; without it the choices last as long as this
  /// pane does.
  final SessionRosterDisclosure? disclosure;

  /// Optional deterministic preference source for embedded/test surfaces.
  ///
  /// When omitted, the device-global persisted setting is used.
  final SessionVisibilityPreferences? visibilityPreferences;

  /// Opens New Session scoped to a directory-backed project.
  final ValueChanged<SessionProjectGroup>? onNewProject;

  /// Requests a display-only alias edit for a directory-backed project.
  final ValueChanged<SessionProjectGroup>? onRenameProject;

  /// Optional pull-to-refresh callback.
  final Future<void> Function()? onRefresh;

  /// Retries a failed initial fetch.
  final Future<void> Function()? onRetry;

  /// Fetch failure when [status] is [SessionListStatus.error].
  final LocalizedFailure? error;

  /// Optional widget shown when the authoritative roster is empty.
  final Widget? emptyState;

  /// Broker query window represented by [sessions].
  final SessionRosterQueryWindow queryWindow;

  /// Requests a durable query-window change.
  final ValueChanged<SessionRosterQueryWindow>? onQueryWindowChanged;

  /// Focus node for the roster's search field, owned by the mounting surface.
  ///
  /// Exposed rather than kept private because the search shortcut
  /// (`AppShortcutId.focusRosterSearch`) is bound one layer up, where the
  /// roster's chords live — and a shortcut that cannot reach the field it
  /// names is a help-page row that does nothing. Optional: a surface that
  /// binds no chord passes nothing and the field manages its own focus.
  final FocusNode? searchFocusNode;

  /// Clock override for deterministic relative-time tests; the app clock
  /// ([appClockProvider]) otherwise.
  final DateTime Function()? now;

  @override
  ConsumerState<SessionListPane> createState() => _SessionListPaneState();
}

class _SessionListPaneState extends ConsumerState<SessionListPane> {
  static const _clockInterval = Duration(seconds: 30);

  Timer? _clock;
  AppLifecycleListener? _lifecycle;
  bool _appVisible = true;
  bool _tickerEnabled = false;
  DateTime? _relativeTimeNow;
  final Map<int, String> _relativeTimeLabels = <int, String>{};

  final SessionRosterDisclosure _ownDisclosure = SessionRosterDisclosure();

  /// The built widget of each leaf row, by the session it shows (see
  /// [_leafRow]).
  ///
  /// Every roster change rebuilds this pane, and with it every row on screen:
  /// one session going to working rebuilt the title, logo, tooltip and rename
  /// region of every other. A leaf row whose session and display inputs are
  /// unchanged gets back the very widget it was built from, so the framework
  /// skips it. Rows read their theme and locale in their own builds.
  final Expando<_KeptRosterRow> _keptRows = Expando('kept roster rows');

  SessionRosterDisclosure get _disclosure =>
      widget.disclosure ?? _ownDisclosure;

  /// Saved per-parent child-subtree choices. Absent means "follow the global
  /// background-session preference", which is what lets an explicit collapse
  /// close a subtree that preference is already revealing.
  Map<String, SessionChildExpansion> get _childExpansion =>
      _disclosure.childExpansion;

  /// Child-subtree choices made *while* a search/filter reveal is running. It
  /// fully replaces the saved map during the reveal and is discarded when the
  /// filters clear, so a saved collapse never blocks a search and a toggle made
  /// mid-search never rewrites the saved state.
  final Map<String, SessionChildExpansion> _revealChildExpansion = {};

  final TextEditingController _searchController = TextEditingController();
  late SessionRosterFilters _filters = ref
      .read(rosterFiltersProvider)
      .copyWith(query: '');
  Set<String> _readyToReviewKeys = const {};

  /// Project keys the user has explicitly expanded. Projects default to
  /// collapsed, so an initial or newly discovered key is closed until it is
  /// opened here. In memory only, like the per-parent child choices above.
  Set<String> get _expandedProjectKeys => _disclosure.expandedProjectKeys;

  /// Project keys the user collapsed again *while* a search/filter reveal was
  /// showing them. Discarded when the filters clear, so the saved expansion set
  /// above survives the reveal untouched.
  final Set<String> _revealCollapsedProjectKeys = <String>{};

  String? _revealedActiveKey;
  SessionRosterRevealRequest? _revealedRequest;
  final Set<String> _revealedActivePath = {};
  final Set<String> _navigationRevealKeys = {};

  DateTime get _now => widget.now?.call() ?? ref.read(appClockProvider)();

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onHide: () {
        _appVisible = false;
        _syncClock();
      },
      onShow: () {
        _appVisible = true;
        _syncClock();
        _tick(force: true);
      },
    );
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final enabled = TickerMode.valuesOf(context).enabled;
    if (_tickerEnabled == enabled) return;
    _tickerEnabled = enabled;
    _syncClock();
  }

  @override
  void dispose() {
    _clock?.cancel();
    _lifecycle?.dispose();
    _searchController.dispose();
    super.dispose();
  }

  void _syncClock() {
    _clock?.cancel();
    _clock = null;
    if (!_appVisible || !_tickerEnabled) return;
    _clock = Timer.periodic(_clockInterval, (_) => _tick());
  }

  void _tick({bool force = false}) {
    if (!mounted || !_appVisible || !_tickerEnabled) return;
    final l10n = AppLocalizations.of(context);
    final now = _now;
    final changed =
        force ||
        _relativeTimeLabels.entries.any(
          (entry) =>
              relativeTimeLabel(context, l10n, entry.key, now: now) !=
              entry.value,
        );
    if (changed) setState(() {});
  }

  String _relativeTimeFor(int epochMs) {
    final label = relativeTimeLabel(
      context,
      AppLocalizations.of(context),
      epochMs,
      now: _relativeTimeNow ?? _now,
    );
    _relativeTimeLabels[epochMs] = label;
    return label;
  }

  @override
  Widget build(BuildContext context) {
    if (_appVisible && _tickerEnabled) _relativeTimeNow = _now;
    _relativeTimeLabels.clear();
    final queryActivity = rosterActivityWindow(widget.queryWindow);
    if (_filters.activity != queryActivity ||
        (queryActivity == SessionActivityWindow.custom &&
            _filters.customDays != widget.queryWindow.days)) {
      _filters = _filters.copyWith(
        activity: queryActivity,
        customDays: widget.queryWindow.days,
      );
    }
    ref.listen(pinMigrationFailureProvider, (previous, next) {
      if (next != null &&
          next == RosterSource.of(ref.read(activeBrokerProfileProvider))) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(AppLocalizations.of(context).sessionRosterPinsFailed),
          ),
        );
      }
    });
    final pins = ref.watch(sessionPinsProvider);
    if (widget.sessions.isEmpty &&
        (pins == null ||
            pins.items.isEmpty ||
            widget.status != SessionListStatus.loaded)) {
      // Cached identity outranks both the spinner and the error pane, but only
      // while there is no authoritative roster: a successful response clears
      // `cachedRoster` in the same assignment that publishes its sessions, so
      // this branch cannot be reached with real rows available.
      final cached = widget.cachedRoster;
      final onOpenCached = widget.onOpenCached;
      if (cached != null &&
          onOpenCached != null &&
          cached.snapshot.rows.isNotEmpty) {
        final searches =
            widget.onOpenSaved != null &&
            ref.watch(conversationArchiveProvider) != null;
        return CachedRosterPane(
          presentation: cached,
          onOpen: onOpenCached,
          visibilityPreferences: widget.visibilityPreferences,
          onRetry: widget.onRetry,
          query: _filters.query,
          search: !searches
              ? null
              : RosterSearchBar(
                  hintText: AppLocalizations.of(
                    context,
                  ).sessionRosterSearchHint,
                  filters: _filters,
                  searchController: _searchController,
                  searchFocusNode: widget.searchFocusNode,
                  onChanged: (filters) => setState(() => _filters = filters),
                ),
          found: _savedMatches(),
        );
      }
      if (widget.status == SessionListStatus.loading ||
          widget.status == SessionListStatus.refreshing) {
        return const _RosterLoading();
      }
      if (widget.status == SessionListStatus.error) {
        return _RosterError(
          message: widget.error,
          onRetry: widget.onRetry,
        );
      }
      return widget.emptyState ?? const SizedBox.shrink();
    }
    final source = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final pendingVisibility = ref.watch(sessionVisibilityPendingProvider);
    final sessions = pendingVisibility.isEmpty
        ? widget.sessions
        : [
            for (final session in widget.sessions)
              projectPendingSessionVisibility(
                session,
                source,
                pendingVisibility,
              ),
          ];
    // One forest per rebuild for navigation reveal and projection. Pending
    // parent hides also hide descendants through the existing lineage rules.
    final lineage = SessionRosterLineage.build(sessions);
    final unread = widget.unreadCompletionKeys;
    _readyToReviewKeys = {
      for (final session in widget.sessions)
        if (unread.contains(sessionRosterKey(session)))
          sessionCompositeRosterKey(session),
    };
    final revealActiveProject = _revealActiveAncestry(lineage);
    final preferences =
        widget.visibilityPreferences ??
        ref.watch(sessionVisibilityControllerProvider).valueOrNull ??
        const SessionVisibilityPreferences();
    final l10n = AppLocalizations.of(context);
    final projection = SessionRosterProjection.build(
      sessions: sessions,
      preferences: preferences,
      childExpansion: _childExpansion,
      revealChildExpansion: _revealChildExpansion,
      filters: _filters,
      pins: pins?.items ?? const [],
      complete: widget.rosterComplete,
      readyToReviewKeys: _readyToReviewKeys,
      navigationRevealKeys: _navigationRevealKeys,
      ungroupedLabel: l10n.sessionRosterOtherSessions,
      now: _relativeTimeNow ?? _now,
      lineage: lineage,
    );
    if (revealActiveProject) {
      for (final group in [
        ...projection.pinned.values.whereType<SessionProjectGroup>(),
        ...projection.groups,
      ]) {
        if (group.rows.any(
          (row) => sessionRosterKey(row.session) == widget.activeKey,
        )) {
          if (_filters.isSearching) {
            _revealCollapsedProjectKeys.remove(group.key);
          } else {
            _expandedProjectKeys.add(group.key);
          }
        }
      }
    }
    // A failed refresh over retained rows is stated ONCE, by the shared roster
    // freshness slot in the header — the same surface Compact uses. This pane
    // used to add its own Retry banner, which existed in Expanded only and gave
    // the same fact two owners in one layout and none in the other.
    final liveStatus =
        widget.status != SessionListStatus.error && widget.cachedRoster == null;
    // One flat, lazily built list: only rows on screen are built, so a
    // 78-session project costs what is visible rather than its whole length.
    Iterable<_RosterEntry> projectEntries(
      SessionProjectGroup group,
      double gap,
    ) sync* {
      yield _ProjectEntry(group, topGap: gap);
      if (_projectCollapsed(group.key)) return;
      if (group.rows.isEmpty) yield _EmptyProjectEntry(group.key);
      for (var row = 0; row < group.rows.length; row++) {
        yield _RowEntry(group, row);
      }
    }

    final entries = <_RosterEntry>[
      if (projection.pinned.isNotEmpty) const _SectionEntry(pinned: true),
      for (final entry in projection.pinned.entries)
        if (entry.value == null)
          _MissingEntry(entry.key)
        else if (entry.key.tool == null)
          ...projectEntries(entry.value!, 0)
        else
          for (var row = 0; row < entry.value!.rows.length; row++)
            _RowEntry(entry.value!, row, standalone: row == 0),
      if (projection.groups.isNotEmpty || projection.pinned.isEmpty)
        const _SectionEntry(),
      if (projection.groups.isEmpty && projection.pinned.isEmpty)
        const _EmptyEntry(),
      for (var index = 0; index < projection.groups.length; index++)
        ...projectEntries(
          projection.groups[index],
          _projectTopGap(projection.groups, index),
        ),
      if (_filters.query.trim().isNotEmpty) const _SavedMatchesEntry(),
    ];
    // What hiding or showing a project changes: its top-level sessions, also
    // the ones a search leaves out, since the header names the whole project.
    List<SessionInfo> projectSessions(SessionProjectGroup shown) {
      final whole = SessionRosterProjection.build(
        sessions: sessions,
        preferences: preferences,
        filters: SessionRosterFilters(
          activity: _filters.activity,
          customDays: _filters.customDays,
          showHidden: true,
        ),
        navigationRevealKeys: _navigationRevealKeys,
        now: _now,
        lineage: lineage,
      ).groups.where((group) => group.key == shown.key).firstOrNull;
      final hidden = _projectHidden(shown);
      final changing = [
        for (final row in (whole ?? shown).rows)
          if (row.isRoot &&
              (row.session.appHidden ?? false) == hidden &&
              !(row.session.appHiddenByAncestor ?? false))
            row.session,
      ];
      // Nothing to change means a hidden parent decides; that row says so.
      return changing.isEmpty ? [shown.rows.first.session] : changing;
    }

    final entryIndex = <Key, int>{};
    Key entryKey(_RosterEntry entry) => switch (entry) {
      _SectionEntry(:final pinned) => Key(
        pinned ? 'session-pinned-section' : 'session-roster-section',
      ),
      _MissingEntry(:final pin) => ValueKey(pin),
      _EmptyProjectEntry(:final path) => ValueKey('empty-project-$path'),
      _EmptyEntry() => const Key('session-roster-empty'),
      _SavedMatchesEntry() => const Key('session-roster-saved'),
      _ProjectEntry(:final group) => ValueKey('session-project-${group.key}'),
      _RowEntry(:final group, :final index) => Key(
        'session-row-${sessionRosterKey(group.rows[index].session)}',
      ),
    };
    for (var index = 0; index < entries.length; index++) {
      entryIndex[entryKey(entries[index])] = index;
    }
    Widget buildEntry(_RosterEntry entry) => switch (entry) {
      _SectionEntry(:final pinned) => _RosterSectionLabel(
        key: entryKey(entry),
        pinned: pinned,
        menu: pinned && projection.pinned.length >= 2
            ? PinOrderButton(pins: pins!, visible: projection.pinned)
            : null,
        window: rosterTimeLabel(context, _filters),
      ),
      _EmptyProjectEntry() => Padding(
        key: entryKey(entry),
        padding: const EdgeInsets.only(left: 28, bottom: 8),
        child: Text(
          l10n.sessionsEmptyWindowTitle,
          style: Theme.of(context).textTheme.bodySmall,
        ),
      ),
      _MissingEntry(:final pin) => Row(
        key: entryKey(entry),
        children: [
          SessionHarnessLogo(tool: pin.tool!, size: 16),
          const SizedBox(width: 10),
          Expanded(child: Text(l10n.sessionRosterMissingSession)),
          TextButton(
            onPressed: () => toggleRosterPin(context, pins!, pin),
            child: Text(l10n.sessionRosterUnpin),
          ),
        ],
      ),
      _EmptyEntry() => _FilteredEmptyMessage(key: entryKey(entry)),
      _SavedMatchesEntry() => KeyedSubtree(
        key: entryKey(entry),
        child: _savedMatches() ?? const SizedBox.shrink(),
      ),
      _ProjectEntry(:final group, :final topGap) => _ProjectHeader(
        key: entryKey(entry),
        group: group,
        pins: pins,
        topGap: topGap,
        signals: liveStatus
            ? _projectSignals(group, projection.lineage, _readyToReviewKeys)
            : _kNoProjectSignals,
        collapsed: _projectCollapsed(group.key),
        onToggleCollapsed: () => _toggleProject(group.key),
        onNew: group.cwd == null || widget.onNewProject == null
            ? null
            : () => widget.onNewProject!(group),
        onRename: group.cwd == null || widget.onRenameProject == null
            ? null
            : () => widget.onRenameProject!(group),
        hidden: _projectHidden(group),
        leftSwipeHides: widget.leftSwipeHides,
        hideDisabledReason: () => group.rows.isEmpty
            ? null
            : rosterVisibilityDisabledReason(
                context,
                projectSessions(group).first,
              ),
        onToggleHidden: group.rows.isEmpty
            ? null
            : () => requestSessionVisibility(
                context,
                projectSessions(group),
                hidden: !_projectHidden(group),
              ),
      ),
      _RowEntry(:final group, :final index, :final standalone) => _leafRow(
        group.rows[index],
        project: standalone ? group.label : null,
        parent: projection.parentFor(group.rows[index].session),
        liveStatus: liveStatus,
        build: () => _SessionRow(
          key: entryKey(entry),
          row: group.rows[index],
          project: standalone ? group.label : null,
          lineage: projection.lineage,
          liveStatus: liveStatus,
          readyKeys: _readyToReviewKeys,
          readyToReview: _readyToReviewKeys.contains(group.rows[index].key),
          selected:
              sessionRosterKey(group.rows[index].session) == widget.activeKey,
          parent: projection.parentFor(group.rows[index].session),
          onTap: () => widget.onOpen(group.rows[index].session),
          onToggleChildren: _toggleChildren,
          relativeTimeFor: _relativeTimeFor,
          leftSwipeHides: widget.leftSwipeHides,
        ),
      ),
    };
    // A failed refresh over retained rows is stated ONCE, by the shared roster
    // freshness slot in the header — the same surface Compact uses. This pane
    // used to add its own Retry banner, which existed in Expanded only and gave
    // the same fact two owners in one layout and none in the other.
    final list = Column(
      children: [
        RosterSearchBar(
          hintText: l10n.sessionRosterSearchHint,
          filters: _filters,
          counts: (filters) => countRosterSessions(
            widget.sessions,
            preferences: preferences,
            filters: filters,
            now: _now,
          ),
          searchController: _searchController,
          searchFocusNode: widget.searchFocusNode,
          onChanged: (filters) {
            final timeChanged =
                filters.activity != _filters.activity ||
                filters.customDays != _filters.customDays ||
                filters.span != _filters.span;
            setState(() {
              _filters = filters;
              _navigationRevealKeys.clear();
              // Leaving the reveal restores the saved presentation exactly.
              // Projects and child subtrees reveal only under an active
              // search, never under the standing activity window alone.
              if (!filters.isSearching) {
                _revealCollapsedProjectKeys.clear();
                _revealChildExpansion.clear();
              }
            });
            ref.read(rosterFiltersProvider.notifier).state = filters.copyWith(
              query: '',
            );
            if (!timeChanged) return;
            if (filters.span case final span?) {
              ref.read(sessionRosterWindowProvider.notifier).reach(span, _now);
            } else {
              widget.onQueryWindowChanged?.call(
                rosterQueryWindow(filters.activity, filters.customDays),
              );
            }
          },
        ),
        Expanded(
          // No selection region here, and none per row. The roster is
          // navigation, not a document. Two separate reasons:
          //
          // On web every `SelectionArea` adds a platform view whose
          // `_PlatformViewPlaceholderBox` reads `localToGlobal` from a
          // post-frame callback with no `attached` guard; a scrolling viewport
          // that collects the placeholder first leaves it on a detached render
          // object and it throws — flutter/flutter#122680, fixed by #186840,
          // absent from the 3.44 branch we pin. No exception was captured
          // and there is no deterministic repro, so nothing is proven: the
          // release `RenderErrorBox` seen over this list is consistent with
          // that failure, and removing `SelectionArea` removes the mechanism.
          //
          // Selecting a row's text also fought the row's own purpose: it
          // painted a highlight across a control whose only job is to open.
          child: ListView.builder(
            key: const Key('session-roster-list'),
            padding: const EdgeInsets.only(bottom: 8),
            itemCount: entries.length,
            findChildIndexCallback: (key) => entryIndex[key],
            itemBuilder: (context, index) => buildEntry(entries[index]),
          ),
        ),
      ],
    );
    final onRefresh = widget.onRefresh;
    return onRefresh == null
        ? list
        : RefreshIndicator(onRefresh: onRefresh, child: list);
  }

  /// What the search finds inside the conversations saved on this device.
  Widget? _savedMatches() {
    final onOpen = widget.onOpenSaved;
    final scope = RosterSource.of(
      ref.watch(activeBrokerProfileProvider),
    )?.storageKey;
    if (onOpen == null || scope == null) return null;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8),
      child: SavedConversationMatches(
        query: _filters.query,
        scopes: {scope},
        onOpen: onOpen,
      ),
    );
  }

  /// [row]'s widget from [build], or the one kept from an earlier build
  /// when nothing it shows has changed (see [_keptRows]).
  ///
  /// Only a leaf row is kept: a row with children reads its subtree's
  /// statuses through the lineage. A leaf row shows its session (the same
  /// object until the broker changes that session), its depth and display
  /// status, whether the roster is live, its ready-to-review dot, whether it
  /// is selected, its parent's title and how long ago it was updated; the
  /// last is read here, as the row would, so the clock tick still sees it.
  Widget _leafRow(
    SessionRosterRow row, {
    required SessionInfo? parent,
    required String? project,
    required bool liveStatus,
    required Widget Function() build,
  }) {
    if (row.childCount > 0) return build();
    final session = row.session;
    final updatedAt = session.updatedAt;
    final signature = (
      depth: row.depth,
      project: project,
      status: row.effectiveStatus,
      liveStatus: liveStatus,
      readyToReview: _readyToReviewKeys.contains(row.key),
      selected: sessionRosterKey(session) == widget.activeKey,
      parent: row.depth > 0 ? parent : null,
      updated: updatedAt == null ? null : _relativeTimeFor(updatedAt),
      leftSwipeHides: widget.leftSwipeHides,
    );
    final kept = _keptRows[session];
    if (kept != null && kept.signature == signature) return kept.row;
    final built = build();
    _keptRows[session] = (signature: signature, row: built);
    return built;
  }

  /// Reveal once per selected child/path, including ancestors arriving during
  /// cold-link hydration. Ordinary rebuilds never undo a deliberate collapse.
  bool _revealActiveAncestry(SessionRosterLineage lineage) {
    final request = widget.revealRequest;
    final requestedAgain =
        request != null &&
        request.sessionKey == widget.activeKey &&
        !identical(request, _revealedRequest);
    if (_revealedActiveKey != widget.activeKey || requestedAgain) {
      _revealedActiveKey = widget.activeKey;
      _revealedActivePath.clear();
      _navigationRevealKeys.clear();
    }
    _revealedRequest = request;
    final active = widget.sessions
        .where((session) => sessionRosterKey(session) == widget.activeKey)
        .firstOrNull;
    if (active == null) return false;
    final activeKey = sessionCompositeRosterKey(active);
    if (lineage.parentKeyOf(activeKey) == null &&
        active.origin != SessionOrigin.subagent) {
      return false;
    }
    final path = <String>{activeKey};
    var parent = lineage.parentKeyOf(activeKey);
    while (parent != null) {
      path.add(parent);
      parent = lineage.parentKeyOf(parent);
    }
    if (_revealedActivePath.containsAll(path)) return false;
    _revealedActivePath
      ..clear()
      ..addAll(path);
    _navigationRevealKeys
      ..clear()
      ..addAll(path);
    final expansion = _filters.isSearching
        ? _revealChildExpansion
        : _childExpansion;
    for (final key in path.where((key) => key != activeKey)) {
      expansion[key] = SessionChildExpansion.expanded;
    }
    return true;
  }

  /// Flips a parent's child subtree against what is actually on screen, so the
  /// control works whether the rows are visible because of the global
  /// background-session preference, an earlier expansion, or a search reveal.
  ///
  /// While a reveal is running the choice lands in the transient map only, so
  /// clearing the search restores exactly the saved subtree state.
  void _toggleChildren(SessionInfo parent, {required bool revealed}) {
    final key = sessionCompositeRosterKey(parent);
    setState(() {
      final target = _filters.isSearching
          ? _revealChildExpansion
          : _childExpansion;
      target[key] = revealed
          ? SessionChildExpansion.collapsed
          : SessionChildExpansion.expanded;
    });
  }

  /// Whether every session [group] shows is hidden, so that its action is to
  /// show them again. Only while the roster includes hidden sessions.
  bool _projectHidden(SessionProjectGroup group) => group.rows
      .where((row) => row.isRoot)
      .every((row) => row.session.appHidden ?? false);

  double _projectTopGap(List<SessionProjectGroup> groups, int index) {
    if (index == 0) return 0;
    final previous = groups[index - 1];
    final previousOpen =
        !_projectCollapsed(previous.key) && previous.rows.isNotEmpty;
    return previousOpen ? 16 : 4;
  }

  /// Whether [key]'s rows are hidden right now.
  ///
  /// Unknown keys are collapsed, so both initial and newly discovered projects
  /// start closed — including under the standing activity window, which
  /// always narrows the live roster and therefore must not count as a reveal.
  /// While a search, status or agent filter is active, every surviving group
  /// is revealed unless the user closed it again during that reveal; neither
  /// path reads or writes the saved expansion set.
  bool _projectCollapsed(String key) => _filters.isSearching
      ? _revealCollapsedProjectKeys.contains(key)
      : !_expandedProjectKeys.contains(key);

  void _toggleProject(String key) {
    setState(() {
      final target = _filters.isSearching
          ? _revealCollapsedProjectKeys
          : _expandedProjectKeys;
      if (!target.remove(key)) target.add(key);
    });
  }
}

/// One kept roster row: what it was built from (see
/// `_SessionListPaneState._leafRow`), and the widget.
typedef _KeptRosterRow = ({
  ({
    int depth,
    String? project,
    SessionStatus status,
    bool liveStatus,
    bool readyToReview,
    bool selected,
    SessionInfo? parent,
    String? updated,
    bool leftSwipeHides,
  })
  signature,
  Widget row,
});

class _RosterLoading extends StatelessWidget {
  const _RosterLoading();

  @override
  Widget build(BuildContext context) {
    return const Center(
      key: Key('session-roster-loading'),
      child: CircularProgressIndicator(),
    );
  }
}

class _RosterError extends StatelessWidget {
  const _RosterError({required this.message, required this.onRetry});

  final LocalizedFailure? message;
  final Future<void> Function()? onRetry;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    return Center(
      key: const Key('session-roster-error'),
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.cloud_off_outlined, color: tokens.textTertiary),
            const SizedBox(height: 12),
            SelectableText(
              message == null
                  ? l10n.sessionRosterLoadFailed
                  : localizedFailureText(l10n, message!),
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: tokens.textSecondary,
              ),
            ),
            if (onRetry != null) ...[
              const SizedBox(height: 12),
              TextButton.icon(
                key: const Key('session-roster-retry'),
                onPressed: () => onRetry!(),
                icon: const Icon(Icons.refresh, size: 18),
                label: Text(l10n.retry),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// The roster search field with its filter button, for one server or all.
///
/// Status, agent, activity and hidden-session choices live in one panel; the
/// filter glyph takes the accent when any differs from the standing window.
class RosterSearchBar extends StatelessWidget {
  /// Creates the search row.
  const RosterSearchBar({
    required this.filters,
    required this.searchController,
    required this.searchFocusNode,
    required this.onChanged,
    required this.hintText,
    this.counts,
    this.fieldKey = const Key('session-roster-search'),
    super.key,
  });

  /// The filters in force, including the query.
  final SessionRosterFilters filters;

  /// How many conversations each choice of the panel would keep. Null leaves
  /// the panel out.
  final SessionRosterCounts Function(SessionRosterFilters filters)? counts;

  /// Text of the query, owned by the roster.
  final TextEditingController searchController;

  /// Focus shared with the frame's search shortcut.
  final FocusNode? searchFocusNode;

  /// Receives every query or panel change.
  final ValueChanged<SessionRosterFilters> onChanged;

  /// Names what this scope searches.
  final String hintText;

  /// Key on the text field.
  final Key fieldKey;

  bool get _hasMenuFilters =>
      filters.statuses.isNotEmpty ||
      filters.tools.isNotEmpty ||
      filters.span != null ||
      filters.activity != kDefaultRosterFilters.activity ||
      filters.showHidden;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final textTheme = Theme.of(context).textTheme;
    return Row(
      children: [
        Expanded(
          child: ValueListenableBuilder<TextEditingValue>(
            valueListenable: searchController,
            builder: (context, value, _) => TextField(
              key: fieldKey,
              controller: searchController,
              focusNode: searchFocusNode,
              onChanged: (query) => onChanged(filters.copyWith(query: query)),
              textInputAction: TextInputAction.search,
              style: textTheme.bodySmall?.copyWith(color: tokens.textPrimary),
              cursorColor: tokens.accent,
              decoration: InputDecoration(
                hintText: hintText,
                hintMaxLines: 1,
                hintStyle: textTheme.bodySmall?.copyWith(
                  color: tokens.textSecondary,
                ),
                isDense: true,
                contentPadding: const EdgeInsets.symmetric(
                  horizontal: 8,
                  vertical: 12,
                ),
                suffixIconConstraints: const BoxConstraints(
                  minWidth: 32,
                  minHeight: 32,
                ),
                suffixIcon: value.text.isNotEmpty
                    ? _RosterBarButton(
                        key: const Key('session-roster-search-clear'),
                        tooltip: l10n.sessionRosterClearFilters,
                        onPressed: () {
                          searchController.clear();
                          onChanged(filters.copyWith(query: ''));
                        },
                        child: StrokeIcon(
                          StrokeGlyph.close,
                          size: 14,
                          color: tokens.textTertiary,
                        ),
                      )
                    : null,
              ),
            ),
          ),
        ),
        if (counts case final counts?) ...[
          const SizedBox(width: 4),
          _RosterFilterMenu(
            filters: filters,
            counts: counts,
            active: _hasMenuFilters,
            onChanged: onChanged,
          ),
        ],
      ],
    );
  }
}

/// An icon target inside the search row: 40dp on phones, 32dp beside a mouse.
class _RosterBarButton extends StatelessWidget {
  const _RosterBarButton({
    required this.tooltip,
    required this.onPressed,
    required this.child,
    this.on = false,
    super.key,
  });

  final String tooltip;
  final VoidCallback? onPressed;

  /// Fills the target, for a button whose setting is in force.
  final bool on;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final size = Size.square(
      WindowSizeClass.of(context) == WindowSizeClass.compact ? 40 : 32,
    );
    return IconButton(
      tooltip: tooltip,
      onPressed: onPressed,
      icon: child,
      style: IconButton.styleFrom(
        padding: EdgeInsets.zero,
        backgroundColor: on ? context.tokens.accentSurface : null,
        visualDensity: VisualDensity.standard,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        minimumSize: size,
        maximumSize: size,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(context.tokens.radiusSm),
        ),
      ),
    );
  }
}

/// Status, agent and activity choices in one menu.
class _RosterFilterMenu extends StatefulWidget {
  const _RosterFilterMenu({
    required this.filters,
    required this.counts,
    required this.active,
    required this.onChanged,
  });
  final SessionRosterFilters filters;
  final SessionRosterCounts Function(SessionRosterFilters filters) counts;
  final bool active;
  final ValueChanged<SessionRosterFilters> onChanged;

  @override
  State<_RosterFilterMenu> createState() => _RosterFilterMenuState();
}

class _RosterFilterMenuState extends State<_RosterFilterMenu> {
  /// Tells the open panel, which is a route of its own, that the sessions
  /// behind [_RosterFilterMenu.counts] may have changed.
  final _sessions = _Pulse();
  bool _open = false;

  @override
  void didUpdateWidget(_RosterFilterMenu oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_open) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _open) _sessions.pulse();
    });
  }

  @override
  void dispose() {
    _sessions.dispose();
    super.dispose();
  }

  Widget _panel(VoidCallback close) => ListenableBuilder(
    listenable: _sessions,
    builder: (context, _) => _RosterFilterPanel(
      filters: widget.filters,
      counts: (filters) => widget.counts(filters),
      onChanged: (filters) => widget.onChanged(filters),
      onClose: close,
    ),
  );

  Future<void> _show(Future<void> panel) async {
    _open = true;
    await panel;
    _open = false;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return _RosterBarButton(
      key: const Key('session-roster-filter-button'),
      tooltip: l10n.sessionRosterFilters,
      on: widget.active,
      onPressed: () {
        if (WindowSizeClass.of(context) == WindowSizeClass.compact) {
          unawaited(
            _show(
              showModalBottomSheet<void>(
                context: context,
                isScrollControlled: true,
                builder: (sheetContext) => SafeArea(
                  child: Padding(
                    padding: EdgeInsets.only(
                      bottom: MediaQuery.viewInsetsOf(sheetContext).bottom,
                    ),
                    child: ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(sheetContext).height * .85,
                      ),
                      child: SingleChildScrollView(
                        child: _panel(() => Navigator.of(sheetContext).pop()),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
        } else {
          final box = context.findRenderObject()! as RenderBox;
          final anchor = box.localToGlobal(Offset(0, box.size.height + 4));
          final size = MediaQuery.sizeOf(context);
          final width = (size.width - 32).clamp(0.0, 336.0);
          final left = (anchor.dx + box.size.width - width).clamp(
            16.0,
            size.width - width - 16,
          );
          final top = anchor.dy.clamp(
            16.0,
            (size.height - 240).clamp(16.0, double.infinity),
          );
          unawaited(
            _show(
              showDialog<void>(
                context: context,
                barrierColor: context.tokens.surface.withValues(alpha: 0),
                builder: (dialogContext) => Stack(
                  children: [
                    Positioned(
                      left: left,
                      top: top,
                      width: width,
                      child: Material(
                        color: context.tokens.surface,
                        elevation: 4,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(
                            context.tokens.radiusLg,
                          ),
                        ),
                        clipBehavior: Clip.antiAlias,
                        child: ConstrainedBox(
                          constraints: BoxConstraints(
                            maxHeight: size.height - top - 16,
                          ),
                          child: SingleChildScrollView(
                            child: _panel(
                              () => Navigator.of(dialogContext).pop(),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
        }
      },
      child: StrokeIcon(
        StrokeGlyph.filter,
        color: widget.active
            ? context.tokens.accent
            : context.tokens.textSecondary,
      ),
    );
  }
}

/// A listenable that says only that something changed.
class _Pulse extends ChangeNotifier {
  void pulse() => notifyListeners();
}

/// The "Projects" caption, with the time filter in force beside it.
class _RosterSectionLabel extends StatelessWidget {
  const _RosterSectionLabel({
    this.window = '',
    this.pinned = false,
    this.menu,
    super.key,
  });

  final bool pinned;
  final Widget? menu;

  /// Names the time filter.
  final String window;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final style = Theme.of(
      context,
    ).textTheme.labelMedium?.copyWith(color: tokens.textTertiary);
    if (menu != null) {
      return Row(
        children: [
          Expanded(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 20, 12, 8),
              child: Text(l10n.filePinned, style: style),
            ),
          ),
          menu!,
        ],
      );
    }
    // A wrap, not a row: at a large text size the window moves under the
    // caption instead of overflowing the pane.
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 20, 12, 8),
      child: Wrap(
        alignment: WrapAlignment.spaceBetween,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 8,
        runSpacing: 4,
        children: [
          Text(
            pinned ? l10n.filePinned : l10n.sessionRosterProjectsLabel,
            style: style,
          ),
          if (!pinned)
            Text(
              window,
              key: const Key('session-roster-window-label'),
              style: style,
            ),
        ],
      ),
    );
  }
}

/// One entry of the flat, lazily built roster list.
sealed class _RosterEntry {
  const _RosterEntry();
}

final class _SectionEntry extends _RosterEntry {
  const _SectionEntry({this.pinned = false});
  final bool pinned;
}

final class _MissingEntry extends _RosterEntry {
  const _MissingEntry(this.pin);
  final RosterPin pin;
}

final class _EmptyProjectEntry extends _RosterEntry {
  const _EmptyProjectEntry(this.path);
  final String path;
}

final class _ProjectEntry extends _RosterEntry {
  const _ProjectEntry(this.group, {required this.topGap});

  final SessionProjectGroup group;
  final double topGap;
}

final class _RowEntry extends _RosterEntry {
  const _RowEntry(this.group, this.index, {this.standalone = false});
  final bool standalone;

  final SessionProjectGroup group;
  final int index;
}

final class _EmptyEntry extends _RosterEntry {
  const _EmptyEntry();
}

final class _SavedMatchesEntry extends _RosterEntry {
  const _SavedMatchesEntry();
}

/// What the sessions of one project add up to on its header.
typedef _ProjectSignals = ({bool working, bool needsInput, bool ready});

const _ProjectSignals _kNoProjectSignals = (
  working: false,
  needsInput: false,
  ready: false,
);

/// Whether any session of [group] — subagents included, even under a
/// collapsed parent — is working, needs input, or has a finished run to
/// review.
_ProjectSignals _projectSignals(
  SessionProjectGroup group,
  SessionRosterLineage lineage,
  Set<String> readyKeys,
) {
  var working = false;
  var needsInput = false;
  var ready = false;
  final pending = <String>[for (final row in group.rows) row.key];
  final seen = <String>{};
  while (pending.isNotEmpty) {
    final key = pending.removeLast();
    if (!seen.add(key)) continue;
    ready = ready || readyKeys.contains(key);
    final status = lineage.sessionForKey(key)?.status;
    working = working || status == SessionStatus.working;
    needsInput = needsInput || status == SessionStatus.needsInput;
    pending.addAll(lineage.childKeysOf(key));
  }
  return (working: working, needsInput: needsInput, ready: ready);
}

/// A project row: folder with its state, name, and a hover-only `+`.
///
/// The directory is a hover tooltip on pointer devices. New session, Rename
/// and Hide live behind a long press (a sheet on touch), a right-click or the
/// context-menu key (a menu), and the row's semantics actions — never a
/// permanent pencil beside every project. A sideways swipe hides it too.
class _ProjectHeader extends StatefulWidget {
  const _ProjectHeader({
    required this.group,
    required this.topGap,
    required this.pins,
    required this.signals,
    required this.collapsed,
    required this.onToggleCollapsed,
    required this.onNew,
    required this.onRename,
    required this.hidden,
    required this.leftSwipeHides,
    required this.hideDisabledReason,
    required this.onToggleHidden,
    super.key,
  });

  final SessionProjectGroup group;

  /// Space above the header: a group break after an expanded project's rows,
  /// a small step between collapsed headers, none for the first.
  final double topGap;

  /// What the live sessions here add up to.
  final _ProjectSignals signals;
  final bool collapsed;
  final VoidCallback onToggleCollapsed;
  final VoidCallback? onNew;
  final VoidCallback? onRename;

  /// Whether all its sessions are hidden, which turns Hide into Unhide.
  final bool hidden;
  final bool leftSwipeHides;

  /// Why it cannot be hidden or shown now, read when a menu opens.
  final String? Function() hideDisabledReason;
  final VoidCallback? onToggleHidden;
  final RosterPins? pins;

  @override
  State<_ProjectHeader> createState() => _ProjectHeaderState();
}

class _ProjectHeaderState extends State<_ProjectHeader> {
  bool _hovered = false;
  bool _focused = false;

  String _hideLabel(AppLocalizations l10n) =>
      widget.hidden ? l10n.sessionProjectUnhide : l10n.sessionProjectHide;

  String _pinLabel(AppLocalizations l) =>
      widget.pins!.items.contains(RosterPin.project(widget.group.cwd!))
      ? l.sessionRosterUnpinProject
      : l.sessionRosterPinProject;

  VoidCallback get _togglePin {
    final pins = widget.pins!;
    final project = RosterPin.project(widget.group.cwd!);
    return () => toggleRosterPin(context, pins, project);
  }

  Future<void> _showMenuAt(Offset position) async {
    final l10n = AppLocalizations.of(context);
    final hideDisabled = widget.hideDisabledReason();
    final tokens = context.tokens;
    final overlay =
        Overlay.of(context).context.findRenderObject()! as RenderBox;
    final cwd = widget.group.cwd;
    final action = await showMenu<VoidCallback>(
      context: context,
      position: RelativeRect.fromRect(
        position & const Size(1, 1),
        Offset.zero & overlay.size,
      ),
      items: [
        if (cwd != null)
          PopupMenuItem<VoidCallback>(
            enabled: false,
            height: 32,
            child: Text(
              cwd,
              key: ValueKey('project-path-${widget.group.key}'),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                color: tokens.textTertiary,
              ),
            ),
          ),
        if (cwd != null && widget.pins != null)
          PopupMenuItem<VoidCallback>(
            value: _togglePin,
            child: Text(_pinLabel(l10n)),
          ),
        if (widget.onNew case final onNew?)
          PopupMenuItem<VoidCallback>(
            key: ValueKey('project-menu-new-${widget.group.key}'),
            value: onNew,
            child: Text(l10n.sessionRosterNewInProject(widget.group.label)),
          ),
        if (widget.onRename case final onRename?)
          PopupMenuItem<VoidCallback>(
            key: ValueKey('project-menu-rename-${widget.group.key}'),
            value: onRename,
            child: Text(l10n.sessionProjectRename),
          ),
        if (widget.onToggleHidden != null)
          PopupMenuItem<VoidCallback>(
            key: ValueKey('project-menu-hide-${widget.group.key}'),
            value: widget.onToggleHidden,
            enabled: hideDisabled == null,
            child: Tooltip(
              message: hideDisabled ?? '',
              child: Text(_hideLabel(l10n)),
            ),
          ),
      ],
    );
    if (mounted) action?.call();
  }

  Future<void> _showSheet() async {
    final l10n = AppLocalizations.of(context);
    final hideDisabled = widget.hideDisabledReason();
    final tokens = context.tokens;
    final cwd = widget.group.cwd;
    final togglePin = cwd != null && widget.pins != null ? _togglePin : null;
    final action = await showModalBottomSheet<VoidCallback>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Column(
          key: ValueKey('project-sheet-${widget.group.key}'),
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 0, 24, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.group.label,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  if (cwd != null)
                    Text(
                      cwd,
                      key: ValueKey('project-path-${widget.group.key}'),
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: tokens.textSecondary,
                      ),
                    ),
                ],
              ),
            ),
            if (togglePin != null)
              ListTile(
                leading: const Icon(Icons.push_pin_outlined, size: 20),
                title: Text(_pinLabel(l10n)),
                onTap: () => Navigator.of(context).pop<VoidCallback>(togglePin),
              ),
            if (widget.onNew case final onNew?)
              ListTile(
                key: ValueKey('project-menu-new-${widget.group.key}'),
                leading: const StrokeIcon(StrokeGlyph.plus),
                title: Text(l10n.sessionRosterNewInProject(widget.group.label)),
                onTap: () => Navigator.of(context).pop(onNew),
              ),
            if (widget.onRename case final onRename?)
              ListTile(
                key: ValueKey('project-menu-rename-${widget.group.key}'),
                leading: const Icon(Icons.edit_outlined, size: 18),
                title: Text(l10n.sessionProjectRename),
                onTap: () => Navigator.of(context).pop(onRename),
              ),
            if (widget.onToggleHidden != null)
              ListTile(
                key: ValueKey('project-menu-hide-${widget.group.key}'),
                leading: Icon(
                  sessionVisibilityIcon(hidden: widget.hidden),
                  size: 18,
                ),
                title: Text(_hideLabel(l10n)),
                subtitle: hideDisabled == null ? null : Text(hideDisabled),
                enabled: hideDisabled == null,
                onTap: () => Navigator.of(context).pop(widget.onToggleHidden),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (mounted) action?.call();
  }

  void _openActions({Offset? at}) {
    if (at != null) {
      unawaited(_showMenuAt(at));
      return;
    }
    final box = context.findRenderObject() as RenderBox?;
    if (box == null) return;
    unawaited(_showMenuAt(box.localToGlobal(box.size.bottomLeft(Offset.zero))));
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final group = widget.group;
    final touch = switch (theme.platform) {
      TargetPlatform.android || TargetPlatform.iOS => true,
      _ => false,
    };
    final showNew = widget.onNew != null && !touch && (_hovered || _focused);
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    final radius = BorderRadius.circular(tokens.radiusMd);
    // The most urgent state of what is inside. Open, the rows below say which
    // session is working.
    final signals = widget.signals;
    final working = signals.working && widget.collapsed && !signals.needsInput;
    final mark = signals.needsInput
        ? sessionMark(context, SessionStatus.needsInput)
        : working
        ? sessionMark(context, SessionStatus.working)
        : signals.ready
        ? sessionMark(context, SessionStatus.idle, ready: true)
        : null;
    Widget row = Row(
      children: [
        MarkedPicture(
          size: 16,
          shape: mark?.shape,
          color: mark?.color,
          label: working
              ? l10n.sessionRosterStatusWorking
              : l10n.sessionRosterProjectAttention,
          markKey: ValueKey(
            'project-${working ? 'working' : 'attention'}-${group.key}',
          ),
          child: StrokeIcon(StrokeGlyph.folder, color: tokens.textPrimary),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: MarqueeText(
            group.label,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: tokens.textPrimary,
              fontWeight: FontWeight.w700,
            ),
          ),
        ),
        if (showNew) ...[
          const SizedBox(width: 4),
          SizedBox.square(
            dimension: 24,
            child: IconButton(
              key: ValueKey('project-new-${group.key}'),
              tooltip: l10n.sessionRosterNewInProject(group.label),
              onPressed: widget.onNew,
              icon: StrokeIcon(
                StrokeGlyph.plus,
                size: 14,
                color: tokens.textSecondary,
              ),
              style: IconButton.styleFrom(
                padding: EdgeInsets.zero,
                visualDensity: VisualDensity.standard,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                minimumSize: const Size.square(24),
                maximumSize: const Size.square(24),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(tokens.radiusSm),
                ),
              ),
            ),
          ),
        ],
        const SizedBox(width: 8),
        StrokeIcon(
          StrokeGlyph.chevronDown,
          key: ValueKey('project-collapse-icon-${group.key}'),
          size: 12,
          color: tokens.textTertiary,
          quarterTurns: widget.collapsed ? 3 : 0,
        ),
      ],
    );
    final cwd = group.cwd;
    if (cwd != null && !touch) {
      row = Tooltip(
        message: cwd,
        waitDuration: const Duration(milliseconds: 600),
        triggerMode: TooltipTriggerMode.manual,
        excludeFromSemantics: true,
        child: row,
      );
    }
    return Padding(
      key: ValueKey('session-project-${group.key}'),
      padding: EdgeInsets.only(top: widget.topGap),
      child: Semantics(
        expanded: !widget.collapsed,
        hint: cwd,
        customSemanticsActions: {
          if (widget.onNew case final onNew?)
            CustomSemanticsAction(
              label: l10n.sessionRosterNewInProject(group.label),
            ): onNew,
          if (widget.onRename case final onRename?)
            CustomSemanticsAction(label: l10n.sessionProjectRename): onRename,
          if (cwd != null && widget.pins != null)
            CustomSemanticsAction(label: _pinLabel(l10n)): _togglePin,
          if (widget.onToggleHidden case final hide?)
            CustomSemanticsAction(label: _hideLabel(l10n)): hide,
        },
        child: CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.contextMenu): _openActions,
            const SingleActivator(LogicalKeyboardKey.f10, shift: true):
                _openActions,
          },
          child: GestureDetector(
            // It would announce a second, empty tap beside the header's own.
            excludeFromSemantics: true,
            onSecondaryTapUp: (details) =>
                _openActions(at: details.globalPosition),
            child: RosterSwipe(
              leftToo: widget.leftSwipeHides,
              icon: sessionVisibilityIcon(hidden: widget.hidden),
              label: _hideLabel(l10n),
              onSwiped: widget.onToggleHidden,
              child: Material(
                color: tokens.sidebar,
                borderRadius: radius,
                child: InkWell(
                  key: ValueKey('project-header-${group.key}'),
                  borderRadius: radius,
                  hoverColor: tokens.surfaceHover,
                  onTap: widget.onToggleCollapsed,
                  onLongPress: () =>
                      touch ? unawaited(_showSheet()) : _openActions(),
                  onHover: (hovered) => setState(() => _hovered = hovered),
                  onFocusChange: (focused) =>
                      setState(() => _focused = focused),
                  child: SizedBox(
                    // 40dp is the touch minimum; a pointer layout matches the
                    // 36dp session rows.
                    height: compact ? 40 : 36,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      child: row,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Child rows step in by this much per display depth, on the 4-point grid.
const double _kSessionRowIndentStep = 12;

/// Deepest indent a nested row may draw. At the reviewed 320 dp compact-phone
/// width, two 12 dp steps on top of the 28 dp row inset still leave the title,
/// status mark and ready dot their room, so deeper trees keep stepping in the
/// data model but stop consuming roster width.
const int _kSessionRowMaxIndentDepth = 2;

class _SessionRow extends StatelessWidget {
  const _SessionRow({
    required this.row,
    required this.project,
    required this.lineage,
    required this.liveStatus,
    required this.readyKeys,
    required this.readyToReview,
    required this.selected,
    required this.parent,
    required this.onTap,
    required this.onToggleChildren,
    required this.relativeTimeFor,
    required this.leftSwipeHides,
    super.key,
  });

  final SessionRosterRow row;
  final String? project;
  final SessionRosterLineage lineage;
  final bool liveStatus;
  final Set<String> readyKeys;
  final bool readyToReview;
  final bool selected;
  final SessionInfo? parent;
  final VoidCallback onTap;
  final void Function(SessionInfo parent, {required bool revealed})
  onToggleChildren;
  final String Function(int epochMs) relativeTimeFor;
  final bool leftSwipeHides;

  SessionInfo get session => row.session;

  int get childCount => row.childCount;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    final title =
        knownSessionTitle([session.title], sessionId: session.id) ??
        l10n.sessionDetailTitleUntitled;
    final indentDepth = row.depth.clamp(0, _kSessionRowMaxIndentDepth);
    final lineageLabel = row.depth > 0 && parent != null
        ? l10n.sessionRosterChildOf(
            knownSessionTitle([parent!.title], sessionId: parent!.id) ??
                l10n.sessionDetailTitleUntitled,
          )
        : null;
    final radius = BorderRadius.circular(tokens.radiusMd);
    final needsInput =
        liveStatus && row.effectiveStatus == SessionStatus.needsInput;
    final hidden = session.appHidden ?? false;
    final titleText = MarqueeText(
      title,
      // 13dp between the body roles, matching the
      // reviewed roster density.
      style: theme.textTheme.bodySmall?.copyWith(
        fontSize: 13,
        color: selected || needsInput
            ? tokens.textPrimary
            : tokens.textSecondary,
        fontWeight: selected
            ? FontWeight.w700
            : needsInput
            ? FontWeight.w600
            : FontWeight.w400,
      ),
    );
    return Semantics(
      key: lineageLabel == null
          ? null
          : ValueKey('session-lineage-${sessionRosterKey(session)}'),
      label: lineageLabel,
      button: true,
      selected: selected,
      child: SessionRenameRegion(
        tool: session.tool,
        sessionId: session.id,
        title: session.title,
        session: session,
        child: RosterSwipe(
          leftToo: leftSwipeHides,
          icon: sessionVisibilityIcon(hidden: hidden),
          label: hidden ? l10n.sessionUnhide : l10n.sessionHide,
          onSwiped: () =>
              requestSessionVisibility(context, [session], hidden: !hidden),
          child: Material(
            color: selected ? tokens.surfaceHover : tokens.sidebar,
            borderRadius: radius,
            child: InkWell(
              onTap: onTap,
              borderRadius: radius,
              hoverColor: tokens.surfaceHover,
              child: ConstrainedBox(
                constraints: BoxConstraints(minHeight: compact ? 40 : 36),
                child: Padding(
                  padding: EdgeInsets.only(
                    left: 28 + _kSessionRowIndentStep * indentDepth,
                    right: 4,
                  ),
                  child: Row(
                    children: [
                      // The display status: a parent whose own turn has ended
                      // still reads Working while a subagent under it works.
                      // Display only; Session Detail keeps the canonical
                      // status.
                      SessionHarnessLogo(
                        tool: session.tool,
                        size: 16,
                        tooltip: false,
                        status: liveStatus
                            ? row.effectiveStatus
                            : SessionStatus.idle,
                        ready: liveStatus && readyToReview,
                        readyKey: ValueKey(
                          'session-ready-'
                          '${sessionCompositeRosterKey(session)}',
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Tooltip(
                          // Hover still reveals the full title. A touch hold
                          // opens the row's action menu.
                          triggerMode: TooltipTriggerMode.manual,
                          message: [
                            title,
                            if (session.currentAgent != null)
                              session.currentAgent!,
                            _subtitle(context, session),
                          ].join('\n'),
                          waitDuration: const Duration(milliseconds: 600),
                          child: project == null
                              ? titleText
                              : Column(
                                  mainAxisSize: MainAxisSize.min,
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    titleText,
                                    Text(
                                      project!,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: theme.textTheme.labelSmall
                                          ?.copyWith(
                                            color: tokens.textTertiary,
                                          ),
                                    ),
                                  ],
                                ),
                        ),
                      ),
                      if (childCount > 0) _childDisclosure(context),
                      if (!liveStatus)
                        Text(
                          l10n.sessionRosterCachedRowLabel,
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: tokens.textTertiary,
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _childDisclosure(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    final descendants = <String>[];
    final pending = [...lineage.childKeysOf(row.key)];
    while (pending.isNotEmpty) {
      final key = pending.removeLast();
      descendants.add(key);
      pending.addAll(lineage.childKeysOf(key));
    }
    final waiting = descendants
        .where(
          (key) =>
              lineage.sessionForKey(key)?.status == SessionStatus.needsInput,
        )
        .length;
    final ready = descendants.where(readyKeys.contains).length;
    final marks = StateMarkColors.of(context);
    final childColor =
        switch (liveStatus) {
          true when waiting > 0 => marks.needsInput.resolve(context),
          true when ready > 0 => marks.ready.resolve(context),
          _ => null,
        } ??
        tokens.textTertiary;
    final disclosureLabel = row.childrenRevealed
        ? l10n.sessionRosterHideChildren(childCount)
        : l10n.sessionRosterShowChildren(childCount);
    final childAttention = liveStatus
        ? l10n.workspaceChildAttention(descendants.length, waiting, ready)
        : l10n.workspaceStateUnavailable;
    final linkedLabel = '$disclosureLabel. $childAttention';
    return Tooltip(
      message: linkedLabel,
      excludeFromSemantics: true,
      child: SizedBox(
        width: compact ? 40 : 28,
        height: compact ? 40 : 36,
        child: TextButton(
          key: ValueKey('session-children-${sessionRosterKey(session)}'),
          style: TextButton.styleFrom(
            padding: EdgeInsets.zero,
            minimumSize: Size.zero,
            foregroundColor: childColor,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(tokens.radiusSm),
            ),
          ),
          onPressed: () =>
              onToggleChildren(session, revealed: row.childrenRevealed),
          child: Semantics(
            label: linkedLabel,
            expanded: row.childrenRevealed,
            excludeSemantics: true,
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Text(
                  '$childCount',
                  style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: childColor,
                    fontSize: 10,
                  ),
                ),
                const SizedBox(width: 2),
                StrokeIcon(
                  StrokeGlyph.chevronDown,
                  size: 10,
                  color: childColor,
                  quarterTurns: row.childrenRevealed ? 0 : 3,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _subtitle(BuildContext context, SessionInfo session) {
    final l10n = AppLocalizations.of(context);
    final parts = <String>[sessionToolLabel(l10n, session.tool)];
    if (sessionModelLabel(session) case final model?) parts.add(model);
    if (session.origin case final origin?) {
      final label = switch (origin) {
        SessionOrigin.subagent => l10n.sessionRosterOriginSubagent,
        SessionOrigin.exec => l10n.sessionRosterOriginAutomation,
        SessionOrigin.vscode => l10n.sessionRosterOriginVscode,
        SessionOrigin.unknown => null,
      };
      if (label != null) parts.add(label);
    }
    if (session.updatedAt != null) {
      parts.add(relativeTimeFor(session.updatedAt!));
    }
    final label = parts.join(' · ');
    final technicalId = sessionModelTechnicalId(session);
    if (technicalId == null) return label;
    final model = session.currentModel;
    final tooltip = switch ((model?.variant, model?.reasoningEffort)) {
      (final String variant, final String effort) =>
        l10n.sessionRosterModelTooltipFull(technicalId, variant, effort),
      (final String variant, null) => l10n.sessionRosterModelTooltipVariant(
        technicalId,
        variant,
      ),
      (null, final String effort) => l10n.sessionRosterModelTooltipEffort(
        technicalId,
        effort,
      ),
      _ => l10n.sessionRosterModelTooltip(technicalId),
    };
    return '$label\n$tooltip';
  }
}

/// The display name of the harness behind [tool], or [tool] itself when this
/// client has no name for it.
String sessionToolLabel(AppLocalizations l10n, String tool) =>
    switch (tool.toLowerCase()) {
      'claude' => l10n.sessionRosterAgentClaude,
      'codex' => l10n.sessionRosterAgentCodex,
      'opencode' => l10n.sessionRosterAgentOpenCode,
      'pi' => l10n.sessionRosterAgentPi,
      'omp' => l10n.sessionRosterAgentOmp,
      'reasonix' => l10n.sessionRosterAgentReasonix,
      'grok' => l10n.sessionRosterAgentGrok,
      'cline' => l10n.sessionRosterAgentCline,
      'kilo' => l10n.sessionRosterAgentKilo,
      // The backend id and the product name differ here, so the fallback below
      // would render the command (`agy`) where every other row renders a name.
      'agy' => l10n.sessionRosterAgentAntigravity,
      _ => tool,
    };

/// The activity choice that shows a saved query window.
SessionActivityWindow rosterActivityWindow(SessionRosterQueryWindow window) =>
    switch (window) {
      SessionRosterQueryWindow.any => SessionActivityWindow.any,
      SessionRosterQueryWindow.today => SessionActivityWindow.today,
      SessionRosterQueryWindow.last7Days => SessionActivityWindow.last7Days,
      SessionRosterQueryWindow.last30Days => SessionActivityWindow.last30Days,
      _ => SessionActivityWindow.custom,
    };

/// How a roster names its activity window.
String rosterWindowLabel(
  AppLocalizations l10n,
  SessionRosterQueryWindow window,
) => switch (rosterActivityWindow(window)) {
  SessionActivityWindow.today => l10n.sessionRosterLast24Hours,
  SessionActivityWindow.last7Days => l10n.sessionRosterActivityLast7Days,
  SessionActivityWindow.last30Days => l10n.sessionRosterActivityLast30Days,
  SessionActivityWindow.custom => l10n.sessionRosterLastDays(window.days!),
  _ => l10n.sessionRosterActivityAny,
};

/// How a roster names the time filter in force.
String rosterTimeLabel(BuildContext context, SessionRosterFilters filters) {
  final l10n = AppLocalizations.of(context);
  final span = filters.span;
  if (span == null || span.isOpen) {
    return rosterWindowLabel(
      l10n,
      rosterQueryWindow(filters.activity, filters.customDays),
    );
  }
  return switch ((span.kind, span.from, span.to)) {
    (RosterSpanKind.lastHour, _, _) => l10n.sessionRosterLastHour,
    (RosterSpanKind.yesterday, _, _) => l10n.sessionRosterYesterday,
    (_, final from?, final to?) =>
      '${rosterDayLabel(context, from)} – ${rosterDayLabel(context, to)}',
    (_, final from?, _) => l10n.sessionRosterFromDate(
      rosterDayLabel(context, from),
    ),
    (_, _, final to?) => l10n.sessionRosterUntilDate(
      rosterDayLabel(context, to),
    ),
    _ => l10n.sessionRosterActivityAny,
  };
}

/// A day, with its year only when that is not this one.
String rosterDayLabel(BuildContext context, DateTime day) {
  final locale = Localizations.localeOf(context).toLanguageTag();
  return (day.year == DateTime.now().year
          ? DateFormat.MMMd(locale)
          : DateFormat.yMMMd(locale))
      .format(day);
}

/// The broker query and saved preference behind an activity choice.
SessionRosterQueryWindow rosterQueryWindow(
  SessionActivityWindow window,
  int customDays,
) => switch (window) {
  SessionActivityWindow.custom => SessionRosterQueryWindow.custom(customDays),
  SessionActivityWindow.any => SessionRosterQueryWindow.any,
  SessionActivityWindow.today => SessionRosterQueryWindow.today,
  SessionActivityWindow.last7Days => SessionRosterQueryWindow.last7Days,
  SessionActivityWindow.last30Days => SessionRosterQueryWindow.last30Days,
};

class _FilteredEmptyMessage extends StatelessWidget {
  const _FilteredEmptyMessage({super.key});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.all(24),
      child: Text(
        AppLocalizations.of(context).sessionRosterFilteredEmpty,
        textAlign: TextAlign.center,
      ),
    );
  }
}
