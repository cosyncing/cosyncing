import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_viewer_pane.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_browser.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

SessionFilePreview _preview({
  String text = 'alpha\nbeta\ngamma',
  int? anchorLine,
  bool truncated = false,
  int size = 40,
}) => SessionFilePreview(
  path: 'lib/a.dart',
  displayName: 'a.dart',
  mimeType: 'text/x-dart; charset=utf-8',
  size: size,
  limit: 1024 * 1024,
  truncated: truncated,
  text: text,
  anchorLine: anchorLine,
);

/// The first part of a JSON file, which is no whole document to show as a tree.
SessionFilePreview _json(String text) => SessionFilePreview(
  path: 'out/result.json',
  displayName: 'result.json',
  mimeType: 'application/json',
  size: 4 * 1024 * 1024,
  limit: 1024 * 1024,
  truncated: true,
  text: text,
);

SessionFilePreview _markdown({required String text}) => SessionFilePreview(
  path: 'docs/notes.md',
  displayName: 'notes.md',
  mimeType: 'text/markdown',
  size: text.length,
  limit: 1024 * 1024,
  truncated: false,
  text: text,
);

Widget _host(
  FileViewerContent content, {
  Brightness brightness = Brightness.light,
  Locale locale = const Locale('en'),
  VoidCallback? onClose,
  VoidCallback? onRetry,
  Future<void> Function()? onDownload,
  Future<bool> Function()? onOpenWith,
  double width = 700,
}) {
  const spec = kAppPalette;
  return MaterialApp(
    locale: locale,
    localizationsDelegates: AppLocalizations.localizationsDelegates,
    supportedLocales: AppLocalizations.supportedLocales,
    theme: ThemeData(
      brightness: brightness,
      extensions: [
        if (brightness == Brightness.dark) spec.dark else spec.light,
      ],
    ),
    home: Scaffold(
      body: SizedBox(
        width: width,
        height: 400,
        child: FileViewerPane(
          content: content,
          sessionLabel: 'codex · refactor auth',
          toolColor: spec.light.toolCodex,
          onClose: onClose,
          onRetry: onRetry,
          onDownload: onDownload,
          onOpenWith: onOpenWith,
        ),
      ),
    ),
  );
}

void main() {
  group('FileViewerPane', () {
    testWidgets('holds no ticker — a file is never busy', (tester) async {
      await tester.pumpWidget(_host(FileViewerSource(preview: _preview())));
      await tester.pump();
      // The behaviour contract from the design: no pulse, no spinner, no
      // animation of any kind. A ticker here is the first way that breaks.
      expect(tester.binding.transientCallbackCount, 0);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.byType(LinearProgressIndicator), findsNothing);
    });

    testWidgets('loading is a skeleton, never a spinner', (tester) async {
      await tester.pumpWidget(
        _host(
          const FileViewerReading(path: 'lib/a.dart', displayName: 'a.dart'),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-skeleton')), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      // The header has already painted, so the name and path do not pop in.
      expect(find.byKey(const Key('file-viewer-name')), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-path')), findsOneWidget);
      expect(tester.binding.transientCallbackCount, 0);
    });

    testWidgets('a narrow pane keeps the name whole and drops the owner', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview()), width: 420),
      );
      await tester.pump();

      // 420dp is the split pane's default width, and this is what it looked
      // like in a browser: two bare Flexibles shared the row equally, so a
      // session label ellipsized the file name — the one thing in this header
      // a reader is looking for.
      expect(find.byKey(const Key('file-viewer-name')), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-owner')), findsNothing);
      expect(
        tester.widget<Text>(find.byKey(const Key('file-viewer-name'))).data,
        'a.dart',
      );
    });

    testWidgets('a wide pane names the owning session too', (tester) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview()), width: 720),
      );
      await tester.pump();

      expect(find.byKey(const Key('file-viewer-owner')), findsOneWidget);
    });

    testWidgets('the header stays put while the body scrolls', (tester) async {
      final lines = List<String>.generate(400, (i) => 'line $i');
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(text: lines.join('\n')))),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-name')), findsOneWidget);

      await tester.drag(
        find.byKey(const Key('file-viewer-lines')),
        const Offset(0, -2000),
      );
      await tester.pump();

      // Defect 5 in the spec: the dialog's metadata scrolled away and left no
      // header. Nothing in this header may scroll.
      expect(find.byKey(const Key('file-viewer-name')), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-path')), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-read-only')), findsOneWidget);
    });

    testWidgets('the gutter is pinned and the long line reaches its end', (
      tester,
    ) async {
      final wide = 'x' * 400;
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(text: 'short\n$wide'))),
      );
      await tester.pump();
      // These pin the unwrapped layout, which is one tap from the default.
      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pump();

      final pane = tester.getRect(find.byKey(const Key('file-viewer-pane')));
      final gutterBefore = tester.getTopLeft(
        find.byKey(const Key('file-viewer-gutter')),
      );
      // The premise: this line really does run off the right edge, so the
      // assertions below are about scrolling rather than about a short line.
      expect(
        tester.getRect(find.text(wide)).right,
        greaterThan(pane.right),
      );

      // Drag the pane, not the code list: the list is wider than the viewport,
      // so its own centre sits in the clipped region and a drag aimed there
      // silently misses.
      await tester.drag(
        find.byKey(const Key('file-viewer-pane')),
        const Offset(-5000, 0),
      );
      await tester.pump();

      // D-3: one horizontal axis for the whole body, and the gutter is not on
      // it. Per-line scrolling would destroy the column alignment that is the
      // entire point of having a gutter.
      expect(
        tester.getTopLeft(find.byKey(const Key('file-viewer-gutter'))),
        gutterBefore,
      );

      // contentWidth is a measured monospace advance, not an estimate, so the
      // end of the longest line lands its trailing pad from the edge. Under-
      // measure and the tail is unreachable; over-measure and the pane scrolls
      // into empty space. The tolerance is for the per-glyph pixel hack in
      // TextPainter.width, which rounds up and so accumulates a fraction of a
      // pixel of slack over a long line — erring the safe way.
      expect(
        pane.right - tester.getRect(find.text(wide)).right,
        closeTo(16.0, 1.0),
      );
    });

    testWidgets('a line too long for one row continues below, numbered once', (
      tester,
    ) async {
      // One 2,500-unit line between two short ones: five rows, three numbers.
      final a = 'a' * fileSourceRowCodeUnits;
      final b = 'b' * fileSourceRowCodeUnits;
      final c = 'c' * 500;
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _preview(text: 'short\n$a$b$c\nend', anchorLine: 3),
          ),
        ),
      );
      await tester.pump();

      for (final row in [a, b, c]) {
        expect(find.text(row), findsOneWidget);
      }
      for (final number in ['1', '2', '3']) {
        expect(find.text(number), findsOneWidget, reason: 'line $number');
      }
      expect(find.text('4'), findsNothing, reason: 'rows are not lines');
      expect(
        tester
            .widget<Text>(find.byKey(const Key('file-viewer-anchor-number')))
            .data,
        '3',
        reason: 'the anchor still names its source line',
      );

      // The scroll extent is one row wide, not one line: no layout holds the
      // whole line however long it is.
      final painter = TextPainter(
        text: TextSpan(
          text: '0',
          style: fileSourceCodeStyle(
            tester.element(find.byType(FileViewerPane)),
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      addTearDown(painter.dispose);
      expect(
        tester
            .widget<SizedBox>(find.byKey(const Key('file-viewer-content')))
            .width,
        closeTo(fileSourceRowCodeUnits * painter.width + 16, 0.01),
      );

      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pump();
      // Wrapped, each row wraps on its own; the later ones are simply not
      // built until they scroll in, which is the point.
      expect(find.text(a), findsOneWidget);
      expect(find.text('2'), findsOneWidget, reason: 'numbered once wrapped');
      expect(tester.takeException(), isNull);
    });

    testWidgets('Download is in the header, and folds beside the toggle on a '
        'phone', (tester) async {
      var downloads = 0;
      var pending = Completer<void>();
      Future<void> download() {
        downloads++;
        return pending.future;
      }

      await tester.pumpWidget(
        _host(
          FileViewerSource(preview: _preview()),
          onDownload: download,
          onOpenWith: () async => true,
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('file-viewer-download')));
      await tester.pump();
      await tester.tap(find.byKey(const Key('file-viewer-download')));
      await tester.pump();
      expect(downloads, 1, reason: 'a start in flight is not queued twice');
      pending.complete();
      await tester.pump();

      // Bytes the pane will not preview still download.
      await tester.pumpWidget(
        _host(
          const FileViewerUnsupported(
            path: 'build/app.zip',
            displayName: 'app.zip',
            typeLabel: 'application/zip',
            size: 2048,
          ),
          onDownload: download,
        ),
      );
      await tester.pump();
      pending = Completer<void>()..complete();
      await tester.tap(find.byKey(const Key('file-viewer-download')));
      await tester.pump();
      expect(downloads, 2);

      // Nothing to fetch while reading, or once the file has gone.
      for (final content in const [
        FileViewerReading(path: 'a.md', displayName: 'a.md'),
        FileViewerGone(path: 'a.md', displayName: 'a.md'),
      ]) {
        await tester.pumpWidget(_host(content, onDownload: download));
        await tester.pump();
        expect(find.byKey(const Key('file-viewer-download')), findsNothing);
      }

      // A phone-width markdown header: the toggle plus three actions would
      // crowd out the name, so Copy, Download and Open with share one menu.
      await tester.pumpWidget(
        _host(
          FileViewerSource(preview: _markdown(text: '# Notes')),
          onDownload: download,
          onOpenWith: () async => true,
          onClose: () {},
          width: 360,
        ),
      );
      await tester.pump();
      expect(tester.takeException(), isNull, reason: 'no header overflow');
      expect(find.byKey(const Key('file-viewer-download')), findsNothing);
      expect(
        find.byKey(const Key('file-viewer-mode-rendered')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const Key('file-viewer-more')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('file-viewer-menu-copy')), findsOneWidget);
      expect(
        find.byKey(const Key('file-viewer-menu-open-with')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const Key('file-viewer-menu-download')));
      await tester.pumpAndSettle();
      expect(downloads, 3);
      expect(tester.takeException(), isNull);
    });

    testWidgets('the anchor is carried by the gutter, with no row wash', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(anchorLine: 2))),
      );
      await tester.pump();

      final tokens = kAppPalette.light;
      final number = tester.widget<Text>(
        find.byKey(const Key('file-viewer-anchor-number')),
      );
      expect(number.style?.color, tokens.accent);
      final edge = tester.widget<Container>(
        find.byKey(const Key('file-viewer-anchor-edge')),
      );
      expect(
        edge.color ?? (edge.decoration as BoxDecoration?)?.color,
        tokens.accent,
      );

      // accentSurface must never end up behind highlighted code: four light
      // themes have no headroom over the 4.5:1 syntax bar. If a wash is ever
      // re-added, this is where it gets caught.
      final washed = find.byWidgetPredicate(
        (w) => w is ColoredBox && w.color == tokens.accentSurface,
      );
      expect(washed, findsNothing);
    });

    testWidgets('the horizontal extent is the widest line plus its margin', (
      tester,
    ) async {
      // The rule this width comes from — that a CJK or emoji line is measured
      // rather than estimated — cannot be tested here: `flutter_test` paints
      // on a font where every glyph has the same advance, so the estimate and
      // the measurement agree and a revert stays green. It is pinned in
      // `file_source_content_width_test.dart` instead. What this pins is the
      // wiring: that the scrollable width is that function's answer, plus the
      // trailing margin, and not something else.
      const short = 'const a = 1;';
      const longest = '// a comment long enough to be the widest line here!!';
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(text: '$short\n$longest'))),
      );
      await tester.pump();
      // These pin the unwrapped layout, which is one tap from the default.
      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pump();

      final style = fileSourceCodeStyle(
        tester.element(find.byType(FileViewerPane)),
      );
      final painter = TextPainter(
        text: TextSpan(text: '0', style: style),
        textDirection: TextDirection.ltr,
      )..layout();
      addTearDown(painter.dispose);

      final content = tester.widget<SizedBox>(
        find.byKey(const Key('file-viewer-content')),
      );
      // `closeTo`, not equality: this holds exactly today only because ASCII
      // never reaches the painter, so both sides multiply one glyph advance.
      // The moment anything measures this line for real the two part company
      // around the fourth ulp, and an exact assert would fail on rounding
      // rather than on a defect.
      expect(content.width, closeTo(longest.length * painter.width + 16, 0.01));
    });

    testWidgets('the real measuring closure returns a usable width', (
      tester,
    ) async {
      // `fileSourceContentWidth` is covered with a fake measure; the closure
      // `_contentWidth` hands it is not. If that closure returned 0 — an
      // undisposed painter, a span built without the style, a layout that
      // never ran — a CJK-only file would collapse to `math.max(16, 1)` and
      // clip every line, and every test using the fake would stay green.
      //
      // The uniform test font is enough to catch it: a working painter still
      // returns roughly length × advance for a CJK run, which a broken one
      // does not.
      const cjk = '这是一个中文注释，说明这个函数的用途和边界情况';
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(text: cjk))),
      );
      await tester.pump();
      // These pin the unwrapped layout, which is one tap from the default.
      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pump();

      final painter = TextPainter(
        text: TextSpan(
          text: '0',
          style: fileSourceCodeStyle(
            tester.element(find.byType(FileViewerPane)),
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      addTearDown(painter.dispose);

      final content = tester.widget<SizedBox>(
        find.byKey(const Key('file-viewer-content')),
      );
      expect(content.width, closeTo(cjk.length * painter.width + 16, 0.01));
    });

    testWidgets('wrapped rows do not copy their line numbers', (tester) async {
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _preview(text: 'alpha alpha alpha\nbeta beta beta'),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pumpAndSettle();

      String? copied;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String?;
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

      // The keyboard's own route rather than `copySelection`, which is
      // deprecated: select everything, then invoke the copy intent Ctrl+C
      // resolves to, so this asserts what actually reaches the clipboard.
      tester
          .state<SelectableRegionState>(find.byType(SelectableRegion))
          .selectAll();
      await tester.pump();
      // A context BELOW the region: it registers its copy action inside its
      // own build, so the region's own element cannot see it.
      Actions.invoke(
        tester.element(find.byKey(const Key('file-viewer-lines'))),
        CopySelectionTextIntent.copy,
      );
      await tester.pumpAndSettle();

      // Non-wrap keeps the gutter outside the SelectionArea as a sibling;
      // wrapped rows cannot, so the numbers have to be excluded explicitly or
      // a drag across two lines interleaves them into the clipboard.
      expect(copied, isNotNull);
      expect(copied, contains('alpha'));
      expect(copied, contains('beta'));
      expect(copied, isNot(contains('1')));
      expect(copied, isNot(contains('2')));
    });

    testWidgets('source opens wrapped, and unwrapping pins the gutter', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview(text: 'a' * 300))),
      );
      await tester.pump();
      // Wrapped text has no horizontal axis, so there is nothing to pin a
      // separate gutter column against; the numbers ride beside their block.
      expect(find.byKey(const Key('file-viewer-gutter')), findsNothing);
      expect(find.byKey(const Key('file-viewer-lines')), findsOneWidget);
      expect(
        tester
            .widget<IconButton>(find.byKey(const Key('file-viewer-wrap')))
            .isSelected,
        isTrue,
      );

      await tester.tap(find.byKey(const Key('file-viewer-wrap')));
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-gutter')), findsOneWidget);

      // A navigation to a line opens unwrapped: its reveal is exact only on
      // uniform rows.
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: SessionFilePreview(
              path: 'lib/b.dart',
              displayName: 'b.dart',
              mimeType: 'text/x-dart',
              size: 40,
              limit: 1024 * 1024,
              truncated: false,
              text: 'a' * 300,
              anchorLine: 1,
            ),
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-gutter')), findsOneWidget);
    });

    testWidgets('a truncated read says so above the body', (tester) async {
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _preview(truncated: true, size: 4000000),
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-truncated')), findsOneWidget);
      // Names the lines that arrived and nothing else. A byte-capped read
      // carries the file's size but not its line count, so "the first 3 of
      // 183,204 lines" would be a number the client invented.
      expect(find.textContaining('first 3 lines'), findsOneWidget);
      expect(find.textContaining('of 3 lines'), findsNothing);
    });

    testWidgets('wrap is not offered on a state panel', (tester) async {
      await tester.pumpWidget(
        _host(const FileViewerGone(path: 'lib/a.dart', displayName: 'a.dart')),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-wrap')), findsNothing);
      expect(find.byKey(const Key('file-viewer-copy')), findsNothing);
    });

    testWidgets('a gone file keeps its path and offers a way back', (
      tester,
    ) async {
      var retried = 0;
      await tester.pumpWidget(
        _host(
          const FileViewerGone(path: 'lib/a.dart', displayName: 'a.dart'),
          onRetry: () => retried++,
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-gone')), findsOneWidget);
      expect(find.text('This file is gone'), findsOneWidget);
      // The tab never silently disappears, so the path must still be readable
      // — in the header, and again in the panel where it can be copied.
      expect(find.text('lib/a.dart'), findsNWidgets(2));
      // The panel's copyable path brings an EditableText with it; its cursor
      // ticker must stay unstarted, or a gone file quietly animates forever.
      // Asserted before the tap, since a button ripple is a real animation.
      expect(tester.binding.transientCallbackCount, 0);
      await tester.tap(find.text('Try again'));
      expect(retried, 1);
    });

    testWidgets('binary content is named, never rendered as mojibake', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(
          const FileViewerUnsupported(
            path: 'assets/logo.png',
            displayName: 'logo.png',
            typeLabel: 'image/png',
            size: 48000,
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-unsupported')), findsOneWidget);
      expect(find.textContaining('image/png'), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-lines')), findsNothing);
    });

    testWidgets('a closed gate is a panel, not a toast', (tester) async {
      await tester.pumpWidget(
        _host(
          const FileViewerGateClosed(
            path: 'lib/a.dart',
            displayName: 'a.dart',
            explanation: 'Enable features.httpWorkspaceBrowsing and restart.',
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-gate-closed')), findsOneWidget);
      expect(
        find.textContaining('features.httpWorkspaceBrowsing'),
        findsOneWidget,
      );
      expect(find.byType(SnackBar), findsNothing);
    });

    testWidgets('selection covers the body and never the chrome', (
      tester,
    ) async {
      await tester.pumpWidget(_host(FileViewerSource(preview: _preview())));
      await tester.pump();

      // The chrome sits under SelectionContainer.disabled so a drag that
      // starts on source cannot pull a header row in with it.
      expect(
        find.ancestor(
          of: find.byKey(const Key('file-viewer-name')),
          matching: find.byType(SelectionContainer),
        ),
        findsWidgets,
      );
      expect(
        find.ancestor(
          of: find.byKey(const Key('file-viewer-lines')),
          matching: find.byType(SelectionArea),
        ),
        findsOneWidget,
      );
    });

    testWidgets('a source language is highlighted and named', (tester) async {
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _preview(text: "final a = 'b'; // c"),
          ),
        ),
      );
      await tester.pump();

      // The chip is the renderer identity, not decoration.
      final chip = tester.widget<MetadataChip>(
        find.byKey(const Key('file-viewer-renderer')),
      );
      expect(chip.label, 'dart');

      final rich = tester
          .widgetList<Text>(
            find.descendant(
              of: find.byKey(const Key('file-viewer-lines')),
              matching: find.byType(Text),
            ),
          )
          .where((text) => text.textSpan != null);
      expect(rich, isNotEmpty);
      expect(
        find.byKey(const Key('file-viewer-highlighting-off')),
        findsNothing,
      );
    });

    testWidgets('a declined line says so, and shows no syntax spans', (
      tester,
    ) async {
      // One line past the 128 KB units bound. The text is complete and must
      // say so, rather than arriving as undifferentiated grey with no signal.
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _preview(text: 'final a = 1;\n${'a"x"' * 40000}'),
          ),
        ),
      );
      await tester.pump();

      expect(
        find.byKey(const Key('file-viewer-highlighting-off')),
        findsOneWidget,
      );
      expect(find.textContaining('complete'), findsOneWidget);
      final rich = tester
          .widgetList<Text>(
            find.descendant(
              of: find.byKey(const Key('file-viewer-lines')),
              matching: find.byType(Text),
            ),
          )
          .where((text) => text.textSpan != null);
      expect(rich, isEmpty);
    });

    testWidgets('the first part of JSON on one line opens laid out, with the '
        'file under Source', (tester) async {
      final clipboard = <String>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            clipboard.add((call.arguments as Map)['text'] as String);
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
      const source =
          r'{"id":1.0,"id":"a,\"{","none":{},"list":[1,2],'
          '"deep":[{"on":true,"text":"a value long enough to need its line"}]}';
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _json(source)), width: 800),
      );
      await tester.pump();

      List<String> shown() => [
        for (final text in tester.widgetList<Text>(
          find.descendant(
            of: find.byKey(const Key('file-viewer-lines')),
            matching: find.byWidgetPredicate(
              (widget) => widget is Text && widget.textSpan != null,
            ),
          ),
        ))
          text.textSpan!.toPlainText(),
      ];
      // Every token as written: `1.0`, the repeated key and the escape.
      expect(shown(), [
        '{',
        '  "id": 1.0,',
        r'  "id": "a,\"{",',
        '  "none": {},',
        '  "list": [1, 2],',
        '  "deep": [',
        '    {',
        '      "on": true,',
        '      "text": "a value long enough to need its line"',
        '    }',
        '  ]',
        '}',
      ]);
      expect(find.byKey(const Key('file-viewer-wrap')), findsOneWidget);

      final tokens = kAppPalette.light;
      final entry = tester
          .widgetList<Text>(find.byType(Text))
          .map((text) => text.textSpan)
          .whereType<TextSpan>()
          .singleWhere((span) => span.toPlainText() == '      "on": true,');
      Color? colorOf(String text) => entry.children!
          .cast<TextSpan>()
          .singleWhere((span) => span.text == text)
          .style
          ?.color;
      expect(colorOf('"on"'), tokens.syntaxName);
      expect(colorOf('true'), tokens.syntaxLiteral);

      await tester.tap(find.byKey(const Key('file-viewer-mode-source')));
      await tester.pump();
      expect(shown(), [source]);
      await tester.tap(find.byKey(const Key('file-viewer-copy')));
      await tester.pump();
      expect(clipboard, [source]);

      // One that already has its lines is shown as it is.
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _json('{\n$source\n}')), width: 800),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-mode-source')), findsNothing);
    });

    testWidgets('markdown offers both faces and code offers one', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _preview())),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-mode-source')), findsNothing);

      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _markdown(text: '# Title\n\nBody text.'),
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-mode-source')), findsOneWidget);
      expect(
        find.byKey(const Key('file-viewer-mode-rendered')),
        findsOneWidget,
      );
      // Fresh supported documents open rendered; Source stays one tap away.
      expect(find.byKey(const Key('file-viewer-rendered')), findsOneWidget);
      expect(find.text('Title'), findsOneWidget);
    });

    testWidgets('wrap is withdrawn in a rendered view', (tester) async {
      await tester.pumpWidget(
        _host(
          FileViewerSource(
            preview: _markdown(text: '# Title\n\nBody text.'),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('file-viewer-mode-source')));
      await tester.pump();
      expect(find.byKey(const Key('file-viewer-wrap')), findsOneWidget);

      await tester.tap(find.byKey(const Key('file-viewer-mode-rendered')));
      await tester.pump();

      // A rendered view reflows on its own; offering wrap there would be a
      // control that does nothing, and on a rendered diff it would lie.
      expect(find.byKey(const Key('file-viewer-wrap')), findsNothing);
      expect(find.byKey(const Key('file-viewer-rendered')), findsOneWidget);
      expect(find.byKey(const Key('file-viewer-lines')), findsNothing);
      expect(find.text('# Title'), findsNothing);
      expect(find.text('Title'), findsOneWidget);
    });

    testWidgets('a rendered document is copied as Markdown', (tester) async {
      const text =
          '# Title\n\nSee [the guide](https://example.com).\n\n- one\n- two';
      // The second one is long enough to be built block by block.
      for (final source in [text, '$text\n\n${'more ' * 7000}end']) {
        String? copied;
        final messenger = tester.binding.defaultBinaryMessenger
          ..setMockMethodCallHandler(SystemChannels.platform, (call) async {
            if (call.method == 'Clipboard.setData') {
              copied = (call.arguments as Map)['text'] as String?;
            }
            return null;
          });
        addTearDown(
          () => messenger.setMockMethodCallHandler(
            SystemChannels.platform,
            null,
          ),
        );
        await tester.pumpWidget(
          _host(FileViewerSource(preview: _markdown(text: source))),
        );
        await tester.pumpAndSettle();
        tester
            .state<SelectableRegionState>(find.byType(SelectableRegion))
            .selectAll();
        await tester.pump();
        Actions.invoke(
          tester.element(find.byKey(const Key('file-viewer-rendered'))),
          CopySelectionTextIntent.copy,
        );
        await tester.pumpAndSettle();
        expect(copied, startsWith(text));
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('a mode switch still holds no ticker', (tester) async {
      await tester.pumpWidget(
        _host(FileViewerSource(preview: _markdown(text: '# Title'))),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('file-viewer-mode-source')));
      await tester.pumpAndSettle();
      expect(tester.binding.transientCallbackCount, 0);
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });

    testWidgets('renders in zh without a hard-coded English string', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(
          const FileViewerGone(path: 'lib/a.dart', displayName: 'a.dart'),
          locale: const Locale('zh'),
          brightness: Brightness.dark,
        ),
      );
      await tester.pump();
      expect(find.text('该文件已不存在'), findsOneWidget);
      expect(find.text('This file is gone'), findsNothing);
    });
  });
}
