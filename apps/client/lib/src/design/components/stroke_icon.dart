// Glyph outline data is kept on one line per shape for review against the
// design source.
// ignore_for_file: lines_longer_than_80_chars
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';

/// The workspace's line-icon family.
///
/// One consistent 24-unit grid, round caps and joins, and a single stroke
/// weight. Navigation, roster and tab chrome use these instead of Material's
/// filled glyphs so every icon on those surfaces reads as one set.
enum StrokeGlyph {
  /// Sidebar collapse/expand.
  panel,

  /// New session.
  compose,

  /// Search.
  search,

  /// Overview.
  overview,

  /// Notifications.
  bell,

  /// Project folder.
  folder,

  /// Session conversation.
  chat,

  /// Disclosure chevron, pointing down (rotate for right).
  chevronDown,

  /// Server/machine.
  monitor,

  /// Laptop server icon.
  laptop,

  /// Rack server icon.
  server,

  /// Cloud server icon.
  cloud,

  /// Home server icon.
  home,

  /// Office server icon.
  office,

  /// Globe server icon.
  globe,

  /// Raspberry server icon.
  raspberry,

  /// Terminal server icon.
  terminal,

  /// Chip server icon.
  chip,

  /// Rocket server icon.
  rocket,

  /// Star server icon.
  star,

  /// Tower server icon.
  tower,

  /// GPU server icon.
  gpu,

  /// Router server icon.
  router,

  /// Pi board server icon.
  board,

  /// Settings.
  settings,

  /// Close.
  close,

  /// Close all tabs.
  closeAll,

  /// Add.
  plus,

  /// Refresh a reading.
  refresh,

  /// Filters.
  filter,

  /// Drawer menu.
  menu,

  /// More actions.
  more,

  /// Go to (row trailing arrow).
  arrowRight,

  /// What a session changed: two versions beside each other.
  changes,

  /// A session's files.
  files,

  /// Attach a file.
  clip,

  /// Send at a later time.
  later,

  /// Two sessions beside each other.
  split,

  /// Two sessions, one above the other.
  splitBelow,

  /// Move to the other side.
  swap,

  /// One session only.
  single,

  /// Change a name or a text.
  edit,

  /// Keep on top.
  pin,

  /// Kept on top.
  pinned,

  /// One file.
  file,

  /// Take out of sight.
  hide,

  /// Bring back into sight.
  show,

  /// Details.
  info,

  /// The steps of an answer.
  steps,

  /// How something is doing.
  status,

  /// Copy.
  copy,

  /// Go on from here in a copy.
  fork,

  /// Read aloud.
  speak,

  /// Keep a copy on this device.
  download,

  /// Open somewhere else.
  open,

  /// Remove for good.
  remove,

  /// The present choice, or done.
  check,

  /// Back.
  back,

  /// Keep to this one.
  lock,

  /// Switch on or off.
  power,

  /// Commands that start with a slash.
  slash,

  /// An agent.
  agent,

  /// Mark as read.
  unread,

  /// Ended well.
  done,

  /// Ended badly.
  failed,

  /// Not begun.
  waiting,

  /// What a session works towards.
  goal,

  /// A list of tasks.
  tasks,

  /// The text a file is written in.
  code,

  /// Rows and columns.
  table,

  /// Long lines that go on below.
  wrap,

  /// Colors and looks.
  palette,

  /// Kept data.
  storage,

  /// Use over time.
  chart,

  /// Everything that can be set.
  sliders,

  /// A keyboard.
  keyboard,

  /// A day.
  calendar,

  /// Files on their way in and out.
  transfers,
}

/// Paints a [StrokeGlyph] at [size] logical pixels.
///
/// The color defaults to the ambient [IconTheme] color, so it follows the
/// same foreground rules as an [Icon] inside buttons and list rows.
class StrokeIcon extends StatelessWidget {
  /// Creates a line icon.
  const StrokeIcon(
    this.glyph, {
    this.size = 18,
    this.color,
    this.quarterTurns = 0,
    this.semanticLabel,
    super.key,
  });

  /// Which glyph to draw.
  final StrokeGlyph glyph;

  /// Square edge length.
  final double size;

  /// Stroke color; the ambient icon color when null.
  final Color? color;

  /// Clockwise quarter turns, for chevrons.
  final int quarterTurns;

  /// Optional accessible name. Decorative when null.
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final resolved =
        color ??
        IconTheme.of(context).color ??
        DefaultTextStyle.of(context).style.color ??
        const Color(0xFF000000);
    Widget icon = CustomPaint(
      size: Size.square(size),
      painter: _StrokeIconPainter(
        glyph,
        resolved,
        MediaQuery.maybeDevicePixelRatioOf(context) ?? 1,
      ),
    );
    if (quarterTurns != 0) {
      icon = RotatedBox(quarterTurns: quarterTurns, child: icon);
    }
    return Semantics(
      label: semanticLabel,
      excludeSemantics: true,
      child: icon,
    );
  }
}

/// Glyph outlines on a 24-unit grid. `R` is a rounded rect (x y w h radius),
/// `C` a circle (cx cy r), `F` a filled path that starts there; anything else
/// is SVG path data.
const Map<StrokeGlyph, List<String>> _outlines = {
  StrokeGlyph.refresh: ['M20 7v5h-5', 'M19 12a7 7 0 1 0-2 5', 'M20 7l-2-2'],
  StrokeGlyph.panel: ['R3 4 18 16 3', 'M9 4v16'],
  StrokeGlyph.compose: [
    'M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M14 5l5 5M10 14l-1 4 4-1 9-9a2 2 0 0 0-5-5z',
  ],
  StrokeGlyph.search: ['C10.5 10.5 6.5', 'm16 16 5 5'],
  StrokeGlyph.overview: [
    'R3 3 7 7 1.5',
    'R14 3 7 7 1.5',
    'R3 14 7 7 1.5',
    'R14 14 7 7 1.5',
  ],
  StrokeGlyph.bell: ['M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4'],
  StrokeGlyph.folder: [
    'M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 9h18',
  ],
  StrokeGlyph.chevronDown: ['m7 10 5 5 5-5'],
  StrokeGlyph.chat: [
    'M21 15a3 3 0 0 1-3 3H8l-5 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z',
  ],
  StrokeGlyph.laptop: [
    'M4 16V6q0-2 2-2h12q2 0 2 2v10 M2 16h20l-1 3q-.3 1-2 1H5q-1.7 0-2-1Z',
  ],
  StrokeGlyph.server: [
    'M5 3h14q2 0 2 2v4q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Z M5 13h14q2 0 2 2v4q0 2-2 2H5q-2 0-2-2v-4q0-2 2-2Z M7 7h.5M7 17h.5M14 7h3M14 17h3',
  ],
  StrokeGlyph.cloud: [
    'M6 19a4.5 4.5 0 0 1-.7-8.9 6.7 6.7 0 0 1 13.2-.8A4.9 4.9 0 0 1 17 19Z',
  ],
  StrokeGlyph.home: [
    'M2 11l10-9 10 9M4.5 9v10q0 2 2 2H10v-7h4v7h3.5q2 0 2-2V9',
  ],
  StrokeGlyph.office: [
    'M3 21h18M5 21V5q0-2 2-2h10q2 0 2 2v16M9 7h1m4 0h1M9 11h1m4 0h1M10 21v-6h4v6',
  ],
  StrokeGlyph.globe: [
    'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20Z',
  ],
  StrokeGlyph.raspberry: [
    'M12 7Q6 7 5 2q6 0 7 5 1-5 7-5-1 5-7 5Z M12 7Q5 6 5 11q-3 3 1 6 0 3 3.5 3 2.5 4 5 0Q18 20 18 17q4-3 1-6 0-5-7-4Z M5 11q2-1 4 1 3-4 6 0 2-2 4-1 M6 17q1-2 3-1 3 3 6 0 2-1 3 1 M9 12q-1.5 2 0 4 M15 12q1.5 2 0 4',
  ],
  StrokeGlyph.terminal: [
    'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2 M7 9l3 3-3 3M13 15h4',
  ],
  StrokeGlyph.chip: [
    'M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2Z M9 9h6v6H9Z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
  ],
  StrokeGlyph.rocket: [
    'M7 12c3-6 7-10 15-10 0 8-4 12-10 15ZM10 7H6l-4 5h5m5 5v5l5-4v-4M7 17q-3-1-4 4 5-1 4-4ZM17 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  ],
  StrokeGlyph.star: [
    'M12 2l3.1 6.4 7 1-5.1 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5.1-5 7-1Z',
  ],
  StrokeGlyph.tower: [
    'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2Z M9 6h6M9 9h1 M15 15.5a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  ],
  StrokeGlyph.gpu: [
    'M1.5 4H4v16 M4 6h16q2 0 2 2v7q0 2-2 2H4 M8 17v3h8v-3 M11.5 11.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M19.5 11.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  ],
  StrokeGlyph.router: [
    'M4 14h16q2 0 2 2v3q0 2-2 2H4q-2 0-2-2v-3q0-2 2-2Z M5 14V8m14 6V8 M6 17.5h.2m3 0h.2M15 17.5h3 M7 5q5-4 10 0M9.5 8q2.5-2 5 0 M12 11h.01',
  ],
  StrokeGlyph.board: [
    'M19 7V6q0-2-2-2H4Q2 4 2 6v12q0 2 2 2h13q2 0 2-2v-1 M16 7h6v10h-6ZM16 12h6M6 11h6v5H6ZM6 7.5h.2m3 0h.2m3 0h.2',
  ],
  StrokeGlyph.monitor: ['R3 3 18 13 2', 'M8 21h8m-4-5v5'],
  StrokeGlyph.settings: [
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
    'm9 3-1 3-3 1-2 4 2 2v3l4 3 3-1 3 1 4-3v-3l2-2-2-4-3-1-1-3z',
  ],
  StrokeGlyph.close: ['m6 6 12 12M6 18 18 6'],
  StrokeGlyph.closeAll: [
    'M8 3h11a2 2 0 0 1 2 2v11M16 8H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zm-9 4 6 5m0-5-6 5',
  ],
  StrokeGlyph.plus: ['M12 5v14M5 12h14'],
  StrokeGlyph.filter: ['M4 6h16M7 12h10M10 18h4'],
  StrokeGlyph.menu: ['M4 7h16M4 12h16M4 17h16'],
  StrokeGlyph.more: ['C5 12 1', 'C12 12 1', 'C19 12 1'],
  StrokeGlyph.arrowRight: ['M5 12h14m-6-6 6 6-6 6'],
  StrokeGlyph.changes: [
    'C18 18 3',
    'C6 6 3',
    'M13 6h3a2 2 0 0 1 2 2v7M11 18H8a2 2 0 0 1-2-2V9',
  ],
  StrokeGlyph.files: [
    'M15 2v3a2 2 0 0 0 2 2h3',
    'M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2zM3 7.6v12.8a1.6 1.6 0 0 0 1.6 1.6h9.8',
  ],
  StrokeGlyph.clip: [
    'm21.4 11-9.2 9.2a6 6 0 0 1-8.5-8.5l8.6-8.5a4 4 0 0 1 5.7 5.6l-8.6 8.6a2 2 0 0 1-2.8-2.8l8.5-8.5',
  ],
  StrokeGlyph.later: [
    'C16 16 6',
    'M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5M16 2v4M8 2v4M3 10h5M17.5 17.5 16 16.3V14',
  ],
  StrokeGlyph.split: ['R3 4 18 16 3', 'M12 4v16'],
  StrokeGlyph.splitBelow: ['R3 4 18 16 3', 'M3 12h18'],
  StrokeGlyph.swap: ['M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4'],
  StrokeGlyph.single: ['R3 4 18 16 3'],
  StrokeGlyph.edit: ['M4 20h4L19 9l-4-4L4 16zM13 7l4 4'],
  StrokeGlyph.pin: ['M12 16v5M9 4h6l-.8 6.5 2.8 2.5v2.5H7V13l2.8-2.5z'],
  StrokeGlyph.pinned: [
    'M12 16v5M9 4h6l-.8 6.5 2.8 2.5v2.5H7V13l2.8-2.5z',
    'F9 4h6l-.8 6.5 2.8 2.5v2.5H7V13l2.8-2.5z',
  ],
  StrokeGlyph.file: ['M6 3h8l4.5 4.5V21H6zM14 3v4.5h4.5'],
  StrokeGlyph.hide: [
    'M2.5 12q3.5-6 9.5-6 6 0 9.5 6-3.5 6-9.5 6-6 0-9.5-6z',
    'M4 4l16 16',
  ],
  StrokeGlyph.show: [
    'M2.5 12q3.5-6 9.5-6 6 0 9.5 6-3.5 6-9.5 6-6 0-9.5-6z',
    'C12 12 2.5',
  ],
  StrokeGlyph.info: ['C12 12 9', 'M12 11v5M12 8h.01'],
  StrokeGlyph.steps: ['M5 6h14M5 12h9M5 18h6'],
  StrokeGlyph.status: ['M3 12h4l3-7 4 14 3-7h4'],
  StrokeGlyph.copy: ['R9 9 11 11 2', 'M5 15V5a1 1 0 0 1 1-1h9'],
  StrokeGlyph.fork: [
    'C6 5 2.5',
    'C18 5 2.5',
    'C12 19 2.5',
    'M6 7.5v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-2M12 11.5v5',
  ],
  StrokeGlyph.speak: [
    'M4 9.5v5h3.5l4.5 4v-13l-4.5 4zM15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11',
  ],
  StrokeGlyph.download: ['M12 4v11M7.5 10.5l4.5 4.5 4.5-4.5M5 20h14'],
  StrokeGlyph.open: ['M8 16l9-9M9.5 7H17v7.5'],
  StrokeGlyph.remove: ['M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13'],
  StrokeGlyph.check: ['M5 12.5l4.5 4.5L19 7.5'],
  StrokeGlyph.back: ['M19 12H5m6 6-6-6 6-6'],
  StrokeGlyph.lock: ['R5 11 14 9 2', 'M8 11V8a4 4 0 0 1 8 0v3'],
  StrokeGlyph.power: ['M12 4v8M7 7a7 7 0 1 0 10 0'],
  StrokeGlyph.slash: ['R3 4 18 16 3', 'M14 8l-4 8'],
  StrokeGlyph.agent: ['R4 8 16 11 3', 'M12 8V4.5M9 13v1.5M15 13v1.5'],
  StrokeGlyph.unread: ['M3 12.5l4 4 8-9M12 15.5l1 1 8-9'],
  StrokeGlyph.done: ['C12 12 8.5', 'M8.3 12.3l2.5 2.5 4.9-5.3'],
  StrokeGlyph.failed: ['C12 12 8.5', 'M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6'],
  StrokeGlyph.waiting: ['C12 12 8.5'],
  StrokeGlyph.goal: ['C12 12 8.5', 'C12 12 4', 'C12 12 .4'],
  StrokeGlyph.tasks: [
    'M12 6h8M12 12h8M12 18h8M4 6l1.5 1.5L8.5 4.500M4 17l1.5 1.500 3-3',
  ],
  StrokeGlyph.code: ['M8 7l-5 5 5 5M16 7l5 5-5 5'],
  StrokeGlyph.table: ['R4 5 16 14 2', 'M4 10h16M10 5v14'],
  StrokeGlyph.wrap: ['M4 6h16M4 12h13a3 3 0 0 1 0 6h-5m2-2-2 2 2 2M4 18h4'],
  StrokeGlyph.palette: [
    'M12 3.5a8.5 8.5 0 0 0 0 17c1.4 0 1.9-.9 1.6-2-.4-1.4.5-2.5 1.9-2.5h1.5a3.5 3.5 0 0 0 3.5-3.5C20.5 7 16.7 3.5 12 3.5z',
    'C7.8 11.5 .6',
    'C10.5 7.8 .6',
    'C14.8 8 .6',
  ],
  StrokeGlyph.storage: [
    'M5 6a7 2.8 0 1 0 14 0a7 2.8 0 1 0-14 0z',
    'M5 6v12a7 2.8 0 0 0 14 0V6M5 12a7 2.8 0 0 0 14 0',
  ],
  StrokeGlyph.chart: ['M4 20h16M6.5 20v-7M12 20V5M17.5 20v-10'],
  StrokeGlyph.sliders: [
    'M4 8h8.5M17.5 8H20M4 16h2.5M11.5 16H20',
    'C15 8 2.5',
    'C9 16 2.5',
  ],
  StrokeGlyph.keyboard: [
    'R3 6 18 12 2',
    'M7 10h.01M10.3 10h.01M13.7 10h.01M17 10h.01M8 14h8',
  ],
  StrokeGlyph.calendar: ['R4 5 16 15 2', 'M4 10h16M8 3v4M16 3v4'],
  StrokeGlyph.transfers: ['M8 4v15m-4-4 4 4 4-4M16 20V5m-4 4 4-4 4 4'],
};

/// Parsed once per glyph; the outlines are constant.
final Map<StrokeGlyph, List<_Shape>> _shapes = {};

List<_Shape> _shapesFor(StrokeGlyph glyph) => _shapes.putIfAbsent(
  glyph,
  () => [for (final spec in _outlines[glyph]!) _Shape.parse(spec)],
);

class _Shape {
  const _Shape.path(Path this.path, {this.filled = false})
    : rrect = null,
      circle = null;
  const _Shape.rrect(RRect this.rrect)
    : path = null,
      circle = null,
      filled = false;
  const _Shape.circle((Offset, double) this.circle)
    : path = null,
      rrect = null,
      filled = false;

  factory _Shape.parse(String spec) {
    List<double> numbers() =>
        spec.substring(1).split(' ').map(double.parse).toList();
    switch (spec[0]) {
      case 'R':
        final v = numbers();
        return _Shape.rrect(
          RRect.fromRectAndRadius(
            Rect.fromLTWH(v[0], v[1], v[2], v[3]),
            Radius.circular(v[4]),
          ),
        );
      case 'C':
        final v = numbers();
        return _Shape.circle((Offset(v[0], v[1]), v[2]));
      case 'F':
        return _Shape.path(
          parseStrokePath('M${spec.substring(1)}'),
          filled: true,
        );
      default:
        return _Shape.path(parseStrokePath(spec));
    }
  }

  final Path? path;
  final RRect? rrect;
  final (Offset, double)? circle;

  /// Whether the path is filled instead of outlined.
  final bool filled;

  void paint(Canvas canvas, Paint paint) {
    if (path case final path?) {
      canvas.drawPath(
        path,
        filled ? (Paint()..color = paint.color) : paint,
      );
    }
    if (rrect case final rrect?) canvas.drawRRect(rrect, paint);
    if (circle case (final center, final radius)) {
      canvas.drawCircle(center, radius, paint);
    }
  }
}

void _paintOutlines(Canvas canvas, Size size, StrokeGlyph glyph, Color color) {
  canvas
    ..save()
    ..scale(size.width / 24, size.height / 24);
  final paint = Paint()
    ..style = PaintingStyle.stroke
    ..strokeWidth = 1.65
    ..strokeCap = StrokeCap.round
    ..strokeJoin = StrokeJoin.round
    ..color = color;
  for (final shape in _shapesFor(glyph)) {
    shape.paint(canvas, paint);
  }
  canvas.restore();
}

/// Whether icons draw from cached rasters instead of stroking every frame.
///
/// Flutter web has no raster cache: CanvasKit re-strokes every antialiased
/// path on every frame, and a sidebar full of these icons roughly tripled the
/// cost of handing each frame to the browser (about 40 ms instead of 14 ms per
/// frame in the web review's measurements). One image per glyph, color, size
/// and pixel ratio costs a single textured quad instead. Native renderers
/// cache static layers themselves, so they keep the vector outlines.
bool get _drawFromRasters => debugStrokeIconRasterOverride ?? kIsWeb;

/// Forces the raster (true) or vector (false) path; null follows the platform.
@visibleForTesting
bool? debugStrokeIconRasterOverride;

typedef _RasterKey = (StrokeGlyph, int, double, double);

/// Bounded by the glyphs, theme colors, sizes and pixel ratios actually on
/// screen; the cap only guards against an unbounded color animation.
final Map<_RasterKey, ui.Image> _rasters = {};
const int _maxRasters = 512;

/// How many icon rasters are cached.
@visibleForTesting
int get debugStrokeIconRasterCount => _rasters.length;

/// Forgets cached rasters; images still on screen stay alive until replaced.
@visibleForTesting
void debugClearStrokeIconRasters() => _rasters.clear();

ui.Image _rasterFor(
  StrokeGlyph glyph,
  Color color,
  Size size,
  double devicePixelRatio,
) {
  final key = (glyph, color.toARGB32(), size.width, devicePixelRatio);
  final cached = _rasters[key];
  if (cached != null) return cached;
  // Dropped, not disposed: a picture recorded this frame may still draw it.
  if (_rasters.length >= _maxRasters) _rasters.clear();
  final recorder = ui.PictureRecorder();
  final canvas = Canvas(recorder)..scale(devicePixelRatio);
  _paintOutlines(canvas, size, glyph, color);
  final picture = recorder.endRecording();
  final image = picture.toImageSync(
    math.max(1, (size.width * devicePixelRatio).ceil()),
    math.max(1, (size.height * devicePixelRatio).ceil()),
  );
  picture.dispose();
  return _rasters[key] = image;
}

class _StrokeIconPainter extends CustomPainter {
  const _StrokeIconPainter(this.glyph, this.color, this.devicePixelRatio);

  final StrokeGlyph glyph;
  final Color color;
  final double devicePixelRatio;

  @override
  void paint(Canvas canvas, Size size) {
    if (!_drawFromRasters) {
      _paintOutlines(canvas, size, glyph, color);
      return;
    }
    final image = _rasterFor(glyph, color, size, devicePixelRatio);
    final pixels = Size(image.width.toDouble(), image.height.toDouble());
    canvas.drawImageRect(
      image,
      Offset.zero & pixels,
      Offset.zero & (pixels / devicePixelRatio),
      Paint()..filterQuality = FilterQuality.low,
    );
  }

  @override
  bool shouldRepaint(_StrokeIconPainter oldDelegate) =>
      oldDelegate.glyph != glyph ||
      oldDelegate.color != color ||
      oldDelegate.devicePixelRatio != devicePixelRatio;
}

/// Parses the SVG path-data subset the glyph outlines use: move, line,
/// horizontal/vertical line, cubic, quadratic, elliptical arc and close,
/// absolute or relative, including implicit repeats.
@visibleForTesting
Path parseStrokePath(String data) {
  final tokens = RegExp(
    r'[MmLlHhVvAaCcQqZz]|-?(?:\d+\.?\d*|\.\d+)',
  ).allMatches(data).map((match) => match.group(0)!).toList();
  final path = Path();
  var index = 0;
  var x = 0.0;
  var y = 0.0;
  var startX = 0.0;
  var startY = 0.0;
  String? command;
  bool isNumber(int at) =>
      at < tokens.length && !RegExp('[A-Za-z]').hasMatch(tokens[at]);
  double next() => double.parse(tokens[index++]);
  while (index < tokens.length) {
    if (!isNumber(index)) command = tokens[index++];
    final current = command;
    if (current == null) {
      throw FormatException('Path data must start with a command', data);
    }
    final relative = current == current.toLowerCase();
    switch (current.toUpperCase()) {
      case 'M':
        var nx = next();
        var ny = next();
        if (relative) {
          nx += x;
          ny += y;
        }
        path.moveTo(nx, ny);
        x = startX = nx;
        y = startY = ny;
        // Further coordinate pairs after a move are implicit lines.
        command = relative ? 'l' : 'L';
      case 'L':
        var nx = next();
        var ny = next();
        if (relative) {
          nx += x;
          ny += y;
        }
        path.lineTo(nx, ny);
        x = nx;
        y = ny;
      case 'H':
        var nx = next();
        if (relative) nx += x;
        path.lineTo(nx, y);
        x = nx;
      case 'V':
        var ny = next();
        if (relative) ny += y;
        path.lineTo(x, ny);
        y = ny;
      case 'Q':
        final cx = next() + (relative ? x : 0);
        final cy = next() + (relative ? y : 0);
        x = next() + (relative ? x : 0);
        y = next() + (relative ? y : 0);
        path.quadraticBezierTo(cx, cy, x, y);
      case 'C':
        final v = [for (var i = 0; i < 6; i++) next()];
        if (relative) {
          for (var i = 0; i < 6; i += 2) {
            v[i] += x;
            v[i + 1] += y;
          }
        }
        path.cubicTo(v[0], v[1], v[2], v[3], v[4], v[5]);
        x = v[4];
        y = v[5];
      case 'A':
        final rx = next();
        final ry = next();
        final rotation = next();
        final largeArc = next() != 0;
        final clockwise = next() != 0;
        var nx = next();
        var ny = next();
        if (relative) {
          nx += x;
          ny += y;
        }
        path.arcToPoint(
          Offset(nx, ny),
          radius: Radius.elliptical(rx, ry),
          rotation: rotation,
          largeArc: largeArc,
          clockwise: clockwise,
        );
        x = nx;
        y = ny;
      case 'Z':
        path.close();
        x = startX;
        y = startY;
        // Close takes no coordinates; a number after it is malformed data.
        command = null;
      default:
        throw FormatException('Unsupported path command $current', data);
    }
  }
  return path;
}
