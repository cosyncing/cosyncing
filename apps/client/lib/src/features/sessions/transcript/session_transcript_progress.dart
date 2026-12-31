import 'dart:math' as math;

import 'package:flutter/foundation.dart';

/// Geometry of one laid-out transcript row, in viewport coordinates.
@immutable
final class TranscriptRowGeometry {
  /// Creates one row geometry sample.
  const TranscriptRowGeometry({
    required this.index,
    required this.viewportTop,
    required this.height,
  });

  /// Stable logical index of the row in the flat transcript row list.
  final int index;

  /// Top edge of the row relative to the viewport's top edge.
  final double viewportTop;

  /// Laid-out height of the row.
  final double height;
}

/// Where the thumb of the transcript's scroll bar stands, and how long it is.
///
/// The lazy list only guesses the height of rows that are not built, so its
/// own ratio of pixels jumps whenever the guess changes. Counting rows does not
/// jump, but crawls over a long answer and leaps over short steps. Here the
/// thumb covers the part of its way that the reader covers of theirs. A better
/// guess of the rest then changes its speed a little, never its place, and it
/// reaches an end only together with the reader.
///
/// What arrives or unfolds meanwhile makes the way longer. The thumb takes its
/// true place and length over while nobody sees it: see [rest].
final class TranscriptReadingBar {
  final Map<int, double> _heights = {};
  double _sum = 0;
  double? _offset;
  bool _resting = true;

  /// Part of the way from the first to the last row, or null before anything
  /// was measured.
  double? get fraction => _fraction;
  double? _fraction;

  /// Part of the transcript that is in view.
  double get length => _length;
  double _length = 1;

  /// The bar is not on screen, so the next reading may put the thumb anywhere.
  void rest() => _resting = true;

  /// Reads the place from the laid-out [rows] of [totalRows]. [offset] grows
  /// with the reader's own movement towards the newest row.
  void update({
    required Iterable<TranscriptRowGeometry> rows,
    required int totalRows,
    required double viewport,
    required double offset,
  }) {
    TranscriptRowGeometry? first;
    TranscriptRowGeometry? last;
    for (final row in rows) {
      _sum += row.height - (_heights[row.index] ?? 0);
      _heights[row.index] = row.height;
      if (first == null || row.index < first.index) first = row;
      if (last == null || row.index > last.index) last = row;
    }
    if (first == null || last == null) return;
    final end = last.viewportTop + last.height;
    // Right after a long jump the rows still lie where the reader was.
    if (first.viewportTop > viewport || end < 0) return;
    final usual = _sum / _heights.length;
    final above = math.max<double>(0, -first.viewportTop) + first.index * usual;
    final below =
        math.max<double>(0, end - viewport) +
        (totalRows - 1 - last.index) * usual;
    final place = below < 1
        ? 1.0
        : above < 1
        ? 0.0
        : above / (above + below);
    final moved = offset - (_offset ?? offset);
    _offset = offset;
    final fraction = _fraction;
    if (_resting || fraction == null) {
      _resting = false;
      _fraction = place;
      _length = viewport / (above + viewport + below);
    } else if (moved < 0) {
      _fraction = above < 1 ? 0 : fraction * above / (above - moved);
    } else if (moved > 0) {
      _fraction = below < 1 ? 1 : 1 - (1 - fraction) * below / (below + moved);
    } else if (fraction == 0 && above > viewport) {
      // An older page arrived above a reader who had reached the first row.
      _fraction = place;
    }
  }
}
