part of 'session_detail_page.dart';

/// Height of the row above a session: its name over its project, the state in
/// words, and its views.
const double kSessionStripHeight = 48;

/// The same on a phone, where the tab right above already names the session.
const double kSessionStripPhoneHeight = 36;

/// The row leaves out find and changes, which its menu has too, below this.
const double _kSessionStripRoomWidth = 340;

/// A camera hole divides the row where this much is left on both sides of it.
const double _kBesideHoleWidth = 130;

/// One live-only OpenCode retry line below the fixed session strip.
class _OpenCodeRetryStatusBand extends StatelessWidget {
  const _OpenCodeRetryStatusBand({required this.retry});

  final SessionTransientRetryStatus retry;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final primary = l10n.sessionOpenCodeRetrying;
    final secondary = l10n.sessionOpenCodeRetryDetail(retry.providerDetail);
    return Semantics(
      container: true,
      liveRegion: true,
      label: '$primary\n$secondary',
      excludeSemantics: true,
      child: ColoredBox(
        key: const Key('session-opencode-retry-status'),
        color: tokens.surface2,
        child: SelectionArea(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: StatusDot(color: tokens.statusWorking),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        primary,
                        style: theme.textTheme.labelMedium?.copyWith(
                          color: tokens.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        secondary,
                        style: theme.textTheme.bodySmall?.copyWith(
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
      ),
    );
  }
}

/// The single chrome row above the session body.
///
/// Chat is the only primary view; the other four are destinations reached from
/// [menu]. Entering one swaps the title slot for a back affordance, which is
/// why [onBack] and [viewLabel] arrive together.
class _SessionTopStrip extends StatelessWidget {
  const _SessionTopStrip({
    required this.title,
    required this.status,
    required this.contextLabel,
    required this.onInformation,
    required this.control,
    required this.freshness,
    required this.badgeLabel,
    required this.onStatusTap,
    required this.menu,
    required this.files,
    required this.onChanges,
    this.onFind,
    this.findLabel,
    this.onParent,
    this.restoringDrive = false,
    this.viewLabel,
    this.onBack,
    this.onPopRoute,
    this.hole,
    this.file,
  });

  /// The parts of the open file this bar stands above. The state of the
  /// session has no place beside them.
  final ValueListenable<FileViewerBarParts?>? file;

  /// The camera hole in this row, when it stands at the top of a full screen.
  final Rect? hole;

  final String title;
  final SessionStatus? status;

  /// The project and the agent, or the session this one works for.
  final String contextLabel;

  /// Leads to the session this one works for.
  final VoidCallback? onParent;

  /// Shows the session's full name, place and use.
  final VoidCallback onInformation;
  final SessionControlView control;

  /// The detail's one typed freshness state, consumed by the control pill.
  final SessionDetailFreshnessPresentation freshness;
  final String? badgeLabel;
  final VoidCallback onStatusTap;

  /// Whether a bounded automatic Drive restoration is being arbitrated.
  final bool restoringDrive;

  /// The `⋮` button, built by the page so this widget stays layout-only.
  final Widget menu;

  /// The button that leads to the session's files.
  final Widget files;

  /// Shows what the session changed.
  final VoidCallback? onChanges;

  /// Finds text in the conversation; null where there is none to search.
  final VoidCallback? onFind;

  /// What [onFind] looks through, where that is not the conversation.
  final String? findLabel;

  /// Name of the active sub-view. Null on Chat, where the title slot is the
  /// session title instead.
  final String? viewLabel;

  /// Returns to Chat from a sub-view. Null on Chat.
  final VoidCallback? onBack;

  /// Leaves the session entirely. Only supplied when this page sits on a
  /// poppable route, which is the phone/single-pane case — without it there
  /// would be no way back to the roster now that the AppBar is gone.
  final VoidCallback? onPopRoute;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final back = onBack;
    final leadingBack = back ?? onPopRoute;

    final tokens = context.tokens;
    final phone = WindowSizeClass.of(context) == WindowSizeClass.compact;
    final small = theme.textTheme.labelMedium?.copyWith(
      color: tokens.textSecondary,
    );
    final label = MarqueeText(
      contextLabel,
      key: const Key('session-detail-context-label'),
      playOnTap: true,
      style: small,
    );
    // A subagent names the session it works for, and leads to it.
    final under = onParent == null
        ? label
        : InkWell(
            key: const Key('session-detail-parent'),
            onTap: onParent,
            borderRadius: BorderRadius.circular(tokens.radiusSm),
            child: Row(
              children: [
                Icon(
                  Icons.subdirectory_arrow_left,
                  size: 14,
                  color: tokens.textSecondary,
                ),
                const SizedBox(width: 4),
                Expanded(child: label),
              ],
            ),
          );

    return LayoutBuilder(
      builder: (context, constraints) {
        Widget view(
          String key,
          String tooltip,
          StrokeGlyph glyph,
          VoidCallback onPressed,
        ) => IconButton(
          key: Key(key),
          tooltip: tooltip,
          onPressed: onPressed,
          style: _stripIconButtonStyle(context),
          icon: StrokeIcon(
            glyph,
            size: MediaQuery.textScalerOf(context).scale(18),
            color: tokens.textSecondary,
          ),
        );
        // Beside a hole in the middle the name stands before it and the views
        // after it; the state in words has no room there. A hole in a corner
        // only moves the row's edge.
        final hole = this.hole;
        final after = hole == null ? 0.0 : constraints.maxWidth - hole.right;
        final middle =
            hole != null &&
            hole.left >= _kBesideHoleWidth &&
            after >= _kBesideHoleWidth;
        final atStart =
            hole != null &&
            !middle &&
            hole.center.dx < constraints.maxWidth / 2;
        final start = atStart
            ? hole.right + 4
            : leadingBack != null
            ? 4.0
            : _ReadableColumn.gutterFor(constraints.maxWidth);
        final room = middle
            ? after >= 174
            : constraints.maxWidth >= _kSessionStripRoomWidth;
        final name = [
          if (back != null)
            _StripBackButton(
              key: const Key('session-detail-view-back'),
              tooltip: l10n.sessionViewBackTooltip,
              onPressed: back,
            )
          else if (onPopRoute != null)
            // Material's own BackButton, not a look-alike: this leaves
            // route, and the compact layout hides the bottom nav on the
            // promise that detail stays poppable.
            BackButton(
              key: const Key('session-detail-route-back'),
              onPressed: onPopRoute,
              style: _stripIconButtonStyle(context),
            ),
          Expanded(
            child: viewLabel != null
                ? MarqueeText(
                    viewLabel!,
                    key: const Key('session-detail-view-title'),
                    playOnTap: true,
                    style: theme.textTheme.bodyMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  )
                : Tooltip(
                    message: '${l10n.conversationEnhancementDetails}\n$title',
                    child: InkWell(
                      key: const Key('session-detail-information'),
                      borderRadius: BorderRadius.circular(
                        tokens.radiusSm,
                      ),
                      onTap: onInformation,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (!phone)
                              MarqueeText(
                                title,
                                key: const Key('session-detail-heading'),
                                playOnTap: true,
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            under,
                          ],
                        ),
                      ),
                    ),
                  ),
          ),
        ];
        final views = <Widget>[
          if (room)
            if (onFind case final onFind?)
              view(
                'session-detail-find',
                findLabel ?? l10n.sessionFind,
                StrokeGlyph.search,
                onFind,
              ),
          if (room)
            if (onChanges case final onChanges?)
              view(
                'session-detail-changes',
                l10n.sessionViewChanges,
                StrokeGlyph.changes,
                onChanges,
              ),
          if (file case final file?)
            ValueListenableBuilder(
              valueListenable: file,
              builder: (context, last, _) {
                final parts = last?.owner.mounted ?? false ? last : null;
                // Two faces take as much room as two buttons.
                final all = parts?.faces == null || !middle || after >= 200;
                return Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (parts?.faces case final faces?) ...[
                      faces,
                      const SizedBox(width: 2),
                    ],
                    if (all) ?parts?.find,
                    files,
                    ?parts?.menu(withFind: !all),
                  ],
                );
              },
            )
          else ...[
            files,
            menu,
          ],
        ];
        return ConstrainedBox(
          key: const Key('session-detail-top-strip'),
          constraints: BoxConstraints(
            minWidth: double.infinity,
            minHeight: phone ? kSessionStripPhoneHeight : kSessionStripHeight,
          ),
          child: Padding(
            padding: EdgeInsets.only(
              left: start,
              right: hole != null && !middle && !atStart
                  ? constraints.maxWidth - hole.left + 4
                  : phone
                  ? 4
                  : 12,
            ),
            child: Row(
              children: middle
                  ? [
                      SizedBox(
                        width: hole.left - start,
                        child: Row(children: name),
                      ),
                      SizedBox(width: hole.width),
                      Expanded(
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.end,
                          children: views,
                        ),
                      ),
                    ]
                  : [
                      ...name,
                      const SizedBox(width: 8),
                      if (file == null)
                        // Not a loose Flexible beside the name: Flex would keep
                        // half the free width for these few words. The cap ends
                        // long ones in dots at a large text size.
                        ConstrainedBox(
                          constraints: BoxConstraints(
                            maxWidth: math.min(240, constraints.maxWidth * .45),
                          ),
                          child: KeyedSubtree(
                            key: const Key(
                              'session-detail-bottom-status-button',
                            ),
                            child: _StatusChipButton(
                              control: control,
                              status: status,
                              freshness: freshness,
                              badgeLabel: badgeLabel,
                              onTap: onStatusTap,
                              restoringDrive: restoringDrive,
                              roomy: constraints.maxWidth >= 480,
                            ),
                          ),
                        ),
                      ...views,
                    ],
            ),
          ),
        );
      },
    );
  }
}

/// A row that slides away upward and comes back.
class _SlidingRow extends StatelessWidget {
  const _SlidingRow({required this.away, required this.child});

  final bool away;
  final Widget child;

  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
    tween: Tween(end: away ? 0 : 1),
    duration: MediaQuery.disableAnimationsOf(context)
        ? Duration.zero
        : const Duration(milliseconds: 160),
    curve: Curves.easeOutCubic,
    builder: (context, shown, child) => ExcludeFocus(
      excluding: away,
      child: ClipRect(
        child: Align(
          alignment: Alignment.bottomCenter,
          heightFactor: shown,
          child: child,
        ),
      ),
    ),
    child: child,
  );
}

/// Tells [away] whether the reader is on the way down through [child]: true
/// after a little way towards the newest, false after a small pull back, near
/// the beginning, and where there is nothing to scroll. What moves by itself,
/// such as an answer that grows, does not count.
class _ReadingDown extends StatefulWidget {
  const _ReadingDown({required this.away, required this.child});

  final ValueNotifier<bool> away;
  final Widget child;

  @override
  State<_ReadingDown> createState() => _ReadingDownState();
}

class _ReadingDownState extends State<_ReadingDown> {
  static const double _enoughDown = 32;
  static const double _enoughUp = 8;

  bool _byHand = false;

  /// How far the reader went since the last turn, down or up.
  double _way = 0;

  bool _onScroll(ScrollNotification event) {
    if (event.depth != 0 || event.metrics.axis != Axis.vertical) return false;
    switch (event) {
      case UserScrollNotification():
        _byHand = event.direction != ScrollDirection.idle;
      case ScrollUpdateNotification(:final scrollDelta?) when _byHand:
        _way = (scrollDelta > 0) == (_way > 0)
            ? _way + scrollDelta
            : scrollDelta;
        if (_way < -_enoughUp ||
            event.metrics.extentBefore < kSessionStripPhoneHeight) {
          widget.away.value = false;
        } else if (_way > _enoughDown) {
          widget.away.value = true;
        }
    }
    return false;
  }

  bool _onMetrics(ScrollMetricsNotification event) {
    if (event.depth == 0 &&
        event.metrics.axis == Axis.vertical &&
        event.metrics.maxScrollExtent <= event.metrics.minScrollExtent) {
      widget.away.value = false;
    }
    return false;
  }

  @override
  Widget build(BuildContext context) =>
      NotificationListener<ScrollMetricsNotification>(
        onNotification: _onMetrics,
        child: NotificationListener<ScrollNotification>(
          onNotification: _onScroll,
          child: widget.child,
        ),
      );
}

/// Everything about a session: its full name, to change it too, where it runs,
/// and what it used.
Future<void> _showSessionInformation(
  BuildContext context, {
  required SessionDetailKey sessionKey,
  required String title,
  required String editableTitle,
  required bool canRename,
  required ValueChanged<String> onRename,
}) => showDialog<void>(
  context: context,
  builder: (context) => Consumer(
    builder: (context, ref, _) {
      final l10n = AppLocalizations.of(context);
      final current = ref.watch(sessionDetailControllerProvider(sessionKey));
      final info = current.sessionInfo;
      return Dialog(
        insetPadding: const EdgeInsets.all(24),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Align(
                  alignment: AlignmentDirectional.centerEnd,
                  child: IconButton(
                    tooltip: l10n.close,
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close),
                  ),
                ),
                _SessionTitleEditor(
                  title: info == null
                      ? title
                      : info.title.trim().isEmpty
                      ? l10n.sessionDetailTitleUntitled
                      : info.title,
                  editableTitle: info?.title ?? editableTitle,
                  tool: current.tool,
                  canRename: canRename,
                  busy: current.renameSessionActionState.isBusy,
                  onRename: onRename,
                ),
                const SizedBox(height: 12),
                _SessionFacts(tool: current.tool, info: info),
                const SizedBox(height: 12),
                _TelemetryPanel(telemetry: current.telemetry),
              ],
            ),
          ),
        ),
      );
    },
  ),
);

/// Shared sizing for the strip's icon buttons: as high as the row on a phone,
/// 32dp beside a mouse, holding a glyph that grows with the text scale.
ButtonStyle _stripIconButtonStyle(BuildContext context) {
  final extent = WindowSizeClass.of(context) == WindowSizeClass.compact
      ? const Size(38, kSessionStripPhoneHeight)
      : const Size.square(32);
  return IconButton.styleFrom(
    iconSize: MediaQuery.textScalerOf(context).scale(16),
    minimumSize: extent,
    fixedSize: extent,
    padding: EdgeInsets.zero,
    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
  );
}

/// Back chevron that leaves a sub-view for Chat.
class _StripBackButton extends StatelessWidget {
  const _StripBackButton({
    required this.tooltip,
    required this.onPressed,
    super.key,
  });

  final String tooltip;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return IconButton(
      tooltip: tooltip,
      onPressed: onPressed,
      style: _stripIconButtonStyle(context),
      icon: const Icon(Icons.arrow_back),
    );
  }
}

/// The session title, which is itself the rename affordance.
///
/// Tapping converts it in place into a single-line field at the same
/// typography (the Notion/VS Code pattern): Enter commits, Esc cancels, focus
/// loss commits. The standalone pencil is gone — it sat ~30dp from the drive
/// pill's own pencil and the two read as a bug.
class _SessionTitleEditor extends StatefulWidget {
  const _SessionTitleEditor({
    required this.title,
    required this.editableTitle,
    required this.tool,
    required this.canRename,
    required this.busy,
    required this.onRename,
    this.editing = false,
  });

  final String title;

  /// The text a rename starts from — the real title, or empty when unknown.
  final String editableTitle;
  final String tool;
  final bool canRename;
  final bool busy;
  final ValueChanged<String> onRename;

  /// Whether to start with the field open.
  final bool editing;

  @override
  State<_SessionTitleEditor> createState() => _SessionTitleEditorState();
}

class _SessionTitleEditorState extends State<_SessionTitleEditor>
    with WebHandoffHold<_SessionTitleEditor> {
  late final TextEditingController _controller;
  late final FocusNode _focusNode;
  bool _editing = false;
  bool _hovered = false;

  @override
  List<TextEditingController> get webHandoffControllers => [_controller];

  /// An in-progress rename is held nowhere but this field (N3b).
  ///
  /// Only while `_editing`: the controller keeps the last committed title after
  /// the field closes, and holding a handoff off for that would mean a tab that
  /// ever renamed a session never updates again.
  @override
  bool webHandoffHasContent() => _editing && _controller.text.isNotEmpty;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController();
    _focusNode = FocusNode(debugLabel: 'session-detail-title-rename')
      ..addListener(_onFocusChanged);
    if (widget.editing && widget.canRename) _begin();
  }

  @override
  void dispose() {
    _focusNode
      ..removeListener(_onFocusChanged)
      ..dispose();
    _controller.dispose();
    super.dispose();
  }

  void _onFocusChanged() {
    if (!_focusNode.hasFocus) _commit();
  }

  void _begin() {
    setState(() {
      _editing = true;
      _controller.value = TextEditingValue(
        text: widget.editableTitle,
        selection: TextSelection(
          baseOffset: 0,
          extentOffset: widget.editableTitle.length,
        ),
      );
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _editing) _focusNode.requestFocus();
    });
  }

  void _commit() {
    // Clearing `_editing` first is what makes Esc safe: cancelling tears the
    // field down, which fires the focus listener, which would otherwise commit
    // the very edit the user just abandoned.
    if (!_editing) return;
    final next = _controller.text;
    setState(() => _editing = false);
    webHandoffContentChanged();
    if (next.trim() != widget.editableTitle.trim()) widget.onRename(next);
  }

  void _cancel() {
    if (!_editing) return;
    setState(() => _editing = false);
    webHandoffContentChanged();
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    if (event.logicalKey == LogicalKeyboardKey.escape) {
      _cancel();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final titleStyle = theme.textTheme.titleSmall?.copyWith(
      fontWeight: FontWeight.w600,
    );

    if (_editing) {
      return Focus(
        onKeyEvent: _onKey,
        child: TextField(
          key: const Key('session-detail-rename-input'),
          controller: _controller,
          focusNode: _focusNode,
          maxLength: 200,
          style: titleStyle,
          onSubmitted: (_) => _commit(),
          decoration: InputDecoration(
            labelText: l10n.sessionDetailRenameFieldLabel,
            floatingLabelBehavior: FloatingLabelBehavior.never,
            counterText: '',
            isDense: true,
            filled: false,
            border: InputBorder.none,
            enabledBorder: InputBorder.none,
            focusedBorder: InputBorder.none,
            contentPadding: EdgeInsets.zero,
          ),
        ),
      );
    }

    final label = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: Text(
            widget.title,
            key: const Key('session-detail-wide-title'),
            style: titleStyle?.copyWith(
              decoration: _hovered && widget.canRename
                  ? TextDecoration.underline
                  : null,
              decorationStyle: TextDecorationStyle.dotted,
              decorationColor: tokens.textSecondary,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        if (widget.tool.isNotEmpty) ...[
          Text(
            ' · ',
            style: theme.textTheme.labelSmall?.copyWith(
              color: tokens.textTertiary,
            ),
          ),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 96),
            child: Text(
              widget.tool,
              key: const Key('session-detail-strip-tool'),
              style: theme.textTheme.labelSmall?.copyWith(
                color: tokens.textTertiary,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ],
        if (widget.busy) ...[
          const SizedBox(width: 8),
          const SizedBox.square(
            dimension: 12,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
        ],
      ],
    );

    if (!widget.canRename) {
      return Align(alignment: Alignment.centerLeft, child: label);
    }

    return Semantics(
      key: const Key('session-detail-rename-button'),
      container: true,
      button: true,
      enabled: !widget.busy,
      label: widget.title,
      hint: l10n.sessionDetailRenameTooltip,
      child: ExcludeSemantics(
        child: Tooltip(
          message: l10n.sessionDetailRenameTooltip,
          excludeFromSemantics: true,
          child: InkWell(
            borderRadius: BorderRadius.circular(tokens.radiusSm),
            onTap: widget.busy ? null : _begin,
            onHover: (hovered) {
              if (hovered != _hovered && mounted) {
                setState(() => _hovered = hovered);
              }
            },
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
              child: Align(alignment: Alignment.centerLeft, child: label),
            ),
          ),
        ),
      ),
    );
  }
}
