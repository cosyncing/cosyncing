// Behavior files retain a common import set to keep split diffs mechanical.
// ignore_for_file: unused_import, unnecessary_import

import 'dart:async';

import 'package:broker_client/broker_client.dart';
import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_feed_runtime.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_conversation_turns.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_display.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_display_mode.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/session_detail_controller_test_harness.dart';

/// C1R regression coverage: a locally accepted prompt keeps ONE stable
/// display identity and ONE stable logical position while its native
/// user-message echo is delayed, and converges to exactly one canonical row.
void main() {
  late FakeSessionDetailConnection fakeConnection;
  late RecordingSessionOutboxRepository fakeOutboxRepository;
  late RecordingSessionTranscriptRepository fakeTranscriptRepository;
  late ProviderContainer container;

  setUp(() {
    fakeConnection = FakeSessionDetailConnection();
    fakeOutboxRepository = RecordingSessionOutboxRepository();
    fakeTranscriptRepository = RecordingSessionTranscriptRepository();
    container = ProviderContainer(
      overrides: [
        ...dr1DurableDraftTestOverrides(),
        activeBrokerProfileProvider.overrideWith(
          (ref) => fakeControllerBrokerProfile(),
        ),
        brokerClientProvider.overrideWith(
          (ref) async => FakeControllerBrokerClient(),
        ),
        sessionNotificationLifecycleMonitorProvider.overrideWithValue(
          StubBrokerAppLifecycleMonitor(
            currentState: BrokerAppLifecycleState.paused,
          ),
        ),
        sessionNotificationSinkProvider.overrideWithValue(
          CollectingNotificationSink(),
        ),
        sessionDetailConnectionFactoryProvider.overrideWithValue(
          ({required resolver, required sessionId, required tool}) {
            fakeConnection
              ..sessionId = sessionId
              ..tool = tool;
            return fakeConnection;
          },
        ),
        sessionArtifactFileServiceProvider.overrideWithValue(
          FakeControllerArtifactFileService(),
        ),
        sessionAttachmentPickerProvider.overrideWithValue(
          FakeControllerAttachmentPicker(),
        ),
        sessionArtifactTransferRepositoryProvider.overrideWithValue(
          InMemorySessionArtifactTransferRepository(),
        ),
        sessionOutboxRepositoryProvider.overrideWithValue(
          fakeOutboxRepository,
        ),
        sessionTranscriptRepositoryProvider.overrideWithValue(
          fakeTranscriptRepository,
        ),
        sessionDriveIntentStoreProvider.overrideWithValue(
          InMemoryControllerDriveIntentStore(),
        ),
        sessionListRepositoryProvider.overrideWith(
          (ref) async => InMemorySessionListRepository(),
        ),
        sessionListControllerProvider.overrideWith(
          StubSessionListController.new,
        ),
      ],
    );
  });

  tearDown(() {
    container.dispose();
  });

  var key = const SessionDetailKey(tool: 'codex', sessionId: 'session-c1r');

  SessionDetailState read() =>
      container.read(sessionDetailControllerProvider(key));

  Future<SessionDetailController> attach() async {
    keepSessionDetailAlive(container, key);
    final controller = container.read(
      sessionDetailControllerProvider(key).notifier,
    );
    await controller.attach();
    return controller;
  }

  AgentMessage message(Map<String, dynamic> json) =>
      AgentMessage.fromJson(json);

  void emitMessage(Map<String, dynamic> json, {int seq = 0}) {
    fakeConnection.emitEvent(
      MessageWireEvent(seq: seq, message: message(json)),
    );
  }

  /// One projected transcript frame: `type:key[:queued]` per row, so a trace
  /// asserts order AND identity, not just final contents.
  List<String> projectedRows() {
    String describe(AgentMessage m) {
      final identity = m.raw['clientKey'] ?? m.raw['key'] ?? m.id ?? '?';
      final queued = m.userMessageQueued ? ':queued' : '';
      return '${m.type.wireValue}:$identity$queued';
    }

    return [for (final m in read().transcriptMessageEvents) describe(m)];
  }

  List<String> turnKeys() => [
    for (final turn in buildConversationTurns(
      messages: read().transcriptMessageEvents,
      mode: ToolDisplayMode.responsive,
    ))
      turn.turnKey,
  ];

  const seedHistory = HistoryWireEvent(reset: true, messages: []);

  Future<void> seedEarlierTurn() async {
    fakeConnection.emitEvent(
      HistoryWireEvent(
        reset: true,
        messages: [
          message(const {
            'type': 'user-message',
            'key': 'u0',
            'text': 'earlier ask',
          }),
          message(const {
            'type': 'model-output',
            'key': 'm0',
            'text': 'earlier answer',
            'final': true,
          }),
        ],
      ),
    );
    await Future<void>.delayed(Duration.zero);
  }

  group('turn boundaries during delivery', () {
    setUp(() {
      key = const SessionDetailKey(tool: 'claude', sessionId: 'session-c1r');
    });

    tearDown(() {
      key = const SessionDetailKey(tool: 'codex', sessionId: 'session-c1r');
    });

    const first = {'type': 'user-message', 'key': 'first', 'text': 'retry'};
    const run = {
      'type': 'run-summary',
      'key': 'run-a',
      'userMessageKey': 'first',
      'turnId': 'a',
    };
    const running = {...run, 'status': 'running'};
    const failed = {
      ...run,
      'status': 'error',
      'totalRuntimeMs': 9000,
      'completedAt': 10000,
    };
    const live = {
      'type': 'run-summary',
      'key': 'live-run',
      'turnId': 'live',
    };
    const liveRunning = {...live, 'status': 'running'};
    const liveFailure = {...live, 'status': 'error'};
    const error = {'type': 'error', 'message': 'Connection dropped'};
    const retry = {
      'type': 'user-message',
      'text': 'retry',
      'key': 'second',
      'turnId': 'b',
    };
    const answer = {
      'type': 'model-output',
      'key': 'response',
      'text': 'Next answer',
      'final': true,
    };

    Future<void> history(
      List<Map<String, dynamic>> rows, {
      bool reset = true,
      String? endCursor,
    }) async {
      fakeConnection.emitEvent(
        HistoryWireEvent(
          reset: reset,
          endCursor: endCursor,
          messages: [for (final row in rows) message(row)],
        ),
      );
      await Future<void>.delayed(Duration.zero);
    }

    void expectTurns({bool answered = false}) {
      for (final mode in [
        ToolDisplayMode.responsive,
        ToolDisplayMode.finalMessagesOnly,
      ]) {
        final turns = read()
            .transcriptConversationSegments(mode)
            .expand((segment) => segment.turns)
            .toList();
        expect(turns, hasLength(2));
        expect(turns.first.userMessage?.userMessageKey, 'first');
        expect(turns.first.runSummary?.totalRuntimeMs, 9000);
        expect(
          turns.first.content.whereType<MessageTranscriptDisplayEntry>().map(
            (entry) => entry.message.type,
          ),
          [AgentMessageType.error],
        );
        expect(turns.last.userMessage?.raw['text'], 'retry');
        expect(turns.last.runSummary, isNull);
        expect(turns.last.modelText, answered ? 'Next answer' : isEmpty);
        expect(turns.last.content, hasLength(answered ? 1 : 0));
      }
    }

    for (final keyed in [false, true]) {
      test(
        'retry follows a failed turn from send to replay (keyed $keyed)',
        () async {
          final controller = await attach();
          final failure = {...error, if (keyed) 'key': 'failure'};
          await history([first, running, failure]);
          emitMessage(failed);
          await Future<void>.delayed(Duration.zero);
          await controller.sendPrompt('retry');
          expectTurns();
          final id = fakeConnection.lastPromptClientMessageId!;
          emitMessage(first);
          await Future<void>.delayed(Duration.zero);
          expect(read().optimisticPrompts.single.isDelivered, isFalse);
          expectTurns();
          await history([first, running, failure, failed], reset: false);
          expectTurns();
          expect(read().optimisticPrompts.single.isDelivered, isFalse);
          await history([first, running, failure]);
          emitMessage(failed);
          await Future<void>.delayed(Duration.zero);
          expectTurns();
          expect(read().optimisticPrompts.single.isDelivered, isFalse);
          emitMessage(retry);
          emitMessage(answer);
          await Future<void>.delayed(Duration.zero);
          expectTurns(answered: true);
          expect(read().optimisticPrompts, isEmpty);
          expect(projectedRows(), contains('user-message:$id'));
          await history([first, running, failure, failed, retry, answer]);
          expectTurns(answered: true);
        },
      );
    }

    test('each finish time stays above the next question', () async {
      final controller = await attach();
      await history([
        {'type': 'user-message', 'key': 'opening', 'text': 'Earlier'},
        {
          'type': 'run-summary',
          'key': 'previous',
          'userMessageKey': 'opening',
          'status': 'done',
          'completedAt': 500,
        },
        first,
        running,
        error,
      ]);
      emitMessage(failed);
      await Future<void>.delayed(Duration.zero);
      await controller.sendPrompt('a different question');
      final turns = read()
          .transcriptConversationSegments(ToolDisplayMode.responsive)
          .expand((segment) => segment.turns)
          .toList();
      expect(turns.map((turn) => turn.userMessage?.raw['text']), [
        'Earlier',
        'retry',
        'a different question',
      ]);
      expect(turns.map((turn) => turn.runSummary?.completedAt), [
        500,
        10000,
        null,
      ]);
      expect(turns[1].content, hasLength(1));
      expect(turns.last.content, isEmpty);
    });

    test(
      'identical keyless rows keep their side of an unconfirmed send',
      () async {
        final controller = await attach();
        await history([error, error]);
        await controller.sendPrompt('retry');
        final id = fakeConnection.lastPromptClientMessageId!;
        emitMessage(error);
        emitMessage(retry);
        await Future<void>.delayed(Duration.zero);
        expect(projectedRows(), [
          'error:?',
          'error:?',
          'user-message:$id',
          'error:?',
        ]);
      },
    );

    test('unstamped retry survives replay without the live error', () async {
      final controller = await attach();
      await history([first, running]);
      emitMessage(error);
      emitMessage(failed);
      await Future<void>.delayed(Duration.zero);
      await controller.sendPrompt('retry');
      final id = fakeConnection.lastPromptClientMessageId!;
      await history([first, failed, retry, answer]);
      expect(read().optimisticPrompts, isEmpty);
      expect(projectedRows(), [
        'user-message:first',
        'run-summary:run-a',
        'user-message:$id',
        'model-output:response',
      ]);
    });

    for (final early in [false, true]) {
      test('a live queue survives the native replay (early $early)', () async {
        await attach();
        await history([first, liveRunning]);
        emitMessage({...retry, 'queued': true});
        if (early) emitMessage(retry);
        await Future<void>.delayed(Duration.zero);
        await history([
          first,
          running,
          {...retry, if (!early) 'queued': true},
        ]);
        expect(read().optimisticPrompts.single.isDelivered, early);
        emitMessage(error);
        emitMessage(failed);
        await Future<void>.delayed(Duration.zero);
        if (!early) emitMessage(retry);
        emitMessage(answer);
        await Future<void>.delayed(Duration.zero);
        expectTurns(answered: true);
      });
    }

    for (final reset in [false, true]) {
      test(
        'a run finished offline cannot claim the retry (reset $reset)',
        () async {
          final controller = await attach();
          await history([first, liveRunning]);
          fakeConnection.emitSessionControl(
            const {
              'drive': {'state': 'driving', 'supported': true},
              'terminalSync': {
                'supported': false,
                'syncAvailable': false,
                'active': false,
              },
            },
            status: 'working',
          );
          await Future<void>.delayed(Duration.zero);
          await controller.sendPrompt('retry');
          final id = fakeConnection.lastPromptClientMessageId!;
          expect(read().optimisticPrompts.single.awaitingTurnEnd, isTrue);
          await history([first, error, failed], reset: reset);
          expect(read().optimisticPrompts.single.awaitingTurnEnd, isFalse);

          const next = {
            'type': 'run-summary',
            'key': 'live-next',
            'turnId': 'next',
          };
          emitMessage({...next, 'status': 'running'});
          emitMessage({...retry, 'clientKey': id});
          emitMessage(answer);
          emitMessage({...next, 'status': 'done'});
          await Future<void>.delayed(Duration.zero);
          expectTurns(answered: true);
          expect(read().optimisticPrompts, isEmpty);
        },
      );
    }

    test('a background terminal cannot release a foreground queue', () async {
      await attach();
      await history([first, liveRunning]);
      emitMessage({...retry, 'queued': true});
      await history([
        {
          'type': 'run-summary',
          'key': 'background',
          'origin': 'background',
          'status': 'done',
        },
      ], reset: false);
      expect(read().optimisticPrompts.single.awaitingTurnEnd, isTrue);
      emitMessage(error);
      emitMessage(liveFailure);
      emitMessage(retry);
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows().where((r) => !r.startsWith('run-summary:')), [
        'user-message:first',
        'error:?',
        'user-message:second',
      ]);
    });

    test('live terminal closes a run seen only in history', () async {
      await attach();
      await history([first, running]);
      emitMessage({...retry, 'queued': true});
      emitMessage(error);
      emitMessage(liveFailure);
      await Future<void>.delayed(Duration.zero);
      emitMessage(retry);
      emitMessage(answer);
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows().where((r) => !r.startsWith('run-summary:')), [
        'user-message:first',
        'error:?',
        'user-message:second',
        'model-output:response',
      ]);
    });

    test('a terminal inside a delta advances the queued send', () async {
      await attach();
      await history([first, running]);
      emitMessage({...retry, 'queued': true});
      await Future<void>.delayed(Duration.zero);
      await history([
        first,
        answer,
        {...run, 'status': 'done'},
      ], reset: false);
      Iterable<String> content() =>
          projectedRows().where((row) => !row.startsWith('run-summary:'));
      expect(content(), [
        'user-message:first',
        'model-output:response',
        'user-message:second:queued',
      ]);
      emitMessage(retry);
      await Future<void>.delayed(Duration.zero);
      expect(content(), [
        'user-message:first',
        'model-output:response',
        'user-message:second',
      ]);
    });

    test('two queued releases wait for their respective runs', () async {
      await attach();
      await history([first, running]);
      const third = {'type': 'user-message', 'key': 'third', 'text': 'more'};
      const next = {
        'type': 'run-summary',
        'key': 'run-b',
        'userMessageKey': 'second',
        'turnId': 'b',
      };
      emitMessage({...retry, 'queued': true});
      emitMessage({...third, 'queued': true});
      emitMessage(error);
      emitMessage(failed);
      await Future<void>.delayed(Duration.zero);
      emitMessage(retry);
      emitMessage({...next, 'status': 'running'});
      emitMessage(answer);
      emitMessage({...next, 'status': 'done'});
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows().last, 'user-message:third:queued');
      emitMessage(third);
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows().where((r) => !r.startsWith('run-summary:')), [
        'user-message:first',
        'error:?',
        'user-message:second',
        'model-output:response',
        'user-message:third',
      ]);
    });

    for (final (echoFirst, cursor) in [
      (false, null),
      (true, null),
      (true, 'tail'),
    ]) {
      test(
        'queue waits for its turn (early $echoFirst, cursor $cursor)',
        () async {
          final controller = await attach();
          await history([first, running], endCursor: cursor);
          fakeConnection.emitSessionControl(
            const {
              'drive': {'state': 'driving', 'supported': true},
              'terminalSync': {
                'supported': false,
                'syncAvailable': false,
                'active': false,
              },
            },
            status: 'working',
          );
          await Future<void>.delayed(Duration.zero);
          await controller.sendPrompt('retry');
          final id = fakeConnection.lastPromptClientMessageId!;
          emitMessage({
            'type': 'user-message',
            'text': 'retry',
            'key': 'second',
            'queued': true,
            'clientKey': id,
          });
          await Future<void>.delayed(Duration.zero);
          expect(
            projectedRows().where((r) => r.endsWith(':queued')),
            hasLength(1),
          );
          if (echoFirst) emitMessage(retry);
          emitMessage(error);
          emitMessage(failed);
          emitMessage(answer);
          if (!echoFirst) emitMessage(retry);
          await Future<void>.delayed(Duration.zero);
          expectTurns(answered: true);
          expect(
            projectedRows().where((r) => r == 'user-message:$id'),
            hasLength(1),
          );
          await history(
            [
              first,
              running,
              error,
              failed,
              retry,
              answer,
            ],
            reset: false,
            endCursor: cursor == null ? null : 'next',
          );
          expectTurns(answered: true);
          expect(read().optimisticPrompts, isEmpty);
        },
      );
    }

    test('streaming past a queue does not rescan retained pages', () async {
      final controller = await attach();
      AgentMessage earlier(int i) => message({
        'type': 'model-output',
        'key': 'old-$i',
        'text': 'Earlier output',
      });
      fakeConnection.emitEvent(
        HistoryWireEvent(
          reset: true,
          cursor: 'tail',
          olderCursor: 'before-4',
          hasEarlier: true,
          messages: [
            for (var i = 400; i < 496; i++) earlier(i),
            message(first),
            message(running),
          ],
        ),
      );
      await Future<void>.delayed(Duration.zero);
      for (var page = 3; page >= 0; page--) {
        expect(await controller.loadEarlierHistory(), isTrue);
        fakeConnection.emitEvent(
          HistoryPageWireEvent(
            messages: [for (var i = 0; i < 100; i++) earlier(100 * page + i)],
            cursor: 'before-$page',
            hasMore: page > 0,
            endOfHistory: page == 0,
            clientMessageId: fakeConnection.lastHistoryPageClientMessageId,
          ),
        );
        await Future<void>.delayed(Duration.zero);
      }
      const partial = {'type': 'model-output', 'key': 'partial', 'text': 'A'};
      emitMessage({...retry, 'queued': true});
      emitMessage(partial);
      await Future<void>.delayed(Duration.zero);
      expect(read().transcriptWindow.messageCount, 500);
      expect(read().optimisticPrompts.single.isLocal, isFalse);
      final work = TranscriptHistoryWorkCounter();
      debugTranscriptHistoryWork = work;
      addTearDown(() => debugTranscriptHistoryWork = null);

      Future<void> stream(String outputKey) async {
        final merges = work.windowMerges;
        final scans = work.retirementScans;
        final prompts = read().optimisticPrompts;
        for (var i = 0; i < 200; i++) {
          emitMessage({
            'type': 'model-output',
            'key': outputKey,
            'delta': 'x',
          });
        }
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts, same(prompts));
        expect(work.windowMerges, merges);
        expect(work.retirementScans, scans);
        expect(
          read().transcriptWindow.pages.last.messages.last.modelOutputText,
          endsWith('x' * 200),
        );
      }

      await stream('partial');
      emitMessage(retry);
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.awaitingTurnEnd, isTrue);
      expect(read().optimisticPrompts.single.isDelivered, isTrue);
      emitMessage(running);
      await stream('partial');
      emitMessage(failed);
      emitMessage({'type': 'model-output', 'key': 'next', 'text': 'B'});
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.awaitingTurnEnd, isFalse);
      await stream('next');
      expect(
        projectedRows().skipWhile((row) => row != 'model-output:partial'),
        [
          'model-output:partial',
          'user-message:second',
          'model-output:next',
        ],
      );
      expect(work.retirementScans, greaterThan(0));
      await history([
        first,
        partial,
        failed,
        retry,
        {'type': 'model-output', 'key': 'next', 'text': 'B'},
      ], reset: false);
      expect(read().optimisticPrompts, isEmpty);
    });

    test('growing a reply can evict the anchor without adding a row', () async {
      final controller = await attach();
      final body = 'x' * 450000;
      Map<String, dynamic> output(String key) => {
        'type': 'model-output',
        'key': key,
        'text': body,
      };
      await history([output('anchor')]);
      await controller.sendPrompt('retry');
      emitMessage(output('one'));
      emitMessage(output('two'));
      emitMessage({'type': 'model-output', 'key': 'three', 'text': 'short'});
      emitMessage(retry);
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isTrue);
      expect(read().transcriptWindow.messageCount, 5);
      emitMessage(output('three'));
      await Future<void>.delayed(Duration.zero);
      expect(read().transcriptWindow.messageCount, 4);
      expect(read().optimisticPrompts, isEmpty);
      expect(projectedRows().first, 'model-output:one');
      expect(projectedRows().last, startsWith('user-message:'));
    });

    test(
      'opening a long queue bounds the number of tracked positions',
      () async {
        await attach();
        final rows = [
          first,
          running,
          for (var i = 0; i < 100; i++)
            {
              'type': 'user-message',
              'key': 'q$i',
              'text': 'old',
              'queued': true,
            },
        ];
        for (var replay = 0; replay < 2; replay++) {
          await history(rows);
          expect(
            read().optimisticPrompts,
            hasLength(kMaxDeliveredOptimisticHolders),
          );
          expect(read().optimisticPrompts.last.echoKey, 'user-message:key:q99');
          expect(projectedRows().where((r) => r.endsWith(':queued')), [
            for (var i = 0; i < 100; i++) 'user-message:q$i:queued',
          ]);
        }
        // Dropping the newest queue brings q91 back inside the cap.
        await history(rows.sublist(0, rows.length - 1));
        emitMessage(failed);
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts.first.echoKey, 'user-message:key:q91');
        expect(projectedRows().where((r) => r.endsWith(':queued')), [
          for (var i = 0; i < 99; i++) 'user-message:q$i:queued',
        ]);
      },
    );

    test('another viewer keeps the failure above a released queue', () async {
      await attach();
      await history([first, running]);
      emitMessage({...retry, 'queued': true});
      emitMessage(error);
      emitMessage(failed);
      emitMessage(retry);
      emitMessage(answer);
      await Future<void>.delayed(Duration.zero);
      expectTurns(answered: true);
      expect(projectedRows().last, 'model-output:response');
      expect(
        projectedRows().where((r) => r == 'user-message:second'),
        hasLength(1),
      );
    });

    test(
      'an echo-only delta cannot strand the reply ahead of its prompt',
      () async {
        final controller = await attach();
        await history([first, error, failed]);
        await controller.sendPrompt('retry');
        emitMessage(answer);
        emitMessage(retry);
        await Future<void>.delayed(Duration.zero);
        expectTurns(answered: true);
        await history([retry], reset: false);
        expectTurns(answered: true);
        await history([first, error, failed, answer, retry], reset: false);
        // The frame now vouches for the intervening answer before the retry.
        expect(read().optimisticPrompts, isEmpty);
        expect(projectedRows().last, startsWith('user-message:'));
      },
    );
  });

  group('C1R prompt identity and position', () {
    test(
      'idle send: answer streaming before the echo never overtakes the '
      'prompt, and the delayed echo adopts the same position and identity',
      () async {
        final controller = await attach();
        await seedEarlierTurn();

        await controller.sendPrompt('what next');
        final clientMessageId = fakeConnection.lastPromptClientMessageId!;

        // Frame 1 — accepted locally: one optimistic row after the canonical
        // tail, opening its own turn keyed by the send correlation.
        expect(projectedRows(), [
          'user-message:u0',
          'model-output:m0',
          'user-message:$clientMessageId',
        ]);
        expect(turnKeys(), [
          'turn:user:u0',
          'turn:user-send:$clientMessageId',
        ]);

        // Frame 2 — the answer streams in before the user echo. It cannot
        // move in front of the prompt.
        emitMessage(const {
          'type': 'model-output',
          'key': 'a1',
          'text': 'the answer',
        });
        await Future<void>.delayed(Duration.zero);
        expect(projectedRows(), [
          'user-message:u0',
          'model-output:m0',
          'user-message:$clientMessageId',
          'model-output:a1',
        ]);

        // Frame 3 — the delayed echo arrives AFTER its own answer. Canonical
        // arrival order keeps the echo last…
        emitMessage({
          'type': 'user-message',
          'key': 'native-1',
          'clientKey': clientMessageId,
          'text': 'what next',
        });
        await Future<void>.delayed(Duration.zero);
        expect(
          read().messageEvents.last.userMessageKey,
          'native-1',
          reason: 'the canonical event list is never reordered',
        );
        // …but the DISPLAYED row is the canonical echo at the prompt's stable
        // boundary, still in front of its answer, same turn identity.
        expect(projectedRows(), [
          'user-message:u0',
          'model-output:m0',
          'user-message:$clientMessageId',
          'model-output:a1',
        ]);
        final userRows = read().transcriptMessageEvents
            .where((m) => m.type == AgentMessageType.userMessage)
            .toList();
        expect(userRows, hasLength(2));
        expect(userRows.last.userMessageKey, 'native-1');
        expect(userRows.last.userMessageClientKey, clientMessageId);
        expect(turnKeys(), [
          'turn:user:u0',
          'turn:user-send:$clientMessageId',
        ]);
        expect(read().optimisticPrompts.single.isDelivered, isTrue);
      },
    );

    test(
      'queued mid-turn: the previous final answer and run summary are '
      'retained, and the queued row neither opens a turn nor steals output',
      () async {
        final controller = await attach();
        fakeConnection
          ..emitEvent(
            HistoryWireEvent(
              reset: true,
              messages: [
                message(const {
                  'type': 'user-message',
                  'key': 'uA',
                  'text': 'first ask',
                }),
                message(const {
                  'type': 'model-output',
                  'key': 'mA',
                  'text': 'first answer',
                  'final': true,
                }),
                message(const {
                  'type': 'run-summary',
                  'key': 'runA',
                  'status': 'done',
                  'totalRuntimeMs': 1200,
                  'assistantMessageKey': 'mA',
                  'userMessageKey': 'uA',
                }),
                message(const {
                  'type': 'user-message',
                  'key': 'uB',
                  'text': 'second ask',
                }),
                message(const {
                  'type': 'model-output',
                  'key': 'b1',
                  'text': 'second answer part 1',
                }),
              ],
            ),
          )
          ..emitSessionControl(
            const {
              'drive': {'state': 'driving', 'supported': true},
              'terminalSync': {
                'supported': false,
                'syncAvailable': false,
                'active': false,
              },
            },
            status: 'working',
          );
        await Future<void>.delayed(Duration.zero);

        await controller.sendPrompt('third ask');
        final clientMessageId = fakeConnection.lastPromptClientMessageId!;
        expect(read().optimisticPrompts.single.queued, isTrue);

        // The running turn keeps streaming after the queued send.
        emitMessage(const {
          'type': 'model-output',
          'key': 'b2',
          'text': 'second answer part 2',
        });
        await Future<void>.delayed(Duration.zero);

        expect(projectedRows(), [
          'user-message:uA',
          'model-output:mA',
          'run-summary:runA',
          'user-message:uB',
          'model-output:b1',
          'user-message:$clientMessageId:queued',
          'model-output:b2',
        ]);
        final turns = buildConversationTurns(
          messages: read().transcriptMessageEvents,
          mode: ToolDisplayMode.responsive,
        );
        // The queued row does NOT open a turn: turn B keeps both output rows.
        expect(turns, hasLength(2));
        expect(turns[0].runSummary, isNotNull);
        expect(turns[0].runSummary!.totalRuntimeMs, 1200);
        expect(
          turns[1].content.map((e) => e.runtimeType.toString()),
          isNotEmpty,
        );
        expect(turns[1].modelText, isEmpty, reason: 'b1/b2 not final yet');
        emitMessage(const {
          'type': 'user-message',
          'key': 'absorption',
          'steeringId': 'native',
          'text': 'third ask',
          'turnId': 'uB',
        });
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts, isEmpty);
        expect(projectedRows().last, 'user-message:$clientMessageId');
        expect(turnKeys(), hasLength(2));
      },
    );

    test('an ack alone never removes the optimistic row before its echo, and '
        'a run summary before the echo cannot displace it', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('acked early');
      final clientMessageId = fakeConnection.lastPromptClientMessageId!;

      fakeConnection.emitEvent(
        AckWireEvent(
          ackKind: 'client-message',
          clientMessageId: clientMessageId,
        ),
      );
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isFalse);
      expect(projectedRows().last, 'user-message:$clientMessageId');

      emitMessage(const {
        'type': 'run-summary',
        'key': 'run0',
        'status': 'done',
        'totalRuntimeMs': 900,
        'assistantMessageKey': 'm0',
        'userMessageKey': 'u0',
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isFalse);
      // The summary appended after the send cannot displace the prompt: the
      // row keeps the boundary it captured at acceptance.
      expect(projectedRows(), [
        'user-message:u0',
        'model-output:m0',
        'user-message:$clientMessageId',
        'run-summary:run0',
      ]);

      emitMessage({
        'type': 'user-message',
        'key': 'native-ack',
        'clientKey': clientMessageId,
        'text': 'acked early',
      });
      await Future<void>.delayed(Duration.zero);
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(userRows, hasLength(2));
      expect(userRows.last.userMessageKey, 'native-ack');
    });

    test('an id-stamped echo adopts by id even when the adapter transformed '
        'the text; equal text is never used when an id is present', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('send the file');
      final clientMessageId = fakeConnection.lastPromptClientMessageId!;

      emitMessage({
        'type': 'user-message',
        'key': 'native-x',
        'clientKey': clientMessageId,
        'text':
            'send the file\n\nAttached file(s) — read them from '
            'these paths:\n- notes.txt',
      });
      await Future<void>.delayed(Duration.zero);

      // Adopted by id despite the transformed text — and because the echo
      // landed exactly at the anchored boundary, the holder retires on the
      // spot (bounded state) while the canonical row keeps the identity.
      expect(read().optimisticPrompts, isEmpty);
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(userRows, hasLength(2));
      expect(userRows.last.userMessageKey, 'native-x');
      expect(userRows.last.userMessageClientKey, clientMessageId);
    });

    test('a stamped echo that matches no local send adopts nothing', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('mine');
      final clientMessageId = fakeConnection.lastPromptClientMessageId!;

      // Another client's send: same text, different correlation id.
      emitMessage(const {
        'type': 'user-message',
        'key': 'native-other',
        'clientKey': 'ca.other-device.0',
        'text': 'mine',
      });
      await Future<void>.delayed(Duration.zero);

      expect(read().optimisticPrompts.single.isDelivered, isFalse);
      expect(
        read().optimisticPrompts.single.clientMessageId,
        clientMessageId,
      );
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      // The other client's row AND our still-pending row both render.
      expect(userRows, hasLength(3));
    });

    test('a legacy no-id echo adopts the oldest exact-text row only, and a '
        'mismatching text adopts nothing', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('legacy hello');
      final clientMessageId = fakeConnection.lastPromptClientMessageId!;

      emitMessage(const {
        'type': 'user-message',
        'key': 'native-miss',
        'text': 'legacy hello there', // not exact, not "text\n…" — no match
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isFalse);

      emitMessage(const {
        'type': 'user-message',
        'key': 'native-hit',
        'text': 'legacy hello',
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isTrue);
      expect(
        read().optimisticPrompts.single.deliveredMessageKey,
        contains('native-hit'),
      );
      expect(
        read().optimisticPrompts.single.clientMessageId,
        clientMessageId,
      );
    });

    // A steer gets no user-message echo. The mod writes it into the session's
    // own transcript as an isMeta row, and the adapter maps that row to a named
    // steering event, so that row is the only delivery a steered bubble will
    // ever see. Reconciling against user messages alone left the app showing
    // "sending" under a transcript row carrying the same words, for the rest of
    // the session -- which reads as a message the broker swallowed.
    test('a steering row converges the pending bubble it stands for', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('use the staging database');

      // Somebody else's steering, same session: not this bubble's words, so it
      // stands.
      emitMessage(const {
        'type': 'event',
        'name': 'steering.message',
        'payload': {'text': 'a different steer', 'source': 'cosyncing-claude'},
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.single.isDelivered, isFalse);

      emitMessage(const {
        'type': 'event',
        'name': 'steering.message',
        'payload': {
          'text': 'use the staging database',
          'source': 'cosyncing-claude',
          'key': 'native-row-1',
        },
      });
      await Future<void>.delayed(Duration.zero);
      // A steer renders where the terminal appended it.
      expect(read().optimisticPrompts, isEmpty);
      final steeringRows = [
        for (final m in read().transcriptMessageEvents)
          if (m.steeringMessage?.text == 'use the staging database') m,
      ];
      expect(steeringRows, hasLength(1));
    });

    test(
      'an append receipt identifies the second of two identical sends',
      () async {
        final controller = await attach();
        await seedEarlierTurn();
        await controller.sendPrompt('same words');
        final firstId = fakeConnection.lastPromptClientMessageId!;
        await controller.sendPrompt('same words');
        final secondId = fakeConnection.lastPromptClientMessageId!;
        emitMessage({
          'type': 'event',
          'name': 'steering.message',
          'payload': {
            'text': 'same words',
            'source': 'cosyncing-claude',
            'key': 'row-2',
            'clientKey': secondId,
          },
        });
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts.single.clientMessageId, firstId);
      },
    );

    // A replayed frame carries a steering row the app has already reconciled.
    // Two steers with the same words are two sends, so the replay must not
    // claim the second, still-pending bubble on the strength of its text.
    test('a replayed steering row claims nothing a second time', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('same steer');
      await controller.sendPrompt('same steer');
      expect(read().optimisticPrompts, hasLength(2));

      const first = {
        'type': 'event',
        'name': 'steering.message',
        'payload': {
          'text': 'same steer',
          'source': 'cosyncing-claude',
          'key': 'native-steer-1',
        },
      };
      emitMessage(first);
      await Future<void>.delayed(Duration.zero);
      expect(
        read().optimisticPrompts.where((p) => !p.isDelivered),
        hasLength(1),
      );

      // The same row again, as a replay delivers it.
      emitMessage(first);
      await Future<void>.delayed(Duration.zero);
      expect(
        read().optimisticPrompts.where((p) => !p.isDelivered),
        hasLength(1),
        reason: 'the replay claimed the second send',
      );

      emitMessage(const {
        'type': 'event',
        'name': 'steering.message',
        'payload': {
          'text': 'same steer',
          'source': 'cosyncing-claude',
          'key': 'native-steer-2',
        },
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts.where((p) => !p.isDelivered), isEmpty);
    });

    test('two identical prompts keep distinct identities and converge '
        'one-to-one by clientMessageId', () async {
      final controller = await attach();
      await seedEarlierTurn();

      await controller.sendPrompt('same words');
      final firstId = fakeConnection.lastPromptClientMessageId!;
      await controller.sendPrompt('same words');
      final secondId = fakeConnection.lastPromptClientMessageId!;
      expect(firstId, isNot(secondId));
      expect(projectedRows(), [
        'user-message:u0',
        'model-output:m0',
        'user-message:$firstId',
        'user-message:$secondId',
      ]);

      // The SECOND send's echo arrives first: it must adopt only its own row.
      emitMessage({
        'type': 'user-message',
        'key': 'native-2',
        'clientKey': secondId,
        'text': 'same words',
      });
      await Future<void>.delayed(Duration.zero);
      expect(
        read().optimisticPrompts.map((p) => p.isDelivered),
        [false, true],
      );

      emitMessage({
        'type': 'user-message',
        'key': 'native-1',
        'clientKey': firstId,
        'text': 'same words',
      });
      await Future<void>.delayed(Duration.zero);
      expect(
        read().optimisticPrompts.map((p) => p.isDelivered),
        [true, true],
      );
      // Both rows render, in send order, never merged by their equal text.
      expect(projectedRows(), [
        'user-message:u0',
        'model-output:m0',
        'user-message:$firstId',
        'user-message:$secondId',
      ]);
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(
        userRows.map((m) => m.userMessageKey),
        ['u0', 'native-1', 'native-2'],
      );
    });

    test(
      'history replacement while a row is pending keeps it visible and '
      'newest; a replay containing the echo converges to one canonical row',
      () async {
        final controller = await attach();
        await seedEarlierTurn();
        await controller.sendPrompt('survive the replay');
        final clientMessageId = fakeConnection.lastPromptClientMessageId!;

        // Reconnect-style full replay WITHOUT the echo: the pending row
        // survives, re-pinned after the replay tail.
        fakeConnection.emitEvent(
          HistoryWireEvent(
            reset: true,
            messages: [
              message(const {
                'type': 'user-message',
                'key': 'u0',
                'text': 'earlier ask',
              }),
              message(const {
                'type': 'model-output',
                'key': 'm0',
                'text': 'earlier answer',
                'final': true,
              }),
              message(const {
                'type': 'user-message',
                'key': 'x1',
                'text': 'typed in the terminal meanwhile',
              }),
            ],
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts.single.isDelivered, isFalse);
        expect(projectedRows(), [
          'user-message:u0',
          'model-output:m0',
          'user-message:x1',
          'user-message:$clientMessageId',
        ]);

        // The next replay carries the echo in native order: exactly one
        // canonical row remains and the local holder retires.
        fakeConnection.emitEvent(
          HistoryWireEvent(
            reset: true,
            messages: [
              message(const {
                'type': 'user-message',
                'key': 'u0',
                'text': 'earlier ask',
              }),
              message(const {
                'type': 'model-output',
                'key': 'm0',
                'text': 'earlier answer',
                'final': true,
              }),
              message(const {
                'type': 'user-message',
                'key': 'x1',
                'text': 'typed in the terminal meanwhile',
              }),
              message({
                'type': 'user-message',
                'key': 'native-r',
                'clientKey': clientMessageId,
                'text': 'survive the replay',
              }),
            ],
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(read().optimisticPrompts, isEmpty);
        expect(projectedRows(), [
          'user-message:u0',
          'model-output:m0',
          'user-message:x1',
          'user-message:$clientMessageId',
        ]);
        final userRows = read().transcriptMessageEvents
            .where((m) => m.type == AgentMessageType.userMessage)
            .toList();
        expect(userRows.last.userMessageKey, 'native-r');
      },
    );

    test('an older-page prepend leaves the pending row at its boundary, and '
        'the delayed echo after paging adopts it there', () async {
      final controller = await attach();
      // Seed an opaque older boundary so there is a real cursor to page from.
      // A page is only merged when it answers the request that is actually in
      // flight, so the fixture has to request one and echo its correlation id
      // back — an unsolicited page is correctly ignored.
      fakeConnection.emitEvent(
        HistoryWireEvent(
          reset: true,
          cursor: 'tail-cursor',
          olderCursor: 'page-1',
          hasEarlier: true,
          messages: [
            message(const {
              'type': 'user-message',
              'key': 'u0',
              'text': 'earlier ask',
            }),
            message(const {
              'type': 'model-output',
              'key': 'm0',
              'text': 'earlier answer',
              'final': true,
            }),
          ],
        ),
      );
      await Future<void>.delayed(Duration.zero);
      await controller.sendPrompt('page me');
      final clientMessageId = fakeConnection.lastPromptClientMessageId!;

      expect(await controller.loadEarlierHistory(), isTrue);
      expect(fakeConnection.lastHistoryPageCursor, 'page-1');
      fakeConnection.emitEvent(
        HistoryPageWireEvent(
          messages: [
            message(const {
              'type': 'user-message',
              'key': 'u-old',
              'text': 'much older ask',
            }),
            message(const {
              'type': 'model-output',
              'key': 'm-old',
              'text': 'much older answer',
              'final': true,
            }),
          ],
          hasMore: false,
          endOfHistory: true,
          clientMessageId: fakeConnection.lastHistoryPageClientMessageId,
        ),
      );
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows(), [
        'user-message:u-old',
        'model-output:m-old',
        'user-message:u0',
        'model-output:m0',
        'user-message:$clientMessageId',
      ]);

      emitMessage({
        'type': 'user-message',
        'key': 'native-p',
        'clientKey': clientMessageId,
        'text': 'page me',
      });
      await Future<void>.delayed(Duration.zero);
      // The in-order echo settles the row instantly; the holder retires and
      // the canonical echo stands at the same boundary under the same id.
      expect(read().optimisticPrompts, isEmpty);
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(
        userRows.map((m) => m.userMessageKey),
        ['u-old', 'u0', 'native-p'],
      );
      expect(userRows.last.userMessageClientKey, clientMessageId);
    });

    test('a send whose place lies before a reconnect frame is not drawn at '
        'its end', () async {
      final controller = await attach();
      fakeConnection.emitEvent(
        HistoryWireEvent(
          reset: true,
          messages: [
            message(const {
              'type': 'model-output',
              'key': 'before',
              'text': 'Earlier answer',
              'final': true,
            }),
          ],
        ),
      );
      await Future<void>.delayed(Duration.zero);
      await controller.sendPrompt('Build it');
      final sent = fakeConnection.lastPromptClientMessageId!;
      fakeConnection.emitEvent(
        AckWireEvent(ackKind: 'client-message', clientMessageId: sent),
      );
      await Future<void>.delayed(Duration.zero);

      // The socket drops before the echo. The turn then writes more rows than
      // one frame holds, so the frame on return starts after the echo.
      fakeConnection.emitEvent(
        HistoryWireEvent(
          reset: true,
          olderCursor: 'older',
          hasEarlier: true,
          truncated: const HistoryTruncation(shown: 2, total: 200),
          messages: [
            message(const {
              'type': 'model-output',
              'key': 'step-1',
              'text': 'Working on it',
            }),
            message(const {
              'type': 'model-output',
              'key': 'step-2',
              'text': 'Still working',
            }),
          ],
        ),
      );
      await Future<void>.delayed(Duration.zero);
      expect(projectedRows(), ['model-output:step-1', 'model-output:step-2']);
    });

    test('a send the broker already had is not drawn at the end of a later '
        'frame, a send it takes now is', () async {
      for (final duplicate in [true, false]) {
        final controller = await attach();
        fakeConnection.emitEvent(
          HistoryWireEvent(
            reset: true,
            messages: [
              message({
                'type': 'model-output',
                'key': 'before-$duplicate',
                'text': 'Earlier answer',
              }),
            ],
          ),
        );
        await Future<void>.delayed(Duration.zero);
        await controller.sendPrompt('Build it');
        final sent = fakeConnection.lastPromptClientMessageId!;
        // Neither the receipt nor the echo arrived before the socket dropped.
        fakeConnection.emitEvent(
          HistoryWireEvent(
            reset: true,
            olderCursor: 'older',
            hasEarlier: true,
            messages: [
              message({
                'type': 'model-output',
                'key': 'step-$duplicate',
                'text': 'Working on it',
              }),
            ],
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(projectedRows().last, 'user-message:$sent');
        fakeConnection.emitEvent(
          AckWireEvent(
            ackKind: 'client-message',
            clientMessageId: sent,
            duplicate: duplicate,
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(projectedRows(), [
          'model-output:step-$duplicate',
          if (!duplicate) 'user-message:$sent',
        ]);
      }
    });

    test('a nack removes exactly the failed row and leaves other pending '
        'rows untouched', () async {
      final controller = await attach();
      await seedEarlierTurn();
      await controller.sendPrompt('will fail');
      final failedId = fakeConnection.lastPromptClientMessageId!;
      await controller.sendPrompt('will deliver');
      final okId = fakeConnection.lastPromptClientMessageId!;

      fakeConnection.emitEvent(
        NackWireEvent(
          code: 'CLIENT_MESSAGE_FAILED',
          message: 'nope',
          clientMessageId: failedId,
        ),
      );
      await Future<void>.delayed(Duration.zero);

      expect(read().optimisticPrompts.single.clientMessageId, okId);
      expect(projectedRows().last, 'user-message:$okId');
    });

    test('a prompt anchored to a vanished key falls back to the end '
        'instead of disappearing', () {
      const state = SessionDetailState(
        tool: 'codex',
        sessionId: 'session-anchor',
        events: [seedHistory],
        optimisticPrompts: [
          SessionOptimisticPrompt(
            clientMessageId: 'cm-lost-anchor',
            text: 'still visible',
            sentAt: 1,
            queued: false,
            anchorMessageKey: 'user-message:key:gone',
          ),
        ],
      );
      expect(state.transcriptMessageEvents, hasLength(1));
      expect(
        state.transcriptMessageEvents.single.raw['text'],
        'still visible',
      );
    });

    test('a delivered echo whose anchored boundary left the window renders at '
        'its canonical index and drags no later prompt down', () {
      // The steered send anchored to a mid-turn tool row the window has since
      // evicted, but its canonical echo is known and present at index 2. The
      // last-index fallback is reserved for the still-pending prompt behind
      // it — and that prompt's own anchor resolves, so nothing may move.
      final state = SessionDetailState(
        tool: 'codex',
        sessionId: 'session-anchor-evicted',
        events: [
          HistoryWireEvent(
            reset: true,
            messages: [
              message(const {
                'type': 'user-message',
                'key': 'u1',
                'text': 'first',
              }),
              message(const {
                'type': 'model-output',
                'key': 'm1',
                'text': 'one',
                'final': true,
              }),
              message(const {
                'type': 'user-message',
                'key': 'e1',
                'clientKey': 'cm-1',
                'text': 'steered',
              }),
              message(const {
                'type': 'model-output',
                'key': 'm2',
                'text': 'two',
                'final': true,
              }),
              message(const {
                'type': 'model-output',
                'key': 'm3',
                'text': 'three',
                'final': true,
              }),
            ],
          ),
        ],
        optimisticPrompts: const [
          SessionOptimisticPrompt(
            clientMessageId: 'cm-1',
            text: 'steered',
            sentAt: 1,
            queued: true,
            anchorMessageKey: 'tool-call:key:gone',
            deliveredMessageKey: 'user-message:key:e1',
          ),
          SessionOptimisticPrompt(
            clientMessageId: 'cm-2',
            text: 'next',
            sentAt: 2,
            queued: true,
            anchorMessageKey: 'model-output:key:m2',
          ),
        ],
      );
      expect(
        [for (final m in state.transcriptMessageEvents) m.raw['key']],
        ['u1', 'm1', 'e1', 'm2', 'optimistic:cm-2', 'm3'],
      );
    });

    test('a steered prompt whose mid-turn anchor is evicted from the window '
        'converges at its canonical position, retires, and drags no later '
        'prompt down', () async {
      final controller = await attach();
      await seedEarlierTurn();
      fakeConnection.emitSessionControl(
        const {
          'drive': {'state': 'driving', 'supported': true},
          'terminalSync': {
            'supported': false,
            'syncAvailable': false,
            'active': false,
          },
        },
        status: 'working',
      );
      await Future<void>.delayed(Duration.zero);

      // A mid-turn tool row is the insertion boundary the steer pins to.
      emitMessage(const {
        'type': 'tool-call',
        'key': 'tc1',
        'name': 'search-files',
        'arguments': {'query': 'docs'},
      });
      await Future<void>.delayed(Duration.zero);

      await controller.sendPrompt('steer mid-turn');
      final steeredId = fakeConnection.lastPromptClientMessageId!;
      expect(
        read().optimisticPrompts.single.anchorMessageKey,
        'tool-call:key:tc1',
      );

      // The turn keeps running: output streams past the send, then the
      // queued steer's echo lands at its queued slot, mid-stream.
      for (var i = 1; i <= 60; i++) {
        emitMessage({
          'type': 'model-output',
          'key': 'o$i',
          'text': 'output $i',
        });
      }
      emitMessage({
        'type': 'user-message',
        'key': 'steer-echo',
        'clientKey': steeredId,
        'text': 'steer mid-turn',
      });
      await Future<void>.delayed(Duration.zero);

      // While the anchor resolves, the holder pins the echo at its boundary.
      expect(read().optimisticPrompts.single.isDelivered, isTrue);
      expect(projectedRows().take(4), [
        'user-message:u0',
        'model-output:m0',
        'tool-call:tc1',
        'user-message:$steeredId',
      ]);

      // The turn runs long: the open tail's allowance releases the anchor
      // row while the echo stays in the window, followed by more of the
      // turn's output (o1..o440 plus the echo exceed the allowance by more
      // than the rows before o1, but the echo onward still fits).
      for (var i = 61; i <= 440; i++) {
        emitMessage({
          'type': 'model-output',
          'key': 'o$i',
          'text': 'output $i',
        });
      }
      await Future<void>.delayed(Duration.zero);

      // With the anchor gone the holder has nothing left to enforce: it
      // retires, and the echo renders at its canonical position — NOT
      // dragged to the tail behind the output it precedes.
      expect(read().optimisticPrompts, isEmpty);
      final rows = projectedRows();
      final echoIndex = rows.indexOf('user-message:$steeredId');
      expect(echoIndex, isNonNegative);
      expect(rows[echoIndex - 1], 'model-output:o60');
      expect(rows[echoIndex + 1], 'model-output:o61');
      expect(echoIndex, lessThan(rows.length - 1));

      // A later send anchors to the live tail and converges normally: no
      // leaked holder blocks its retirement, no floor drags it down.
      await controller.sendPrompt('follow up');
      final followId = fakeConnection.lastPromptClientMessageId!;
      emitMessage({
        'type': 'user-message',
        'key': 'follow-echo',
        'clientKey': followId,
        'text': 'follow up',
      });
      await Future<void>.delayed(Duration.zero);
      expect(read().optimisticPrompts, isEmpty);
      expect(projectedRows().last, 'user-message:$followId');
    });
  });

  group('bounded holder state over a long-lived session', () {
    test('a continuously attached session retains no delivered holders when '
        'echoes arrive in order — id-stamped and legacy alike', () async {
      final controller = await attach();
      fakeConnection.emitEvent(seedHistory);
      await Future<void>.delayed(Duration.zero);

      for (var i = 0; i < 40; i++) {
        await controller.sendPrompt('turn $i');
        final clientMessageId = fakeConnection.lastPromptClientMessageId!;
        // Alternate stamped and legacy echoes so both correlation paths feed
        // the same retirement rule.
        emitMessage({
          'type': 'user-message',
          'key': 'echo$i',
          if (i.isEven) 'clientKey': clientMessageId,
          'text': 'turn $i',
        });
        emitMessage({
          'type': 'model-output',
          'key': 'answer$i',
          'text': 'Answer $i',
          'final': true,
        });
        await Future<void>.delayed(Duration.zero);
        expect(
          read().optimisticPrompts,
          isEmpty,
          reason: 'holder for turn $i must retire once its echo settles',
        );
      }
      // Legacy display-identity associations stay bounded too.
      expect(
        read().transcriptClientKeys.length,
        lessThanOrEqualTo(kMaxRetainedTranscriptClientKeys),
      );
      // The rendered transcript still shows every turn exactly once, each
      // user row under its send identity.
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(userRows, hasLength(40));
      expect(userRows.every((m) => m.userMessageClientKey != null), isTrue);
    });

    test('pathological out-of-order echoes keep at most the capped number of '
        'holders, and the overflow releases oldest-first without reordering '
        'newer rows', () async {
      final controller = await attach();
      fakeConnection.emitEvent(seedHistory);
      await Future<void>.delayed(Duration.zero);

      const turns = kMaxDeliveredOptimisticHolders + 4;
      final ids = <String>[];
      for (var i = 0; i < turns; i++) {
        await controller.sendPrompt('late echo $i');
        ids.add(fakeConnection.lastPromptClientMessageId!);
        // The answer streams BEFORE the echo, so the echo is out of order and
        // its holder is doing real work (pinning it in front of the answer).
        emitMessage({
          'type': 'model-output',
          'key': 'answer$i',
          'text': 'Answer $i',
          'final': true,
        });
        emitMessage({
          'type': 'user-message',
          'key': 'echo$i',
          'clientKey': ids[i],
          'text': 'late echo $i',
        });
        await Future<void>.delayed(Duration.zero);
      }
      final holders = read().optimisticPrompts;
      expect(holders.length, kMaxDeliveredOptimisticHolders);
      expect(holders.every((p) => p.isDelivered), isTrue);
      // The newest sends keep their guarantee; the oldest were released.
      expect(
        holders.map((p) => p.clientMessageId),
        ids.sublist(turns - kMaxDeliveredOptimisticHolders),
      );
      // Every echo still renders exactly once and send order never reverses:
      // a held row shows before its answer, a released one at its canonical
      // arrival spot — but user rows themselves stay in send order.
      final userRows = read().transcriptMessageEvents
          .where((m) => m.type == AgentMessageType.userMessage)
          .toList();
      expect(
        userRows.map((m) => m.userMessageClientKey),
        ids,
      );
    });

    test('a delivered holder whose anchor left the window retires and '
        'unblocks the holders behind it', () {
      final canonical = [
        message(const {'type': 'user-message', 'key': 'u1', 'text': 'first'}),
        message(const {
          'type': 'model-output',
          'key': 'm1',
          'text': 'one',
          'final': true,
        }),
        message(const {
          'type': 'user-message',
          'key': 'e1',
          'clientKey': 'cm-1',
          'text': 'steered',
        }),
        message(const {
          'type': 'user-message',
          'key': 'e2',
          'clientKey': 'cm-2',
          'text': 'settled',
        }),
      ];
      final retired = retireSettledOptimisticHolders(
        const [
          // Head: delivered, but its mid-turn anchor is gone from the window,
          // so its echo renders at the canonical index with or without it.
          SessionOptimisticPrompt(
            clientMessageId: 'cm-1',
            text: 'steered',
            sentAt: 1,
            queued: true,
            anchorMessageKey: 'tool-call:key:gone',
            deliveredMessageKey: 'user-message:key:e1',
          ),
          // Behind it: delivered and settled — the lost-anchor head must not
          // block its retirement.
          SessionOptimisticPrompt(
            clientMessageId: 'cm-2',
            text: 'settled',
            sentAt: 2,
            queued: true,
            anchorMessageKey: 'user-message:key:e1',
            deliveredMessageKey: 'user-message:key:e2',
          ),
        ],
        canonical,
      );
      expect(retired, isEmpty);

      // A resolved anchor with a displaced echo is still doing work: kept.
      final holding = retireSettledOptimisticHolders(
        const [
          SessionOptimisticPrompt(
            clientMessageId: 'cm-3',
            text: 'out of order',
            sentAt: 3,
            queued: true,
            anchorMessageKey: 'user-message:key:u1',
            deliveredMessageKey: 'user-message:key:e1',
          ),
        ],
        canonical,
      );
      expect(holding, hasLength(1));
    });
  });

  test(
    'a steer replaces a sealed queue at delivery, live and on reconnect',
    () {
      final queued = message(const {
        'type': 'user-message',
        'key': 'q',
        'text': 'also lint',
        'queued': true,
      });
      final delivery = message(const {
        'type': 'user-message',
        'key': 'q',
        'text': 'also lint',
        'turnId': 'a',
        'steeringId': 'native',
      });
      final initial =
          TranscriptHistoryWindow.fromHistory(
                HistoryWireEvent(
                  reset: true,
                  olderCursor: 'prior',
                  hasEarlier: true,
                  messages: [
                    message(const {
                      'type': 'model-output',
                      'key': 'work',
                      'text': 'before',
                    }),
                  ],
                ),
              )
              .prependPage(
                HistoryPageWireEvent(
                  messages: [
                    message(const {
                      'type': 'user-message',
                      'key': 'a',
                      'text': 'build',
                      'turnId': 'a',
                    }),
                    queued,
                  ],
                  hasMore: false,
                  endOfHistory: true,
                ),
                requestedCursor: 'prior',
              )
              .window;
      for (final window in [
        initial.applyLiveMessage(delivery),
        initial.applyHistory(HistoryWireEvent(messages: [delivery])),
        initial.applyLiveMessage(delivery).applyLiveMessage(queued),
        initial
            .applyLiveMessage(delivery)
            .applyLiveMessage(
              message(const {
                'type': 'user-message',
                'key': 'q',
                'clientKey': 'idle-send',
                'text': 'also lint',
              }),
            ),
      ]) {
        expect(window.transcriptMessages.map((m) => m.raw['key']), [
          'a',
          'work',
          'q',
        ]);
        expect(window.transcriptMessages.last.userMessageQueued, isFalse);
        for (final mode in [
          ToolDisplayMode.responsive,
          ToolDisplayMode.finalMessagesOnly,
        ]) {
          final turns = buildConversationTurns(
            messages: window.transcriptMessages,
            mode: mode,
          );
          expect(turns.single.userMessage?.userMessageKey, 'a');
          expect(
            turns.single.content.last,
            isA<MessageTranscriptDisplayEntry>(),
          );
          expect(
            (turns.single.content.last as MessageTranscriptDisplayEntry)
                .message
                .userMessageSteeringId,
            'native',
          );
        }
      }
    },
  );

  group('optimistic prompt run bucketing', () {
    test('a delayed echo stays before its answer across a page split', () {
      final window = TranscriptHistoryWindow.fromHistory(
        HistoryWireEvent(
          reset: true,
          olderCursor: 'page-1',
          hasEarlier: true,
          messages: [
            message(const {
              'type': 'model-output',
              'key': 'answer',
              'text': 'New answer',
              'final': true,
            }),
            message(const {
              'type': 'user-message',
              'key': 'echo',
              'text': 'New question',
            }),
          ],
        ),
      );
      final mutation = window.prependPage(
        HistoryPageWireEvent(
          messages: [
            message(const {
              'type': 'user-message',
              'key': 'earlier',
              'text': 'Earlier question',
            }),
            message(const {
              'type': 'model-output',
              'key': 'previous',
              'text': 'Earlier answer',
              'final': true,
            }),
          ],
          hasMore: false,
          endOfHistory: true,
        ),
        requestedCursor: 'page-1',
      );
      expect(mutation.accepted, isTrue);
      final segments = mutation.window.transcriptConversationSegmentsWith(
        const [
          SessionOptimisticPrompt(
            clientMessageId: 'cm-new',
            text: 'New question',
            sentAt: 1,
            queued: false,
            anchorMessageKey: 'model-output:key:previous',
            deliveredMessageKey: 'user-message:key:echo',
          ),
        ],
        const {},
        mode: ToolDisplayMode.responsive,
      );
      expect(segments, hasLength(2));
      final turns = segments.expand((segment) => segment.turns).toList();
      expect(turns.map((turn) => turn.userMessage?.userMessageKey), [
        'earlier',
        'echo',
      ]);
      expect(turns.first.modelText, 'Earlier answer');
      expect(turns.last.modelText, 'New answer');
    });

    test('a delivered holder whose echo left the window claims no run and '
        'drags no later prompt into the tail run', () {
      final older = [
        message(const {
          'type': 'user-message',
          'key': 'u-old',
          'text': 'older ask',
        }),
        message(const {
          'type': 'model-output',
          'key': 'm-old',
          'text': 'older answer',
          'final': true,
        }),
      ];
      var window = TranscriptHistoryWindow.fromHistory(
        HistoryWireEvent(
          reset: true,
          olderCursor: 'page-1',
          hasEarlier: true,
          messages: [
            message(const {
              'type': 'user-message',
              'key': 'u-new',
              'text': 'newer ask',
            }),
            message(const {
              'type': 'model-output',
              'key': 'm-new',
              'text': 'newer answer',
              'final': true,
            }),
          ],
        ),
      );
      final mutation = window.prependPage(
        HistoryPageWireEvent(
          messages: older,
          hasMore: false,
          endOfHistory: true,
        ),
        requestedCursor: 'page-1',
      );
      expect(mutation.accepted, isTrue);
      window = mutation.window;

      final segments = window.transcriptConversationSegmentsWith(
        const [
          // Delivered, but neither its echo nor its anchor is in any loaded
          // run: it renders nothing and must not move the floor.
          SessionOptimisticPrompt(
            clientMessageId: 'cm-gone',
            text: 'evicted echo',
            sentAt: 1,
            queued: false,
            anchorMessageKey: 'user-message:key:gone',
            deliveredMessageKey: 'user-message:key:gone-too',
          ),
          // A later pending prompt anchored in the OLDER run.
          SessionOptimisticPrompt(
            clientMessageId: 'cm-pending',
            text: 'pending in older run',
            sentAt: 2,
            queued: false,
            anchorMessageKey: 'model-output:key:m-old',
          ),
        ],
        const {},
        mode: ToolDisplayMode.responsive,
      );
      expect(segments, hasLength(2));
      List<String> rowKeys(TranscriptConversationSegment segment) => [
        for (final turn in segment.turns) ...[
          if (turn.userMessage?.raw['key'] case final String opened) opened,
          for (final entry
              in turn.content.whereType<MessageTranscriptDisplayEntry>())
            if (entry.message.raw['key'] case final String key) key,
        ],
      ];
      expect(
        rowKeys(segments[0]),
        contains('optimistic:cm-pending'),
        reason: 'the pending row keeps its anchored run',
      );
      expect(rowKeys(segments[1]), isNot(contains('optimistic:cm-pending')));
      expect(
        [
          ...rowKeys(segments[0]),
          ...rowKeys(segments[1]),
        ].where((key) => key.contains('cm-gone')),
        isEmpty,
        reason: 'a delivered holder with no canonical echo renders nothing',
      );
    });
  });
}
