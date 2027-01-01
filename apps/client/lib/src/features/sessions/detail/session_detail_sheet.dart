part of 'session_detail_page.dart';

/// Opens a session's sheet on a phone: its views, what can be done with it,
/// and its details.
Future<void> _showSessionSheet(
  BuildContext context, {
  required SessionDetailKey sessionKey,
  required _SessionViewMenu menu,
  required String title,
  required String editableTitle,
  required String contextLabel,
  required bool canRename,
  required ValueChanged<String> onRename,
  bool details = false,
}) async {
  final place = SessionPlaceMenu.of(
    context,
    '${sessionKey.tool}/${sessionKey.sessionId}',
  );
  final container = ProviderScope.containerOf(context, listen: false);
  final pins = container.read(sessionPinsProvider);
  final pin = RosterPin.session(sessionKey.tool, sessionKey.sessionId);
  final act = await showAppSheet<VoidCallback>(
    context,
    builder: (_) => _SessionSheet(
      sessionKey: sessionKey,
      menu: menu,
      title: title,
      editableTitle: editableTitle,
      contextLabel: contextLabel,
      canRename: canRename,
      onRename: onRename,
      place: place,
      pinned: pins?.items.contains(pin),
      onPin: () => toggleRosterPin(context, pins!, pin),
      details: details,
    ),
  );
  if (context.mounted) act?.call();
}

class _SessionSheet extends ConsumerStatefulWidget {
  const _SessionSheet({
    required this.sessionKey,
    required this.menu,
    required this.title,
    required this.editableTitle,
    required this.contextLabel,
    required this.canRename,
    required this.onRename,
    required this.place,
    required this.pinned,
    required this.onPin,
    required this.details,
  });

  final SessionDetailKey sessionKey;

  /// The views and what else the session's menu offers.
  final _SessionViewMenu menu;
  final String title;
  final String editableTitle;
  final String contextLabel;
  final bool canRename;
  final ValueChanged<String> onRename;

  /// What the session's place among the tabs offers.
  final SessionPlaceActions? place;

  /// Whether the session is pinned, or null while pins cannot be changed.
  final bool? pinned;
  final VoidCallback onPin;

  /// Whether to start with the details.
  final bool details;

  @override
  ConsumerState<_SessionSheet> createState() => _SessionSheetState();
}

class _SessionSheetState extends ConsumerState<_SessionSheet> {
  late bool _details = widget.details;
  bool _renaming = false;

  void _close([VoidCallback? act]) => Navigator.pop(context, act);

  void _show({required bool details, bool renaming = false}) => setState(() {
    _details = details;
    _renaming = renaming;
  });

  @override
  Widget build(BuildContext context) => AnimatedSize(
    duration: MediaQuery.disableAnimationsOf(context)
        ? Duration.zero
        : const Duration(milliseconds: 160),
    curve: Curves.easeOutCubic,
    alignment: Alignment.bottomCenter,
    child: _details ? _detailsPage(context) : _menuPage(context),
  );

  Widget _menuPage(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final menu = widget.menu;
    final telemetry = ref.watch(
      sessionDetailControllerProvider(
        widget.sessionKey,
      ).select((state) => state.telemetry),
    );
    final destinations = menu._destinations(l10n);
    final small = Theme.of(
      context,
    ).textTheme.labelMedium?.copyWith(color: tokens.textSecondary);
    SheetAction row(MenuAction action) =>
        SheetAction(action, onTap: () => _close(action.onSelected));
    return SheetList(
      key: const Key('session-sheet'),
      children: [
        SheetHeading(
          MenuHeading(
            title: widget.title,
            detail: widget.contextLabel,
            leading: SessionHarnessLogo(
              tool: widget.sessionKey.tool,
              size: 18,
              named: false,
            ),
          ),
          trailing: widget.canRename
              ? IconButton(
                  key: const Key('session-sheet-rename'),
                  tooltip: l10n.sessionDetailRenameTooltip,
                  onPressed: () => _show(details: true, renaming: true),
                  icon: StrokeIcon(
                    StrokeGlyph.edit,
                    color: tokens.textSecondary,
                  ),
                )
              : null,
        ),
        InkWell(
          key: const Key('session-information'),
          borderRadius: BorderRadius.circular(tokens.radiusMd),
          onTap: () => _show(details: true),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Padding(
              padding: const EdgeInsetsDirectional.only(start: 44, end: 12),
              child: Row(
                children: [
                  if (telemetry.hasContext) ...[
                    Text(
                      l10n.sessionSheetContext(
                        telemetry.contextPercent!.round(),
                      ),
                      style: small,
                    ),
                    const SizedBox(width: 12),
                    Expanded(child: _ContextBar(telemetry: telemetry)),
                    const SizedBox(width: 12),
                  ],
                  Text(
                    telemetry.hasContext
                        ? l10n.sessionSelectionDetails
                        : l10n.conversationEnhancementDetails,
                    style: small,
                  ),
                  StrokeIcon(
                    StrokeGlyph.chevronDown,
                    size: 16,
                    quarterTurns: 3,
                    color: tokens.textTertiary,
                  ),
                ],
              ),
            ),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(4, 4, 4, 8),
          child: _ViewTiles(
            destinations: destinations,
            active: menu.view,
            onSelect: (view) => _close(() => menu.onSelectView(view)),
          ),
        ),
        if (menu.onFind case final onFind?)
          row(
            MenuAction(
              key: const Key('session-find'),
              glyph: StrokeGlyph.search,
              label: l10n.sessionFind,
              onSelected: onFind,
            ),
          ),
        ...?widget.place?.beside.map(row),
        if (widget.pinned case final pinned?)
          row(
            MenuAction(
              key: const Key('session-sheet-pin'),
              glyph: StrokeGlyph.pin,
              label: pinned ? l10n.sessionRosterUnpin : l10n.sessionRosterPin,
              onSelected: widget.onPin,
            ),
          ),
        row(
          MenuAction(
            key: const Key('session-tool-visibility-toggle'),
            glyph: StrokeGlyph.steps,
            label: l10n.toolsHide,
            on: menu._toolsHidden,
            onSelected: menu._toggleTools,
          ),
        ),
        if (widget.place?.closeAll case final closeAll?) row(closeAll),
      ],
    );
  }

  Widget _detailsPage(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final current = ref.watch(
      sessionDetailControllerProvider(widget.sessionKey),
    );
    final info = current.sessionInfo;
    return SheetList(
      key: const Key('session-sheet-details'),
      children: [
        Row(
          children: [
            IconButton(
              key: const Key('session-sheet-back'),
              tooltip: MaterialLocalizations.of(context).backButtonTooltip,
              onPressed: () => _show(details: false),
              icon: const StrokeIcon(StrokeGlyph.back, size: 20),
            ),
            Expanded(
              child: Semantics(
                header: true,
                child: Text(
                  l10n.conversationEnhancementDetails,
                  style:
                      Theme.of(
                        context,
                      ).textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                ),
              ),
            ),
          ],
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 4, 12, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _SessionTitleEditor(
                title: info == null
                    ? widget.title
                    : info.title.trim().isEmpty
                    ? l10n.sessionDetailTitleUntitled
                    : info.title,
                editableTitle: info?.title ?? widget.editableTitle,
                tool: current.tool,
                canRename: widget.canRename,
                busy: current.renameSessionActionState.isBusy,
                onRename: widget.onRename,
                editing: _renaming,
              ),
              const SizedBox(height: 8),
              _SessionFacts(tool: current.tool, info: info),
              const SizedBox(height: 12),
              _SessionUse(telemetry: current.telemetry),
            ],
          ),
        ),
      ],
    );
  }
}

/// One view of a session, as its menu names it.
typedef _ViewDestination = ({
  _SessionDetailView view,
  String name,
  String label,
  StrokeGlyph glyph,
  int count,
  bool dot,
});

/// The views as tiles, the one on screen filled.
class _ViewTiles extends StatelessWidget {
  const _ViewTiles({
    required this.destinations,
    required this.active,
    required this.onSelect,
  });

  final List<_ViewDestination> destinations;
  final _SessionDetailView active;
  final ValueChanged<_SessionDetailView> onSelect;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final large = MediaQuery.textScalerOf(context).scale(10) > 14;
    final columns = large
        ? 2
        : destinations.length > 4
        ? 3
        : 4;
    Widget tile(_ViewDestination to) {
      final chosen = to.view == active;
      final ink = chosen ? tokens.accentInk : tokens.textPrimary;
      return MergeSemantics(
        child: Semantics(
          button: true,
          selected: chosen,
          child: Material(
            color: chosen ? tokens.accent : tokens.surface2,
            borderRadius: BorderRadius.circular(tokens.radiusMd),
            child: InkWell(
              key: Key('session-detail-view-item-${to.name}'),
              borderRadius: BorderRadius.circular(tokens.radiusMd),
              onTap: () => onSelect(to.view),
              child: Stack(
                alignment: Alignment.center,
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 10,
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        StrokeIcon(to.glyph, size: 20, color: ink),
                        const SizedBox(height: 4),
                        Text(
                          to.label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(
                            context,
                          ).textTheme.labelMedium?.copyWith(color: ink),
                        ),
                      ],
                    ),
                  ),
                  if (to.count > 0 || to.dot)
                    PositionedDirectional(
                      top: 6,
                      end: 6,
                      child: _MenuSignalBadge(
                        name: to.name,
                        count: to.count,
                        onAccent: chosen,
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      );
    }

    return Column(
      children: [
        for (var at = 0; at < destinations.length; at += columns) ...[
          if (at > 0) const SizedBox(height: 8),
          Row(
            children: [
              for (var i = at; i < at + columns; i++) ...[
                if (i > at) const SizedBox(width: 8),
                Expanded(
                  child: i < destinations.length
                      ? tile(destinations[i])
                      : const SizedBox.shrink(),
                ),
              ],
            ],
          ),
        ],
      ],
    );
  }
}

/// How much of the model's context is used.
class _ContextBar extends StatelessWidget {
  const _ContextBar({required this.telemetry});

  final SessionTelemetry telemetry;

  @override
  Widget build(BuildContext context) => LinearProgressIndicator(
    key: const Key('session-detail-telemetry-context-bar'),
    value: telemetry.contextPercent! / 100,
    minHeight: 4,
    borderRadius: BorderRadius.circular(2),
    color: telemetry.isContextCritical ? context.tokens.statusError : null,
  );
}

/// Names and values below each other, the values in one column.
class _Facts extends StatelessWidget {
  const _Facts(this.facts);

  final List<(String, Widget)> facts;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context).textTheme;
    return Table(
      columnWidths: const {0: FlexColumnWidth(2), 1: FlexColumnWidth(5)},
      defaultVerticalAlignment: TableCellVerticalAlignment.baseline,
      textBaseline: TextBaseline.alphabetic,
      children: [
        for (final (name, value) in facts)
          TableRow(
            children: [
              Padding(
                padding: const EdgeInsetsDirectional.only(
                  top: 5,
                  bottom: 5,
                  end: 12,
                ),
                child: Text(
                  name,
                  style: theme.bodyMedium?.copyWith(
                    color: tokens.textSecondary,
                  ),
                ),
              ),
              DefaultTextStyle.merge(
                style: theme.bodyMedium?.copyWith(color: tokens.textPrimary),
                child: value,
              ),
            ],
          ),
      ],
    );
  }
}

/// What a session is and where it runs.
class _SessionFacts extends StatelessWidget {
  const _SessionFacts({required this.tool, required this.info});

  final String tool;
  final SessionInfo? info;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final info = this.info;
    final model = info == null
        ? null
        : sessionModelLabel(info) ?? sessionModelTechnicalId(info);
    return _Facts([
      (l10n.newSessionAgentLabel, Text(sessionToolLabel(l10n, tool))),
      if (model != null) (l10n.newSessionModelLabel, Text(model)),
      if (info?.cwd case final cwd? when cwd.isNotEmpty)
        (
          l10n.sessionSheetFolder,
          Text.rich(
            TextSpan(
              children: [
                TextSpan(text: cwd),
                WidgetSpan(
                  alignment: PlaceholderAlignment.middle,
                  child: InkResponse(
                    key: const Key('session-sheet-copy-folder'),
                    radius: 20,
                    onTap: () =>
                        unawaited(Clipboard.setData(ClipboardData(text: cwd))),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      child: StrokeIcon(
                        StrokeGlyph.copy,
                        size: 15,
                        color: context.tokens.textTertiary,
                        semanticLabel: l10n.transcriptFileLinkCopyPath,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      if (info?.machine case final machine? when machine.isNotEmpty)
        (l10n.brokerGateBrokerFieldLabel, Text(machine)),
      if (info?.createdAt case final at?)
        (
          l10n.sessionTurnTelemetryStartedLabel,
          Text(_formatTurnClock(context, at)),
        ),
    ]);
  }
}

/// What a session has used: the context, three figures, and the rest.
class _SessionUse extends StatelessWidget {
  const _SessionUse({required this.telemetry});

  final SessionTelemetry telemetry;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final theme = Theme.of(context).textTheme;
    final muted = theme.bodySmall?.copyWith(color: tokens.textSecondary);
    if (telemetry.isEmpty) {
      return Text(
        l10n.sessionDetailTelemetryEmpty,
        key: const Key('session-detail-telemetry-empty'),
        style: muted,
      );
    }
    final figures = [
      if (telemetry.inputTokens case final value?)
        (l10n.sessionDetailTelemetryInput, formatTokenCount(value)),
      if (telemetry.outputTokens case final value?)
        (l10n.sessionDetailTelemetryOutput, formatTokenCount(value)),
      if (telemetry.turnCount case final value?)
        (l10n.sessionDetailTelemetryTurns, '$value'),
    ];
    final rest = _telemetryRows(l10n, telemetry)
        .where((row) => !figures.any((figure) => figure.$1 == row.$1))
        .where((row) => row.$1 != l10n.sessionDetailTelemetryContextUsed)
        .toList();
    return Column(
      key: const Key('session-detail-telemetry-panel'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (telemetry.hasContext) ...[
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.sessionDetailTelemetryContextUsed,
                  style: muted,
                ),
              ),
              Text(
                _describeContext(telemetry),
                style: theme.bodyMedium?.copyWith(
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          _ContextBar(telemetry: telemetry),
          const SizedBox(height: 16),
        ],
        if (figures.isNotEmpty) ...[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (final (name, value) in figures)
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        value,
                        style: theme.titleLarge?.copyWith(
                          fontWeight: FontWeight.w600,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                      Text(name, style: muted),
                    ],
                  ),
                ),
            ],
          ),
          const SizedBox(height: 12),
        ],
        if (rest.isNotEmpty)
          _Facts([for (final (name, value) in rest) (name, Text(value))]),
      ],
    );
  }
}
