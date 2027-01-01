/// Shared building blocks for the Settings hub and its category pages.
///
/// Settings is a two-layer hierarchy: a hub of categories, then one page per
/// category. These widgets are what keep the two layers looking like one
/// surface, so they live here rather than being re-declared per page.
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/components/adaptive_picker.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_search.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show OverflowBoxFit;
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// One navigation row inside a [SettingsLinkGroup].
class SettingsLinkTile {
  /// Creates a link row.
  const SettingsLinkTile({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onTap,
    this.tileKey,
    this.showAttentionDot = false,
  });

  /// Widget key for tests and deep-link targeting.
  final Key? tileKey;

  /// Shows a small attention dot on the leading icon.
  final bool showAttentionDot;

  /// Leading glyph.
  final StrokeGlyph icon;

  /// Row label.
  final String title;

  /// Supporting line under [title].
  final String subtitle;

  /// Invoked when the row is tapped.
  final VoidCallback onTap;
}

/// Quiet navigation rows. Selection and hover belong to the row itself.
/// [title] is optional when the surrounding page already names the group.
class SettingsLinkGroup extends StatelessWidget {
  /// Creates a link group.
  const SettingsLinkGroup({required this.tiles, this.title, super.key});

  /// Category name shown above the card.
  final String? title;

  /// Rows in display order.
  final List<SettingsLinkTile> tiles;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final updateSemantics = AppLocalizations.of(
      context,
    ).settingsClientUpdateAvailableSemantics;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (title != null)
          SectionHeader(
            title!,
            color: tokens.textPrimary,
            padding: const EdgeInsets.only(bottom: 8),
          ),
        for (final tile in tiles)
          SettingsRow(
            key: tile.tileKey,
            leading: Semantics(
              label: tile.showAttentionDot ? updateSemantics : null,
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  StrokeIcon(tile.icon, size: 20, color: tokens.textSecondary),
                  if (tile.showAttentionDot)
                    Positioned(
                      top: -2,
                      right: -2,
                      child: StatusDot(color: tokens.statusNeedsInput),
                    ),
                ],
              ),
            ),
            title: Text(tile.title),
            subtitle: Text(tile.subtitle),
            trailing: StrokeIcon(
              StrokeGlyph.chevronDown,
              quarterTurns: 3,
              size: 16,
              color: tokens.textTertiary,
            ),
            onTap: tile.onTap,
          ),
      ],
    );
  }
}

/// A borderless settings block with a shared section heading.
///
/// The heading is the only boundary a section draws: rows inside it are
/// separated by spacing, never by cards or outlines.
class SettingsSection extends StatelessWidget {
  /// Creates a settings section.
  const SettingsSection({
    required this.title,
    required this.child,
    this.description,
    super.key,
  });

  /// Section heading.
  final String title;

  /// Optional one-line explanation under [title].
  final String? description;

  /// Section body.
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final description = this.description;
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SectionHeader(
            title,
            color: tokens.textPrimary,
            fontWeight: FontWeight.w700,
            padding: EdgeInsets.only(bottom: description == null ? 4 : 0),
          ),
          if (description != null)
            Padding(
              padding: const EdgeInsets.only(top: 4, bottom: 4),
              child: Text(
                description,
                style: Theme.of(
                  context,
                ).textTheme.bodySmall?.copyWith(color: tokens.textTertiary),
              ),
            ),
          child,
        ],
      ),
    );
  }
}

/// The scrolling body every Settings category page shares: one column, a
/// comfortable reading width, and the same gutters at every size.
///
/// It scrolls to the setting a search led to.
class SettingsPageBody extends ConsumerStatefulWidget {
  /// Creates a category page body.
  const SettingsPageBody({
    required this.children,
    this.seeks = true,
    super.key,
  });

  /// Sections and rows, top to bottom.
  final List<Widget> children;

  /// Whether it scrolls to the setting a search led to. The hub does not: it
  /// lists the same labels.
  final bool seeks;

  /// Widest the settings column grows; long rows stay readable on desktop.
  static const double maxContentWidth = 760;

  @override
  ConsumerState<SettingsPageBody> createState() => _SettingsPageBodyState();
}

class _SettingsPageBodyState extends ConsumerState<SettingsPageBody> {
  final _controller = ScrollController();

  @override
  void initState() {
    super.initState();
    _seekAfterLayout();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _seekAfterLayout() =>
      WidgetsBinding.instance.addPostFrameCallback((_) => _seek());

  /// Brings the wanted setting into view. The list builds only what is near
  /// the screen, so it goes down page by page until the label turns up.
  void _seek() {
    if (!mounted || !widget.seeks || !_controller.hasClients) return;
    final wanted = ref.read(settingsSearchTargetProvider);
    if (wanted == null) return;
    BuildContext? found;
    void visit(Element element) {
      if (found != null) return;
      final widget = element.widget;
      if (widget is Text && widget.data == wanted) {
        found = element;
      } else {
        element.visitChildren(visit);
      }
    }

    context.visitChildElements(visit);
    final position = _controller.position;
    if (found == null && position.extentAfter > 0) {
      _controller.jumpTo(
        math.min(
          position.pixels + position.viewportDimension,
          position.maxScrollExtent,
        ),
      );
      _seekAfterLayout();
      return;
    }
    ref.read(settingsSearchTargetProvider.notifier).state = null;
    if (found case final found?) {
      unawaited(Scrollable.ensureVisible(found, alignment: .1));
    } else {
      _controller.jumpTo(0);
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(settingsSearchTargetProvider, (_, wanted) {
      if (wanted != null) _seekAfterLayout();
    });
    return SafeArea(
      child: LayoutBuilder(
        builder: (context, constraints) {
          final gutter = constraints.maxWidth < 600 ? 16.0 : 24.0;
          final spare =
              constraints.maxWidth -
              SettingsPageBody.maxContentWidth -
              2 * gutter;
          final side = spare > 0 ? gutter + spare / 2 : gutter;
          return ListView(
            controller: _controller,
            padding: EdgeInsets.fromLTRB(side, 8, side, 32),
            children: widget.children,
          );
        },
      ),
    );
  }
}

/// One settings line: what it is, why it matters, and its control.
///
/// Below [stackBelowWidth] a wide [trailing] control (such as a button)
/// moves under the text at full width instead of squeezing the label.
/// Selects stay beside the label, each taking up to half the row on phones.
class SettingsRow extends StatelessWidget {
  /// Creates a settings row.
  const SettingsRow({
    required this.title,
    this.subtitle,
    this.leading,
    this.trailing,
    this.onTap,
    this.stackTrailing = false,
    this.stackBelowWidth = 440,
    super.key,
  });

  /// Primary label.
  final Widget title;

  /// Supporting line under [title].
  final Widget? subtitle;

  /// Optional glyph or logo before the text.
  final Widget? leading;

  /// The row's control or status.
  final Widget? trailing;

  /// Makes the whole row activate, with a hover and press fill.
  final VoidCallback? onTap;

  /// Whether [trailing] moves under the text on narrow widths.
  final bool stackTrailing;

  /// Width under which a stacking [trailing] moves under the text.
  final double stackBelowWidth;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final text = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        DefaultTextStyle.merge(
          style: theme.textTheme.bodyMedium?.copyWith(
            color: tokens.textPrimary,
          ),
          child: title,
        ),
        if (subtitle case final subtitle?) ...[
          const SizedBox(height: 4),
          DefaultTextStyle.merge(
            style: theme.textTheme.bodySmall?.copyWith(
              color: tokens.textTertiary,
            ),
            child: subtitle,
          ),
        ],
      ],
    );
    Widget content({bool narrow = false, bool stackControl = false}) {
      var trailing = this.trailing;
      final leading = this.leading;
      final compactSelect = trailing is SettingsSelect && narrow;
      if (trailing is SettingsSelect && title is Text) {
        trailing = trailing.withTitle((title as Text).data);
      }
      final stacked = trailing != null && stackControl && !compactSelect;
      final head = Row(
        // Keep the popup below descriptions, including with enlarged text.
        crossAxisAlignment: trailing is SettingsSelect && subtitle != null
            ? CrossAxisAlignment.end
            : CrossAxisAlignment.center,
        children: [
          // The symbol keeps to the middle of its text in either case.
          Expanded(
            child: leading == null
                ? text
                : Row(
                    children: [
                      leading,
                      const SizedBox(width: 12),
                      Expanded(child: text),
                    ],
                  ),
          ),
          if (trailing != null && !stacked) ...[
            const SizedBox(width: 16),
            if (compactSelect) Flexible(child: trailing) else trailing,
          ],
        ],
      );
      return ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: stacked
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisSize: MainAxisSize.min,
                  children: [head, const SizedBox(height: 8), trailing],
                )
              : head,
        ),
      );
    }

    // Only responsive controls need to defer building until layout. Ordinary
    // text/action rows already get their width from the parent constraints.
    final needsWidth =
        trailing != null && (stackTrailing || trailing is SettingsSelect);
    final row = needsWidth
        ? LayoutBuilder(
            builder: (context, constraints) => content(
              narrow: constraints.maxWidth < 440,
              stackControl:
                  stackTrailing && constraints.maxWidth < stackBelowWidth,
            ),
          )
        : content();
    final onTap = this.onTap;
    if (onTap == null) return row;
    return SettingsHoverBleed(onTap: onTap, child: row);
  }
}

/// Gives an activating row a hover and press fill that reaches [bleed] past
/// its text on both sides, so its label stays aligned with the section
/// heading and with rows that cannot be tapped.
class SettingsHoverBleed extends StatelessWidget {
  /// Creates the fill.
  const SettingsHoverBleed({
    required this.onTap,
    required this.child,
    this.bleed = 8,
    super.key,
  });

  /// Activation.
  final VoidCallback onTap;

  /// Row content, laid out at the parent's width.
  final Widget child;

  /// How far the fill reaches past each side.
  final double bleed;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final radius = BorderRadius.circular(tokens.radiusMd);
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth + 2 * bleed;
        // Sized by the row, not by the incoming constraints: inside a list
        // the height is unbounded, and only the width may overhang.
        return OverflowBox(
          fit: OverflowBoxFit.deferToChild,
          minWidth: width,
          maxWidth: width,
          child: Material(
            type: MaterialType.transparency,
            child: InkWell(
              borderRadius: radius,
              hoverColor: tokens.surface2,
              onTap: onTap,
              child: Padding(
                padding: EdgeInsets.symmetric(horizontal: bleed),
                child: child,
              ),
            ),
          ),
        );
      },
    );
  }
}

/// A settings switch: the row's text on the left, the switch on the right,
/// and the whole row toggles it.
class SettingsSwitchRow extends StatelessWidget {
  /// Creates a switch row.
  const SettingsSwitchRow({
    required this.title,
    required this.value,
    required this.onChanged,
    this.subtitle,
    this.tileKey,
    super.key,
  });

  /// Key on the inner [SwitchListTile], for tests that read its value.
  final Key? tileKey;

  /// Primary label.
  final String title;

  /// Supporting line under [title].
  final String? subtitle;

  /// Current state.
  final bool value;

  /// Called with the new state, or null to disable the row.
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final subtitle = this.subtitle;
    return SwitchListTile(
      key: tileKey,
      contentPadding: EdgeInsets.zero,
      title: Text(
        title,
        style: theme.textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
      ),
      subtitle: subtitle == null
          ? null
          : Text(
              subtitle,
              style: theme.textTheme.bodySmall?.copyWith(
                color: tokens.textTertiary,
              ),
            ),
      value: value,
      onChanged: onChanged,
    );
  }
}

/// One choice in a [SettingsSelect].
typedef SettingsSelectOption<T> = PickerOption<T>;

/// Quiet shared selector; only the value control opens the choice popup.
class SettingsSelect<T> extends StatelessWidget {
  /// Creates a selector using the shared anchored popup.
  const SettingsSelect({
    required this.value,
    required this.options,
    required this.onChanged,
    this.width = 208,
    this.title,
    super.key,
  });

  /// Current choice.
  final T value;

  /// Available choices.
  final List<SettingsSelectOption<T>> options;

  /// Selection callback, or null when disabled.
  final ValueChanged<T>? onChanged;

  /// Desktop trigger width.
  final double width;

  /// Accessible label inherited from the settings row.
  final String? title;

  /// Attaches the surrounding settings label without changing the value.
  Widget withTitle(String? label) => SettingsSelect<T>(
    key: key,
    value: value,
    options: options,
    onChanged: onChanged,
    width: width,
    title: label,
  );

  @override
  Widget build(BuildContext context) => SizedBox(
    width: width,
    child: AdaptivePicker<T>(
      value: value,
      title: title,
      searchable: false,
      options: options,
      onChanged: onChanged,
    ),
  );
}

/// Cancel action for the confirmation dialogs in Settings.
class SettingsDialogCancelButton extends StatelessWidget {
  /// Creates the cancel button.
  const SettingsDialogCancelButton({super.key});

  @override
  Widget build(BuildContext context) {
    return TextButton(
      onPressed: () => Navigator.pop(context, false),
      child: Text(AppLocalizations.of(context).cancel),
    );
  }
}

/// Confirm action for the confirmation dialogs in Settings.
class SettingsDialogConfirmButton extends StatelessWidget {
  /// Creates the confirm button.
  const SettingsDialogConfirmButton({required this.label, super.key});

  /// Button label.
  final String label;

  @override
  Widget build(BuildContext context) {
    return FilledButton(
      onPressed: () => Navigator.pop(context, true),
      child: Text(label),
    );
  }
}
