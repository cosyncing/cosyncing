import 'dart:async';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

/// Runs an action when a roster row is dragged sideways far enough.
///
/// The row follows the finger over the action's name. Letting go past two
/// fifths of the width, or with a flick, runs it; anything less springs back. The row also slides back when the action left
/// it in the list.
///
/// Not a [Dismissible], which claims drags in both directions: a left drag on
/// a row inside the drawer has to go on closing the drawer.
class RosterSwipe extends StatefulWidget {
  /// Makes [child] swipeable.
  const RosterSwipe({
    required this.leftToo,
    required this.icon,
    required this.label,
    required this.onSwiped,
    required this.child,
    super.key,
  });

  /// Whether a left swipe counts as well as a right one.
  final bool leftToo;

  /// Pictures the action behind the row.
  final IconData icon;

  /// Names the action behind the row.
  final String label;

  /// Runs once the row has slid out.
  final VoidCallback onSwiped;

  /// The row. Opaque, so that it covers the action's name at rest.
  final Widget child;

  @override
  State<RosterSwipe> createState() => _RosterSwipeState();
}

class _RosterSwipeState extends State<RosterSwipe>
    with SingleTickerProviderStateMixin {
  /// Share of the width past which letting go runs the action.
  static const double _threshold = 0.4;

  /// Logical pixels per second that make a release a flick.
  static const double _flickVelocity = 700;
  static const Duration _slideTime = Duration(milliseconds: 160);

  /// The row's offset; created by the first swipe.
  AnimationController? _shift;
  double _width = 0;

  /// Whether the row is on its way out, past recall.
  bool _leaving = false;

  double get _offset => _shift?.value ?? 0;

  bool get _armed => _width > 0 && _offset.abs() >= _width * _threshold;

  @override
  void dispose() {
    _shift?.dispose();
    super.dispose();
  }

  void _start(DragStartDetails _) {
    if (_leaving) return;
    _width = context.size!.width;
    final shift = _shift ??= AnimationController.unbounded(vsync: this)
      ..addListener(() => setState(() {}));
    shift.stop();
  }

  void _update(DragUpdateDetails details) {
    final shift = _shift;
    if (_leaving || shift == null) return;
    final least = widget.leftToo ? -_width : 0.0;
    shift.value = (shift.value + details.delta.dx).clamp(least, _width);
  }

  Future<void> _end(DragEndDetails details) async {
    if (_leaving || _shift == null) return;
    final velocity = details.primaryVelocity ?? 0;
    // A flick back cancels, however far the row already is.
    final run = velocity.abs() >= _flickVelocity
        ? velocity.sign == _offset.sign
        : _armed;
    if (run) {
      _leaving = true;
      await _slideTo(_offset.isNegative ? -_width : _width);
      if (!mounted) return;
      _leaving = false;
      widget.onSwiped();
    }
    await _slideTo(0);
  }

  Future<void> _slideTo(double offset) async {
    if (MediaQuery.disableAnimationsOf(context)) {
      _shift!.value = offset;
      return;
    }
    await _shift!.animateTo(
      offset,
      duration: _slideTime,
      curve: Curves.easeOut,
    );
  }

  @override
  Widget build(BuildContext context) {
    final offset = _offset;
    final gestureSettings = MediaQuery.maybeGestureSettingsOf(context);
    return RawGestureDetector(
      // The row's action menu carries the same action for assistive technology.
      excludeFromSemantics: true,
      gestures: {
        _SwipeRecognizer:
            GestureRecognizerFactoryWithHandlers<_SwipeRecognizer>(
              () => _SwipeRecognizer(debugOwner: this),
              (recognizer) => recognizer
                ..leftToo = widget.leftToo
                ..gestureSettings = gestureSettings
                ..onStart = _start
                ..onUpdate = _update
                ..onEnd = (details) => unawaited(_end(details)),
            ),
      },
      child: ClipRect(
        clipBehavior: offset == 0 ? Clip.none : Clip.hardEdge,
        child: Stack(
          fit: StackFit.passthrough,
          children: [
            Positioned.fill(
              child: offset == 0
                  ? const SizedBox.shrink()
                  : _SwipeAction(
                      icon: widget.icon,
                      label: widget.label,
                      armed: _armed || _leaving,
                      onRight: offset < 0,
                    ),
            ),
            Transform.translate(offset: Offset(offset, 0), child: widget.child),
          ],
        ),
      ),
    );
  }
}

/// The action's icon and name, at the edge the row slides away from.
class _SwipeAction extends StatelessWidget {
  const _SwipeAction({
    required this.icon,
    required this.label,
    required this.armed,
    required this.onRight,
  });

  final IconData icon;
  final String label;

  /// Whether letting go now runs the action.
  final bool armed;
  final bool onRight;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final color = armed ? tokens.textPrimary : tokens.textTertiary;
    final parts = [
      Icon(icon, size: 16, color: color),
      const SizedBox(width: 8),
      Flexible(
        child: Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: Theme.of(context).textTheme.labelMedium?.copyWith(
            color: color,
          ),
        ),
      ),
    ];
    return ExcludeSemantics(
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: tokens.surface2,
          borderRadius: BorderRadius.circular(tokens.radiusMd),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Row(
            mainAxisAlignment: onRight
                ? MainAxisAlignment.end
                : MainAxisAlignment.start,
            children: onRight ? parts.reversed.toList() : parts,
          ),
        ),
      ),
    );
  }
}

/// Claims a drag to the right, and one to the left only when [leftToo].
class _SwipeRecognizer extends HorizontalDragGestureRecognizer {
  _SwipeRecognizer({super.debugOwner});

  bool leftToo = false;

  @override
  bool hasSufficientGlobalDistanceToAccept(
    PointerDeviceKind pointerDeviceKind,
    double? deviceTouchSlop,
  ) {
    // In the drawer it has to claim as early as the drawer itself does.
    // Elsewhere it has no rival, so every device moves a finger's distance
    // first: the framework calls 1 px of mouse movement a drag, which would
    // swallow a slightly unsteady click.
    return leftToo
        ? globalDistanceMoved.abs() > (deviceTouchSlop ?? kTouchSlop)
        : globalDistanceMoved >
              computeHitSlop(pointerDeviceKind, gestureSettings);
  }
}
