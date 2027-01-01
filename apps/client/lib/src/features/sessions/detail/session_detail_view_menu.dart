part of 'session_detail_page.dart';

/// Row height for every entry in the ⋮ menu.
///
/// 32 rather than Material's 48 (or the 40 this menu shipped with): the rows
/// carry one 18px icon and a `bodySmall` label, so 40 was padding a 12px line
/// with 28dp of air. Still a comfortable pointer target, and the menu is
/// keyboard- and touch-reachable at this height on every platform the app
/// targets.
const double _menuItemHeight = 32;

/// Horizontal inset for ⋮ menu rows (Material default is 16).
const EdgeInsets _menuItemPadding = EdgeInsets.symmetric(horizontal: 12);

/// The single overflow menu for the session, anchored top-right.
///
/// Variant C folds the views out of a tab strip and into this menu, so the
/// signals that strip used to carry have to survive the move: the Status badge
/// count and the Terminal fresh-output dot render inline on their items, and
/// the button itself takes an aggregate dot whenever an *inactive* view has
/// something unseen. Dropping either would lose information silently — the
/// counts would still be computed and simply never shown.
class _SessionViewMenu extends StatelessWidget {
  const _SessionViewMenu({
    required this.view,
    required this.showTerminal,
    required this.showDebug,
    required this.statusBadgeCount,
    required this.terminalFresh,
    required this.backgroundCommandCount,
    required this.onSelectView,
    required this.onFind,
    required this.onInformation,
    required this.onOpenSheet,
    required this.toolVisibility,
    required this.defaultHidden,
    required this.onToolVisibilityChanged,
  });

  final _SessionDetailView view;
  final bool showTerminal;

  /// Whether the read-only Debug destination is offered (D1 gate).
  final bool showDebug;
  final int statusBadgeCount;
  final bool terminalFresh;

  /// Background shell commands still running, counted for the attention dot.
  final int backgroundCommandCount;
  final ValueChanged<_SessionDetailView> onSelectView;
  final VoidCallback? onFind;

  /// Shows the session's name, place and use.
  final VoidCallback onInformation;

  /// Opens the session's sheet, which a phone shows instead of a menu.
  final ValueChanged<_SessionViewMenu> onOpenSheet;
  final ToolVisibility toolVisibility;
  final bool defaultHidden;
  final ValueChanged<ToolVisibility>? onToolVisibilityChanged;

  /// Unseen signals from views the user is not currently looking at.
  ///
  /// Empty means no dot. Non-empty doubles as the tooltip, which enumerates
  /// what is waiting rather than leaving a bare dot to be decoded.
  List<String> _pendingSignals(AppLocalizations l10n) => [
    if (statusBadgeCount > 0 && view != _SessionDetailView.status)
      l10n.sessionViewMenuStatusUpdates(statusBadgeCount),
    if (showTerminal && terminalFresh && view != _SessionDetailView.terminal)
      l10n.sessionViewMenuTerminalOutput,
    // Chat carries the cards, so the signal is about Chat — and it is only a
    // signal from somewhere else, since in Chat the band is already on screen.
    if (backgroundCommandCount > 0 && view != _SessionDetailView.chat)
      l10n.sessionViewMenuBackgroundCommands(backgroundCommandCount),
  ];

  bool get _toolsHidden =>
      toolVisibility == ToolVisibility.hide ||
      (toolVisibility == ToolVisibility.inherit && defaultHidden);

  /// Shows or hides the steps, or null while that cannot be saved.
  VoidCallback? get _toggleTools {
    final change = onToolVisibilityChanged;
    return change == null
        ? null
        : () =>
              change(_toolsHidden ? ToolVisibility.show : ToolVisibility.hide);
  }

  /// The views this session has, in the order every menu shows them.
  List<_ViewDestination> _destinations(AppLocalizations l10n) => [
    (
      view: _SessionDetailView.chat,
      name: 'chat',
      label: l10n.sessionViewChat,
      glyph: StrokeGlyph.chat,
      count: backgroundCommandCount,
      dot: false,
    ),
    (
      view: _SessionDetailView.status,
      name: 'status',
      label: l10n.sessionViewStatus,
      glyph: StrokeGlyph.status,
      count: statusBadgeCount,
      dot: false,
    ),
    if (showTerminal)
      (
        view: _SessionDetailView.terminal,
        name: 'terminal',
        label: l10n.sessionViewTerminal,
        glyph: StrokeGlyph.terminal,
        count: 0,
        dot: terminalFresh,
      ),
    (
      view: _SessionDetailView.files,
      name: 'files',
      label: l10n.sessionViewFiles,
      glyph: StrokeGlyph.files,
      count: 0,
      dot: false,
    ),
    (
      view: _SessionDetailView.changes,
      name: 'changes',
      label: l10n.sessionViewChanges,
      glyph: StrokeGlyph.changes,
      count: 0,
      dot: false,
    ),
    if (showDebug)
      (
        view: _SessionDetailView.debug,
        name: 'debug',
        label: l10n.sessionViewDebug,
        glyph: StrokeGlyph.chip,
        count: 0,
        dot: false,
      ),
  ];

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final pending = _pendingSignals(l10n);
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    final tooltip = pending.isEmpty
        ? l10n.sessionViewMenuTooltip
        : pending.join(' · ');
    final icon = Stack(
      clipBehavior: Clip.none,
      children: [
        StrokeIcon(
          StrokeGlyph.more,
          size: MediaQuery.textScalerOf(context).scale(18),
          color: tokens.textSecondary,
        ),
        if (pending.isNotEmpty)
          Positioned(
            right: -1,
            top: -1,
            child: Container(
              key: const Key('session-detail-view-menu-dot'),
              // 4dp rather than the spec's 6: the dot rides a small glyph in a
              // low strip, and 6 read as a blob against it. Checked at both
              // brightnesses — accent on surface still carries at 4.
              width: 4,
              height: 4,
              decoration: BoxDecoration(
                color: tokens.accent,
                shape: BoxShape.circle,
              ),
            ),
          ),
      ],
    );
    if (compact) {
      return IconButton(
        key: const Key('session-detail-view-menu'),
        tooltip: tooltip,
        style: _stripIconButtonStyle(context),
        onPressed: () => onOpenSheet(this),
        icon: icon,
      );
    }

    final theme = Theme.of(context);
    return SizedBox.square(
      dimension: 32,
      child: PopupMenuButton<VoidCallback>(
        key: const Key('session-detail-view-menu'),
        popUpAnimationStyle: AnimationStyle.noAnimation,
        tooltip: tooltip,
        padding: EdgeInsets.zero,
        constraints: const BoxConstraints(minWidth: 184),
        // Halves the menu's own top/bottom inset (Material default is 8).
        menuPadding: const EdgeInsets.symmetric(vertical: 4),
        position: PopupMenuPosition.under,
        icon: icon,
        onSelected: (act) => act(),
        itemBuilder: (context) => [
          for (final to in _destinations(l10n))
            PopupMenuItem(
              key: Key('session-detail-view-item-${to.name}'),
              value: () => onSelectView(to.view),
              height: _menuItemHeight,
              padding: _menuItemPadding,
              child: _SessionMenuFade(
                child: Row(
                  children: [
                    SizedBox.square(
                      dimension: 18,
                      child: view == to.view
                          ? Icon(Icons.check, size: 16, color: tokens.accent)
                          : null,
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        to.label,
                        style: theme.textTheme.bodySmall?.copyWith(
                          fontWeight: view == to.view ? FontWeight.w600 : null,
                        ),
                      ),
                    ),
                    if (to.count > 0 || to.dot) ...[
                      const SizedBox(width: 12),
                      _MenuSignalBadge(name: to.name, count: to.count),
                    ],
                  ],
                ),
              ),
            ),
          // Half the Material default (16): the rule only has to separate
          // destinations from toggles, not open a gap in the middle of a
          // six-row menu.
          const PopupMenuDivider(height: 8),
          for (final (key, glyph, label, act) in [
            if (onFind case final onFind?)
              ('session-find', StrokeGlyph.search, l10n.sessionFind, onFind),
            (
              'session-information',
              StrokeGlyph.info,
              l10n.conversationEnhancementDetails,
              onInformation,
            ),
          ])
            PopupMenuItem(
              key: Key(key),
              value: act,
              height: _menuItemHeight,
              padding: _menuItemPadding,
              child: Row(
                children: [
                  StrokeIcon(glyph),
                  const SizedBox(width: 12),
                  Flexible(
                    child: Text(label, style: theme.textTheme.bodySmall),
                  ),
                ],
              ),
            ),
          CheckedPopupMenuItem(
            key: const Key('session-tool-visibility-toggle'),
            value: _toggleTools,
            checked: _toolsHidden,
            enabled: onToolVisibilityChanged != null,
            height: _menuItemHeight,
            padding: _menuItemPadding,
            child: Text(l10n.toolsHide, style: theme.textTheme.bodySmall),
          ),
        ],
      ),
    );
  }
}

/// The Status count / Terminal freshness marker, rendered inline on a menu row.
///
/// This is the tab strip's badge, relocated. Same accent pill, same "dot when
/// there is no count" rule.
class _MenuSignalBadge extends StatelessWidget {
  const _MenuSignalBadge({
    required this.name,
    required this.count,
    this.onAccent = false,
  });

  final String name;
  final int count;

  /// Whether it lies on the accent color itself.
  final bool onAccent;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    return Container(
      key: Key('session-detail-view-badge-$name'),
      constraints: const BoxConstraints(minWidth: 8, minHeight: 8),
      padding: count > 0
          ? const EdgeInsets.symmetric(horizontal: 4, vertical: 1)
          : EdgeInsets.zero,
      decoration: BoxDecoration(
        color: onAccent ? tokens.accentInk : tokens.accent,
        borderRadius: BorderRadius.circular(999),
      ),
      child: count > 0
          ? Text(
              '$count',
              style: theme.textTheme.labelSmall?.copyWith(
                color: onAccent ? tokens.accent : tokens.accentInk,
                fontWeight: FontWeight.w700,
              ),
            )
          : null,
    );
  }
}

/// Fade content into a stable menu surface without a height/slide reveal.
class _SessionMenuFade extends StatelessWidget {
  const _SessionMenuFade({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (MediaQuery.disableAnimationsOf(context)) return child;
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1),
      duration: const Duration(milliseconds: 120),
      curve: Curves.easeOutCubic,
      builder: (context, opacity, child) =>
          Opacity(opacity: opacity, child: child),
      child: child,
    );
  }
}
