import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// A named choice shared by settings and compact form controls.
class PickerOption<T> {
  /// Creates a choice.
  const PickerOption({
    required this.value,
    required this.label,
    this.leading,
    this.description,
    this.enabled = true,
    this.key,
  });

  /// Selected or selectable domain value.
  final T value;

  /// Localized choice label.
  final String label;

  /// Optional swatch or icon.
  final Widget? leading;

  /// Optional supporting explanation.
  final String? description;

  /// Disabled choices remain visible but cannot be selected.
  final bool enabled;

  /// Stable identity for this option when a form supplies one.
  final Key? key;
}

/// Quiet value control with an anchored choice popup on every screen.
class AdaptivePicker<T> extends StatefulWidget {
  /// Creates a picker with an optional custom value control.
  const AdaptivePicker({
    required this.value,
    required this.options,
    required this.onChanged,
    this.title,
    this.searchable,
    this.trigger,
    this.placeholder = '',
    super.key,
  });

  /// Selected or selectable domain value.
  final T value;

  /// Choices in display order.
  final List<PickerOption<T>> options;

  /// Commits an explicit selection; null disables the trigger.
  final ValueChanged<T>? onChanged;

  /// Localized setting name for assistive technology.
  final String? title;

  /// Whether to show search. Defaults to on for eight or more choices.
  final bool? searchable;

  /// Optional custom value control.
  final Widget? trigger;

  /// Localized placeholder when no value is selected.
  final String placeholder;

  @override
  State<AdaptivePicker<T>> createState() => _AdaptivePickerState<T>();
}

class _AdaptivePickerState<T> extends State<AdaptivePicker<T>> {
  final _focus = FocusNode();
  bool _open = false;

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  /// The control's current window rect, or null once it has left the tree.
  Rect? _anchorRect() {
    if (!mounted) return null;
    final box = context.findRenderObject();
    if (box is! RenderBox || !box.attached || !box.hasSize) return null;
    return box.localToGlobal(Offset.zero) & box.size;
  }

  Future<void> _show() async {
    final anchor = _anchorRect()!;
    setState(() => _open = true);
    final next = await showDialog<T>(
      context: context,
      useSafeArea: false,
      requestFocus: MediaQuery.viewInsetsOf(context).bottom == 0,
      barrierColor: context.tokens.canvas.withValues(alpha: 0),
      builder: (context) => _PickerPopup<T>(
        anchor: anchor,
        anchorOf: _anchorRect,
        value: widget.value,
        options: widget.options,
        title: widget.title,
        searchable: widget.searchable ?? widget.options.length >= 8,
      ),
    );
    if (!mounted) return;
    setState(() => _open = false);
    _focus.requestFocus();
    if (next != null && next != widget.value) widget.onChanged?.call(next);
  }

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    final option = widget.options
        .where((o) => o.value == widget.value)
        .firstOrNull;
    return Semantics(
      button: true,
      expanded: _open,
      label: widget.title,
      child: Material(
        color: _open
            ? t.accent.withValues(alpha: .12)
            : t.surface.withValues(alpha: 0),
        borderRadius: BorderRadius.circular(t.radiusMd),
        child: InkWell(
          focusNode: _focus,
          onTap: widget.onChanged == null ? null : _show,
          borderRadius: BorderRadius.circular(t.radiusMd),
          child:
              widget.trigger ??
              ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 44),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 8,
                  ),
                  child: Row(
                    children: [
                      if (option?.leading case final leading?) ...[
                        leading,
                        const SizedBox(width: 8),
                      ],
                      Expanded(
                        child: Text(
                          option?.label ?? widget.placeholder,
                          key: const Key('picker-current-value'),
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(context).textTheme.bodySmall
                              ?.copyWith(
                                color: widget.onChanged == null
                                    ? t.textTertiary
                                    : t.accent,
                              ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Icon(
                        Icons.keyboard_arrow_down,
                        size: 16,
                        color: t.textTertiary,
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

class _PickerPopup<T> extends StatefulWidget {
  const _PickerPopup({
    required this.anchor,
    required this.anchorOf,
    required this.value,
    required this.options,
    required this.searchable,
    this.title,
  });

  /// The control's window rect when the popup opened.
  final Rect anchor;

  /// The control's current window rect, or null once it is gone.
  final Rect? Function() anchorOf;

  /// Selected or selectable domain value.
  final T value;

  /// Choices in display order.
  final List<PickerOption<T>> options;

  /// Localized setting name for assistive technology.
  final String? title;
  final bool searchable;
  @override
  State<_PickerPopup<T>> createState() => _PickerPopupState<T>();
}

class _PickerPopupState<T> extends State<_PickerPopup<T>> {
  String _query = '';
  final Map<T, FocusNode> _optionFocus = {};
  @override
  void dispose() {
    for (final node in _optionFocus.values) {
      node.dispose();
    }
    super.dispose();
  }

  void _moveOption(List<PickerOption<T>> options, int step) {
    final enabled = options.where((option) => option.enabled).toList();
    if (enabled.isEmpty) return;
    final focused = enabled.indexWhere(
      (option) => _optionFocus[option.value]?.hasFocus ?? false,
    );
    final next = focused < 0
        ? (step > 0 ? 0 : enabled.length - 1)
        : (focused + step) % enabled.length;
    _optionFocus[enabled[next].value]?.requestFocus();
  }

  Size? _initialSize;
  double? _initialTextSize;
  bool _dismissing = false;
  void _dismissAfterLayout() {
    if (_dismissing) return;
    _dismissing = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && (ModalRoute.of(context)?.isCurrent ?? false)) {
        Navigator.pop(context);
      }
    });
  }

  /// Where the control is now. The page under the popup can move it: a
  /// bottom sheet grows by the keyboard height when the search field raises
  /// the keyboard, which lifts the control.
  late Rect _anchor = widget.anchor;
  bool _following = false;

  /// Re-reads the control after the frame has laid it out, and moves the
  /// popup with it. Settles in one frame once the control stops moving.
  void _followAnchorAfterLayout() {
    if (_following) return;
    _following = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _following = false;
      if (!mounted) return;
      final anchor = widget.anchorOf();
      if (anchor == null || anchor == _anchor) return;
      setState(() => _anchor = anchor);
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    final l10n = AppLocalizations.of(context);
    final media = MediaQuery.of(context);
    _initialSize ??= media.size;
    _initialTextSize ??= media.textScaler.scale(14);
    _followAnchorAfterLayout();
    final anchor = _anchor;
    // Closing is for a changed window or a control that left it. The
    // keyboard is not one of those: it rises when the search field is
    // tapped, and the layout then places the popup above it.
    final windowBottom = media.size.height - media.padding.bottom;
    final available = math.max(
      anchor.top - media.padding.top - 16,
      windowBottom - anchor.bottom - 16,
    );
    final chromeHeight = 16 + (widget.searchable ? 56 : 0);
    final minimum = 56 + chromeHeight;
    if (_initialSize != media.size ||
        _initialTextSize != media.textScaler.scale(14) ||
        anchor.top < media.padding.top ||
        anchor.bottom > windowBottom ||
        available < minimum) {
      _dismissAfterLayout();
      return const SizedBox.shrink();
    }
    final options = widget.options
        .where(
          (o) => '${o.label} ${o.description ?? ''}'.toLowerCase().contains(
            _query.toLowerCase(),
          ),
        )
        .toList();
    final popup = CustomSingleChildLayout(
      delegate: _PickerLayout(
        anchor,
        media.padding,
        media.viewInsets.bottom,
        math.max(1, options.length) * 56.0 + chromeHeight,
        minimum.toDouble(),
      ),
      child: Material(
        key: const Key('adaptive-picker-popup'),
        color: t.surface,
        elevation: 8,
        shadowColor: t.textPrimary.withValues(alpha: .24),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(t.radiusMd),
          side: Theme.of(context).brightness == Brightness.dark
              ? BorderSide.none
              : BorderSide(color: t.separator),
        ),
        clipBehavior: Clip.antiAlias,
        child: Padding(
          padding: const EdgeInsets.all(8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (widget.searchable)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: TextField(
                    onChanged: (value) => setState(() => _query = value),
                    decoration: InputDecoration(
                      hintText: l10n.pickerSearchChoices,
                      isDense: true,
                      filled: true,
                      fillColor: t.surface2,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(t.radiusSm),
                        borderSide: BorderSide.none,
                      ),
                    ),
                  ),
                ),
              Flexible(
                child: CallbackShortcuts(
                  bindings: {
                    const SingleActivator(LogicalKeyboardKey.arrowDown): () =>
                        _moveOption(options, 1),
                    const SingleActivator(LogicalKeyboardKey.arrowUp): () =>
                        _moveOption(options, -1),
                  },
                  child: ListView(
                    shrinkWrap: true,
                    padding: EdgeInsets.zero,
                    children: [
                      if (options.isEmpty)
                        Padding(
                          padding: const EdgeInsets.all(12),
                          child: Text(l10n.pickerNoChoices),
                        ),
                      for (final option in options)
                        Builder(
                          builder: (context) {
                            final selected = option.value == widget.value;
                            return Semantics(
                              selected: selected,
                              checked: selected,
                              inMutuallyExclusiveGroup: true,
                              child: TextButton(
                                key: option.key,
                                autofocus:
                                    selected &&
                                    option.enabled &&
                                    media.viewInsets.bottom == 0,
                                focusNode: _optionFocus.putIfAbsent(
                                  option.value,
                                  FocusNode.new,
                                ),
                                onFocusChange: (focused) {
                                  if (focused) {
                                    WidgetsBinding.instance
                                        .addPostFrameCallback((_) {
                                          if (context.mounted) {
                                            Scrollable.ensureVisible(
                                              context,
                                              alignmentPolicy:
                                                  ScrollPositionAlignmentPolicy
                                                      .keepVisibleAtEnd,
                                            );
                                          }
                                        });
                                  }
                                },
                                style: TextButton.styleFrom(
                                  textStyle: Theme.of(
                                    context,
                                  ).textTheme.bodySmall,
                                  minimumSize: const Size(0, 56),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 8,
                                  ),
                                  alignment: Alignment.centerLeft,
                                  backgroundColor: selected
                                      ? t.accent.withValues(alpha: .12)
                                      : null,
                                  foregroundColor: selected
                                      ? t.accent
                                      : t.textPrimary,
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(
                                      t.radiusSm,
                                    ),
                                  ),
                                ),
                                onPressed: option.enabled
                                    ? () => Navigator.pop(context, option.value)
                                    : null,
                                child: Row(
                                  children: [
                                    if (option.leading case final leading?) ...[
                                      leading,
                                      const SizedBox(width: 8),
                                    ],
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment:
                                            CrossAxisAlignment.start,
                                        children: [
                                          Text(option.label),
                                          if (option.description
                                              case final description?)
                                            Text(
                                              description,
                                              style: Theme.of(context)
                                                  .textTheme
                                                  .labelSmall
                                                  ?.copyWith(
                                                    color: t.textSecondary,
                                                  ),
                                            ),
                                        ],
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                    SizedBox(
                                      width: 16,
                                      child: selected
                                          ? Icon(
                                              Icons.check,
                                              size: 16,
                                              color: t.accent,
                                            )
                                          : null,
                                    ),
                                  ],
                                ),
                              ),
                            );
                          },
                        ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
    return Semantics(
      namesRoute: widget.title != null,
      label: widget.title,
      explicitChildNodes: true,
      child: popup,
    );
  }
}

class _PickerLayout extends SingleChildLayoutDelegate {
  _PickerLayout(
    this.anchor,
    this.safe,
    this.keyboard,
    this.preferredHeight,
    this.minimumHeight,
  );
  final Rect anchor;
  final EdgeInsets safe;
  final double keyboard;
  final double preferredHeight;

  /// One choice plus chrome: the search field stays usable at this height.
  final double minimumHeight;

  // The visible area ends at the keyboard. A keyboard that covers the
  // control clamps the control to the keyboard's top edge, so the popup
  // opens just above the keyboard instead of beneath it.
  double _visibleBottom(Size size) =>
      size.height - math.max(safe.bottom, keyboard);
  double _spaceAbove(Size size) =>
      math.min(anchor.top, _visibleBottom(size)) - safe.top - 16;
  double _spaceBelow(Size size) =>
      _visibleBottom(size) - math.min(anchor.bottom, _visibleBottom(size)) - 16;
  bool _above(Size size) =>
      _spaceBelow(size) < math.min(preferredHeight, 200.0) &&
      _spaceAbove(size) > _spaceBelow(size);
  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) {
    final size = constraints.biggest;
    final available = _above(size) ? _spaceAbove(size) : _spaceBelow(size);
    final width = math
        .min(
          anchor.width,
          size.width - safe.horizontal - 16,
        )
        .clamp(0.0, double.infinity);
    return BoxConstraints(
      minWidth: width,
      maxWidth: width,
      maxHeight: math.min(440, math.max(minimumHeight, available)),
    );
  }

  @override
  Offset getPositionForChild(Size size, Size childSize) => Offset(
    (anchor.right - childSize.width).clamp(
      safe.left + 8,
      math.max(safe.left + 8, size.width - safe.right - childSize.width - 8),
    ),
    _above(size)
        ? math.max(
            safe.top + 8,
            math.min(anchor.top, _visibleBottom(size)) - childSize.height - 8,
          )
        : math.min(anchor.bottom, _visibleBottom(size)) + 8,
  );
  @override
  bool shouldRelayout(covariant _PickerLayout old) =>
      anchor != old.anchor ||
      safe != old.safe ||
      keyboard != old.keyboard ||
      preferredHeight != old.preferredHeight ||
      minimumHeight != old.minimumHeight;
}

/// Form integration preserving validation, saved values and async defaults.
class AdaptivePickerFormField<T> extends FormField<T> {
  /// Creates an anchored selector that participates in a Form.
  AdaptivePickerFormField({
    required this.items,
    required this.onChanged,
    this.decoration = const InputDecoration(),
    Widget? hint,
    bool? searchable,
    Widget? Function(T? value)? leadingBuilder,
    super.initialValue,
    super.validator,
    super.onSaved,
    super.key,
  }) : super(
         enabled: onChanged != null,
         builder: (state) => InputDecorator(
           decoration: decoration.copyWith(
             errorText: state.errorText,
             enabled: onChanged != null,
             border: InputBorder.none,
             enabledBorder: InputBorder.none,
           ),
           isEmpty: state.value == null,
           child: AdaptivePicker<T?>(
             searchable: searchable,
             value: state.value,
             title: decoration.labelText,
             placeholder: _pickerText(hint),
             options: [
               for (final item in items)
                 PickerOption(
                   value: item.value,
                   label: _pickerText(item.child),
                   leading: leadingBuilder?.call(item.value),
                   enabled: item.enabled,
                   key: item.key,
                   description: item.child is Tooltip
                       ? (item.child as Tooltip).message
                       : null,
                 ),
             ],
             onChanged: onChanged == null
                 ? null
                 : (value) {
                     state.didChange(value);
                     onChanged(value);
                   },
           ),
         ),
       );

  @override
  FormFieldState<T> createState() => _AdaptivePickerFormFieldState<T>();

  /// Existing form choices; only their values and labels are reused.
  final List<DropdownMenuItem<T>> items;

  /// Form selection callback.
  final ValueChanged<T?>? onChanged;

  /// Form label, helper and validation decoration.
  final InputDecoration decoration;
}

class _AdaptivePickerFormFieldState<T> extends FormFieldState<T> {
  @override
  void didUpdateWidget(covariant AdaptivePickerFormField<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.initialValue != widget.initialValue) {
      setValue(widget.initialValue);
    }
  }
}

String _pickerText(Widget? widget) => switch (widget) {
  Text(:final data) => data ?? '',
  Tooltip(:final child) => _pickerText(child),
  _ => '',
};
