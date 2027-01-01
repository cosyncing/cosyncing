import 'dart:async';
import 'dart:io';
import 'dart:ui' as ui;
import 'dart:ui' show PointerDeviceKind;

import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/errors/user_facing_error.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_inbox_controller.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_viewer_pane.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_browser.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_drive_intent_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/new_session_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/new_session_launch_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_tab_strip.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_window_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_pane_body.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_store.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_quota_preferences.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/sessions_workspace.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_focus.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_frame.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_overview.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_pane_key.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_prefs_store.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_sidebar.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_split_sash.dart';
import 'package:cosyncing_client/src/features/settings/data/managed_runtime_api.dart';
import 'package:cosyncing_client/src/features/settings/data/session_display_preferences_store.dart';
import 'package:cosyncing_client/src/features/usage/data/usage_report_api.dart';
import 'package:cosyncing_client/src/platform/update/native_client_update.dart';
import 'package:flutter/gestures.dart' show kSecondaryMouseButton;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/in_memory_session_display_preferences_store.dart';
import '../../../../support/picker_popup.dart';
import '../../../../support/roster_expansion.dart';

SessionInfo _session(String tool, String id, {String title = 'title'}) =>
    SessionInfo(
      id: id,
      tool: tool,
      title: title,
      status: SessionStatus.idle,
      attachMode: AttachMode.observe,
    );

class _NoQuotaChoices extends OverviewQuotaPreferences {
  @override
  Future<List<String>> build() async => const [];
}

void main() {
  Widget buildSubject(
    List<SessionInfo> sessions, {
    SessionListStatus status = SessionListStatus.loaded,
    LocalizedFailure? error,
    int unreadCount = 0,
    _StubSessionListController? controller,
    _FakeWorkspacePrefsStore? prefsStore,
    BrokerClient? brokerClient,
    NewSessionConnectionPreparer? connectionPreparer,
    Brightness brightness = Brightness.light,
    bool hasBrokerClient = true,
    String rosterWindow = 'all',
  }) {
    final listController =
        controller ??
        _StubSessionListController(
          SessionListState(
            status: status,
            sessions: sessions,
            error: error,
          ),
        );
    // Default to an already-open roster so the split resizer does not change
    // what the pre-existing workspace assertions see. First-run behaviour (an
    // empty store) is covered explicitly in the split-resizer group.
    final prefs =
        prefsStore ??
        _FakeWorkspacePrefsStore(
          const WorkspaceRosterPrefs(
            width: WorkspaceFrame.defaultSidebarWidth,
            collapsed: false,
          ),
        );
    final effectiveBrokerClient = hasBrokerClient
        ? brokerClient ?? _CreateSessionFakeBrokerClient()
        : null;
    return ProviderScope(
      overrides: [
        overviewQuotaPreferencesProvider.overrideWith(_NoQuotaChoices.new),
        managedRuntimeQuotaProvider.overrideWith((ref) async => null),
        attentionInboxProvider.overrideWith(
          (ref) async => AttentionInboxSections(
            actionRequired: [],
            maintenance: [],
            resolved: [],
          ),
        ),
        workspaceOverviewRosterProvider.overrideWith(
          (ref) => ListSessionsResponse(sessions: sessions),
        ),
        usageReportProvider.overrideWith((ref, query) async => null),
        sessionListControllerProvider.overrideWith(
          () => listController,
        ),
        workspacePrefsStoreProvider.overrideWithValue(prefs),
        attentionUnreadCountProvider.overrideWith((ref) => unreadCount),
        nativeClientUpdateAvailableProvider.overrideWithValue(false),
        openSessionsStoreProvider.overrideWithValue(_FakeOpenSessionsStore()),
        // The create flow persists app-created Drive provenance before
        // navigating; the real store would open a Drift database inside the
        // widget test and its timers would never let pumpAndSettle settle.
        sessionDriveIntentStoreProvider.overrideWithValue(
          _NoopDriveIntentStore(),
        ),
        activeBrokerProfileProvider.overrideWith(
          (ref) => BrokerProfile(
            id: 'p1',
            displayName: 'p1',
            baseUri: Uri.parse('http://127.0.0.1:7734'),
            createdAt: DateTime(2026),
          ),
        ),
        brokerClientProvider.overrideWith((ref) async => effectiveBrokerClient),
        if (connectionPreparer != null)
          newSessionConnectionPreparerProvider.overrideWithValue(
            connectionPreparer,
          ),
        // The create flow builds an operation-owned client from the captured
        // profile through this factory.
        if (effectiveBrokerClient case final client?)
          brokerClientFactoryProvider.overrideWith(
            (ref) =>
                (profile) async => client,
          ),
        sessionDisplayPreferencesStoreProvider.overrideWithValue(
          InMemorySessionDisplayPreferencesStore()
            ..sessionRosterWindow = rosterWindow,
        ),
        // Same reason as the drive intent store above: the real file-pane
        // store opens a Drift database inside the widget test, and its timers
        // never let a pump settle.
        filePanesStoreProvider.overrideWithValue(_FakeFilePanesStore()),
        // The workspace's own tests are about layout, not about reading. Left
        // live, each file pane awaits a broker this harness never answers for,
        // and pumpAndSettle waits on it forever. The read has its own tests.
        filePaneReadProvider.overrideWith(
          (ref, pane) async => FileViewerSource(
            preview: SessionFilePreview(
              path: pane.path,
              displayName: pane.path.split('/').last,
              mimeType: 'text/plain',
              size: 12,
              limit: 1024,
              truncated: false,
              text: 'stub contents',
            ),
          ),
        ),
      ],
      child: MaterialApp(
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        supportedLocales: AppLocalizations.supportedLocales,
        theme: buildAppTheme(
          brightness == Brightness.light ? kAppPalette.light : kAppPalette.dark,
          brightness,
        ),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(disableAnimations: true),
          child: RepaintBoundary(
            key: const Key('workspace-review-capture'),
            child: child,
          ),
        ),
        home: Scaffold(
          body: WorkspaceFrame(
            child: SessionsWorkspace(
              detailBuilder: (context, ref) => Text('DETAIL ${ref.key}'),
            ),
          ),
        ),
      ),
    );
  }

  /// Pumps past the async prefs restore without settling.
  ///
  /// The roster renders collapsed until [WorkspacePrefsStore.loadRoster]
  /// resolves, so a single frame shows no roster at all. Tests whose subject
  /// animates forever (loading spinners) cannot use `pumpAndSettle` to get
  /// there.
  Future<void> pumpRestored(WidgetTester tester) async {
    await tester.pump();
    await tester.pump();
  }

  group('approved responsive workspace', () {
    for (final width in [320.0, 390.0, 820.0, 1440.0]) {
      for (final brightness in Brightness.values) {
        testWidgets('overview ${width.toInt()} ${brightness.name}', (
          tester,
        ) async {
          await tester.binding.setSurfaceSize(const Size(1200, 800));
          addTearDown(() => tester.binding.setSurfaceSize(null));
          await tester.binding.setSurfaceSize(Size(width, 900));
          tester.view.devicePixelRatio = 1;
          tester.view.physicalSize = Size(width, 900);
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          if (const bool.fromEnvironment('WORKSPACE_CAPTURE')) {
            final loader = FontLoader('Lato')
              ..addFont(rootBundle.load('assets/fonts/Lato-Regular.ttf'));
            await loader.load();
            await (FontLoader('MaterialIcons')
                  ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf')))
                .load();
          }
          await tester.pumpWidget(
            buildSubject([
              const SessionInfo(
                id: 'a',
                nativeId: 'a',
                tool: 'claude',
                title: 'Improve reconnect handling',
                status: SessionStatus.working,
                attachMode: AttachMode.observe,
              ),
              _session('codex', 'b', title: 'Review the token pipeline'),
              const SessionInfo(
                id: 'child',
                nativeId: 'child',
                parentThreadId: 'a',
                tool: 'claude',
                title: 'Check reconnect edge cases',
                status: SessionStatus.needsInput,
                origin: SessionOrigin.subagent,
                attachMode: AttachMode.observe,
              ),
            ], brightness: brightness),
          );
          await tester.pumpAndSettle();
          expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
          expect(find.text('Your day, in sync.'), findsOneWidget);
          expect(tester.takeException(), isNull);
          Future<void> capture(String state) async {
            if (!const bool.fromEnvironment('WORKSPACE_CAPTURE')) return;
            final boundary = tester.renderObject<RenderRepaintBoundary>(
              find.byKey(const Key('workspace-review-capture')),
            );
            await tester.runAsync(() async {
              final image = await boundary.toImage();
              final bytes = await image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              final file = File(
                '../../output/review/ui-enhancement/workspace${state.isEmpty ? '' : '-$state'}-${width.toInt()}-${brightness.name}.png',
              );
              await file.parent.create(recursive: true);
              await file.writeAsBytes(bytes!.buffer.asUint8List());
              image.dispose();
            });
          }

          await capture('');
          if (width <= 900) {
            await tester.tap(find.byKey(const Key('workspace-open-drawer')));
            await tester.pumpAndSettle();
            expect(
              find.descendant(
                of: find.byType(Drawer),
                matching: find.text('Notifications'),
              ),
              findsOneWidget,
            );
            expect(
              find.byKey(const Key('sessions-workspace-settings')),
              findsOneWidget,
            );
          }
          await expandRosterProject(tester);
          await tester.tap(find.byKey(const Key('session-children-claude/a')));
          await tester.pumpAndSettle();
          await capture('roster');
          final l10n = lookupAppLocalizations(const Locale('en'));
          await tester.tap(
            find.byKey(const Key('session-roster-filter-button')),
          );
          await tester.pumpAndSettle();
          await tester.tap(
            find.byKey(const Key('session-roster-filter-activity')),
          );
          await tester.pumpAndSettle();
          await tapPickerOption(tester, l10n.sessionRosterCustom);
          await tester.pumpAndSettle();
          await tester.enterText(
            find.byKey(const Key('session-roster-custom-days')),
            '3',
          );
          await tester.testTextInput.receiveAction(TextInputAction.done);
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          await capture('filters');
          // Restore the standing choice before continuing the same open flow.
          await tester.tap(
            find.byKey(const Key('session-roster-filter-activity')),
          );
          await tester.pumpAndSettle();
          await tapPickerOption(tester, l10n.sessionRosterActivityAny);
          await tester.pumpAndSettle();
          await tester.tap(find.text(l10n.done));
          await tester.pumpAndSettle();
          await tester.tapAt(
            tester.getTopLeft(find.byKey(const Key('session-row-claude/a'))) +
                const Offset(18, 20),
          );
          await tester.pumpAndSettle();
          expect(find.text('DETAIL claude/a'), findsOneWidget);
          expect(
            find.byKey(const Key('open-session-tab-close-claude/a')),
            findsOneWidget,
          );
          await capture('session');
          if (width <= 900) {
            await tester.tap(find.byKey(const Key('workspace-open-drawer')));
            await tester.pumpAndSettle();
            await tester.binding.handlePopRoute();
            await tester.pumpAndSettle();
            expect(find.text('DETAIL claude/a'), findsOneWidget);
            expect(find.byType(Drawer), findsNothing);
            await tester.binding.handlePopRoute();
          } else {
            await tester.tap(find.byKey(const Key('workspace-overview-tab')));
          }
          await tester.pumpAndSettle();
          expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
          // A phone keeps it in the sheet of a tab, which opens on a hold.
          if (width < 600) {
            final hold = await tester.startGesture(
              tester.getCenter(
                find.byKey(const Key('open-session-tab-claude/a')),
              ),
            );
            await tester.pump(const Duration(milliseconds: 400));
            await tester.pump(const Duration(seconds: 1));
            await hold.up();
            await tester.pumpAndSettle();
          }
          await tester.tap(find.byKey(const Key('workspace-close-all-tabs')));
          await tester.pumpAndSettle();
          expect(
            find.byKey(const Key('open-session-tab-claude/a')),
            findsNothing,
          );
          await tester.tap(find.text('Undo'));
          await tester.pumpAndSettle();
          expect(
            find.byKey(const Key('open-session-tab-claude/a')),
            findsOneWidget,
          );
          expect(tester.takeException(), isNull);
        });
      }
    }
  });

  testWidgets('the phone drawer reopens with the projects left open', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(390, 900);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      buildSubject([_session('claude', 'a'), _session('codex', 'b')]),
    );
    await tester.pumpAndSettle();
    bool projectOpen() => tester
        .widgetList<StrokeIcon>(
          find.byKey(
            const ValueKey('project-collapse-icon-$kUngroupedProjectKey'),
          ),
        )
        .every((icon) => icon.quarterTurns == 0);

    await tester.tap(find.byKey(const Key('workspace-open-drawer')));
    await tester.pumpAndSettle();
    expect(projectOpen(), isFalse, reason: 'projects start collapsed');
    await expandRosterProject(tester);
    await tester.pumpAndSettle();
    expect(projectOpen(), isTrue);

    // Opening a session closes the drawer, and a closed drawer is disposed.
    await tester.tap(find.byKey(const Key('session-row-claude/a')));
    await tester.pumpAndSettle();
    expect(find.byType(Drawer), findsNothing);
    expect(find.text('DETAIL claude/a'), findsOneWidget);

    await tester.tap(find.byKey(const Key('workspace-open-drawer')));
    await tester.pumpAndSettle();
    expect(projectOpen(), isTrue, reason: 'the project the user opened');
    expect(find.byKey(const Key('session-row-codex/b')), findsOneWidget);

    // A deliberate collapse survives the next reopen too.
    await tester.tap(
      find.byKey(const ValueKey('project-header-$kUngroupedProjectKey')),
    );
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.byType(Drawer), findsNothing);
    await tester.tap(find.byKey(const Key('workspace-open-drawer')));
    await tester.pumpAndSettle();
    expect(projectOpen(), isFalse);
  });

  testWidgets('Ctrl Shift F opens the drawer and focuses roster search', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(390, 900);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(buildSubject([_session('claude', 'a')]));
    await tester.pumpAndSettle();
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    // An open session takes this one for its composer, so it is not offered
    // for search anywhere.
    await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
    await tester.pumpAndSettle();
    expect(find.byType(Drawer), findsNothing);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(find.byType(Drawer), findsOneWidget);
    final editable = tester.widget<EditableText>(
      find.descendant(
        of: find.byKey(const Key('session-roster-search')),
        matching: find.byType(EditableText),
      ),
    );
    expect(editable.focusNode.hasFocus, isTrue);
  });

  group('SessionsWorkspace file pane', () {
    Future<ProviderContainer> openSession(WidgetTester tester) async {
      await tester.binding.setSurfaceSize(const Size(1400, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject([_session('claude', 'a'), _session('codex', 'b')]),
      );
      await tester.pumpAndSettle();
      await expandRosterProject(tester);
      await tester.tap(find.byKey(const Key('session-row-claude/a')));
      await tester.pumpAndSettle();
      return ProviderScope.containerOf(
        tester.element(find.byType(SessionsWorkspace)),
      );
    }

    /// The tab bearing [name].
    ///
    /// An open file draws its name twice — on its tab and in the pane's
    /// header — so a bare text finder is ambiguous by design.
    Finder fileTab(String name) => find.descendant(
      of: find.byKey(const Key('file-tabs-strip')),
      matching: find.text(name),
    );

    Future<void> openFile(
      WidgetTester tester,
      ProviderContainer container,
      String tool,
      String id,
      String path,
    ) async {
      await container
          .read(filePanesControllerProvider.notifier)
          .open(SessionDetailKey(tool: tool, sessionId: id), path);
      await tester.pumpAndSettle();
    }

    for (final gesture in ['long press', 'long click', 'right click']) {
      testWidgets('a roster $gesture offers Rename in the action menu '
          'without opening the row', (tester) async {
        final container = await openSession(tester);
        final before = container
            .read(openSessionsControllerProvider)
            .requireValue
            .activeKey;
        final row = find.byKey(const Key('session-row-codex/b'));
        if (gesture == 'right click') {
          await tester.tap(
            row,
            buttons: kSecondaryMouseButton,
            kind: PointerDeviceKind.mouse,
          );
        } else {
          await tester.longPress(
            row,
            kind: gesture == 'long click'
                ? PointerDeviceKind.mouse
                : PointerDeviceKind.touch,
          );
        }
        await tester.pumpAndSettle();
        final l10n = lookupAppLocalizations(const Locale('en'));
        expect(find.text(l10n.sessionHide), findsOneWidget);
        await tester.tap(find.text(l10n.sessionDetailRenameTooltip));
        await tester.pumpAndSettle();
        expect(find.byType(AlertDialog), findsOneWidget);
        expect(
          find.byKey(const Key('session-rename-dialog-input')),
          findsOneWidget,
        );
        expect(
          container.read(openSessionsControllerProvider).requireValue.activeKey,
          before,
        );
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();
      });
    }

    testWidgets('the file pane can grow beyond the former 720 pixel cap', (
      tester,
    ) async {
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.drag(
        find.byKey(const Key('workspace-file-split-sash')),
        const Offset(-900, 0),
      );
      await tester.pumpAndSettle();
      final width = tester
          .getSize(find.byKey(const Key('workspace-file-pane')))
          .width;
      expect(width, greaterThan(720));
      expect(tester.takeException(), isNull);
    });

    testWidgets('with no file open there is no second pane and no sash', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await openSession(tester);
      // No phantom pane: with nothing open this is exactly today's workspace.
      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
      expect(find.byKey(const Key('workspace-file-split-sash')), findsNothing);
      expect(find.byKey(const Key('workspace-document-rail')), findsNothing);
      expect(find.byType(WorkspaceSplitSash), findsOneWidget);
    });

    testWidgets('opening a file adds the pane, its sash and its strip', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');

      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);
      expect(
        find.byKey(const Key('workspace-file-split-sash')),
        findsOneWidget,
      );
      expect(find.byType(WorkspaceSplitSash), findsNWidgets(2));
      expect(find.byKey(const Key('file-tabs-strip')), findsOneWidget);
      expect(find.byKey(const Key('file-tabs-read-only')), findsOneWidget);
      expect(fileTab('one.dart'), findsOneWidget);
      // And the pane it opened is showing that same file.
      expect(
        find.descendant(
          of: find.byKey(const Key('workspace-file-pane')),
          matching: find.byKey(const Key('file-viewer-name')),
        ),
        findsOneWidget,
      );
    });

    testWidgets('the top scroller never shows a file tab', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      await openFile(tester, container, 'codex', 'b', 'lib/one.dart');

      // Owner direction: the top strip is sessions-only, so the two kinds can
      // never be confused there.
      final strip = find.byType(OpenSessionsTabStrip);
      expect(strip, findsOneWidget);
      expect(
        find.descendant(of: strip, matching: find.text('one.dart')),
        findsNothing,
      );
      expect(
        find.descendant(of: strip, matching: find.byType(FileMarkGlyph)),
        findsNothing,
      );
      // And the file tab itself carries no status affordance.
      final fileStrip = find.byKey(const Key('file-tabs-strip'));
      expect(
        find.descendant(of: fileStrip, matching: find.byType(StatusDot)),
        findsNothing,
      );
      expect(
        find.descendant(of: fileStrip, matching: find.byType(FileMarkGlyph)),
        findsOneWidget,
      );
    });

    testWidgets('switching sessions swaps the strip, it does not merge', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/mine.dart');
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();

      // A session with no open files rests rather than showing the other
      // session's files -- and rather than collapsing the split, which would
      // rearrange the layout every time the reader switched tabs.
      expect(fileTab('mine.dart'), findsNothing);
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);
      expect(find.byKey(const Key('file-pane-no-files')), findsOneWidget);

      await openFile(tester, container, 'codex', 'b', 'lib/theirs.dart');
      expect(fileTab('theirs.dart'), findsOneWidget);
      expect(fileTab('mine.dart'), findsNothing);

      await tester.tap(find.byKey(const Key('open-session-tab-claude/a')));
      await tester.pumpAndSettle();
      expect(fileTab('mine.dart'), findsOneWidget);
      expect(fileTab('theirs.dart'), findsNothing);

      final closeAll = find.byKey(const Key('file-close-all-tabs'));
      await tester.tap(closeAll);
      await tester.pumpAndSettle();
      expect(closeAll, findsNothing);
      expect(find.byKey(const Key('file-pane-no-files')), findsOneWidget);
      expect(container.read(focusedPaneProvider), 'claude/a');
      await tester.tap(find.byKey(const Key('open-session-tab-codex/b')));
      await tester.pumpAndSettle();
      expect(fileTab('theirs.dart'), findsOneWidget);
    });

    testWidgets('closing the last file takes the pane and its sash away', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.tap(
        find.byKey(const Key('file-tab-close-claude/a#lib/one.dart')),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
      expect(find.byType(WorkspaceSplitSash), findsOneWidget);
    });

    testWidgets('a file open in another session keeps the pane resting', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      // Both sessions are open tabs, which is the only way a file for `codex/b`
      // can exist: files are opened from a session that is on screen. Opening
      // one for a session with no tab is a state the app cannot reach, and a
      // pane held open by it could never be filled.
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      await openFile(tester, container, 'codex', 'b', 'lib/theirs.dart');
      await tester.tap(find.byKey(const Key('open-session-tab-claude/a')));
      await tester.pumpAndSettle();

      // D-2 is about the working set, not the visible slice: the pane exists
      // while any open session has a file open, so switching to a session with
      // none does not take the third column away and give it back.
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);
      expect(find.byKey(const Key('file-pane-no-files')), findsOneWidget);
      expect(fileTab('theirs.dart'), findsNothing);
    });

    testWidgets('dragging past the snap collapses to the document rail', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');

      final sash = find.byKey(const Key('workspace-file-split-sash'));
      // Rightward shrinks this pane: its sash is on its left edge.
      await tester.drag(sash, const Offset(400, 0));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('workspace-document-rail')), findsOneWidget);
      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
      // Collapsing keeps the files open rather than closing them.
      expect(
        container
            .read(filePanesControllerProvider)
            .value!
            .forSession(
              const SessionDetailKey(tool: 'claude', sessionId: 'a'),
            ),
        hasLength(1),
      );

      await tester.tap(
        find.byKey(const Key('workspace-document-rail-expand')),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);
      expect(find.byKey(const Key('workspace-document-rail')), findsNothing);
    });

    testWidgets('a window too narrow for three columns shows two', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);

      await tester.binding.setSurfaceSize(const Size(700, 800));
      await tester.pumpAndSettle();

      // The compact route carries the file at these widths instead, so the
      // split never has to fit a third column it cannot honour.
      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
    });

    testWidgets('focus follows clicks without a stripe above either strip', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      final strip = find.byType(OpenSessionsTabStrip);
      final fileStrip = find.byKey(const Key('file-tabs-strip'));
      final paneTop = tester
          .getTopLeft(find.byKey(const Key('workspace-file-pane')))
          .dy;
      final promptTarget = find.byKey(
        const Key('open-session-tab-prompt-target-claude/a'),
      );

      // The transcript owns focus on arrival: nothing has been clicked, and
      // the session pane is the one the composer belongs to.
      expect(container.read<String?>(focusedPaneProvider), 'claude/a');
      expect(tester.getTopLeft(strip).dy, paneTop);
      expect(tester.getTopLeft(fileStrip).dy, paneTop);
      expect(promptTarget, findsNothing);

      await tester.tap(find.byKey(const Key('workspace-file-pane')));
      await tester.pumpAndSettle();

      // One at a time, and it moved on the press rather than on a rebuild.
      expect(
        container.read<String?>(focusedPaneProvider),
        'claude/a#lib/one.dart',
      );
      expect(tester.getTopLeft(fileStrip).dy, paneTop);
      expect(promptTarget, findsOneWidget);

      await tester.tap(find.text('DETAIL claude/a'));
      await tester.pumpAndSettle();

      expect(container.read<String?>(focusedPaneProvider), 'claude/a');
      expect(tester.getTopLeft(strip).dy, paneTop);
      expect(tester.getTopLeft(fileStrip).dy, paneTop);
      expect(promptTarget, findsNothing);
    });

    testWidgets('a rebuilding session page does not take focus back', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.tap(find.byKey(const Key('workspace-file-pane')));
      await tester.pumpAndSettle();
      expect(
        container.read<String?>(focusedPaneProvider),
        'claude/a#lib/one.dart',
      );

      // A second file opening rebuilds the whole workspace, the session page
      // included. Before the publish guard this pulled focus straight back out
      // of the pane the reader was in.
      await openFile(tester, container, 'claude', 'a', 'lib/two.dart');

      expect(
        container.read<String?>(focusedPaneProvider),
        'claude/a#lib/two.dart',
      );
      expect(
        find.byKey(const Key('open-session-tab-prompt-target-claude/a')),
        findsOneWidget,
      );
    });

    testWidgets('closing the focused file hands focus back to its session', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.tap(find.byKey(const Key('workspace-file-pane')));
      await tester.pumpAndSettle();

      await container
          .read(filePanesControllerProvider.notifier)
          .close(
            const FilePaneKey(
              session: SessionDetailKey(tool: 'claude', sessionId: 'a'),
              path: 'lib/one.dart',
            ),
          );
      await tester.pumpAndSettle();

      // Otherwise the hairline would sit on a pane that no longer exists, and
      // nothing else republishes: the session page refuses to take focus off a
      // file of its own session.
      expect(container.read<String?>(focusedPaneProvider), 'claude/a');
    });

    testWidgets('a focused file marks its session tab as the prompt target', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      // The strip only draws with a second tab open, which is also the only
      // case where naming the input owner distinguishes anything.
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open-session-tab-claude/a')));
      await tester.pumpAndSettle();
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      const tick = Key('open-session-tab-prompt-target-claude/a');

      // Nothing to say while the session pane has focus: the active tab is
      // both the focused pane and the prompt target.
      expect(find.byKey(tick), findsNothing);

      await tester.tap(find.byKey(const Key('workspace-file-pane')));
      await tester.pumpAndSettle();

      expect(find.byKey(tick), findsOneWidget);
      expect(
        find.byKey(const Key('open-session-tab-prompt-target-codex/b')),
        findsNothing,
      );
    });

    testWidgets('a closed session stops holding the split open', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.tap(find.byKey(const Key('open-session-tab-claude/a')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);

      await tester.tap(
        find.byKey(const Key('open-session-tab-close-claude/a')),
      );
      await tester.pumpAndSettle();

      // The file belongs to a session that is no longer in the strip, so it
      // can never be shown again. Holding the split open for it put a second
      // pane on screen reading "No files open" with nothing able to fill it.
      expect(find.byKey(const Key('workspace-file-pane')), findsNothing);
      // Kept, not deleted: the file comes back with its session.
      expect(
        container.read(filePanesControllerProvider).value!.panes,
        hasLength(1),
      );
    });

    testWidgets('reopening the session brings its files back', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');
      await tester.tap(find.byKey(const Key('open-session-tab-claude/a')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const Key('open-session-tab-close-claude/a')),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('session-row-claude/a')));
      await tester.pumpAndSettle();

      // This is "a file tab outlives its session" in the only form per-session
      // scoping allows: the file is not shown while its session is closed, and
      // it is exactly where it was when the session comes back.
      expect(find.byKey(const Key('workspace-file-pane')), findsOneWidget);
      expect(fileTab('one.dart'), findsOneWidget);
    });

    testWidgets('the file pane names its session, never its id', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final container = await openSession(tester);
      await openFile(tester, container, 'claude', 'a', 'lib/one.dart');

      // The owner label yields the header row below 560dp, so widen the pane
      // past that threshold before asking whether it is right.
      await tester.drag(
        find.byKey(const Key('workspace-file-split-sash')),
        const Offset(-200, 0),
      );
      await tester.pumpAndSettle();

      // `a` is the session id; the roster fixture titles the session. A
      // fingerprint here would disagree with the tab strip and the detail
      // header, which name the same session by its title.
      expect(find.textContaining('claude · a'), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const Key('workspace-file-pane')),
          matching: find.textContaining('claude · title'),
        ),
        findsOneWidget,
      );
    });
  });

  group('SessionsWorkspace', () {
    testWidgets('shows the roster and a placeholder until one is opened', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject([_session('claude', 'a'), _session('codex', 'b')]),
      );
      await tester.pumpAndSettle();
      await expandRosterProject(tester);

      expect(find.byKey(const Key('session-row-claude/a')), findsOneWidget);
      expect(find.byKey(const Key('session-row-codex/b')), findsOneWidget);
      expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
    });

    testWidgets('opening rows fills the detail pane and grows the tab strip', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject([_session('claude', 'a'), _session('codex', 'b')]),
      );
      await tester.pumpAndSettle();
      await expandRosterProject(tester);

      await tester.tap(find.byKey(const Key('session-row-claude/a')));
      await tester.pumpAndSettle();
      expect(find.text('DETAIL claude/a'), findsOneWidget);
      // A single tab stays visible and closable.
      expect(
        find.byKey(const Key('open-session-tab-claude/a')),
        findsOneWidget,
      );

      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();
      expect(find.text('DETAIL codex/b'), findsOneWidget);
      // Now two tabs are open, so the strip appears.
      expect(
        find.byKey(const Key('open-session-tab-claude/a')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('open-session-tab-codex/b')), findsOneWidget);
    });

    testWidgets('expanded tab strip reflects an accepted rename immediately', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject([
          _session('claude', 'a', title: 'Before'),
          _session('codex', 'b', title: 'Other'),
        ]),
      );
      await tester.pumpAndSettle();
      await expandRosterProject(tester);
      await tester.tap(find.byKey(const Key('session-row-claude/a')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('session-row-codex/b')));
      await tester.pumpAndSettle();

      final context = tester.element(find.byType(SessionsWorkspace));
      ProviderScope.containerOf(context)
          .read(openSessionsControllerProvider.notifier)
          .renameSessionTitle('claude', 'a', 'After');
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byKey(const Key('open-session-tab-claude/a')),
          matching: find.text('After'),
        ),
        findsOneWidget,
      );
    });

    // The roster starts collapsed and only the async prefs restore opens it, so
    // these states need a frame past the restore. pumpAndSettle is not an
    // option here: the loading spinner animates forever.
    testWidgets('shows loading for initial and empty refresh states', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(const [], status: SessionListStatus.loading),
      );
      await pumpRestored(tester);

      expect(find.byKey(const Key('session-roster-loading')), findsOneWidget);
      expect(
        find.text('No sessions on this server yet. Create one to get started.'),
        findsNothing,
      );

      await tester.pumpWidget(
        buildSubject(const [], status: SessionListStatus.refreshing),
      );
      await pumpRestored(tester);

      expect(find.byKey(const Key('session-roster-loading')), findsOneWidget);
      expect(find.text('No sessions on this broker yet.'), findsNothing);
    });

    testWidgets(
      'shows broker connection actions after a completed empty load',
      (
        tester,
      ) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        await tester.pumpWidget(
          buildSubject(const [], hasBrokerClient: false),
        );
        await tester.pumpAndSettle();

        expect(find.byKey(const Key('session-roster-loading')), findsNothing);
        expect(
          find.text('Connect to a server to see its sessions.'),
          findsNWidgets(2),
        );
        expect(find.text('Connect to a server'), findsNWidgets(2));
        expect(find.byKey(const Key('sessions-empty-title')), findsOneWidget);
        expect(find.byKey(const Key('sessions-empty-connect')), findsOneWidget);
        expect(
          find.text(
            'No sessions on this server yet. Create one to get started.',
          ),
          findsNothing,
        );
      },
    );

    testWidgets(
      'a narrowing window empties the window, never the server',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        // The measured macOS host: 39 sessions, newest 24 days old, and a
        // roster that ships asking for seven days. Claiming the server has no
        // sessions was simply false, and it pointed at New Session instead of
        // at the filter that was hiding all 39.
        await tester.pumpWidget(
          buildSubject(
            const [],
            brokerClient: _CreateSessionFakeBrokerClient(),
            rosterWindow: '7d',
          ),
        );
        await tester.pumpAndSettle();

        expect(
          find.text(
            'Nothing was active in the last 7 days. '
            'This server may have older sessions.',
          ),
          findsOneWidget,
        );
        expect(
          find.text(
            'No sessions on this server yet. Create one to get started.',
          ),
          findsNothing,
        );
      },
    );

    testWidgets('the empty window offers its own way out', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      // The filter bar that also widens the window is not rendered while the
      // roster is empty, so without this the only route back to the reader's
      // own sessions is guessing that a filter exists somewhere.
      await tester.pumpWidget(
        buildSubject(
          const [],
          brokerClient: _CreateSessionFakeBrokerClient(),
          rosterWindow: '7d',
        ),
      );
      await tester.pumpAndSettle();

      final widen = find.byKey(const Key('workspace-empty-show-all'));
      expect(widen, findsOneWidget);
      expect(find.text('Show all sessions'), findsOneWidget);

      final container = ProviderScope.containerOf(
        tester.element(find.byType(SessionsWorkspace)),
      );
      await tester.tap(widen.first);
      await tester.pumpAndSettle();
      expect(
        container.read(sessionRosterWindowProvider).valueOrNull,
        SessionRosterQueryWindow.any,
      );
    });

    testWidgets('the one-day window says today, not seven days', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          const [],
          brokerClient: _CreateSessionFakeBrokerClient(),
          rosterWindow: '1d',
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.text(
          'Nothing was active today. This server may have older sessions.',
        ),
        findsOneWidget,
      );
    });

    testWidgets('keeps the connected empty workspace copy', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          const [],
          brokerClient: _CreateSessionFakeBrokerClient(),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.text('No sessions on this server yet. Create one to get started.'),
        findsOneWidget,
      );
      expect(_expandedCreateAction(tester), isNotNull);
      expect(find.text('Select a session to open it here.'), findsNothing);
      expect(find.byKey(const Key('sessions-empty-connect')), findsNothing);
    });

    testWidgets(
      'connected empty workspace disables creation when no agent is ready',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        await tester.pumpWidget(
          buildSubject(
            const [],
            brokerClient: _NoCreateSessionBrokerClient(),
          ),
        );
        await tester.pumpAndSettle();

        expect(
          find.text(
            'No registered agent on this server is ready to create sessions.',
          ),
          findsOneWidget,
        );
        expect(find.textContaining('Create one'), findsNothing);
        expect(find.text('Select a session to open it here.'), findsNothing);
        expect(_expandedCreateAction(tester), isNull);
      },
    );

    testWidgets(
      'connected empty workspace reports readiness while checking',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final heldReadiness = Completer<List<AgentInfo>>();
        final client = _ScriptedWorkspaceCapabilityClient([
          () => heldReadiness.future,
        ]);
        await tester.pumpWidget(buildSubject(const [], brokerClient: client));
        await tester.pump();
        await tester.pump();

        expect(
          find.text(
            'Checking whether a registered agent can create sessions…',
          ),
          findsOneWidget,
        );
        expect(
          find.textContaining('No registered agent on this server is ready'),
          findsNothing,
        );
        expect(_expandedCreateAction(tester), isNull);

        heldReadiness.complete(const []);
        await tester.pumpAndSettle();
      },
    );

    testWidgets(
      'connected empty workspace reports a readiness check failure',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final client = _ScriptedWorkspaceCapabilityClient([
          () => Future<List<AgentInfo>>.error(StateError('starting')),
        ]);
        await tester.pumpWidget(buildSubject(const [], brokerClient: client));
        await tester.pumpAndSettle();

        expect(
          find.text(
            "Couldn't check whether an agent can create sessions. Refresh to "
            'try again.',
          ),
          findsOneWidget,
        );
        expect(
          find.textContaining('No registered agent on this server is ready'),
          findsNothing,
        );
        expect(_expandedCreateAction(tester), isNull);
      },
    );

    testWidgets(
      'periodic Sessions refresh recovers creation readiness without '
      'remounting',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final client = _ScriptedWorkspaceCapabilityClient([
          () async => const [],
          () async => const [_workspaceCreationReadyAgent],
        ]);
        await tester.pumpWidget(
          buildSubject(const [], brokerClient: client),
        );
        await tester.pumpAndSettle();
        expect(_expandedCreateAction(tester), isNull);

        final container = ProviderScope.containerOf(
          tester.element(find.byType(SessionsWorkspace)),
        );
        await container.read(sessionRosterResumeRefreshProvider)();
        await tester.pumpAndSettle();

        expect(_expandedCreateAction(tester), isNotNull);
        expect(find.textContaining('Create one'), findsOneWidget);
      },
    );

    testWidgets('expanded creation readiness retries after request failure', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final client = _ScriptedWorkspaceCapabilityClient([
        () => Future<List<AgentInfo>>.error(StateError('starting')),
        () async => const [_workspaceCreationReadyAgent],
      ]);
      await tester.pumpWidget(buildSubject(const [], brokerClient: client));
      await tester.pumpAndSettle();
      expect(_expandedCreateAction(tester), isNull);

      final container = ProviderScope.containerOf(
        tester.element(find.byType(SessionsWorkspace)),
      );
      await container.read(sessionCreationReadyProvider.notifier).refresh();
      await tester.pumpAndSettle();

      expect(_expandedCreateAction(tester), isNotNull);
      expect(client.listAgentCalls, 2);
    });

    testWidgets('expanded manual refresh rechecks creation readiness', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final client = _ScriptedWorkspaceCapabilityClient([
        () async => const [_workspaceCreationReadyAgent],
        () async => const [],
      ]);
      await tester.pumpWidget(buildSubject(const [], brokerClient: client));
      await tester.pumpAndSettle();
      expect(_expandedCreateAction(tester), isNotNull);

      await tester.tap(find.byKey(const Key('roster-freshness-refresh')));
      await tester.pumpAndSettle();

      expect(_expandedCreateAction(tester), isNull);
      expect(client.listAgentCalls, 2);
    });

    testWidgets(
      'expanded readiness rejects an old server result after switching',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final heldA = Completer<List<AgentInfo>>();
        final client = _ScriptedWorkspaceCapabilityClient([
          () => heldA.future,
          () async => const [_workspaceCreationReadyAgent],
        ]);
        await tester.pumpWidget(buildSubject(const [], brokerClient: client));
        await tester.pump();
        await tester.pump();

        final container = ProviderScope.containerOf(
          tester.element(find.byType(SessionsWorkspace)),
        );
        container
            .read(activeBrokerProfileProvider.notifier)
            .state = BrokerProfile(
          id: 'server-b',
          displayName: 'server-b',
          baseUri: Uri.parse('https://server-b.example'),
          createdAt: DateTime(2026),
          incarnationId: 'server-b-generation',
        );
        await tester.pumpAndSettle();
        expect(_expandedCreateAction(tester), isNotNull);

        heldA.complete(const []);
        await tester.pumpAndSettle();

        expect(_expandedCreateAction(tester), isNotNull);
        expect(
          container.read(sessionCreationReadyProvider).source?.profileId,
          'server-b',
        );
      },
    );

    testWidgets('renders the broker connection empty state in dark mode', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          const [],
          brightness: Brightness.dark,
          hasBrokerClient: false,
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Connect to a server'), findsNWidgets(2));
      expect(find.byKey(const Key('sessions-empty-title')), findsOneWidget);
      expect(find.byKey(const Key('sessions-empty-connect')), findsOneWidget);
    });

    testWidgets(
      'a failed refresh over retained rows states it once, in the slot',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        // Expanded used to add its own `session-roster-stale-error` banner with
        // a second Retry while the shared slot span forever, and Compact had no
        // counterpart at all. One failure, one owner, both layouts (R0b).
        final controller = _StubSessionListController(
          SessionListState(
            status: SessionListStatus.error,
            error: const LocalizedFailure.notice(FailureLead.loadSessions),
            sessions: [_session('claude', 'kept', title: 'Kept session')],
          ),
        );
        await tester.pumpWidget(
          buildSubject(
            [_session('claude', 'kept', title: 'Kept session')],
            status: SessionListStatus.error,
            error: const LocalizedFailure.notice(FailureLead.loadSessions),
            controller: controller,
          ),
        );
        await pumpRestored(tester);
        await expandRosterProject(tester, settle: false);

        expect(find.text('Kept session'), findsOneWidget);
        expect(
          find.byKey(const Key('session-roster-stale-error')),
          findsNothing,
        );
        expect(find.byKey(const Key('roster-freshness-busy')), findsNothing);
        expect(find.byKey(const Key('roster-freshness-retry')), findsOneWidget);

        final before = controller.loadCount;
        await tester.tap(find.byKey(const Key('roster-freshness-retry')));
        await tester.pump();
        expect(controller.loadCount, before + 1);
      },
    );

    testWidgets('shows an initial-load error with retry', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final controller = _StubSessionListController(
        const SessionListState(
          status: SessionListStatus.error,
          error: LocalizedFailure.notice(FailureLead.loadSessions),
        ),
      );
      await tester.pumpWidget(
        buildSubject(
          const [],
          status: SessionListStatus.error,
          error: const LocalizedFailure.notice(FailureLead.loadSessions),
          controller: controller,
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('session-roster-error')), findsOneWidget);
      expect(find.text("Couldn't load sessions."), findsOneWidget);
      expect(
        find.widgetWithText(SelectableText, "Couldn't load sessions."),
        findsOneWidget,
      );
      final initialLoads = controller.loadCount;
      await tester.tap(find.byKey(const Key('session-roster-retry')));
      await tester.pump();
      expect(controller.loadCount, initialLoads + 1);
    });

    testWidgets('keeps stale sessions visible while refreshing', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          [_session('claude', 'stale')],
          status: SessionListStatus.refreshing,
        ),
      );
      // The shared status slot animates while busy, so this state never
      // settles; pump explicit frames instead.
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      await expandRosterProject(tester, settle: false);

      expect(find.byKey(const Key('session-row-claude/stale')), findsOneWidget);
      // R0b: one owner. The Expanded-only `Updating…` subtitle is gone; the
      // shared top-right slot is the single place that reports the refresh.
      expect(
        find.byKey(const Key('roster-freshness-busy')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('session-roster-loading')), findsNothing);
    });

    testWidgets('refresh status does not move header actions or roster', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final controller = _StubSessionListController(
        SessionListState(
          status: SessionListStatus.loaded,
          sessions: [_session('claude', 'stable')],
        ),
      );
      await tester.pumpWidget(
        buildSubject(
          [_session('claude', 'stable')],
          controller: controller,
        ),
      );
      await tester.pumpAndSettle();
      await expandRosterProject(tester);

      final attention = find.byKey(
        const Key('sessions-workspace-attention'),
      );
      final rosterRow = find.byKey(const Key('session-row-claude/stable'));
      final statusSlot = find.byKey(const Key('roster-freshness-slot'));
      final actionCenterBefore = tester.getCenter(attention);
      final rosterTopBefore = tester.getTopLeft(rosterRow);
      final slotCenterBefore = tester.getCenter(statusSlot);
      final slotSizeBefore = tester.getSize(statusSlot);

      expect(find.byKey(const Key('roster-freshness-refresh')), findsOneWidget);
      controller.setStatus(SessionListStatus.refreshing);
      await tester.pump();

      // R0b: the same slot, in the same place, at the same size — Refresh is
      // replaced in place by one progress glyph, so nothing around it moves.
      expect(find.byKey(const Key('roster-freshness-busy')), findsOneWidget);
      expect(find.byKey(const Key('roster-freshness-refresh')), findsNothing);
      expect(tester.getCenter(attention), actionCenterBefore);
      expect(tester.getTopLeft(rosterRow), rosterTopBefore);
      expect(tester.getCenter(statusSlot), slotCenterBefore);
      expect(tester.getSize(statusSlot), slotSizeBefore);
    });

    testWidgets('header exposes contextual actions and unread badge', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(buildSubject(const [], unreadCount: 3));
      await tester.pumpAndSettle();

      expect(
        find.byKey(const Key('sessions-workspace-attention')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-settings')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-global-new')),
        findsOneWidget,
      );
      expect(find.text('3'), findsOneWidget);
    });

    // The roster is HTTP-only, so a session that finishes while the list is on
    // screen keeps a stale "Working" label until something refetches it.
    testWidgets('polls the roster while the workspace is foregrounded', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final controller = _StubSessionListController(
        SessionListState(
          status: SessionListStatus.loaded,
          sessions: [_session('claude', 's1')],
        ),
      );
      await tester.pumpWidget(buildSubject(const [], controller: controller));
      await tester.pump();
      final afterMount = controller.loadCount;

      await tester.pump(WorkspaceFrame.rosterPollInterval);
      expect(controller.loadCount, afterMount + 1);
      await tester.pump(WorkspaceFrame.rosterPollInterval);
      expect(controller.loadCount, afterMount + 2);

      // Background refreshes must not flash the "Updating…" affordance.
      expect(controller.silentLoadCount, 2);
    });

    // Re-flagged item 30: creating a session used to await a full roster
    // reload before opening the result, which on a large broker meant seconds
    // of nothing after the sheet closed (and no open at all if the widget
    // unmounted mid-reload). The created session must appear immediately,
    // with the roster catching up in the background.
    testWidgets(
      'a created session opens before the roster reload completes',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final preparedSessions = <SessionInfo>[];
        final controller = _HangingLoadSessionListController(
          SessionListState(
            status: SessionListStatus.loaded,
            sessions: [_session('claude', 'a')],
          ),
        );
        await tester.pumpWidget(
          buildSubject(
            [_session('claude', 'a')],
            controller: controller,
            brokerClient: _CreateSessionFakeBrokerClient(),
            connectionPreparer: (container, session) async {
              preparedSessions.add(session);
              return NewSessionConnectionHandoff(() {});
            },
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(
          find.byKey(const Key('sessions-workspace-global-new')),
        );
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.byKey(const Key('new-session-submit')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const Key('new-session-submit')));
        await tester.pumpAndSettle();

        // The detail pane shows the new session even though the roster
        // reload will never complete in this test.
        expect(find.text('DETAIL codex/created'), findsOneWidget);
        expect(
          preparedSessions.map((session) => '${session.tool}/${session.id}'),
          ['codex/created'],
        );
        // And the roster refresh was requested in the background, silently
        // (no "Updating…" flash for a create the user already saw succeed).
        expect(controller.silentLoadCount, greaterThanOrEqualTo(1));
      },
    );

    testWidgets(
      'a created tab opens while its Drive handoff is still connecting',
      (tester) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final connecting = Completer<NewSessionConnectionHandoff>();
        await tester.pumpWidget(
          buildSubject(
            const [],
            brokerClient: _CreateSessionFakeBrokerClient(),
            connectionPreparer: (container, session) => connecting.future,
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(
          find.byKey(const Key('sessions-workspace-global-new')),
        );
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.byKey(const Key('new-session-submit')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const Key('new-session-submit')));
        for (var frame = 0; frame < 4; frame += 1) {
          await tester.pump();
        }

        expect(find.text('DETAIL codex/created'), findsOneWidget);
        expect(
          find.byKey(const Key('new-session-launch-page')),
          findsNothing,
        );

        connecting.complete(NewSessionConnectionHandoff(() {}));
        await tester.pump();
        await tester.pump();

        expect(find.text('DETAIL codex/created'), findsOneWidget);
        expect(
          find.byKey(const Key('new-session-launch-page')),
          findsNothing,
        );
      },
    );

    testWidgets('refetches the roster immediately on lifecycle resume', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final controller = _StubSessionListController(
        SessionListState(
          status: SessionListStatus.loaded,
          sessions: [_session('claude', 's1')],
        ),
      );
      await tester.pumpWidget(buildSubject(const [], controller: controller));
      await tester.pump();

      // Hiding the tab stops the poll (browsers throttle hidden-tab timers to
      // >=1min anyway, so the poll is not what makes this feel fixed).
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      await tester.pump();
      final whileHidden = controller.loadCount;
      await tester.pump(WorkspaceFrame.rosterPollInterval * 3);
      expect(
        controller.loadCount,
        whileHidden,
        reason: 'a hidden workspace should not poll',
      );

      // Returning to the tab refetches at once rather than waiting out the
      // interval — this is the path that clears the stale status on return.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(controller.loadCount, whileHidden + 1);

      // ...and polling resumes with it.
      await tester.pump(WorkspaceFrame.rosterPollInterval);
      expect(controller.loadCount, whileHidden + 2);
    });
  });

  group('SessionsWorkspace split resizer', () {
    final sash = find.byKey(const Key('workspace-split-sash'));
    final rosterPane = find.byKey(const Key('workspace-roster-pane'));
    final expandTab = find.byKey(const Key('workspace-roster-expand-tab'));

    double rosterWidth(WidgetTester tester) => tester.getSize(rosterPane).width;

    /// Widens the surface so the roster has room to reach its 480dp ceiling.
    /// At the stock 800dp test surface the window rule (`width - 480`) would
    /// cap the roster at 320 and mask the real clamp.
    Future<void> useWideSurface(WidgetTester tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
    }

    Future<void> dragSash(WidgetTester tester, double dx) async {
      await tester.drag(sash, Offset(dx, 0));
      await tester.pumpAndSettle();
    }

    // The owner's override on the spec: the side session list starts closed,
    // and only a saved preference reopens it.
    testWidgets('opens the roster on first use', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          [_session('claude', 'a')],
          prefsStore: _FakeWorkspacePrefsStore(),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterPane, findsOneWidget);
      expect(sash, findsOneWidget);
      expect(find.byKey(const Key('session-row-claude/a')), findsNothing);
      expect(expandTab, findsNothing);
      // The detail pane still fills the workspace.
      expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
    });

    // Restoring never writes, so a user who keeps the roster closed keeps null
    // prefs forever. If the roster defaulted to open, that user would see the
    // 320dp roster flash on *every* launch, not just the first — so there must
    // be no expanded frame at all before the store read lands.
    testWidgets('never renders an expanded roster before the restore lands', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          [_session('claude', 'a')],
          prefsStore: _FakeWorkspacePrefsStore(),
        ),
      );

      // The very first frame, before the async restore has resolved.
      expect(rosterPane, findsNothing);
      expect(sash, findsNothing);
      expect(find.byKey(const Key('session-row-claude/a')), findsNothing);

      // And it stays that way once the (empty) store has been read.
      await tester.pumpAndSettle();
      expect(rosterPane, findsOneWidget);
      expect(expandTab, findsNothing);
    });

    // The mirror of the above: an expanded roster is a restored preference, not
    // a default, so it only appears after the store read.
    testWidgets('a saved expanded roster appears only after the restore', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          const [],
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(
              width: WorkspaceFrame.defaultSidebarWidth,
              collapsed: false,
            ),
          ),
        ),
      );
      expect(rosterPane, findsNothing);

      await tester.pumpAndSettle();
      expect(rosterPane, findsOneWidget);
      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);
    });

    // Collapsing must not strand Attention/Settings: the Expanded layout has no
    // bottom nav and no command surface, so the rail is their only route while
    // the roster is closed. router_test covers the navigation itself.
    testWidgets('the collapsed rail keeps the workspace actions reachable', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        buildSubject(
          const [],
          unreadCount: 3,
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(
              width: WorkspaceFrame.defaultSidebarWidth,
              collapsed: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterPane, findsNothing);
      expect(expandTab, findsOneWidget);
      expect(
        find.byKey(const Key('sessions-workspace-attention')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-settings')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-global-new')),
        findsOneWidget,
      );
      // The unread badge survives the collapse.
      expect(find.text('3'), findsOneWidget);
    });

    // The header sheds Attention/Settings only once they genuinely stop
    // fitting, so the sliver roster keeps them for as long as it can.
    testWidgets('a sliver roster keeps its actions until they cannot fit', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(
        buildSubject(
          const [],
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(
              width: WorkspaceSidebar.compactWidth,
              collapsed: false,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterWidth(tester), WorkspaceSidebar.compactWidth);
      expect(
        find.byKey(const Key('sessions-workspace-attention')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-settings')),
        findsOneWidget,
      );
    });

    // At the 120dp floor the three buttons no longer fit; the header drops the
    // secondary pair rather than overflowing. New session, the roster's own
    // action, stays.
    testWidgets('the 120dp floor sheds secondary actions without overflow', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(
        buildSubject(
          const [],
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(
              width: WorkspaceFrame.minSidebarWidth,
              collapsed: false,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterWidth(tester), WorkspaceFrame.minSidebarWidth);
      expect(
        find.byKey(const Key('sessions-workspace-global-new')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('sessions-workspace-attention')),
        findsOneWidget,
      );
    });

    testWidgets('the expand tab reopens the roster at the default width', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final store = _FakeWorkspacePrefsStore(
        const WorkspaceRosterPrefs(
          width: WorkspaceFrame.defaultSidebarWidth,
          collapsed: true,
        ),
      );
      await tester.pumpWidget(
        buildSubject([_session('claude', 'a')], prefsStore: store),
      );
      await tester.pumpAndSettle();

      await tester.tap(expandTab);
      await tester.pumpAndSettle();
      await expandRosterProject(tester);

      expect(rosterPane, findsOneWidget);
      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);
      expect(find.byKey(const Key('session-row-claude/a')), findsOneWidget);
      expect(expandTab, findsNothing);

      // Expanding is a choice, so it is now the saved preference.
      await tester.pump(SessionsWorkspace.resizePersistDebounce);
      expect(store.saved?.collapsed, isFalse);
      expect(store.saved?.width, WorkspaceFrame.defaultSidebarWidth);
    });

    testWidgets('a saved split is restored on mount', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(
        buildSubject(
          const [],
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(width: 420, collapsed: false),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterWidth(tester), 420);
    });

    // A window narrower than the one the width was saved on must not starve the
    // detail pane: 900 - 480 leaves the roster 420.
    testWidgets('a restored split is clamped to the current window', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.binding.setSurfaceSize(const Size(920, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));

      await tester.pumpWidget(
        buildSubject(
          const [],
          prefsStore: _FakeWorkspacePrefsStore(
            const WorkspaceRosterPrefs(width: 470, collapsed: false),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(rosterWidth(tester), 440);
    });

    testWidgets(
      'dragging right grows the roster and uses the available window width',
      (
        tester,
      ) async {
        await tester.binding.setSurfaceSize(const Size(1200, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        await useWideSurface(tester);
        await tester.pumpWidget(buildSubject(const []));
        await tester.pumpAndSettle();
        expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);

        await dragSash(tester, 60);
        expect(rosterWidth(tester), greaterThan(320));
        expect(
          rosterWidth(tester),
          lessThanOrEqualTo(1200 - WorkspaceFrame.mainMinPaneWidth),
        );

        await dragSash(tester, 1000);
        expect(rosterWidth(tester), 1200 - WorkspaceFrame.mainMinPaneWidth);
      },
    );

    testWidgets('split sash shows a resize line only during interaction', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(buildSubject(const []));
      await tester.pumpAndSettle();

      const lineKey = Key('workspace-split-sash-line');
      expect(find.byKey(lineKey), findsNothing);

      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      addTearDown(mouse.removePointer);
      await mouse.moveTo(tester.getCenter(sash));
      await tester.pump();

      final hoveredLine = tester.widget<Container>(find.byKey(lineKey));
      expect(hoveredLine.constraints?.maxWidth, 2);
      await mouse.moveTo(Offset.zero);
      await tester.pump();
      expect(find.byKey(lineKey), findsNothing);
    });

    // Arrow keys step the split without the touch slop a drag carries, so this
    // is where the 120dp floor is asserted exactly.
    testWidgets('arrow keys step the split and clamp at the 120dp floor', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(buildSubject(const []));
      await tester.pumpAndSettle();

      tester
          .state<WorkspaceSplitSashState>(find.byType(WorkspaceSplitSash))
          .focusForTest();
      await tester.pump();

      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pump();
      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth - 16);

      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pump();
      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);

      // Shift coarsens the step to 64dp; four of them run into the floor.
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      for (var i = 0; i < 4; i++) {
        await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
        await tester.pump();
      }
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      expect(rosterWidth(tester), WorkspaceFrame.minSidebarWidth);

      // Home resets to the default split.
      await tester.sendKeyEvent(LogicalKeyboardKey.home);
      await tester.pump();
      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);
    });

    testWidgets('dragging past the snap collapses the roster', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(buildSubject([_session('claude', 'a')]));
      await tester.pumpAndSettle();

      await dragSash(tester, -1000);

      expect(rosterPane, findsNothing);
      expect(find.byKey(const Key('session-row-claude/a')), findsNothing);
      expect(expandTab, findsOneWidget);
    });

    // Reopening restores the width the collapse drag started from, not the
    // floor the pointer dragged through on its way past the snap.
    testWidgets('expanding restores the pre-collapse width', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(buildSubject(const []));
      await tester.pumpAndSettle();

      await dragSash(tester, 1000);
      expect(rosterWidth(tester), 1200 - WorkspaceFrame.mainMinPaneWidth);

      await dragSash(tester, -1000);
      expect(expandTab, findsOneWidget);

      await tester.tap(expandTab);
      await tester.pumpAndSettle();
      expect(rosterWidth(tester), 1200 - WorkspaceFrame.mainMinPaneWidth);
    });

    testWidgets('double-clicking the sash resets to the default width', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      await tester.pumpWidget(buildSubject(const []));
      await tester.pumpAndSettle();

      await dragSash(tester, 1000);
      expect(rosterWidth(tester), 1200 - WorkspaceFrame.mainMinPaneWidth);

      await tester.tap(sash);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(sash);
      await tester.pumpAndSettle();

      expect(rosterWidth(tester), WorkspaceFrame.defaultSidebarWidth);
    });

    testWidgets('a resize is persisted once it settles', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      final store = _FakeWorkspacePrefsStore(
        const WorkspaceRosterPrefs(
          width: WorkspaceFrame.defaultSidebarWidth,
          collapsed: false,
        ),
      );
      await tester.pumpWidget(buildSubject(const [], prefsStore: store));
      await tester.pumpAndSettle();
      final savesBefore = store.saveCount;

      await tester.drag(sash, const Offset(1000, 0));
      await tester.pump();
      // Debounced: nothing is written while the drag is still settling.
      expect(store.saveCount, savesBefore);

      await tester.pump(SessionsWorkspace.resizePersistDebounce);
      expect(store.saveCount, savesBefore + 1);
      expect(store.saved?.width, 1200 - WorkspaceFrame.mainMinPaneWidth);
      expect(store.saved?.collapsed, isFalse);
    });

    testWidgets('collapsing is persisted', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await useWideSurface(tester);
      final store = _FakeWorkspacePrefsStore(
        const WorkspaceRosterPrefs(width: 400, collapsed: false),
      );
      await tester.pumpWidget(buildSubject(const [], prefsStore: store));
      await tester.pumpAndSettle();

      await dragSash(tester, -1000);
      await tester.pump(SessionsWorkspace.resizePersistDebounce);

      expect(store.saved?.collapsed, isTrue);
      // The reopen width survives the collapse.
      expect(store.saved?.width, 400);
    });
  });
}

class _StubSessionListController extends SessionListController {
  _StubSessionListController(this._preset);

  final SessionListState _preset;
  int loadCount = 0;
  int silentLoadCount = 0;

  @override
  SessionListState build() => _preset;

  // The workspace triggers an initial load(); keep the preset roster instead of
  // hitting the real repository.
  @override
  Future<void> load({bool silent = false}) async {
    loadCount += 1;
    if (silent) silentLoadCount += 1;
  }

  void setStatus(SessionListStatus status) {
    state = state.copyWith(status: status);
  }
}

/// Records load requests but never completes them, so tests can prove the
/// workspace no longer serializes anything behind a roster reload.
class _HangingLoadSessionListController extends _StubSessionListController {
  _HangingLoadSessionListController(super.preset);

  @override
  Future<void> load({bool silent = false}) {
    loadCount += 1;
    if (silent) silentLoadCount += 1;
    return Completer<void>().future;
  }
}

/// The New session action's callback, from the sidebar row or the collapsed
/// rail's button; both tap through an [InkWell].
VoidCallback? _expandedCreateAction(WidgetTester tester) => tester
    .widget<InkWell>(
      find
          .descendant(
            of: find.byKey(const Key('sessions-workspace-global-new')),
            matching: find.byType(InkWell),
          )
          .first,
    )
    .onTap;

const AgentInfo _workspaceCreationReadyAgent = AgentInfo(
  id: 'codex',
  displayName: 'Codex',
  capabilities: AgentCapabilities(
    integrationKind: IntegrationKind.jsonrpcStdio,
    attachModes: [AttachMode.resume],
    supportsObserve: true,
    supportsResume: true,
    supportsLiveAttach: false,
    supportsNativeArtifact: false,
    supportsNativeFileInput: false,
    supportsModelSwitch: true,
    permissionGranularity: PermissionGranularity.perSession,
  ),
  canCreateSession: true,
  canRenameNative: false,
  canFork: false,
  canClone: false,
  canTranscriptExport: false,
);

final class _ScriptedWorkspaceCapabilityClient extends BrokerClient {
  _ScriptedWorkspaceCapabilityClient(this.responses)
    : super(baseUrl: 'http://test');

  final List<Future<List<AgentInfo>> Function()> responses;
  int listAgentCalls = 0;

  @override
  Future<List<AgentInfo>> listAgents() {
    listAgentCalls += 1;
    return responses.removeAt(0)();
  }

  @override
  void close() {}
}

/// Minimal broker client for the New Session sheet: one creatable agent and an
/// immediate create that returns `codex/created`.
final class _CreateSessionFakeBrokerClient extends BrokerClient {
  _CreateSessionFakeBrokerClient() : super(baseUrl: 'http://test');

  @override
  Future<List<AgentInfo>> listAgents() async => const [
    AgentInfo(
      id: 'codex',
      displayName: 'Codex',
      capabilities: AgentCapabilities(
        integrationKind: IntegrationKind.jsonrpcStdio,
        attachModes: [AttachMode.resume],
        supportsObserve: true,
        supportsResume: true,
        supportsLiveAttach: false,
        supportsNativeArtifact: false,
        supportsNativeFileInput: false,
        supportsModelSwitch: true,
        permissionGranularity: PermissionGranularity.perSession,
      ),
      canCreateSession: true,
      canSelectModelAtCreation: true,
      canRenameNative: false,
      canFork: false,
      canClone: false,
      canTranscriptExport: false,
    ),
  ];

  @override
  Future<ModelCatalogResponse> listAgentModels(String tool) async =>
      ModelCatalogResponse(tool: tool, models: const [], refreshedAt: 1);

  @override
  Future<CreateSessionResponse> createSession(
    String tool, {
    String? directory,
    String? title,
    SessionCurrentModel? model,
    String? permissionMode,
  }) async {
    return CreateSessionResponse(
      session: SessionInfo(
        id: 'created',
        tool: tool,
        title: title ?? '',
        status: SessionStatus.idle,
        attachMode: AttachMode.resume,
      ),
      attachMode: 'resume',
    );
  }

  @override
  void close() {}
}

final class _NoCreateSessionBrokerClient extends BrokerClient {
  _NoCreateSessionBrokerClient() : super(baseUrl: 'http://test');

  @override
  Future<List<AgentInfo>> listAgents() async => const [];
}

class _FakeWorkspacePrefsStore implements WorkspacePrefsStore {
  _FakeWorkspacePrefsStore([this.saved]);

  /// The persisted split; null means nothing has ever been saved (first run).
  WorkspaceRosterPrefs? saved;
  int saveCount = 0;

  @override
  Future<WorkspaceRosterPrefs?> loadRoster() async => saved;

  @override
  Future<void> saveRoster(WorkspaceRosterPrefs prefs) async {
    saved = prefs;
    saveCount += 1;
  }

  @override
  Future<WorkspaceRosterPrefs?> loadFilePane() async => savedFilePane;

  @override
  Future<void> saveFilePane(WorkspaceRosterPrefs prefs) async {
    savedFilePane = prefs;
    fileSaveCount += 1;
  }

  /// The persisted file-pane split; null means the user has never set one.
  WorkspaceRosterPrefs? savedFilePane;
  int fileSaveCount = 0;
}

class _FakeOpenSessionsStore implements OpenSessionsStore {
  final Map<String, OpenSessionsSnapshot> saved =
      <String, OpenSessionsSnapshot>{};

  @override
  Future<OpenSessionsSnapshot> load(String profileId) async =>
      saved[profileId] ?? OpenSessionsSnapshot.empty;

  @override
  Future<void> save(String profileId, OpenSessionsSnapshot snapshot) async {
    saved[profileId] = snapshot;
  }
}

class _NoopDriveIntentStore implements SessionDriveIntentStore {
  @override
  Future<SessionDriveProvenance?> read({
    required String brokerProfileId,
    required String tool,
    required String sessionId,
  }) async => null;

  @override
  Future<void> rememberAppCreated({
    required String brokerProfileId,
    required String tool,
    required String sessionId,
    SessionDriveRestoreMode restoreMode = SessionDriveRestoreMode.resume,
  }) async {}

  @override
  Future<void> rememberTakeover({
    required String brokerProfileId,
    required String tool,
    required String sessionId,
  }) async {}

  @override
  Future<void> clear({
    required String brokerProfileId,
    required String tool,
    required String sessionId,
  }) async {}
}

class _FakeFilePanesStore implements FilePanesStore {
  FilePanesState _state = FilePanesState.empty;

  @override
  Future<FilePanesState> load(String sourceKey) async => _state;

  @override
  Future<void> save(String sourceKey, FilePanesState state) async {
    _state = state;
  }
}
