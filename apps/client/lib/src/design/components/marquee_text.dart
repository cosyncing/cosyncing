import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

/// One line of text that scrolls to its end when it does not fit.
///
/// At rest it is an ordinary ellipsized [Text]. While the mouse is over it, or
/// after a short touch hold, text that was cut off scrolls through to its end
/// and then returns. It takes no gesture for itself, so taps, long presses and
/// scrolling keep working on whatever surrounds it; moving the finger to
/// scroll puts the text back.
///
/// With reduced motion the text stays ellipsized.
class MarqueeText extends StatefulWidget {
  /// Creates a single line that reveals its cut-off end.
  const MarqueeText(
    this.text, {
    this.style,
    this.playOnTap = false,
    super.key,
  });

  /// The full text.
  final String text;

  /// Style of the text, merged as [Text] merges it.
  final TextStyle? style;

  /// Whether a quick tap plays it too, for a surface that stays on screen when
  /// it is tapped.
  final bool playOnTap;

  @override
  State<MarqueeText> createState() => _MarqueeTextState();
}

class _MarqueeTextState extends State<MarqueeText>
    with SingleTickerProviderStateMixin {
  static const _hoverDelay = Duration(milliseconds: 300);
  static const _touchDelay = Duration(milliseconds: 200);
  static const _endPause = Duration(milliseconds: 1200);
  static const _returnTime = Duration(milliseconds: 240);

  /// Logical pixels per second, slow enough to read along.
  static const double _speed = 60;

  AnimationController? _shift;

  /// The pending start, or the pause at the end of the text.
  Timer? _timer;

  /// The size the ellipsized text took, held while the whole text is laid out.
  Size? _restSize;
  double _distance = 0;

  bool _hovered = false;

  /// Where the finger went down, until it lifts or scrolls away.
  Offset? _touch;

  /// Whether it is on its way to the end or resting there, rather than
  /// returning.
  bool _playing = false;

  /// Whether the current play is a single touch pass.
  bool _once = false;

  @override
  void didUpdateWidget(MarqueeText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text == widget.text && oldWidget.style == widget.style) {
      return;
    }
    if (_restSize == null) return;
    // The measured width no longer holds. Selecting a tab restyles its title,
    // so go on with the new measurements rather than stopping.
    _timer?.cancel();
    _shift?.stop();
    _restSize = null;
    if (!_playing) return;
    WidgetsBinding.instance.addPostFrameCallback((_) => _play(once: _once));
  }

  @override
  void dispose() {
    _timer?.cancel();
    _shift?.dispose();
    super.dispose();
  }

  void _playAfter(Duration delay, {required bool once}) {
    _timer?.cancel();
    _timer = Timer(delay, () => _play(once: once));
  }

  void _play({required bool once}) {
    _timer?.cancel();
    if (!mounted) return;
    if (MediaQuery.maybeDisableAnimationsOf(context) ?? false) return;
    final shift = _shift ??= AnimationController.unbounded(vsync: this);
    if (_restSize == null) {
      _playing = false;
      final box = context.findRenderObject();
      if (box is! RenderBox || !box.hasSize) return;
      final overflow =
          box.getMaxIntrinsicWidth(double.infinity) - box.size.width;
      if (overflow < 1) return;
      shift.value = 0;
      setState(() {
        _restSize = box.size;
        _distance = overflow;
      });
    }
    _playing = true;
    _once = once;
    final remaining = _distance - shift.value;
    unawaited(
      shift
          .animateTo(
            _distance,
            duration: Duration(
              milliseconds: (remaining / _speed * 1000).round(),
            ),
          )
          .then((_) {
            if (once) _timer = Timer(_endPause, _rest);
          }),
    );
  }

  void _rest() {
    _timer?.cancel();
    _playing = false;
    final shift = _shift;
    if (!mounted || shift == null || _restSize == null) return;
    unawaited(
      shift.animateTo(0, duration: _returnTime, curve: Curves.easeOut).then((
        _,
      ) {
        if (mounted) setState(() => _restSize = null);
      }),
    );
  }

  void _onPointerDown(PointerDownEvent event) {
    if (event.kind == PointerDeviceKind.mouse) return;
    _touch = event.position;
    _playAfter(_touchDelay, once: true);
  }

  void _onPointerMove(PointerMoveEvent event) {
    final start = _touch;
    if (start == null || (event.position - start).distance <= kTouchSlop) {
      return;
    }
    _touch = null;
    _rest();
  }

  void _onPointerUp(PointerUpEvent event) {
    if (_touch == null) return;
    _touch = null;
    // Lifted before the hold was long enough to start it.
    if (_restSize != null || !(_timer?.isActive ?? false)) return;
    if (widget.playOnTap) {
      _play(once: true);
    } else {
      _timer?.cancel();
    }
  }

  void _onPointerCancel(PointerCancelEvent event) {
    if (_touch == null) return;
    _touch = null;
    _rest();
  }

  @override
  Widget build(BuildContext context) {
    final rest = _restSize;
    final shift = _shift;
    final Widget line;
    if (rest == null || shift == null) {
      line = Text(
        widget.text,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: widget.style,
      );
    } else {
      final forward = Directionality.of(context) == TextDirection.ltr ? -1 : 1;
      line = RepaintBoundary(
        child: ClipRect(
          child: SizedBox.fromSize(
            size: rest,
            child: OverflowBox(
              alignment: AlignmentDirectional.centerStart,
              minWidth: 0,
              maxWidth: double.infinity,
              child: AnimatedBuilder(
                animation: shift,
                builder: (context, child) => Transform.translate(
                  offset: Offset(forward * shift.value, 0),
                  child: child,
                ),
                child: Text(
                  widget.text,
                  maxLines: 1,
                  softWrap: false,
                  overflow: TextOverflow.visible,
                  style: widget.style,
                ),
              ),
            ),
          ),
        ),
      );
    }
    return MouseRegion(
      onEnter: (_) {
        _hovered = true;
        _playAfter(_hoverDelay, once: false);
      },
      onExit: (_) {
        if (!_hovered) return;
        _hovered = false;
        _rest();
      },
      child: Listener(
        behavior: HitTestBehavior.translucent,
        onPointerDown: _onPointerDown,
        onPointerMove: _onPointerMove,
        onPointerUp: _onPointerUp,
        onPointerCancel: _onPointerCancel,
        child: line,
      ),
    );
  }
}
