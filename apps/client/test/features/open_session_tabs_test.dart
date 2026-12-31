// F02 — Open-session tabs, through the real App.
import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_feed_runtime.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/roster/roster_snapshot_store.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:drift/drift.dart' show Value;
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/composer_driver.dart';
import '../support/feature/cosyncing_app.dart';
import '../support/feature/fake_broker.dart';
import '../support/feature/roster_driver.dart';

final AppLocalizations en = lookupAppLocalizations(const Locale('en'));

FakeBroker studioWithThree(FeatureContext f) =>
    f.network.add('http://studio.test:7734')
      ..addSession('s1', 'Fix login')
      ..addSession('s2', 'Tidy styles')
      ..addSession('s3', 'Write docs');

void main() {
  group('opening and closing', () {
    featureTest(
      'modifier selection closes a disjoint group or range with one Undo',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.openFromRoster('s3');
        await app.tap(app.tab('s1'));
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await app.tap(app.tab('s3'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        expect(app.activeTabKey, 'codex/s1');
        expect(
          find.byKey(const Key('workspace-close-selected-tabs')),
          findsOneWidget,
        );
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await app.tap(app.tab('s1'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await app.chord(LogicalKeyboardKey.escape);
        expect(
          find.byKey(const Key('workspace-close-selected-tabs')),
          findsNothing,
        );
        await app.chord(
          LogicalKeyboardKey.keyW,
          modifiers: [
            LogicalKeyboardKey.controlLeft,
            LogicalKeyboardKey.altLeft,
          ],
        );
        expect(app.openTabKeys, ['codex/s2', 'codex/s3']);
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2', 'codex/s3']);
        expect(app.activeTabKey, 'codex/s1');
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await app.tap(app.tab('s3'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await app.chord(
          LogicalKeyboardKey.keyW,
          modifiers: [
            LogicalKeyboardKey.controlLeft,
            LogicalKeyboardKey.altLeft,
          ],
        );
        expect(app.openTabKeys, ['codex/s2']);
        expect(app.activeTabKey, 'codex/s2');
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2', 'codex/s3']);
        expect(app.activeTabKey, 'codex/s1');
        await app.tap(app.tab('s1'));
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
        await app.tap(app.tab('s3'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
        expect(app.activeTabKey, 'codex/s1');
        await app.tapKey('workspace-close-selected-tabs');
        expect(app.openTabKeys, isEmpty);
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2', 'codex/s3']);
        await app.tap(app.tab('s1'));
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await app.tap(app.tab('s3'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await app.tapKey('open-session-tab-close-codex/s1');
        expect(app.openTabKeys, ['codex/s2', 'codex/s3']);
        await app.tap(app.tab('s2'));
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
        await app.tap(app.tab('s3'));
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
        await app.tapKey('workspace-close-selected-tabs');
        await app.openFromRoster('s3');
        await app.openFromRoster('s2');
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s3', 'codex/s2']);
        expect(
          studio.requests.where(
            (r) => r.method == 'DELETE' || r.path.endsWith('/end'),
          ),
          isEmpty,
        );
      },
    );
    featureTest(
      'a roster row opens one tab; opening it again only activates it; '
      'tabs keep the order they were opened in',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        expect(app.openTabKeys, isEmpty);

        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.openFromRoster('s1');
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
        expect(app.activeTabKey, 'codex/s1');
        expect(app.tabLabel('s1'), 'Fix login');

        await app.tester.tap(app.tab('s2'));
        await app.settle();
        expect(app.activeTabKey, 'codex/s2');
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
      },
    );

    featureTest(
      'a tab is named by its session, an unnamed session reads as untitled '
      'rather than by its id, and a rename on the broker reaches the tab',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('u1', '')
          ..addSession('t1', 'Original name');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openFromRoster('u1', cwd: '/work/studio');
        await app.openFromRoster('t1');

        expect(app.tabLabel('u1'), en.sessionDetailTitleUntitled);
        expect(find.text('u1'), findsNothing);
        expect(app.tabLabel('t1'), 'Original name');

        studio.updateSession('t1', {
          'title': '',
          'titlePending': true,
          'status': 'working',
        });
        await app.pumpUntil(
          () =>
              app.container
                  .read(openSessionsControllerProvider)
                  .valueOrNull
                  ?.refs
                  .where((ref) => ref.id == 't1')
                  .singleOrNull
                  ?.status ==
              SessionStatus.working,
          reason: 'activity updates while the title scan is pending',
        );
        expect(app.tabLabel('t1'), 'Original name');

        studio.updateSession('t1', {'title': 't1', 'titlePending': false});
        await app.pumpUntil(
          () => app.tabLabel('t1') == 't1',
          reason: 'an explicit title equal to the id stays a title',
        );
        studio.updateSession('t1', {'title': ''});
        await app.pumpUntil(
          () => app.tabLabel('t1') == en.sessionDetailTitleUntitled,
          reason: 'a native clear retires the cached name',
        );

        studio.updateSession('t1', {'title': 'Renamed upstream'});
        await app.pumpUntil(
          () => app.tabLabel('t1') == 'Renamed upstream',
          reason: 'the roster change reaches the open tab',
        );
      },
    );

    featureTest(
      'closing a tab, by its button or the middle mouse button, leaves the '
      'session running and in the roster; the neighbour takes over',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.openFromRoster('s3');
        expect(app.activeTabKey, 'codex/s3');

        await app.tapKey('open-session-tab-close-codex/s3');
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
        expect(app.activeTabKey, isNotNull);
        expect(app.row('s3'), findsOneWidget, reason: 'still in the roster');

        await app.tester.tap(
          app.tab('s1'),
          buttons: kMiddleMouseButton,
          kind: PointerDeviceKind.mouse,
        );
        await app.settle();
        expect(app.openTabKeys, ['codex/s2']);
        expect(app.activeTabKey, 'codex/s2');
        final ends = studio.requests.where(
          (r) => r.method == 'DELETE' || r.path.endsWith('/end'),
        );
        expect(ends, isEmpty, reason: 'closing a tab ends nothing');
      },
    );

    featureTest(
      'Close all tabs says sessions keep running and Undo brings every tab '
      'back in order',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.openFromRoster('s3');
        await app.tester.tap(app.tab('s2'));
        await app.settle();

        await app.tapKey('workspace-close-all-tabs');
        expect(app.openTabKeys, isEmpty);
        expect(find.text(en.workspaceTabsClosed), findsOneWidget);

        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2', 'codex/s3']);
        expect(app.activeTabKey, 'codex/s2');
      },
    );

    featureTest(
      'the closed-tabs notice goes away by itself, a later close replaces it '
      'so Undo means the last close, and accessible navigation keeps it',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.openFromRoster('s3');
        Future<void> closeTab(String id) async {
          await app.tap(app.tab(id));
          await app.chord(
            LogicalKeyboardKey.keyW,
            modifiers: [
              LogicalKeyboardKey.controlLeft,
              LogicalKeyboardKey.altLeft,
            ],
          );
        }

        await closeTab('s3');
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
        expect(find.text(en.workspaceTabsClosed), findsOneWidget);
        await app.waitForAbsent(find.byType(SnackBar));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);

        await app.openFromRoster('s3');
        await closeTab('s3');
        await closeTab('s2');
        expect(app.openTabKeys, ['codex/s1']);
        // Let the second notice finish replacing the first.
        await app.elapse(const Duration(milliseconds: 600));
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
        await app.waitForAbsent(find.byType(SnackBar));

        app.tester.platformDispatcher.accessibilityFeaturesTestValue =
            const FakeAccessibilityFeatures(accessibleNavigation: true);
        addTearDown(
          app.tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
        );
        await app.settle();
        await closeTab('s2');
        await app.elapse(const Duration(seconds: 8));
        expect(find.text(en.workspaceTabsClosed), findsOneWidget);
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        await app.waitForAbsent(find.byType(SnackBar));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
      },
    );

    featureTest('tabs can be reordered by dragging', (f) async {
      final studio = studioWithThree(f);
      await f.storage.seedServer(studio);
      final app = await f.launch();
      await app.openFromRoster('s1', cwd: '/work/studio');
      await app.openFromRoster('s2');
      await app.openFromRoster('s3');

      final from = app.tester.getCenter(app.tab('s3'));
      final gesture = await app.tester.startGesture(
        from,
        kind: PointerDeviceKind.mouse,
      );
      await app.tester.pump(const Duration(milliseconds: 100));
      final left = app.tester.getTopLeft(app.tab('s1')).dx;
      for (var x = from.dx; x > left - 20; x -= 20) {
        await gesture.moveTo(Offset(x, from.dy));
        await app.tester.pump(const Duration(milliseconds: 50));
      }
      await app.tester.pump(const Duration(milliseconds: 200));
      await gesture.up();
      await app.settle();
      expect(app.openTabKeys, ['codex/s3', 'codex/s1', 'codex/s2']);
    });
  });

  group('remembering tabs', () {
    featureTest(
      'offline legacy ID placeholders migrate while confirmed ID titles '
      'survive',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('legacy', 'legacy')
          ..addSession('confirmed', 'confirmed');
        await f.storage.seedServer(studio);
        var app = await f.launch();
        await app.openFromRoster('legacy', cwd: '/work/studio');
        await app.openFromRoster('confirmed');
        final db = f.storage.database;
        final memberships = await db.select(db.appSettingRows).get();
        for (final row in memberships) {
          if (!row.key.startsWith(openSessionMembershipSettingKeyPrefix)) {
            continue;
          }
          final payload = jsonDecode(row.value) as Map<String, dynamic>;
          final ref = payload['ref'] as Map<String, dynamic>;
          if (ref['id'] != 'legacy') continue;
          ref.remove('titleVersion');
          await (db.update(
            db.appSettingRows,
          )..where((candidate) => candidate.key.equals(row.key))).write(
            AppSettingRowsCompanion(value: Value(jsonEncode(payload))),
          );
        }
        final snapshots = await db.select(db.rosterSnapshotRows).get();
        expect(snapshots, isNotEmpty);
        for (final snapshot in snapshots) {
          final rows = jsonDecode(snapshot.rowsJson) as List<dynamic>;
          for (final row in rows.cast<Map<String, dynamic>>()) {
            if (row['id'] == 'legacy') row.remove('titleVersion');
          }
          await (db.update(db.rosterSnapshotRows)..where(
                (candidate) => candidate.brokerProfileId.equals(
                  snapshot.brokerProfileId,
                ),
              ))
              .write(
                RosterSnapshotRowsCompanion(rowsJson: Value(jsonEncode(rows))),
              );
        }
        studio.reachable = false;
        app = await f.restart();
        await app.pumpUntil(
          () => app.openTabKeys.length == 2,
          reason: 'saved tabs load without a broker',
        );
        expect(app.tabLabel('legacy'), en.sessionDetailTitleUntitled);
        expect(app.tabLabel('confirmed'), 'confirmed');
        // The cached roster is independently migrated, including while offline.
        final snapshot = await app.container
            .read(rosterSnapshotRepositoryProvider)
            .load(
              snapshots.single.brokerProfileId,
              endpoint: snapshots.single.endpoint,
            );
        expect(
          snapshot!.rows.singleWhere((row) => row.sessionId == 'legacy').title,
          '',
        );
        expect(
          snapshot.rows
              .singleWhere((row) => row.sessionId == 'confirmed')
              .title,
          'confirmed',
        );
      },
    );
    featureTest(
      'tabs and the active one come back after a restart; another server '
      'has its own set',
      (f) async {
        final studio = studioWithThree(f);
        final lab = f.network.add('http://lab.test:7734', machine: 'lab')
          ..addSession('l1', 'Lab run');
        await f.storage.seedServer(studio);
        await f.storage.seedServer(lab, active: false);
        var app = await f.launch();
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.openFromRoster('s2');
        await app.tester.tap(app.tab('s1'));
        await app.settle();

        app = await f.restart();
        await app.pumpUntil(
          () => app.openTabKeys.length == 2,
          reason: 'the working set loads',
        );
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
        expect(app.activeTabKey, 'codex/s1');

        await app.switchServer('http://lab.test:7734');
        await app.pumpUntil(
          () => app.rosterReads(lab).isNotEmpty && app.openTabKeys.isEmpty,
          reason: 'the lab loads with a working set of its own',
        );
        await app.openFromRoster('l1', cwd: '/work/lab');
        expect(app.openTabKeys, ['codex/l1']);

        await app.switchServer('http://studio.test:7734');
        await app.pumpUntil(
          () => app.openTabKeys.length == 2,
          reason: "studio's own tabs return",
        );
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
      },
    );

    featureTest(
      'a damaged saved tab is skipped, never blocking startup or the good ones',
      (f) async {
        final studio = studioWithThree(f);
        final server = await f.storage.seedServer(studio);
        final source = RosterSource.ofProfile(server).storageKey;
        final store = DriftOpenSessionsStore(f.storage.database);
        await store.openMember(
          source,
          const SessionRef.cachedIdentity(
            tool: 'codex',
            id: 's2',
            title: 'Tidy styles',
          ),
        );
        // A second record under the same source whose JSON is garbage.
        await f.storage.database
            .into(f.storage.database.appSettingRows)
            .insert(
              AppSettingRowsCompanion.insert(
                key:
                    '$openSessionMembershipSettingKeyPrefix'
                    '${_hex(source)}:${_hex('codex/broken')}',
                value: '{not json',
                updatedAt: DateTime.now(),
              ),
            );
        final app = await f.launch();
        await app.pumpUntil(
          () => app.openTabKeys.isNotEmpty,
          reason: 'the good tab loads',
        );
        expect(app.openTabKeys, ['codex/s2']);
        expect(find.text('Tidy styles'), findsWidgets);
      },
    );

    featureTest(
      'a session opened from the last-known roster becomes a tab that claims '
      'no activity until the broker answers',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('s1', 'Fix login', status: SessionStatus.needsInput);
        await f.storage.seedServer(studio);
        var app = await f.launch();
        await app.elapse(const Duration(seconds: 1));
        SessionStatus? statusOf(String id) => app.container
            .read(openSessionsControllerProvider)
            .valueOrNull
            ?.refs
            .where((r) => r.id == id)
            .singleOrNull
            ?.status;

        final held = studio.holdWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
        );
        app = await f.restart();
        await app.tester.tap(
          find.byKey(const Key('cached-project-header-/work/studio')),
        );
        await app.settle();
        await app.tester.tap(
          find.byWidgetPredicate(
            (w) =>
                w.key is ValueKey<String> &&
                (w.key! as ValueKey<String>).value.startsWith(
                  'cached-session-row-',
                ) &&
                (w.key! as ValueKey<String>).value.endsWith('codex/s1'),
          ),
        );
        await app.settle();
        expect(app.openTabKeys, ['codex/s1']);
        expect(statusOf('s1'), isNull, reason: 'the cache stores no activity');

        held.release();
        await app.pumpUntil(
          () => statusOf('s1') == SessionStatus.needsInput,
          reason: "the broker's own status reaches the tab",
        );
      },
    );

    featureTest(
      'a link straight to a session opens it as a tab on a cold start',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch(initialLocation: '/sessions/codex/s2');
        await app.pumpUntil(
          () => app.openTabKeys.contains('codex/s2'),
          reason: 'the linked session opens',
        );
        expect(app.activeTabKey, 'codex/s2');
        expect(
          f.network.sockets.any((s) => s.url.path.contains('/codex/s2/')),
          isTrue,
        );
      },
    );
  });

  group('layouts', () {
    featureTest(
      'opening a session on a phone, then resizing to desktop and back, keeps '
      'that session open in both layouts',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch(viewport: FeatureViewport.phone);
        await app.tapKey('workspace-open-drawer');
        await app.expandProject('/work/studio');
        await app.tester.tap(app.row('s2'));
        await app.settle();

        f.tester.view.physicalSize = FeatureViewport.desktop.size;
        await app.settle();
        await app.pumpUntil(
          () => app.openTabKeys.contains('codex/s2'),
          reason: 'the desktop layout shows the open session as a tab',
        );
        expect(app.activeTabKey, 'codex/s2');
        expect(app.tabLabel('s2'), 'Tidy styles');

        // And back: the phone layout opens straight onto the same session.
        f.tester.view.physicalSize = FeatureViewport.phone.size;
        await app.settle();
        await app.pumpUntil(
          () => find.text('Tidy styles').evaluate().isNotEmpty,
          reason: 'the narrow layout shows the open session',
        );
        expect(app.openTabKeys, ['codex/s2']);
        expect(app.activeTabKey, 'codex/s2');
        expect(find.byKey(const Key('workspace-roster-pane')), findsNothing);
      },
    );

    featureTest(
      'two sessions share a wide window: each keeps its tabs and its text, '
      'both are read, and a restart brings them back',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        var app = await f.launch();
        Finder page(String id) =>
            find.byKey(Key('retained-session-page-codex/$id'));
        Finder field(String id) =>
            find.descendant(of: page(id), matching: promptField);
        Finder text(String id, String text) =>
            find.descendant(of: page(id), matching: find.text(text));
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.enterText(field('s1'), 'for login');
        await app.openFromRoster('s2');

        // A tab pulled to the right edge gets that half.
        final mouse = await app.tester.startGesture(
          app.tester.getCenter(app.tab('s1')),
          kind: PointerDeviceKind.mouse,
        );
        await mouse.moveBy(const Offset(0, 40));
        await app.tester.pump();
        final whole = app.tester.getRect(page('s2'));
        await mouse.moveTo(whole.centerRight - const Offset(40, 0));
        await app.tester.pump();
        expect(find.byKey(const Key('workspace-drop-target')), findsOneWidget);
        await mouse.up();
        await app.settle();
        final first = app.tester.getRect(page('s2'));
        final second = app.tester.getRect(page('s1'));
        expect(first.right, lessThan(second.left));
        expect(first.top, second.top);
        expect(first.width, closeTo(second.width, 1));
        expect(text('s1', 'for login'), findsOneWidget);
        expect(app.activeTabKey, 'codex/s1');
        expect(
          {
            for (final seen in app.container.read(
              visibleAttentionSessionsProvider,
            ))
              seen.sessionId,
          },
          {'s1', 's2'},
        );

        // One press is enough to write on the other side.
        await app.tester.tap(field('s2'));
        await app.settle();
        app.tester.testTextInput.enterText('for styles');
        await app.settle();
        expect(app.activeTabKey, 'codex/s2');
        expect(text('s2', 'for styles'), findsOneWidget);
        expect(text('s1', 'for login'), findsOneWidget);

        // A session from the list comes to the side in use; one that is open
        // on the other side is shown there.
        await app.openFromRoster('s3');
        expect(app.tester.getRect(page('s3')), first);
        await app.openFromRoster('s1');
        expect(app.tester.getRect(page('s1')), second);
        expect(app.activeTabKey, 'codex/s1');

        // The line moves with the keys and evens out with Home.
        final line = find.byKey(const Key('workspace-places-sash'));
        await app.tester.drag(line, const Offset(-60, 0));
        await app.settle();
        expect(app.tester.getRect(page('s1')).left, lessThan(second.left));
        await app.chord(LogicalKeyboardKey.home);
        expect(app.tester.getRect(page('s1')), second);

        app = await f.restart();
        await app.pumpUntil(
          () => page('s1').evaluate().isNotEmpty,
          reason: 'the open sessions come back',
        );
        await app.settle();
        expect(app.tester.getRect(page('s1')), second);
        expect(app.tester.getRect(page('s3')), first);

        // Overview may take a side; a second time chooses that side.
        await app.tapKey('sessions-workspace-overview');
        expect(find.byKey(const Key('workspace-overview')), findsOneWidget);
        expect(app.tester.getRect(page('s3')), first);
        await app.tester.tap(app.tab('s1'));
        await app.settle();

        // Undo brings the tabs back to their side.
        await app.tester.tap(
          find.byKey(const Key('workspace-close-all-tabs')).last,
        );
        await app.settle();
        expect(app.openTabKeys, ['codex/s2', 'codex/s3']);
        await app.tap(find.text(en.workspaceUndoCloseTabs));
        expect(app.tester.getRect(page('s1')), second);
        expect(app.tester.getRect(page('s3')), first);

        // The last tab of a side leaves the whole room to the other.
        await app.tapKey('open-session-tab-close-codex/s1');
        expect(app.tester.getRect(page('s3')), whole);
        expect(app.openTabKeys, ['codex/s2', 'codex/s3']);
      },
    );

    featureTest(
      'on a phone the second session stands below; without room for both the '
      'one in use is shown and the other waits',
      (f) async {
        final studio = studioWithThree(f);
        await f.storage.seedServer(studio);
        final app = await f.launch(viewport: FeatureViewport.phone);
        Finder page(String id) =>
            find.byKey(Key('retained-session-page-codex/$id'));
        // Not found while its page is kept off screen.
        Finder field(String id) =>
            find.descendant(of: page(id), matching: promptField);
        await app.tapKey('workspace-open-drawer');
        await app.openFromRoster('s1', cwd: '/work/studio');
        await app.tapKey('workspace-open-drawer');
        await app.tester.tap(app.row('s2'), buttons: kSecondaryButton);
        await app.settle();
        await app.tap(find.text(en.workspaceOpenBelow));
        final above = app.tester.getRect(page('s1'));
        expect(above.bottom, lessThan(app.tester.getRect(page('s2')).top));
        expect(above.width, 390);

        // A finger moves the line and evens it with a double tap.
        final line = find.byKey(const Key('workspace-places-sash'));
        await app.tester.drag(line, const Offset(0, -60));
        await app.settle();
        expect(app.tester.getRect(page('s1')).height, lessThan(above.height));
        await app.tester.tap(line);
        await app.tester.pump(const Duration(milliseconds: 100));
        await app.tester.tap(line);
        await app.settle();
        expect(app.tester.getRect(page('s1')), above);

        // An open keyboard leaves room for one.
        await app.tester.tap(field('s2'));
        app.tester.view.viewInsets = const FakeViewPadding(bottom: 340);
        await app.settle();
        expect(field('s1'), findsNothing);
        app.tester.testTextInput.enterText('for styles');
        await app.settle();
        expect(
          find.descendant(of: page('s2'), matching: find.text('for styles')),
          findsOneWidget,
          reason: 'the caret stays in the field while the other side leaves',
        );
        await app.tap(find.byTooltip(en.workspaceOtherSide));
        expect(field('s1'), findsOneWidget);
        expect(field('s2'), findsNothing);
        app.tester.view.resetViewInsets();
        await app.settle();
        expect(app.tester.getRect(page('s1')), above);
        expect(field('s2'), findsOneWidget);

        // A resting finger opens the tab's menu.
        final finger = await app.tester.startGesture(
          app.tester.getCenter(app.tab('s1')),
        );
        await app.tester.pump(const Duration(seconds: 1));
        await finger.up();
        await app.settle();
        await app.tap(find.text(en.workspaceOneSide));
        expect(field('s2'), findsNothing);
        expect(app.tester.getRect(page('s1')).height, greaterThan(700));
        expect(app.openTabKeys, ['codex/s1', 'codex/s2']);
      },
    );
  });
}

String? windowOf(FakeBrokerRequest r) => r.uri.queryParameters['window'];

String _hex(String value) => [
  for (final unit in value.codeUnits) unit.toRadixString(16).padLeft(2, '0'),
].join();
