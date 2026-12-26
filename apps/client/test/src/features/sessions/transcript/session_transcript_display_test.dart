import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_display.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_display_mode.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/transcript_steps.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('reserved results stay hidden and leave lookup tools running', () {
    final entries = buildSessionTranscriptDisplayEntries(
      messages: [
        for (final id in ['a', 'b']) ...[
          _toolCall(id, ToolDisplayClass.lookup),
          _message('tool-result', {
            'callId': id,
            'historySlot': true,
            'pending': true,
          }),
        ],
      ],
      mode: ToolDisplayMode.responsive,
    );
    final tools = entries.cast<ToolTranscriptDisplayEntry>();
    expect(tools.map((tool) => tool.callId), ['a', 'b']);
    expect(tools.every((tool) => tool.result == null), isTrue);
  });

  group('folded steps', () {
    // One turn as its rows: a fold as `[a b]`, a call as its id, any other
    // row as its type.
    List<String> fold(List<AgentMessage> messages) {
      String name(SessionTranscriptDisplayEntry entry) => switch (entry) {
        ToolTranscriptDisplayEntry(:final callId) => callId ?? '?',
        MessageTranscriptDisplayEntry(:final message) => message.type.name,
        StepsTranscriptDisplayEntry(:final steps) =>
          '[${steps.map(name).join(' ')}]',
      };
      return foldTranscriptSteps(
        buildSessionTranscriptDisplayEntries(
          messages: messages,
          mode: ToolDisplayMode.responsive,
        ),
      ).map(name).toList();
    }

    List<AgentMessage> done(
      String id, [
      ToolDisplayClass displayClass = ToolDisplayClass.execute,
      Map<String, dynamic> result = const {},
    ]) => [
      _toolCall(id, displayClass),
      _message('tool-result', {
        'callId': id,
        'toolClass': displayClass.wireValue,
        'result': 'ok',
        ...result,
      }),
    ];
    final thinking = _message('thinking', {'text': 'Checking'});
    final reply = _message('model-output', {'text': 'Done', 'final': true});

    test('calls between two messages become one line, a single one stays', () {
      expect(
        fold([
          _message('user-message', {'key': 'u1', 'text': 'Inspect it'}),
          ...done('read', ToolDisplayClass.lookup),
          thinking,
          ...done('run'),
          reply,
          thinking,
          ...done('edit', ToolDisplayClass.edit),
          reply,
        ]),
        [
          'userMessage',
          '[read thinking run]',
          'modelOutput',
          'thinking',
          'edit',
          'modelOutput',
        ],
      );
    });

    test('a failure, a message sent and current work keep their own rows', () {
      expect(
        fold([
          ...done('a'),
          ...done('b'),
          ...done('failed', ToolDisplayClass.execute, {'isError': true}),
          ...done('exit', ToolDisplayClass.execute, {'exitCode': 2}),
          ...done('sent', ToolDisplayClass.message),
          ...done('c'),
          ...done('d'),
          _toolCall('now', ToolDisplayClass.execute),
          thinking,
        ]),
        ['[a b]', 'failed', 'exit', 'sent', '[c d]', 'now', 'thinking'],
      );
      // Once the turn moved on, a call without a result only lost it.
      expect(
        fold([_toolCall('lost', ToolDisplayClass.other), ...done('a'), reply]),
        ['[lost a]', 'modelOutput'],
      );
    });

    test('a script gives way to the calls it made, unless it failed', () {
      List<AgentMessage> script(
        List<AgentMessage> calls, {
        bool failed = false,
      }) => [
        _toolCall('script', ToolDisplayClass.script),
        ...calls,
        _message('tool-result', {
          'callId': 'script',
          'toolClass': 'script',
          'result': 'ok',
          if (failed) 'isError': true,
        }),
      ];
      expect(fold([...script(done('inner')), reply]), ['inner', 'modelOutput']);
      expect(fold([...script(const []), reply]), ['script', 'modelOutput']);
      expect(fold([...script(done('inner'), failed: true), reply]), [
        'script',
        'inner',
        'modelOutput',
      ]);
      // Still running, so its result cannot say which calls were its own.
      expect(
        fold([_toolCall('script', ToolDisplayClass.script), ...done('inner')]),
        ['inner'],
      );
    });

    test('a line counts what its calls did, each file once', () {
      Map<String, dynamic> read(String path) => {
        'semantic': {'kind': 'file-read', 'path': path},
      };
      final entries = foldTranscriptSteps(
        buildSessionTranscriptDisplayEntries(
          messages: [
            ...done('r1', ToolDisplayClass.lookup, read('/a.ts')),
            ...done('r2', ToolDisplayClass.lookup, read('/a.ts')),
            ...done('r3', ToolDisplayClass.lookup, read('/b.ts')),
            ...done('e1', ToolDisplayClass.edit, {
              'path': '/a.ts',
              'diff': '+a',
              'durationMs': 1500,
            }),
            ...done('x1', ToolDisplayClass.execute, {
              'title': 'bun test',
              'durationMs': 2500,
            }),
            ...done('m1', ToolDisplayClass.other),
          ],
          mode: ToolDisplayMode.responsive,
        ),
      );
      final summary = TranscriptStepsSummary.of(
        (entries.single as StepsTranscriptDisplayEntry).tools,
      );
      expect(
        [
          summary.commands,
          summary.filesRead,
          summary.filesEdited,
          summary.searches,
          summary.pages,
          summary.otherTools,
          summary.durationMs,
        ],
        [1, 2, 1, 0, 0, 1, 4000],
      );
    });
  });

  group('tool call/result pairing', () {
    test('pairs a call with a result separated by other frames', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _toolCall('exec-1', ToolDisplayClass.execute),
          _message('thinking', {'text': 'Waiting on the command'}),
          _message('token-count', {'input': 10, 'output': 5}),
          _toolResult('exec-1', ToolDisplayClass.execute),
        ],
        mode: ToolDisplayMode.responsive,
      );

      final tools = entries.whereType<ToolTranscriptDisplayEntry>().toList();
      expect(tools, hasLength(1), reason: 'one invocation is one card');
      expect(tools.single.call, isNotNull);
      expect(tools.single.result, isNotNull);
      expect(tools.single.sourceIndices, [0, 3]);
    });

    test('a running call with no result still renders alone', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [_toolCall('exec-1', ToolDisplayClass.execute)],
        mode: ToolDisplayMode.responsive,
      );

      final tool = entries.single as ToolTranscriptDisplayEntry;
      expect(tool.call, isNotNull);
      expect(tool.result, isNull);
      expect(tool.callId, 'exec-1');
    });

    test('an orphan result from truncated history renders alone', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [_toolResult('exec-lost', ToolDisplayClass.execute)],
        mode: ToolDisplayMode.responsive,
      );

      final tool = entries.single as ToolTranscriptDisplayEntry;
      expect(tool.call, isNull);
      expect(tool.result, isNotNull);
      expect(tool.callId, 'exec-lost');
    });

    test('interleaved concurrent invocations pair by call id', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _toolCall('exec-a', ToolDisplayClass.execute),
          _toolCall('exec-b', ToolDisplayClass.execute),
          _toolResult('exec-b', ToolDisplayClass.execute),
          _toolResult('exec-a', ToolDisplayClass.execute),
        ],
        mode: ToolDisplayMode.responsive,
      );

      final tools = entries.whereType<ToolTranscriptDisplayEntry>().toList();
      expect(tools, hasLength(2));
      expect(tools.map((tool) => tool.callId), ['exec-a', 'exec-b']);
      expect(tools.every((tool) => tool.result != null), isTrue);
    });

    test('a repeated call id pairs each call with its own result', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _toolCall('exec-1', ToolDisplayClass.execute),
          _toolResult('exec-1', ToolDisplayClass.execute),
          _toolCall('exec-1', ToolDisplayClass.execute),
          _toolResult('exec-1', ToolDisplayClass.execute),
        ],
        mode: ToolDisplayMode.responsive,
      );

      final tools = entries.whereType<ToolTranscriptDisplayEntry>().toList();
      expect(tools, hasLength(2));
      expect(tools.first.sourceIndices, [0, 1]);
      expect(tools.last.sourceIndices, [2, 3]);
    });
  });

  group('final messages only', () {
    test('queued prompt does not start a new turn before delivery', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('user-message', {'key': 'u1', 'text': 'First turn'}),
          _message('model-output', {'key': 'a1', 'text': 'Preamble'}),
          _message('thinking', {'text': 'Reasoning'}),
          _message('user-message', {
            'key': 'u2',
            'text': 'Queued next turn',
            'queued': true,
          }),
          _message('model-output', {'key': 'a2', 'text': 'First final'}),
        ],
        mode: ToolDisplayMode.finalMessagesOnly,
      );

      final visible = entries
          .whereType<MessageTranscriptDisplayEntry>()
          .map((entry) => entry.message)
          .toList();
      expect(
        visible.map((message) => message.raw['text']),
        ['First turn', 'Queued next turn', 'First final'],
      );
    });

    test('delivery starts the next turn and picks its own final answer', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('user-message', {'key': 'u1', 'text': 'First turn'}),
          _message('model-output', {'key': 'a1', 'text': 'First final'}),
          _message('user-message', {'key': 'u2', 'text': 'Second turn'}),
          _message('model-output', {'key': 'a2', 'text': 'Second preamble'}),
          _message('model-output', {'key': 'a3', 'text': 'Second final'}),
        ],
        mode: ToolDisplayMode.finalMessagesOnly,
      );

      final text = entries.whereType<MessageTranscriptDisplayEntry>().map(
        (entry) => entry.message.raw['text'],
      );
      expect(
        text,
        ['First turn', 'First final', 'Second turn', 'Second final'],
      );
    });

    test('keeps every safety and delivered-artifact surface', () {
      final messages = <AgentMessage>[
        _message('permission-request', {'requestId': 'p1'}),
        _message('question-request', {'requestId': 'q1'}),
        _message('error', {'message': 'Failed'}),
        _message('notice', {'message': 'Notice'}),
        _message('file-artifact', {'name': 'report.html'}),
        _message('tool-call', {
          'callId': 'tool-1',
          'toolClass': 'execute',
        }),
        _message('terminal-output', {'data': 'hidden'}),
        _message('agent-activity', {'title': 'hidden'}),
      ];

      final entries = buildSessionTranscriptDisplayEntries(
        messages: messages,
        mode: ToolDisplayMode.finalMessagesOnly,
      );
      final visibleTypes = entries
          .whereType<MessageTranscriptDisplayEntry>()
          .map((entry) => entry.message.type)
          .toSet();

      expect(
        visibleTypes,
        containsAll({
          AgentMessageType.permissionRequest,
          AgentMessageType.questionRequest,
          AgentMessageType.error,
          AgentMessageType.notice,
          AgentMessageType.fileArtifact,
        }),
      );
      expect(visibleTypes, isNot(contains(AgentMessageType.toolCall)));
      expect(visibleTypes, isNot(contains(AgentMessageType.terminalOutput)));
      expect(visibleTypes, isNot(contains(AgentMessageType.agentActivity)));
    });
  });

  group('request resolutions are state transitions, not Chat rows (CR2)', () {
    final history = <AgentMessage>[
      _message('user-message', {'key': 'u1', 'text': 'Prompt'}),
      _message('permission-request', {'requestId': 'p1'}),
      _message('permission-resolved', {
        'requestId': 'p1',
        'decision': 'approve',
      }),
      _message('question-request', {'requestId': 'q1'}),
      _message('question-resolved', {'requestId': 'q1'}),
      // Orphans (older broker / replayed cache): no matching request at all.
      _message('permission-resolved', {
        'requestId': 'ghost-p',
        'decision': 'reject',
      }),
      _message('question-resolved', {'requestId': 'ghost-q'}),
      _message('model-output', {'key': 'a1', 'text': 'Answer'}),
    ];

    void expectNoResolutionRows(ToolDisplayMode mode) {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: history,
        mode: mode,
      );
      final visibleTypes = entries
          .whereType<MessageTranscriptDisplayEntry>()
          .map((entry) => entry.message.type)
          .toList();
      // The requests stay renderable; every resolution — paired or orphan —
      // is invisible as a standalone row. The canonical list is untouched.
      expect(visibleTypes, contains(AgentMessageType.permissionRequest));
      expect(visibleTypes, contains(AgentMessageType.questionRequest));
      expect(
        visibleTypes,
        isNot(contains(AgentMessageType.permissionResolved)),
      );
      expect(
        visibleTypes,
        isNot(contains(AgentMessageType.questionResolved)),
      );
    }

    test('responsive renders no standalone resolution row', () {
      expectNoResolutionRows(ToolDisplayMode.responsive);
    });

    test('tier-1-only renders no standalone resolution row', () {
      expectNoResolutionRows(ToolDisplayMode.tier1Only);
    });

    test('final-only agrees with responsive', () {
      expectNoResolutionRows(ToolDisplayMode.finalMessagesOnly);
    });
  });
  test('Final-only preserves incoming peer and steering messages', () {
    final messages = [
      _message('user-message', {'text': 'Start'}),
      _message('model-output', {'text': 'Earlier', 'final': true}),
      _message('event', {
        'name': kPeerMessageEvent,
        'payload': {
          'senderKind': 'session',
          'body': 'Please review',
          'key': 'wake',
          'turnId': 'wake',
        },
      }),
      _message('event', {
        'name': kPeerMessageEvent,
        'payload': {
          'senderKind': 'agent',
          'body': 'Mid-turn report',
          'key': 'mid',
        },
      }),
      _message('event', {
        'name': kSteeringMessageEvent,
        'payload': {
          'text': 'Keep going',
          'source': 'cosyncing-claude',
          'key': 'steering',
        },
      }),
      _message('model-output', {'text': 'Final answer', 'final': true}),
    ];
    final entries =
        buildSessionTranscriptDisplayEntries(
              messages: messages,
              mode: ToolDisplayMode.finalMessagesOnly,
            )
            .whereType<MessageTranscriptDisplayEntry>()
            .map((entry) => entry.message)
            .toList();
    expect(
      entries.where((message) => message.peerMessage != null),
      hasLength(2),
    );
    expect(
      entries.where((message) => message.steeringMessage != null),
      hasLength(1),
    );
  });
  group('internal bookkeeping', () {
    test('metadata updates never become transcript rows', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('user-message', {'key': 'u1', 'text': 'hi'}),
          _message('metadata-update', {
            'key': 'sessionUsage',
            'value': 'inputTokens: 11191; outputTokens: 107',
          }),
          _message('metadata-update', {
            'key': 'activeTime',
            'value': 'activeMs: 292224',
          }),
          _message('model-output', {'text': 'hello', 'final': true}),
        ],
        mode: ToolDisplayMode.responsive,
      );

      // The user prompt and the answer; neither bookkeeping frame.
      expect(entries, hasLength(2));
      expect(
        entries.whereType<MessageTranscriptDisplayEntry>().map(
          (entry) => entry.message.type,
        ),
        isNot(contains(AgentMessageType.metadataUpdate)),
      );
    });

    test('internal launch and host session-event records are withheld', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('event', {
            'name': 'claude.init',
            'payload': {'model': 'claude-haiku-4-5'},
          }),
          _message('event', {
            'name': 'dsh.session-event',
            'payload': {'eventType': 'run/started', 'seq': 3},
          }),
          _message('user-message', {'key': 'u1', 'text': 'hi'}),
        ],
        mode: ToolDisplayMode.responsive,
      );

      expect(entries, hasLength(1));
    });

    test('a transcript recorded under the legacy init name stays quiet', () {
      // Sessions captured before the name was namespaced still replay the bare
      // form. Dropping the legacy entry would leave old transcripts noisier
      // than new ones for the very same frame.
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('event', {
            'name': 'init',
            'payload': {'model': 'claude-haiku-4-5'},
          }),
          _message('user-message', {'key': 'u1', 'text': 'hi'}),
        ],
        mode: ToolDisplayMode.responsive,
      );

      expect(entries, hasLength(1));
    });

    test('a meaningful event still renders — suppression is by exact name', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('event', {
            'name': 'session.forked',
            'payload': {'from': 's-1'},
          }),
        ],
        mode: ToolDisplayMode.responsive,
      );

      expect(entries, hasLength(1));
    });

    test('errors and notices are never suppressed', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('notice', {'message': 'the terminal took over'}),
          _message('error', {'message': 'the session failed'}),
          _message('metadata-update', {'key': 'sessionUsage', 'value': 'x'}),
        ],
        mode: ToolDisplayMode.responsive,
      );

      expect(entries, hasLength(2));
    });

    test('an unnamed event is kept, so an unknown frame cannot vanish', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('event', {
            'payload': {'anything': 1},
          }),
        ],
        mode: ToolDisplayMode.responsive,
      );

      expect(entries, hasLength(1));
    });
  });

  group('steering rows survive the summary views', () {
    // A message the app sent into a running turn is the user's own words. A
    // view that hides the agent's working must not hide what the human said,
    // or the send looks like it was dropped.
    final messages = [
      _message('user-message', {'key': 'u1', 'text': 'Deploy it'}),
      _message('event', {
        'name': kSteeringMessageEvent,
        'payload': {
          'text': 'use the staging database',
          'source': 'cosyncing-claude',
        },
      }),
      _message('model-output', {'key': 'm1', 'text': 'Done', 'final': true}),
      _message('thinking', {'key': 't1', 'text': 'Checking the host'}),
    ];

    test('final-messages-only keeps steering, drops thinking', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: messages,
        mode: ToolDisplayMode.finalMessagesOnly,
      );

      expect(
        entries.whereType<MessageTranscriptDisplayEntry>().map(
          (entry) => entry.message.eventName,
        ),
        contains(kSteeringMessageEvent),
      );
      expect(
        entries.whereType<MessageTranscriptDisplayEntry>().map(
          (entry) => entry.message.type,
        ),
        isNot(contains(AgentMessageType.thinking)),
      );
    });

    test('is not internal bookkeeping', () {
      // Bookkeeping is hidden from every view. A steering row is not.
      expect(
        isInternalBookkeepingMessage(
          AgentMessage.fromJson({
            'type': 'event',
            'name': kSteeringMessageEvent,
            'payload': {'text': 'x'},
          }),
        ),
        isFalse,
      );
    });

    test('an event with no steering payload is not kept by this rule', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          _message('event', {
            'name': kSteeringMessageEvent,
            'payload': {'text': '   '},
          }),
        ],
        mode: ToolDisplayMode.finalMessagesOnly,
      );

      // The row was never steering the client can show, so the summary view
      // treats it like any other event: not always-visible.
      expect(entries, isEmpty);
    });
  });

  group('an unrecognised transcript record type', () {
    // `transcript.unknown-type` describes the mirror, not the session: the
    // broker files it in the inbox, and as a row it sat between two tool calls
    // and came back on every replay.
    final unknownType = _message('event', {
      'name': 'transcript.unknown-type',
      'payload': {'lineType': 'fork-context-ref'},
    });

    test('is internal bookkeeping', () {
      expect(isInternalBookkeepingMessage(unknownType), isTrue);
    });

    test('never becomes a row, while an ordinary event beside it does', () {
      final entries = buildSessionTranscriptDisplayEntries(
        messages: [
          unknownType,
          _message('event', {
            'name': 'session.renamed',
            'payload': {'title': 'x'},
          }),
        ],
        mode: ToolDisplayMode.responsive,
      );
      final names = entries
          .whereType<MessageTranscriptDisplayEntry>()
          .map((entry) => entry.message.eventName)
          .toList();
      expect(names, isNot(contains('transcript.unknown-type')));
      expect(names, contains('session.renamed'));
    });
  });
}

AgentMessage _toolCall(String callId, ToolDisplayClass displayClass) =>
    _message('tool-call', {
      'callId': callId,
      'toolClass': displayClass.wireValue,
    });

AgentMessage _toolResult(String callId, ToolDisplayClass displayClass) =>
    _message('tool-result', {
      'callId': callId,
      'toolClass': displayClass.wireValue,
    });

AgentMessage _message(String type, Map<String, dynamic> fields) =>
    AgentMessage.fromJson({'type': type, ...fields});
