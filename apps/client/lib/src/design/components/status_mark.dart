import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// The shape of a [StatusMark].
enum StatusMarkShape {
  /// A plain dot: its color says what it stands for.
  dot,

  /// A filled disc with a question mark: something waits for the person.
  question,

  /// A small ring: nothing is happening.
  rest,
}

/// The app's status glyph, with an optional label beside it.
///
/// Callers map their own state to a [shape] and a [color]. Without
/// [showLabel] the label becomes the tooltip and the accessible name. A null
/// [color] draws nothing and keeps the accessible name.
class StatusMark extends StatelessWidget {
  /// Creates a status mark.
  const StatusMark({
    required this.shape,
    required this.color,
    required this.label,
    this.showLabel = false,
    this.size = 16,
    super.key,
  });

  /// Which glyph to draw.
  final StatusMarkShape shape;

  /// Color of the glyph, or null for none.
  final Color? color;

  /// What the glyph means, already localized.
  final String label;

  /// Whether [label] is drawn beside the glyph.
  final bool showLabel;

  /// Edge length of the glyph.
  final double size;

  @override
  Widget build(BuildContext context) {
    final color = this.color;
    final glyph = color == null
        ? null
        : CustomPaint(
            size: Size.square(size),
            painter: _StatusMarkPainter(
              shape: shape,
              color: color,
              inkColor: context.tokens.canvas,
            ),
          );
    if (!showLabel) {
      final named = Semantics(
        label: label,
        child: glyph ?? const SizedBox.shrink(),
      );
      return glyph == null
          ? named
          : Tooltip(message: label, excludeFromSemantics: true, child: named);
    }
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (glyph != null) ...[glyph, const SizedBox(width: 4)],
        Flexible(
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: Theme.of(context).textTheme.labelSmall?.copyWith(
              color: context.tokens.textSecondary,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ],
    );
  }
}

/// A square picture with a [StatusMark] in its lower right corner.
///
/// The corner is cut out of the picture around the mark, so the two stay
/// apart on any background. The mark reaches past the picture by a few pixels.
class MarkedPicture extends StatelessWidget {
  /// Creates a picture of [size] with a mark of [shape] in [color].
  const MarkedPicture({
    required this.size,
    required this.child,
    required this.shape,
    required this.color,
    required this.label,
    this.markKey,
    super.key,
  });

  /// Edge length of the picture.
  final double size;

  /// The picture itself.
  final Widget child;

  /// What to draw in the corner, or null for the picture alone.
  final StatusMarkShape? shape;

  /// Color of the mark, or null to draw none and keep its accessible name.
  final Color? color;

  /// What the mark means, already localized.
  final String label;

  /// Key of the mark.
  final Key? markKey;

  @override
  Widget build(BuildContext context) {
    final shape = this.shape;
    final picture = SizedBox.square(dimension: size, child: child);
    if (shape == null) return picture;
    final question = shape == StatusMarkShape.question;
    final radius = question
        ? (size * .36).clamp(5.0, double.infinity)
        : (size * .24).clamp(3.0, double.infinity);
    // The box of a mark is larger than what it draws.
    final box = question ? radius * 16 / 7 : radius * 4;
    final center = size - 1;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        if (color == null)
          picture
        else
          ClipPath(
            clipper: _CornerCut(Offset(center, center), radius + 1.5),
            child: picture,
          ),
        Positioned(
          left: center - box / 2,
          top: center - box / 2,
          child: StatusMark(
            key: markKey,
            shape: shape,
            color: color,
            label: label,
            size: box,
          ),
        ),
      ],
    );
  }
}

class _CornerCut extends CustomClipper<Path> {
  const _CornerCut(this.center, this.radius);

  final Offset center;
  final double radius;

  @override
  Path getClip(Size size) => Path()
    ..fillType = PathFillType.evenOdd
    ..addRect(Offset.zero & size * 2)
    ..addOval(Rect.fromCircle(center: center, radius: radius));

  @override
  bool shouldReclip(_CornerCut oldClipper) =>
      center != oldClipper.center || radius != oldClipper.radius;
}

class _StatusMarkPainter extends CustomPainter {
  const _StatusMarkPainter({
    required this.shape,
    required this.color,
    required this.inkColor,
  });

  final StatusMarkShape shape;
  final Color color;

  /// Drawn on top of [color] by the question mark.
  final Color inkColor;

  @override
  void paint(Canvas canvas, Size size) {
    canvas
      ..save()
      ..scale(size.width / 16, size.height / 16);
    final fill = Paint()..color = color;
    switch (shape) {
      case StatusMarkShape.dot:
        canvas.drawCircle(const Offset(8, 8), 4, fill);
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
      inkColor != oldDelegate.inkColor;
}
