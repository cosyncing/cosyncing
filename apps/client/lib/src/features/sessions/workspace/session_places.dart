part of 'sessions_workspace.dart';

/// The open sessions in one place, or in two beside each other or one above
/// the other. Each has its own tabs and shows a session or Overview.
///
/// All pages live in one [RetainedSessionPages] over both places, so a session
/// that moves keeps its draft, its scroll position and its connection.
class _SessionPlaces extends ConsumerStatefulWidget {
  const _SessionPlaces({
    required this.open,
    required this.active,
    required this.other,
    required this.source,
    required this.room,
    required this.drawerLayout,
    required this.strip,
    required this.onOpenRoster,
    required this.showLiveStatus,
    required this.promptTargetKey,
    required this.onCloseAll,
    required this.overview,
    required this.buildDetail,
  });

  final OpenSessionsState open;

  /// The session shown in the place in use, or null for Overview.
  final SessionRef? active;

  /// The session shown in the other place, or null for Overview.
  final SessionRef? other;
  final RosterSource? source;

  /// How two places would stand, or null where only one fits.
  final WorkspaceSplitWay? room;
  final bool drawerLayout;

  /// The strip beside a camera hole at the top of a full screen. One session
  /// has its bar there; over two it stays empty.
  final CameraStrip? strip;
  final VoidCallback? onOpenRoster;
  final bool showLiveStatus;
  final String? promptTargetKey;
  final Future<void> Function(List<SessionRef> tabs) onCloseAll;
  final Widget overview;
  final SessionDetailPaneBuilder buildDetail;

  @override
  ConsumerState<_SessionPlaces> createState() => _SessionPlacesState();
}

class _SessionPlacesState extends ConsumerState<_SessionPlaces> {
  /// The first place's share of the room while the line is moved.
  double? _share;

  /// The tab being moved, where it is, and where letting go would put it.
  final ValueNotifier<_Pulled?> _pulled = ValueNotifier(null);

  /// The bars of the sessions, while they stand beside a camera hole.
  final SessionBars _bars = SessionBars();

  /// As last built, for a tab that is let go of.
  WorkspaceSplitLayout? _layout;

  OpenSessionsController get _tabs =>
      ref.read(openSessionsControllerProvider.notifier);

  OpenSessionsSplit? get _split => widget.open.split;

  /// How the two stand, or null while one is shown.
  WorkspaceSplitWay? get _way => _split == null ? null : widget.room;

  @override
  void dispose() {
    _pulled.dispose();
    _bars.dispose();
    super.dispose();
  }

  /// The places on screen: both, or the one in use.
  List<bool> get _shown =>
      _way != null ? const [false, true] : [_split?.inSecond ?? false];

  /// What a place shows, null for Overview.
  SessionRef? _sessionOf({required bool second}) =>
      second == (_split?.inSecond ?? false) ? widget.active : widget.other;

  void _use({required bool second}) => _tabs.useSide(second: second);

  @override
  Widget build(BuildContext context) {
    final strip = widget.strip;
    final hole = _way == null ? strip?.hole : null;
    final active = widget.active;
    // The same widgets with and without the strip, so that the pages stay.
    return Column(
      children: [
        SizedBox(
          height: strip?.height ?? 0,
          child: hole == null || active == null
              ? null
              : ListenableBuilder(
                  listenable: _bars,
                  builder: (context, _) =>
                      _bars.of(active.key) ?? const SizedBox.shrink(),
                ),
        ),
        Expanded(
          child: MediaQuery.removePadding(
            context: context,
            removeTop: true,
            child: SessionBarPlace(
              bars: hole == null ? null : _bars,
              hole: hole,
              child: _places(),
            ),
          ),
        ),
      ],
    );
  }

  Widget _places() => LayoutBuilder(
    builder: (context, constraints) {
      final layout = _layout = WorkspaceSplitLayout(
        area: constraints.biggest,
        stripHeight: OpenSessionsTabStrip.heightIn(context),
        way: _way,
        share: _share ?? _split?.share ?? .5,
      );
      Rect sheetOf({required bool second}) =>
          layout.sheet(second: _way != null && second);
      // Beside another place the sheet has room at both of its upper corners.
      bool trailing({required bool second}) =>
          widget.drawerLayout || (_way == WorkspaceSplitWay.beside && !second);
      // Every layer has a key: the pages keep their state, and the caret, when
      // a strip or the line before them comes or goes.
      return Stack(
        children: [
          for (final second in _shown)
            Positioned.fromRect(
              key: ValueKey(('tabs', second)),
              rect: layout.tabs(second: _way != null && second),
              child: Listener(
                onPointerDown: (_) => _use(second: second),
                child: _strip(layout, second: second),
              ),
            ),
          Positioned.fill(
            key: const ValueKey('pages'),
            child: SessionPlaceMenu(
              actionsFor: _placeMenu,
              child: RetainedSessionPages(
                source: widget.source,
                open: widget.open,
                visibleKeys: {
                  for (final second in _shown)
                    if (_sessionOf(second: second) case final session?)
                      session.key,
                },
                place: (key) {
                  final second = _split?.second.contains(key) ?? false;
                  return (
                    rect: sheetOf(second: second),
                    trailing: trailing(second: second),
                  );
                },
                onUse: (key) =>
                    _use(second: _split?.second.contains(key) ?? false),
                builder: widget.buildDetail,
              ),
            ),
          ),
          for (final second in _shown)
            if (_sessionOf(second: second) == null)
              Positioned.fromRect(
                key: ValueKey(('overview', second)),
                rect: sheetOf(second: second),
                child: Listener(
                  onPointerDown: (_) => _use(second: second),
                  child: WorkspaceSheet(
                    leading: true,
                    trailing: trailing(second: second),
                    child: widget.overview,
                  ),
                ),
              ),
          if (_way case final way?) _line(layout, way),
          Positioned.fill(
            key: const ValueKey('pulled'),
            child: IgnorePointer(
              child: ValueListenableBuilder(
                valueListenable: _pulled,
                builder: (context, pulled, _) => pulled == null
                    ? const SizedBox.shrink()
                    : _PulledTab(pulled: pulled),
              ),
            ),
          ),
        ],
      );
    },
  );

  Widget _strip(WorkspaceSplitLayout layout, {required bool second}) {
    final open = widget.open;
    final tabs = open.side(second: second);
    final session = _sessionOf(second: second);
    final inUse = second == (_split?.inSecond ?? false);
    return OpenSessionsTabStrip(
      refs: tabs,
      width: layout.tabs(second: _way != null && second).width,
      second: second,
      inUse: inUse,
      activeKey: session?.key,
      // Overview has its button before the first tabs. The second place names
      // it while it shows it.
      onOverview: second && _way != null && session != null
          ? null
          : _tabs.showOverview,
      unreadCompletionKeys: ref.watch(workspaceUnreadCompletionKeysProvider),
      onCloseAll: () => unawaited(widget.onCloseAll(tabs)),
      onOpenRoster: second && _way != null ? null : widget.onOpenRoster,
      showLiveStatus: widget.showLiveStatus,
      onReorder: (from, to) => _tabs.reorder(from, to, second: second),
      onSelect: _tabs.activate,
      onClose: (key) => unawaited(_tabs.close(key)),
      promptTargetKey: widget.promptTargetKey,
      splitButton: _splitButton(second: second),
      tabMenu: _tabMenu,
      pull: (tab) => _Pull(this, tab),
    );
  }

  OpenSessionsSplitButton? _splitButton({required bool second}) {
    final l10n = AppLocalizations.of(context);
    final split = _split;
    if (split != null) {
      return _way == null
          ? (
              label: l10n.workspaceOtherSide,
              onPressed: () => _use(second: !split.inSecond),
              always: true,
            )
          : second
          ? (
              label: l10n.workspaceOneSide,
              onPressed: _tabs.oneSide,
              always: false,
            )
          : null;
    }
    // The next tab comes beside this one. A single tab stands beside Overview.
    final tabs = widget.open.refs;
    if (widget.room == null || tabs.isEmpty) return null;
    final at = tabs.indexWhere((tab) => tab.key == widget.active?.key);
    final next = tabs[(at + 1) % tabs.length];
    return (
      label:
          ref.read(workspaceSplitRoomProvider).way == WorkspaceSplitWay.beside
          ? l10n.workspaceOpenAnotherBeside
          : l10n.workspaceOpenAnotherBelow,
      onPressed: () => _tabs.openBeside(next),
      always: false,
    );
  }

  List<MenuAction> _tabMenu(SessionRef tab) {
    final l10n = AppLocalizations.of(context);
    return [
      if (_split == null) ...[
        if (widget.room != null)
          openBesideAction(
            l10n,
            ref.read(workspaceSplitRoomProvider).way,
            () => _tabs.openBeside(tab),
          ),
      ] else
        ..._splitMenu(l10n, tab.key),
      // A strip as narrow as a phone leaves its room to the tabs.
      if (WindowSizeClass.of(context) == WindowSizeClass.compact)
        _closeAll(l10n, tab.key),
    ];
  }

  List<MenuAction> _splitMenu(AppLocalizations l10n, String key) => [
    MenuAction(
      key: const Key('session-menu-across'),
      glyph: StrokeGlyph.swap,
      label: l10n.workspaceMoveAcross,
      onSelected: () => _tabs.moveAcross(key),
    ),
    MenuAction(
      key: const Key('session-menu-one-side'),
      glyph: StrokeGlyph.single,
      label: l10n.workspaceOneSide,
      onSelected: _tabs.oneSide,
    ),
  ];

  MenuAction _closeAll(AppLocalizations l10n, String key) => MenuAction(
    key: const Key('workspace-close-all-tabs'),
    glyph: StrokeGlyph.closeAll,
    label: l10n.workspaceCloseAllTabs,
    onSelected: () => unawaited(
      widget.onCloseAll(
        widget.open.side(second: _split?.second.contains(key) ?? false),
      ),
    ),
  );

  /// What the menu of an open session offers for its place.
  SessionPlaceActions _placeMenu(String key) {
    final l10n = AppLocalizations.of(context);
    final split = _split == null ? _splitButton(second: false) : null;
    return (
      beside: [
        if (_split != null)
          ..._splitMenu(l10n, key)
        else if (split != null)
          MenuAction(
            key: const Key('workspace-split-button'),
            glyph: widget.room == WorkspaceSplitWay.beside
                ? StrokeGlyph.split
                : StrokeGlyph.splitBelow,
            label: split.label,
            onSelected: split.onPressed,
          ),
      ],
      closeAll: _closeAll(l10n, key),
    );
  }

  /// The line between two places, over the gap and a little of both.
  Widget _line(WorkspaceSplitLayout layout, WorkspaceSplitWay way) {
    final across = way == WorkspaceSplitWay.beside;
    final middle =
        (across ? layout.first.right : layout.first.bottom) + kSplitGap / 2;
    // A finger needs more to take hold of, but only around the grip: beside it
    // are tabs and the message box.
    final touch = usesTouchSizes(context);
    final reach = touch ? 14.0 : workspaceSashHitWidth / 2;
    void move(double delta) => setState(
      () => _share = WorkspaceSplitLayout(
        area: layout.area,
        stripHeight: layout.stripHeight,
        way: way,
        share: (_share ?? layout.share) + delta / layout.room,
      ).share,
    );
    void keep() {
      if (_share case final share?) _tabs.setShare(share);
      setState(() => _share = null);
    }

    return Positioned.fromRect(
      key: const ValueKey('line'),
      rect: Rect.fromCenter(
        center: across
            ? Offset(middle, layout.area.height / 2)
            : Offset(layout.area.width / 2, middle),
        width: across
            ? 2 * reach
            : touch
            ? 96
            : layout.area.width,
        height: !across
            ? 2 * reach
            : touch
            ? 96
            : layout.area.height,
      ),
      child: WorkspaceSplitSash(
        key: const Key('workspace-places-sash'),
        axis: across ? Axis.horizontal : Axis.vertical,
        grip: true,
        label: AppLocalizations.of(context).workspaceSplitLine,
        separatorColor: context.tokens.textTertiary.withValues(alpha: .5),
        onDragStart: () {},
        onDragDelta: move,
        onDragEnd: keep,
        onReset: () => _tabs.setShare(.5),
        onStep: (delta) {
          move(delta);
          keep();
        },
      ),
    );
  }

  /// Where the tab [tab] would go at [position], a point of the window.
  _Pulled? _pullTo(SessionRef tab, Offset position) {
    final layout = _layout;
    final box = context.findRenderObject();
    if (layout == null || box is! RenderBox || !box.hasSize) return null;
    final at = box.globalToLocal(position);
    final split = _split;
    if (split != null) {
      final from = split.second.contains(tab.key);
      final target = _way != null && layout.place(second: !from).contains(at)
          ? layout.sheet(second: !from)
          : null;
      return _Pulled(
        tab,
        at,
        target,
        target == null ? null : () => _tabs.moveAcross(tab.key),
        away: !layout.tabs(second: _way != null && from).contains(at),
      );
    }
    final sheet = layout.sheet(second: false);
    final way = widget.room;
    Rect? target;
    var before = false;
    if (way != null && sheet.contains(at)) {
      final across = way == WorkspaceSplitWay.beside;
      final part = across
          ? (at.dx - sheet.left) / sheet.width
          : (at.dy - sheet.top) / sheet.height;
      if (part > .65 || part < .35) {
        before = part < .35;
        final half = across
            ? Size(sheet.width / 2, sheet.height)
            : Size(sheet.width, sheet.height / 2);
        target =
            (before
                ? sheet.topLeft
                : sheet.bottomRight - Offset(half.width, half.height)) &
            half;
      }
    }
    return _Pulled(
      tab,
      at,
      target,
      target == null ? null : () => _tabs.openBeside(tab, before: before),
      away: !layout.tabs(second: false).contains(at),
    );
  }
}

/// A tab on its way out of its strip.
final class _Pulled {
  const _Pulled(
    this.tab,
    this.at,
    this.target,
    this.act, {
    required this.away,
  });

  final SessionRef tab;
  final Offset at;

  /// The room it would take, or null where it stays.
  final Rect? target;
  final VoidCallback? act;

  /// Whether it has left its strip, which shows it no longer.
  final bool away;
}

final class _Pull implements WorkspaceTabPull {
  const _Pull(this._places, this._tab);

  final _SessionPlacesState _places;
  final SessionRef _tab;

  @override
  void moveTo(Offset? position) {
    if (!_places.mounted) return;
    _places._pulled.value = position == null
        ? null
        : _places._pullTo(_tab, position);
  }

  @override
  VoidCallback? dropAt(Offset position) =>
      _places.mounted ? _places._pullTo(_tab, position)?.act : null;
}

/// The tab under the finger or mouse, and the room it would take.
class _PulledTab extends StatelessWidget {
  const _PulledTab({required this.pulled});

  final _Pulled pulled;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final target = pulled.target;
    return Stack(
      children: [
        if (target != null)
          Positioned.fromRect(
            key: const Key('workspace-drop-target'),
            rect: target.deflate(6),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: tokens.statusWorking.withValues(alpha: .14),
                border: Border.all(color: tokens.statusWorking, width: 2),
                borderRadius: BorderRadius.circular(tokens.radiusLg),
              ),
            ),
          ),
        if (pulled.away)
          Positioned(
            left: pulled.at.dx + 12,
            top: pulled.at.dy + 12,
            child: Material(
              color: tokens.raised,
              elevation: 6,
              borderRadius: BorderRadius.circular(tokens.radiusMd),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 8,
                ),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 220),
                  child: Text(
                    pulled.tab.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
