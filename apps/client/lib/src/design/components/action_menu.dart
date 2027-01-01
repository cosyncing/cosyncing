import 'dart:async';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components/stroke_icon.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:flutter/material.dart';

/// One thing a menu offers.
class MenuAction {
  /// Creates an entry. Without [onSelected] it is shown, but off.
  const MenuAction({
    required this.label,
    required this.onSelected,
    this.glyph,
    this.note,
    this.on,
    this.chosen = false,
    this.key,
  });

  /// What it does.
  final String label;

  /// Runs once the menu is gone.
  final VoidCallback? onSelected;

  /// The icon before the label.
  final StrokeGlyph? glyph;

  /// A second line, such as why it is off.
  final String? note;

  /// Shows a switch in this position.
  final bool? on;

  /// Whether it is the present choice of several.
  final bool chosen;

  /// Identity of the entry.
  final Key? key;
}

/// What a menu belongs to, above its entries.
class MenuHeading {
  /// Names the thing a menu acts on.
  const MenuHeading({
    required this.title,
    this.detail,
    this.leading,
    this.detailKey,
    this.detailInPopup = false,
  });

  /// Its name.
  final String title;

  /// Where it is or what it belongs to.
  final String? detail;

  /// Its mark.
  final Widget? leading;

  /// Identity of [detail].
  final Key? detailKey;

  /// Whether a menu at the pointer shows [detail] too. Beside the pointer the
  /// thing itself is still in sight.
  final bool detailInPopup;
}

/// Opens [builder] as a sheet from the bottom edge, with a handle to pull it
/// down. It is as high as its content, up to most of the window.
///
/// It stands above everything, also above a notice that is still showing.
Future<T?> showAppSheet<T>(
  BuildContext context, {
  required WidgetBuilder builder,
}) => showModalBottomSheet<T>(
  context: context,
  useRootNavigator: true,
  isScrollControlled: true,
  builder: (context) {
    final media = MediaQuery.of(context);
    return Padding(
      padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
      child: SafeArea(
        top: false,
        minimum: const EdgeInsets.only(bottom: 12),
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight:
                (media.size.height - media.viewInsets.bottom) *
                (media.size.height < 500 ? .95 : .85),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SheetHandle(),
              // The keyboard is taken care of above.
              Flexible(
                child: MediaQuery.removeViewInsets(
                  context: context,
                  removeBottom: true,
                  child: Builder(builder: builder),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  },
);

/// The short line at the top of a sheet.
class SheetHandle extends StatelessWidget {
  /// Creates the handle.
  const SheetHandle({super.key});

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.only(top: 8, bottom: 8),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: context.tokens.outline,
          borderRadius: BorderRadius.circular(2),
        ),
        child: const SizedBox(width: 34, height: 4),
      ),
    ),
  );
}

/// Offers [actions] for the thing at [context].
///
/// In a window as narrow as a phone they come as a sheet from the bottom.
/// Elsewhere, and where a mouse asked at [pointer], they come as a menu there.
/// The chosen one runs after the menu is gone, unless [context] is gone too.
Future<void> showActionMenu(
  BuildContext context, {
  required List<MenuAction> actions,
  MenuHeading? heading,
  Offset? pointer,
}) async {
  final chosen =
      pointer == null && WindowSizeClass.of(context) == WindowSizeClass.compact
      ? await showAppSheet<VoidCallback>(
          context,
          builder: (context) => SheetList(
            children: [
              if (heading != null) SheetHeading(heading),
              for (final action in actions)
                SheetAction(
                  action,
                  onTap: () => Navigator.pop(context, action.onSelected),
                ),
            ],
          ),
        )
      : await _showPopup(context, actions, heading, pointer);
  if (context.mounted) chosen?.call();
}

Future<VoidCallback?> _showPopup(
  BuildContext context,
  List<MenuAction> actions,
  MenuHeading? heading,
  Offset? pointer,
) {
  final tokens = context.tokens;
  final theme = Theme.of(context);
  final overlay = Overlay.of(context).context.findRenderObject()! as RenderBox;
  final box = context.findRenderObject()! as RenderBox;
  final height = usesTouchSizes(context) ? 44.0 : 36.0;
  final icons = actions.any((action) => action.glyph != null);
  return showMenu<VoidCallback>(
    context: context,
    position: RelativeRect.fromRect(
      pointer != null
          ? pointer & Size.zero
          : box.localToGlobal(
                  Offset(0, box.size.height),
                  ancestor: overlay,
                ) &
                Size(box.size.width, 0),
      Offset.zero & overlay.size,
    ),
    items: [
      if (heading?.detail case final detail? when heading!.detailInPopup)
        PopupMenuItem(
          enabled: false,
          height: 32,
          child: Text(
            detail,
            key: heading.detailKey,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.labelSmall?.copyWith(
              color: tokens.textTertiary,
            ),
          ),
        ),
      for (final action in actions)
        PopupMenuItem(
          key: action.key,
          value: action.onSelected,
          enabled: action.onSelected != null,
          height: height,
          child: Builder(
            builder: (context) {
              final row = Row(
                children: [
                  if (icons) ...[
                    SizedBox.square(
                      dimension: 18,
                      child: action.glyph == null
                          ? null
                          : StrokeIcon(
                              action.glyph!,
                              color: action.onSelected == null
                                  ? tokens.textTertiary
                                  : tokens.textSecondary,
                            ),
                    ),
                    const SizedBox(width: 12),
                  ],
                  Expanded(
                    child: Text(
                      action.label,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: action.onSelected == null
                            ? tokens.textTertiary
                            : null,
                      ),
                    ),
                  ),
                  if (action.chosen || (action.on ?? false)) ...[
                    const SizedBox(width: 12),
                    const StrokeIcon(StrokeGlyph.check, size: 16),
                  ],
                ],
              );
              final note = action.note;
              return Semantics(
                checked: action.on ?? (action.chosen ? true : null),
                child: note == null ? row : Tooltip(message: note, child: row),
              );
            },
          ),
        ),
    ],
  );
}

/// Rows of a sheet, which scroll where there is no room for all of them.
class SheetList extends StatelessWidget {
  /// Puts [children] below each other.
  const SheetList({required this.children, super.key});

  /// The rows.
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    padding: const EdgeInsets.symmetric(horizontal: 8),
    child: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: children,
    ),
  );
}

/// The name of the thing a sheet is about.
class SheetHeading extends StatelessWidget {
  /// Creates the first row of a sheet.
  const SheetHeading(this.heading, {this.trailing, super.key});

  /// The name and its mark.
  final MenuHeading heading;

  /// A button at the end.
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: EdgeInsetsDirectional.fromSTEB(
        12,
        4,
        trailing == null ? 12 : 0,
        8,
      ),
      child: Row(
        children: [
          if (heading.leading case final leading?) ...[
            SizedBox(width: 20, child: Center(child: leading)),
            const SizedBox(width: 12),
          ],
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Semantics(
                  header: true,
                  child: Text(
                    heading.title,
                    maxLines: 4,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                if (heading.detail case final detail?)
                  Text(
                    detail,
                    key: heading.detailKey,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: context.tokens.textSecondary,
                    ),
                  ),
              ],
            ),
          ),
          ?trailing,
        ],
      ),
    );
  }
}

/// One entry of a sheet, high enough for a thumb.
class SheetAction extends StatelessWidget {
  /// Shows [action]; [onTap] is what a tap does while it is on.
  const SheetAction(this.action, {required this.onTap, super.key});

  /// What the row offers.
  final MenuAction action;

  /// Called for a tap while the action has something to run.
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final enabled = action.onSelected != null;
    final ink = enabled ? tokens.textPrimary : tokens.textTertiary;
    return MergeSemantics(
      child: Semantics(
        button: true,
        enabled: enabled,
        toggled: action.on,
        selected: action.chosen ? true : null,
        child: InkWell(
          key: action.key,
          borderRadius: BorderRadius.circular(tokens.radiusMd),
          onTap: enabled ? onTap : null,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 48),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: [
                  if (action.glyph case final glyph?) ...[
                    StrokeIcon(
                      glyph,
                      size: 20,
                      color: enabled
                          ? tokens.textSecondary
                          : tokens.textTertiary,
                    ),
                    const SizedBox(width: 12),
                  ],
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          action.label,
                          style: theme.textTheme.bodyLarge?.copyWith(
                            color: ink,
                          ),
                        ),
                        if (action.note case final note?)
                          Text(
                            note,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: tokens.textSecondary,
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (action.chosen) ...[
                    const SizedBox(width: 12),
                    const StrokeIcon(StrokeGlyph.check),
                  ],
                  if (action.on case final on?) ...[
                    const SizedBox(width: 12),
                    ExcludeSemantics(
                      child: IgnorePointer(
                        child: SizedBox(
                          width: 40,
                          height: 24,
                          child: FittedBox(
                            child: Switch(
                              value: on,
                              onChanged: enabled ? (_) {} : null,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// A button that offers [actions]; see [showActionMenu].
class ActionMenuButton extends StatelessWidget {
  /// Creates the button, by default three dots.
  const ActionMenuButton({
    required this.tooltip,
    required this.actions,
    this.icon = const StrokeIcon(StrokeGlyph.more),
    this.heading,
    this.style,
    this.enabled = true,
    super.key,
  });

  /// What the button is for.
  final String tooltip;

  /// Asked for when the menu opens.
  final List<MenuAction> Function() actions;

  /// What the button shows.
  final Widget icon;

  /// What the actions are about.
  final MenuHeading? heading;

  /// Size and padding.
  final ButtonStyle? style;

  /// Whether it can be used.
  final bool enabled;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: tooltip,
    style: style,
    onPressed: enabled
        ? () => unawaited(
            showActionMenu(context, actions: actions(), heading: heading),
          )
        : null,
    icon: icon,
  );
}
