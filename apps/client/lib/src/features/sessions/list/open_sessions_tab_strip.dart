import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_rename_region.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_focus.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_tab_actions.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_tab_selection.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Persistent strip of open sessions, including a single tab.
///
/// Presentational: it renders [refs] with [activeKey] highlighted and reports
/// selection/close via callbacks. Original harness artwork carries identity;
/// a separate amber marker identifies sessions that need input.
/// See `docs/architecture/client-ui.md`.
class OpenSessionsTabStrip extends ConsumerStatefulWidget {
  /// Creates an opened-sessions tab strip.
  const OpenSessionsTabStrip({
    required this.refs,
    required this.activeKey,
    required this.onSelect,
    required this.onClose,
    this.onReorder,
    this.promptTargetKey,
    this.hideWhenSingle = false,
    this.onOverview,
    this.onCloseAll,
    this.onCloseSelected,
    this.onOpenRoster,
    this.showLiveStatus = true,
    this.unreadCompletionKeys = const {},
    this.width,
    this.second = false,
    this.inUse = true,
    this.splitButton,
    this.tabMenu,
    this.pull,
    super.key,
  });

  /// Desktop tabs fill the same 40 dp row as the adjacent file tabs.
  static const double height = 40;

  /// Compact strip height.
  static const double compactHeight = 46;

  /// Space above and below a tab, where the strip's plane shows.
  static const double tabInset = 4;

  /// The strip's height in this window.
  static double heightIn(BuildContext context) =>
      WindowSizeClass.of(context) != WindowSizeClass.expanded
      ? compactHeight
      : height;

  /// The strip's width; the window's by default.
  final double? width;

  /// Whether these are the tabs of the second of two places.
  final bool second;

  /// Whether this is the place used last, so that its open tab stands out.
  final bool inUse;

  /// A button at the end for a second place, or for the other one.
  final OpenSessionsSplitButton? splitButton;

  /// What a tab's menu offers besides Rename.
  final List<SessionMenuEntry> Function(SessionRef)? tabMenu;

  /// Follows a tab moved out of the strip.
  final WorkspaceTabPull Function(SessionRef)? pull;

  /// The open sessions, left to right.
  final List<SessionRef> refs;

  /// The [SessionRef.key] of the active tab.
  final String? activeKey;

  /// Called with a tab's [SessionRef.key] when it is tapped.
  final ValueChanged<String> onSelect;

  /// Called with a tab's [SessionRef.key] when its close affordance is used.
  final ValueChanged<String> onClose;

  /// Moves a tab within the strip, or null to leave tabs fixed.
  ///
  /// `onReorderItem` semantics: `newIndex` is already adjusted for the removal
  /// at `oldIndex`.
  final void Function(int oldIndex, int newIndex)? onReorder;

  /// The tab that still owns typing while a *file* pane holds focus.
  ///
  /// Null whenever the focused pane is a session's own, which is the ordinary
  /// case: the active tab is then both the focused pane and the prompt target,
  /// and a mark saying so would be on screen permanently and mean nothing.
  ///
  final String? promptTargetKey;

  /// Whether to render nothing when fewer than two sessions are open.
  final bool hideWhenSingle;

  /// Explicit home destination, independent of open tab membership.
  final VoidCallback? onOverview;

  /// Closes the working set while leaving sessions running.
  final VoidCallback? onCloseAll;

  /// Optional route-aware close for a standalone compact session page.
  final VoidCallback? onCloseSelected;

  /// Drawer affordance for compact and medium layouts.
  final VoidCallback? onOpenRoster;

  /// False while the roster is unavailable; persisted activity is not live.
  final bool showLiveStatus;

  /// Durable unread completion markers already qualified to the active source.
  final Set<String> unreadCompletionKeys;

  @override
  ConsumerState<OpenSessionsTabStrip> createState() =>
      _OpenSessionsTabStripState();
}

/// The button at the end of the tabs that opens a second place, joins the two
/// again, or shows the one there is no room for.
typedef OpenSessionsSplitButton = ({
  String label,
  VoidCallback onPressed,
  bool always,
});

class _OpenSessionsTabStripState extends ConsumerState<OpenSessionsTabStrip> {
  /// Owned so the wheel handler and the bottom scrollbar can drive the same
  /// position the list scrolls.
  final ScrollController _controller = ScrollController();

  /// Latest scroll geometry for the bottom scrollbar: (pixels, max, viewport).
  ///
  /// Copied out of notifications rather than read live so the scrollbar also
  /// repaints when the *extent* changes without a scroll (a tab opened or
  /// closed), which [ScrollController]'s own listener does not report.
  (double, double, double)? _scrollGeometry;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String get _region => sessionTabsRegion(second: widget.second);

  void _selectTab(String key) {
    final activate = ref
        .read(workspaceTabSelectionProvider(_region).notifier)
        .select(
          key,
          widget.refs.map((entry) => entry.key).toList(),
          widget.activeKey,
        );
    ref.read(focusedPaneProvider.notifier).state = activate
        ? key
        : widget.activeKey;
    if (activate) widget.onSelect(key);
  }

  bool _rebuildScheduled = false;

  bool _syncScrollGeometry(ScrollMetrics metrics) {
    if (!metrics.hasContentDimensions) return false;
    final next = (
      metrics.pixels,
      metrics.maxScrollExtent,
      metrics.viewportDimension,
    );
    if (next == _scrollGeometry) return false;
    _scrollGeometry = next;
    // Metrics notifications can arrive during layout, where setState is
    // illegal; the scrollbar painter tracks pixel changes itself with no lag
    // (its repaint listenable is the scroll position), so a post-frame rebuild
    // here only needs to catch extent changes — a tab opened or closed.
    if (!_rebuildScheduled) {
      _rebuildScheduled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _rebuildScheduled = false;
        if (mounted) setState(() {});
      });
    }
    return false;
  }

  @override
  Widget build(BuildContext context) {
    final refs = widget.refs;
    final reorder = widget.onReorder;
    if ((refs.isEmpty && widget.onOverview == null) ||
        (widget.hideWhenSingle && refs.length < 2)) {
      return const SizedBox.shrink();
    }
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final compact = WindowSizeClass.of(context) != WindowSizeClass.expanded;
    final split = widget.splitButton;
    final closeAll = refs.isEmpty ? null : widget.onCloseAll;
    final buttonStyle = compact
        ? IconButton.styleFrom(
            fixedSize: const Size(40, 40),
            minimumSize: const Size(40, 40),
            padding: EdgeInsets.zero,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          )
        : null;
    final width = widget.width ?? MediaQuery.sizeOf(context).width;
    return WorkspaceTabSelectionRegion(
      region: _region,
      activeKey: widget.activeKey,
      child: Container(
        height: compact
            ? OpenSessionsTabStrip.compactHeight
            : OpenSessionsTabStrip.height,
        color: tokens.sidebar,
        padding: EdgeInsets.symmetric(horizontal: compact ? 4 : 8),
        child: Row(
          children: [
            if (widget.onOpenRoster != null)
              IconButton(
                key: const Key('workspace-open-drawer'),
                style: buttonStyle,
                tooltip: l10n.workspaceShowSessionsTooltip,
                onPressed: widget.onOpenRoster,
                icon: const StrokeIcon(StrokeGlyph.menu),
              ),
            if (widget.onOverview != null)
              _OverviewTab(
                key: const Key('workspace-overview-tab'),
                label: l10n.workspaceOverview,
                selected: widget.activeKey == null,
                compact: compact,
                onPressed: widget.onOverview!,
              ),
            Expanded(
              child: Stack(
                children: [
                  Positioned.fill(
                    child: Listener(
                      onPointerSignal: (event) =>
                          scrollWorkspaceTabs(_controller, event),
                      child: NotificationListener<ScrollMetricsNotification>(
                        onNotification: (notification) =>
                            _syncScrollGeometry(notification.metrics),
                        child: NotificationListener<ScrollNotification>(
                          onNotification: (notification) =>
                              _syncScrollGeometry(notification.metrics),
                          child: reorder == null
                              ? ListView.builder(
                                  controller: _controller,
                                  scrollDirection: Axis.horizontal,
                                  padding: EdgeInsets.symmetric(
                                    horizontal: compact ? 0 : 4,
                                  ),
                                  itemCount: refs.length,
                                  itemBuilder: (context, index) {
                                    final ref = refs[index];
                                    return _Tab(
                                      key: Key('open-session-tab-${ref.key}'),
                                      ref: ref,
                                      selected: ref.key == widget.activeKey,
                                      inUse: widget.inUse,
                                      width: width,
                                      menu: widget.tabMenu,
                                      alone: refs.length == 1,
                                      grouped: this.ref
                                          .watch(
                                            workspaceTabSelectionProvider(
                                              _region,
                                            ),
                                          )
                                          .keys
                                          .contains(ref.key),
                                      promptTarget:
                                          ref.key == widget.promptTargetKey,
                                      showLiveStatus: widget.showLiveStatus,
                                      unreadCompletion: widget
                                          .unreadCompletionKeys
                                          .contains(ref.key),
                                      onSelect: () => _selectTab(ref.key),
                                      onClose: () => widget.onClose(ref.key),
                                    );
                                  },
                                )
                              : ReorderableListView.builder(
                                  scrollController: _controller,
                                  scrollDirection: Axis.horizontal,
                                  buildDefaultDragHandles: false,
                                  padding: EdgeInsets.symmetric(
                                    horizontal: compact ? 0 : 4,
                                  ),
                                  itemCount: refs.length,
                                  onReorderItem: reorder,
                                  proxyDecorator: liftedWorkspaceTab,
                                  itemBuilder: (context, index) {
                                    final ref = refs[index];
                                    return WorkspaceTabReorderListener(
                                      key: Key('open-session-tab-${ref.key}'),
                                      index: index,
                                      onTap: () => _selectTab(ref.key),
                                      onHold: (position) => unawaited(
                                        showSessionTabMenu(
                                          this.context,
                                          tool: ref.tool,
                                          sessionId: ref.id,
                                          title: ref.title,
                                          entries:
                                              widget.tabMenu?.call(ref) ??
                                              const [],
                                          position: position,
                                        ),
                                      ),
                                      pull: widget.pull?.call(ref),
                                      child: _Tab(
                                        ref: ref,
                                        selected: ref.key == widget.activeKey,
                                        inUse: widget.inUse,
                                        width: width,
                                        menu: widget.tabMenu,
                                        alone: refs.length == 1,
                                        grouped: this.ref
                                            .watch(
                                              workspaceTabSelectionProvider(
                                                _region,
                                              ),
                                            )
                                            .keys
                                            .contains(ref.key),
                                        promptTarget:
                                            ref.key == widget.promptTargetKey,
                                        showLiveStatus: widget.showLiveStatus,
                                        unreadCompletion: widget
                                            .unreadCompletionKeys
                                            .contains(ref.key),
                                        onSelect: () => _selectTab(ref.key),
                                        onClose: () => widget.onClose(ref.key),
                                      ),
                                    );
                                  },
                                ),
                        ),
                      ),
                    ),
                  ),
                  Positioned(
                    left: 0,
                    right: 0,
                    bottom: 0,
                    // Leave 28 dp for desktop tabs above the draggable band.
                    height: compact ? 8 : 4,
                    child: _StripScrollbar(
                      key: const Key('open-sessions-tab-scrollbar'),
                      controller: _controller,
                      geometry: _scrollGeometry,
                      thumbColor: tokens.textTertiary,
                      activeThumbColor: tokens.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
            if (ref
                    .watch(workspaceTabSelectionProvider(_region))
                    .keys
                    .intersection(refs.map((entry) => entry.key).toSet())
                    .length >
                1)
              Semantics(
                liveRegion: true,
                child: IconButton(
                  key: const Key('workspace-close-selected-tabs'),
                  tooltip: l10n.workspaceCloseSelectedTabs(
                    ref
                        .watch(workspaceTabSelectionProvider(_region))
                        .keys
                        .length,
                  ),
                  onPressed:
                      widget.onCloseSelected ??
                      () => unawaited(closeWorkspaceTabSelection(context, ref)),
                  icon: StrokeIcon(StrokeGlyph.close, size: compact ? 18 : 16),
                ),
              ),
            if (split != null && (split.always || !compact))
              IconButton(
                key: const Key('workspace-split-button'),
                style: buttonStyle,
                tooltip: split.label,
                onPressed: split.onPressed,
                icon: StrokeIcon(StrokeGlyph.split, size: compact ? 18 : 16),
              ),
            if (compact && split != null && !split.always)
              // A narrow strip leaves its room to the tabs.
              PopupMenuButton<VoidCallback>(
                key: const Key('workspace-tabs-menu'),
                style: buttonStyle,
                tooltip: l10n.conversationEnhancementMore,
                icon: const StrokeIcon(StrokeGlyph.more),
                onSelected: (act) => act(),
                itemBuilder: (context) => [
                  PopupMenuItem(
                    key: const Key('workspace-split-button'),
                    value: split.onPressed,
                    child: Text(split.label),
                  ),
                  if (closeAll != null)
                    PopupMenuItem(
                      key: const Key('workspace-close-all-tabs'),
                      value: closeAll,
                      child: Text(l10n.workspaceCloseAllTabs),
                    ),
                ],
              )
            else if (closeAll != null)
              IconButton(
                key: const Key('workspace-close-all-tabs'),
                style: buttonStyle,
                tooltip: l10n.workspaceCloseAllTabs,
                onPressed: closeAll,
                icon: StrokeIcon(StrokeGlyph.closeAll, size: compact ? 18 : 16),
              ),
          ],
        ),
      ),
    );
  }
}

/// Draggable scrollbar shown only when the session tabs overflow.
class _StripScrollbar extends StatefulWidget {
  const _StripScrollbar({
    required this.controller,
    required this.geometry,
    required this.thumbColor,
    required this.activeThumbColor,
    super.key,
  });

  /// Minimum thumb length, so a long tab set still leaves something to grab.
  static const double minThumbWidth = 32;

  final ScrollController controller;

  /// (pixels, maxScrollExtent, viewportDimension) of the strip, or null before
  /// the first layout.
  final (double, double, double)? geometry;

  final Color thumbColor;
  final Color activeThumbColor;

  @override
  State<_StripScrollbar> createState() => _StripScrollbarState();
}

class _StripScrollbarState extends State<_StripScrollbar> {
  bool _hovered = false;
  bool _dragging = false;

  bool get _overflows {
    final geometry = widget.geometry;
    return geometry != null && geometry.$2 > 0;
  }

  ScrollPosition? get _position =>
      widget.controller.hasClients ? widget.controller.position : null;

  static double _thumbWidthFor(double trackWidth, ScrollMetrics metrics) {
    final fraction =
        metrics.viewportDimension /
        (metrics.viewportDimension + metrics.maxScrollExtent);
    return (trackWidth * fraction).clamp(
      _StripScrollbar.minThumbWidth,
      trackWidth,
    );
  }

  void _onDragUpdate(DragUpdateDetails details) {
    final position = _position;
    final trackWidth = context.size?.width ?? 0;
    if (position == null ||
        !position.hasContentDimensions ||
        position.maxScrollExtent <= 0 ||
        trackWidth <= 0) {
      return;
    }
    final scrollableTrack = trackWidth - _thumbWidthFor(trackWidth, position);
    if (scrollableTrack <= 0) return;
    final delta = details.delta.dx * position.maxScrollExtent / scrollableTrack;
    position.jumpTo(
      (position.pixels + delta).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      ),
    );
  }

  void _onTapDown(TapDownDetails details) {
    final position = _position;
    final trackWidth = context.size?.width ?? 0;
    if (position == null ||
        !position.hasContentDimensions ||
        position.maxScrollExtent <= 0 ||
        trackWidth <= 0) {
      return;
    }
    final thumbWidth = _thumbWidthFor(trackWidth, position);
    final scrollableTrack = trackWidth - thumbWidth;
    if (scrollableTrack <= 0) return;
    final fraction =
        ((details.localPosition.dx - thumbWidth / 2) / scrollableTrack).clamp(
          0.0,
          1.0,
        );
    position.jumpTo(fraction * position.maxScrollExtent);
  }

  @override
  Widget build(BuildContext context) {
    if (!_overflows) return const SizedBox.shrink();
    final active = _hovered || _dragging;
    final painter = _StripScrollbarPainter(
      controller: widget.controller,
      thumbColor: active ? widget.activeThumbColor : widget.thumbColor,
      thumbHeight: active ? 3 : 2,
      minThumbWidth: _StripScrollbar.minThumbWidth,
    );
    // Purely a redundant affordance for the list it scrolls, so it carries no
    // semantics of its own.
    return ExcludeSemantics(
      child: MouseRegion(
        onEnter: (_) => setState(() => _hovered = true),
        onExit: (_) => setState(() => _hovered = false),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapDown: _onTapDown,
          onHorizontalDragStart: (_) => setState(() => _dragging = true),
          onHorizontalDragUpdate: _onDragUpdate,
          onHorizontalDragEnd: (_) => setState(() => _dragging = false),
          onHorizontalDragCancel: () => setState(() => _dragging = false),
          child: CustomPaint(
            painter: painter,
          ),
        ),
      ),
    );
  }
}

class _StripScrollbarPainter extends CustomPainter {
  /// Repaints on every scroll tick by listening to the position itself, so the
  /// thumb never lags the tabs.
  _StripScrollbarPainter({
    required this.controller,
    required this.thumbColor,
    required this.thumbHeight,
    required this.minThumbWidth,
  }) : super(repaint: controller.hasClients ? controller.position : null);

  final ScrollController controller;
  final Color thumbColor;
  final double thumbHeight;
  final double minThumbWidth;

  @override
  void paint(Canvas canvas, Size size) {
    if (!controller.hasClients || size.width <= 0) return;
    final position = controller.position;
    if (!position.hasContentDimensions || position.maxScrollExtent <= 0) {
      return;
    }
    final maxExtent = position.maxScrollExtent;
    final viewport = position.viewportDimension;
    final fraction = viewport / (viewport + maxExtent);
    final thumbWidth = (size.width * fraction).clamp(minThumbWidth, size.width);
    final scrollableTrack = size.width - thumbWidth;
    final offsetFraction = (position.pixels / maxExtent).clamp(0.0, 1.0);
    final left = scrollableTrack * offsetFraction;
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        Rect.fromLTWH(left, size.height - thumbHeight, thumbWidth, thumbHeight),
        const Radius.circular(1),
      ),
      Paint()..color = thumbColor,
    );
  }

  @override
  bool shouldRepaint(_StripScrollbarPainter oldDelegate) {
    return controller != oldDelegate.controller ||
        thumbColor != oldDelegate.thumbColor ||
        thumbHeight != oldDelegate.thumbHeight;
  }
}

class _Tab extends StatelessWidget {
  const _Tab({
    required this.ref,
    required this.selected,
    required this.onSelect,
    required this.onClose,
    required this.inUse,
    required this.width,
    this.menu,
    this.alone = false,
    this.grouped = false,
    this.promptTarget = false,
    this.showLiveStatus = true,
    this.unreadCompletion = false,
    super.key,
  });

  final SessionRef ref;
  final bool selected;

  /// Whether the tabs around it are the ones used last.
  final bool inUse;

  /// The strip's width.
  final double width;
  final List<SessionMenuEntry> Function(SessionRef)? menu;
  final bool grouped;

  /// Whether no other tab needs room beside this one.
  final bool alone;
  final bool showLiveStatus;
  final bool unreadCompletion;

  /// Whether this tab still receives typing while a file pane holds focus.
  final bool promptTarget;
  final VoidCallback onSelect;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final status = showLiveStatus ? ref.status : null;
    final needsInput = status == SessionStatus.needsInput;
    // Store an unnamed value without a locale; presentation supplies the label.
    //
    // Which neutral label follows the row's own resolution marker: a null
    // status is "never resolved" (still opening), a present one is a session
    // the broker resolved and simply did not name.
    final l10n = AppLocalizations.of(context);
    final label =
        knownSessionTitle([ref.title], sessionId: ref.id) ??
        (ref.status == null
            ? l10n.sessionDetailTitleOpening
            : l10n.sessionDetailTitleUntitled);
    final compact = WindowSizeClass.of(context) != WindowSizeClass.expanded;
    // A fixed target, independent of the platform's visual density: desktop
    // density used to shrink this to 20dp, which also shortened the row and
    // left the title riding the top of its tab.
    final closeExtent = compact ? 38.0 : 28.0;
    final radius = BorderRadius.circular(tokens.radiusMd);
    final tab = SessionRenameRegion(
      tool: ref.tool,
      sessionId: ref.id,
      title: ref.title,
      entries: menu == null ? null : () => menu!(ref),
      // Middle-click closes the tab. This Chrome tab affordance needs
      // no chord and no reservation, so it works identically on native and on
      // web. A `Listener` rather than a gesture recognizer because Flutter's
      // tap recognizers only report the primary button; the auxiliary button
      // is readable on the raw pointer event and nowhere else.
      child: Listener(
        onPointerDown: (event) {
          if (event.kind != PointerDeviceKind.mouse) return;
          if (event.buttons & kMiddleMouseButton == 0) return;
          onClose();
        },
        child: Material(
          color: selected
              ? tokens.raised
              : grouped
              ? tokens.surfaceHover
              : tokens.sidebar,
          elevation: selected ? 1 : 0,
          shadowColor: Colors.black26,
          borderRadius: radius,
          child: InkWell(
            onTap: () {
              focusWorkspaceTabSelection(context);
              onSelect();
            },
            borderRadius: radius,
            hoverColor: selected ? tokens.raised : tokens.sidebarFill,
            child: Container(
              constraints: BoxConstraints(
                maxWidth: !compact
                    ? 240
                    : alone
                    ? width - 140
                    // A long title leaves room for the next tab.
                    : (width * .42).clamp(148, 240),
              ),
              padding: EdgeInsets.only(
                left: compact ? 8 : 12,
                right: compact ? 0 : 4,
              ),
              child: Stack(
                alignment: AlignmentDirectional.centerStart,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      // Hover names the harness; the tab's accessible name
                      // stays its title, as the logo's label and tooltip
                      // would otherwise read the harness twice before it.
                      SessionHarnessLogo(
                        tool: ref.tool,
                        named: false,
                        status: status ?? SessionStatus.idle,
                        ready: unreadCompletion,
                        readyKey: Key('open-session-tab-unread-${ref.key}'),
                      ),
                      const SizedBox(width: 10),
                      Flexible(
                        child: MarqueeText(
                          label,
                          playOnTap: true,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: selected && inUse
                                ? tokens.textPrimary
                                : tokens.textSecondary,
                            fontWeight: needsInput || (selected && inUse)
                                ? FontWeight.w600
                                : FontWeight.w400,
                          ),
                        ),
                      ),
                      const SizedBox(width: 4),
                      SizedBox.square(
                        dimension: closeExtent,
                        child: WorkspaceTabButton(
                          child: IconButton(
                            key: Key('open-session-tab-close-${ref.key}'),
                            onPressed: onClose,
                            icon: const StrokeIcon(StrokeGlyph.close, size: 14),
                            tooltip: l10n.close,
                            color: tokens.textTertiary,
                            style: IconButton.styleFrom(
                              padding: EdgeInsets.zero,
                              visualDensity: VisualDensity.standard,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              minimumSize: Size.square(closeExtent),
                              maximumSize: Size.square(closeExtent),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(
                                  tokens.radiusSm,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                  // The prompt-target underline remains separate from the
                  // harness artwork and trailing attention markers.
                  if (promptTarget)
                    Positioned(
                      key: Key('open-session-tab-prompt-target-${ref.key}'),
                      left: 0,
                      right: 8,
                      bottom: 1,
                      height: 2,
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          color: tokens.accent,
                          borderRadius: BorderRadius.circular(1),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    final accessible = Semantics(
      selected: grouped,
      value: selected ? l10n.workspaceActiveTab : null,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: 2,
          vertical: OpenSessionsTabStrip.tabInset,
        ),
        child: tab,
      ),
    );
    if (!promptTarget) return accessible;
    return Tooltip(
      message: l10n.workspacePromptTargetTooltip,
      child: accessible,
    );
  }
}

/// Fixed home destination with a localized tooltip and accessible name.
class _OverviewTab extends StatelessWidget {
  const _OverviewTab({
    required this.label,
    required this.selected,
    required this.compact,
    required this.onPressed,
    super.key,
  });

  final String label;
  final bool selected;
  final bool compact;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final color = selected ? tokens.textPrimary : tokens.textSecondary;
    final extent =
        (compact
            ? OpenSessionsTabStrip.compactHeight
            : OpenSessionsTabStrip.height) -
        OpenSessionsTabStrip.tabInset * 2;
    return Semantics(
      container: true,
      selected: selected,
      button: true,
      excludeSemantics: true,
      label: label,
      onTap: onPressed,
      child: IconButton(
        tooltip: label,
        onPressed: onPressed,
        style: IconButton.styleFrom(
          fixedSize: Size.square(extent),
          minimumSize: Size.square(extent),
          visualDensity: VisualDensity.standard,
          padding: EdgeInsets.zero,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          backgroundColor: selected ? tokens.raised : tokens.sidebar,
          hoverColor: tokens.sidebarFill,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(tokens.radiusMd),
          ),
        ),
        icon: StrokeIcon(
          StrokeGlyph.overview,
          size: compact ? 18 : 16,
          color: color,
        ),
      ),
    );
  }
}
