// F02 — Starting a new session, through the real App.
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/cosyncing_app.dart';
import '../support/feature/fake_broker.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/session_driver.dart';

final AppLocalizations en = lookupAppLocalizations(const Locale('en'));

const _gpt = ModelOption(
  providerID: 'openai',
  modelID: 'gpt-test',
  label: 'GPT Test',
  reasoningEfforts: [
    ReasoningEffort(effort: 'low', label: 'Low'),
    ReasoningEffort(effort: 'high', label: 'High'),
  ],
  defaultReasoningEffort: 'low',
);

FakeBroker studioWithAgents(FeatureContext f) {
  final studio = f.network.add('http://studio.test:7734')
    ..addSession('a1', 'Fix login', cwd: '/work/app')
    ..agents = [
      fakeAgent(
        canSelectModelAtCreation: true,
        canSelectPermissionModeAtCreation: true,
      ),
      fakeAgent(id: 'claude', displayName: 'Claude'),
      fakeAgent(id: 'cline', displayName: 'Cline', canCreateSession: false),
    ];
  studio.modelCatalogs['codex'] = const [_gpt];
  studio.modeCatalogs['codex'] = const [
    ModeOption(value: 'default', label: 'Ask first'),
    ModeOption(value: 'auto', label: 'Auto approve'),
  ];
  return studio;
}

void main() {
  group('the sheet', () {
    featureTest(
      'offers only agents that can create sessions, with the exact model '
      'and mode catalogs of the chosen one',
      (f) async {
        final studio = studioWithAgents(f);
        final extraAgents = [
          'opencode',
          'pi',
          'omp',
          'reasonix',
          'grok',
          'kilo',
        ];
        studio.agents!.addAll([
          for (final tool in extraAgents)
            fakeAgent(id: tool, displayName: tool),
        ]);
        await f.storage.seedServer(
          f.network.brokerFor(Uri.parse('http://studio.test:7734'))!,
        );
        final app = await f.launch();
        await app.openNewSession();

        expect(app.optionsOf(app.agentPicker), [
          'Codex',
          'Claude',
          ...extraAgents,
        ]);
        expect(
          find.descendant(
            of: app.agentPicker,
            matching: find.byType(SessionHarnessLogo),
          ),
          findsOneWidget,
        );
        await app.tap(app.agentPicker);
        final popup = find.byKey(const Key('adaptive-picker-popup'));
        expect(
          find.descendant(of: popup, matching: find.byType(TextField)),
          findsNothing,
        );
        expect(
          find.descendant(of: popup, matching: find.byType(SessionHarnessLogo)),
          findsWidgets,
        );
        await app.dismissModal();
        expect(app.optionsOf(app.modelPicker), [
          en.newSessionModelDefault,
          'GPT Test',
        ]);
        expect(app.optionsOf(app.modePicker), [
          en.newSessionModelDefault,
          'Ask first',
          'Auto approve',
        ]);

        await app.choose(app.agentPicker, 'Claude');
        expect(
          find.byKey(const Key('new-session-model-refresh')),
          findsNothing,
        );
        expect(app.modePicker, findsNothing, reason: 'no create-time modes');
      },
    );

    featureTest(
      'model search on a phone stays open above the keyboard it raises',
      (f) async {
        final studio = studioWithAgents(f);
        studio.modelCatalogs['codex'] = [
          _gpt,
          for (var i = 1; i <= 8; i++)
            ModelOption(
              providerID: 'openai',
              modelID: 'model-$i',
              label: 'Model $i',
            ),
        ];
        await f.storage.seedServer(studio);
        final app = await f.launch(viewport: FeatureViewport.phone);
        await app.tapKey('workspace-open-drawer');
        await app.openNewSession();
        await app.tap(app.modelPicker);
        final popup = find.byKey(const Key('adaptive-picker-popup'));
        final search = find.descendant(
          of: popup,
          matching: find.byType(TextField),
        );
        expect(search, findsOneWidget);

        // Focusing search raises a keyboard that covers the model field.
        final field = f.tester.getRect(app.modelPicker);
        final keyboard = FeatureViewport.phone.size.height - field.center.dy;
        await f.tester.tap(search);
        f.tester.view.viewInsets = FakeViewPadding(bottom: keyboard);
        await app.settle();

        expect(popup, findsOneWidget);
        final popupBounds = f.tester.getRect(popup);
        expect(
          popupBounds.bottom,
          lessThanOrEqualTo(FeatureViewport.phone.size.height - keyboard),
        );
        final value = find.descendant(
          of: app.modelPicker,
          matching: find.byKey(const Key('picker-current-value')),
        );
        expect(
          popupBounds.overlaps(f.tester.getRect(value)),
          isFalse,
          reason: 'the popup follows the field the sheet lifted',
        );
        expect(search.hitTestable(), findsOneWidget);
        expect(f.tester.takeException(), isNull);

        await f.tester.enterText(search, 'model 7');
        await app.settle();
        final match = find.descendant(
          of: popup,
          matching: find.text('Model 7'),
        );
        expect(match, findsOneWidget);
        expect(
          find.descendant(of: popup, matching: find.text('Model 6')),
          findsNothing,
        );
        await f.tester.tap(match);
        await app.settle();
        expect(popup, findsNothing);
        expect(f.tester.widget<Text>(value).data, 'Model 7');

        // A changed window still closes the popup.
        f.tester.view.viewInsets = FakeViewPadding.zero;
        await app.settle();
        await app.tap(app.modelPicker);
        expect(popup, findsOneWidget);
        f.tester.view.physicalSize = const Size(390, 700);
        await app.settle();
        expect(popup, findsNothing);
        expect(f.tester.takeException(), isNull);
      },
      platform: TargetPlatform.android,
    );
  });

  group('the directory', () {
    const field = Key('new-session-directory');
    final list = find.byKey(const Key('folder-choices'));
    Finder row(String label) => find.descendant(
      of: list,
      matching: find.text(label, findRichText: true),
    );

    featureTest(
      'offers the projects, then leads through the folders of the server by '
      'taps alone, and says when a folder does not exist',
      (f) async {
        final studio = studioWithAgents(f)
          ..folders = {
            '/': ['data'],
            '/data': ['.config', 'code', 'photos'],
            '/data/code': ['atlas', 'website'],
            '/data/code/atlas': [],
          };
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openNewSession();
        String typed() =>
            app.tester.widget<TextField>(find.byKey(field)).controller!.text;
        // Nobody asked for folders yet.
        expect(studio.requestsTo('/api/folders'), isEmpty);

        await app.tester.tap(find.byKey(field));
        await app.pumpUntil(
          () => row('photos').evaluate().isNotEmpty,
          reason: 'the folders of the home folder',
        );
        expect(row('/work/app'), findsOneWidget);
        expect(row('.config'), findsNothing);

        await app.tester.tap(row('code'));
        await app.pumpUntil(
          () => row('website').evaluate().isNotEmpty,
          reason: 'the folders in the chosen one',
        );
        expect(typed(), '~/code/');
        await app.tester.tap(row(en.newSessionFolderUp));
        await app.pumpUntil(
          () => row('photos').evaluate().isNotEmpty,
          reason: 'the folder above',
        );
        expect(typed(), '~/');

        // The keyboard does the same: Tab completes, the arrows choose.
        await app.enterText(find.byKey(field), '~/co');
        await app.settle();
        await app.tester.sendKeyEvent(LogicalKeyboardKey.tab);
        await app.pumpUntil(
          () => row('website').evaluate().isNotEmpty,
          reason: 'the completed folder',
        );
        await app.tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
        await app.tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
        await app.tester.sendKeyEvent(LogicalKeyboardKey.enter);
        await app.settle();
        expect(typed(), '~/code/atlas/');

        await app.enterText(find.byKey(field), '~/code/nowhere');
        await app.settle();
        expect(find.text(en.newSessionFolderMissing), findsOneWidget);

        // A project is the whole answer, so the list closes.
        await app.enterText(find.byKey(field), 'app');
        await app.settle();
        await app.tester.tap(row('/work/app'));
        await app.settle();
        expect([typed(), list.evaluate().length], ['/work/app', 0]);
      },
    );

    featureTest('an older server still offers its projects', (f) async {
      final studio = studioWithAgents(f);
      await f.storage.seedServer(studio);
      final app = await f.launch();
      await app.openNewSession();
      await app.tester.tap(find.byKey(field));
      await app.settle();
      expect(row('/work/app'), findsOneWidget);
      expect(find.text(en.newSessionFolderMissing), findsNothing);
    });
  });

  group('creating', () {
    featureTest(
      'what was chosen is exactly what the broker is asked for, the new '
      'session opens in a tab attached as a resume, and the next sheet '
      'remembers the model for that agent',
      (f) async {
        final studio = studioWithAgents(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();
        await app.openNewSession();

        await app.choose(app.modelPicker, 'GPT Test');
        await app.choose(app.modePicker, 'Auto approve');
        await app.enterText(
          find.byKey(const Key('new-session-directory')),
          '/work/shop',
        );
        await app.enterText(
          find.byKey(const Key('new-session-title')),
          'Checkout flow',
        );
        await app.submitNewSession();
        await app.pumpUntil(
          () => app.tab('created-1').evaluate().isNotEmpty,
          reason: 'the created session opens in a tab',
        );

        final create = studio.requestsTo('/api/sessions/codex', method: 'POST');
        expect(create, hasLength(1));
        expect(create.single.body, {
          'directory': '/work/shop',
          'title': 'Checkout flow',
          'model': {
            'providerID': 'openai',
            'modelID': 'gpt-test',
            'reasoningEffort': 'low',
          },
          'permissionMode': 'auto',
        });
        final socket = f.network.sockets.singleWhere(
          (s) => s.url.path.contains('created-1'),
        );
        expect(socket.url.queryParameters['mode'], 'resume');
        expect(socket.url.queryParameters['reason'], 'create');
        expect(find.byKey(const Key('new-session-launch-page')), findsNothing);

        await app.openNewSession();
        expect(
          find.descendant(of: app.modelPicker, matching: find.text('GPT Test')),
          findsOneWidget,
          reason: 'the last model for this agent comes back',
        );
      },
    );

    featureTest(
      'New session on a project starts in its directory; the global button '
      'starts blank',
      (f) async {
        final studio = studioWithAgents(f);
        await f.storage.seedServer(studio);
        final app = await f.launch();

        await app.openProjectMenu('/work/app');
        await app.tap(find.byKey(const Key('project-menu-new-/work/app')));
        expect(
          find.byKey(const Key('new-session-project-context')),
          findsOneWidget,
        );
        final field = app.tester.widget<TextField>(
          find.byKey(const Key('new-session-directory')),
        );
        expect(field.controller!.text, '/work/app');
        await app.tester.tap(find.text('Cancel'));
        await app.settle();

        await app.openNewSession();
        expect(
          app.tester
              .widget<TextField>(find.byKey(const Key('new-session-directory')))
              .controller!
              .text,
          isEmpty,
        );
        expect(
          find.byKey(const Key('new-session-project-context')),
          findsNothing,
        );
      },
    );

    featureTest(
      'a model catalog that fails says so and can be refreshed; an agent '
      'with no catalog offers only its default',
      (f) async {
        final studio = studioWithAgents(f);
        await f.storage.seedServer(studio);
        studio.respondNext(
          'GET',
          '/api/agents/codex/models',
          FakeBrokerResponse.error(
            503,
            'UNAVAILABLE',
            'catalog $rawLeakSentinel',
          ),
        );
        final app = await f.launch();
        await app.openNewSession();

        expect(find.text(en.newSessionModelRefresh), findsWidgets);
        app.expectNoRawErrorLeak();
        await app.tapKey('new-session-model-refresh');
        expect(app.optionsOf(app.modelPicker), contains('GPT Test'));
        expect(
          find.byKey(const Key('new-session-model-refresh')),
          findsNothing,
        );
      },
    );

    featureTest(
      'a creation the broker refuses stays on the launch page with Retry '
      'and Back; retrying creates it once it can',
      (f) async {
        final studio = studioWithAgents(f);
        await f.storage.seedServer(studio);
        studio.respondNext(
          'POST',
          '/api/sessions/codex',
          FakeBrokerResponse.error(500, 'CREATE_FAILED', 'no $rawLeakSentinel'),
        );
        final app = await f.launch();
        await app.openNewSession();
        await app.submitNewSession();
        await app.waitFor(find.byKey(const Key('new-session-launch-failed')));
        app.expectNoRawErrorLeak();
        expect(find.byKey(const Key('new-session-launch-back')), findsOne);

        await app.tapKey('new-session-launch-retry');
        await app.pumpUntil(
          () => app.tab('created-1').evaluate().isNotEmpty,
          reason: 'the retried creation opens',
        );
        expect(
          studio.requestsTo('/api/sessions/codex', method: 'POST'),
          hasLength(2),
        );
      },
    );
  });

  group('readiness', () {
    featureTest(
      'with no agent able to create sessions the app says so and offers no '
      'New session; once one is registered, Refresh makes it available',
      (f) async {
        final studio = f.network.add('http://studio.test:7734')
          ..agents = [
            fakeAgent(
              id: 'cline',
              displayName: 'Cline',
              canCreateSession: false,
            ),
          ];
        await f.storage.seedServer(studio);
        final app = await f.launch();
        // An empty seven-day window says so first; widen it to read the
        // server's own state.
        await app.tapKey('workspace-empty-show-all');

        expect(
          find.text(en.sessionsWorkspaceEmptyCreationUnavailable),
          findsOneWidget,
        );
        await app.openNewSession();
        expect(find.byKey(const Key('new-session-agent')), findsNothing);

        studio.agents = [fakeAgent()];
        await app.tapKey('roster-freshness-refresh');
        await app.pumpUntil(
          () => find.text(en.sessionsWorkspaceEmpty).evaluate().isNotEmpty,
          reason: 'creation becomes available',
        );
        await app.openNewSession();
        expect(app.optionsOf(app.agentPicker), ['Codex']);
      },
    );

    featureTest(
      'when the agent list cannot be read the app says it could not check, '
      'rather than that there are no agents',
      (f) async {
        final studio = f.network.add('http://studio.test:7734');
        await f.storage.seedServer(studio);
        studio.respondNext(
          'GET',
          '/api/agents',
          FakeBrokerResponse.error(500, 'AGENTS', 'down $rawLeakSentinel'),
        );
        final app = await f.launch();
        await app.tapKey('workspace-empty-show-all');
        expect(
          find.text(en.sessionsWorkspaceEmptyCreationCheckFailed),
          findsOneWidget,
        );
        app.expectNoRawErrorLeak();
      },
    );
  });
}
