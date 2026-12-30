import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/session_detail_controller_test_harness.dart';

void main() {
  const key = SessionDetailKey(tool: 'claude', sessionId: 'session-1');

  MessageWireEvent delta(int seq, [String type = 'model-output']) =>
      MessageWireEvent(
        seq: seq,
        message: AgentMessage.fromJson({
          'type': type,
          'key': 'stream',
          'delta': '$seq',
        }),
      );

  for (final type in ['model-output', 'thinking']) {
    testWidgets(
      '$type saves have a fixed deadline that a finished row shares',
      (tester) async {
        final connection = FakeSessionDetailConnection();
        final repository = RecordingSessionTranscriptRepository();
        final container = buildControllerContainer(
          key,
          connection,
          FakeControllerAttachmentPicker(),
          transcriptRepository: repository,
        );
        try {
          keepSessionDetailAlive(container, key);
          final controller = container.read(
            sessionDetailControllerProvider(key).notifier,
          );
          await controller.attach();
          connection.emitEvent(delta(1, type));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 400));
          connection.emitEvent(delta(2, type));
          await tester.pump();
          expect(repository.upserts, isEmpty);
          await tester.pump(const Duration(milliseconds: 100));
          expect(repository.upserts.single.messages.single.raw['text'], '12');

          connection.emitEvent(delta(3, type));
          await tester.pump();
          expect(repository.upserts, hasLength(1));
          connection.emitEvent(
            MessageWireEvent(
              seq: 4,
              message: AgentMessage.fromJson({
                'type': type,
                'key': 'stream',
                if (type == 'model-output') 'final': true else 'text': '123',
              }),
            ),
          );
          await tester.pump();
          expect(repository.upserts, hasLength(1));
          await tester.pump(const Duration(milliseconds: 500));
          expect(repository.upserts, hasLength(2));
          expect(repository.stored!.messages.single.raw['text'], '123');
          if (type == 'model-output') {
            expect(repository.stored!.messages.single.modelOutputFinal, isTrue);
          }
          await tester.pump(const Duration(milliseconds: 500));
          expect(repository.upserts, hasLength(2));
        } finally {
          container.dispose();
        }
      },
    );
  }

  testWidgets('tool rows share one save, and the end of a turn saves at once', (
    tester,
  ) async {
    SessionWireEvent session(String status) => SessionWireEvent(
      info: SessionInfo.fromJson({
        'id': key.sessionId,
        'tool': key.tool,
        'title': 'Tools',
        'status': status,
        'attachMode': 'observe',
      }),
    );
    final connection = FakeSessionDetailConnection();
    final repository = RecordingSessionTranscriptRepository();
    final container = buildControllerContainer(
      key,
      connection,
      FakeControllerAttachmentPicker(),
      transcriptRepository: repository,
    );
    try {
      keepSessionDetailAlive(container, key);
      await container
          .read(sessionDetailControllerProvider(key).notifier)
          .attach();
      connection.emitEvent(session('working'));
      await tester.pump();

      var seq = 0;
      Future<void> tools(int from, int to) async {
        for (var i = from; i < to; i++) {
          for (final type in ['tool-call', 'tool-result']) {
            connection.emitEvent(
              MessageWireEvent(
                seq: ++seq,
                message: AgentMessage.fromJson({
                  'type': type,
                  'key': '$type-$i',
                  'callId': 'call-$i',
                }),
              ),
            );
          }
          await tester.pump(const Duration(milliseconds: 20));
        }
      }

      await tools(0, 24);
      expect(repository.upserts, isEmpty);
      await tester.pump(const Duration(milliseconds: 20));
      expect(repository.upserts, hasLength(1));
      expect(repository.stored!.messages.last.raw['callId'], 'call-23');

      await tools(24, 30);
      expect(repository.upserts, hasLength(1));
      connection.emitEvent(session('idle'));
      await tester.pump();
      expect(repository.upserts, hasLength(2));
      expect(repository.stored!.messages.last.raw['callId'], 'call-29');
      await tester.pump(const Duration(milliseconds: 500));
      expect(repository.upserts, hasLength(2));
    } finally {
      container.dispose();
      // The list of open sessions, read for the session's state, closes its
      // database query on a timer.
      await tester.pump(Duration.zero);
    }
  });

  for (final clear in [false, true]) {
    testWidgets(
      'disposal flushes only admitted streaming data (clear $clear)',
      (tester) async {
        final connection = FakeSessionDetailConnection();
        final repository = RecordingSessionTranscriptRepository();
        final container = buildControllerContainer(
          key,
          connection,
          FakeControllerAttachmentPicker(),
          transcriptRepository: repository,
        );
        final fence = container.read(sessionCacheWriteFenceProvider);
        repository.writeFence = fence;
        keepSessionDetailAlive(container, key);
        try {
          await container
              .read(sessionDetailControllerProvider(key).notifier)
              .attach();
          connection.emitEvent(delta(1));
          await tester.pump();
          expect(repository.upserts, isEmpty);
          if (clear) await fence.clearAll(() async {});
        } finally {
          container.dispose();
        }
        await tester.pump();
        expect(repository.upserts, hasLength(clear ? 0 : 1));
        await tester.pump(const Duration(seconds: 1));
        expect(repository.upserts, hasLength(clear ? 0 : 1));
      },
    );
  }

  test('clear invalidates a controller-pending transcript snapshot', () async {
    final connection = FakeSessionDetailConnection();
    final repository = RecordingSessionTranscriptRepository();
    final container = buildControllerContainer(
      key,
      connection,
      FakeControllerAttachmentPicker(),
      transcriptRepository: repository,
    );
    addTearDown(container.dispose);
    final gate = Completer<void>();
    final fence = container.read(sessionCacheWriteFenceProvider);
    repository
      ..writeFence = fence
      ..pendingUpsert = gate;
    keepSessionDetailAlive(container, key);
    await container
        .read(sessionDetailControllerProvider(key).notifier)
        .attach();

    // Commit A is inside the shared repository fence and held open.
    connection.emitEvent(
      HistoryWireEvent(
        messages: [
          AgentMessage.fromJson(const {
            'type': 'model-output',
            'key': 'answer-a',
            'text': 'held A',
          }),
        ],
        cursor: 'cursor-a',
      ),
    );
    await Future<void>.delayed(Duration.zero);
    expect(repository.upserts, hasLength(1));

    // B is in the controller's coalescing slot, not repository.upsert.
    connection.emitEvent(
      HistoryWireEvent(
        messages: [
          AgentMessage.fromJson(const {
            'type': 'model-output',
            'key': 'answer-b',
            'text': 'pending B',
          }),
        ],
        cursor: 'cursor-b',
        attachTicket: 'ticket-b',
      ),
    );
    await Future<void>.delayed(Duration.zero);
    expect(repository.upserts, hasLength(1));

    final clearing = fence.clearTranscript(
      brokerSourceKey: fakeControllerBrokerScope(),
      tool: key.tool,
      sessionId: key.sessionId,
      operation: () async => repository.stored = null,
    );
    gate.complete();
    await clearing;
    await drainSessionDetailMicrotasks();

    expect(
      repository.upserts,
      hasLength(1),
      reason: 'pre-clear pending B must never enter the repository',
    );
    expect(
      repository.stored,
      isNull,
      reason: 'A must drain before the clear deletes its committed row',
    );
    expect(connection.sendAckCount, 0);
    expect(connection.sendNackCount, 0);

    // A genuinely later event may rebuild the bounded current snapshot.
    repository.pendingUpsert = null;
    connection.emitEvent(
      HistoryWireEvent(
        messages: [
          AgentMessage.fromJson(const {
            'type': 'model-output',
            'key': 'answer-c',
            'text': 'post-clear C',
          }),
        ],
        cursor: 'cursor-c',
      ),
    );
    await drainSessionDetailMicrotasks();

    expect(repository.upserts, hasLength(2));
    expect(repository.stored!.messages.last.raw['text'], 'post-clear C');
    expect(
      connection.sendAckCount,
      0,
      reason: 'the invalidated ticket remains available for reissue',
    );
    expect(connection.sendNackCount, 0);
  });
}
