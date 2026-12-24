import 'dart:async';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';

/// The shape of a [StatusMark].
///
/// Each state has its own outline, so it can be told apart without color.
enum StatusMarkShape {
  /// Three dots, lit in turn: something is running.
  activity,

  /// A filled disc with a question mark: something waits for the person.
  question,

  /// A small ring: nothing is happening.
  rest,
}

/// The app's status glyph, with an optional label beside it.
///
/// Callers map their own state to a [shape] and a semantic [color]. Without
/// [showLabel] the label becomes the tooltip and the accessible name.
///
/// The activity dots step a few times a second from one shared timer and
/// repaint nothing but themselves. They hold still on the web, where every
/// frame repaints on the main thread, and whenever the platform asks for less
/// motion or the surface is not on screen.
class StatusMark extends StatelessWidget {
  /// Creates a status mark.
  const StatusMark({
    required this.shape,
    required this.color,
    required this.label,
    this.showLabel = false,
    this.animate = true,
    this.size = 16,
    super.key,
  });

  /// Which glyph to draw.
  final StatusMarkShape shape;

  /// Semantic color of the glyph and its label.
  final Color color;

  /// What the glyph means, already localized.
  final String label;

  /// Whether [label] is drawn beside the glyph.
  final bool showLabel;

  /// Whether the activity dots may move. Off where the glyph is a legend
  /// rather than something running now.
  final bool animate;

  /// Edge length of the glyph.
  final double size;

  /// Forces moving (true) or still (false) dots in a test; null follows the
  /// platform.
  @visibleForTesting
  static bool? debugAnimateOverride;

  @override
  Widget build(BuildContext context) {
    final moving =
        shape == StatusMarkShape.activity &&
        animate &&
        (debugAnimateOverride ?? !kIsWeb) &&
        !(MediaQuery.maybeDisableAnimationsOf(context) ?? false) &&
        TickerMode.valuesOf(context).enabled;
    Widget glyph = CustomPaint(
      size: Size.square(size),
      painter: _StatusMarkPainter(
        shape: shape,
        color: color,
        inkColor: context.tokens.canvas,
        clock: moving ? _ActivityClock.instance : null,
      ),
    );
    if (moving) glyph = RepaintBoundary(child: glyph);
    if (!showLabel) {
      return Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: Semantics(label: label, child: glyph),
      );
    }
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        glyph,
        const SizedBox(width: 4),
        Flexible(
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: Theme.of(context).textTheme.labelSmall?.copyWith(
              color: color,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ],
    );
  }
}

/// One timer for every moving mark, running only while one is on screen.
class _ActivityClock extends ChangeNotifier {
  _ActivityClock._();

  static final instance = _ActivityClock._();

  static const _stepTime = Duration(milliseconds: 400);

  Timer? _timer;

  /// Which of the three dots is lit.
  int step = 0;

  @override
  void addListener(VoidCallback listener) {
    super.addListener(listener);
    _timer ??= Timer.periodic(_stepTime, (_) {
      // Nothing is drawn while the app is in the background.
      if (!SchedulerBinding.instance.framesEnabled) return;
      step = (step + 1) % 3;
      notifyListeners();
    });
  }

  @override
  void removeListener(VoidCallback listener) {
    super.removeListener(listener);
    // A rebuild swaps one painter for the next, dropping the listener for a
    // moment. Wait for that to pass, or frequent rebuilds would keep
    // restarting the clock and the dots would never move.
    scheduleMicrotask(() {
      if (hasListeners) return;
      _timer?.cancel();
      _timer = null;
      step = 0;
    });
  }
}

class _StatusMarkPainter extends CustomPainter {
  _StatusMarkPainter({
    required this.shape,
    required this.color,
    required this.inkColor,
    required this.clock,
  }) : super(repaint: clock);

  final StatusMarkShape shape;
  final Color color;

  /// Drawn on top of [color] by the question mark.
  final Color inkColor;

  /// Null while the dots hold still.
  final _ActivityClock? clock;

  @override
  void paint(Canvas canvas, Size size) {
    canvas
      ..save()
      ..scale(size.width / 16, size.height / 16);
    final fill = Paint()..color = color;
    switch (shape) {
      case StatusMarkShape.activity:
        final lit = clock?.step;
        for (var dot = 0; dot < 3; dot++) {
          canvas.drawCircle(
            Offset(3 + 5.0 * dot, 8),
            dot == lit ? 2.4 : 1.9,
            lit == null || dot == lit
                ? fill
                : (Paint()..color = color.withValues(alpha: .45)),
          );
        }
      case StatusMarkShape.question:
        final ink = Paint()
          ..color = inkColor
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.5
          ..strokeCap = StrokeCap.round;
        canvas
          ..drawCircle(const Offset(8, 8), 7, fill)
          ..drawPath(
            Path()
              ..moveTo(6, 6.4)
              ..cubicTo(6, 5.1, 6.9, 4.4, 8, 4.4)
              ..cubicTo(9.1, 4.4, 10, 5.1, 10, 6.2)
              ..cubicTo(10, 7.6, 8, 7.7, 8, 9.2),
            ink,
          )
          ..drawCircle(const Offset(8, 11.6), .95, Paint()..color = inkColor);
      case StatusMarkShape.rest:
        canvas.drawCircle(
          const Offset(8, 8),
          2.5,
          Paint()
            ..color = color
            ..style = PaintingStyle.stroke
            ..strokeWidth = 1.25,
        );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_StatusMarkPainter oldDelegate) =>
      shape != oldDelegate.shape ||
      color != oldDelegate.color ||
      inkColor != oldDelegate.inkColor ||
      clock != oldDelegate.clock;
}
