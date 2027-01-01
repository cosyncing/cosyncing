part of 'session_detail_page.dart';

/// Work of one kind, shown as one button above the message box.
typedef _BackgroundPart = ({String id, List<_LiveStateItem> items});

/// The kind [item] belongs to: a goal and a list of tasks stand alone, agents
/// and commands each share a button, and so does all that has ended.
String _backgroundPartOf(_LiveStateItem item) => item.isFinished
    ? 'ended'
    : item.kind != _LiveStateItemKind.activity
    ? item.id
    : _isBackgroundCommand(item)
    ? 'commands'
    : 'agents';

/// What goes on beside the conversation: goals, tasks, agents and commands.
///
/// It stands on top of the message box as one small button for each kind, and
/// only while there is something to show. A tap opens the list upward, so the
/// conversation never moves. What waits for an answer is shown in full.
class _BackgroundBand extends StatefulWidget {
  const _BackgroundBand({
    required this.sessionKey,
    required this.liveState,
    required this.commandProgress,
    required this.commands,
    required this.controller,
    required this.isConnected,
    required this.canPrompt,
    required this.archivedIdentities,
    required this.onArchive,
    required this.maxAskHeight,
  });

  final SessionDetailKey sessionKey;
  final SessionLiveState liveState;
  final SessionCommandProgress? commandProgress;
  final List<SlashCommand> commands;
  final SessionDetailController controller;
  final bool isConnected;
  final bool canPrompt;
  final Map<String, String> archivedIdentities;
  final ValueChanged<List<_LiveStateItem>> onArchive;

  /// How much of the window questions may take.
  final double maxAskHeight;

  @override
  State<_BackgroundBand> createState() => _BackgroundBandState();
}

class _BackgroundBandState extends State<_BackgroundBand> {
  /// Counts up when the open list has to be drawn again: it is a page of its
  /// own, above this one.
  final ValueNotifier<int> _news = ValueNotifier(0);
  String? _open;

  @override
  void didUpdateWidget(covariant _BackgroundBand oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_open == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _news.value++;
    });
  }

  @override
  void dispose() {
    _news.dispose();
    super.dispose();
  }

  List<_LiveStateItem> _items(AppLocalizations l10n) => _orderLiveStateItems([
    for (final item in _liveStateItemsFromParts(
      l10n,
      widget.liveState,
      widget.commandProgress,
    ))
      if (item.kind != _LiveStateItemKind.command &&
          (item.actionRequired ||
              widget.archivedIdentities[item.id] != item.archiveIdentity))
        item,
  ]);

  Widget _row(_LiveStateItem item, {required bool alone}) =>
      _DismissibleLiveStateRow(
        key: ValueKey('session-live-state-row-${item.id}'),
        item: item,
        onDismiss: item.actionRequired ? null : () => widget.onArchive([item]),
        child: _buildFullLiveStateItem(
          item,
          sessionKey: widget.sessionKey,
          alone: alone,
          goalCommand: _findGoalCommand(widget.commands),
          controller: widget.controller,
          isConnected: widget.isConnected,
          canPrompt: widget.canPrompt,
        ),
      );

  Future<void> _show(BuildContext button, String id) async {
    setState(() => _open = id);
    // What ends while the list is open stays in it, with its outcome.
    final seen = <String>{};
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    Widget list(BuildContext context) => ListenableBuilder(
      listenable: _news,
      builder: (context, _) => mounted
          ? _list(context, id, seen, heading: compact || id == 'ended')
          : const SizedBox.shrink(),
    );
    await (compact
        ? showAppSheet<void>(context, builder: list)
        : _showAbove(button, list));
    if (mounted) setState(() => _open = null);
  }

  Widget _list(
    BuildContext context,
    String id,
    Set<String> seen, {
    required bool heading,
  }) {
    final l10n = AppLocalizations.of(context);
    final items = [
      for (final item in _items(l10n))
        if (!item.actionRequired &&
            (_backgroundPartOf(item) == id || seen.contains(item.id)))
          item,
    ];
    if (items.isEmpty) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (context.mounted && (ModalRoute.isCurrentOf(context) ?? false)) {
          Navigator.pop(context);
        }
      });
      return const SizedBox.shrink();
    }
    seen.addAll(items.map((item) => item.id));
    final first = items.first;
    return SheetList(
      key: const Key('session-background-list'),
      children: [
        if (heading)
          SheetHeading(
            MenuHeading(
              title: switch (id) {
                'ended' => l10n.liveStateFinishedSection(items.length),
                'agents' when items.length > 1 => l10n.backgroundAgentsCount(
                  items.length,
                ),
                'commands' when items.length > 1 =>
                  l10n.backgroundCommandsCount(items.length),
                'agents' => l10n.backgroundAgent,
                'commands' => l10n.backgroundCommand,
                _ => first.label,
              },
            ),
            trailing: id != 'ended'
                ? null
                : TextButton(
                    key: const Key('session-live-state-clear-finished'),
                    onPressed: () => widget.onArchive(items),
                    child: Text(l10n.liveStateClearFinished),
                  ),
          ),
        for (final item in items) _row(item, alone: items.length == 1),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final items = _items(l10n);
    final asking = [
      for (final item in items)
        if (item.actionRequired) item,
    ];
    final parts = <String, _BackgroundPart>{};
    for (final item in items) {
      if (item.actionRequired) continue;
      final id = _backgroundPartOf(item);
      (parts[id] ??= (id: id, items: [])).items.add(item);
    }
    final progress = widget.commandProgress;
    if (asking.isEmpty && parts.isEmpty && progress == null) {
      return const SizedBox(key: Key('session-live-state-surface'));
    }
    return _ReadableColumn(
      child: Column(
        key: const Key('session-live-state-surface'),
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (asking.isNotEmpty)
            Container(
              key: const Key('session-live-state-asking'),
              margin: const EdgeInsets.only(top: 6, bottom: 4),
              constraints: BoxConstraints(maxHeight: widget.maxAskHeight),
              decoration: BoxDecoration(
                color: tokens.surface,
                border: Border.all(color: tokens.outline),
                borderRadius: BorderRadius.circular(tokens.radiusLg),
              ),
              clipBehavior: Clip.antiAlias,
              child: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final item in asking)
                      _row(item, alone: asking.length == 1),
                  ],
                ),
              ),
            ),
          if (parts.isNotEmpty || progress != null)
            _BackgroundLine(
              progress: progress,
              parts: [
                ...parts.values.where((part) => part.id.contains(':')),
                ?parts['agents'],
                ?parts['commands'],
                ?parts['ended'],
              ],
              open: _open,
              onOpen: _show,
            ),
        ],
      ),
    );
  }
}

/// The row of buttons, and a command that is at work on the conversation.
class _BackgroundLine extends StatelessWidget {
  const _BackgroundLine({
    required this.progress,
    required this.parts,
    required this.open,
    required this.onOpen,
  });

  final SessionCommandProgress? progress;
  final List<_BackgroundPart> parts;
  final String? open;
  final void Function(BuildContext button, String id) onOpen;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    double widthOf(String text) => (TextPainter(
      text: TextSpan(text: text, style: _backgroundText(context)),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
      maxLines: 1,
    )..layout()).width;
    bool named(_BackgroundPart part) =>
        part.id != 'ended' && part.items.length == 1;
    return LayoutBuilder(
      builder: (context, constraints) {
        // Names need a little room to say anything. Without it the symbols,
        // the counts and the times stay.
        var room = constraints.maxWidth;
        if (progress case final progress?) {
          room -= widthOf('${l10n.runningCommand(progress.name)} 59m 59s') + 48;
        }
        for (final part in parts) {
          final texts = named(part)
              ? ['Ten letters', '59m']
              : _backgroundCounts(l10n, part);
          for (final text in texts) {
            room -= widthOf(text) + 22;
          }
          room -= 24;
        }
        final names = room >= 0;
        final words =
            names ||
            constraints.maxWidth >=
                parts.fold<double>(0, (width, part) {
                  final texts = named(part)
                      ? ['59m']
                      : _backgroundCounts(l10n, part);
                  return texts.fold(
                    width + 24,
                    (width, text) => width + widthOf(text) + 22,
                  );
                });
        final children = [
          if (progress case final progress?)
            _CommandNotice(
              key: Key('session-command-progress-command:${progress.name}'),
              progress: progress,
            ),
          for (final part in parts)
            _BackgroundButton(
              key: ValueKey('session-background-${part.id}'),
              part: part,
              named: names,
              words: words,
              open: open == part.id,
              onOpen: (button) => onOpen(button, part.id),
            ),
        ];
        return Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Transform.translate(
            offset: const Offset(-8, 0),
            child: names
                ? Row(
                    children: [
                      for (final (index, child) in children.indexed)
                        if (progress != null && index == 0)
                          child
                        else if (named(
                          parts[index - (progress == null ? 0 : 1)],
                        ))
                          Flexible(child: child)
                        else
                          child,
                    ],
                  )
                : SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(children: children),
                  ),
          ),
        );
      },
    );
  }
}

TextStyle? _backgroundText(BuildContext context) =>
    Theme.of(
      context,
    ).textTheme.bodySmall?.copyWith(
      fontSize: 13,
      color: context.tokens.textSecondary,
    );

/// What a button of several things says: how many, and how they ended.
List<String> _backgroundCounts(AppLocalizations l10n, _BackgroundPart part) {
  final failed = part.items
      .where((item) => item.phase == _LiveStatePhase.failed)
      .length;
  return switch (part.id) {
    'agents' => [l10n.backgroundAgentsCount(part.items.length)],
    'commands' => [l10n.backgroundCommandsCount(part.items.length)],
    _ => [
      if (failed > 0) l10n.liveStateFailedCount(failed),
      if (part.items.length > failed)
        l10n.liveStateDoneCount(part.items.length - failed),
    ],
  };
}

class _BackgroundButton extends StatelessWidget {
  const _BackgroundButton({
    required this.part,
    required this.named,
    required this.words,
    required this.open,
    required this.onOpen,
    super.key,
  });

  final _BackgroundPart part;

  /// Whether there is room for the name of a single thing.
  final bool named;

  /// Whether there is room to say "2 agents" instead of 2.
  final bool words;
  final bool open;
  final ValueChanged<BuildContext> onOpen;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final style = _backgroundText(
      context,
    )?.copyWith(color: open ? tokens.textPrimary : null);
    final quiet = style?.copyWith(fontSize: 12, color: tokens.textTertiary);
    final item = part.items.first;
    final failed = part.items
        .where((item) => item.phase == _LiveStatePhase.failed)
        .length;
    final done = part.items.length - failed;
    Widget count(StrokeGlyph glyph, String text, Color color, Key key) => Row(
      key: key,
      mainAxisSize: MainAxisSize.min,
      children: [
        StrokeIcon(glyph, size: 15, color: color),
        const SizedBox(width: 6),
        Text(text, style: style?.copyWith(color: color), maxLines: 1),
      ],
    );
    final ended = part.id == 'ended';
    final name = part.items.length > 1
        ? _backgroundCounts(l10n, part).first
        : item.title;
    final label = ended
        ? _backgroundCounts(l10n, part).join(', ')
        : part.items.length > 1
        ? name
        : '${item.label}: $name';
    return Semantics(
      button: true,
      expanded: open,
      label: label,
      child: Tooltip(
        message: ended || part.items.length > 1 ? '' : name,
        excludeFromSemantics: true,
        child: InkWell(
          borderRadius: BorderRadius.circular(tokens.radiusSm),
          onTap: () => onOpen(context),
          child: Ink(
            decoration: BoxDecoration(
              color: open ? tokens.surface2 : null,
              borderRadius: BorderRadius.circular(tokens.radiusSm),
            ),
            child: ConstrainedBox(
              constraints: BoxConstraints(
                minHeight: usesTouchSizes(context) ? 36 : 28,
                minWidth: 40,
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8),
                child: ExcludeSemantics(
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (ended) ...[
                        if (failed > 0)
                          count(
                            StrokeGlyph.failed,
                            words
                                ? l10n.liveStateFailedCount(failed)
                                : '$failed',
                            tokens.statusError,
                            const Key('session-background-failed'),
                          ),
                        if (failed > 0 && done > 0) const SizedBox(width: 10),
                        if (done > 0)
                          count(
                            StrokeGlyph.done,
                            words ? l10n.liveStateDoneCount(done) : '$done',
                            tokens.textSecondary,
                            const Key('session-background-done'),
                          ),
                      ] else ...[
                        StrokeIcon(
                          item.glyph,
                          size: 15,
                          color: _liveStatePhaseColor(tokens, item.phase),
                        ),
                        if (named || part.items.length > 1) ...[
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              words || part.items.length == 1
                                  ? name
                                  : '${part.items.length}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: style,
                            ),
                          ),
                        ],
                        if (part.items.length == 1) ...[
                          if (item.total case final total? when total > 0) ...[
                            const SizedBox(width: 6),
                            Text(
                              '${item.done ?? 0}/$total',
                              key: const Key('session-background-progress'),
                              style: quiet,
                            ),
                          ],
                          if (item.phase == _LiveStatePhase.paused) ...[
                            const SizedBox(width: 6),
                            Text(l10n.paused, style: quiet),
                          ] else if (item.startedAtMs case final start?)
                            _Age(startedAtMs: start, style: quiet),
                        ],
                      ],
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
}

/// How long something has been going on, in whole minutes: next to the message
/// box nothing should move every second.
class _Age extends StatefulWidget {
  const _Age({required this.startedAtMs, required this.style});

  final int startedAtMs;
  final TextStyle? style;

  @override
  State<_Age> createState() => _AgeState();
}

class _AgeState extends State<_Age> with _WhileVisible {
  @override
  Duration get every => const Duration(seconds: 20);

  @override
  Widget build(BuildContext context) {
    final minutes =
        (DateTime.now().millisecondsSinceEpoch - widget.startedAtMs) ~/ 60000;
    if (minutes < 1) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(left: 6),
      child: Text(_formatCompactDuration(minutes * 60000), style: widget.style),
    );
  }
}

/// A command that is at work on the conversation itself, such as `/compact`.
class _CommandNotice extends StatefulWidget {
  const _CommandNotice({required this.progress, super.key});

  final SessionCommandProgress progress;

  @override
  State<_CommandNotice> createState() => _CommandNoticeState();
}

class _CommandNoticeState extends State<_CommandNotice> with _WhileVisible {
  @override
  Duration get every => const Duration(seconds: 1);

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final style = _backgroundText(context);
    return ConstrainedBox(
      constraints: BoxConstraints(minHeight: usesTouchSizes(context) ? 36 : 28),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            StrokeIcon(
              StrokeGlyph.single,
              size: 15,
              color: tokens.statusWorking,
            ),
            const SizedBox(width: 6),
            Semantics(
              liveRegion: true,
              child: Text(
                AppLocalizations.of(
                  context,
                ).runningCommand(widget.progress.name),
                style: style,
              ),
            ),
            const SizedBox(width: 6),
            Text(
              _formatElapsedMilliseconds(
                DateTime.now().millisecondsSinceEpoch -
                    widget.progress.startedAt,
              ),
              key: const Key('session-command-progress-elapsed'),
              style: style?.copyWith(fontSize: 12, color: tokens.textTertiary),
            ),
          ],
        ),
      ),
    );
  }
}

/// Draws again from time to time, but only while it can be seen.
mixin _WhileVisible<T extends StatefulWidget> on State<T> {
  Timer? _timer;
  bool _visible = false;

  Duration get every;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final visible = TickerMode.valuesOf(context).enabled;
    if (_visible == visible) return;
    _visible = visible;
    _timer?.cancel();
    _timer = visible
        ? Timer.periodic(every, (_) {
            if (mounted) setState(() {});
          })
        : null;
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }
}

/// Opens [builder] right above [button], over the conversation.
Future<void> _showAbove(BuildContext button, WidgetBuilder builder) {
  final navigator = Navigator.of(button);
  final tokens = button.tokens;
  return showGeneralDialog<void>(
    context: button,
    useRootNavigator: false,
    barrierDismissible: true,
    barrierLabel: MaterialLocalizations.of(button).modalBarrierDismissLabel,
    barrierColor: Colors.transparent,
    transitionDuration: MediaQuery.disableAnimationsOf(button)
        ? Duration.zero
        : const Duration(milliseconds: 120),
    pageBuilder: (context, _, _) {
      // A window of another size has the button in another place.
      MediaQuery.sizeOf(context);
      final overlay =
          navigator.overlay!.context.findRenderObject()! as RenderBox;
      final box = button.mounted
          ? button.findRenderObject() as RenderBox?
          : null;
      final rect = box == null || !box.attached
          ? Rect.zero
          : box.localToGlobal(Offset.zero, ancestor: overlay) & box.size;
      return CustomSingleChildLayout(
        delegate: _AboveButton(rect),
        child: Material(
          color: tokens.surface,
          elevation: 6,
          shadowColor: Colors.black26,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(tokens.radiusLg),
            side: BorderSide(color: tokens.outline),
          ),
          clipBehavior: Clip.antiAlias,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Builder(builder: builder),
          ),
        ),
      );
    },
  );
}

class _AboveButton extends SingleChildLayoutDelegate {
  const _AboveButton(this.button);

  final Rect button;

  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) {
    final width = math.min<double>(600, constraints.maxWidth - 24);
    return BoxConstraints(
      minWidth: width,
      maxWidth: width,
      maxHeight: math.min<double>(440, math.max(120, button.top - 24)),
    );
  }

  @override
  Offset getPositionForChild(Size size, Size childSize) => Offset(
    button.left.clamp(12, math.max(12, size.width - childSize.width - 12)),
    math.max(12, button.top - childSize.height - 6),
  );

  @override
  bool shouldRelayout(_AboveButton oldDelegate) => oldDelegate.button != button;
}
