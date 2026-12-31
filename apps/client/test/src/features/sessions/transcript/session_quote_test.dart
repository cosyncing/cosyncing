import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_quote.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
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
        'title': 'Reply to quote',
        'status': 'idle',
        'attachMode': 'observe',
      }),
    ),
    for (final (index, message) in messages.indexed)
      MessageWireEvent(seq: index + 1, message: message),
  ];

  /// The clipboard as the app last wrote it.
  String? Function() captureCopies(WidgetTester tester) {
    String? copied;
    final messenger = tester.binding.defaultBinaryMessenger
      ..setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map<Object?, Object?>)['text'] as String?;
        }
        return null;
      });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    return () => copied;
  }

  /// The place just after the first [offset] characters of the drawn text that
  /// contains [text], on the line's middle.
  Offset caret(WidgetTester tester, String text, int offset) {
    final paragraph = tester.renderObject<RenderParagraph>(
      find
          .byWidgetPredicate(
            (widget) =>
                widget is RichText && widget.text.toPlainText().contains(text),
          )
          .first,
    );
    final start = paragraph.text.toPlainText().indexOf(text);
    final position = TextPosition(offset: start + offset);
    return paragraph.localToGlobal(
      paragraph.getOffsetForCaret(position, Rect.zero) +
          Offset(0, paragraph.getFullHeightForCaret(position) / 2),
    );
  }

  /// Copies what is selected in the conversation.
  void copySelection(WidgetTester tester) => tester
      .state<SelectionAreaState>(
        find.ancestor(
          of: find.byKey(const Key('session-detail-chat-scroll')),
          matching: find.byType(SelectionArea),
        ),
      )
      .selectableRegion
      // No public test hook exposes the selected content.
      // ignore: deprecated_member_use
      .copySelection(SelectionChangedCause.toolbar);

  /// Shows [text] as a reply, selects from [start] to [end] and copies it.
  Future<String?> copyFromReply(
    WidgetTester tester,
    String text, {
    required (String, int) start,
    required (String, int) end,
  }) async {
    useRoomyTestViewport(tester);
    final copied = captureCopies(tester);
    await tester.pumpWidget(
      buildSessionDetailTestPage(
        events: events([
          AgentMessage(
            id: 'reply',
            type: AgentMessageType.modelOutput,
            raw: {'type': 'model-output', 'key': 'reply', 'text': text},
          ),
        ]),
      ),
    );
    await tester.pumpAndSettle();
    // What scrolls inside a message joins the selection a frame later. The app
    // draws that frame for some other reason; a test has to ask for it.
    for (var frame = 0; frame < 3; frame++) {
      tester.binding.scheduleFrame();
      await tester.pump();
    }
    final gesture = await tester.startGesture(
      caret(tester, start.$1, start.$2),
      kind: PointerDeviceKind.mouse,
    );
    await gesture.moveTo(caret(tester, end.$1, end.$2));
    await gesture.up();
    await tester.pumpAndSettle();
    copySelection(tester);
    await tester.pumpAndSettle();
    return copied();
  }

  String draftText(WidgetTester tester) => tester
      .widget<TextField>(find.byKey(const Key('session-detail-prompt-input')))
      .controller!
      .text;

  testWidgets('a selection across paragraphs is quoted line by line', (
    tester,
  ) async {
    useRoomyTestViewport(tester);
    final copied = captureCopies(tester);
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
    expect(copied(), reply.trimRight());

    await selectReply(tester);
    await tester.tap(find.text('Quote'));
    await tester.pumpAndSettle();
    final draft = draftText(tester);
    expect(
      draft,
      'About this:\n'
      '\n'
      '> First paragraph with [a link](https://example.com) inside.\n'
      '>\n'
      '> Second paragraph.\n'
      '>\n'
      '> - one\n'
      '> - two\n'
      '\n',
    );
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

  testWidgets('a fast drag up into a reply copies the paragraphs it jumped', (
    tester,
  ) async {
    useRoomyTestViewport(tester);
    final copied = captureCopies(tester);
    AgentMessage said(String key, String text) => AgentMessage(
      id: key,
      type: AgentMessageType.modelOutput,
      raw: {'type': 'model-output', 'key': key, 'text': text},
    );
    await tester.pumpWidget(
      buildSessionDetailTestPage(
        events: events([
          said('a', 'First part.\n\nSecond part.\n\n- third\n- fourth'),
          said('b', 'The next reply.'),
        ]),
      ),
    );
    await tester.pumpAndSettle();
    final gesture = await tester.startGesture(
      caret(tester, 'The next reply.', 15),
      kind: PointerDeviceKind.mouse,
    );
    await gesture.moveBy(const Offset(-8, 0));
    await tester.pump();
    await gesture.moveTo(caret(tester, 'First part.', 6));
    await gesture.up();
    await tester.pumpAndSettle();
    copySelection(tester);
    await tester.pumpAndSettle();
    expect(
      copied(),
      'part.\n\nSecond part.\n\n- third\n- fourth\n\nThe next reply.',
    );
  });

  testWidgets('a whole reply is copied as it was written', (tester) async {
    const written = r'''
## Release plan

Read **the [guide](https://example.com/guide)** and run `make`.

* one \* two
  1. nested

---

> quoted

| Name | Value |
|:--|--:|
| a | `b` |

```sh
make all
```

Done.''';
    expect(
      await copyFromReply(
        tester,
        written,
        start: ('Release plan', 0),
        end: ('Done.', 5),
      ),
      written,
    );
  });

  group('part of a reply is copied as Markdown', () {
    const prose =
        'Start **bold words** here.\n'
        '\n'
        'See [the docs](https://example.com) and `some code` now.';
    const blocks =
        '- first item\n'
        '- second item\n'
        '  - deep one\n'
        '  - deep two\n'
        '\n'
        '| Name | Value |\n'
        '|---|--:|\n'
        '| alpha | beta |\n'
        '\n'
        '```sh\n'
        'make all\n'
        '```';

    const formulas =
        r'The root $\sqrt{x}$ is **small**.'
        '\n\n'
        r'$$y = 1$$'
        '\n\n'
        'The table:\n\n'
        '| Sum |\n|---|\n'
        r'| $\frac{1}{z}$ |';

    for (final (name, text, start, end, expected) in [
      (
        'marks stay in pairs and a cut link keeps its address',
        prose,
        ('bold words', 5),
        ('the docs', 3),
        '**words** here.\n\nSee [the](https://example.com)',
      ),
      (
        'a whole link keeps its address',
        prose,
        ('the docs', 0),
        ('the docs', 8),
        '[the docs](https://example.com)',
      ),
      (
        "part of a link's label is only words",
        prose,
        ('the docs', 4),
        ('the docs', 8),
        'docs',
      ),
      (
        'code by itself has no backticks',
        prose,
        ('some code', 0),
        ('some code', 9),
        'some code',
      ),
      (
        'code with the words around it has them',
        prose,
        ('some code', 5),
        (' now.', 4),
        '`code` now',
      ),
      (
        'one list item is only its words',
        blocks,
        ('second item', 0),
        ('second item', 11),
        'second item',
      ),
      (
        'nested items start at the margin',
        blocks,
        ('deep one', 0),
        ('deep two', 4),
        '- deep one\n- deep',
      ),
      (
        'part of a table is still a table',
        blocks,
        ('Value', 0),
        ('alpha', 5),
        '|  | Value |\n| --- | --: |\n| alpha |  |',
      ),
      (
        'part of a formula is all of it',
        formulas,
        (r'$\sqrt{x}$', 2),
        (r'$\sqrt{x}$', 7),
        r'$\sqrt{x}$',
      ),
      (
        'words below a formula can be selected',
        formulas,
        ('The table:', 4),
        ('The table:', 9),
        'table',
      ),
      (
        'a formula in a table is copied too',
        formulas,
        (r'$\frac{1}{z}$', 0),
        (r'$\frac{1}{z}$', 13),
        r'$\frac{1}{z}$',
      ),
      (
        'formulas are copied with the words around them',
        formulas,
        ('The root ', 4),
        (r'$$y = 1$$', 6),
        'root \$\\sqrt{x}\$ is **small**.\n\n\$\$y = 1\$\$',
      ),
      (
        'code of a block by itself has no fence',
        blocks,
        ('make all', 0),
        ('make all', 8),
        'make all',
      ),
    ]) {
      testWidgets(name, (tester) async {
        expect(
          await copyFromReply(tester, text, start: start, end: end),
          expected,
        );
      });
    }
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
