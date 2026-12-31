// When the transcript asks for history pages: the prefetch policy (see
// `transcript_prefetch.dart`) driven through the real session page, over a
// broker fake that pages a long mixed history.
import 'dart:math' as math;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/session_detail_page_test_harness.dart';
import '../support/transcript_scroll_fixture.dart';

Finder get _transcript => find.byKey(const Key('session-detail-chat-scroll'));

ScrollPosition _position(WidgetTester tester) {
  final scrollable = tester.widget<Scrollable>(
    find.descendant(of: _transcript, matching: find.byType(Scrollable)).first,
  );
  return scrollable.controller!.position;
}

/// A one-line row, so a page of a few of them is shorter than a viewport.
AgentMessage _shortRow(int index) => AgentMessage.fromJson({
  'type': 'user-message',
  'key': 'short-$index',
  'text': 'Short row $index.',
});

Future<FixturePagingBroker> _open(
  WidgetTester tester, {
  int total = 3000,
  Duration latency = Duration.zero,
  int? pageRows,
  bool shortRows = false,
}) async {
  useRoomyTestViewport(tester);
  final broker =
      FixturePagingBroker(total: total, row: shortRows ? _shortRow : null)
        ..latency = latency
        ..pageRows = pageRows;
  await tester.pumpWidget(
    buildSessionDetailTestPage(events: const [], connection: broker),
  );
  await tester.pumpAndSettle();
  return broker;
}

/// The window the real controller holds.
TranscriptHistoryWindow _window(WidgetTester tester) =>
    ProviderScope.containerOf(tester.element(_transcript))
        .read(
          sessionDetailControllerProvider(
            const SessionDetailKey(tool: 'claude', sessionId: 'session-1'),
          ),
        )
        .transcriptWindow;

Future<void> _pumpFor(WidgetTester tester, Duration duration) async {
  const frame = Duration(milliseconds: 16);
  for (var t = Duration.zero; t < duration; t += frame) {
    await tester.pump(frame);
  }
}

/// Jumps to the start of what is loaded, until the estimate there holds.
Future<void> _jumpToStart(WidgetTester tester) async {
  final position = _position(tester);
  for (var attempt = 0; attempt < 20; attempt++) {
    final start = position.minScrollExtent;
    position.jumpTo(start);
    await tester.pump();
    if (position.minScrollExtent == start && position.pixels == start) return;
  }
  fail('the start of the transcript never settled');
}

/// Puts the reader [viewports] below the start of what is loaded, without
/// moving them (a jump is not the reader's movement).
Future<void> _placeBelowStart(WidgetTester tester, double viewports) async {
  await _jumpToStart(tester);
  final position = _position(tester);
  position.jumpTo(
    position.minScrollExtent + position.viewportDimension * viewports,
  );
  await tester.pump();
}

Future<void> _wheel(WidgetTester tester, double dy) async {
  await tester.sendEventToBinding(
    PointerScrollEvent(
      position: tester.getCenter(_transcript),
      scrollDelta: Offset(0, dy),
    ),
  );
  await tester.pump();
}

double _distanceToStart(WidgetTester tester) {
  final position = _position(tester);
  return position.pixels - position.minScrollExtent;
}

void main() {
  tearDown(() => debugTranscriptPrefetchPolicy = null);

  testWidgets('a fling asks for the page from as far as its speed carries '
      'it while the page is on its way', (tester) async {
    final broker = await _open(
      tester,
      latency: const Duration(milliseconds: 250),
    );
    final viewport = _position(tester).viewportDimension;
    // Beyond the longest prefetch distance, so the drag that throws the
    // fling asks for nothing; the fling carries the reader toward the start.
    await _placeBelowStart(tester, 4);
    await tester.flingFrom(
      tester.getCenter(_transcript),
      const Offset(0, 200),
      6000,
    );
    double? askedAt;
    for (var frame = 0; frame < 120 && askedAt == null; frame++) {
      final before = _distanceToStart(tester);
      await tester.pump(const Duration(milliseconds: 16));
      if (broker.older.isNotEmpty) askedAt = before;
    }
    expect(askedAt, isNotNull);
    expect(
      askedAt,
      greaterThan(viewport * 1.5),
      reason: 'at fling speed the page is asked for well before the start',
    );
    await _pumpFor(tester, const Duration(seconds: 2));
  });

  testWidgets('once the reader stops, short pages land only until there is a '
      'screen to read', (tester) async {
    // A page of three rows is a fraction of a screen, as a page whose calls
    // fold into a line is.
    final broker = await _open(
      tester,
      latency: const Duration(milliseconds: 500),
      pageRows: 3,
      shortRows: true,
    );
    final policy = debugTranscriptPrefetch!.policy;
    await _placeBelowStart(tester, 0.3);
    await _wheel(tester, -40);
    await _pumpFor(tester, const Duration(seconds: 6));
    final asked = broker.older.length;
    expect(asked, inInclusiveRange(2, 1 + policy.shortPages));
    expect(
      _distanceToStart(tester),
      greaterThan(_position(tester).viewportDimension * 0.9),
    );
    await _pumpFor(tester, const Duration(seconds: 3));
    expect(
      broker.older,
      hasLength(asked),
      reason: 'a still reader is not paged on and on',
    );

    await _placeBelowStart(tester, 0.3);
    await _wheel(tester, -40);
    await _pumpFor(tester, const Duration(seconds: 1));
    expect(
      broker.older.length,
      greaterThan(asked),
      reason: 'moving again asks again',
    );
    // What was asked for lands before the test ends.
    await _pumpFor(tester, const Duration(seconds: 5));
  });

  testWidgets('a long fast fling asks for a bounded number of pages', (
    tester,
  ) async {
    final broker = await _open(tester, pageRows: 2, shortRows: true);
    await _placeBelowStart(tester, 1.4);
    final gesture = await tester.createGesture();
    await gesture.down(tester.getCenter(_transcript));
    var time = Duration.zero;
    for (var sample = 0; sample < 6; sample++) {
      time += const Duration(milliseconds: 8);
      await gesture.moveBy(const Offset(0, 60), timeStamp: time);
    }
    final atLift = broker.older.length;
    await gesture.up(timeStamp: time);
    await _pumpFor(tester, const Duration(seconds: 4));
    final policy = debugTranscriptPrefetch!.policy;
    final afterLift = broker.older.length - atLift;
    expect(
      afterLift,
      inInclusiveRange(policy.flingPages, policy.shortPages),
      reason: 'pages this short follow each other, up to a limit',
    );
    await _pumpFor(tester, const Duration(seconds: 2));
    expect(broker.older.length - atLift, afterLift);
  });

  testWidgets('a newer page into a released range that brings nothing and '
      'ends where it was asked from adds nothing, and is asked for again only '
      'after the backoff', (tester) async {
    final broker = await _open(tester);
    // Read back until the budget releases rows between the reader and the
    // newest ones.
    for (var page = 0; page < 12 && _window(tester).gaps.isEmpty; page++) {
      await _placeBelowStart(tester, 0.5);
      await _wheel(tester, -40);
      await _pumpFor(tester, const Duration(milliseconds: 600));
    }
    final gap = _window(tester).gaps.first;
    expect(gap.forwardCursor, isNotNull);
    broker.stallNext = 1000;
    final asked = broker.requests.length;
    final pages = _window(tester).pages.length;
    // Down to the range, without earning intent, until it sits in the lower
    // half of the viewport.
    final position = _position(tester);
    final rect = tester.getRect(_transcript);
    for (var step = 0; step < 400; step++) {
      final row = find.byKey(Key(gap.id));
      if (row.evaluate().isNotEmpty) {
        final top = tester.getTopLeft(row).dy;
        if (top > rect.center.dy && top < rect.bottom - 8) break;
      }
      position.jumpTo(position.pixels + position.viewportDimension / 4);
      await tester.pump();
    }
    await _wheel(tester, 40);
    await tester.pump();
    expect(broker.requests, hasLength(asked + 1));
    expect(broker.requests.last.newer, isTrue);
    expect(broker.requests.last.cursor, gap.forwardCursor);
    await _pumpFor(tester, const Duration(seconds: 20));
    final retries = debugTranscriptPrefetch!.policy.retryLimit;
    expect(broker.requests, hasLength(asked + 1 + retries));
    expect(
      broker.requests.skip(asked).map((request) => request.cursor).toSet(),
      {gap.forwardCursor},
    );
    expect(_window(tester).pages, hasLength(pages));
    expect(_window(tester).gaps.first.forwardCursor, gap.forwardCursor);
    await _pumpFor(tester, const Duration(seconds: 10));
    expect(broker.requests, hasLength(asked + 1 + retries));
  });

  testWidgets('a transcript replacement forgets what failed before it', (
    tester,
  ) async {
    final broker = await _open(tester)
      ..failNext = 1
      ..failureCode = 'BAD_PARAM';
    await _placeBelowStart(tester, 0.5);
    await _wheel(tester, -40);
    await _pumpFor(tester, const Duration(seconds: 1));
    expect(broker.requests, hasLength(1));

    // The same rows and positions again, as a replacement: the same boundary
    // the reader is at, in a new generation.
    broker.emitEvent(
      HistoryWireEvent(
        messages: fixtureRows(2900, 3000),
        reset: true,
        cursor: 'r3000',
        olderCursor: 'b2900',
        hasEarlier: true,
        endCursor: 'b3000',
        newerHistory: true,
      ),
    );
    await tester.pumpAndSettle();
    await _placeBelowStart(tester, 0.5);
    await _wheel(tester, -40);
    await _pumpFor(tester, const Duration(milliseconds: 300));
    expect(broker.requests, hasLength(2));
    expect(broker.requests.last.cursor, 'b2900');
  });

  testWidgets('turning around at the start does not trade pages back and '
      'forth', (tester) async {
    // Tiny pages: the window releases rows just below the reader as pages
    // land above, so a released range is always close behind them.
    final broker = await _open(tester, pageRows: 3, shortRows: true);
    await _placeBelowStart(tester, 0.2);
    for (var tick = 0; tick < 40; tick++) {
      await _wheel(tester, -60);
      await _pumpFor(tester, const Duration(milliseconds: 48));
    }
    await _pumpFor(tester, const Duration(seconds: 1));
    final before = broker.requests.length;
    // Small strokes the other way and back, each under half a viewport.
    final viewport = _position(tester).viewportDimension;
    final stroke = viewport * 0.3;
    for (var turn = 0; turn < 8; turn++) {
      final down = turn.isEven;
      for (var tick = 0; tick < 3; tick++) {
        await _wheel(tester, (down ? stroke : -stroke) / 3);
        await _pumpFor(tester, const Duration(milliseconds: 32));
      }
    }
    await _pumpFor(tester, const Duration(seconds: 1));
    var reversals = 0;
    final after = broker.requests.sublist(math.max(0, before - 1));
    for (var i = 1; i < after.length; i++) {
      if (after[i].newer != after[i - 1].newer) reversals += 1;
    }
    expect(
      reversals,
      lessThanOrEqualTo(1),
      reason: 'strokes shorter than the reversal distance never alternate',
    );
  });
}
