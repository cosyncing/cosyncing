import 'dart:math' as math;

import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_progress.dart';
import 'package:flutter_test/flutter_test.dart';

/// A synthetic list of 520 rows of very different heights. As in the app, the
/// bar only ever sees the rows around the viewport.
void main() {
  const viewport = 800.0;
  const cacheExtent = 250.0;
  const cycle = [56.0, 640.0, 88.0, 1240.0, 36.0, 220.0, 24.0, 480.0];
  final rows = [for (var i = 0; i < 520; i++) cycle[i % cycle.length]];

  double end(List<double> heights) =>
      heights.fold<double>(0, (sum, height) => sum + height) - viewport;

  /// Reads at [offset]. [travelled] is the reader's own movement when it is not
  /// the same, as after rows arrived above.
  double read(
    TranscriptReadingBar bar,
    List<double> heights,
    double offset, {
    double? travelled,
  }) {
    var top = 0.0;
    final mounted = <TranscriptRowGeometry>[];
    for (final (index, height) in heights.indexed) {
      if (top + height >= offset - cacheExtent &&
          top <= offset + viewport + cacheExtent) {
        mounted.add(
          TranscriptRowGeometry(
            index: index,
            viewportTop: top - offset,
            height: height,
          ),
        );
      }
      top += height;
    }
    bar.update(
      rows: mounted,
      totalRows: heights.length,
      viewport: viewport,
      offset: travelled ?? offset,
    );
    return bar.fraction!;
  }

  test('equal scrolling moves the thumb equally, in both directions, and an '
      'end is reached only with the reader', () {
    final bar = TranscriptReadingBar();
    // The first readings know only a few heights, as in the app.
    var last = read(bar, rows, end(rows));
    expect(last, 1);
    final length = bar.length;
    const step = 97.0;
    final even = step / end(rows);
    for (final up in [true, false]) {
      for (var moved = step; moved < end(rows); moved += step) {
        final place = read(bar, rows, up ? end(rows) - moved : moved);
        final part = (up ? last - place : place - last) / even;
        // Until every kind of row was seen, the rest is a rougher guess.
        final reason = 'after $moved going ${up ? 'up' : 'down'}';
        if (!up || moved > 4 * viewport) {
          expect(part, inInclusiveRange(.55, 1.8), reason: reason);
        }
        expect(place, inExclusiveRange(0, 1), reason: reason);
        last = place;
      }
      last = read(bar, rows, up ? 0 : end(rows));
      expect(last, up ? 0 : 1);
    }
    expect(bar.length, length);
  });

  test('what arrives or unfolds does not move the thumb while it is shown', () {
    final bar = TranscriptReadingBar();
    final middle = end(rows) / 2;
    final place = read(bar, rows, middle);
    final longer = [...rows, for (var i = 0; i < 80; i++) 200.0];
    expect(read(bar, longer, middle), place);
    final unfolded = [...rows]..[2] += 600;
    expect(read(bar, unfolded, middle + 600, travelled: middle), place);

    // Out of sight it takes the true place.
    bar.rest();
    expect(read(bar, longer, middle), lessThan(place - .02));
    expect(bar.length, lessThan(viewport / end(rows)));
  });

  test('a page that arrives above the first row takes the thumb off the end, '
      'and one below a reader at the last row waits', () {
    final bar = TranscriptReadingBar();
    expect(read(bar, rows, 0), 0);
    final older = [for (var i = 0; i < 100; i++) 300.0, ...rows];
    final place = read(bar, older, 30000, travelled: 0);
    expect(place, closeTo(30000 / end(older), .08));

    final tail = TranscriptReadingBar();
    expect(read(tail, rows, end(rows)), 1);
    expect(read(tail, [...rows, 900], end(rows)), 1);
    expect(read(tail, [...rows, 900], end(rows) - 50), lessThan(1));
  });

  test(
    'a reading before the rows of a long jump are laid out is no reading',
    () {
      final bar = TranscriptReadingBar();
      final place = read(bar, rows, 5000);
      bar.update(
        rows: const [
          TranscriptRowGeometry(index: 9, viewportTop: -9000, height: 640),
        ],
        totalRows: rows.length,
        viewport: viewport,
        offset: 14000,
      );
      expect(bar.fraction, place);
      final far = read(bar, rows, 14000);
      expect(far, closeTo(14000 / end(rows), .06));
      expect(math.max(place, far), far);
    },
  );
}
