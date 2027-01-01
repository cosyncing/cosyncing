// F02 — The session roster, through the real App.
//
// Every scenario runs the real App against a wire-level fake broker
// (`test/support/feature/`): the real REST client, roster controller, delta
// feed, status registry, snapshot store and Drift database run; only the
// broker and time are fake. Waits are bounded pumps of fake time.
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_page.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_rename_region.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:drift/drift.dart' show Value;
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/cosyncing_app.dart';
import '../support/feature/fake_broker.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/session_driver.dart';

final AppLocalizations en = lookupAppLocalizations(const Locale('en'));

DateTime daysAgo(int days) => DateTime.now().subtract(Duration(days: days));

String? windowOf(FakeBrokerRequest request) =>
    request.uri.queryParameters['window'];

Finder tooltipContaining(String text) => find.byWidgetPredicate(
  (w) => w is Tooltip && (w.message?.contains(text) ?? false),
);

void main() {
  group('roster window', () {
    featureTest(
      'a fresh install asks for the last seven days; an empty window offers '
      'all sessions and the choice survives a restart',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('old-1', 'Ancient refactor', updatedAt: daysAgo(30));
        await f.storage.seedServer(studio);
        final app = await f.launch();

        expect(windowOf(app.rosterReads(studio).first), '7d');
        expect(find.text(en.sessionsEmptyWindowLast7Days), findsOneWidget);
        expect(find.text('Ancient refactor'), findsNothing);

        await app.tapKey('workspace-empty-show-all');
        expect(windowOf(app.rosterReads(studio).last), 'all');
        await app.expandProject('/work/studio');
        expect(find.text('Ancient refactor'), findsOneWidget);

        await app.tester.longPress(app.row('old-1'));
        await app.settle();
        await app.tap(find.text(en.sessionRosterPin));
        expect(studio.requestsTo('/api/pins'), isEmpty);
        studio.requests.clear();
        final again = await f.restart();
        expect(windowOf(again.rosterReads(studio).first), 'all');
        await again.waitFor(again.row('old-1'));
        expect(find.text(en.filePinned), findsOneWidget);

        studio.supportsPins = true;
        await again.tapKey('roster-freshness-refresh');
        await again.pumpUntil(
          () => studio.requestsTo('/api/pins', method: 'PUT').isNotEmpty,
          reason: 'the server now accepts the device pin',
        );
        await again.settle();
        await again.tapKey('roster-freshness-refresh');
        expect(studio.requestsTo('/api/pins', method: 'PUT'), hasLength(1));
        expect(again.row('old-1'), findsOneWidget);
      },
    );

    featureTest(
      'the activity filter changes what the broker is asked for, both ways',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..supportsPins = true
          ..addSession('fresh', 'Fresh work')
          ..addSession(
            'helper',
            'Helper of fresh work',
            origin: 'subagent',
            parentThreadId: 'fresh',
          )
          ..addSession('pinned', 'Pinned work', updatedAt: daysAgo(4))
          ..addSession('week', 'Last week', updatedAt: daysAgo(3))
          ..addSession('month', 'Last month', updatedAt: daysAgo(20));
        await f.storage.seedServer(studio);
        final app = await f.launch();
        // The number by the server follows the filters and leaves subagents
        // out.
        void listed(int sessions) => expect(
          find.descendant(
            of: find.byKey(const Key('workspace-server-row')),
            matching: find.text(en.workspaceServerSessionCount(sessions)),
          ),
          findsOneWidget,
        );
        listed(3);
        await app.expandProject('/work/studio');
        expect(find.text('Fresh work'), findsOneWidget);
        expect(find.text('Last week'), findsOneWidget);
        expect(find.text('Last month'), findsNothing);

        await app.tester.longPress(app.row('pinned'));
        await app.settle();
        await app.tap(find.text(en.sessionRosterPin));
        expect(find.text(en.filePinned), findsOneWidget);
        expect(app.row('pinned'), findsOneWidget);
        expect(find.text('Pinned work'), findsOneWidget);

        await app.tapKey('session-roster-filter-button');
        await app.choose(
          find.byKey(const Key('session-roster-filter-activity')),
          en.sessionRosterLast24Hours,
        );
        expect(app.rosterReads(studio).map(windowOf), contains('1d'));
        expect(
          find.byKey(const Key('session-roster-filters-active')),
          findsNothing,
        );
        listed(1);
        await app.expandProject('/work/studio');
        expect(find.text('Fresh work'), findsOneWidget);
        expect(find.text('Last week'), findsNothing);
        expect(find.text('Pinned work'), findsOneWidget);
        String? label() => app.tester
            .widget<Text>(find.byKey(const Key('session-roster-window-label')))
            .data;
        expect(label(), en.sessionRosterLast24Hours);

        await app.choose(
          find.byKey(const Key('session-roster-filter-activity')),
          en.sessionRosterLastHour,
        );
        expect(label(), en.sessionRosterLastHour);
        expect(find.text('Fresh work'), findsOneWidget);
        expect(find.text('Last week'), findsNothing);
        await app.tapKey('session-roster-filter-status-working');
        expect(find.text('Fresh work'), findsNothing);
        listed(0);
        await app.tapKey('session-roster-filter-status-idle');
        expect(find.text('Fresh work'), findsOneWidget);
        await app.tapKey('session-roster-filter-status-working');
        await app.tapKey('session-roster-filter-status-idle');

        // Own dates reach further back than the saved choice.
        expect(app.rosterReads(studio).map(windowOf), isNot(contains('all')));
        await app.choose(
          find.byKey(const Key('session-roster-filter-activity')),
          en.sessionRosterOwnDates,
        );
        await app.tapKey('session-roster-date-until');
        await app.tap(find.text('OK'));
        expect(app.rosterReads(studio).map(windowOf), contains('all'));
        expect(find.text('Last month'), findsOneWidget);

        // The menu stays open between choices.
        await app.choose(
          find.byKey(const Key('session-roster-filter-activity')),
          en.sessionRosterActivityAny,
        );
        listed(4);
        await app.expandProject('/work/studio');
        expect(find.text('Last month'), findsOneWidget);
        expect(app.row('pinned'), findsOneWidget);
        await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await app.settle();
        await app.openProjectMenu('/work/studio');
        await app.tap(find.text(en.sessionRosterPinProject));
        await app.expandProject('/work/studio');
        expect(app.row('pinned'), findsOneWidget);
        expect(app.row('fresh'), findsOneWidget);
        expect(app.projectHeader('/work/studio'), findsOneWidget);
        studio.respondNext('PUT', '/api/pins', const FakeBrokerResponse(500));
        await app.tester.longPress(app.row('pinned'));
        await app.settle();
        await app.tap(find.text(en.sessionRosterUnpin));
        await app.waitFor(find.text(en.sessionRosterPinsFailed));
        expect(
          find.descendant(of: app.row('pinned'), matching: find.text('studio')),
          findsOneWidget,
        );
        await app.search('Fresh work');
        expect(app.row('pinned'), findsNothing);
        expect(app.row('fresh'), findsOneWidget);
      },
    );
  });

  featureTest(
    'hiding responds before the broker, retains its open tab, and supports '
    'Undo, expiring notices, accessible dismissal, and custom days',
    (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession(
          'hide-me',
          'Keep this conversation',
          nativeId: 'thread-hide-me',
          extra: {
            'appHidden': false,
            'appHiddenByAncestor': false,
            'appVisibilityRevision': 0,
          },
        )
        ..addSession(
          'hide-child',
          'Linked conversation',
          origin: 'subagent',
          parentThreadId: 'thread-hide-me',
          extra: {'appHidden': false, 'appHiddenByAncestor': false},
        )
        ..addSession(
          'hidden-during-save',
          'Hidden on another device while saving',
          nativeId: 'thread-hidden-during-save',
          origin: 'subagent',
          parentThreadId: 'thread-hide-me',
          extra: {'appHidden': false, 'appHiddenByAncestor': false},
        )
        ..addSession(
          'grandchild',
          'Conversation under the later hidden child',
          origin: 'subagent',
          parentThreadId: 'thread-hidden-during-save',
          extra: {'appHidden': false, 'appHiddenByAncestor': false},
        )
        ..addSession(
          'explicitly-hidden',
          'Independently hidden conversation',
          origin: 'subagent',
          parentThreadId: 'thread-hide-me',
          extra: {'appHidden': true, 'appHiddenByAncestor': false},
        )
        ..addSession('other', 'Another conversation');
      await f.storage.seedServer(studio);
      final app = await f.launch();
      await app.openFromRoster('hide-me', cwd: '/work/studio');
      await app.tapKey('session-children-codex/hide-me');
      expect(app.row('hide-child'), findsOneWidget);
      expect(app.row('explicitly-hidden'), findsNothing);
      await app.tapKey('session-children-codex/hidden-during-save');
      await app.openFromRoster('grandchild');
      expect(
        find.byKey(const Key('session-actions-codex-hide-me')),
        findsNothing,
      );
      await app.tester.longPress(app.row('hide-me'));
      await app.settle();
      const visibilityPath = '/api/sessions/codex/hide-me/visibility';
      final hide = studio.hold('PATCH', visibilityPath);
      await app.tap(find.text(en.sessionHide));
      expect(hide.pending, 1);
      expect(app.row('hide-me'), findsNothing);
      expect(app.row('hide-child'), findsNothing);
      expect(find.text(en.sessionHidden), findsOneWidget);
      expect(app.tab('hide-me'), findsOneWidget);

      // An old visibility value in a live activity delta cannot undo the click.
      studio.updateSession('hide-me', {'title': 'Updated while saving'});
      await app.pumpUntil(
        () => app.container
            .read(sessionListControllerProvider)
            .sessions
            .any((s) => s.id == 'hide-me' && s.title == 'Updated while saving'),
        reason: 'the live delta arrives while the hide response is held',
      );
      expect(app.row('hide-me'), findsNothing);

      studio.updateSession('hidden-during-save', {
        'appHidden': true,
        'appHiddenByAncestor': false,
        'appVisibilityRevision': 1,
      });
      await app.pumpUntil(
        () => app.container
            .read(sessionListControllerProvider)
            .sessions
            .any((s) => s.id == 'hidden-during-save' && (s.appHidden ?? false)),
        reason:
            'an explicit child hide arrives before the parent hide is saved',
      );
      final undo = studio.holdWhere(
        (r) => r.path == visibilityPath && (r.body as Map?)?['hidden'] == false,
      );
      await app.tap(find.text(en.sessionVisibilityUndo));
      expect(app.row('hide-me'), findsOneWidget);
      expect(app.row('hide-child'), findsOneWidget);
      expect(undo.arrivals, 0, reason: 'Undo waits for the in-flight write');
      hide.release();
      await app.pumpUntil(
        () => undo.pending == 1,
        reason: 'Undo is sent after the hide is accepted',
      );
      expect(app.row('hide-me'), findsOneWidget);
      expect(app.row('hide-child'), findsOneWidget);
      expect(app.row('explicitly-hidden'), findsNothing);
      expect(app.row('hidden-during-save'), findsNothing);
      expect(
        studio.sessions.firstWhere(
          (s) => s['id'] == 'hide-child',
        )['appHiddenByAncestor'],
        true,
        reason: 'the hide acknowledgement contains inherited visibility',
      );
      expect(app.tab('hide-me'), findsOneWidget);
      await app.openStatus();
      expect(
        app.tester
            .widget<ListTile>(
              find.byKey(const Key('session-detail-hide-button')),
            )
            .enabled,
        false,
        reason: 'a grandchild still inherits the newer explicit child hide',
      );
      expect(find.text(en.sessionVisibilityParent), findsOneWidget);
      await app.tap(app.tab('hide-me'));
      undo.release();
      await app.pumpUntil(
        () =>
            studio.sessions.firstWhere(
              (s) => s['id'] == 'hide-me',
            )['appHidden'] ==
            false,
        reason: 'the broker accepts Undo',
      );
      await app.tester.longPress(app.row('hide-me'));
      await app.settle();
      await app.tap(find.text(en.sessionHide));
      await app.waitForAbsent(app.row('hide-me'));
      await app.waitFor(find.text(en.sessionHidden));
      await app.waitForAbsent(find.byType(SnackBar));
      await app.tapKey('session-roster-filter-button');
      await app.tapKey('session-roster-show-hidden');
      await app.waitFor(app.row('hide-me'));
      await app.choose(
        find.byKey(const Key('session-roster-filter-activity')),
        en.sessionRosterCustom,
      );
      await app.enterText(
        find.byKey(const Key('session-roster-custom-days')),
        '0',
      );
      await app.tap(find.text(en.done));
      expect(find.text(en.sessionRosterInvalidDays), findsOneWidget);
      expect(app.rosterReads(studio).map(windowOf), isNot(contains('0d')));
      await app.enterText(
        find.byKey(const Key('session-roster-custom-days')),
        '2',
      );
      await app.tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
      await app.settle();
      expect(app.rosterReads(studio).map(windowOf), contains('3d'));
      await app.tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await app.tester.testTextInput.receiveAction(TextInputAction.done);
      await app.settle();
      expect(app.rosterReads(studio).map(windowOf), contains('2d'));
      await app.tap(find.text(en.done));
      expect(
        find.byKey(const Key('session-actions-codex-hide-me')),
        findsNothing,
      );
      await app.tester.longPress(app.row('hide-me'));
      await app.settle();
      await app.tap(find.text(en.sessionUnhide));
      expect(
        studio.sessions.firstWhere((s) => s['id'] == 'hide-me')['appHidden'],
        false,
      );
      expect(app.tab('hide-me'), findsOneWidget);
      await app.waitFor(find.text(en.sessionUnhidden));
      await app.waitForAbsent(find.byType(SnackBar));
      await app.openStatus();
      await app.tapKey('session-detail-hide-button');
      expect(app.tab('hide-me'), findsOneWidget);
      expect(
        studio.sessions.firstWhere((s) => s['id'] == 'hide-me')['appHidden'],
        true,
      );
      await app.waitFor(find.text(en.sessionHidden));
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
      expect(
        studio.sessions.firstWhere((s) => s['id'] == 'hide-me')['appHidden'],
        true,
      );
      await app.tapKey('session-detail-hide-button');
      expect(
        studio.sessions.firstWhere((s) => s['id'] == 'hide-me')['appHidden'],
        false,
      );
      await app.waitFor(find.text(en.sessionUnhidden));
      await app.waitForAbsent(find.byType(SnackBar));

      app.tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(accessibleNavigation: true);
      addTearDown(
        app.tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await app.settle();
      await app.tapKey('session-detail-hide-button');
      await app.waitFor(find.text(en.sessionHidden));
      await app.elapse(const Duration(seconds: 8));
      expect(find.text(en.sessionHidden), findsOneWidget);
      await app.tap(find.text(en.sessionVisibilityUndo));
      expect(
        studio.sessions.firstWhere((s) => s['id'] == 'hide-me')['appHidden'],
        false,
      );
      await app.waitFor(find.text(en.sessionUnhidden));
      await app.waitForAbsent(find.byType(SnackBar));
    },
  );

  featureTest(
    'failed visibility changes restore live rows and Status; pending hides '
    'and late errors stay on their own server',
    (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession(
          'same-id',
          'Studio conversation',
          extra: {'appHidden': false, 'appVisibilityRevision': 0},
        )
        ..addSession('other', 'Another conversation');
      final lab = f.network.add('http://lab.test:7734', machine: 'lab')
        ..addSession(
          'same-id',
          'Lab conversation',
          extra: {'appHidden': false, 'appVisibilityRevision': 0},
        );
      await f.storage.seedServer(studio);
      await f.storage.seedServer(lab, active: false);
      final app = await f.launch();
      await app.openFromRoster('same-id', cwd: '/work/studio');
      await app.openStatus();
      final button = find.byKey(const Key('session-detail-hide-button'));
      Finder action(String label) =>
          find.descendant(of: button, matching: find.text(label));
      const path = '/api/sessions/codex/same-id/visibility';
      final rejected = FakeBrokerResponse.error(
        500,
        'SAVE_FAILED',
        'Save failed',
      );
      final hide = studio.hold('PATCH', path);
      await app.tapKey('session-detail-hide-button');
      expect(action(en.sessionUnhide), findsOneWidget);
      expect(app.row('same-id'), findsNothing);
      expect(hide.pending, 1);
      studio.updateSession('same-id', {'title': 'New title while saving'});
      await app.pumpUntil(
        () => app.container
            .read(sessionListControllerProvider)
            .sessions
            .any((s) => s.title == 'New title while saving'),
        reason: 'a newer title arrives before the rejected visibility response',
      );
      hide.release(rejected);
      await app.waitFor(action(en.sessionHide));
      expect(app.row('same-id'), findsOneWidget);
      expect(find.text('New title while saving'), findsWidgets);
      expect(find.text(en.sessionVisibilityFailed), findsOneWidget);
      expect(app.tab('same-id'), findsOneWidget);

      await app.tapKey('session-detail-hide-button');
      await app.pumpUntil(
        () =>
            studio.sessions.firstWhere(
              (s) => s['id'] == 'same-id',
            )['appHidden'] ==
            true,
        reason: 'a subsequent hide succeeds',
      );
      final unhide = studio.hold('PATCH', path);
      await app.tapKey('session-detail-hide-button');
      expect(action(en.sessionHide), findsOneWidget);
      expect(app.row('same-id'), findsOneWidget);
      expect(unhide.pending, 1);
      unhide.release(rejected);
      await app.waitFor(action(en.sessionUnhide));
      expect(app.row('same-id'), findsNothing);
      expect(app.tab('same-id'), findsOneWidget);

      await app.tapKey('session-detail-hide-button');
      await app.pumpUntil(
        () =>
            studio.sessions.firstWhere(
              (s) => s['id'] == 'same-id',
            )['appHidden'] ==
            false,
        reason: 'a subsequent unhide succeeds',
      );
      // Start another request and leave before it answers. The same session
      // handle at another broker must not inherit this pending hide or error.
      final late = studio.hold('PATCH', path);
      await app.tapKey('session-detail-hide-button');
      expect(late.pending, 1);
      await app.tester.drag(find.byType(SnackBar), const Offset(0, 200));
      await app.settle();
      await app.switchServer('http://lab.test:7734');
      await app.expandProject('/work/lab');
      expect(app.row('same-id'), findsOneWidget);
      late.release(rejected);
      await app.pumpUntil(
        () => studio.requestsTo(path).last.answered == 500,
        reason: 'the old server answers after switching',
      );
      expect(find.text('Lab conversation'), findsOneWidget);
      expect(app.row('same-id'), findsOneWidget);
      expect(find.text(en.sessionVisibilityFailed), findsNothing);
      expect(lab.requestsTo(path), isEmpty);
    },
  );

  group('swipe to hide', () {
    const shown = {
      'appHidden': false,
      'appHiddenByAncestor': false,
      'appVisibilityRevision': 0,
    };
    bool hidden(FakeBroker broker, String id) =>
        broker.sessions.firstWhere((s) => s['id'] == id)['appHidden'] == true;

    featureTest(
      'beside the workspace a session hides either way, with Undo; a short '
      'drag springs back and an unsteady click still opens the session',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('right', 'Swiped right', extra: shown)
          ..addSession('left', 'Swiped left', extra: shown)
          ..addSession('kept', 'Kept', extra: shown);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');

        final place = app.tester.getTopLeft(find.text('Kept'));
        await app.swipe(app.row('kept'), 0.2);
        expect(app.tester.getTopLeft(find.text('Kept')), place);
        expect(find.text(en.sessionHidden), findsNothing);

        final click = await app.tester.startGesture(
          app.tester.getCenter(app.row('kept')),
          kind: PointerDeviceKind.mouse,
        );
        await click.moveBy(const Offset(6, 0));
        await click.up();
        await app.settle();
        expect(app.tab('kept'), findsOneWidget);

        await app.swipe(app.row('right'), 0.6);
        await app.waitForAbsent(app.row('right'));
        expect(find.text(en.sessionHidden), findsOneWidget);
        await app.pumpUntil(
          () => hidden(studio, 'right'),
          reason: 'the right swipe is saved',
        );

        await app.swipe(app.row('left'), -0.6);
        await app.waitForAbsent(app.row('left'));
        await app.pumpUntil(
          () => hidden(studio, 'left'),
          reason: 'the left swipe is saved',
        );
        await app.tap(find.text(en.sessionVisibilityUndo));
        await app.waitFor(app.row('left'));
        await app.pumpUntil(
          () => !hidden(studio, 'left'),
          reason: 'Undo is saved',
        );
        expect(app.row('right'), findsNothing);
        expect(hidden(studio, 'kept'), isFalse);
      },
    );

    featureTest(
      'a project hides as a whole, also during a search, under one notice and '
      'one Undo that leaves an earlier hidden session alone',
      (f) async {
        const alpha = '/work/alpha';
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'First', cwd: alpha, extra: shown)
          ..addSession('a2', 'Second', cwd: alpha, extra: shown)
          ..addSession(
            'a3',
            'Hidden before',
            cwd: alpha,
            extra: {...shown, 'appHidden': true},
          )
          ..addSession('b1', 'Elsewhere', cwd: '/work/beta', extra: shown);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        bool allHidden() =>
            ['a1', 'a2', 'a3'].every((id) => hidden(studio, id));

        await app.waitFor(app.projectHeader(alpha));
        await app.search('First');
        await app.swipe(app.projectHeader(alpha), 0.6);
        await app.waitForAbsent(app.projectHeader(alpha));
        expect(find.text(en.sessionsHidden(2)), findsOneWidget);
        await app.pumpUntil(allHidden, reason: 'both sessions are saved');
        await app.search('');
        expect(app.projectHeader(alpha), findsNothing);
        expect(app.projectHeader('/work/beta'), findsOneWidget);

        await app.tap(find.text(en.sessionVisibilityUndo));
        await app.waitFor(app.projectHeader(alpha));
        await app.pumpUntil(
          () => !hidden(studio, 'a1') && !hidden(studio, 'a2'),
          reason: 'Undo restores both',
        );
        expect(hidden(studio, 'a3'), isTrue);

        await app.openProjectMenu(alpha);
        await app.tapKey('project-menu-hide-$alpha');
        await app.waitForAbsent(app.projectHeader(alpha));
        await app.pumpUntil(allHidden, reason: 'the menu hides it too');

        // Among the hidden sessions the same swipe shows the project again.
        await app.tapKey('session-roster-filter-button');
        await app.tapKey('session-roster-show-hidden');
        await app.tap(find.text(en.done));
        await app.swipe(app.projectHeader(alpha), -0.6);
        expect(find.text(en.sessionsShown(3)), findsOneWidget);
        await app.pumpUntil(
          () => !['a1', 'a2', 'a3'].any((id) => hidden(studio, id)),
          reason: 'every session of the project is shown again',
        );
        expect(app.projectHeader(alpha), findsOneWidget);
      },
    );

    featureTest(
      'in the phone drawer only a right swipe hides, Undo is in reach, and a '
      'left swipe or Escape closes the drawer',
      platform: TargetPlatform.android,
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('one', 'Only session', extra: shown);
        await f.storage.seedServer(studio);
        final app = await f.launch(viewport: FeatureViewport.phone);
        const path = '/api/sessions/codex/one/visibility';
        await app.tapKey('workspace-open-drawer');
        await app.expandProject('/work/studio');

        await app.swipe(app.row('one'), 0.6);
        await app.waitForAbsent(app.row('one'));
        final undo = find.text(en.sessionVisibilityUndo);
        expect(undo.hitTestable(), findsOneWidget);
        await app.tap(undo);
        await app.waitFor(app.row('one'));
        await app.pumpUntil(
          () => studio.requestsTo(path).length == 2,
          reason: 'the hide and its Undo are saved',
        );

        await app.swipe(app.row('one'), -0.9);
        await app.waitForAbsent(find.byType(Drawer));
        expect(studio.requestsTo(path), hasLength(2));
        expect(hidden(studio, 'one'), isFalse);

        await app.pressFind(roster: true);
        expect(find.byType(Drawer), findsOneWidget);
        await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await app.waitForAbsent(find.byType(Drawer));
      },
    );

    featureTest(
      'in a narrow desktop window a left drag hides nothing and an unsteady '
      'click on a row in the drawer still opens the session',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('one', 'Only session', extra: shown);
        await f.storage.seedServer(studio);
        final app = await f.launch(viewport: FeatureViewport.phone);
        await app.tapKey('workspace-open-drawer');
        await app.expandProject('/work/studio');

        await app.swipe(app.row('one'), -0.9);
        expect(app.row('one'), findsOneWidget);
        expect(find.text(en.sessionHidden), findsNothing);

        final click = await app.tester.startGesture(
          app.tester.getCenter(app.row('one')),
          kind: PointerDeviceKind.mouse,
        );
        await click.moveBy(const Offset(6, 0));
        await click.up();
        await app.settle();
        expect(app.activeTabKey, 'codex/one');
        expect(find.byType(Drawer), findsNothing);
      },
    );

    featureTest(
      'an older server that cannot hide sessions says so and keeps the row',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('one', 'Only session');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        await app.swipe(app.row('one'), 0.6);
        expect(find.text(en.sessionVisibilityUnsupported), findsOneWidget);
        expect(app.row('one'), findsOneWidget);
        await app.swipe(app.projectHeader('/work/studio'), 0.6);
        expect(app.projectHeader('/work/studio'), findsOneWidget);
        expect(
          studio.requests.where((r) => r.path.endsWith('/visibility')),
          isEmpty,
        );
      },
    );
  });

  featureTest(
    'Home excludes subagents, counts old active sessions before filters '
    'and never fetches all time',
    (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession(
          'old',
          'Old active work',
          status: SessionStatus.working,
          updatedAt: daysAgo(30),
        )
        ..addSession(
          'background',
          'Background approval',
          origin: 'exec',
          status: SessionStatus.needsInput,
          updatedAt: daysAgo(30),
        )
        ..addSession(
          'guardian',
          'Guardian review',
          origin: 'subagent',
          parentThreadId: 'old',
          status: SessionStatus.working,
        )
        ..addSession(
          'worker',
          'Internal worker question',
          origin: 'subagent',
          parentThreadId: 'old',
          status: SessionStatus.needsInput,
        )
        ..addSession(
          'orphan',
          'Internal orphan work',
          origin: 'subagent',
          status: SessionStatus.working,
        );
      final lab = f.network.add('http://lab.test:7734', machine: 'lab')
        ..addSession('lab', 'Lab task', status: SessionStatus.needsInput);
      await f.storage.seedServer(studio);
      await f.storage.seedServer(lab, active: false);
      var app = await f.launch();
      Finder count(String kind, String value) => find.descendant(
        of: find.byKey(Key('workspace-overview-count-$kind')),
        matching: find.text(value),
      );
      void noOverviewFetches() {
        for (final broker in [studio, lab]) {
          expect(
            app
                .rosterReads(broker)
                .where(
                  (request) =>
                      windowOf(request) == null || windowOf(request) == 'all',
                ),
            isEmpty,
          );
        }
      }

      expect(count('running', '1'), findsOneWidget);
      expect(count('waiting', '1'), findsOneWidget);
      final home = find.byKey(const Key('workspace-overview'));
      Finder homeText(String title) =>
          find.descendant(of: home, matching: find.text(title));
      expect(homeText('Internal worker question'), findsNothing);
      await app.tapKey('workspace-overview-count-running');
      expect(homeText('Old active work'), findsOneWidget);
      expect(homeText('Guardian review'), findsNothing);
      expect(homeText('Internal orphan work'), findsNothing);
      // Even a live child status change must not add a Home input item.
      studio.updateSession('guardian', {'status': 'needs-input'});
      noOverviewFetches();
      await app.search('no matching sidebar row');
      expect(count('running', '1'), findsOneWidget);
      expect(count('waiting', '1'), findsOneWidget);
      studio.updateSession('old', {'status': 'needs-input'});
      await app.pumpUntil(
        () => count('waiting', '2').evaluate().isNotEmpty,
        reason: 'Home follows a status change through the roster feed',
      );
      noOverviewFetches();
      await app.search('');
      await app.tapKey('session-roster-filter-button');
      await app.choose(
        find.byKey(const Key('session-roster-filter-activity')),
        en.sessionRosterLast24Hours,
      );
      expect(count('waiting', '2'), findsOneWidget);
      noOverviewFetches();
      // Close the filter popover before changing the source.
      await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await app.settle();
      await app.switchServer('http://lab.test:7734');
      await app.pumpUntil(
        () => count('waiting', '1').evaluate().isNotEmpty,
        reason: 'Home uses only the new source',
      );
      noOverviewFetches();
      await app.lifecycle(AppLifecycleState.paused);
      await app.lifecycle(AppLifecycleState.resumed);
      expect(count('waiting', '1'), findsOneWidget);
      noOverviewFetches();
      app = await f.restart();
      expect(count('waiting', '1'), findsOneWidget);
      noOverviewFetches();
    },
  );

  group('rows and projects', () {
    featureTest(
      'rows show titles and never a raw id; projects group by directory, '
      'start collapsed, wear the broker alias and stay open through a refresh',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login', cwd: '/work/app')
          ..addSession('a2', '', cwd: '/work/app')
          ..addSession(
            'b1',
            'Write docs',
            cwd: '/work/docs',
            projectName: 'Handbook',
          );
        await f.storage.seedServer(studio);
        final app = await f.launch();

        expect(find.text('Handbook'), findsOneWidget);
        expect(find.text('app'), findsOneWidget);
        expect(find.text('Fix login'), findsNothing, reason: 'collapsed');
        final reads = app.rosterReads(studio, window: '7d').length;

        await app.expandProject('/work/app');
        await app.elapse(const Duration(seconds: 5));
        expect(find.text('Fix login'), findsOneWidget);
        expect(find.text(en.sessionDetailTitleUntitled), findsOneWidget);
        expect(find.text('a2'), findsNothing, reason: 'the id is no title');
        expect(find.text('Write docs'), findsNothing);
        expect(
          app.rosterReads(studio, window: '7d'),
          hasLength(reads),
          reason: 'no fetch',
        );

        await app.tapKey('roster-freshness-refresh');
        expect(app.rosterReads(studio, window: '7d'), hasLength(reads + 1));
        expect(find.text('Fix login'), findsOneWidget, reason: 'still open');
        expect(find.text('Write docs'), findsNothing);
      },
    );

    featureTest(
      'at twice the text size the roster pane, the phone drawer and the '
      'overview beside it fit their width',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final device = f.tester.platformDispatcher
          ..textScaleFactorTestValue = 2;
        addTearDown(device.clearTextScaleFactorTestValue);
        var app = await f.launch();
        await app.expandProject('/work/studio');
        expect(find.text('Fix login'), findsOneWidget);
        expect(f.tester.takeException(), isNull, reason: 'desktop pane');

        await f.quit();
        app = await f.launch(viewport: FeatureViewport.narrowPhone);
        expect(f.tester.takeException(), isNull, reason: 'phone overview');
        await app.tapKey('workspace-open-drawer');
        await app.expandProject('/work/studio');
        expect(find.text('Fix login'), findsOneWidget);
        expect(f.tester.takeException(), isNull, reason: 'phone drawer');
      },
    );

    featureTest(
      "a row says which agent and how long ago, from the broker's own clock, "
      'and the age moves on with the clock',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession(
            's1',
            'Tune the cache',
            updatedAt: f.now().subtract(const Duration(minutes: 5)),
          );
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        expect(tooltipContaining('Codex'), findsOneWidget);
        expect(tooltipContaining('5m ago'), findsOneWidget);

        // Nothing changes on the broker; only the app's clock moves.
        await app.elapse(const Duration(minutes: 10));
        expect(tooltipContaining('Codex · 15m ago'), findsOneWidget);
        expect(tooltipContaining('Codex · 5m ago'), findsNothing);
      },
    );

    featureTest(
      'renaming a project sends the directory and shows the alias; switching '
      "servers loads the new server's roster at once, and an answer that "
      'lands after the switch changes nothing',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login', cwd: '/work/app');
        final lab = f.network.add('http://lab.test:7734', machine: 'lab')
          ..addSession('l1', 'Lab run', cwd: '/work/app');
        await f.storage.seedServer(studio);
        await f.storage.seedServer(lab, active: false);
        final app = await f.launch();

        await app.renameProject('/work/app', 'Storefront');
        final rename = studio.requestsTo('/api/projects/rename').single;
        expect(rename.body, {'cwd': '/work/app', 'name': 'Storefront'});
        expect(find.text('Storefront'), findsOneWidget);

        final hold = studio.hold('PATCH', '/api/projects/rename');
        await app.renameProject('/work/app', 'Shop');
        expect(hold.pending, 1);
        await app.switchServer('http://lab.test:7734');
        // 3 s of fake time, well inside the workspace's 15 s roster poll: the
        // switch itself loads the new server's roster.
        await app.pumpUntil(
          () => lab.requestsTo('/api/sessions').isNotEmpty,
          reason: 'the second server roster loads at once, not on the poll',
          steps: 60,
        );
        hold.release();
        // The answer crosses the client's request pipeline in under a second
        // of fake time; let it land before asserting it changed nothing.
        await app.elapse(const Duration(seconds: 5));
        expect(find.text('Shop'), findsNothing);
        expect(find.text('Storefront'), findsNothing);
        expect(find.text('app'), findsOneWidget, reason: "the lab's own row");
      },
    );
  });

  group('search and review', () {
    featureTest(
      'search reveals matches inside collapsed projects without asking the '
      'broker, and clearing it puts the projects back',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login', cwd: '/work/app')
          ..addSession('a2', 'Tidy styles', cwd: '/work/app')
          ..addSession('b1', 'Write docs', cwd: '/work/docs');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        final reads = app.rosterReads(studio, window: '7d').length;

        await app.search('login');
        await app.elapse(const Duration(seconds: 5));
        expect(find.text('Fix login'), findsOneWidget);
        expect(find.text('Tidy styles'), findsNothing);
        expect(find.text('Write docs'), findsNothing);
        expect(app.rosterReads(studio, window: '7d'), hasLength(reads));

        await app.tapKey('session-roster-search-clear');
        expect(find.text('Fix login'), findsNothing, reason: 'collapsed again');

        await app.search('nothing matches this');
        expect(find.text(en.sessionRosterFilteredEmpty), findsOneWidget);
      },
    );

    featureTest(
      'slash and Shift+Find search the list, Find opens chat search',
      (
        f,
      ) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        bool searchFocused() => app.tester
            .widget<EditableText>(
              find.descendant(
                of: find.byKey(const Key('session-roster-search')),
                matching: find.byType(EditableText),
              ),
            )
            .focusNode
            .hasFocus;

        expect(searchFocused(), isFalse);
        // Keys go to whatever has focus: the user has just used the roster.
        await app.expandProject('/work/studio');
        await app.tester.sendKeyEvent(LogicalKeyboardKey.slash);
        await app.settle();
        expect(searchFocused(), isTrue);

        await app.tester.tap(app.row('a1'));
        await app.settle();
        await app.waitFor(find.byKey(const Key('session-detail-view-menu')));
        expect(searchFocused(), isFalse);
        await app.pressFind(roster: true);
        expect(searchFocused(), isTrue);
        final input = find.byKey(const Key('session-find-input'));
        expect(input, findsNothing);
        await app.pressFind(command: true);
        await app.waitFor(input);
        await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await app.waitForAbsent(input);
        await app.pressFind(roster: true, command: true);
        expect(searchFocused(), isTrue);
      },
    );

    featureTest(
      'F5, Ctrl+R and Cmd+R refresh the roster, from the search field too',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        // Keys go to whatever has focus: the user has just used the roster.
        await app.expandProject('/work/studio');

        Future<void> chord(LogicalKeyboardKey modifier) async {
          await app.tester.sendKeyDownEvent(modifier);
          await app.tester.sendKeyEvent(LogicalKeyboardKey.keyR);
          await app.tester.sendKeyUpEvent(modifier);
        }

        // Each press is followed by well under a second of fake time; the
        // workspace's own roster poll is 15 s away, so every read counted
        // here is the shortcut's.
        final presses = <String, Future<void> Function()>{
          'F5': () => app.tester.sendKeyEvent(LogicalKeyboardKey.f5),
          'Ctrl+R': () => chord(LogicalKeyboardKey.controlLeft),
          'Cmd+R': () => chord(LogicalKeyboardKey.metaLeft),
        };
        for (final MapEntry(key: name, value: press) in presses.entries) {
          final before = app.rosterReads(studio).length;
          await press();
          await app.settle();
          expect(
            app.rosterReads(studio).length,
            greaterThan(before),
            reason: '$name refreshes the roster',
          );
        }

        await app.tester.sendKeyEvent(LogicalKeyboardKey.slash);
        await app.settle();
        final before = app.rosterReads(studio).length;
        await app.tester.sendKeyEvent(LogicalKeyboardKey.f5);
        await app.settle();
        expect(
          app.rosterReads(studio).length,
          greaterThan(before),
          reason: 'F5 types nothing, so it refreshes from the search field',
        );
      },
    );

    featureTest(
      'a background session finishes, moves into recent project order, '
      'is reviewed, and keeps following later status changes',
      (f) async {
        final now = f.now();
        final studio = f.network.add('http://studio.test:7734')
          ..addSession(
            'busy',
            'Orchestration review',
            status: SessionStatus.working,
            updatedAt: now.subtract(const Duration(hours: 1)),
          )
          ..addSession(
            'running',
            'Other running work',
            status: SessionStatus.working,
            updatedAt: now.subtract(const Duration(hours: 2)),
          )
          ..addSession(
            'ask',
            'Waiting for input',
            status: SessionStatus.needsInput,
          )
          ..addSession(
            'calm',
            'Earlier review',
            updatedAt: now.subtract(const Duration(minutes: 5)),
          );
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        double top(String id) => app.tester.getTopLeft(app.row(id)).dy;
        expect(top('ask'), lessThan(top('busy')));
        expect(top('busy'), lessThan(top('running')));
        expect(top('running'), lessThan(top('calm')));
        const busyDot = Key('session-ready-/codex/busy');
        expect(find.byKey(busyDot), findsNothing, reason: 'still working');

        // Keep the running session attached in another tab. Its completion
        // reaches the real App over the session socket before the roster feed.
        await app.openFromRoster('busy');
        await app.tapKey('workspace-overview-tab');
        final socket = f.network.sockets.lastWhere(
          (socket) => socket.attachTarget?.$2 == 'busy',
        );
        final reads = app.rosterReads(studio).length;
        socket.emit({
          'kind': 'session',
          'info': {...socket.session!, 'status': 'idle'},
        });
        await app.pumpUntil(
          () => top('busy') > top('calm'),
          reason: 'Idle still carries the older activity time',
        );
        socket.emit({
          'kind': 'session',
          'info': {
            ...socket.session!,
            'status': 'idle',
            'updatedAt': now.millisecondsSinceEpoch,
          },
        });
        await app.pumpUntil(
          () => top('running') < top('busy') && top('busy') < top('calm'),
          reason: 'completion enters the top of the finished project rows',
        );
        expect(app.rosterReads(studio), hasLength(reads));

        // The feed catches up and the completed background tab becomes ready
        // to review. Opening it consumes that signal, just as in the old flow.
        studio
          ..updateSession('busy', {
            'status': 'idle',
            'updatedAt': now.millisecondsSinceEpoch,
          })
          ..publishAttention(sessionId: 'busy');
        await app.pumpUntil(
          () => find.byKey(busyDot).evaluate().isNotEmpty,
          reason: 'the finished session is flagged',
        );
        expect(
          find.byKey(const Key('session-ready-/codex/calm')),
          findsNothing,
        );
        expect(
          find.descendant(
            of: app.row('busy'),
            matching: find.byTooltip(en.sessionRosterReadyToReview),
          ),
          findsOneWidget,
        );

        await app.openFromRoster('busy');
        await app.pumpUntil(
          () => find.byKey(busyDot).evaluate().isEmpty,
          reason: 'opening the session reads the completion',
        );
        await app.settle();
        var pageBuilds = 0;
        debugOnRebuildDirtyWidget = (element, _) {
          if (element.widget is SessionDetailPage) pageBuilds++;
        };
        addTearDown(() => debugOnRebuildDirtyWidget = null);
        studio.updateSession('calm', {'status': 'needs-input'});
        await app.pumpUntil(
          () => top('calm') < top('running'),
          reason: 'the session that now needs input moves up',
        );
        expect(
          pageBuilds,
          0,
          reason: 'another row leaves the open result alone',
        );
      },
    );
  });

  group('live changes and races', () {
    featureTest('a session changing rebuilds its own roster row and no other', (
      f,
    ) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession('a1', 'Fix login')
        ..addSession('a2', 'Tidy styles')
        ..addSession('a3', 'Write docs');
      await f.storage.seedServer(studio);
      final app = await f.launch();
      await app.expandProject('/work/studio');
      final rebuilt = <String>[];
      debugOnRebuildDirtyWidget = (element, _) {
        if (element.widget case SessionRenameRegion(:final sessionId)) {
          rebuilt.add(sessionId);
        }
      };
      addTearDown(() => debugOnRebuildDirtyWidget = null);

      studio.updateSession('a2', {'status': 'working'});
      await app.pumpUntil(
        () => app.container
            .read(sessionListControllerProvider)
            .sessions
            .any((s) => s.id == 'a2' && s.status == SessionStatus.working),
        reason: 'the roster takes the new status',
      );

      expect(rebuilt, isNotEmpty, reason: 'the changed row shows it');
      expect(
        rebuilt.toSet(),
        {'a2'},
        reason: 'rows whose session did not change are kept as they were',
      );
    });

    featureTest(
      'the delta feed adds, renames and removes rows without another roster '
      'fetch, and the fallback poll stays quiet while it is healthy',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login')
          ..addSession('a2', 'Tidy styles');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        final reads = app.rosterReads(studio, window: '7d').length;

        studio
          ..addSession('a3', 'Brand new work')
          ..updateSession('a1', {'title': 'Fix signup'})
          ..removeSession('a2');
        await app.pumpUntil(
          () => find.text('Brand new work').evaluate().isNotEmpty,
          reason: 'the new session arrives over the feed',
        );
        expect(find.text('Fix signup'), findsOneWidget);
        expect(find.text('Fix login'), findsNothing);
        expect(find.text('Tidy styles'), findsNothing);

        // A server deadline answers an empty batch at the same revision.
        // Following it must preserve the published roster object and its order.
        await app.lifecycle(AppLifecycleState.paused);
        final before = app.container.read(sessionListControllerProvider);
        studio.respondNextWhere(
          (r) => r.path == '/api/session-roster-deltas',
          FakeBrokerResponse(200, {
            'revision': studio.rosterRevision,
            'deltas': <Object>[],
          }),
        );
        final polls = studio.requestsTo('/api/session-roster-deltas').length;
        await app.lifecycle(AppLifecycleState.resumed);
        await app.pumpUntil(
          () =>
              studio.requestsTo('/api/session-roster-deltas').length >=
              polls + 2,
          reason: 'the empty heartbeat is consumed and the next poll waits',
        );
        expect(app.container.read(sessionListControllerProvider), same(before));

        // Minutes pass: the workspace's own poll timer fires, and asks nothing.
        await app.elapse(const Duration(minutes: 3));
        expect(app.rosterReads(studio, window: '7d'), hasLength(reads));
      },
    );

    featureTest(
      'a roster answer that comes back late can never overwrite a newer '
      'revision the feed already delivered',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');

        final stale = studio.rosterAnswer(window: '7d');
        final hold = studio.holdWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
        );
        await app.tapKey('roster-freshness-refresh');
        expect(hold.pending, 1);

        studio.addSession('a2', 'Newer than the held answer');
        await app.pumpUntil(
          () => find.text('Newer than the held answer').evaluate().isNotEmpty,
          reason: 'the feed delivers the newer revision first',
        );
        hold.release(stale);
        // The answer crosses the client's request pipeline in under a second
        // of fake time; let it land before asserting it changed nothing.
        await app.elapse(const Duration(seconds: 5));
        expect(find.text('Newer than the held answer'), findsOneWidget);
        expect(find.text('Fix login'), findsOneWidget);
      },
    );

    featureTest(
      'a broker that starts its revisions over is followed once, then the '
      'feed carries on from the new numbering',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Before the restart')
          ..addSession('a2', 'Also before');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        expect(studio.rosterRevision, greaterThan(2));

        final now = DateTime.now().millisecondsSinceEpoch;
        studio.restartRoster(
          revision: 2,
          rows: [
            SessionInfo(
              id: 'n1',
              tool: 'codex',
              title: 'After the restart',
              status: SessionStatus.idle,
              attachMode: AttachMode.live,
              cwd: '/work/studio',
              updatedAt: now,
            ).toJson(),
          ],
        );
        await app.pumpUntil(
          () => find.text('After the restart').evaluate().isNotEmpty,
          reason: 'the reset roster replaces the old one',
        );
        expect(find.text('Before the restart'), findsNothing);
        expect(find.text('Also before'), findsNothing);

        studio.addSession('n2', 'After, over the feed');
        await app.pumpUntil(
          () => find.text('After, over the feed').evaluate().isNotEmpty,
          reason: 'revision numbering continues from the reset',
        );
        expect(find.text('After the restart'), findsOneWidget);
      },
    );

    featureTest(
      'a hidden app cancels its roster long poll and a resumed one asks again',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        List<FakeBrokerRequest> polls() =>
            studio.requestsTo('/api/session-roster-deltas');
        expect(polls(), hasLength(1));
        expect(polls().single.cancelled, isFalse);

        await app.lifecycle(AppLifecycleState.paused);
        expect(polls().single.cancelled, isTrue);
        await app.elapse(const Duration(minutes: 2));
        expect(polls(), hasLength(1), reason: 'nothing asked while hidden');

        await app.lifecycle(AppLifecycleState.resumed);
        await app.pumpUntil(
          () => polls().length == 2,
          reason: 'the feed restarts when the app is shown again',
        );
        expect(polls().last.cancelled, isFalse);
      },
    );

    featureTest('a roster feed that fails once is retried and carries on', (
      f,
    ) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession('a1', 'Fix login')
        ..respondNextWhere(
          (r) => r.path == '/api/session-roster-deltas',
          FakeBrokerResponse.error(500, 'INTERNAL', 'feed $rawLeakSentinel'),
        );
      await f.storage.seedServer(studio);
      final app = await f.launch();
      List<FakeBrokerRequest> polls() =>
          studio.requestsTo('/api/session-roster-deltas');
      await app.pumpUntil(
        () => polls().length >= 2,
        reason: 'the feed asks again after the failure',
        every: const Duration(milliseconds: 250),
      );
      expect(polls().first.answered, 500);
      expect(find.byKey(const Key('session-roster-error')), findsNothing);

      studio.addSession('a2', 'After the hiccup');
      await app.expandProject('/work/studio');
      await app.pumpUntil(
        () => find.text('After the hiccup').evaluate().isNotEmpty,
        reason: 'the retried feed delivers the change',
      );
      app.expectNoRawErrorLeak();
    });

    featureTest(
      'a broker without a delta feed is polled, answers not-modified until '
      'something changes, and then updates the list',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..deltaFeedStatus = 404
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');
        List<FakeBrokerRequest> windowReads() =>
            app.rosterReads(studio).where((r) => windowOf(r) == '7d').toList();
        final first = windowReads().length;

        await app.pumpUntil(
          () => windowReads().length > first,
          reason: 'the poll timer asks again',
          every: const Duration(seconds: 1),
        );
        final poll = windowReads().last;
        expect(poll.headers['if-none-match'], isNotNull);
        expect(poll.answered, 304);
        expect(find.text('Fix login'), findsOneWidget);

        studio.addSession('a2', 'Added while polling');
        await app.pumpUntil(
          () => find.text('Added while polling').evaluate().isNotEmpty,
          reason: 'the next poll sees the change',
          every: const Duration(seconds: 1),
        );
        expect(windowReads().last.answered, 200);
      },
    );

    featureTest(
      'an incomplete roster never deletes what it does not mention; the '
      'complete one that follows does',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login')
          ..addSession('a2', 'Tidy styles');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');

        studio
          ..rosterComplete = false
          ..sessions.removeWhere((s) => s['id'] == 'a2')
          ..bumpRosterRevision();
        await app.pumpUntil(
          () =>
              !app.container.read(sessionListControllerProvider).rosterComplete,
          reason: 'the client reads the partial roster',
        );
        // Let the partial answer cross the request pipeline and be applied.
        await app.elapse(const Duration(seconds: 5));
        expect(find.text(en.workspacePartialRoster), findsOneWidget);
        expect(
          find.descendant(
            of: find.byKey(const Key('workspace-overview-count-running')),
            matching: find.text('—'),
          ),
          findsOneWidget,
        );
        expect(find.text('Tidy styles'), findsOneWidget, reason: 'not deleted');
        expect(find.text('Fix login'), findsOneWidget);

        studio
          ..rosterComplete = true
          ..bumpRosterRevision();
        await app.pumpUntil(
          () => find.text('Tidy styles').evaluate().isEmpty,
          reason: 'a complete roster is authoritative for removal',
        );
      },
    );
  });

  group('failure, retry and the cached roster', () {
    featureTest(
      'a failed first load offers exactly one Retry, in plain words, and '
      'retrying brings the rows',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        studio.respondNextWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
          FakeBrokerResponse.error(500, 'INTERNAL', 'boom $rawLeakSentinel'),
        );
        final app = await f.launch();

        expect(find.byKey(const Key('session-roster-error')), findsOneWidget);
        expect(find.byKey(const Key('session-roster-retry')), findsOneWidget);
        expect(
          find.byKey(const Key('roster-freshness-retry')),
          findsNothing,
          reason: 'the header slot does not offer a second Retry',
        );
        expect(find.byKey(const Key('roster-freshness-deferred')), findsOne);
        app.expectNoRawErrorLeak();

        await app.retryRoster();
        await app.expandProject('/work/studio');
        expect(find.text('Fix login'), findsOneWidget);
        expect(find.byKey(const Key('session-roster-error')), findsNothing);
      },
    );

    featureTest(
      'a refresh that fails keeps the rows on screen and the header offers '
      'the one Retry',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');

        studio.respondNextWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
          FakeBrokerResponse.error(503, 'UNAVAILABLE', 'try later'),
        );
        await app.tapKey('roster-freshness-refresh');
        expect(find.text('Fix login'), findsOneWidget);
        expect(find.byKey(const Key('roster-freshness-retry')), findsOneWidget);

        await app.tapKey('roster-freshness-retry');
        expect(find.byKey(const Key('roster-freshness-retry')), findsNothing);
        expect(find.byKey(const Key('roster-freshness-refresh')), findsOne);
        expect(find.text('Fix login'), findsOneWidget);
      },
    );

    featureTest(
      'a cold start shows the last known sessions, claiming no activity, '
      'until the broker answers; another server never sees them',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login', status: SessionStatus.working);
        final lab = f.network.add('http://lab.test:7734', machine: 'lab')
          ..addSession('l1', 'Lab run');
        await f.storage.seedServer(studio);
        await f.storage.seedServer(lab, active: false);
        var app = await f.launch();
        await app.expandProject('/work/studio');
        final working = find.descendant(
          of: app.row('a1'),
          matching: find.byTooltip(en.sessionRosterStatusWorking),
        );
        expect(working, findsOneWidget);
        // The snapshot is written behind the roster; let it land.
        await app.elapse(const Duration(seconds: 1));

        final held = studio.holdWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
        );
        app = await f.restart();
        expect(find.byKey(const Key('cached-roster-pane')), findsOneWidget);
        expect(find.text(en.sessionRosterCachedReconnecting), findsOneWidget);
        expect(
          find.descendant(
            of: find.byKey(const Key('workspace-overview-count-running')),
            matching: find.text('—'),
          ),
          findsOneWidget,
        );
        await app.tester.tap(
          find.byKey(const Key('cached-project-header-/work/studio')),
        );
        await app.settle();
        expect(find.text('Fix login'), findsOneWidget);
        expect(find.text(en.sessionRosterCachedRowLabel), findsOneWidget);
        expect(
          find.descendant(
            of: find.byKey(const Key('cached-roster-pane')),
            matching: find.byType(StatusMark),
          ),
          findsNothing,
        );

        held.release();
        await app.pumpUntil(
          () => find.byKey(const Key('cached-roster-pane')).evaluate().isEmpty,
          reason: 'the broker answer replaces the cache',
        );
        await app.expandProject('/work/studio');
        expect(working, findsOneWidget);

        // The same cache, another server: nothing of studio shows up there.
        final labHeld = lab.holdWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
        );
        await app.switchServer('http://lab.test:7734');
        await app.waitFor(find.byKey(const Key('roster-freshness-busy')));
        expect(find.text('Fix login'), findsNothing);
        expect(find.byKey(const Key('cached-roster-pane')), findsNothing);
        labHeld.release();
        await app.pumpUntil(
          () => find.text('lab').evaluate().isNotEmpty,
          reason: "the lab's own roster arrives",
        );
        expect(find.text('Fix login'), findsNothing);
      },
    );
  });

  group('cached roster while the server is down', () {
    featureTest(
      'last-known sessions stay visible with a plain unreachable notice and '
      'Retry; retrying reaches the server again',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        var app = await f.launch();
        await app.elapse(const Duration(seconds: 1));

        studio.respondNextWhere(
          (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
          FakeBrokerResponse.error(503, 'UNAVAILABLE', 'down $rawLeakSentinel'),
        );
        app = await f.restart();
        await app.waitFor(find.byKey(const Key('cached-roster-banner')));
        await app.pumpUntil(
          () => find
              .text(en.sessionRosterCachedUnreachable)
              .evaluate()
              .isNotEmpty,
          reason: 'the failure is reported on the cached roster',
        );
        app.expectNoRawErrorLeak();
        expect(find.byKey(const Key('cached-roster-pane')), findsOneWidget);

        await app.tapKey('cached-roster-retry');
        await app.pumpUntil(
          () => find.byKey(const Key('cached-roster-pane')).evaluate().isEmpty,
          reason: 'the server answers and replaces the cached rows',
        );
        await app.expandProject('/work/studio');
        expect(find.text('Fix login'), findsOneWidget);
      },
    );
  });

  group('a snapshot that cannot be trusted', () {
    featureTest(
      'a corrupt or future-version saved roster is ignored and replaced; '
      'the app still starts and loads the real one',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('a1', 'Fix login');
        await f.storage.seedServer(studio);
        var app = await f.launch();
        await app.elapse(const Duration(seconds: 1));
        final table = f.storage.database.rosterSnapshotRows;

        for (final damage in <RosterSnapshotRowsCompanion>[
          const RosterSnapshotRowsCompanion(rowsJson: Value('{not json')),
          const RosterSnapshotRowsCompanion(payloadVersion: Value(9999)),
        ]) {
          await f.storage.database.update(table).write(damage);
          final held = studio.holdWhere(
            (r) => r.path == '/api/sessions' && windowOf(r) == '7d',
          );
          app = await f.restart();
          expect(
            find.byKey(const Key('cached-roster-pane')),
            findsNothing,
            reason: 'nothing believable to show before the broker answers',
          );
          held.release();
          await app.expandProject('/work/studio');
          expect(find.text('Fix login'), findsOneWidget);
          await app.elapse(const Duration(seconds: 1));
        }
      },
    );
  });

  group('subagents', () {
    featureTest(
      'a subagent nests under its parent whichever arrives first, a working '
      'child makes the parent read Working, and search reveals only the '
      'matching path',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..addSession('lone', 'Unrelated work')
          ..addSession(
            'c1',
            'Child one',
            origin: 'subagent',
            parentThreadId: 'thread-p',
            nativeId: 'thread-c1',
            status: SessionStatus.working,
          );
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.expandProject('/work/studio');

        // No parent in the list, and background sessions are off by default.
        expect(find.text('Unrelated work'), findsOneWidget);
        expect(find.text('Child one'), findsNothing);

        studio
          ..addSession('p1', 'Parent work', nativeId: 'thread-p')
          ..addSession(
            'c2',
            'Child two',
            origin: 'subagent',
            parentThreadId: 'thread-p',
            nativeId: 'thread-c2',
          );
        await app.pumpUntil(
          () => find.text('Parent work').evaluate().isNotEmpty,
          reason: 'the parent arrives',
        );
        expect(find.text('Child one'), findsNothing, reason: 'now nested');
        expect(find.text('Child two'), findsNothing);
        expect(find.text('Parent work'), findsOneWidget);
        expect(
          find.byKey(const Key('session-children-codex/p1')),
          findsOneWidget,
          reason: 'two linked sessions behind the parent',
        );
        // The idle parent reads Working while a child works.
        expect(
          find.descendant(
            of: app.row('p1'),
            matching: find.byTooltip(en.sessionRosterStatusWorking),
          ),
          findsOneWidget,
        );
        await app.tapKey('session-children-codex/p1');
        expect(find.text('Child one'), findsOneWidget);
        expect(
          find.descendant(
            of: app.row('c1'),
            matching: find.byTooltip(en.sessionRosterStatusWorking),
          ),
          findsOneWidget,
          reason: 'the child keeps its own Working status in the roster',
        );
        expect(
          find.descendant(
            of: find.byKey(const Key('workspace-overview-count-running')),
            matching: find.text('1'),
          ),
          findsOneWidget,
          reason: 'Overview agrees with the roster: the parent is Running',
        );
        await app.tapKey('workspace-overview-count-running');
        Finder onHome(String text) => find.descendant(
          of: find.byKey(const Key('workspace-overview')),
          matching: find.text(text),
        );
        expect(onHome('Parent work'), findsOneWidget);
        expect(
          onHome('Child one'),
          findsNothing,
          reason: 'the subagent itself never becomes a Home row',
        );

        await app.search('Child two');
        Finder inList(String text) => find.descendant(
          of: find.byKey(const Key('session-roster-list')),
          matching: find.text(text),
        );
        expect(inList('Child two'), findsOneWidget);
        expect(inList('Parent work'), findsOneWidget);
        expect(inList('Child one'), findsNothing, reason: 'not on the path');
        // A parent visibility delta can precede its descendants' updates.
        // Search must never expose that temporarily stale child metadata.
        studio.updateSession('p1', {
          'appHidden': true,
          'appVisibilityRevision': 1,
        });
        await app.waitForAbsent(inList('Parent work'));
        expect(inList('Child two'), findsNothing);
        await app.tapKey('session-roster-filter-button');
        await app.tapKey('session-roster-show-hidden');
        expect(inList('Parent work'), findsOneWidget);
        expect(inList('Child two'), findsOneWidget);
        await app.tap(find.text(en.done));
      },
    );
  });
}
