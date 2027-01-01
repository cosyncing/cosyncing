import 'package:flutter/widgets.dart';

/// Takes the bar of a session out of its page, to the strip beside the camera
/// hole of a full screen.
///
/// A page hands its bar over after each frame it was built in. The strip shows
/// the one of the session in sight.
class SessionBars extends ChangeNotifier {
  final Map<String, Widget> _bars = {};
  bool _gone = false;

  /// The bar of the session with this key.
  Widget? of(String key) => _bars[key];

  /// Shows [bar] for the session [key] from now on.
  void put(String key, Widget bar) {
    if (_gone) return;
    _bars[key] = bar;
    notifyListeners();
  }

  /// Forgets a session whose page is gone.
  void remove(String key) => _bars.remove(key);

  @override
  void dispose() {
    _gone = true;
    super.dispose();
  }
}

/// Where the sessions below it put their bar, and around which hole.
class SessionBarPlace extends InheritedWidget {
  /// Gives [bars] to the pages in [child]; null leaves each its own bar.
  const SessionBarPlace({
    required this.bars,
    required this.hole,
    required super.child,
    super.key,
  });

  /// The place for the bars.
  final SessionBars? bars;

  /// The hole in it, in the coordinates of the window.
  final Rect? hole;

  /// The nearest place, or null where pages keep their bar.
  static ({SessionBars bars, Rect hole})? of(BuildContext context) {
    final place = context.dependOnInheritedWidgetOfExactType<SessionBarPlace>();
    final bars = place?.bars;
    final hole = place?.hole;
    return bars == null || hole == null ? null : (bars: bars, hole: hole);
  }

  @override
  bool updateShouldNotify(SessionBarPlace oldWidget) =>
      oldWidget.bars != bars || oldWidget.hole != hole;
}
