import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_media_source.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_file_service.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_preview_html_policy.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_browser.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_pane_body.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_pane_key.dart';
import 'package:cosyncing_client/src/features/transfers/data/local_transfer_file_opener.dart';
import 'package:flutter/gestures.dart' show PointerDeviceKind, kSecondaryButton;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart'
    as video;
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart'
    as html;

import '../support/feature/app_driver.dart';
import '../support/feature/composer_driver.dart';
import '../support/feature/cosyncing_app.dart';
import '../support/feature/fake_os_notifications.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/session_driver.dart';
import '../support/notification_test_support.dart';
import '../support/session_detail_page_test_harness.dart'
    show
        FakeSessionArtifactFileService,
        RecordingSessionDetailTransferFileOpener;

void main() {
  featureTest(
    'phone Back from a document opened in Files returns to Files, then chat, '
    'then Overview',
    (f) async {
      final broker = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'File review');
      await f.storage.seedServer(broker);
      final app = await f.launch(
        viewport: FeatureViewport.phone,
        overrides: [
          sessionFileBrowserRepositoryProvider.overrideWith(
            (ref) async => _TextWorkspace(),
          ),
        ],
      );
      await app.tapKey('workspace-open-drawer');
      await app.openFromRoster('s1', cwd: '/work/studio');
      final files = find.byKey(const Key('session-detail-tab-panel-files'));
      final chat = find.byKey(const Key('session-detail-tab-panel-chat'));
      final document = find.byKey(const Key('file-viewer-pane'));
      Future<void> systemBack() async {
        await app.tester.binding.handlePopRoute();
        await app.settle();
      }

      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-files');
      // The bar's search narrows the folder by name.
      Finder row(String name) =>
          find.byKey(ValueKey('session-detail-files-row-$name'));
      await app.tapKey('session-detail-find');
      await app.enterText(
        find.byKey(const Key('session-detail-files-narrow')),
        'PLAN',
      );
      expect(row('plan.md'), findsOneWidget);
      expect(row('notes.md'), findsNothing);
      await app.tapKey('session-detail-find');
      expect(row('notes.md'), findsOneWidget);
      await app.tapKey('session-detail-files-row-plan.md');
      await app.pumpUntil(
        () => document.evaluate().isNotEmpty,
        reason: 'the document opens from the Files list',
      );
      // One bar for both: the session's, with the name of the file. What the
      // file is stands in its menu.
      Finder inside(String key, String text) => find.descendant(
        of: find.byKey(Key(key)),
        matching: find.text(text),
      );
      expect(
        inside('session-detail-view-title', 'plan.md').evaluate(),
        isNotEmpty,
      );
      expect(find.byKey(const Key('file-viewer-name')), findsNothing);
      await app.tapKey('file-viewer-more');
      expect(
        app.tester
            .widget<Text>(find.byKey(const Key('file-viewer-facts')))
            .data,
        'Markdown · 40 bytes · Read-only',
      );
      await app.tapKey('file-viewer-menu-copy');
      await systemBack();
      expect(document, findsNothing);
      expect(files, findsOneWidget, reason: 'Back returns to the list first');
      await systemBack();
      expect(files, findsNothing);
      expect(chat, findsOneWidget);
      await systemBack();
      expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
    },
  );

  featureTest(
    'phone retains documents across chat and restart; close notices expire '
    'and preserve accessible Undo',
    (f) async {
      final broker = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'File review');
      await f.storage.seedServer(broker);
      var app = await f.launch(
        viewport: FeatureViewport.phone,
        overrides: [
          sessionFileBrowserRepositoryProvider.overrideWith(
            (ref) async => _TextWorkspace(),
          ),
        ],
      );
      await app.tapKey('workspace-open-drawer');
      await app.openFromRoster('s1', cwd: '/work/studio');
      expect(find.byKey(const Key('session-detail-files')), findsOneWidget);
      final semantics = f.tester.ensureSemantics();
      try {
        await app.settle();
        expect(
          app.tester
              .getSemantics(find.byKey(const Key('session-detail-files')))
              .label,
          'Files',
        );
      } finally {
        semantics.dispose();
      }
      Future<void> openFile(String name) async {
        await app.tapKey('session-detail-files');
        await app.tap(find.text(name).last);
      }

      await app.enterText(
        find.byKey(const Key('session-detail-prompt-input')),
        'Keep my draft',
      );
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-files');
      await app.tapKey('session-detail-files-row-plan.md');
      await app.pumpUntil(
        () => find
            .byKey(const Key('file-viewer-mode-rendered'))
            .evaluate()
            .isNotEmpty,
        reason: 'shared Markdown reader opens',
      );
      expect(find.byKey(const Key('session-detail-files')), findsOneWidget);
      expect(find.byKey(const Key('session-file-page')), findsNothing);
      final rendered = find.byKey(const Key('file-viewer-rendered'));
      await app.tester.drag(rendered, const Offset(0, -260));
      await app.settle();
      final renderedOffset = app.tester
          .widget<ListView>(rendered)
          .controller!
          .offset;
      expect(renderedOffset, greaterThan(0));
      await app.tapKey('file-viewer-mode-source');
      final source = find.byKey(const Key('file-viewer-lines'));
      await app.tester.drag(source, const Offset(0, -180));
      await app.settle();
      final sourceOffset = app.tester
          .widget<ListView>(source)
          .controller!
          .offset;
      await app.tapKey('file-viewer-mode-rendered');
      expect(
        app.tester.widget<ListView>(rendered).controller!.offset,
        closeTo(renderedOffset, 2),
      );
      await app.tapKey('file-viewer-mode-source');
      expect(
        app.tester.widget<ListView>(source).controller!.offset,
        closeTo(sourceOffset, 2),
      );
      await app.tapKey('session-detail-files');
      await app.tap(find.byTooltip('Pin file'));
      await app.dismissModal();
      // Back to the folder it was opened from, then to the chat.
      await app.tapKey('session-detail-view-back');
      await app.tapKey('session-detail-view-back');
      expect(find.text('Keep my draft'), findsOneWidget);
      await openFile('plan.md');
      expect(
        app.tester.widget<ListView>(source).controller!.offset,
        closeTo(sourceOffset, 2),
      );
      app.tester.view.physicalSize = const Size(1440, 900);
      await app.settle();
      expect(find.byKey(const Key('file-tabs-strip')), findsOneWidget);
      expect(
        app.tester.widget<ListView>(source).controller!.offset,
        closeTo(sourceOffset, 2),
      );
      app.tester.view.physicalSize = FeatureViewport.phone.size;
      await app.settle();
      expect(
        app.tester.widget<ListView>(source).controller!.offset,
        closeTo(sourceOffset, 2),
      );
      await app.tapKey('session-detail-files');
      await app.tapKey('open-files-browse');
      await app.tapKey('session-detail-files-row-notes.md');
      await app.tapKey('session-detail-files');
      await app.tap(find.byTooltip('Pin file'));
      await app.dismissModal();
      await openFile('plan.md');
      await app.closeFile();
      await app.tap(find.text('Undo'));
      final panes = app.container
          .read(filePanesControllerProvider)
          .requireValue;
      expect(panes.pinned, hasLength(2));
      expect(panes.modes.values, contains('source'));
      app.tester.view.physicalSize = const Size(1440, 900);
      await app.settle();
      final tabs = find.byKey(const Key('file-tabs-strip'));
      final right = app.tester.getRect(tabs);
      final overview = app.tester.getRect(
        find.byKey(const Key('workspace-overview-tab')),
      );
      // Both strips are one band, and the Overview button a tab in it.
      expect(right.height, 40);
      expect(overview.size, const Size.square(32));
      expect(overview.center.dy, right.center.dy);
      expect(
        app.tester
            .getCenter(find.byKey(const Key('workspace-close-all-tabs')))
            .dy,
        right.center.dy,
      );
      Finder fileTab(String name) =>
          find.descendant(of: tabs, matching: find.text(name));
      await app.tap(fileTab('plan.md'));
      await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await app.tap(fileTab('notes.md'));
      await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      expect(find.byKey(const Key('file-close-selected-tabs')), findsOneWidget);
      await app.chord(
        LogicalKeyboardKey.keyW,
        modifiers: [LogicalKeyboardKey.controlLeft],
      );
      expect(
        app.container
            .read(filePanesControllerProvider)
            .requireValue
            .panes
            .map((pane) => pane.key),
        [
          const SessionPanelKey(
            session: SessionDetailKey(tool: 'codex', sessionId: 's1'),
            kind: SessionPanelKind.files,
          ).key,
        ],
      );
      expect(app.openTabKeys, ['codex/s1']);
      await app.tap(find.text('Undo'));
      final restored = app.container
          .read(filePanesControllerProvider)
          .requireValue;
      expect(
        restored.panes.whereType<FilePaneKey>().map((pane) => pane.key),
        panes.panes.map((pane) => pane.key),
      );
      expect(restored.pinned, panes.pinned);
      expect(restored.modes, panes.modes);

      // Mix session views with documents and overflow the split's tab row.
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-status');
      await app.tester.drag(
        find.byKey(const Key('workspace-file-split-sash')),
        const Offset(160, 0),
      );
      await app.settle();
      final beforeClose = app.container
          .read(filePanesControllerProvider)
          .requireValue;
      final closeAll = find.byKey(const Key('file-close-all-tabs'));
      final closePosition = app.tester.getCenter(closeAll);
      final position = app.tester
          .widget<ReorderableListView>(tabs)
          .scrollController!
          .position;
      final pointer = TestPointer(1, PointerDeviceKind.mouse);
      app.tester.binding.handlePointerEvent(
        pointer.hover(app.tester.getCenter(tabs)),
      );
      Future<void> wheel(Offset delta) async {
        app.tester.binding.handlePointerEvent(pointer.scroll(delta));
        await app.settle();
      }

      await wheel(const Offset(0, -1000));
      expect(position.maxScrollExtent, greaterThan(40));
      await wheel(const Offset(0, 40));
      expect(position.pixels, 40);
      await wheel(const Offset(-16, 0));
      expect(position.pixels, 24);
      await wheel(const Offset(0, -40));
      expect(position.pixels, 0);
      await wheel(const Offset(0, 1000));
      expect(position.pixels, position.maxScrollExtent);
      expect(app.tester.getCenter(closeAll), closePosition);
      app.tester.binding.handlePointerEvent(pointer.removePointer());

      await app.tap(closeAll);
      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
      expect(app.openTabKeys, ['codex/s1']);
      expect(find.text('Keep my draft'), findsOneWidget);
      await app.tap(find.text('Undo'));
      final reopened = app.container
          .read(filePanesControllerProvider)
          .requireValue;
      expect(reopened.panes, beforeClose.panes);
      expect(reopened.activeBySession, beforeClose.activeBySession);
      expect(reopened.pinned, beforeClose.pinned);
      expect(reopened.modes, beforeClose.modes);
      expect(find.byKey(const Key('file-close-selected-tabs')), findsNothing);
      await app.tap(fileTab('plan.md'));
      // The toolbar must still fit beside a filename in the narrowed split.
      expect(find.byTooltip('Rendered'), findsOneWidget);
      await app.tapKey('file-viewer-mode-rendered');
      expect(rendered, findsOneWidget);
      await app.tapKey('file-viewer-mode-source');
      expect(source, findsOneWidget);
      expect(app.tester.takeException(), isNull);
      app.tester.view.physicalSize = FeatureViewport.phone.size;
      await app.settle();
      app = await f.restart();
      await app.tapKey('workspace-open-drawer');
      await app.openFromRoster('s1', cwd: '/work/studio');
      await openFile('plan.md');
      expect(
        app.container.read(filePanesControllerProvider).requireValue.pinned,
        hasLength(2),
      );
      await app.tapKey('session-detail-files');
      Finder fileRow(String path) => find.ancestor(
        of: find.text(path).last,
        matching: find.byWidgetPredicate(
          (widget) => switch (widget.key) {
            ValueKey<String>(:final value) => value.startsWith('open-file-'),
            _ => false,
          },
        ),
      );
      await app.tap(
        find.descendant(
          of: fileRow('notes.md'),
          matching: find.byTooltip('Unpin file'),
        ),
      );
      // Pinned files stay open, and the way back is in sight at once.
      await app.tapKey('open-files-close-all');
      expect(
        app.container
            .read(filePanesControllerProvider)
            .requireValue
            .panes
            .whereType<FilePaneKey>(),
        hasLength(1),
      );
      expect(
        app.container.read(filePanesControllerProvider).requireValue.pinned,
        hasLength(1),
      );
      await app.tap(find.text('Undo'));
      expect(
        app.container
            .read(filePanesControllerProvider)
            .requireValue
            .panes
            .whereType<FilePaneKey>(),
        hasLength(2),
      );
      // System Back returns to the retained view before leaving the session.
      await openFile('plan.md');
      await app.tapKey('workspace-open-drawer');
      await app.tester.binding.handlePopRoute();
      await app.settle();
      expect(find.byKey(const Key('file-viewer-pane')), findsOneWidget);
      await app.tester.binding.handlePopRoute();
      await app.settle();
      expect(find.byKey(const Key('file-viewer-pane')), findsNothing);
      expect(find.byKey(const Key('session-detail-files')), findsOneWidget);

      // Pinned files stand first, also after a restart.
      for (final path in ['log.md', 'todo.md']) {
        await app.tapKey('session-detail-files');
        await app.tapKey('open-files-browse');
        await app.tapKey('session-detail-files-row-$path');
      }
      await app.tapKey('session-detail-files');
      List<String> visibleOrder() => app.tester
          .widgetList<Text>(
            find.descendant(
              of: find.byKey(const Key('open-files-sheet')),
              matching: find.byType(Text),
            ),
          )
          .map((text) => text.data ?? '')
          .where((text) => text.endsWith('.md'))
          .toList();
      expect(visibleOrder(), ['plan.md', 'notes.md', 'log.md', 'todo.md']);
      await app.tap(
        find.descendant(
          of: fileRow('log.md'),
          matching: find.byTooltip('Pin file'),
        ),
      );
      expect(visibleOrder(), ['plan.md', 'log.md', 'notes.md', 'todo.md']);
      await app.dismissModal();
      app = await f.restart();
      await app.tapKey('workspace-open-drawer');
      await app.openFromRoster('s1', cwd: '/work/studio');
      await app.tapKey('session-detail-files');
      expect(visibleOrder(), ['plan.md', 'log.md', 'notes.md', 'todo.md']);

      await app.dismissModal();
      await openFile('plan.md');
      await app.closeFile();
      await app.waitFor(find.text('Closed plan.md'));
      await app.waitForAbsent(find.byType(SnackBar));
      expect(find.text('plan.md'), findsNothing);

      await openFile('log.md');
      await app.closeFile();
      await app.waitFor(find.text('Closed log.md'));
      final closeNotice = find.descendant(
        of: find.byType(SnackBar),
        matching: find.byTooltip(
          MaterialLocalizations.of(
            app.tester.element(find.byType(SnackBar)),
          ).closeButtonTooltip,
        ),
      );
      await app.tap(closeNotice);
      await app.waitForAbsent(find.byType(SnackBar));
      expect(find.text('log.md'), findsNothing);

      app.tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(accessibleNavigation: true);
      addTearDown(
        app.tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await app.settle();
      await openFile('notes.md');
      await app.closeFile();
      await app.waitFor(find.text('Closed notes.md'));
      await app.elapse(const Duration(seconds: 8));
      expect(find.text('Closed notes.md'), findsOneWidget);
      await app.tap(find.text('Undo'));
      await app.waitForAbsent(find.byType(SnackBar));
      expect(find.byKey(const Key('file-viewer-pane')), findsOneWidget);
      expect(find.text('notes.md'), findsWidgets);
      expect(app.tester.takeException(), isNull);
    },
  );

  for (final outcome in [
    'ready',
    'late setup',
    'late cleanup',
    'stale error',
    'failure',
    'truncated',
    'incomplete',
  ]) {
    featureTest(
      'HTML owns only the visible native document ($outcome)',
      (f) async {
        final platform = _HtmlPlatform();
        final previous = html.WebViewPlatform.instance;
        html.WebViewPlatform.instance = platform;
        addTearDown(() {
          if (previous != null) html.WebViewPlatform.instance = previous;
        });
        final broker = f.network.add('http://studio.test:7734')
          ..addSession('s1', 'HTML review')
          ..addSession('s2', 'Other work');
        // A page past the preview cap renders from one complete read; when
        // that read cannot prove it has the whole file, Source stays.
        final files = _HtmlWorkspace()
          ..truncated = outcome == 'truncated' || outcome == 'incomplete'
          ..completeAvailable = outcome != 'incomplete';
        await f.storage.seedServer(broker);
        final app = await f.launch(
          overrides: [
            sessionFileBrowserRepositoryProvider.overrideWith(
              (ref) async => files,
            ),
          ],
        );
        await app.openFromRoster('s1', cwd: '/work/studio');
        expect(platform.controllers, isEmpty);
        await app.tapKey('session-detail-view-menu');
        await app.tapKey('session-detail-view-item-files');
        if (outcome == 'late setup') platform.pending = Completer<void>();
        platform.fail = outcome == 'failure';
        await app.tapKey('session-detail-files-row-report.html');
        if (outcome == 'incomplete') {
          await app.waitFor(find.byKey(const Key('file-viewer-truncated')));
          expect(files.completeReads, [completeHtmlDocumentMaxBytes]);
          expect(platform.controllers, isEmpty);
          expect(
            find.byKey(const Key('file-viewer-mode-rendered')),
            findsNothing,
          );
          expect(find.byKey(const Key('file-viewer-lines')), findsOneWidget);
          return;
        }
        await app.pumpUntil(
          () => platform.controllers.isNotEmpty,
          reason: 'native initialization begins',
        );
        final first = platform.controllers.single;
        if (outcome == 'failure') {
          await app.waitFor(find.byKey(const Key('file-viewer-render-failed')));
          expect(find.byKey(const Key('file-viewer-lines')), findsOneWidget);
          expect(
            platform.controllers,
            hasLength(1),
            reason: 'no initialization retry loop',
          );
          return;
        }
        if (outcome == 'late setup') {
          await app.tapKey('file-viewer-mode-source');
          platform.pending = null;
          await app.tapKey('file-viewer-mode-rendered');
          await app.pumpUntil(
            () =>
                platform.controllers.length == 2 &&
                platform.controllers.last.running,
            reason: 'replacement document opens',
          );
          final replacement = platform.controllers.last;
          first.pending!.complete();
          await app.pumpUntil(
            () => first.blanked,
            reason: 'late initialization is retired',
          );
          expect(first.documentLoads, 0);
          expect(
            replacement.running,
            isTrue,
            reason: 'stale cleanup cannot blank replacement',
          );
          await app.closeFile();
          await app.pumpUntil(
            () => replacement.blanked,
            reason: 'close destroys document',
          );
          return;
        }
        await app.pumpUntil(
          () => first.running,
          reason: 'HTML opens in Rendered',
        );
        expect(first.documentLoads, 1);
        if (outcome == 'truncated') {
          expect(files.completeReads, [completeHtmlDocumentMaxBytes]);
          expect(
            first.page,
            contains('textContent=42'),
            reason: 'the document runs from its complete bytes',
          );
          expect(find.byKey(const Key('file-viewer-truncated')), findsNothing);
          await app.closeFile();
          return;
        }
        if (outcome == 'stale error') {
          first.delegate!.failed!(
            const html.WebResourceError(
              errorCode: -1,
              description: 'fixture failure',
              isForMainFrame: true,
            ),
          );
          for (final state in [
            AppLifecycleState.inactive,
            AppLifecycleState.hidden,
            AppLifecycleState.inactive,
            AppLifecycleState.resumed,
          ]) {
            app.tester.binding.handleAppLifecycleStateChanged(state);
          }
          await app.pumpUntil(
            () =>
                platform.controllers.last != first &&
                platform.controllers.last.running,
            reason: 'successor survives an old deferred render failure',
          );
          expect(
            find.byKey(const Key('file-viewer-render-failed')),
            findsNothing,
          );
          await app.closeFile();
          return;
        }

        if (outcome == 'late cleanup') {
          first.cleanup = Completer<void>();
          await app.tapKey('file-viewer-mode-source');
          await app.tapKey('file-viewer-mode-rendered');
          await app.pumpUntil(
            () =>
                platform.controllers.last != first &&
                platform.controllers.last.running,
            reason: 'reopen before teardown completes',
          );
          final replacement = platform.controllers.last;
          first.cleanup!.complete();
          await app.pumpUntil(
            () => first.blanked,
            reason: 'retired controller finishes teardown',
          );
          expect(replacement.running, isTrue);
          await app.closeFile();
          return;
        }

        expect(
          await first.delegate!.navigate!(
            const html.NavigationRequest(
              url: 'https://example.test/',
              isMainFrame: false,
            ),
          ),
          html.NavigationDecision.prevent,
        );
        // The page's own localStorage is the one state that outlives its
        // document. Only the wrapper's tagged snapshot reaches the store.
        final channel = first.channels.single;
        expect(channel.name, interactiveHtmlStorageChannel);
        channel.onMessageReceived(
          const html.JavaScriptMessage(message: '{"wc-d1":"untagged"}'),
        );
        channel.onMessageReceived(
          const html.JavaScriptMessage(
            message:
                '$interactiveHtmlStorageMessagePrefix'
                '{"wc-d1":"Ship it","wc-done":"1"}',
          ),
        );
        app.tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.inactive,
        );
        await app.settle();
        app.tester.view.physicalSize = const Size(1500, 920);
        await app.settle();
        expect(
          platform.controllers,
          hasLength(1),
          reason: 'focus and resize retain document',
        );
        files.text = files.text.replaceAll('Run', 'New');
        final pane = app.container
            .read(filePanesControllerProvider)
            .requireValue
            .panes
            .whereType<FilePaneKey>()
            .single;
        app.container.invalidate(filePaneReadProvider(pane));
        await app.pumpUntil(
          () =>
              platform.controllers.length == 2 &&
              platform.controllers.last.running,
          reason: 'actual content revision replaces the document once',
        );
        expect(first.blanked, isTrue);
        await app.settle();
        expect(platform.controllers, hasLength(2));
        final revised = platform.controllers.last;
        expect(revised.page, contains('Ship it'));
        expect(revised.page, isNot(contains('untagged')));
        await app.tapKey('file-viewer-mode-source');
        await app.pumpUntil(
          () => revised.blanked,
          reason: 'Source destroys execution',
        );
        await app.tapKey('file-viewer-mode-rendered');
        await app.pumpUntil(
          () => platform.controllers.last.running,
          reason: 'Rendered recreates',
        );
        final second = platform.controllers.last;
        app.tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.hidden,
        );
        app.tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.paused,
        );
        await app.pumpUntil(
          () => second.blanked,
          reason: 'background destroys execution',
        );
        for (final state in [
          AppLifecycleState.hidden,
          AppLifecycleState.inactive,
          AppLifecycleState.resumed,
        ]) {
          app.tester.binding.handleAppLifecycleStateChanged(state);
        }
        await app.pumpUntil(
          () =>
              platform.controllers.last != second &&
              platform.controllers.last.running,
          reason: 'foreground recreates',
        );
        final third = platform.controllers.last;
        await app.openFromRoster('s2');
        await app.pumpUntil(
          () => third.blanked,
          reason: 'retained hidden session owns no document',
        );
        await app.tap(app.tab('s1'));
        await app.pumpUntil(
          () =>
              platform.controllers.last != third &&
              platform.controllers.last.running,
          reason: 'returning recreates',
        );
        await app.closeFile();
        await app.pumpUntil(
          () => platform.controllers.every((c) => c.blanked),
          reason: 'all owned documents retired',
        );
        final closed = platform.controllers.length;
        await app.tapKey('session-detail-files-row-report.html');
        await app.pumpUntil(
          () =>
              platform.controllers.length > closed &&
              platform.controllers.last.running,
          reason: 'reopen after close',
        );
        expect(
          platform.controllers.last.page,
          contains('Ship it'),
          reason: 'close and reopen keep the page storage',
        );
        await app.closeFile();
        await app.pumpUntil(
          () => platform.controllers.every((c) => c.blanked),
          reason: 'reopened document retired',
        );
        expect(app.tester.takeException(), isNull);
      },
      platform: TargetPlatform.android,
    );
  }

  for (final (theme, outcome) in [
    ('light', 'playback'),
    ('dark', 'background'),
    ('light', 'creation failure'),
    ('light', 'close during creation'),
  ]) {
    final failsCreation = outcome.contains('creation');
    final closeDuringCreation = outcome == 'close during creation';
    featureTest(
      'phone plays inline video with onboarding visible and releases '
      'its temporary file after the decoder closes ($theme, $outcome)',
      (f) async {
        final directory = Directory.systemTemp.createTempSync('media-feature-');
        final previousPaths = PathProviderPlatform.instance;
        final previousPlayer = video.VideoPlayerPlatform.instance;
        final player = _NativeVideoPlayer(failsCreation: failsCreation);
        if (!closeDuringCreation) player.allowCreation.complete();
        final lifecycle = ControllableLifecycleMonitor();
        PathProviderPlatform.instance = _TemporaryPaths(directory.path);
        video.VideoPlayerPlatform.instance = player;
        addTearDown(() async {
          if (!player.allowCreation.isCompleted) {
            player.allowCreation.complete();
          }
          if (!player.allowDispose.isCompleted) player.allowDispose.complete();
          PathProviderPlatform.instance = previousPaths;
          video.VideoPlayerPlatform.instance = previousPlayer;
          lifecycle.dispose();
          if (directory.existsSync()) directory.deleteSync(recursive: true);
        });
        final broker = f.network.add('http://studio.test:7734')
          ..addSession('s1', 'Legacy video');
        final bytes = Uint8List.fromList(utf8.encode('native decoder fixture'));
        final files = _MediaWorkspace(inlineVideo: bytes);
        await f.storage.seedServer(broker);
        await f.storage.preferences.setThemeMode(theme);
        final app = await f.launch(
          viewport: FeatureViewport.phone,
          overrides: [
            ...FakeOsNotifications().overrides(lifecycle),
            sessionFileBrowserRepositoryProvider.overrideWith(
              (ref) async => files,
            ),
          ],
        );
        await app.tapKey('workspace-open-drawer');
        await app.openFromRoster('s1', cwd: '/work/studio');
        expect(player.sources, isEmpty);
        await app.tapKey('session-detail-view-menu');
        await app.tapKey('session-detail-view-item-files');
        await app.tapKey('session-detail-files-row-legacy.mp4');
        await _pumpNativeIoUntil(app, () => player.sources.isNotEmpty);
        if (closeDuringCreation) {
          await app.pumpUntil(
            () => player.sources.isNotEmpty,
            reason: 'native player creation begins',
          );
          final file = File.fromUri(Uri.parse(player.sources.single.uri!));
          await app.closeFile();
          expect(file.existsSync(), isTrue);
          player.allowCreation.complete();
          await _pumpNativeIoUntil(app, () => !file.parent.existsSync());
          return;
        }
        if (failsCreation) {
          await _pumpNativeIoUntil(
            app,
            () => find
                .text(
                  'This file could not be previewed. '
                  'Try opening it in another app.',
                )
                .evaluate()
                .isNotEmpty,
          );
          final file = File.fromUri(Uri.parse(player.sources.single.uri!));
          await _pumpNativeIoUntil(app, () => !file.parent.existsSync());
          await app.closeFile();
          expect(app.activeTabKey, 'codex/s1');
          return;
        }
        await app.waitFor(find.byTooltip('Play'));
        expect(player.sources.single.sourceType, video.DataSourceType.file);
        final file = File.fromUri(Uri.parse(player.sources.single.uri!));
        expect(file.readAsBytesSync(), bytes);
        expect(player.plays, 0, reason: 'opening a video never auto-plays');
        final banner = find.byKey(const Key('notification-onboarding-banner'));
        expect(banner, findsOneWidget);
        expect(
          app.tester.getBottomRight(find.byTooltip('Mute')).dy,
          lessThan(app.tester.getTopLeft(banner).dy),
          reason: 'onboarding reserves space instead of covering controls',
        );
        await app.tap(find.byTooltip('Play'));
        expect(player.plays, 1);
        await app.tap(find.byTooltip('Pause'));
        await app.tap(find.byTooltip('Mute'));
        expect(player.volumes.last, 0);
        await app.tapKey('notification-onboarding-dismiss');
        expect(banner, findsNothing);
        if (outcome == 'background') {
          await app.tap(find.byTooltip('Play'));
          final pauses = player.pauses;
          for (final state in [
            AppLifecycleState.inactive,
            AppLifecycleState.hidden,
            AppLifecycleState.paused,
          ]) {
            app.tester.binding.handleAppLifecycleStateChanged(state);
          }
          expect(
            player.pauses,
            greaterThan(pauses),
            reason: 'background playback stops before another UI frame',
          );
          for (final state in [
            AppLifecycleState.hidden,
            AppLifecycleState.inactive,
            AppLifecycleState.resumed,
          ]) {
            app.tester.binding.handleAppLifecycleStateChanged(state);
          }
          await app.flushRealAsync();
          await app.tester.idle();
          await _pumpNativeIoUntil(
            app,
            () => player.sources.length == 2,
          );
          await app.waitFor(find.byTooltip('Play'));
          expect(player.plays, 2, reason: 'resuming does not auto-play');
        }
        await app.closeFile();
        app.tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
        expect(find.byKey(const Key('file-viewer-pane')), findsNothing);
        await _pumpNativeIoUntil(app, () => player.disposeStarted);
        expect(player.disposeStarted, isTrue);
        expect(
          file.existsSync(),
          isTrue,
          reason: 'the decoder still owns the file handle',
        );
        player.allowDispose.complete();
        await _pumpNativeIoUntil(
          app,
          () => directory.listSync().isEmpty,
        );
      },
      platform: TargetPlatform.android,
    );
  }

  for (final viewport in [FeatureViewport.desktop, FeatureViewport.phone]) {
    featureTest(
      'media is lazy and closes without delaying navigation '
      'at ${viewport.name}',
      (f) async {
        final broker = f.network.add('http://studio.test:7734')
          ..addSession('s1', 'Images')
          ..addSession('s2', 'Other work');
        final files = _MediaWorkspace();
        await f.storage.seedServer(broker);
        final app = await f.launch(
          viewport: viewport,
          overrides: [
            sessionFileBrowserRepositoryProvider.overrideWith(
              (ref) async => files,
            ),
          ],
        );
        if (viewport == FeatureViewport.phone) {
          await app.tapKey('workspace-open-drawer');
        }
        await app.openFromRoster('s1', cwd: '/work/studio');
        expect(
          files.loads,
          0,
          reason: 'opening a session does not load any media',
        );
        await app.tapKey('session-detail-view-menu');
        await app.tapKey('session-detail-view-item-files');
        expect(files.loads, 0, reason: 'listing files does not decode images');
        await app.tapKey('session-detail-files-row-picture.png');
        await app.pumpUntil(
          () => files.loads == 1,
          reason: 'only the selected image loads',
        );
        expect(find.byKey(const Key('file-viewer-copy')), findsNothing);
        expect(find.byKey(const Key('file-viewer-wrap')), findsNothing);
        await app.closeFile();
        expect(
          files.releases,
          1,
          reason: 'closing the preview releases its media capability',
        );
        expect(
          broker.requests.where(
            (r) => r.method == 'DELETE' && r.path.contains('/sessions/'),
          ),
          isEmpty,
        );
        if (viewport == FeatureViewport.phone) {
          await app.tapKey('workspace-open-drawer');
        }
        await app.openFromRoster('s2');
        expect(app.activeTabKey, 'codex/s2');
        expect(
          files.loads,
          1,
          reason:
              'switching/opening another session does not fetch the closed image',
        );
      },
    );
  }

  featureTest(
    'hiding a session releases its image and reactivating loads once',
    (f) async {
      final broker = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Images')
        ..addSession('s2', 'Other work');
      final files = _MediaWorkspace();
      await f.storage.seedServer(broker);
      final app = await f.launch(
        overrides: [
          sessionFileBrowserRepositoryProvider.overrideWith(
            (ref) async => files,
          ),
        ],
      );
      await app.openFromRoster('s1', cwd: '/work/studio');
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-files');
      await app.tapKey('session-detail-files-row-picture.png');
      await app.pumpUntil(
        () => files.loads == 1,
        reason: 'selected image loads',
      );
      await app.openFromRoster('s2');
      expect(files.releases, 1);
      await app.tester.tap(app.tab('s1'));
      await app.settle();
      await app.pumpUntil(
        () => files.loads == 2,
        reason: 'returning to the preview reacquires its resource',
      );
      await app.tapKey('open-session-tab-close-codex/s1');
      expect(files.releases, 2);
      expect(app.activeTabKey, 'codex/s2');
    },
  );

  Future<AppDriver> openDocuments(
    FeatureContext f,
    Map<String, String> texts, {
    FeatureViewport viewport = FeatureViewport.phone,
  }) async {
    final broker = f.network.add('http://studio.test:7734')
      ..addSession('s1', 'Data');
    await f.storage.seedServer(broker);
    final app = await f.launch(
      viewport: viewport,
      overrides: [
        sessionFileBrowserRepositoryProvider.overrideWith(
          (ref) async => _Documents(texts),
        ),
      ],
    );
    if (viewport == FeatureViewport.phone) {
      await app.tapKey('workspace-open-drawer');
    }
    await app.openFromRoster('s1', cwd: '/work/studio');
    await app.tapKey('session-detail-view-menu');
    await app.tapKey('session-detail-view-item-files');
    return app;
  }

  featureTest('phone reads tables, JSON and notebooks as what they are', (
    f,
  ) async {
    final app = await openDocuments(f, {
      'stock.csv':
          'part,count,note\n'
          'bolt,12,"long, and\nin two lines"\n'
          'nut,9,\n'
          'gear,110,"says ""hi"""\n',
      'order.json':
          '{"id": 1.50, "lines": [{"part": "bolt"}, {"part": "nut"}], '
          '"paid": true}',
      'log.jsonl': '{"step": 1}\n{"step": 2}\n',
      'broken.json': '{"id": 1,}',
      'study.ipynb': jsonEncode({
        'metadata': {
          'language_info': {'name': 'python'},
        },
        'cells': [
          {
            'cell_type': 'markdown',
            'source': ['# Weights\n', 'Two parts.'],
          },
          {
            'cell_type': 'code',
            'execution_count': 4,
            'source': 'print(total)',
            'outputs': [
              {
                'output_type': 'stream',
                'name': 'stdout',
                'text': ['131\n'],
              },
              {
                'output_type': 'error',
                'ename': 'KeyError',
                'evalue': 'bolt',
                'traceback': ['\u001b[31mKeyError\u001b[0m: bolt'],
              },
            ],
          },
        ],
      }),
    });
    Future<void> open(String name) async {
      await app.tapKey('session-detail-files-row-$name');
      await app.waitFor(find.byKey(const Key('file-viewer-pane')));
    }

    Future<void> back() async {
      await app.tester.binding.handlePopRoute();
      await app.settle();
    }

    double top(String text) => app.tester.getTopLeft(find.text(text)).dy;

    await open('stock.csv');
    expect(find.text('3 rows · 3 columns'), findsOneWidget);
    expect(top('bolt'), lessThan(top('nut')));
    expect(top('nut'), lessThan(top('gear')));
    // By number, not by text: 9 before 12 before 110.
    await app.tapKey('file-table-column-1');
    expect(top('nut'), lessThan(top('bolt')));
    expect(top('bolt'), lessThan(top('gear')));
    await app.tapKey('file-table-column-1');
    expect(top('gear'), lessThan(top('bolt')));
    await app.tapKey('file-table-column-1');
    expect(top('bolt'), lessThan(top('nut')));
    await app.tap(find.text('says "hi"'));
    expect(find.byKey(const Key('file-value')), findsOneWidget);
    await app.tap(find.text('Close'));
    await back();

    await open('order.json');
    expect(find.textContaining('id  1.50'), findsOneWidget);
    expect(find.textContaining('lines  2 items'), findsOneWidget);
    expect(find.textContaining('"nut"'), findsNothing);
    await app.tapKey('file-json-expand');
    expect(find.textContaining('part  "nut"'), findsOneWidget);
    await app.tap(find.textContaining('lines  2 items'));
    expect(find.textContaining('"nut"'), findsNothing);
    await app.tap(find.textContaining('lines  2 items'));
    await app.tapKey(r'file-json-more-$.lines[1].part');
    final copied = app.captureClipboard();
    await app.tap(find.text('Copy path'));
    expect(copied, [r'$.lines[1].part']);
    await back();

    await open('log.jsonl');
    expect(find.text('2 items'), findsOneWidget);
    await app.tap(find.textContaining('1  1 field'));
    expect(find.textContaining('step  2'), findsOneWidget);
    await back();

    await open('broken.json');
    expect(
      find.byKey(const Key('file-json-tree')),
      findsNothing,
      reason: 'a document that is not valid stays text',
    );
    await back();

    await open('study.ipynb');
    expect(find.text('Weights', findRichText: true), findsOneWidget);
    expect(find.text('[4]'), findsOneWidget);
    expect(find.text('131'), findsOneWidget);
    expect(find.text('KeyError: bolt'), findsOneWidget);
  });

  for (final viewport in [FeatureViewport.phone, FeatureViewport.desktop]) {
    featureTest(
      'finds text in a file and quotes its lines on a ${viewport.name}',
      (f) async {
        final app = await openDocuments(f, {
          'main.py': [
            for (var line = 1; line <= 300; line++)
              line % 100 == 0 ? 'total = add($line)' : 'step_$line()',
            '',
          ].join('\n'),
        }, viewport: viewport);
        await app.tapKey('session-detail-files-row-main.py');
        await app.waitFor(find.byKey(const Key('file-viewer-pane')));
        await app.tapKey('file-viewer-find');
        await app.enterText(
          find.byKey(const Key('file-find-input')),
          'TOTAL',
        );
        await app.settle();
        expect(find.text('1 of 3'), findsOneWidget);
        final first = find.text('total = add(100)', findRichText: true);
        expect(first.hitTestable(), findsOneWidget);
        await app.tapKey('file-find-previous');
        expect(find.text('3 of 3'), findsOneWidget);
        await app.tapKey('file-find-next');
        expect(first.hitTestable(), findsOneWidget);

        final from = app.tester.getTopLeft(first) + const Offset(1, 6);
        final below = find.text('step_101()', findRichText: true);
        final drag = await app.tester.startGesture(
          from,
          kind: PointerDeviceKind.mouse,
        );
        await drag.moveTo(
          app.tester.getTopLeft(below) + const Offset(200, 6),
        );
        await drag.up();
        await app.settle();
        await app.tester.tapAt(
          app.tester.getTopLeft(below) + const Offset(4, 6),
          buttons: kSecondaryButton,
          kind: PointerDeviceKind.mouse,
        );
        await app.settle();
        await app.tap(find.text('Quote'));
        if (viewport == FeatureViewport.phone) {
          expect(find.text('Added to your message.'), findsOneWidget);
          await app.tester.binding.handlePopRoute();
          await app.settle();
          await app.tester.binding.handlePopRoute();
          await app.settle();
        }
        expect(
          app.composerText,
          '> main.py:100-101\n> total = add(100)\n> step_101()\n\n',
        );
      },
    );
  }

  featureTest(
    'phone opens Word and PowerPoint files through the native handler',
    (f) async {
      final broker = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Documents');
      final files = _MediaWorkspace();
      final opener = RecordingSessionDetailTransferFileOpener();
      await f.storage.seedServer(broker);
      final app = await f.launch(
        viewport: FeatureViewport.phone,
        overrides: [
          sessionFileBrowserRepositoryProvider.overrideWith(
            (ref) async => files,
          ),
          sessionArtifactFileServiceProvider.overrideWithValue(
            FakeSessionArtifactFileService(),
          ),
          localTransferFileOpenerProvider.overrideWithValue(opener),
        ],
      );
      await app.tapKey('workspace-open-drawer');
      await app.openFromRoster('s1', cwd: '/work/studio');
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-files');
      for (final name in ['slides.pptx', 'document.docx']) {
        await app.fileAction(name, 'open-with');
        await app.pumpUntil(
          () => opener.openedPaths.contains(name),
          reason: 'OS receives the original document filename',
        );
      }
      expect(opener.openedPaths, ['slides.pptx', 'document.docx']);
      expect(
        files.loads,
        0,
        reason: 'external documents do not start a media decoder',
      );
    },
  );

  featureTest(
    'a slow preview finishing after close releases its source '
    'and never reopens',
    (f) async {
      final broker = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Images');
      final pending = Completer<FileMediaSource>();
      final files = _MediaWorkspace()..pending = pending;
      await f.storage.seedServer(broker);
      final app = await f.launch(
        overrides: [
          sessionFileBrowserRepositoryProvider.overrideWith(
            (ref) async => files,
          ),
        ],
      );
      await app.openFromRoster('s1', cwd: '/work/studio');
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-files');
      await app.tapKey('session-detail-files-row-picture.png');
      await app.pumpUntil(() => files.loads == 1, reason: 'request is held');
      await app.closeFile();
      pending.complete(
        FileMediaSource(bytes: _png, release: () => files.releases++),
      );
      await app.pumpUntil(
        () => files.releases == 1,
        reason: 'late source is revoked',
      );
      expect(find.byKey(const Key('file-viewer-pane')), findsNothing);
      expect(app.activeTabKey, 'codex/s1');
    },
  );
}

// Native file operations use the shared real-I/O condition wait.
Future<void> _pumpNativeIoUntil(
  AppDriver app,
  bool Function() condition,
) => app.pumpNativeIoUntil(condition, reason: 'native media I/O completed');

class _TemporaryPaths extends PathProviderPlatform {
  _TemporaryPaths(this.path);
  final String path;
  @override
  Future<String> getTemporaryPath() async => path;
}

/// Native decoder boundary: real app file preparation and controls, fake codec.
class _NativeVideoPlayer extends video.VideoPlayerPlatform {
  _NativeVideoPlayer({required this.failsCreation});
  final bool failsCreation;
  final sources = <video.DataSource>[];
  final volumes = <double>[];
  final allowCreation = Completer<void>();
  final allowDispose = Completer<void>();
  int plays = 0;
  int pauses = 0;
  bool disposeStarted = false;
  @override
  Future<void> init() async {}
  @override
  Future<void> setMixWithOthers(bool mixWithOthers) async {}
  @override
  Future<int> createWithOptions(video.VideoCreationOptions options) async {
    sources.add(options.dataSource);
    await allowCreation.future;
    if (failsCreation) throw StateError('Native decoder creation failed');
    return sources.length;
  }

  @override
  Stream<video.VideoEvent> videoEventsFor(int playerId) => Stream.value(
    video.VideoEvent(
      eventType: video.VideoEventType.initialized,
      duration: const Duration(minutes: 1),
      size: const Size(320, 180),
    ),
  );
  @override
  Widget buildViewWithOptions(video.VideoViewOptions options) =>
      const SizedBox.expand();
  @override
  Future<void> setLooping(int playerId, bool looping) async {}
  @override
  Future<void> play(int playerId) async {
    plays++;
  }

  @override
  Future<void> pause(int playerId) async {
    pauses++;
  }

  @override
  Future<void> setVolume(int playerId, double volume) async =>
      volumes.add(volume);
  @override
  Future<void> seekTo(int playerId, Duration position) async {}
  @override
  Future<Duration> getPosition(int playerId) async => Duration.zero;
  @override
  Future<void> setPlaybackSpeed(int playerId, double speed) async {}
  @override
  Future<void> setPreventsDisplaySleepDuringVideoPlayback(
    int playerId,
    bool preventsDisplaySleepDuringVideoPlayback,
  ) async {}
  @override
  Future<void> dispose(int playerId) async {
    disposeStarted = true;
    await allowDispose.future;
  }
}

final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8'
  'BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

/// Host boundary: real app navigation/view lifecycle, controlled media arrival.
class _MediaWorkspace
    implements SessionFileBrowserRepository, SessionMediaPreviewRepository {
  _MediaWorkspace({this.inlineVideo});
  final Uint8List? inlineVideo;
  int loads = 0;
  int releases = 0;
  Completer<FileMediaSource>? pending;
  @override
  FileMediaPreview mediaPreview(
    SessionDetailKey session,
    String path,
    FileMediaKind kind,
  ) => FileMediaPreview(
    kind: kind,
    load: () async {
      loads++;
      if (pending != null) return pending!.future;
      return FileMediaSource(
        bytes: path == 'legacy.mp4' ? inlineVideo : _png,
        release: () => releases++,
      );
    },
  );
  @override
  Future<FsDirectoryResult> listPath(
    SessionDetailKey sessionKey, {
    String path = '',
  }) async => const FsDirectoryResult(
    path: '',
    stat: FsNodeInfo(
      path: '',
      type: 'directory',
      size: 0,
      mtimeMs: 0,
      isDirectory: true,
      isRegularFile: false,
      isSymbolicLink: false,
    ),
    entries: [
      FsDirEntry(
        name: 'legacy.mp4',
        path: 'legacy.mp4',
        type: 'file',
        size: 22,
        mtimeMs: 0,
      ),
      FsDirEntry(
        name: 'document.docx',
        path: 'document.docx',
        type: 'file',
        size: 30,
        mtimeMs: 0,
      ),
      FsDirEntry(
        name: 'slides.pptx',
        path: 'slides.pptx',
        type: 'file',
        size: 30,
        mtimeMs: 0,
      ),
      FsDirEntry(
        name: 'picture.png',
        path: 'picture.png',
        type: 'file',
        size: 3 * 1024 * 1024,
        mtimeMs: 0,
      ),
    ],
  );
  @override
  Future<FsReadResult> readFile(
    SessionDetailKey sessionKey, {
    required String path,
    int maxBytes = sessionFilePreviewDefaultMaxBytes,
  }) => throw StateError(
    'A media preview must not go through the truncated text read',
  );
}

/// Files whose text is given.
class _Documents extends _MediaWorkspace {
  _Documents(this.texts);

  final Map<String, String> texts;

  @override
  Future<FsDirectoryResult> listPath(
    SessionDetailKey sessionKey, {
    String path = '',
  }) async {
    final base = await super.listPath(sessionKey, path: path);
    return FsDirectoryResult(
      path: base.path,
      stat: base.stat,
      entries: [
        for (final MapEntry(key: name, value: text) in texts.entries)
          FsDirEntry(
            name: name,
            path: name,
            type: 'file',
            size: text.length,
            mtimeMs: 0,
          ),
      ],
    );
  }

  @override
  Future<FsReadResult> readFile(
    SessionDetailKey sessionKey, {
    required String path,
    int maxBytes = sessionFilePreviewDefaultMaxBytes,
  }) async => FsReadResult(
    path: path,
    size: texts[path]!.length,
    limit: maxBytes,
    truncated: false,
    encoding: 'utf8',
    data: texts[path]!,
    mimeType: 'text/plain',
  );
}

class _TextWorkspace extends _MediaWorkspace {
  @override
  Future<FsDirectoryResult> listPath(
    SessionDetailKey sessionKey, {
    String path = '',
  }) async {
    final base = await super.listPath(sessionKey, path: path);
    return FsDirectoryResult(
      path: base.path,
      stat: base.stat,
      entries: const [
        FsDirEntry(
          name: 'log.md',
          path: 'log.md',
          type: 'file',
          size: 40,
          mtimeMs: 0,
        ),
        FsDirEntry(
          name: 'todo.md',
          path: 'todo.md',
          type: 'file',
          size: 40,
          mtimeMs: 0,
        ),
        FsDirEntry(
          name: 'notes.md',
          path: 'notes.md',
          type: 'file',
          size: 40,
          mtimeMs: 0,
        ),
        FsDirEntry(
          name: 'plan.md',
          path: 'plan.md',
          type: 'file',
          size: 40,
          mtimeMs: 0,
        ),
      ],
    );
  }

  @override
  Future<FsReadResult> readFile(
    SessionDetailKey sessionKey, {
    required String path,
    int maxBytes = sessionFilePreviewDefaultMaxBytes,
  }) async => FsReadResult(
    path: path,
    size: 40,
    limit: maxBytes,
    truncated: false,
    encoding: 'utf8',
    data: [
      '# Review plan',
      for (var i = 0; i < 100; i++)
        'Review section $i. Keep this file reachable.',
    ].join('\n\n'),
    mimeType: 'text/markdown',
  );
}

// Fake only the native plugin boundary: navigation, pane state, source fallback
// and generation races still pass through the real app. Device timing is
// separate.
class _HtmlPlatform extends html.WebViewPlatform {
  final controllers = <_HtmlController>[];
  Completer<void>? pending;
  bool fail = false;
  @override
  html.PlatformWebViewController createPlatformWebViewController(
    html.PlatformWebViewControllerCreationParams params,
  ) {
    final controller = _HtmlController(params, pending, fail: fail);
    controllers.add(controller);
    return controller;
  }

  @override
  html.PlatformNavigationDelegate createPlatformNavigationDelegate(
    html.PlatformNavigationDelegateCreationParams params,
  ) => _HtmlDelegate(params);
  @override
  html.PlatformWebViewWidget createPlatformWebViewWidget(
    html.PlatformWebViewWidgetCreationParams params,
  ) => _HtmlWidget(params);
}

class _HtmlController extends html.PlatformWebViewController {
  _HtmlController(super.params, this.pending, {required this.fail})
    : super.implementation();
  final Completer<void>? pending;
  final bool fail;
  _HtmlDelegate? delegate;
  bool running = false;
  bool blanked = false;
  int documentLoads = 0;
  String? page;
  final channels = <html.JavaScriptChannelParams>[];
  Completer<void>? cleanup;
  @override
  Future<void> setPlatformNavigationDelegate(
    html.PlatformNavigationDelegate handler,
  ) async {
    delegate = handler as _HtmlDelegate;
    await pending?.future;
    if (fail) throw StateError('fixture unavailable');
  }

  @override
  Future<void> setJavaScriptMode(html.JavaScriptMode mode) async {}
  @override
  Future<void> addJavaScriptChannel(
    html.JavaScriptChannelParams params,
  ) async => channels.add(params);
  @override
  Future<void> loadHtmlString(String text, {String? baseUrl}) async {
    expect(baseUrl, isNull);
    running = text.contains('<iframe');
    if (running) {
      documentLoads++;
      page = text;
    } else {
      blanked = true;
    }
  }

  @override
  Future<void> runJavaScript(String script) async {
    running = false;
    await cleanup?.future;
  }
}

class _HtmlDelegate extends html.PlatformNavigationDelegate {
  _HtmlDelegate(super.params) : super.implementation();
  html.NavigationRequestCallback? navigate;
  html.WebResourceErrorCallback? failed;
  @override
  Future<void> setOnNavigationRequest(
    html.NavigationRequestCallback callback,
  ) async => navigate = callback;
  @override
  Future<void> setOnWebResourceError(
    html.WebResourceErrorCallback callback,
  ) async => failed = callback;
}

class _HtmlWidget extends html.PlatformWebViewWidget {
  _HtmlWidget(super.params) : super.implementation();
  @override
  Widget build(BuildContext context) => const SizedBox.expand();
}

class _HtmlWorkspace extends _TextWorkspace
    implements SessionFileCompleteReadRepository {
  bool truncated = false;
  bool completeAvailable = true;
  final completeReads = <int>[];
  String text = '<button onclick="this.textContent=42">Run</button>';

  @override
  Future<FsReadResult?> readCompleteFile(
    SessionDetailKey sessionKey, {
    required String path,
    required int maxBytes,
  }) async {
    completeReads.add(maxBytes);
    if (!completeAvailable) return null;
    return FsReadResult(
      path: path,
      size: text.length,
      limit: maxBytes,
      truncated: false,
      encoding: 'utf8',
      data: text,
      mimeType: 'text/html',
    );
  }

  @override
  Future<FsDirectoryResult> listPath(
    SessionDetailKey sessionKey, {
    String path = '',
  }) async {
    final base = await super.listPath(sessionKey, path: path);
    return FsDirectoryResult(
      path: base.path,
      stat: base.stat,
      entries: const [
        FsDirEntry(
          name: 'report.html',
          path: 'report.html',
          type: 'file',
          size: 60,
          mtimeMs: 0,
        ),
      ],
    );
  }

  @override
  Future<FsReadResult> readFile(
    SessionDetailKey sessionKey, {
    required String path,
    int maxBytes = sessionFilePreviewDefaultMaxBytes,
  }) async => FsReadResult(
    path: path,
    // A truncated read is the preview cap's prefix of a larger page.
    size: truncated ? 1837322 : 60,
    limit: maxBytes,
    truncated: truncated,
    encoding: 'utf8',
    data: truncated ? text.substring(0, 20) : text,
    mimeType: 'text/html',
  );
}
