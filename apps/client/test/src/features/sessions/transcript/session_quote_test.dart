import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_quote.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/session_detail_page_test_harness.dart';

void main() {
  group('quoteInDraft', () {
    String quoted(String draft, String text) =>
        quoteInDraft(TextEditingValue(text: draft), text).text;

    test('quotes every line and leaves the caret under the quote', () {
      final value = quoteInDraft(TextEditingValue.empty, 'one\n\n  two\r\n');
      expect(value.text, '> one\n>\n>   two\n\n');
      expect(
        value.selection,
        TextSelection.collapsed(offset: value.text.length),
      );
    });

    test('goes below what is already written', () {
      expect(quoted('First answer.\n', 'next'), 'First answer.\n\n> next\n\n');
      expect(quoted('> a\n\nyes\n\n', 'b'), '> a\n\nyes\n\n> b\n\n');
    });

    test('leaves the draft alone when nothing is selected', () {
      expect(quoted('draft ', ' \n '), 'draft ');
    });
  });

  const reply =
      'First paragraph with [a link](https://example.com) inside.\n'
      '\n'
      'Second paragraph.\n'
      '\n'
      '- one\n'
      '- two\n';

  Future<void> selectReply(WidgetTester tester) async {
    final start = tester.getTopLeft(
      find.textContaining('First paragraph', findRichText: true).first,
    );
    // The row's text widget is wider than its word: past the word, on its line.
    final end = tester.getTopLeft(find.text('two')) + const Offset(80, 8);
    final gesture = await tester.startGesture(
      start + const Offset(1, 4),
      kind: PointerDeviceKind.mouse,
    );
    await gesture.moveTo(end);
    await gesture.up();
    await tester.pumpAndSettle();
    await tester.tapAt(
      tester.getTopLeft(find.text('two')) + const Offset(8, 10),
      buttons: kSecondaryMouseButton,
    );
    await tester.pumpAndSettle();
  }

  List<WireEvent> events(List<AgentMessage> messages) => [
    SessionWireEvent(
      info: SessionInfo.fromJson(const {
        'id': 'session-1',
        'tool': 'claude',
        'title': 'Quote',
        'status': 'idle',
        'attachMode': 'observe',
      }),
    ),
    for (final (index, message) in messages.indexed)
      MessageWireEvent(seq: index + 1, message: message),
  ];

  String draftText(WidgetTester tester) => tester
      .widget<TextField>(find.byKey(const Key('session-detail-prompt-input')))
      .controller!
      .text;

  testWidgets('a selection across paragraphs is quoted line by line', (
    tester,
  ) async {
    useRoomyTestViewport(tester);
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map<Object?, Object?>)['text'] as String?;
        }
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await tester.pumpWidget(
      buildSessionDetailTestPage(
        events: events(const [
          AgentMessage(
            id: 'reply',
            type: AgentMessageType.modelOutput,
            raw: {'type': 'model-output', 'key': 'reply', 'text': reply},
          ),
        ]),
      ),
    );
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('session-detail-prompt-input')),
      'About this:',
    );
    await tester.pumpAndSettle();

    await selectReply(tester);
    await tester.tap(find.text('Copy'));
    await tester.pumpAndSettle();
    expect(copied, contains(' inside.\n\nSecond paragraph.\n\n'));
    expect(copied, matches(RegExp(r'one\n\S+ ?two?$')));

    await selectReply(tester);
    await tester.tap(find.text('Quote'));
    await tester.pumpAndSettle();
    final draft = draftText(tester);
    expect(draft, startsWith('About this:\n\n> First paragraph with '));
    expect(draft, contains('\n>\n> Second paragraph.\n>\n> '));
    expect(draft, endsWith('\n\n'));
    expect(find.text('Quote'), findsNothing);
    expect(
      tester
          .widget<TextField>(
            find.byKey(const Key('session-detail-prompt-input')),
          )
          .focusNode
          ?.hasFocus,
      isTrue,
    );
  });

  testWidgets('expanded tool output can be quoted', (tester) async {
    useRoomyTestViewport(tester);
    await tester.pumpWidget(
      buildSessionDetailTestPage(
        events: events(const [
          AgentMessage(
            id: 'tool',
            type: AgentMessageType.toolResult,
            raw: {
              'type': 'tool-result',
              'callId': 'quote-tool',
              'toolClass': 'execute',
              'semantic': {
                'kind': 'command',
                'command': 'make check',
                'state': 'failed',
                'stderr': {'text': 'missing separator'},
              },
              'result': 'missing separator',
            },
          ),
        ]),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('tool-quote-tool-details')));
    await tester.pumpAndSettle();

    await tester.longPressAt(
      tester.getTopLeft(find.text('missing separator').last) +
          const Offset(8, 8),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Quote'));
    await tester.pumpAndSettle();
    expect(draftText(tester), startsWith('> '));
  });
}
